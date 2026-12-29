// @vitest-environment node
/**
 * Regression tests for the centralized session state listeners.
 *
 * Focus: the lifecycle and prompt event handlers that drive the
 * `sessionHasPendingInteractivePromptAtom` flag, which controls whether the
 * session list shows the warning "contact_support" indicator vs a generic
 * "Thinking…" spinner.
 *
 * Multi-project rail (PR #188) introduced a regression where
 * `session:streaming` chunks arriving after a tool_use for AskUserQuestion /
 * ExitPlanMode / ToolPermission / GitCommitProposal cleared the pending flag,
 * leaving the UI stuck on the spinner. These tests guard against that
 * specific regression and against the parallel responsibilities of the
 * direct prompt event handlers.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import {
  sessionStoreAtom,
  refreshPendingPromptsAtom,
  setSessionWorkspaceOpenAtom,
  sessionHasPendingInteractivePromptAtom,
  sessionHostTurnIdAtom,
  sessionProcessingAtom,
  sessionProcessingStateAtom,
  sessionPendingPromptsAtom,
  sessionRegistryAtom,
  sessionChildrenAtom,
  cleanupSessionAtom,
  sessionLastActivityAtom,
  sessionListWorkspaceAtom,
  selectedWorkstreamAtom,
  sessionUnreadAtom,
  activeSessionIdAtom,
  type SessionMeta,
} from '../atoms/sessions';
import {
  globalSessionActivityAtom,
  globalSessionTurnActivityAtom,
  markSessionUnreadAtom,
} from '../atoms/sessionActivity';
import { windowFocusedAtom } from '../atoms/windowFocus';
import { sessionApiRetryAtom } from '../atoms/apiRetry';
import { activeWorkspacePathAtom, multiProjectModeAtom, openProjectsAtom } from '../atoms/openProjects';
import { activeExtensionPanelAtom, activeExtensionBottomPanelAtom } from '../atoms/extensionPanels';
import { resetWindowMode, windowModeAtom } from '../atoms/windowMode';
import {
  initWorkstreamState,
  setWorkstreamActiveChildAtom,
  workstreamActiveChildAtom,
  workstreamStatesLoadedAtom,
} from '../atoms/workstreamState';
import { TranscriptStreamAccumulator } from '../transcriptStreamAccumulator';
import { sessionViewRetention } from '../sessionViewRetention';
import { errorNotificationService } from '../../services/ErrorNotificationService';
import { selectSessionActionAtom } from '../actions/sessionHistoryActions';
import { selectedHostSessionAtom } from '../atoms/hostSessions';

function seedRegistry(entries: Array<Partial<SessionMeta> & { id: string }>): void {
  const map = new Map(store.get(sessionRegistryAtom));
  const now = Date.now();
  for (const e of entries) {
    map.set(e.id, {
      id: e.id,
      title: e.title ?? e.id,
      provider: e.provider ?? 'claude',
      sessionType: (e.sessionType ?? 'session') as SessionMeta['sessionType'],
      workspaceId: e.workspaceId ?? '/ws/test-project',
      worktreeId: e.worktreeId ?? null,
      parentSessionId: e.parentSessionId ?? null,
      childCount: e.childCount ?? 0,
      uncommittedCount: e.uncommittedCount ?? 0,
      createdAt: e.createdAt ?? now,
      updatedAt: e.updatedAt ?? now,
      messageCount: e.messageCount ?? 0,
      isArchived: e.isArchived ?? false,
      isPinned: e.isPinned ?? false,
    } as SessionMeta);
  }
  store.set(sessionRegistryAtom, map);
}

type EventHandler = (...args: any[]) => void;

let handlers: Map<string, EventHandler>;
let cleanup: (() => void) | null = null;

function makeApi() {
  return {
    on: vi.fn((channel: string, handler: EventHandler) => {
      handlers.set(channel, handler);
      return () => handlers.delete(channel);
    }),
    invoke: vi.fn(async (channel: string) => {
      if (channel === 'notifications:consume-pending-navigation') {
        return null;
      }
      return { success: true, sessions: [] };
    }),
    send: vi.fn(),
    ai: { setTranscriptHeld: vi.fn() },
    sessionState: {
      subscribe: vi.fn().mockResolvedValue({ success: true }),
      unsubscribe: vi.fn().mockResolvedValue({ success: true }),
      getTrackedSessionIds: vi.fn().mockResolvedValue({ success: true, sessionIds: [] }),
      getRunningSessionIds: vi.fn().mockResolvedValue({ success: true, sessionIds: [] }),
      // The listener uses sessionState.onStateChange as the dedicated channel
      // for lifecycle events (session:started/streaming/waiting/completed/error/interrupted).
      // Capture the handler under the same key the rest of the test code uses.
      onStateChange: vi.fn((handler: EventHandler) => {
        handlers.set('ai-session-state:event', handler);
        return () => handlers.delete('ai-session-state:event');
      }),
    },
  };
}

describe('processing snapshots preserve newer turn state', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(['openai-codex', 'claude-code'])('keeps a newer %s start cancellable after an old idle snapshot', async provider => {
    const sid = uniqueSessionId('new-start');
    seedRegistry([{ id: sid, provider }]);
    const respond = await beginDelayedProcessingSnapshot();
    handlers.get('ai-session-state:event')!({ type: 'session:started', sessionId: sid, workspacePath: WS });
    await respond([]);
    expect(store.get(sessionProcessingAtom(sid))).toBe(true);
  });

  it.each(['openai-codex', 'claude-code'])('keeps a newer %s completion idle after an old running snapshot', async provider => {
    const sid = uniqueSessionId('new-completion');
    seedRegistry([{ id: sid, provider }]);
    store.set(sessionProcessingAtom(sid), true);
    const respond = await beginDelayedProcessingSnapshot();
    handlers.get('ai-session-state:event')!({ type: 'session:completed', sessionId: sid, workspacePath: WS });
    await respond([sid]);
    expect(store.get(sessionProcessingAtom(sid))).toBe(false);
  });

  it('protects optimistic writes even when the boolean returns to its original value', async () => {
    const sid = uniqueSessionId('optimistic-aba');
    seedRegistry([{ id: sid }]);
    const respond = await beginDelayedProcessingSnapshot();
    store.set(sessionProcessingAtom(sid), true);
    store.set(sessionProcessingAtom(sid), false);
    await respond([sid]);
    expect(store.get(sessionProcessingAtom(sid))).toBe(false);
  });

  it('protects a same-value lifecycle write without starving an unrelated stray', async () => {
    const active = uniqueSessionId('same-value-start');
    const stray = uniqueSessionId('unrelated-stray');
    seedRegistry([{ id: active }, { id: stray }]);
    store.set(sessionProcessingAtom(active), true);
    store.set(sessionProcessingAtom(stray), true);
    const respond = await beginDelayedProcessingSnapshot();
    handlers.get('ai-session-state:event')!({ type: 'session:started', sessionId: active, workspacePath: WS });
    await respond([]);
    expect(store.get(sessionProcessingAtom(active))).toBe(true);
    expect(store.get(sessionProcessingAtom(stray))).toBe(false);
  });

  it('ignores an older snapshot that resolves after a newer snapshot', async () => {
    const sid = uniqueSessionId('snapshot-order');
    seedRegistry([{ id: sid }]);
    const older = await beginDelayedProcessingSnapshot();
    const newer = await beginDelayedProcessingSnapshot();
    await newer([sid]);
    await older([]);
    expect(store.get(sessionProcessingAtom(sid))).toBe(true);
  });

  it('does not resurrect processing after the listener is disposed', async () => {
    const sid = uniqueSessionId('disposed-snapshot');
    seedRegistry([{ id: sid }]);
    const respond = await beginDelayedProcessingSnapshot();
    cleanup?.(); cleanup = null;
    await respond([sid]);
    expect(store.get(sessionProcessingAtom(sid))).toBe(false);
  });

  it('does not overwrite a recreated processing atom after session cleanup', async () => {
    const sid = uniqueSessionId('removed-snapshot');
    seedRegistry([{ id: sid }]);
    const respond = await beginDelayedProcessingSnapshot();
    store.set(cleanupSessionAtom, sid);
    expect(store.get(sessionProcessingAtom(sid))).toBe(false);
    await respond([sid]);
    expect(store.get(sessionProcessingAtom(sid))).toBe(false);
  });

  it('still restores a snapshot-only running session and preserves prompt flags', async () => {
    const sid = uniqueSessionId('snapshot-only');
    const waiting = uniqueSessionId('waiting');
    seedRegistry([{ id: waiting }]);
    store.set(sessionHasPendingInteractivePromptAtom(waiting), true);
    const respond = await beginDelayedProcessingSnapshot();
    await respond([sid]);
    expect(store.get(sessionProcessingAtom(sid))).toBe(true);
    expect(store.get(sessionHasPendingInteractivePromptAtom(waiting))).toBe(true);
    store.set(sessionProcessingAtom(sid), value => !value);
    expect(store.get(sessionProcessingAtom(sid))).toBe(false);
  });

  it('records same-value updater writes without notifying boolean subscribers', () => {
    const sid = uniqueSessionId('same-value-updater');
    const processing = sessionProcessingAtom(sid);
    const onChange = vi.fn();
    const unsubscribe = store.sub(processing, onChange);
    try {
      const before = store.get(sessionProcessingStateAtom(sid));
      store.set(processing, value => value);
      expect(store.get(sessionProcessingStateAtom(sid))).not.toBe(before);
      expect(store.get(processing)).toBe(false);
      expect(onChange).not.toHaveBeenCalled();
    } finally { unsubscribe(); }
  });

  it('does not recreate removed family entries through a retained subscriber', async () => {
    const sid = uniqueSessionId('retained-subscriber');
    seedRegistry([{ id: sid }]);
    const processing = sessionProcessingAtom(sid);
    const unsubscribe = store.sub(processing, () => {});
    try {
      const respond = await beginDelayedProcessingSnapshot();
      store.set(cleanupSessionAtom, sid);
      store.set(processing, true);
      await respond([sid]);
      expect([...sessionProcessingStateAtom.getParams()]).not.toContain(sid);
      expect([...sessionProcessingAtom.getParams()]).not.toContain(sid);
    } finally { unsubscribe(); }
  });

  it('preserves a newly instantiated local state absent from the requested snapshot', async () => {
    const sid = uniqueSessionId('created-during-snapshot');
    const respond = await beginDelayedProcessingSnapshot();
    store.set(sessionProcessingAtom(sid), false);
    await respond([sid]);
    expect(store.get(sessionProcessingAtom(sid))).toBe(false);
  });

  it('restores a running session that was only read while the snapshot was pending', async () => {
    const sid = uniqueSessionId('read-during-snapshot');
    const respond = await beginDelayedProcessingSnapshot();
    expect(store.get(sessionProcessingAtom(sid))).toBe(false);
    await respond([sid]);
    expect(store.get(sessionProcessingAtom(sid))).toBe(true);
  });

  it('discards an older restore even when it resolves before the newer snapshot', async () => {
    const sid = uniqueSessionId('read-between-snapshots');
    const older = await beginDelayedProcessingSnapshot();
    expect(store.get(sessionProcessingAtom(sid))).toBe(false);
    const newer = await beginDelayedProcessingSnapshot();
    await older([sid]);
    expect(store.get(sessionProcessingAtom(sid))).toBe(false);
    await newer([]);
    expect(store.get(sessionProcessingAtom(sid))).toBe(false);
  });
});

let uniqueCounter = 0;
function uniqueSessionId(prefix: string): string {
  uniqueCounter += 1;
  return `${prefix}-${Date.now()}-${uniqueCounter}`;
}

const WS = '/ws/test-project';

async function beginDelayedProcessingSnapshot() {
  let resolve!: (value: { success: boolean; sessionIds: string[] }) => void;
  const response = new Promise<{ success: boolean; sessionIds: string[] }>(done => { resolve = done; });
  vi.mocked(window.electronAPI.sessionState.getRunningSessionIds).mockReturnValueOnce(response);
  handlers.get('ai-session-state:event')!({
    type: 'session:completed', sessionId: uniqueSessionId('reconcile-trigger'), workspacePath: WS,
  });
  await vi.advanceTimersByTimeAsync(600);
  return async (sessionIds: string[]) => {
    resolve({ success: true, sessionIds });
    await response;
    await Promise.resolve();
  };
}

beforeEach(async () => {
  handlers = new Map();
  vi.stubGlobal('window', { electronAPI: makeApi() });
  // initSessionStateListeners is the entry point that wires up handlers.
  // Imported lazily so vi.stubGlobal('window', ...) is in effect when the
  // module reads `window.electronAPI` at call time.
  const mod = await import('../sessionStateListeners');
  cleanup = mod.initSessionStateListeners();
});

afterEach(() => {
  cleanup?.();
  cleanup = null;
  errorNotificationService.clearAll();
  resetWindowMode();
  store.set(activeWorkspacePathAtom, null);
  store.set(sessionListWorkspaceAtom, null);
  store.set(openProjectsAtom, []);
  store.set(multiProjectModeAtom, false);
  store.set(workstreamStatesLoadedAtom, false);
  vi.unstubAllGlobals();
});

describe('notification click navigation', () => {
  it('switches to the immutable workspace carried by the notification', async () => {
    const sid = uniqueSessionId('notification-workspace');
    const targetWorkspace = `/ws/notification-target-${sid}`;
    // Switching this window to the notification's project is rail behavior;
    // with the rail off main routes the click to that project's own window.
    store.set(multiProjectModeAtom, true);
    initWorkstreamState(targetWorkspace);
    store.set(activeWorkspacePathAtom, '/ws/current-project');
    store.set(sessionListWorkspaceAtom, '/ws/current-project');
    seedRegistry([{ id: sid, workspaceId: targetWorkspace }]);
    const invoke = window.electronAPI.invoke as ReturnType<typeof vi.fn>;
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'notifications:consume-pending-navigation') return null;
      if (channel === 'sessions:list') {
        return {
          success: true,
          sessions: [{
            id: sid,
            title: 'Notification target',
            provider: 'claude',
            sessionType: 'session',
            isArchived: false,
          }],
        };
      }
      if (channel === 'workspace:get-state') return {};
      return { success: true };
    });

    const handler = handlers.get('notification-clicked');
    expect(handler).toBeTypeOf('function');
    await handler!({
      sessionId: sid,
      workspacePath: targetWorkspace,
      sourceLabel: 'Notification target',
    });

    expect(store.get(activeWorkspacePathAtom)).toBe(targetWorkspace);
    expect(store.get(selectedWorkstreamAtom(targetWorkspace))).toEqual({
      type: 'session',
      id: sid,
    });
    expect(store.get(selectedWorkstreamAtom('/ws/current-project'))).toBeNull();
  });

  it('activates the exact originating child inside its workstream', async () => {
    const sid = uniqueSessionId('notification-child');
    const parentId = uniqueSessionId('notification-parent');
    const workspacePath = `/ws/notification-child-${sid}`;
    initWorkstreamState(workspacePath);
    store.set(activeWorkspacePathAtom, workspacePath);
    store.set(sessionListWorkspaceAtom, workspacePath);
    store.set(windowModeAtom, 'agent');
    store.set(activeExtensionPanelAtom, 'com.nimbalyst.project-graph.graph');
    store.set(activeExtensionBottomPanelAtom, 'extension.bottom');
    seedRegistry([
      { id: parentId, workspaceId: workspacePath, sessionType: 'workstream' },
      { id: sid, workspaceId: workspacePath, parentSessionId: parentId },
    ]);
    const invoke = window.electronAPI.invoke as ReturnType<typeof vi.fn>;
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'notifications:consume-pending-navigation') return null;
      if (channel === 'sessions:list') {
        return {
          success: true,
          sessions: [
            {
              id: parentId,
              title: 'Parent workstream',
              provider: 'claude',
              sessionType: 'workstream',
              isArchived: false,
            },
            {
              id: sid,
              title: 'Child notification',
              provider: 'claude',
              sessionType: 'session',
              parentSessionId: parentId,
              isArchived: false,
            },
          ],
        };
      }
      if (channel === 'workspace:get-state') return {};
      return { success: true };
    });

    const handler = handlers.get('notification-clicked');
    expect(handler).toBeTypeOf('function');
    await handler!({
      sessionId: sid,
      workspacePath,
      sourceLabel: 'Child notification',
    });

    expect(store.get(selectedWorkstreamAtom(workspacePath))).toEqual({
      type: 'workstream',
      id: parentId,
    });
    expect(store.get(workstreamActiveChildAtom(parentId))).toBe(sid);
    expect(store.get(activeExtensionPanelAtom)).toBeNull();
    expect(store.get(activeExtensionBottomPanelAtom)).toBeNull();
  });

  it('fails visibly without selecting a different session when the target is missing', async () => {
    const sid = uniqueSessionId('notification-missing');
    const workspacePath = `/ws/notification-missing-${sid}`;
    initWorkstreamState(workspacePath);
    store.set(activeWorkspacePathAtom, workspacePath);
    store.set(sessionListWorkspaceAtom, workspacePath);
    store.set(selectedWorkstreamAtom(workspacePath), {
      type: 'session',
      id: 'existing-session',
    });
    const invoke = window.electronAPI.invoke as ReturnType<typeof vi.fn>;
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'notifications:consume-pending-navigation') return null;
      if (channel === 'sessions:list') {
        return { success: true, sessions: [] };
      }
      if (channel === 'workspace:get-state') return {};
      return { success: true };
    });

    const handler = handlers.get('notification-clicked');
    expect(handler).toBeTypeOf('function');
    await handler!({
      sessionId: sid,
      workspacePath,
      sourceLabel: 'Missing notification',
    });

    expect(store.get(selectedWorkstreamAtom(workspacePath))).toEqual({
      type: 'session',
      id: 'existing-session',
    });
    expect(errorNotificationService.getAll()).toEqual([
      expect.objectContaining({
        title: 'Missing notification unavailable',
        severity: 'warning',
        action: expect.objectContaining({ label: 'Retry' }),
      }),
    ]);
  });

  it('drains queued navigation after an unloaded project becomes active', async () => {
    const sid = uniqueSessionId('notification-queued');
    const workspacePath = `/ws/notification-queued-${sid}`;
    let pending: {
      sessionId: string;
      workspacePath: string;
      sourceLabel: string;
    } | null = {
      sessionId: sid,
      workspacePath,
      sourceLabel: 'Queued notification',
    };
    const invoke = window.electronAPI.invoke as ReturnType<typeof vi.fn>;
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'notifications:consume-pending-navigation') {
        const result = pending;
        pending = null;
        return result;
      }
      if (channel === 'sessions:list') {
        return {
          success: true,
          sessions: [{
            id: sid,
            title: 'Queued notification',
            provider: 'claude',
            sessionType: 'session',
            isArchived: false,
          }],
        };
      }
      if (channel === 'workspace:get-state') return {};
      return { success: true };
    });

    store.set(activeWorkspacePathAtom, workspacePath);

    await vi.waitFor(() => {
      expect(store.get(selectedWorkstreamAtom(workspacePath))).toEqual({
        type: 'session',
        id: sid,
      });
    });
    expect(invoke).toHaveBeenCalledWith(
      'notifications:consume-pending-navigation',
      workspacePath,
    );
  });

  it('fails visibly without changing selection when the target is archived', async () => {
    const sid = uniqueSessionId('notification-archived');
    const workspacePath = `/ws/notification-archived-${sid}`;
    initWorkstreamState(workspacePath);
    store.set(activeWorkspacePathAtom, workspacePath);
    store.set(sessionListWorkspaceAtom, workspacePath);
    store.set(selectedWorkstreamAtom(workspacePath), {
      type: 'session',
      id: 'existing-session',
    });
    const invoke = window.electronAPI.invoke as ReturnType<typeof vi.fn>;
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'notifications:consume-pending-navigation') return null;
      if (channel === 'sessions:list') {
        return {
          success: true,
          sessions: [{
            id: sid,
            title: 'Archived notification',
            provider: 'claude',
            sessionType: 'session',
            isArchived: true,
          }],
        };
      }
      if (channel === 'workspace:get-state') return {};
      return { success: true };
    });

    const handler = handlers.get('notification-clicked');
    expect(handler).toBeTypeOf('function');
    await handler!({
      sessionId: sid,
      workspacePath,
      sourceLabel: 'Archived notification',
    });

    expect(store.get(selectedWorkstreamAtom(workspacePath))).toEqual({
      type: 'session',
      id: 'existing-session',
    });
    expect(errorNotificationService.getAll()).toEqual([
      expect.objectContaining({
        title: 'Archived notification unavailable',
        severity: 'warning',
        action: expect.objectContaining({ label: 'Retry' }),
      }),
    ]);
  });

  it('fails visibly when the originating project cannot be registered', async () => {
    const sid = uniqueSessionId('notification-unregistered');
    const workspacePath = `/ws/notification-unregistered-${sid}`;
    initWorkstreamState('/ws/current-project');
    store.set(activeWorkspacePathAtom, '/ws/current-project');
    store.set(selectedWorkstreamAtom('/ws/current-project'), {
      type: 'session',
      id: 'existing-session',
    });
    const invoke = window.electronAPI.invoke as ReturnType<typeof vi.fn>;
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'notifications:consume-pending-navigation') return null;
      if (channel === 'workspace:register-additional') {
        return { success: false, error: 'workspace is not trusted' };
      }
      if (channel === 'sessions:list') {
        return {
          success: true,
          sessions: [{ id: sid, title: 'Unregistered', provider: 'claude', isArchived: false }],
        };
      }
      if (channel === 'workspace:get-state') return {};
      return { success: true };
    });

    await handlers.get('notification-clicked')!({
      sessionId: sid,
      workspacePath,
      sourceLabel: 'Unregistered notification',
    });

    // The visible project must not change, and nothing may be selected in the
    // workspace we failed to activate.
    expect(store.get(activeWorkspacePathAtom)).toBe('/ws/current-project');
    expect(store.get(selectedWorkstreamAtom('/ws/current-project'))).toEqual({
      type: 'session',
      id: 'existing-session',
    });
    expect(store.get(selectedWorkstreamAtom(workspacePath))).toBeNull();
    expect(errorNotificationService.getAll()).toEqual([
      expect.objectContaining({
        title: 'Unregistered notification unavailable',
        severity: 'warning',
        action: expect.objectContaining({ label: 'Retry' }),
      }),
    ]);
  });

  it('does not reload workstream states into an already-loaded window', async () => {
    const sid = uniqueSessionId('notification-loaded');
    const otherParentId = uniqueSessionId('notification-other-parent');
    const workspacePath = `/ws/notification-loaded-${sid}`;
    initWorkstreamState(workspacePath);
    store.set(activeWorkspacePathAtom, workspacePath);
    store.set(sessionListWorkspaceAtom, workspacePath);
    store.set(workstreamStatesLoadedAtom, true);
    // Hierarchy state owned by loadSessionChildrenAtom / setWorkstreamActiveChildAtom
    // and not yet flushed to the debounced persisted snapshot.
    store.set(setWorkstreamActiveChildAtom, {
      workstreamId: otherParentId,
      childId: 'in-flight-child',
    });
    seedRegistry([{ id: sid, workspaceId: workspacePath }]);
    const invoke = window.electronAPI.invoke as ReturnType<typeof vi.fn>;
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'notifications:consume-pending-navigation') return null;
      if (channel === 'sessions:list') {
        return {
          success: true,
          sessions: [{ id: sid, title: 'Loaded', provider: 'claude', isArchived: false }],
        };
      }
      if (channel === 'workspace:get-state') return {};
      return { success: true };
    });

    await handlers.get('notification-clicked')!({
      sessionId: sid,
      workspacePath,
      sourceLabel: 'Loaded notification',
    });

    expect(store.get(selectedWorkstreamAtom(workspacePath))).toEqual({
      type: 'session',
      id: sid,
    });
    // An unrelated workstream's in-flight active child must survive the click.
    expect(store.get(workstreamActiveChildAtom(otherParentId))).toBe('in-flight-child');
    expect(invoke).not.toHaveBeenCalledWith('workspace:get-state', workspacePath);
  });

  it('navigates when the session list is behind the database', async () => {
    const firstId = uniqueSessionId('notification-known');
    const lateId = uniqueSessionId('notification-late');
    const workspacePath = `/ws/notification-late-${firstId}`;
    initWorkstreamState(workspacePath);
    store.set(activeWorkspacePathAtom, workspacePath);
    let sessions = [{ id: firstId, title: 'Known', provider: 'claude', isArchived: false }];
    const invoke = window.electronAPI.invoke as ReturnType<typeof vi.fn>;
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'notifications:consume-pending-navigation') return null;
      if (channel === 'sessions:list') return { success: true, sessions };
      if (channel === 'workspace:get-state') return {};
      return { success: true };
    });

    // First click initializes the session list for this workspace.
    await handlers.get('notification-clicked')!({
      sessionId: firstId,
      workspacePath,
      sourceLabel: 'Known notification',
    });

    // A session created afterwards exists in the database but not yet in this
    // window's registry; `initSessionList` is deduped and will not refetch.
    sessions = [
      ...sessions,
      { id: lateId, title: 'Late', provider: 'claude', isArchived: false },
    ];

    await handlers.get('notification-clicked')!({
      sessionId: lateId,
      workspacePath,
      sourceLabel: 'Late notification',
    });

    expect(errorNotificationService.getAll()).toEqual([]);
    expect(store.get(selectedWorkstreamAtom(workspacePath))).toEqual({
      type: 'session',
      id: lateId,
    });
  });

  it('re-shows the failure when Retry fails the same way inside the dedup window', async () => {
    const sid = uniqueSessionId('notification-retry');
    const workspacePath = `/ws/notification-retry-${sid}`;
    initWorkstreamState(workspacePath);
    store.set(activeWorkspacePathAtom, workspacePath);
    const invoke = window.electronAPI.invoke as ReturnType<typeof vi.fn>;
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'notifications:consume-pending-navigation') return null;
      if (channel === 'sessions:list') return { success: true, sessions: [] };
      if (channel === 'workspace:get-state') return {};
      return { success: true };
    });

    await handlers.get('notification-clicked')!({
      sessionId: sid,
      workspacePath,
      sourceLabel: 'Retry notification',
    });

    const first = errorNotificationService.getAll();
    expect(first).toHaveLength(1);

    first[0].action!.onClick();
    await vi.waitFor(() => {
      const current = errorNotificationService.getAll();
      expect(current).toHaveLength(1);
      // A new warning replaced the dismissed one rather than being deduplicated
      // away, so the Retry button never looks inert.
      expect(current[0].id).not.toBe(first[0].id);
    });
  });
});

describe('lifecycle: session:streaming', () => {
  it('keeps the last observed turn per session and forgets it on completion', () => {
    const sessionId = uniqueSessionId('steer-target');
    const handle = handlers.get('ai-session-state:event')!;
    const turn = sessionHostTurnIdAtom(sessionId);
    handle({ type: 'session:started', sessionId, workspacePath: WS, hostTurnId: 'A' });
    const atSubmit = store.get(turn);
    handle({ type: 'session:completed', sessionId, workspacePath: WS });
    expect(store.get(turn)).toBeNull();
    handle({ type: 'session:streaming', sessionId, workspacePath: WS, hostTurnId: 'B' });
    expect(store.get(turn)).toBe('B');
    expect(atSubmit).toBe('A');
    handle({ type: 'session:started', sessionId, workspacePath: WS });
    expect(store.get(turn)).toBeNull();
  });

  it('does NOT clear sessionHasPendingInteractivePromptAtom (regression: PR #188)', () => {
    const sid = uniqueSessionId('streaming-noclear');
    store.set(sessionHasPendingInteractivePromptAtom(sid), true);

    const handler = handlers.get('ai-session-state:event');
    expect(handler).toBeTypeOf('function');
    handler!({ type: 'session:streaming', sessionId: sid, workspacePath: WS });

    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);
  });

  it('keeps sessionProcessingAtom true while streaming', () => {
    const sid = uniqueSessionId('streaming-processing');
    const handler = handlers.get('ai-session-state:event');
    handler!({ type: 'session:streaming', sessionId: sid, workspacePath: WS });

    expect(store.get(sessionProcessingAtom(sid))).toBe(true);
  });
});

// #1911 review: a turn that ends without main's own clear (a parked generator,
// an independent terminal event) must not carry retry text into the next turn.
describe('lifecycle: API retry state', () => {
  const retry = { attempt: 2, maxRetries: 10, retryDelayMs: 8000, errorStatus: 529, receivedAt: 1 };

  it.each(['session:completed', 'session:error', 'session:interrupted'])('is cleared by %s', (type) => {
    const sid = uniqueSessionId(`retry-${type}`);
    store.set(sessionApiRetryAtom(sid), retry);
    handlers.get('ai-session-state:event')!({ type, sessionId: sid, workspacePath: WS });
    expect(store.get(sessionApiRetryAtom(sid))).toBeNull();
  });

  it('is cleared when a new turn starts', () => {
    const sid = uniqueSessionId('retry-started');
    store.set(sessionApiRetryAtom(sid), retry);
    handlers.get('ai-session-state:event')!({ type: 'session:started', sessionId: sid, workspacePath: WS });
    expect(store.get(sessionApiRetryAtom(sid))).toBeNull();
  });
});

describe('lifecycle: session:waiting', () => {
  it('sets sessionHasPendingInteractivePromptAtom and sessionProcessingAtom true', () => {
    const sid = uniqueSessionId('waiting-set');
    const handler = handlers.get('ai-session-state:event');
    handler!({ type: 'session:waiting', sessionId: sid, workspacePath: WS });

    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);
    expect(store.get(sessionProcessingAtom(sid))).toBe(true);
  });

  // NIM-850: the genuine Claude CLI writes a coarse `waiting` pid status that
  // fires transiently mid-turn (e.g. while blocked on a tool/MCP round-trip),
  // not just for real user prompts. AND it has no symmetric clear, so once set it
  // suppressed the "Thinking…" indicator for the rest of the turn. For
  // claude-code-cli sessions, session:waiting must NOT set the pending flag — the
  // flag is driven by the explicit prompt-lifecycle broadcasts (ai:askUserQuestion
  // / ai:requestUserInput, set AND cleared by the MCP handler). The session stays
  // "processing" so the indicator keeps showing between prompts.
  it('does NOT set the pending interactive prompt flag for claude-code-cli (NIM-850)', () => {
    const sid = uniqueSessionId('waiting-cli');
    seedRegistry([{ id: sid, provider: 'claude-code-cli', workspaceId: WS }]);

    const handler = handlers.get('ai-session-state:event');
    handler!({ type: 'session:waiting', sessionId: sid, workspacePath: WS });

    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);
    expect(store.get(sessionProcessingAtom(sid))).toBe(true);
  });
});

// NIM-850: the "awaiting input" flag for claude-code-cli AskUserQuestion is now
// owned by the explicit prompt-lifecycle broadcasts the MCP handler emits — set on
// ask, cleared on settle (answer OR cancel) — instead of the coarse, never-cleared
// pid `waiting` status. This locks the renderer contract those broadcasts rely on.
describe('AskUserQuestion prompt lifecycle (NIM-850)', () => {
  it('ai:askUserQuestion sets the pending flag; ai:askUserQuestionAnswered clears it', () => {
    const sid = uniqueSessionId('auq');
    const ask = handlers.get('ai:askUserQuestion');
    const answered = handlers.get('ai:askUserQuestionAnswered');
    expect(ask).toBeTypeOf('function');
    expect(answered).toBeTypeOf('function');

    ask!({ sessionId: sid, questionId: 'q1', questions: [] });
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);

    answered!({ sessionId: sid, questionId: 'q1' });
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);
  });
});

describe.each([
  ['session:completed'],
  ['session:error'],
  ['session:interrupted'],
])('lifecycle: %s', (type) => {
  it('clears both pending and processing atoms', () => {
    const sid = uniqueSessionId(`terminal-${type}`);
    store.set(sessionHasPendingInteractivePromptAtom(sid), true);
    store.set(sessionProcessingAtom(sid), true);

    const handler = handlers.get('ai-session-state:event');
    handler!({ type, sessionId: sid, workspacePath: WS });

    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);
    expect(store.get(sessionProcessingAtom(sid))).toBe(false);
  });

  // Regression coverage for nimbalyst#116. arcenik86 reported the "Thinking…"
  // indicator stayed pinned after the assistant finished and only cleared on
  // Cancel. Root cause: commit 4e5dd9e7 (fix for #231) added a workspace-routed
  // null-guard that silently dropped terminal events when the session was not
  // yet in `sessionRegistryAtom` — a startup race or post-HMR re-evaluation
  // where the lifecycle event arrives before the session list is hydrated.
  // Extended-thinking sessions (longer turns) reproduce the race more often.
  //
  // After the fix, terminal events MUST clear `sessionProcessingAtom` even
  // when (a) `workspacePath` is missing from the event payload AND (b) the
  // registry has no entry for the session yet. Both conditions are required
  // to exercise the regression — having either one populated would resolve
  // `ownedWorkspacePath` and avoid the null-guard.
  it(`clears sessionProcessingAtom even when workspacePath is missing AND session is not in registry (regression #116)`, () => {
    const sid = uniqueSessionId(`terminal-${type}-no-workspace`);
    store.set(sessionProcessingAtom(sid), true);
    store.set(sessionHasPendingInteractivePromptAtom(sid), true);

    const handler = handlers.get('ai-session-state:event');
    // No workspacePath on the event AND no registry entry for this sessionId.
    // Prior to the fix this combination dropped the event silently.
    handler!({ type, sessionId: sid });

    expect(store.get(sessionProcessingAtom(sid))).toBe(false);
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);
  });

  // Per @ghinkle's review on the closed PR #293: terminal events must ALSO
  // clear the workspace-scoped streaming flag in the no-workspacePath case,
  // not just the per-session atoms. The activity index records which
  // workspace this session belonged to when `markSessionStreamingAtom` fired
  // (during started / streaming / waiting), and `clearSessionStreamingAtom`
  // resolves through the index when its `workspacePath` argument is omitted.
  // Without this, the multi-project rail's "streaming" badge stayed on for
  // sessions in inactive projects even after they terminated.
  it(`clears workspace-scoped streaming flag in the no-workspacePath case (Greg's #293 review)`, async () => {
    const { markSessionStreamingAtom, globalSessionActivityAtom } = await import(
      '../atoms/sessionActivity'
    );
    const sid = uniqueSessionId(`terminal-${type}-streaming`);
    const inactiveProject = '/ws/inactive-project';

    // Seed the activity index by simulating an earlier started/streaming event
    // that DID carry a workspacePath.
    store.set(markSessionStreamingAtom, { sessionId: sid, workspacePath: inactiveProject });
    expect(store.get(globalSessionActivityAtom).get(inactiveProject)?.streaming.has(sid)).toBe(true);

    // Terminal event WITHOUT workspacePath - the registry also has no entry.
    const handler = handlers.get('ai-session-state:event');
    handler!({ type, sessionId: sid });

    // Streaming flag for the inactive project should now be cleared.
    expect(store.get(globalSessionActivityAtom).get(inactiveProject)?.streaming.has(sid) ?? false).toBe(false);
  });
});

describe('direct prompt events: AskUserQuestion', () => {
  it('ai:askUserQuestion sets pending true and pushes prompt', () => {
    const sid = uniqueSessionId('auq-set');
    const qid = 'q-1';
    const handler = handlers.get('ai:askUserQuestion');
    expect(handler).toBeTypeOf('function');
    handler!({ sessionId: sid, questionId: qid, questions: [{ q: 'pick' }] });

    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);
    const prompts = store.get(sessionPendingPromptsAtom(sid));
    expect(prompts).toHaveLength(1);
    expect(prompts[0].promptId).toBe(qid);
    expect(prompts[0].promptType).toBe('ask_user_question_request');
  });

  it('ai:askUserQuestionAnswered clears pending and removes prompt', () => {
    const sid = uniqueSessionId('auq-answer');
    const qid = 'q-1';
    handlers.get('ai:askUserQuestion')!({ sessionId: sid, questionId: qid, questions: [] });
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);

    handlers.get('ai:askUserQuestionAnswered')!({ sessionId: sid, questionId: qid });

    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);
    expect(store.get(sessionPendingPromptsAtom(sid))).toHaveLength(0);
  });

  // GitHub #1549. A question that is aborted or cancelled never produced an
  // answer, so nothing cleared this flag: the session kept advertising a widget
  // the transcript had already terminalized. Cancellation settles the prompt on
  // the same terms an answer does.
  it('ai:askUserQuestionCancelled clears pending and removes prompt', () => {
    const sid = uniqueSessionId('auq-cancel');
    const qid = 'q-1';
    const cancelled = handlers.get('ai:askUserQuestionCancelled');
    expect(cancelled).toBeTypeOf('function');

    handlers.get('ai:askUserQuestion')!({ sessionId: sid, questionId: qid, questions: [] });
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);

    cancelled!({ sessionId: sid, questionId: qid });

    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);
    expect(store.get(sessionPendingPromptsAtom(sid))).toHaveLength(0);
  });

  // Regression: the resolve handler removed only the settled prompt from the
  // array but hard-cleared the aggregate flag, so cancelling or answering Q1
  // stopped the sidebar advertising Q2. The flag has to be recomputed from
  // what is left.
  it('keeps the aggregate flag set when a sibling question is still pending', () => {
    const sid = uniqueSessionId('auq-two');
    handlers.get('ai:askUserQuestion')!({ sessionId: sid, questionId: 'q-1', questions: [] });
    handlers.get('ai:askUserQuestion')!({ sessionId: sid, questionId: 'q-2', questions: [] });
    expect(store.get(sessionPendingPromptsAtom(sid))).toHaveLength(2);

    handlers.get('ai:askUserQuestionCancelled')!({ sessionId: sid, questionId: 'q-1' });

    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);
    const remaining = store.get(sessionPendingPromptsAtom(sid));
    expect(remaining).toHaveLength(1);
    expect(remaining[0].promptId).toBe('q-2');

    handlers.get('ai:askUserQuestionCancelled')!({ sessionId: sid, questionId: 'q-2' });

    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);
    expect(store.get(sessionPendingPromptsAtom(sid))).toHaveLength(0);
  });

  // The array holds every interactive prompt kind, so a question settling must
  // not clear a tool permission the user has not answered yet.
  it('keeps the aggregate flag set when a tool permission is still pending', () => {
    const sid = uniqueSessionId('auq-perm');
    handlers.get('ai:askUserQuestion')!({ sessionId: sid, questionId: 'q-1', questions: [] });
    handlers.get('ai:toolPermission')!({ sessionId: sid, requestId: 'perm-1', request: { toolName: 'Bash' } });
    expect(store.get(sessionPendingPromptsAtom(sid))).toHaveLength(2);

    handlers.get('ai:askUserQuestionAnswered')!({ sessionId: sid, questionId: 'q-1' });

    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);
    expect(store.get(sessionPendingPromptsAtom(sid))).toHaveLength(1);
  });
});

describe('direct prompt events: ExitPlanMode', () => {
  it('ai:exitPlanModeConfirm sets pending true and pushes prompt', () => {
    const sid = uniqueSessionId('epm-set');
    const rid = 'epm-1';
    handlers.get('ai:exitPlanModeConfirm')!({ sessionId: sid, requestId: rid });

    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);
    const prompts = store.get(sessionPendingPromptsAtom(sid));
    expect(prompts).toHaveLength(1);
    expect(prompts[0].promptId).toBe(rid);
  });

  it('ai:exitPlanModeResolved clears pending and removes prompt', () => {
    const sid = uniqueSessionId('epm-resolve');
    const rid = 'epm-1';
    handlers.get('ai:exitPlanModeConfirm')!({ sessionId: sid, requestId: rid });

    handlers.get('ai:exitPlanModeResolved')!({ sessionId: sid, requestId: rid, approved: false });

    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);
    expect(store.get(sessionPendingPromptsAtom(sid))).toHaveLength(0);
  });
});

describe('direct prompt events: RequestUserInput', () => {
  const card = (providerToolCallId: string, toolName = 'PromptForUserInput') => ({
    type: 'tool_call', toolCall: { toolName, providerToolCallId },
  });
  let sid: string;
  beforeEach(() => { sid = uniqueSessionId('form'); });
  const show = (...messages: unknown[]) => store.set(sessionStoreAtom(sid), { id: sid, messages } as any);
  const open = (promptId: string) => handlers.get('ai:requestUserInput')!({ sessionId: sid, promptId, args: {} });
  const resolve = (promptId: string) => handlers.get('ai:requestUserInputResolved')!({ sessionId: sid, promptId });
  const accepted = (promptId: string) => store.set(refreshPendingPromptsAtom, sid, { promptType: 'request_user_input_request', promptId });
  const refresh = () => store.set(refreshPendingPromptsAtom, sid);
  const badge = () => store.get(sessionHasPendingInteractivePromptAtom(sid));

  it('clears a raw Codex resolve in a window without an accepted answer', () => {
    open('call_a');
    show(card('nimtc|call_a|900|0'), { type: 'user_message', createdAt: new Date(1) },
      card('nimtc|call_a|1000|0'), card('call_a', 'Bash'));
    resolve('call_a');
    expect(badge()).toBe(false);
  });

  it('clears a late unmatched waiter after the card resolved elsewhere', () => {
    const id = 'nimtc|call_a|1000|0';
    accepted('old');
    open('exec-wrong');
    show(card('old'), { type: 'user_message', createdAt: new Date(1) }, card(id));
    resolve(id);
    resolve('exec-wrong');
    expect(badge()).toBe(false);
  });

  const stopWithTranscriptOpen = () => {
    // An unviewed session can lose its messages in the terminal event's sweep.
    const release = sessionViewRetention.acquire(sid, WS);
    try {
      handlers.get('ai-session-state:event')!({ type: 'session:interrupted', sessionId: sid });
      expect(store.get(sessionStoreAtom(sid))?.messages.length).toBeGreaterThan(0);
      expect(badge()).toBe(false);
    } finally {
      release();
    }
  };

  it('does not relight either Claude form when their calls abort after Stop', () => {
    open('toolu_a');
    open('toolu_b');
    show(card('toolu_a'), card('toolu_b'));
    stopWithTranscriptOpen();
    resolve('toolu_a');
    expect(badge()).toBe(false);
    resolve('toolu_b');
    expect(badge()).toBe(false);
    expect(store.get(sessionPendingPromptsAtom(sid))).toHaveLength(0);
  });

  it('does not relight a Codex form when the raw waiter aborts after Stop', () => {
    open('call_a');
    show(card('nimtc|call_a|1000|0'));
    stopWithTranscriptOpen();
    resolve('call_a');
    expect(badge()).toBe(false);
  });

  it.each(['live', 'transcript only', 'replacement snapshot', 'unrelated waiter'])('keeps a sibling on a late raw resolve after acceptance (%s)', source => {
    const id = 'nimtc|call_a|1000|0';
    const waiter = source === 'unrelated waiter' ? 'exec-wrong' : 'call_a';
    open(waiter);
    if (source === 'live') open('call_b');
    show(card(id));
    resolve(id);
    accepted(id);
    if (source === 'transcript only') show(card(id), card('nimtc|call_b|1001|1'));
    if (source === 'replacement snapshot' || source === 'unrelated waiter') show(card('nimtc|call_b|1001|1'));
    resolve(waiter);
    expect(badge()).toBe(true);
  });

  it('does not apply a late raw id to a new transcript-only form reusing it', () => {
    const id = 'nimtc|item_0|1000|0';
    show(card(id));
    accepted(id);
    show(card('nimtc|item_0|2000|0'));
    refresh();
    resolve('item_0');
    expect(badge()).toBe(true);
  });

  it('does not hide a transcript-only permission sharing the raw waiter id', () => {
    open('call_a');
    show(card('nimtc|call_a|1000|0'), card('call_a', 'ToolPermission'));
    resolve('call_a');
    expect(badge()).toBe(true);
  });

  it.each(['PromptForUserInput', 'mcp__nimbalyst__PromptForUserInput', 'RequestUserInput'])(
    'ignores the answered %s across refreshes without hiding another card', name => {
      open('toolu_a');
      show(card('toolu_a', name));
      resolve('toolu_a');
      accepted('toolu_a');
      expect(badge()).toBe(false);
      refresh();
      expect(badge()).toBe(false);
      show(card('toolu_a', name), card('toolu_b'));
      refresh();
      resolve('toolu_a');
      expect(badge()).toBe(true);
    },
  );

  it('keeps a live sibling before its row arrives, even across duplicate resolves', () => {
    open('a');
    open('b');
    resolve('a');
    expect(badge()).toBe(true);
    accepted('a');
    resolve('a');
    refresh();
    expect(badge()).toBe(true);
    resolve('b');
    accepted('b');
    expect(badge()).toBe(false);
  });

  it('handles a late fallback with a different waiter id and reuse of the raw Codex id', () => {
    const id = 'nimtc|item_0|1000|0';
    open('exec-wrong');
    show(card(id));
    resolve(id);
    accepted(id);
    resolve('exec-wrong');
    refresh();
    expect(badge()).toBe(false);
    show(card(id), card('nimtc|item_0|2000|0'));
    refresh();
    expect(badge()).toBe(true);
  });

  it('does not record a client-abandoned call as an answer', () => {
    open('a');
    show(card('a'));
    resolve('a');
    refresh();
    expect(badge()).toBe(true);
  });

  it('forgets a previous answer when the same id is opened again', () => {
    open('a');
    resolve('a');
    accepted('a');
    open('a');
    refresh();
    expect(badge()).toBe(true);
    show(card('a'));
    resolve('a');
    refresh();
    expect(badge()).toBe(true);
  });

  it('does not revive earlier live entries after a turn end or later user message', () => {
    open('old');
    handlers.get('ai-session-state:event')!({ type: 'session:completed', sessionId: sid });
    open('a');
    resolve('a');
    expect(badge()).toBe(false);
    accepted('a');
    expect(badge()).toBe(false);
    open('b');
    open('c');
    show({ type: 'user_message', createdAt: new Date(Date.now() + 1) });
    resolve('b');
    expect(badge()).toBe(false);
    accepted('b');
    expect(badge()).toBe(false);
    expect(store.get(sessionPendingPromptsAtom(sid)).map(p => p.promptId)).toEqual(['old', 'c']);
  });

  it.each(['form', 'permission'])('preserves the other prompt with the same id after answering the %s', first => {
    open('shared');
    handlers.get('ai:toolPermission')!({ sessionId: sid, requestId: 'shared' });
    const answerForm = () => { resolve('shared'); accepted('shared'); };
    const answerPermission = () => handlers.get('ai:toolPermissionResolved')!({ sessionId: sid, requestId: 'shared' });
    if (first === 'form') answerForm();
    else answerPermission();
    expect(badge()).toBe(true);
    expect(store.get(sessionPendingPromptsAtom(sid))).toHaveLength(1);
    if (first === 'form') answerPermission();
    else answerForm();
    expect(badge()).toBe(false);
  });
});

describe('direct prompt events: ToolPermission', () => {
  it.each(['session:completed', 'session:error', 'session:interrupted'])(
    'does not revive a stale prompt from before %s in an unloaded session',
    type => {
      const sid = uniqueSessionId('tp-hidden');
      handlers.get('ai:askUserQuestion')!({ sessionId: sid, questionId: 'old', questions: [] });
      handlers.get('ai-session-state:event')!({ type, sessionId: sid });
      expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);

      handlers.get('ai:toolPermission')!({ sessionId: sid, requestId: 'new' });
      expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);
      handlers.get('ai:toolPermissionResolved')!({ sessionId: sid, requestId: 'new' });
      expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);
      store.set(refreshPendingPromptsAtom, sid);
      expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);
      // The badge must not delete the prompt from other consumers, e.g. voice mode.
      expect(store.get(sessionPendingPromptsAtom(sid)).map(p => p.promptId)).toEqual(['old']);

      handlers.get('ai:askUserQuestion')!({ sessionId: sid, questionId: 'sibling', questions: [] });
      handlers.get('ai:toolPermission')!({ sessionId: sid, requestId: 'next' });
      handlers.get('ai:toolPermissionResolved')!({ sessionId: sid, requestId: 'next' });
      expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);
    },
  );

  it.each([
    { type: 'interactive_prompt', interactivePrompt: { promptType: 'permission_request', requestId: 'p', status: 'pending' } },
    {
      type: 'interactive_prompt',
      interactivePrompt: { promptType: 'permission_request', requestId: 'p', status: 'pending' },
      toolCall: { toolName: 'ToolPermission', providerToolCallId: 'different' },
    },
    { type: 'tool_call', toolCall: { toolName: 'ToolPermission', arguments: { requestId: 'p' }, providerToolCallId: 'different' } },
    { type: 'tool_call', toolCall: { toolName: 'ToolPermission', providerToolCallId: 'p' } },
  ])('does not revive a resolved $type when an older transcript arrives', card => {
    const sid = uniqueSessionId('tp-late');
    handlers.get('ai:toolPermission')!({ sessionId: sid, requestId: 'p' });
    handlers.get('ai:toolPermissionResolved')!({ sessionId: sid, requestId: 'p' });
    store.set(sessionStoreAtom(sid), { id: sid, messages: [card] } as any);
    store.set(refreshPendingPromptsAtom, sid);
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);

    const other = uniqueSessionId('tp-other');
    store.set(sessionStoreAtom(other), { id: other, messages: [card] } as any);
    store.set(refreshPendingPromptsAtom, other);
    expect(store.get(sessionHasPendingInteractivePromptAtom(other))).toBe(true);
  });

  it('keeps a second live permission visible before its transcript row arrives', () => {
    const sid = uniqueSessionId('tp-parallel');
    for (const requestId of ['a', 'b']) handlers.get('ai:toolPermission')!({ sessionId: sid, requestId });
    store.set(refreshPendingPromptsAtom, sid);
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);
    handlers.get('ai:toolPermissionResolved')!({ sessionId: sid, requestId: 'a' });
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);
    handlers.get('ai:toolPermissionResolved')!({ sessionId: sid, requestId: 'a' });
    store.set(refreshPendingPromptsAtom, sid);
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);
    handlers.get('ai:toolPermissionResolved')!({ sessionId: sid, requestId: 'b' });
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);
  });

  it('leaves a live question alone even when its ID matches the permission', () => {
    const sid = uniqueSessionId('tp-question');
    handlers.get('ai:askUserQuestion')!({ sessionId: sid, questionId: 'p', questions: [] });
    handlers.get('ai:toolPermission')!({ sessionId: sid, requestId: 'p' });
    handlers.get('ai:toolPermissionResolved')!({ sessionId: sid, requestId: 'p' });
    store.set(refreshPendingPromptsAtom, sid);
    expect(store.get(sessionPendingPromptsAtom(sid)).map(p => p.promptType)).toEqual(['ask_user_question_request']);
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);
    handlers.get('ai:askUserQuestionAnswered')!({ sessionId: sid, questionId: 'p' });
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);
  });

  it('still sees another transcript-only permission until answered or superseded', () => {
    const sid = uniqueSessionId('tp-history');
    const card = (requestId: string) => ({ toolCall: { toolName: 'ToolPermission', arguments: { requestId } } });
    store.set(sessionStoreAtom(sid), { id: sid, messages: [card('b'), card('a')] } as any);
    handlers.get('ai:toolPermissionResolved')!({ sessionId: sid, requestId: 'a' });
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);
    store.set(refreshPendingPromptsAtom, sid);
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);
    store.set(sessionStoreAtom(sid), { id: sid, messages: [card('b'), { type: 'user_message' }, card('a')] } as any);
    store.set(refreshPendingPromptsAtom, sid);
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);
  });

  it('does not pin a live permission when a later user message abandons it', () => {
    const sid = uniqueSessionId('tp-abandoned');
    handlers.get('ai:toolPermission')!({ sessionId: sid, requestId: 'p' });
    const sent = store.get(sessionPendingPromptsAtom(sid))[0].createdAt;
    const userMessage = (createdAt: number) => ({ type: 'user_message', createdAt: new Date(createdAt) });
    store.set(sessionStoreAtom(sid), { id: sid, messages: [userMessage(sent - 1)] } as any);
    store.set(refreshPendingPromptsAtom, sid);
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);
    store.set(sessionStoreAtom(sid), { id: sid, messages: [userMessage(sent + 1)] } as any);
    store.set(refreshPendingPromptsAtom, sid);
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);
  });

  it('ai:toolPermission sets pending true and pushes prompt', () => {
    const sid = uniqueSessionId('tp-set');
    const rid = 'tp-1';
    handlers.get('ai:toolPermission')!({ sessionId: sid, requestId: rid, toolName: 'edit' });

    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);
    const prompts = store.get(sessionPendingPromptsAtom(sid));
    expect(prompts).toHaveLength(1);
    expect(prompts[0].promptType).toBe('permission_request');
  });

  it('ai:toolPermissionResolved clears pending and removes prompt', () => {
    const sid = uniqueSessionId('tp-resolve');
    const rid = 'tp-1';
    handlers.get('ai:toolPermission')!({ sessionId: sid, requestId: rid });

    handlers.get('ai:toolPermissionResolved')!({ sessionId: sid, requestId: rid });

    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);
    expect(store.get(sessionPendingPromptsAtom(sid))).toHaveLength(0);
  });
});

describe('direct prompt events: GitCommitProposal', () => {
  it('does not request user input for a proposal already approved automatically', () => {
    const sid = uniqueSessionId('gcp-auto');
    handlers.get('ai:gitCommitProposal')!({ sessionId: sid, proposalId: 'auto-1', autoApproved: true });

    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);
    expect(store.get(sessionPendingPromptsAtom(sid))).toHaveLength(0);
  });

  it('ai:gitCommitProposal sets pending true and pushes prompt', () => {
    const sid = uniqueSessionId('gcp-set');
    const pid = 'gcp-1';
    handlers.get('ai:gitCommitProposal')!({ sessionId: sid, proposalId: pid });

    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);
    expect(store.get(sessionPendingPromptsAtom(sid))).toHaveLength(1);
  });

  it('ai:gitCommitProposalResolved clears pending and removes prompt', () => {
    const sid = uniqueSessionId('gcp-resolve');
    const pid = 'gcp-1';
    handlers.get('ai:gitCommitProposal')!({ sessionId: sid, proposalId: pid });

    handlers.get('ai:gitCommitProposalResolved')!({ sessionId: sid, proposalId: pid });

    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(false);
    expect(store.get(sessionPendingPromptsAtom(sid))).toHaveLength(0);
  });
});

describe('regression: streaming after a pending prompt', () => {
  it('does not flip the indicator back to spinner', () => {
    const sid = uniqueSessionId('regression');
    // Simulate the bug-trigger sequence: AI emits AskUserQuestion (pending
    // becomes true), then a tail-end token chunk fires session:streaming.
    handlers.get('ai:askUserQuestion')!({ sessionId: sid, questionId: 'q', questions: [] });
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);

    handlers.get('ai-session-state:event')!({
      type: 'session:streaming',
      sessionId: sid,
      workspacePath: WS,
    });

    // Pending must remain true so SessionListItem keeps the warning icon.
    expect(store.get(sessionHasPendingInteractivePromptAtom(sid))).toBe(true);
  });
});

// Regression coverage for the user-reported bug on 2026-06-01: workstream
// parents stayed several rows down the TODAY group even though a child session
// had just received a new message. `workspaceSessionTurnActivityAtom` keys the
// sort by sessionId; before the fix the listener only bumped the activity
// timestamp for the child, never for its parent, so SessionHistory continued
// to sort the parent by its stale registry `updatedAt`.
describe('workstream sort: child activity bubbles to parent', () => {
  it('session:started for a child bumps the parent workstream\'s turn activity', () => {
    const parentId = uniqueSessionId('ws-parent');
    const rootId = uniqueSessionId('ws-root');
    const childId = uniqueSessionId('ws-child');
    seedRegistry([
      { id: rootId, childCount: 1 },
      { id: parentId, parentSessionId: rootId, childCount: 1 },
      { id: childId, parentSessionId: parentId },
    ]);

    const handler = handlers.get('ai-session-state:event');
    handler!({
      type: 'session:started',
      sessionId: childId,
      workspacePath: WS,
      timestamp: 5_000,
    });

    const turnsForWs = store.get(globalSessionTurnActivityAtom).get(WS);
    expect(turnsForWs?.get(childId)).toBe(5_000);
    expect(turnsForWs?.get(parentId)).toBe(5_000);
    expect(turnsForWs?.get(rootId)).toBe(5_000);
  });

  it('ai:message-logged for a child bumps only the child\'s relative-time label, not turn-activity', () => {
    // Per-message events deliberately do NOT bump `markSessionTurnActivityAtom`
    // (for the child or its workstream parent). Per-chunk writes to that atom
    // reopen the SessionHistory sort cascade and the `session-files:get-by-session`
    // storm that the May 28 perf fix (commit 3d613ecfc) eliminated. Parent
    // workstreams still rise to the top via the turn-boundary bumps in
    // session:started/waiting/completed.
    const parentId = uniqueSessionId('ws-parent-msg');
    const childId = uniqueSessionId('ws-child-msg');
    seedRegistry([
      { id: parentId, sessionType: 'workstream', childCount: 1 },
      { id: childId, parentSessionId: parentId },
    ]);

    const before = Date.now();
    handlers.get('ai:message-logged')!({
      sessionId: childId,
      direction: 'output',
      workspacePath: WS,
    });

    // Child relative-time label updates.
    const childLive = store.get(sessionLastActivityAtom(childId));
    expect(childLive).toBeGreaterThanOrEqual(before);

    // Parent does NOT bump per-message — neither label nor turn activity.
    const parentLive = store.get(sessionLastActivityAtom(parentId));
    expect(parentLive).toBe(0);
    const turnsForWs = store.get(globalSessionTurnActivityAtom).get(WS);
    expect(turnsForWs?.get(parentId)).toBeUndefined();
    expect(turnsForWs?.get(childId)).toBeUndefined();
  });

  it('session:completed for a child bumps the parent workstream\'s turn activity', () => {
    const parentId = uniqueSessionId('ws-parent-done');
    const childId = uniqueSessionId('ws-child-done');
    seedRegistry([
      { id: parentId, sessionType: 'workstream', childCount: 1 },
      { id: childId, parentSessionId: parentId },
    ]);

    handlers.get('ai-session-state:event')!({
      type: 'session:completed',
      sessionId: childId,
      workspacePath: WS,
      timestamp: 9_000,
    });

    const turnsForWs = store.get(globalSessionTurnActivityAtom).get(WS);
    expect(turnsForWs?.get(parentId)).toBe(9_000);
  });
});

// Burst contract test for the May 28 perf fix (commit 3d613ecfc). The original
// fix split the per-message label bump (`sessionLastActivityAtom`) from the
// turn-boundary sort bump (`markSessionTurnActivityAtom`). The Jun 2 regression
// (commit 3d78447dd) merged them back together inside `handleMessageLogged` and
// re-introduced the SessionHistory sort cascade and the
// `session-files:get-by-session` storm per streamed chunk. If this test fails,
// someone has added a per-message write to `markSessionTurnActivityAtom`
// (directly or via a helper like `bumpParentTurnActivity`). Don't relax it.
describe('contract: per-message events must not bump turn activity', () => {
  it('a burst of ai:message-logged events leaves turn activity untouched', () => {
    const sid = uniqueSessionId('burst-solo');
    seedRegistry([{ id: sid }]);

    const handler = handlers.get('ai:message-logged')!;
    for (let i = 0; i < 100; i++) {
      handler({ sessionId: sid, direction: 'output', workspacePath: WS });
    }

    // Per-row label may bump (fine — only the row's relative-time label re-renders).
    expect(store.get(sessionLastActivityAtom(sid))).toBeGreaterThan(0);

    // Sort-driving atom must be empty: SessionHistory's `liveOrderTimestampMap`
    // and `displayOrderTimestampMap` recompute on changes to this; per-chunk
    // writes here re-fire the sort cascade.
    const turnsForWs = store.get(globalSessionTurnActivityAtom).get(WS);
    expect(turnsForWs?.get(sid)).toBeUndefined();
  });

  it('a burst of ai:message-logged events does not bump the workstream parent\'s turn activity either', () => {
    const parentId = uniqueSessionId('burst-parent');
    const childId = uniqueSessionId('burst-child');
    seedRegistry([
      { id: parentId, sessionType: 'workstream', childCount: 1 },
      { id: childId, parentSessionId: parentId },
    ]);

    const handler = handlers.get('ai:message-logged')!;
    for (let i = 0; i < 100; i++) {
      handler({ sessionId: childId, direction: 'output', workspacePath: WS });
    }

    const turnsForWs = store.get(globalSessionTurnActivityAtom).get(WS);
    expect(turnsForWs?.get(childId)).toBeUndefined();
    expect(turnsForWs?.get(parentId)).toBeUndefined();
  });
});

describe('processing reconcile on terminal events', () => {
  it('heals a stuck processing session promptly when any session reaches a terminal state', async () => {
    vi.useFakeTimers();
    try {
      // A session whose processing atom is stuck true while the backend no longer
      // reports it running (getRunningSessionIds mock returns []). This stands in
      // for a meta-agent child whose terminal clear was missed, pinning the header.
      const stuck = uniqueSessionId('stuck');
      seedRegistry([{ id: stuck }]);
      store.set(sessionProcessingAtom(stuck), true);

      // A DIFFERENT session completing must trigger the debounced reconcile, which
      // re-derives processing atoms against the authoritative active set.
      const other = uniqueSessionId('other');
      const handler = handlers.get('ai-session-state:event')!;
      handler({ type: 'session:completed', sessionId: other, workspacePath: WS });

      expect(store.get(sessionProcessingAtom(stuck))).toBe(true); // not yet (debounced)
      await vi.advanceTimersByTimeAsync(700);
      expect(store.get(sessionProcessingAtom(stuck))).toBe(false); // healed by reconcile
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconcile heals a stuck child that is in sessionChildrenAtom but NOT the registry', async () => {
    vi.useFakeTimers();
    try {
      // The meta header (sessionOrChildProcessingAtom) reads children from
      // sessionChildrenAtom too. A meta-agent child can sit there while not being
      // a registry key (child-added patches it; archived children drop from the
      // list). The reconcile must still heal it, or the header stays stuck.
      const meta = uniqueSessionId('meta');
      const child = uniqueSessionId('child');
      seedRegistry([{ id: meta, sessionType: 'meta-agent' as SessionMeta['sessionType'] }]);
      store.set(sessionChildrenAtom(meta), [child]); // child known only via children atom
      store.set(sessionProcessingAtom(child), true); // stuck

      const handler = handlers.get('ai-session-state:event')!;
      handler({ type: 'session:completed', sessionId: meta, workspacePath: WS });
      await vi.advanceTimersByTimeAsync(700);

      expect(store.get(sessionProcessingAtom(child))).toBe(false); // healed via children union
    } finally {
      vi.useRealTimers();
    }
  });
});


describe('closed project transcript retention', () => {
  it('unloads streamed histories on close or completion while preserving an open project', () => {
    const apply = vi.spyOn(TranscriptStreamAccumulator.prototype, 'apply');
    const workspacePath = '/ws/cache-cleanup';
    const ids = ['idle', 'running', 'other'].map(uniqueSessionId);
    // The open project's session is on screen; unviewed ones are evicted.
    const releaseOther = sessionViewRetention.acquire(ids[2], '/other');
    try {
      for (const [index, sessionId] of ids.entries()) {
        store.set(sessionStoreAtom(sessionId), { id: sessionId, workspacePath: index === 2 ? '/other' : workspacePath, messages: [] } as any);
        handlers.get('transcript:event')!({ id: index + 1, sessionId, sequence: 1, createdAt: new Date(), eventType: 'assistant_message', searchableText: 'retained response', payload: {}, parentEventId: null, searchable: true, subagentId: null, provider: 'claude-code', providerToolCallId: null });
      }
      const accumulator = apply.mock.instances[0] as TranscriptStreamAccumulator;
      expect(accumulator.hasPendingFlush(ids[0])).toBe(true);
      store.set(sessionProcessingAtom(ids[1]), true);
      store.set(setSessionWorkspaceOpenAtom, { workspacePath, isOpen: false });
      expect(accumulator.hasPendingFlush(ids[0])).toBe(false);
      expect(accumulator.hasPendingFlush(ids[1])).toBe(true);
      expect(accumulator.hasPendingFlush(ids[2])).toBe(true);
      handlers.get('ai-session-state:event')!({ type: 'session:completed', sessionId: ids[1], workspacePath });
      expect(accumulator.hasPendingFlush(ids[1])).toBe(false);
      expect(accumulator.hasPendingFlush(ids[2])).toBe(true);
    } finally {
      apply.mockRestore();
      releaseOther();
      store.set(setSessionWorkspaceOpenAtom, { workspacePath, isOpen: true });
      for (const id of ids) store.set(sessionStoreAtom(id), null);
    }
  });
});

describe('transcript rebuild held behind the screen (#919)', () => {
  it('keeps the complete transcript and reloads when a newer generation streams in behind it', async () => {
    vi.useFakeTimers();
    const sessionId = uniqueSessionId('evicted');
    const workspacePath = '/ws/rebuild-hold';
    const old = [0, 1, 2].map((i) => ({
      id: 100 + i, sequence: i, createdAt: new Date(0), type: i % 2 ? 'assistant_message' : 'user_message',
      text: `m${i}`, subagentId: null, transcriptGeneration: 1,
    }));
    let land!: (data: unknown) => void;
    const aiLoadSession = vi.fn(() => new Promise((resolve) => { land = resolve; }));
    (window.electronAPI as any).aiLoadSession = aiLoadSession;
    store.set(sessionStoreAtom(sessionId), { id: sessionId, workspacePath, messages: old } as any);
    try {
      // Main evicted the session and rebuilds it from its first row.
      handlers.get('transcript:event')!({
        id: 200, sessionId, sequence: 0, transcriptGeneration: 2, createdAt: new Date(0), eventType: 'user_message',
        searchableText: 'm0', payload: { mode: 'agent', inputType: 'user' }, parentEventId: null, searchable: true,
        subagentId: null, provider: 'claude-code', providerToolCallId: null,
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(store.get(sessionStoreAtom(sessionId))?.messages).toBe(old);
      expect(aiLoadSession).toHaveBeenCalledWith(sessionId, workspacePath);
      land({ id: sessionId, workspacePath, messages: old.map((m) => ({ ...m, id: m.id + 100, transcriptGeneration: 2 })) });
      await vi.advanceTimersByTimeAsync(50);
      expect(store.get(sessionStoreAtom(sessionId))?.messages.map((m) => m.id)).toEqual([200, 201, 202]);
      expect(aiLoadSession).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      store.set(sessionStoreAtom(sessionId), null);
    }
  });
});

// GitHub #2063: main no longer streams a bulk rebuild's events; it announces
// the rebuild and each window reloads the sessions it holds.
describe('bulk transcript rebuild announced by main (#2063)', () => {
  it('reloads a held session that is not in the session list, and no other', async () => {
    const held = uniqueSessionId('rebuilt');
    const notHeld = uniqueSessionId('elsewhere');
    const workspacePath = '/ws/rebuilt';
    const old = [0, 1, 2].map((i) => ({
      id: 100 + i, sequence: i, createdAt: new Date(0), type: i % 2 ? 'assistant_message' : 'user_message',
      text: `m${i}`, subagentId: null, transcriptGeneration: 1,
    }));
    const rebuilt = [
      ...old.map((m) => ({ ...m, id: m.id + 100, transcriptGeneration: 2 })),
      { id: 203, sequence: 3, createdAt: new Date(1), type: 'assistant_message', text: 'm3', subagentId: null, transcriptGeneration: 2 },
    ];
    let land!: (data: unknown) => void;
    const aiLoadSession = vi.fn(() => new Promise((resolve) => { land = resolve; }));
    (window.electronAPI as any).aiLoadSession = aiLoadSession;
    store.set(sessionStoreAtom(held), { id: held, workspacePath, messages: old } as any);
    vi.useFakeTimers();
    try {
      handlers.get('transcript:session-reparsed')!({ sessionId: notHeld, transcriptGeneration: 2 });
      handlers.get('transcript:session-reparsed')!({ sessionId: held, transcriptGeneration: 2 });
      // The turn streams on before the reload lands; that event is held behind
      // the old snapshot and must not start a second reload.
      handlers.get('transcript:event')!({
        id: 203, sessionId: held, sequence: 3, transcriptGeneration: 2, createdAt: new Date(1), eventType: 'assistant_message',
        searchableText: 'm3', payload: { mode: 'agent' }, parentEventId: null, searchable: true,
        subagentId: null, provider: 'claude-code', providerToolCallId: null,
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(store.get(sessionStoreAtom(held))?.messages).toBe(old);
      land({ id: held, workspacePath, messages: rebuilt });
      await vi.advanceTimersByTimeAsync(50);
      expect(store.get(sessionStoreAtom(held))?.messages.map((m) => m.id)).toEqual([200, 201, 202, 203]);
      expect(aiLoadSession.mock.calls).toEqual([[held, workspacePath]]);
    } finally {
      vi.useRealTimers();
      store.set(sessionStoreAtom(held), null);
    }
  });
});

// A session left selected in a background window must still report that it
// finished: "selected" only counts as "being read" while the window is focused.
// Otherwise the debounced read-sync (hasUnread:false) also clears the tray /
// menu-bar hint that main set on session:completed.
describe('unread: selected session in an unfocused window', () => {
  function selectSession(sessionId: string): void {
    initWorkstreamState(WS);
    store.set(selectedWorkstreamAtom(WS), { type: 'session', id: sessionId });
  }

  function readSyncCalls(sessionId: string): unknown[] {
    const invoke = window.electronAPI.invoke as ReturnType<typeof vi.fn>;
    return invoke.mock.calls.filter(
      ([channel, id, payload]) =>
        channel === 'ai:updateSessionMetadata' && id === sessionId && payload?.metadata?.hasUnread === false,
    );
  }

  afterEach(() => {
    store.set(windowFocusedAtom, false);
    store.set(selectedWorkstreamAtom(WS), null);
  });

  it('marks the selected session unread and skips the read-sync while the window is unfocused', async () => {
    vi.useFakeTimers();
    try {
      const sid = uniqueSessionId('bg-selected');
      seedRegistry([{ id: sid }]);
      selectSession(sid);
      store.set(windowFocusedAtom, false);

      handlers.get('ai:message-logged')!({ sessionId: sid, direction: 'output', workspacePath: WS });
      await vi.advanceTimersByTimeAsync(6_000);

      expect(store.get(sessionUnreadAtom(sid))).toBe(true);
      expect(readSyncCalls(sid)).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the selected session read and syncs read state while the window is focused', async () => {
    vi.useFakeTimers();
    try {
      const sid = uniqueSessionId('fg-selected');
      seedRegistry([{ id: sid }]);
      selectSession(sid);
      store.set(windowFocusedAtom, true);

      handlers.get('ai:message-logged')!({ sessionId: sid, direction: 'output', workspacePath: WS });
      await vi.advanceTimersByTimeAsync(6_000);

      expect(store.get(sessionUnreadAtom(sid))).toBe(false);
      expect(readSyncCalls(sid)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the selected session unread when its window regains focus', () => {
    const sid = uniqueSessionId('refocus-selected');
    seedRegistry([{ id: sid }]);
    selectSession(sid);
    store.set(windowFocusedAtom, false);

    handlers.get('ai:message-logged')!({ sessionId: sid, direction: 'output', workspacePath: WS });
    expect(store.get(sessionUnreadAtom(sid))).toBe(true);

    store.set(windowFocusedAtom, true);

    expect(store.get(sessionUnreadAtom(sid))).toBe(true);
    expect(store.get(globalSessionActivityAtom).get(WS)?.unread.has(sid) ?? false).toBe(true);
    expect(readSyncCalls(sid)).toHaveLength(0);
  });
});

// A remote host session shown in Agent mode takes the local selection's place
// without changing it. Output for the local session underneath is not being
// read: it stays unread and no read state is written for it.
describe('unread: a remote host session shown in place of the local selection', () => {
  afterEach(() => {
    store.set(windowFocusedAtom, false);
    store.set(selectedHostSessionAtom(WS), null);
    store.set(selectedWorkstreamAtom(WS), null);
  });

  it('marks the hidden local session unread and writes no read state for it, then reads it again once the host session is closed', async () => {
    vi.useFakeTimers();
    try {
      const sid = uniqueSessionId('under-host');
      seedRegistry([{ id: sid }]);
      initWorkstreamState(WS);
      store.set(selectedWorkstreamAtom(WS), { type: 'session', id: sid });
      store.set(activeSessionIdAtom, sid);
      store.set(activeWorkspacePathAtom, WS);
      store.set(windowFocusedAtom, true);
      store.set(selectedHostSessionAtom(WS), 'host:h:s1');
      // No local session is the active one while the host session is shown.
      expect(store.get(activeSessionIdAtom)).toBeNull();

      handlers.get('ai:message-logged')!({ sessionId: sid, direction: 'output', workspacePath: WS });
      await vi.advanceTimersByTimeAsync(6_000);

      expect(store.get(sessionUnreadAtom(sid))).toBe(true);
      const invoke = window.electronAPI.invoke as ReturnType<typeof vi.fn>;
      const readWrites = invoke.mock.calls.filter(([channel, id, payload]) => channel === 'ai:updateSessionMetadata' && id === sid && payload?.metadata?.hasUnread === false);
      expect(readWrites).toHaveLength(0);
      // The stored local selection is exactly what it was, and it is active again once the host session is closed.
      expect(store.get(selectedWorkstreamAtom(WS))).toEqual({ type: 'session', id: sid });
      store.set(selectedHostSessionAtom(WS), null);
      expect(store.get(activeSessionIdAtom)).toBe(sid);
    } finally {
      vi.useRealTimers();
    }
  });
});

// With the multi-project rail one focused window hosts several projects, and
// only the one in `activeWorkspacePathAtom` is on screen. A session selected
// in a hidden rail project is not being read, even though the window has focus.
describe('unread: selected session in a hidden rail project', () => {
  const WS_A = '/ws/rail-a';
  const WS_B = '/ws/rail-b';

  function selectSessionIn(workspacePath: string, sessionId: string): void {
    initWorkstreamState(workspacePath);
    store.set(selectedWorkstreamAtom(workspacePath), { type: 'session', id: sessionId });
  }

  function hasUnreadWrites(sessionId: string): boolean[] {
    const invoke = window.electronAPI.invoke as ReturnType<typeof vi.fn>;
    return invoke.mock.calls
      .filter(([channel, id, payload]) =>
        channel === 'ai:updateSessionMetadata' && id === sessionId && typeof payload?.metadata?.hasUnread === 'boolean')
      .map(([, , payload]) => payload.metadata.hasUnread);
  }

  function isUnreadInActivity(workspacePath: string, sessionId: string): boolean {
    return store.get(globalSessionActivityAtom).get(workspacePath)?.unread.has(sessionId) ?? false;
  }

  function logOutput(sessionId: string, workspacePath: string): void {
    handlers.get('ai:message-logged')!({ sessionId, direction: 'output', workspacePath });
  }

  // The state a hidden-project answer leaves behind (see the first test of
  // this block), so a test can measure only what happens afterwards.
  function seedUnread(sessionId: string, workspacePath: string): void {
    store.set(sessionUnreadAtom(sessionId), true);
    store.set(markSessionUnreadAtom, { sessionId, workspacePath });
    expect(isUnreadInActivity(workspacePath, sessionId)).toBe(true);
  }

  afterEach(() => {
    store.set(windowFocusedAtom, false);
    store.set(multiProjectModeAtom, false);
    store.set(selectedWorkstreamAtom(WS_A), null);
    store.set(selectedWorkstreamAtom(WS_B), null);
  });

  it('marks a session unread when it answers while another rail project is visible in the focused window', async () => {
    vi.useFakeTimers();
    try {
      const sid = uniqueSessionId('rail-hidden');
      seedRegistry([{ id: sid, workspaceId: WS_A }]);
      store.set(multiProjectModeAtom, true);
      selectSessionIn(WS_A, sid);
      store.set(activeWorkspacePathAtom, WS_B);
      store.set(windowFocusedAtom, true);

      logOutput(sid, WS_A);
      await vi.advanceTimersByTimeAsync(6_000);

      expect(store.get(sessionUnreadAtom(sid))).toBe(true);
      expect(hasUnreadWrites(sid)).toContain(true);
      expect(hasUnreadWrites(sid)).not.toContain(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a hidden rail project session unread when the window regains focus on another project', () => {
    const sid = uniqueSessionId('rail-refocus');
    seedRegistry([{ id: sid, workspaceId: WS_A }]);
    store.set(multiProjectModeAtom, true);
    selectSessionIn(WS_A, sid);
    store.set(activeWorkspacePathAtom, WS_B);
    store.set(windowFocusedAtom, false);

    logOutput(sid, WS_A);
    expect(store.get(sessionUnreadAtom(sid))).toBe(true);

    store.set(windowFocusedAtom, true);

    expect(store.get(sessionUnreadAtom(sid))).toBe(true);
    expect(isUnreadInActivity(WS_A, sid)).toBe(true);
    expect(hasUnreadWrites(sid)).not.toContain(false);
  });

  // Only selecting the session reads it -- switching back to its project does not.
  it('keeps the selected session unread when its rail project becomes visible again', () => {
    const sid = uniqueSessionId('rail-switch-back');
    seedRegistry([{ id: sid, workspaceId: WS_A }]);
    store.set(multiProjectModeAtom, true);
    selectSessionIn(WS_A, sid);
    store.set(activeWorkspacePathAtom, WS_B);
    store.set(windowFocusedAtom, true);
    seedUnread(sid, WS_A);

    store.set(activeWorkspacePathAtom, WS_A);

    expect(store.get(sessionUnreadAtom(sid))).toBe(true);
    expect(isUnreadInActivity(WS_A, sid)).toBe(true);
    expect(hasUnreadWrites(sid)).not.toContain(false);
  });

  it('marks an unread session read when it is clicked while already selected', async () => {
    const sid = uniqueSessionId('rail-reclick');
    seedRegistry([{ id: sid, workspaceId: WS_A }]);
    store.set(multiProjectModeAtom, true);
    selectSessionIn(WS_A, sid);
    store.set(activeWorkspacePathAtom, WS_A);
    store.set(windowFocusedAtom, true);
    seedUnread(sid, WS_A);

    await store.set(selectSessionActionAtom, sid);

    expect(store.get(sessionUnreadAtom(sid))).toBe(false);
    expect(isUnreadInActivity(WS_A, sid)).toBe(false);
    expect(hasUnreadWrites(sid)).toContain(false);
  });

  it('does not let a pending read-sync clear the unread state set after the window lost focus', async () => {
    vi.useFakeTimers();
    try {
      const sid = uniqueSessionId('read-sync-race');
      seedRegistry([{ id: sid, workspaceId: WS_A }]);
      selectSessionIn(WS_A, sid);
      store.set(activeWorkspacePathAtom, WS_A);
      store.set(windowFocusedAtom, true);

      logOutput(sid, WS_A); // read branch: schedules the 5 s read-sync
      await vi.advanceTimersByTimeAsync(2_000);

      store.set(windowFocusedAtom, false);
      logOutput(sid, WS_A); // unread branch: hasUnread:true
      expect(store.get(sessionUnreadAtom(sid))).toBe(true);

      await vi.advanceTimersByTimeAsync(5_000);

      expect(hasUnreadWrites(sid).at(-1)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['focus loss', 'project switch'])('preserves completion after %s with no further output', async (reason) => {
    vi.useFakeTimers();
    try {
      const sid = uniqueSessionId('completion-read-sync');
      seedRegistry([{ id: sid, workspaceId: WS_A }]);
      selectSessionIn(WS_A, sid);
      store.set(activeWorkspacePathAtom, WS_A);
      store.set(windowFocusedAtom, true);
      logOutput(sid, WS_A);
      await vi.advanceTimersByTimeAsync(2_000);

      if (reason === 'focus loss') store.set(windowFocusedAtom, false);
      else store.set(activeWorkspacePathAtom, WS_B);
      handlers.get('ai-session-state:event')!({ type: 'session:completed', sessionId: sid, workspacePath: WS_A });
      await vi.advanceTimersByTimeAsync(5_000);

      expect(store.get(sessionUnreadAtom(sid))).toBe(true);
      expect(isUnreadInActivity(WS_A, sid)).toBe(true);
      expect(hasUnreadWrites(sid)).toEqual([true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rechecks visibility when a pending read-sync fires without further events', async () => {
    vi.useFakeTimers();
    try {
      const sid = uniqueSessionId('timer-visibility');
      seedRegistry([{ id: sid, workspaceId: WS_A }]);
      selectSessionIn(WS_A, sid);
      store.set(activeWorkspacePathAtom, WS_A);
      store.set(windowFocusedAtom, true);
      logOutput(sid, WS_A);
      store.set(windowFocusedAtom, false);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(hasUnreadWrites(sid)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the selected session read in single-project mode while its project is visible and focused', async () => {
    vi.useFakeTimers();
    try {
      const sid = uniqueSessionId('single-visible');
      seedRegistry([{ id: sid, workspaceId: WS_A }]);
      selectSessionIn(WS_A, sid);
      store.set(activeWorkspacePathAtom, WS_A);
      store.set(windowFocusedAtom, true);

      logOutput(sid, WS_A);
      await vi.advanceTimersByTimeAsync(6_000);

      expect(store.get(sessionUnreadAtom(sid))).toBe(false);
      expect(hasUnreadWrites(sid)).toEqual([false]);
    } finally {
      vi.useRealTimers();
    }
  });
});
