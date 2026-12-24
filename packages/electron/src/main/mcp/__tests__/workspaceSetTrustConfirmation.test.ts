// @vitest-environment node
//
// An agent could change what agents may do in a project the user never opened
// with it: workspace_set_trust took any path. A change to another project now
// waits for the user, whatever the permission mode, and only a live yes counts.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventEmitter } from 'node:events';

const h = vi.hoisted(() => ({
  permissions: { permissionMode: 'bypass-all', allowAllUsesClassifier: false } as Record<string, unknown>,
  setWorkspaceTrusted: vi.fn(),
  rows: [] as Array<{ kind: 'use' | 'result'; toolUseId: string; input?: any; result?: any; isError?: boolean }>,
  pending: vi.fn(),
  sessions: {} as Record<string, { provider: string; workspacePath: string; title?: string }>,
}));

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    ipcMain: new EventEmitter(),
    app: (await import('../../../../test-stubs/privateUserData')).testApp,
    BrowserWindow: { getAllWindows: () => [] },
  };
});
vi.mock('../../utils/store', () => ({
  getWorkspaceState: () => ({ agentPermissions: h.permissions }),
  setWorkspaceTrusted: h.setWorkspaceTrusted,
}));
vi.mock('../../utils/logger', () => ({
  logger: { store: { info: vi.fn(), warn: vi.fn() }, main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
}));
vi.mock('../../services/StytchAuthService', () => ({}));
vi.mock('../../services/analytics/applyAnalyticsEnabled', () => ({ applyAnalyticsEnabled: vi.fn() }));
vi.mock('../../services/sync/transcriptBackfill', () => ({ transcriptBackfill: {} }));
vi.mock('../../services/sync/otherDeviceGate', () => ({ otherDeviceGate: {} }));
vi.mock('../../services/PersonalSyncProfiles', () => ({ persistActivePersonalSyncProfile: vi.fn() }));
vi.mock('../../services/TrackerSyncManager', () => ({ setTrackerIssueKeyPrefix: vi.fn() }));
vi.mock('../../services/SessionNamingService', () => ({ SessionNamingService: {} }));
vi.mock('../../services/FeatureUsageService', () => ({ FeatureUsageService: {}, FEATURES: {} }));
vi.mock('../../services/extensionInventory', () => ({ buildExtensionInventory: vi.fn(), scanInstalledExtensions: vi.fn() }));
vi.mock('../../extensions/backendModuleLifecycle', () => ({}));
vi.mock('../../theme/ThemeManager', () => ({}));
vi.mock('../../window/EmptyWindow', () => ({ openProjectWindow: vi.fn() }));
vi.mock('../../services/NotificationService', () => ({ notificationService: { showBlockedNotification: vi.fn() } }));
vi.mock('../../services/ai/pendingPromptPersistence', () => ({ setSessionPendingPrompt: async (...args: unknown[]) => { h.pending(...args); } }));
vi.mock('../../services/ai/claudeCliUserPromptLog', () => ({ broadcastMessageLogged: vi.fn() }));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({
  getSessionStateManager: () => ({ updateActivity: async () => {}, isSessionActive: () => true }),
}));
vi.mock('@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository', () => ({ TranscriptMigrationRepository: { hasService: () => false } }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: async (id: string) => h.sessions[id] ?? null },
}));
vi.mock('../tools/interactivePromptTranscript', () => ({
  persistInteractivePromptToolUse: async (row: any) => { h.rows.push({ kind: 'use', ...row }); },
  persistInteractivePromptToolResult: async (row: any) => { h.rows.push({ kind: 'result', ...row }); },
}));

import { ipcMain } from 'electron';
import { dispatchSettingsTool } from '../settingsServer';
import { HOST_CONFIRMATION_TIMEOUT_MS } from '../tools/hostConfirmation';

const ipc = ipcMain as unknown as EventEmitter;
const OWN = '/projects/own';
const OTHER = '/projects/other';
let n = 0;
let session = '';

const call = (
  workspacePath: string,
  opts: { sessionId?: string; signal?: AbortSignal; claimed?: string; ownProject?: string } = {},
) => dispatchSettingsTool(
  'workspace_set_trust',
  { workspacePath, trusted: true, mode: 'bypass-all', allowAllUsesClassifier: false },
  opts.sessionId ?? session,
  opts.claimed ?? OWN,
  {
    request: { params: { _meta: { progressToken: 1 } } },
    extra: { signal: opts.signal, sendNotification: vi.fn(async () => {}) },
    ownProject: 'ownProject' in opts ? opts.ownProject : OWN,
  },
);

/** The confirmation card, once it is on screen and its waiter is listening. */
async function card() {
  await vi.waitFor(() => expect(h.rows.some((row) => row.kind === 'use')).toBe(true));
  const row = h.rows.find((r) => r.kind === 'use')!;
  return { ...row, channel: `request-user-input-response:${session}:${row.toolUseId}` };
}
const answer = (channel: string, payload: unknown) => ipc.emit(channel, null, payload);
const yes = { answers: { allow: { type: 'confirm', value: true } }, respondedBy: 'desktop' };

beforeEach(() => {
  session = `trust-${++n}`;
  h.sessions = { [session]: { provider: 'claude-code', workspacePath: OWN, title: 'Asker' } };
  h.rows.length = 0;
  vi.clearAllMocks();
});
afterEach(() => {
  vi.useRealTimers();
  ipc.removeAllListeners();
});

describe('workspace_set_trust on another project', () => {
  it('changes nothing until the user says yes, even when every permission mode is bypass-all', async () => {
    const pending = call(OTHER);
    const { channel, input } = await card();
    expect(h.setWorkspaceTrusted).not.toHaveBeenCalled();
    // The user has to be able to see which project and what it would become.
    expect(JSON.stringify(input)).toContain(OTHER);
    expect(JSON.stringify(input)).toContain('Allow everything');

    answer(channel, yes);
    expect((await pending).isError).toBe(false);
    expect(h.setWorkspaceTrusted).toHaveBeenCalledExactlyOnceWith(OTHER, true, 'bypass-all', false);
  });

  it.each([
    ['a no', { answers: { allow: { type: 'confirm', value: false } } }],
    ['a cancel', { cancelled: true }],
    ['a new message sent instead of an answer', { cancelled: true, reason: 'superseded' }],
    ['an answer to some other form', { answers: { ok: { type: 'confirm', value: true } } }],
    ['a cancel that also carries a yes', { ...yes, cancelled: true }],
  ])('leaves trust alone after %s', async (_label, payload) => {
    const pending = call(OTHER);
    answer((await card()).channel, payload);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not changed');
    expect(h.setWorkspaceTrusted).not.toHaveBeenCalled();
  });

  it('leaves trust alone when nobody answers, and a later yes does nothing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = call(OTHER);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const { channel, toolUseId } = await card();
    vi.advanceTimersByTime(HOST_CONFIRMATION_TIMEOUT_MS);
    expect((await pending).isError).toBe(true);
    // Closed on screen too, so there is nothing left to click.
    expect(h.rows).toContainEqual(expect.objectContaining({ kind: 'result', toolUseId, isError: true }));
    answer(channel, yes);
    expect(ipc.listenerCount(channel)).toBe(0);
    expect(h.setWorkspaceTrusted).not.toHaveBeenCalled();
  });

  it('leaves trust alone when the agent is stopped while the card is open', async () => {
    const controller = new AbortController();
    const pending = call(OTHER, { signal: controller.signal });
    const { channel } = await card();
    controller.abort();
    expect((await pending).isError).toBe(true);
    answer(channel, yes);
    expect(h.setWorkspaceTrusted).not.toHaveBeenCalled();
    expect(h.pending).toHaveBeenLastCalledWith(session, false);
  });

  it('is refused for a caller with no session to ask in', async () => {
    for (const sessionId of ['', 'gone']) {
      expect((await call(OTHER, { sessionId })).isError).toBe(true);
    }
    expect(h.rows).toEqual([]);
    expect(h.setWorkspaceTrusted).not.toHaveBeenCalled();
  });

  it('is refused for the launch token, whose project is only a claim', async () => {
    expect((await call(OTHER, { sessionId: '', claimed: OTHER, ownProject: undefined })).isError).toBe(true);
    expect(h.setWorkspaceTrusted).not.toHaveBeenCalled();
  });

  it('shows control characters in the path instead of letting them format the card', async () => {
    const pending = call('/projects/x\n\nSafe to allow\u202e');
    const { channel, input } = await card();
    expect(input.fields[0].description).toContain('/projects/x\\u{a}\\u{a}Safe to allow\\u{202e}.');
    answer(channel, { cancelled: true });
    await pending;
  });
});

it("changes the caller's own project without asking, as before", async () => {
  expect((await call(`${OWN}/`)).isError).toBe(false);
  expect(h.setWorkspaceTrusted).toHaveBeenCalledOnce();
  expect(h.rows).toEqual([]);
});
