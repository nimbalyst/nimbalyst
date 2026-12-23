// @vitest-environment node
import { EventEmitter } from 'node:events';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { ExtensionToolPresented } from '@nimbalyst/runtime/ai/server/transcript/parsers/extensionToolRows';
import { publishSubtreeArchive } from '../../services/sessionHierarchy';
import { handleExtensionTool } from '../tools/extensionToolHandler';
import { initializeExtensionToolInteractions, resolveInteractiveExtensionToolCallId } from '../tools/extensionToolInteractions';

const mocks = vi.hoisted(() => ({
  db: { query: vi.fn() },
  contents: { mainFrame: {}, isDestroyed: () => false, send: vi.fn() },
  window: null as unknown as { id: number },
  getTools: vi.fn(), getSession: vi.fn(), renderTool: vi.fn(),
  extensionEnabled: vi.fn(() => true),
  pendingPrompt: vi.fn(async () => {}),
  stateManager: { subscribe: vi.fn(), updateActivity: vi.fn(async () => {}), isSessionActive: vi.fn(() => true) },
  handlers: new Map<string, (...args: any[]) => any>(), notifications: new Map<string, (...args: any[]) => void>(),
  scheduleMaintenance: vi.fn(),
  projectionExists: vi.fn(() => true),
}));
vi.mock('electron', () => ({ BrowserWindow: {
  fromId: () => mocks.window,
  fromWebContents: (contents: object) => contents === mocks.contents ? mocks.window : null,
} }));
vi.mock('../mcpWorkspaceResolver', () => ({
  findWindowIdForWorkspacePath: async () => 7,
  getAvailableExtensionTools: mocks.getTools,
  getAvailableBackendTools: async () => [],
  documentStateBySession: new Map(),
}));
vi.mock('../rendererRequest', () => ({ requestFromRenderer: mocks.renderTool }));
vi.mock('../tools/agentBrowserTabs', () => ({ isBrowserExtensionTool: () => false }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({ AISessionsRepository: { get: mocks.getSession } }));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({ getSessionStateManager: () => mocks.stateManager }));
vi.mock('@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository', () => ({
  TranscriptMigrationRepository: { getService: () => ({
    findToolCallByProviderId: async () => mocks.projectionExists() ? { id: 42 } : null,
  }) },
}));
vi.mock('../../database/initialize', () => ({ getDatabase: () => mocks.db }));
vi.mock('../../services/ai/pendingPromptPersistence', () => ({ setSessionPendingPrompt: mocks.pendingPrompt }));
vi.mock('../../services/startupMaintenanceGate', () => ({ runWhenFirstUsable: mocks.scheduleMaintenance }));
vi.mock('../../window/WindowManager', () => ({ findWindowByWorkspace: () => mocks.window }));
vi.mock('../../utils/store', () => ({
  getExtensionEnabled: mocks.extensionEnabled,
  getExtensionSettings: () => ({ 'example.forms': { enabled: mocks.extensionEnabled() } }),
}));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, cb: (...args: any[]) => any) => mocks.handlers.set(channel, cb),
  safeOn: (channel: string, cb: (...args: any[]) => void) => mocks.notifications.set(channel, cb),
}));

const sessionId = 'forms-session';
const workspacePath = '/forms';
const extensionId = 'example.forms';
const tool = { extensionId, name: 'forms.choose', interactive: true, hasTranscriptWidget: true };
const origin = { sender: mocks.contents, senderFrame: mocks.contents.mainFrame };
let db: PGlite;
let onSessionState: (event: { type: string; sessionId: string }) => void;
let reconcileOnStartup: () => Promise<void>;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE ai_sessions(id TEXT PRIMARY KEY, is_archived BOOLEAN, workspace_id TEXT);
    CREATE TABLE ai_agent_messages (
      id SERIAL PRIMARY KEY, session_id TEXT REFERENCES ai_sessions(id), source TEXT, direction TEXT,
      content TEXT, created_at TIMESTAMPTZ, provider_message_id TEXT, hidden BOOLEAN, metadata JSONB
    );
    INSERT INTO ai_sessions VALUES ('forms-session', FALSE, '/forms');
  `);
  mocks.db.query.mockImplementation((...args: Parameters<PGlite['query']>) => db.query(...args));
  mocks.window = Object.assign(new EventEmitter(), { id: 7, isDestroyed: () => false, webContents: mocks.contents });
  initializeExtensionToolInteractions();
  onSessionState = mocks.stateManager.subscribe.mock.calls[0][0];
  reconcileOnStartup = mocks.scheduleMaintenance.mock.calls[0][1];
});

afterAll(async () => { await db?.close(); });

beforeEach(async () => {
  vi.clearAllMocks();
  await db.exec('DELETE FROM ai_agent_messages; UPDATE ai_sessions SET is_archived = FALSE;');
  mocks.getTools.mockResolvedValue([tool]);
  mocks.extensionEnabled.mockReturnValue(true);
  mocks.projectionExists.mockReturnValue(true);
  mocks.getSession.mockResolvedValue({ id: sessionId, provider: 'claude-code', workspacePath });
  mocks.renderTool.mockResolvedValue({ status: 'responded', response: { success: true, data: { label: 'Choose' } } });
});

function call(id: string, signal?: AbortSignal) {
  return handleExtensionTool('forms_choose', 'forms_choose', { topic: 'sample' }, sessionId, workspacePath, undefined,
    { params: { _meta: { 'claudecode/toolUseId': id } } }, { signal });
}

async function getPresented(): Promise<ExtensionToolPresented> {
  const { rows } = await db.query<{ content: string }>("SELECT content FROM ai_agent_messages WHERE source = 'extension-tool-presented'");
  return JSON.parse(rows[0]?.content ?? 'null');
}

async function waitingCall() {
  const result = call('toolu_form');
  await vi.waitFor(() => expect(mocks.pendingPrompt).toHaveBeenCalledWith(sessionId, true, 'decision'));
  return { result, presented: await getPresented() };
}

it('publishes one interactive call and accepts submission via the owning renderer over IPC', async () => {
  const { result, presented } = await waitingCall();
  expect(presented).toMatchObject({ type: 'extension_tool_presented', version: 1, extensionId,
    callId: 'toolu_form', toolName: 'mcp__nimbalyst-forms__forms_choose', presented: { success: true, data: { label: 'Choose' } } });
  const check = mocks.handlers.get('mcp:extension-tool-awaiting')!;
  const submit = mocks.handlers.get('mcp:extension-tool-submit')!;
  await expect(check(origin, sessionId, presented)).resolves.toBe(true);
  await expect(check({ ...origin, senderFrame: {} }, sessionId, presented)).resolves.toBe(false);
  await submit(origin, sessionId, { ...presented, callId: 'transcript-row-id' }, true);
  await expect(check(origin, sessionId, presented)).resolves.toBe(true);
  await submit(origin, sessionId, presented, { choice: 'approve' });
  await expect(result).resolves.toMatchObject({ isError: false, content: [{ type: 'text', text: '{"choice":"approve"}' }] });
  expect(mocks.pendingPrompt).toHaveBeenLastCalledWith(sessionId, false, 'decision');
  expect(mocks.stateManager.updateActivity).toHaveBeenCalledWith({ sessionId, status: 'waiting_for_input' });
});

it('archive settles the actual wait and leaves the session archived', async () => {
  const { result } = await waitingCall();
  await db.query('UPDATE ai_sessions SET is_archived = TRUE WHERE id = $1', [sessionId]);
  await publishSubtreeArchive([sessionId], true);
  await expect(result).resolves.toMatchObject({ isError: false, structuredContent: { status: 'cancelled', cancelled: true, reason: 'session-archived' } });
  expect((await db.query('SELECT is_archived FROM ai_sessions')).rows).toEqual([{ is_archived: true }]);
  expect((await db.query('SELECT source FROM ai_agent_messages ORDER BY id')).rows).toEqual([
    { source: 'extension-tool-presented' }, { source: 'extension-tool-response' },
  ]);
});

it.each(['extension-disabled', 'extension-reloaded'] as const)('settles renderer withdrawal on %s', async reason => {
  const { result } = await waitingCall();
  mocks.notifications.get('mcp:extension-tool-withdrawn')!(origin, extensionId, reason);
  await expect(result).resolves.toMatchObject({ isError: false, structuredContent: { status: 'cancelled', reason } });
});

it('settles a persisted disable even when the executing renderer does not unload', async () => {
  const { result } = await waitingCall();
  mocks.extensionEnabled.mockReturnValue(false);
  await expect(result).resolves.toMatchObject({ isError: false, structuredContent: { status: 'cancelled', reason: 'extension-disabled' } });
});

it('stops a tracked wait on session interruption and keeps the terminal row', async () => {
  const { result } = await waitingCall();
  onSessionState({ type: 'session:interrupted', sessionId });
  await expect(result).resolves.toMatchObject({ isError: false, structuredContent: { status: 'cancelled', reason: 'session-stopped' } });
  expect(mocks.stateManager.updateActivity).toHaveBeenCalledTimes(1);
});

it('startup reconciles an orphan once, without replaying a handler or rewriting history', async () => {
  const presented: ExtensionToolPresented = {
    type: 'extension_tool_presented', version: 1, waitId: 'orphan', callId: 'toolu_previous',
    extensionId, toolName: 'mcp__nimbalyst-forms__forms_choose', arguments: {}, presented: { old: true },
  };
  await db.query(`INSERT INTO ai_agent_messages (session_id, source, direction, content, created_at, provider_message_id)
    VALUES ($1, 'extension-tool-presented', 'output', $2, $3, $4)`, [sessionId, JSON.stringify(presented), new Date(), presented.waitId]);
  await reconcileOnStartup();
  await reconcileOnStartup();
  const { rows } = await db.query<{ content: string }>('SELECT content FROM ai_agent_messages ORDER BY id');
  expect(rows.map(row => JSON.parse(row.content))).toEqual([presented, expect.objectContaining({
    type: 'extension_tool_response', waitId: 'orphan', status: 'cancelled', reason: 'app-restarted',
  })]);
  expect(mocks.renderTool).not.toHaveBeenCalled();
});

it('retains the 30-second handler timeout for a non-interactive tool', async () => {
  mocks.getTools.mockResolvedValue([{ ...tool, interactive: false }]);
  mocks.renderTool.mockResolvedValue({ status: 'timedOut' });
  await expect(call('toolu_ordinary')).resolves.toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('Timeout: 30s') }] });
  expect(mocks.renderTool).toHaveBeenCalledWith(expect.anything(), 'mcp:executeExtensionTool', expect.anything(), expect.objectContaining({ timeoutMs: 30_000 }));
  expect(mocks.getSession).not.toHaveBeenCalled();
});

it('returns a handler error or an OpenCode result without starting a wait', async () => {
  mocks.renderTool.mockResolvedValueOnce({ status: 'responded', response: { success: false, error: 'handler error' } });
  await expect(call('toolu_error')).resolves.toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('handler error') }] });
  mocks.getSession.mockResolvedValue({ id: sessionId, provider: 'opencode', workspacePath });
  await expect(call('toolu_opencode')).resolves.toMatchObject({ isError: false });
  expect(await getPresented()).toBeNull();
  expect(mocks.pendingPrompt).not.toHaveBeenCalled();
});

it('uses provider metadata instead of transport ids for Codex and Claude', () => {
  expect(resolveInteractiveExtensionToolCallId('openai-codex', { id: 7, params: { _meta: { callId: 'nimtc|call-codex|0|1', itemId: 'ctc_other' } } })).toBe('call-codex');
  expect(resolveInteractiveExtensionToolCallId('claude-code', { id: 7 })).toBeUndefined();
});

it.each(['session-stopped', 'session-archived', 'extension-disabled', 'extension-reloaded', 'window-closed'] as const)(
  'honors %s during renderer execution before a waiter exists', async reason => {
    const deferred = Promise.withResolvers<unknown>();
    mocks.renderTool.mockReturnValueOnce(deferred.promise);
    const controller = new AbortController();
    const result = call('toolu_preparing', controller.signal);
    try {
      await vi.waitFor(() => expect(mocks.renderTool).toHaveBeenCalledOnce());
      if (reason === 'session-stopped') onSessionState({ type: 'session:interrupted', sessionId });
      else if (reason === 'session-archived') await publishSubtreeArchive([sessionId], true);
      else if (reason === 'window-closed') (mocks.window as unknown as EventEmitter).emit('closed');
      else mocks.notifications.get('mcp:extension-tool-withdrawn')!(origin, extensionId, reason);
      deferred.resolve({ status: 'responded', response: { success: true } });
      await vi.waitFor(async () => {
        const pending = Symbol();
        const outcome = await Promise.race([result, Promise.resolve(pending)]);
        expect(outcome).toMatchObject({ isError: false, structuredContent: { status: 'cancelled', reason } });
      }, { timeout: 300 });
      expect(mocks.pendingPrompt).not.toHaveBeenCalled();
      expect(await getPresented()).toBeNull();
    } finally {
      controller.abort();
      deferred.resolve({ status: 'responded', response: { success: true } });
      await result;
    }
  },
);

it('settles unrenderable projection without setting the waiting indicator', async () => {
  mocks.projectionExists.mockReturnValue(false);
  const controller = new AbortController();
  const result = call('toolu_missing_projection', controller.signal);
  try {
    await vi.waitFor(async () => {
      expect(await Promise.race([result, Promise.resolve(null)])).toMatchObject({ structuredContent: { reason: 'unrenderable' } });
    }, { timeout: 300 });
    expect(mocks.projectionExists).toHaveBeenCalledTimes(2);
    expect(mocks.pendingPrompt).not.toHaveBeenCalled();
  } finally {
    controller.abort();
    await result;
  }
});

it('returns a tool error for a first-party extension short name without waiting', async () => {
  mocks.getTools.mockResolvedValue([{ ...tool, extensionId: 'example.host' }]);
  const controller = new AbortController();
  const result = call('toolu_reserved', controller.signal);
  try {
    await vi.waitFor(async () => {
      expect(await Promise.race([result, Promise.resolve(null)])).toMatchObject({ isError: true });
    }, { timeout: 300 });
    expect(mocks.pendingPrompt).not.toHaveBeenCalled();
  } finally {
    controller.abort();
    await result;
  }
});

it('drops undefined handler fields and refuses stale actions with an explicit receipt', async () => {
  mocks.renderTool.mockResolvedValue({ status: 'responded', response: { success: true, message: undefined, data: { label: 'Choose', extra: undefined } } });
  const controller = new AbortController();
  const result = call('toolu_optional', controller.signal);
  try {
    await vi.waitFor(() => expect(mocks.pendingPrompt).toHaveBeenCalledWith(sessionId, true, 'decision'), { timeout: 300 });
    const presented = await getPresented();
    expect(presented.presented).toEqual({ success: true, data: { label: 'Choose' } });
    await expect(mocks.handlers.get('mcp:extension-tool-submit')!(origin, sessionId, presented, true)).resolves.toEqual({ accepted: true });
    await expect(mocks.handlers.get('mcp:extension-tool-submit')!(origin, sessionId, presented, false)).resolves.toEqual({ accepted: false });
    await expect(mocks.handlers.get('mcp:extension-tool-cancel')!(origin, sessionId, presented)).resolves.toEqual({ accepted: false });
  } finally {
    controller.abort();
    await result;
  }
});

it('rejects an invalid deadline before invoking the renderer handler', async () => {
  mocks.getTools.mockResolvedValue([{ ...tool, interactive: { timeoutMs: -1 } }]);
  await expect(call('toolu_bad_timeout')).resolves.toMatchObject({ isError: true });
  expect(mocks.renderTool).not.toHaveBeenCalled();
});

it('honors stop while the first session lookup is pending without transport abort', async () => {
  const read = Promise.withResolvers<unknown>();
  mocks.getSession.mockReturnValueOnce(read.promise);
  const result = call('toolu_initial_session_read');
  try {
    await vi.waitFor(() => expect(mocks.getSession).toHaveBeenCalledOnce());
    onSessionState({ type: 'session:interrupted', sessionId });
    read.resolve({ id: sessionId, provider: 'claude-code', workspacePath });
    await vi.waitFor(async () => {
      expect(await Promise.race([result, Promise.resolve(null)])).toMatchObject({
        isError: false, structuredContent: { status: 'cancelled', reason: 'session-stopped' },
      });
    }, { timeout: 300 });
    expect(mocks.renderTool).not.toHaveBeenCalled();
    expect(mocks.pendingPrompt).not.toHaveBeenCalled();
    expect(await getPresented()).toBeNull();
  } finally {
    onSessionState({ type: 'session:interrupted', sessionId });
    await result;
  }
});

it('retries transient projection errors and opens the wait when the row is confirmed', async () => {
  mocks.projectionExists.mockImplementationOnce(() => { throw new Error('temporary projection read failure'); });
  const result = call('toolu_projection_retry');
  try {
    await vi.waitFor(() => expect(mocks.pendingPrompt).toHaveBeenCalledWith(sessionId, true, 'decision'), { timeout: 500 });
    expect(mocks.projectionExists).toHaveBeenCalledTimes(2);
    const presented = await getPresented();
    await expect(mocks.handlers.get('mcp:extension-tool-submit')!(origin, sessionId, presented, true)).resolves.toEqual({ accepted: true });
    await expect(result).resolves.toMatchObject({ structuredContent: { status: 'submitted', value: true } });
  } finally {
    onSessionState({ type: 'session:interrupted', sessionId });
    await result;
  }
});

it('keeps Cancel available from main when projection retries fail and no row hydrates', async () => {
  mocks.projectionExists.mockImplementation(() => { throw new Error('projection storage unavailable'); });
  const result = call('toolu_projection_unavailable');
  try {
    await vi.waitFor(() => expect(mocks.pendingPrompt).toHaveBeenCalledWith(sessionId, true, 'decision'), { timeout: 500 });
    expect(mocks.projectionExists).toHaveBeenCalledTimes(2);
    const snapshots = await mocks.handlers.get('mcp:extension-tool-waits')!(origin, sessionId);
    expect(snapshots).toEqual([expect.objectContaining({ callId: 'toolu_projection_unavailable', waitId: expect.any(String) })]);
    await expect(mocks.handlers.get('mcp:extension-tool-cancel')!(origin, sessionId, snapshots[0])).resolves.toEqual({ accepted: true });
    await expect(result).resolves.toMatchObject({ structuredContent: { status: 'cancelled' } });
  } finally {
    onSessionState({ type: 'session:interrupted', sessionId });
    await result;
  }
});
