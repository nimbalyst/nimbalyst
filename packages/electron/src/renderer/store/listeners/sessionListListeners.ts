/**
 * Centralized IPC listeners for session list events
 *
 * Follows the pattern from centralized-ipc-listener-architecture.md:
 * - Components NEVER subscribe to IPC events directly
 * - Central listeners update atoms
 * - Components read from atoms
 */

import { store } from '../index';
import { sessionBackgroundTasksAtom, type BackgroundTaskSummary } from '../atoms/sessionBackgroundTasks';
import {
  refreshSessionListAtom,
  sessionListWorkspaceAtom,
  sessionRegistryAtom,
  sessionStoreAtom,
  updateSessionStoreAtom,
  sessionChildrenAtom,
  sessionParentIdAtom,
} from '../atoms/sessions';
import { dropWorkstreamResources, workstreamStateAtom } from '../atoms/workstreamState';
import { MCP_APP_SESSIONS_ENDED, MCP_APP_TABS_CLOSE, parseMcpAppTabId } from '../../../shared/mcpAppDisplay';
import { closeMcpAppTabsForSessions } from '../../services/mcpAppDisplays';
import { sessionRefMapAtom, type SessionRefMeta } from '@nimbalyst/runtime/ui/AgentTranscript/session/sessionRefAtoms';

// Track pending refresh to debounce rapid-fire events
let pendingRefreshTimer: NodeJS.Timeout | null = null;
const DEBOUNCE_MS = 150; // Debounce rapid refreshes within 150ms

/**
 * Initialize session list IPC listeners.
 * Should be called once at app startup.
 */
export function initSessionListListeners(): () => void {
  const cleanups: Array<() => void> = [];

  cleanups.push(window.electronAPI.on(MCP_APP_SESSIONS_ENDED, (ids: string[]) => {
    const sessionIds = new Set(ids);
    window.dispatchEvent(new CustomEvent(MCP_APP_TABS_CLOSE, { detail: sessionIds }));
    dropWorkstreamResources(id => {
      const call = parseMcpAppTabId(id);
      return !!call && sessionIds.has(call.sessionId);
    });
    closeMcpAppTabsForSessions(sessionIds);
  }));

  // Handle session list refresh requests (e.g., from mobile sync, session creation)
  const handleRefreshRequest = (data: { workspacePath: string; sessionId?: string }) => {
    const { workspacePath } = data;

    // Only refresh if the event is for the current workspace
    const currentWorkspace = store.get(sessionListWorkspaceAtom);
    if (currentWorkspace !== workspacePath) {
      return;
    }

    // Clear any pending refresh
    if (pendingRefreshTimer) {
      clearTimeout(pendingRefreshTimer);
    }

    // Debounce: Only refresh after 150ms of no more events
    pendingRefreshTimer = setTimeout(async () => {
      pendingRefreshTimer = null;

      // Trigger atom refresh which queries database
      await store.set(refreshSessionListAtom);
    }, DEBOUNCE_MS);
  };

  cleanups.push(
    window.electronAPI.on('sessions:refresh-list', handleRefreshRequest)
  );

  // Handle targeted session metadata updates (e.g., phase/tags from MCP tools)
  // Updates the registry entry directly without a full refresh
  const handleSessionUpdated = (sessionId: string, updates: Record<string, unknown>) => {
    // Speed belongs to the open composer, not the session list.
    const tier = updates.codexServiceTier;
    if (tier === 'priority' || tier === 'default' || tier === null) {
      const session = store.get(sessionStoreAtom(sessionId));
      if (session) {
        store.set(updateSessionStoreAtom, {
          sessionId, updates: { metadata: { ...session.metadata, codexServiceTier: tier } },
        });
      }
      if (Object.keys(updates).length === 1) return;
    }
    // The Agent mode header reads the pin from the open session, not the registry.
    if (typeof updates.isPinned === 'boolean' && store.get(sessionStoreAtom(sessionId))) {
      store.set(updateSessionStoreAtom, { sessionId, updates: { isPinned: updates.isPinned } });
    }
    // console.log('[sessionListListeners] session-updated received:', sessionId, updates);
    // Live-only drain state; it is not a registry field, so a list refresh cannot drop it.
    if (Array.isArray(updates.backgroundTasks)) {
      store.set(sessionBackgroundTasksAtom(sessionId), updates.backgroundTasks as BackgroundTaskSummary[]);
      if (Object.keys(updates).length === 1) return;
    }
    const registry = new Map(store.get(sessionRegistryAtom));
    const meta = registry.get(sessionId);
    if (meta) {
      registry.set(sessionId, {
        ...meta,
        ...(updates.phase !== undefined && { phase: updates.phase as string }),
        ...(updates.tags !== undefined && { tags: updates.tags as string[] }),
        ...(updates.title !== undefined && { title: updates.title as string }),
        ...(updates.provider !== undefined && { provider: updates.provider as string }),
        ...((updates.externalSource === 'claude-code' || updates.externalSource === 'openai-codex') && { externalSource: updates.externalSource }),
        ...(typeof updates.externalLastActivityAt === 'number' && { externalLastActivityAt: updates.externalLastActivityAt }),
        ...(updates.model !== undefined && { model: updates.model as string }),
        ...(updates.sessionType !== undefined && {
          sessionType: updates.sessionType as 'session' | 'workstream' | 'blitz' | 'voice'
        }),
        ...(updates.agentRole !== undefined && { agentRole: updates.agentRole as 'standard' | 'meta-agent' }),
        ...(updates.createdBySessionId !== undefined && { createdBySessionId: updates.createdBySessionId as string | null }),
        ...(updates.parentSessionId !== undefined && { parentSessionId: updates.parentSessionId as string | null }),
        ...(updates.worktreeId !== undefined && { worktreeId: updates.worktreeId as string | null }),
        ...(updates.childCount !== undefined && { childCount: updates.childCount as number }),
        ...(updates.descendantCount !== undefined && { descendantCount: updates.descendantCount as number }),
        ...(updates.updatedAt !== undefined && { updatedAt: updates.updatedAt as number }),
        ...(updates.isArchived !== undefined && { isArchived: updates.isArchived as boolean }),
        ...(updates.isPinned !== undefined && { isPinned: updates.isPinned as boolean }),
      });
      store.set(sessionRegistryAtom, registry);
    }
  };

  cleanups.push(
    window.electronAPI.on('sessions:session-updated', handleSessionUpdated)
  );

  // Handle linked tracker item changes (from tracker_link_session, tracker_link_file, auto-linking)
  const handleLinkedTrackerChanged = (data: { sessionId: string; linkedTrackerItemIds: string[] }) => {
    const registry = new Map(store.get(sessionRegistryAtom));
    const meta = registry.get(data.sessionId);
    if (meta) {
      registry.set(data.sessionId, {
        ...meta,
        linkedTrackerItemIds: data.linkedTrackerItemIds,
      });
      store.set(sessionRegistryAtom, registry);
    }
  };

  cleanups.push(
    window.electronAPI.on('session-linked-tracker-changed', handleLinkedTrackerChanged)
  );

  // Handle worktree session creation from mobile - set workstream state so desktop groups it
  const handleWorktreeSessionCreated = (data: { sessionId: string; worktreeId: string }) => {
    store.set(workstreamStateAtom(data.sessionId), {
      type: 'worktree',
      worktreeId: data.worktreeId,
    });
  };

  cleanups.push(
    window.electronAPI.on('worktree:session-created', handleWorktreeSessionCreated)
  );

  // Handle child-session-added events from main-process flows like spawn_session.
  // The general `sessions:refresh-list` only refreshes `sessionRegistryAtom`.
  // Workstream tab strip and per-parent groupings read `sessionChildrenAtom`
  // and `workstreamStateAtom.childSessionIds`, which we have to patch so the
  // new child shows up without remounting the workstream panel.
  // Fire-and-forget: do NOT change activeChildId — the parent user shouldn't
  // have focus stolen by a sibling spawned in the background.
  const handleChildAdded = (data: {
    workspacePath: string;
    parentSessionId: string;
    childSessionId: string;
  }) => {
    const { workspacePath, parentSessionId, childSessionId } = data;

    const currentWorkspace = store.get(sessionListWorkspaceAtom);
    if (currentWorkspace !== workspacePath) {
      return;
    }

    // 1. Patch the parent's children list (deduped).
    const currentChildren = store.get(sessionChildrenAtom(parentSessionId));
    const isNewChild = !currentChildren.includes(childSessionId);
    if (isNewChild) {
      store.set(sessionChildrenAtom(parentSessionId), [...currentChildren, childSessionId]);
    }

    // 2. Tell the child who its parent is so derived atoms resolve correctly.
    store.set(sessionParentIdAtom(childSessionId), parentSessionId);

    // 3. Mirror the change into the unified workstream state so the workstream
    //    tab strip (which reads childSessionIds) sees the new child.
    const workstreamState = store.get(workstreamStateAtom(parentSessionId));
    if (!workstreamState.childSessionIds.includes(childSessionId)) {
      store.set(workstreamStateAtom(parentSessionId), {
        type: 'workstream',
        childSessionIds: [...workstreamState.childSessionIds, childSessionId],
      });
    }

    // 4. Bump the parent's childCount in the session registry. SessionHistory's
    //    left-pane workstream tree decides whether to refetch its child cache by
    //    comparing cachedChildren.length against parent.childCount, so without
    //    this bump the new child stays invisible until something else mutates
    //    the registry (or the user toggles the disclosure). Why: this listener
    //    fires before the debounced sessions:refresh-list re-queries the DB,
    //    and we cannot rely on that race winning.
    const registry = new Map(store.get(sessionRegistryAtom));
    const parentMeta = registry.get(parentSessionId);
    if (parentMeta && isNewChild) {
      registry.set(parentSessionId, {
        ...parentMeta,
        childCount: (parentMeta.childCount ?? 0) + 1,
        descendantCount: (parentMeta.descendantCount ?? parentMeta.childCount ?? 0) + 1,
      });
      const seen = new Set([parentSessionId]);
      let ancestorId = parentMeta.parentSessionId;
      while (ancestorId && !seen.has(ancestorId)) {
        seen.add(ancestorId);
        const ancestor = registry.get(ancestorId);
        if (!ancestor) break;
        registry.set(ancestorId, { ...ancestor, descendantCount: (ancestor.descendantCount ?? ancestor.childCount ?? 0) + 1 });
        const state = store.get(workstreamStateAtom(ancestorId));
        store.set(workstreamStateAtom(ancestorId), { childSessionIds: [...new Set([...state.childSessionIds, childSessionId])] });
        ancestorId = ancestor.parentSessionId;
      }
      store.set(sessionRegistryAtom, registry);
    }
  };

  cleanups.push(
    window.electronAPI.on('sessions:child-added', handleChildAdded)
  );

  // Mirror the session registry into the runtime `sessionRefMapAtom` so
  // transcript `SessionReferenceChip`s (used by cross-session tool widgets and
  // bare-UUID autolinks) can resolve a session's live title/phase without
  // reaching into electron store atoms. Runs once now and on every registry
  // change.
  const mirrorSessionRefs = () => {
    const registry = store.get(sessionRegistryAtom);
    const next = new Map<string, SessionRefMeta>();
    for (const meta of registry.values()) {
      next.set(meta.id, {
        id: meta.id,
        title: meta.title,
        phase: meta.phase,
        provider: meta.provider,
        isAwaitingInput: meta.hasPendingInteractivePrompt || undefined,
      });
    }
    store.set(sessionRefMapAtom, next);
  };
  mirrorSessionRefs();
  cleanups.push(store.sub(sessionRegistryAtom, mirrorSessionRefs));

  // Cleanup function
  return () => {
    // Clear pending timer
    if (pendingRefreshTimer) {
      clearTimeout(pendingRefreshTimer);
      pendingRefreshTimer = null;
    }

    // Remove IPC listeners
    cleanups.forEach(fn => fn?.());
  };
}
