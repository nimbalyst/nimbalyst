// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * #1744: Stop must stop the session, not just the running turn. Before this,
 * the next queued prompt started as soon as the aborted turn went idle, and a
 * scheduled wakeup fired later as if nothing had happened.
 *
 * Runs the real `ai:cancelRequest` handler against real SQLite-backed queue
 * and wakeup stores; only the provider and the IPC registry are stubbed.
 */

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  queueStore: null as any,
  provider: { providerType: 'claude-code', abort: vi.fn() },
  session: { id: 's1', provider: 'claude-code' } as Record<string, unknown> | null,
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  Notification: class { static isSupported() { return false; } on() {} show() {} },
}));
vi.mock('electron-log/main', () => ({
  default: { scope: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
}));
vi.mock('../../../../window/WindowManager', () => ({ findWindowByWorkspace: () => null }));
vi.mock('../../../notificationIcons', () => ({ resolveNotificationIcon: () => undefined }));
vi.mock('../../../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, handler: (...args: any[]) => any) => { mocks.handlers.set(channel, handler); },
  safeOn: () => {},
}));
vi.mock('../../../../utils/logger', () => ({ logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));
vi.mock('../../../TerminalSessionManager', () => ({ getTerminalSessionManager: () => undefined }));
vi.mock('../../sessionInboxService', () => ({
  sessionInbox: { current: () => undefined, end: async () => {} },
}));
vi.mock('../../aiServiceUtils', () => ({ safeSend: vi.fn() }));
vi.mock('@nimbalyst/runtime/ai/server', () => ({
  ProviderFactory: { getProvider: () => mocks.provider, createProvider: () => null },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: async () => mocks.session },
}));
vi.mock('../../../RepositoryManager', () => ({ getQueuedPromptsStore: () => mocks.queueStore }));
vi.mock('../../../SyncManager', () => ({ getSyncProvider: () => null }));

import { SQLiteDatabase } from '../../../../database/sqlite/SQLiteDatabase';
import { createPGLiteQueuedPromptsStore } from '../../../PGLiteQueuedPromptsStore';
import { createPGLiteSessionWakeupsStore } from '../../../PGLiteSessionWakeupsStore';
import { SessionWakeupScheduler } from '../../../SessionWakeupScheduler';
import { registerTurnControlHandlers } from '../registerTurnControlHandlers';
import { stopClaudeCliTurn } from '../../stopSessionQueuedWork';
import { createSessionWakeupExecutor } from '../../../sessionWakeupExecutor';
import { QUEUED_PROMPT_STOPPED_MESSAGE } from '../../../PGLiteQueuedPromptsStore';
import type { AIServiceContext } from '../AIServiceContext';

describe('ai:cancelRequest (#1744)', () => {
  let tmp: string;
  let sqlite: SQLiteDatabase;

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-stop-queue-'));
    const dbDir = path.join(tmp, 'db');
    fs.mkdirSync(dbDir, { recursive: true });
    sqlite = new SQLiteDatabase({
      dbDir,
      schemaDir: path.resolve(__dirname, '..', '..', '..', '..', 'database', 'sqlite', 'schemas'),
    });
    await sqlite.initialize();
    const handle = sqlite.getRawHandle()!;
    handle.prepare("INSERT INTO ai_sessions(id, provider, title) VALUES ('s1', 'claude-code', 'S1')").run();
    handle.prepare("INSERT INTO ai_sessions(id, provider, title) VALUES ('other', 'claude-code', 'Other')").run();
    handle.prepare("INSERT INTO ai_sessions(id, provider, title) VALUES ('cli1', 'claude-code-cli', 'CLI')").run();
    mocks.queueStore = createPGLiteQueuedPromptsStore(sqlite as never);
    mocks.handlers.clear();
    mocks.provider.abort.mockClear();
  });

  afterEach(async () => {
    SessionWakeupScheduler.getInstance().stop();
    try { await sqlite.close(); } catch { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('marks queued prompts stopped and cancels scheduled wakeups, leaving other sessions alone', async () => {
    const store = mocks.queueStore;
    await store.create({ id: 'q1', sessionId: 's1', prompt: 'first queued' });
    await store.create({ id: 'q2', sessionId: 's1', prompt: 'second queued' });
    await store.create({ id: 'q-other', sessionId: 'other', prompt: 'not mine' });

    const wakeupsStore = createPGLiteSessionWakeupsStore(sqlite as never);
    const executor = vi.fn(async () => ({ triggered: true }));
    const scheduler = SessionWakeupScheduler.getInstance();
    scheduler.configure({ store: wakeupsStore, executor, broadcastChanged: () => {}, hasWorkspaceWindow: () => true });
    await scheduler.start();
    const wakeup = await wakeupsStore.create({
      id: 'w1', sessionId: 's1', workspaceId: '/ws', prompt: 'continue', reason: 'check CI',
      fireAt: Date.now() + 60_000,
    });

    const ctx = {
      analytics: { sendEvent: vi.fn() },
      sessionsProcessingQueue: new Set<string>(),
      publishQueueStateToSync: vi.fn(async () => {}),
      forceSessionIdleOnCancel: vi.fn(async () => {}),
    } as unknown as AIServiceContext;
    registerTurnControlHandlers(ctx);

    const result = await mocks.handlers.get('ai:cancelRequest')!({}, 's1');
    expect(result).toEqual({ success: true, stoppedPromptIds: ['q1', 'q2'] });
    expect(mocks.provider.abort).toHaveBeenCalledOnce();

    // Nothing is left for the queue driver to run, and neither prompt can be claimed.
    expect(await store.listPending('s1')).toEqual([]);
    expect(await store.claim('q1')).toBeNull();
    expect(await store.claim('q2')).toBeNull();
    const rows = await store.listForSession('s1', { includeCompleted: true });
    expect(rows.map((r: { id: string; status: string }) => [r.id, r.status]).sort()).toEqual([
      ['q1', 'stopped'],
      ['q2', 'stopped'],
    ]);

    // The wakeup is cancelled and cannot be fired afterwards.
    expect((await wakeupsStore.get(wakeup.id))?.status).toBe('cancelled');
    expect(await scheduler.runNow(wakeup.id)).toBeNull();
    expect(executor).not.toHaveBeenCalled();

    // Another session's queue is untouched.
    expect((await store.listPending('other')).map((r: { id: string }) => r.id)).toEqual(['q-other']);
  });

  // The Stop button on a Claude Code CLI (terminal) session goes through the
  // escalating terminal interrupt, not ai:cancelRequest. It used to leave the
  // queue for the PID-idle flusher to type into the CLI right after Stop.
  it('stops a CLI session\'s queue and wakeups before interrupting its terminal', async () => {
    const store = mocks.queueStore;
    await store.create({ id: 'c1', sessionId: 'cli1', prompt: 'first queued' });
    await store.create({ id: 'c2', sessionId: 'cli1', prompt: 'second queued' });

    const wakeupsStore = createPGLiteSessionWakeupsStore(sqlite as never);
    const executor = vi.fn(async () => ({ triggered: true }));
    const scheduler = SessionWakeupScheduler.getInstance();
    scheduler.configure({ store: wakeupsStore, executor, broadcastChanged: () => {}, hasWorkspaceWindow: () => true });
    await scheduler.start();
    await wakeupsStore.create({ id: 'cw1', sessionId: 'cli1', workspaceId: '/ws', prompt: 'continue', fireAt: Date.now() + 60_000 });

    let pendingAtInterrupt: string[] | undefined;
    const interrupt = vi.fn(async (sessionId: string) => {
      pendingAtInterrupt = (await store.listPending(sessionId)).map((row: { id: string }) => row.id);
      return { success: true, resolvedAfter: 'first-interrupt' as const };
    });

    await expect(stopClaudeCliTurn('cli1', interrupt)).resolves.toEqual({ success: true, resolvedAfter: 'first-interrupt' });
    expect(interrupt).toHaveBeenCalledWith('cli1');
    // Nothing was left for the flusher to type once the CLI went idle.
    expect(pendingAtInterrupt).toEqual([]);
    expect(await store.claim('c1')).toBeNull();
    expect(await store.claim('c2')).toBeNull();
    const rows = await store.listForSession('cli1', { includeCompleted: true });
    expect(rows.map((r: { id: string; status: string }) => [r.id, r.status]).sort()).toEqual([
      ['c1', 'stopped'],
      ['c2', 'stopped'],
    ]);
    expect((await wakeupsStore.get('cw1'))?.status).toBe('cancelled');
    expect(await scheduler.runNow('cw1')).toBeNull();
    expect(executor).not.toHaveBeenCalled();
  });

  // Review V2-03: a wakeup already firing when Stop ran used to queue and
  // drive its prompt after Stop had swept the queue, and its row read 'fired'.
  it('keeps a wakeup that was already firing from queueing or starting a turn after Stop', async () => {
    const store = mocks.queueStore;
    const wakeupsStore = createPGLiteSessionWakeupsStore(sqlite as never);
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    let reached!: () => void;
    const atPause = new Promise<void>((resolve) => { reached = resolve; });
    const drive = vi.fn(async () => ({ kind: 'started' }));
    const executor = createSessionWakeupExecutor({
      queueWakeupPrompt: async (sessionId, prompt) => {
        reached();
        await paused;
        return store.create({ id: 'from-wakeup', sessionId, prompt });
      },
      stopQueuedPrompt: (id) => store.fail(id, QUEUED_PROMPT_STOPPED_MESSAGE),
      drive,
    });
    const scheduler = SessionWakeupScheduler.getInstance();
    scheduler.configure({ store: wakeupsStore, executor, broadcastChanged: () => {}, hasWorkspaceWindow: () => true });
    await scheduler.start();
    await wakeupsStore.create({ id: 'fw1', sessionId: 's1', workspaceId: '/ws', prompt: 'continue', fireAt: Date.now() + 60_000 });
    await scheduler.runNow('fw1');
    await atPause;
    expect((await wakeupsStore.get('fw1'))?.status).toBe('firing');

    registerTurnControlHandlers({
      analytics: { sendEvent: vi.fn() },
      sessionsProcessingQueue: new Set<string>(),
      publishQueueStateToSync: vi.fn(async () => {}),
      forceSessionIdleOnCancel: vi.fn(async () => {}),
    } as unknown as AIServiceContext);
    await mocks.handlers.get('ai:cancelRequest')!({}, 's1');

    resume();
    await vi.waitFor(async () => expect((await wakeupsStore.get('fw1'))?.status).not.toBe('firing'));
    expect(drive).not.toHaveBeenCalled();
    expect(await store.listPending('s1')).toEqual([]);
    expect((await store.get('from-wakeup'))?.status ?? 'never queued').toMatch(/stopped|never queued/);
    expect((await wakeupsStore.get('fw1'))?.status).toBe('cancelled');
  });
});
