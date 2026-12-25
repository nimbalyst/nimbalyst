// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BrowserWindow } from 'electron';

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
  sessionLookupError: null as Error | null,
  cliTurnState: 'idle' as string | null,
  terminal: {
    getClaudeCliLiveTurnState: async () => mocks.cliTurnState,
    isTerminalActive: () => true,
    writeToTerminal: (_id: string, _data: string) => {},
  } as Record<string, any>,
  cliSubmit: null as null | ((input: any) => Promise<{ submitted: boolean; stopped?: boolean }>),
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
vi.mock('../../../TerminalSessionManager', () => ({
  getTerminalSessionManager: () => mocks.terminal,
}));
vi.mock('../../claudeCliSubmitSingleton', () => ({
  submitClaudeCliPromptProduction: (input: any) => mocks.cliSubmit!(input),
}));
vi.mock('../../sessionInboxService', () => ({
  sessionInbox: { current: () => undefined, end: async () => {} },
}));
vi.mock('../../aiServiceUtils', () => ({ safeSend: vi.fn() }));
vi.mock('@nimbalyst/runtime/ai/server', () => ({
  ProviderFactory: { getProvider: () => mocks.provider, createProvider: () => null },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: {
    get: async () => {
      if (mocks.sessionLookupError) throw mocks.sessionLookupError;
      return mocks.session;
    },
  },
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
import { SessionProcessingGuard, tryClaimAndDispatchNextQueuedPrompt } from '../../queuedPromptDispatcher';
import { flushNextClaudeCliQueuedPrompt } from '../../claudeCliQueueFlush';
import { ptyWriteDelay, submitClaudeCliPrompt } from '../../claudeCliSubmit';
import { flushNextClaudeCliQueuedPromptForSession } from '../../claudeCliQueueFlushSingleton';
import { beginClaudeCliTyping, noteClaudeCliTurnState, noteClaudeCliUserTerminalInput } from '../../claudeCliTurnTracker';
import { escalateClaudeCliInterrupt } from '../../claudeCliInterrupt';
import { ClaudeCodeProvider } from '@nimbalyst/runtime/ai/server/providers/ClaudeCodeProvider';
import { mcpAppRecords, mcpAppServerIdentity } from '@nimbalyst/runtime/ai/server/providers/claudeCode/mcpAppCapture';
import { mcpAppActionsForSession } from '@nimbalyst/runtime/ai/server/providers/claudeCode/mcpAppActions';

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
    mocks.sessionLookupError = null;
    mocks.cliTurnState = 'idle';
    mocks.cliSubmit = null;
    mocks.session = { id: 's1', provider: 'claude-code' };
  });

  afterEach(async () => {
    SessionWakeupScheduler.getInstance().stop();
    try { await sqlite.close(); } catch { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // Most provider instances have no `providerType`, so reading it off the
  // instance reported cancels as `unknown`.
  it('reports the session provider on a cancel', async () => {
    const sendEvent = vi.fn();
    mocks.session = { id: 's1', provider: 'openai-codex' };
    const { providerType } = mocks.provider;
    delete (mocks.provider as { providerType?: string }).providerType;
    try {
      registerTurnControlHandlers({
        analytics: { sendEvent }, sessionsProcessingQueue: new Set(),
        publishQueueStateToSync: vi.fn(async () => {}), forceSessionIdleOnCancel: vi.fn(async () => {}),
      } as unknown as AIServiceContext);
      await mocks.handlers.get('ai:cancelRequest')!({}, 's1');
    } finally {
      mocks.provider.providerType = providerType;
    }
    expect(sendEvent).toHaveBeenCalledWith('cancel_ai_request', { provider: 'openai-codex' });
    expect(sendEvent).toHaveBeenCalledWith('ai_stream_interrupted', expect.objectContaining({ provider: 'openai-codex' }));
  });

  it('cancels running and queued app calls across async Stop and preserves earlier app records', async () => {
    const provider = new ClaudeCodeProvider();
    mocks.provider.abort.mockImplementationOnce(() => provider.abort());
    const scope = { sessionId: 's1', workspacePath: '/app-fixture', callId: 'earlier', toolName: 'mcp__fixture__show' };
    const server = { name: 'fixture', status: 'connected' as const, tools: [{ name: 'show' }] };
    const record = { ...scope, serverName: 'fixture', serverIdentity: mcpAppServerIdentity(server), serverTransport: 'stdio' as const,
      resourceUri: 'ui://fixture/view', html: 'Fixture', input: {}, result: { content: [] } };
    mcpAppRecords.publish(mcpAppRecords.begin(scope, Symbol())!, record);
    const close = vi.fn(async () => {});
    const executing = Promise.withResolvers<void>();
    const stopPaused = Promise.withResolvers<void>();
    const finishStop = Promise.withResolvers<void>();
    const request = vi.fn(async (body: { arguments: Record<string, unknown> }) => {
      if (body.arguments.hang) {
        executing.resolve();
        return new Promise<never>(() => {});
      }
      return { response: { content: [] } };
    });
    try {
      const call = (hang = false) => mcpAppActionsForSession(scope.sessionId).call(record, { name: 'show', arguments: { hang } }, () => {}, async () => ({ key: 'default', start: async (_signal, attach) => {
        attach(close);
        const query = { mcpServerStatus: async () => [server], reconnectMcpServer: async () => {}, request };
        return { query, capabilities: ['mcp_call_result_not_for_model_v1', 'mcp_call_check_permissions_v1'] };
      } }));
      registerTurnControlHandlers({
        analytics: { sendEvent: vi.fn() }, sessionsProcessingQueue: new Set(),
        publishQueueStateToSync: vi.fn(() => {
          stopPaused.resolve();
          return finishStop.promise;
        }), forceSessionIdleOnCancel: vi.fn(async () => {}),
      } as unknown as AIServiceContext);
      await mocks.queueStore.create({ id: 'app-stop-barrier', sessionId: scope.sessionId, prompt: 'pending' });
      const running = call(true).catch(error => error.message);
      await executing.promise;
      const queued = call().catch(error => error.message);
      const stopping = mocks.handlers.get('ai:cancelRequest')!({}, scope.sessionId);
      await stopPaused.promise;
      expect(await running).toMatch(/revoked|stopped/i);
      expect(await queued).toMatch(/revoked|stopped/i);
      expect(request).toHaveBeenCalledOnce();
      expect(provider.getStopCount()).toBe(0);
      finishStop.resolve();
      expect(await stopping).toMatchObject({ success: true });
      expect(provider.getStopCount()).toBe(1);
      expect(close).toHaveBeenCalledOnce();
      expect(mcpAppRecords.get(scope.sessionId, scope.callId)).toBe(record);
      await expect(call()).resolves.toEqual({ content: [] });
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      finishStop.resolve();
      await mcpAppActionsForSession(scope.sessionId).closeControl('test cleanup');
      mcpAppRecords.revokeSession(scope.sessionId);
    }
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

  it('broadcasts the widget sender when Stop removes a widget prompt from the queue', async () => {
    const store = mocks.queueStore;
    await store.create({ id: 'typed', sessionId: 's1', prompt: 'Typed text', documentContext: {
      content: 'Private document',
      promptProvenance: { actor: 'human', origin: 'composer' },
    } });
    await store.create({ id: 'widget', sessionId: 's1', prompt: 'Selected blue', documentContext: {
      content: 'Private widget context',
      promptProvenance: { actor: 'extension', origin: 'extension-widget', extensionId: 'com.test.colors', toolCallId: 'call-1' },
    } });
    const send = vi.fn();
    const windows = vi.spyOn(BrowserWindow, 'getAllWindows').mockReturnValue([
      { isDestroyed: () => false, webContents: { send } } as unknown as BrowserWindow,
    ]);
    try {
      registerTurnControlHandlers({
        analytics: { sendEvent: vi.fn() },
        sessionsProcessingQueue: new Set<string>(),
        publishQueueStateToSync: vi.fn(async () => {}),
        forceSessionIdleOnCancel: vi.fn(async () => {}),
      } as unknown as AIServiceContext);
      await mocks.handlers.get('ai:cancelRequest')!({}, 's1');

      const broadcast = send.mock.calls.find(([channel]) => channel === 'ai:queuedPromptsStopped');
      expect(broadcast?.[1]).toEqual({
        sessionId: 's1',
        prompts: expect.arrayContaining([
          { id: 'typed', prompt: 'Typed text', timestamp: expect.any(Number), attachments: null },
          {
            id: 'widget', prompt: 'Selected blue', timestamp: expect.any(Number), attachments: null,
            widgetSender: { extensionId: 'com.test.colors' },
          },
        ]),
      });
    } finally {
      windows.mockRestore();
    }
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
    expect(interrupt).toHaveBeenCalledWith('cli1', expect.objectContaining({ justSubmitted: false }));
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
  // Review V2-02 and V2-03: Stop is an interval, not an instant. Each row
  // starts one dispatch path at one point relative to a Stop and checks what
  // happened to the rows and whether anything reached the provider, the PTY or
  // the queue drive. The rows are the table in ../../sessionStopEventOrder.md.
  type Phase = 'before Stop' | 'during Stop, before the sweep' | 'during Stop, after the sweep' | 'after Stop';
  type Path = 'sdk queue' | 'cli queue' | 'wakeup';
  interface Outcome { old: string; new?: string; sentDuringStop: boolean; sentAfterStop: boolean }

  const settle = async () => {
    for (let i = 0; i < 25; i++) await new Promise((resolve) => setTimeout(resolve, 1));
  };

  async function runStopRow(path: Path, phase: Phase): Promise<Outcome> {
    const real = mocks.queueStore;
    const sends: boolean[] = [];
    let stopRunning = false;
    let stopFinished!: () => void;
    const stopDone = new Promise<void>((resolve) => { stopFinished = resolve; });
    // Work begun before the sweep is held until Stop ends (the worst case for
    // it); work begun after the sweep runs straight through.
    const hold = phase === 'before Stop' || phase === 'during Stop, before the sweep' ? stopDone : Promise.resolve();

    // Pause points inside the Stop: before its first sweep step, and after
    // the pending sweep but before wakeup cancellation.
    let beforeSweep: (() => Promise<void>) | undefined;
    let afterSweep: (() => Promise<void>) | undefined;
    let sweepEntered = false;
    const enterSweep = async () => {
      if (sweepEntered) return;
      sweepEntered = true;
      await beforeSweep?.();
    };
    const store = {
      ...real,
      sweepExecutingForSession: async (id: string) => { await enterSweep(); return real.sweepExecutingForSession(id); },
      stopAllPendingForSession: async (id: string) => {
        await enterSweep();
        const stopped = await real.stopAllPendingForSession(id);
        await afterSweep?.();
        return stopped;
      },
    };
    mocks.queueStore = store;

    const sessionId = path === 'cli queue' ? 'cli1' : 's1';
    const guard = new SessionProcessingGuard();
    const ctx = {
      analytics: { sendEvent: vi.fn() },
      sessionsProcessingQueue: guard,
      publishQueueStateToSync: vi.fn(async () => {}),
      forceSessionIdleOnCancel: vi.fn(async () => {}),
    } as unknown as AIServiceContext;
    registerTurnControlHandlers(ctx);

    const wakeupsStore = createPGLiteSessionWakeupsStore(sqlite as never);
    const scheduler = SessionWakeupScheduler.getInstance();
    scheduler.configure({
      store: wakeupsStore,
      executor: createSessionWakeupExecutor({
        queueWakeupPrompt: async (id, prompt) => {
          await hold;
          return real.create({ id: `wq-${Date.now()}-${Math.random()}`, sessionId: id, prompt });
        },
        stopQueuedPrompt: (id) => real.fail(id, QUEUED_PROMPT_STOPPED_MESSAGE),
        drive: async () => { sends.push(stopRunning); return { kind: 'started' }; },
      }),
      broadcastChanged: () => {},
      hasWorkspaceWindow: () => true,
    });
    await scheduler.start();

    const startWork = () => {
      if (path === 'sdk queue') {
        void tryClaimAndDispatchNextQueuedPrompt({
          queueStore: store, processingSet: guard,
          sendMessageHandler: async () => { sends.push(stopRunning); return { content: 'ok' }; },
          continueQueuedPromptChain: async () => {},
          logError: () => {}, logInfo: () => {}, onPromptClaimed: () => {},
          startSession: async () => { await hold; },
          targetWindow: { isDestroyed: () => false, webContents: { mainFrame: {} } } as unknown as Electron.BrowserWindow,
          sessionId, workspacePath: '/ws', source: 'table',
        });
      } else if (path === 'cli queue') {
        void flushNextClaudeCliQueuedPrompt({ sessionId, workspacePath: '/ws' }, {
          listPending: (id) => store.listPending(id),
          claim: (id) => store.claim(id),
          complete: (id) => store.complete(id),
          fail: (id, message) => store.fail(id, message),
          releaseClaim: (id) => store.releaseClaim(id),
          // Submission preparation (external-session claim, question snapshot) awaits before the PTY write.
          submit: async (input) => {
            await hold;
            return submitClaudeCliPrompt(input, {
              writeToTerminal: () => { sends.push(stopRunning); },
              logUserPrompt: async () => {},
              sendAnalytics: () => {},
              delay: async () => {},
            });
          },
        });
      } else {
        void scheduler.runNow('old');
      }
    };
    const createNew = async () => {
      if (path === 'wakeup') {
        await wakeupsStore.create({ id: 'new', sessionId, workspaceId: '/ws', prompt: 'later', fireAt: Date.now() + 60_000 });
        await scheduler.runNow('new');
      } else {
        await real.create({ id: 'new', sessionId, prompt: 'queued later' });
        startWork();
      }
    };

    if (path === 'wakeup') {
      await wakeupsStore.create({ id: 'old', sessionId, workspaceId: '/ws', prompt: 'continue', fireAt: Date.now() + 60_000 });
    } else {
      await real.create({ id: 'old', sessionId, prompt: 'queued before Stop' });
    }

    if (phase === 'before Stop') {
      startWork();
      await vi.waitFor(async () => {
        const status = path === 'wakeup' ? (await wakeupsStore.get('old'))?.status : (await real.get('old'))?.status;
        expect(status).toBe(path === 'wakeup' ? 'firing' : 'executing');
      });
    } else if (phase === 'during Stop, before the sweep') {
      beforeSweep = async () => { startWork(); await settle(); };
    } else if (phase === 'during Stop, after the sweep') {
      // A due wakeup between the pending sweep and wakeup cancellation (V2-03),
      // or a prompt queued after the sweep with a dispatch for it.
      afterSweep = async () => {
        if (path === 'wakeup') startWork(); else await createNew();
        await settle();
      };
    }

    stopRunning = true;
    const stop = path === 'cli queue'
      ? stopClaudeCliTurn(sessionId, async () => ({ success: true }))
      : mocks.handlers.get('ai:cancelRequest')!({}, sessionId);
    await stop;
    stopRunning = false;
    stopFinished();
    await settle();

    if (phase === 'after Stop') {
      await createNew();
      await settle();
    }

    const statusOf = async (id: string) => path === 'wakeup'
      ? (await wakeupsStore.get(id))?.status ?? 'none'
      : (await real.get(id))?.status ?? 'none';
    const outcome: Outcome = {
      old: await statusOf('old'),
      sentDuringStop: sends.some((during) => during),
      sentAfterStop: sends.some((during) => !during),
    };
    const created = await statusOf('new');
    if (created !== 'none') outcome.new = created;
    return outcome;
  }

  it.each<[Path, Phase, Outcome]>([
    ['sdk queue', 'before Stop', { old: 'stopped', sentDuringStop: false, sentAfterStop: false }],
    ['sdk queue', 'during Stop, before the sweep', { old: 'stopped', sentDuringStop: false, sentAfterStop: false }],
    ['sdk queue', 'during Stop, after the sweep', { old: 'stopped', new: 'completed', sentDuringStop: false, sentAfterStop: true }],
    ['sdk queue', 'after Stop', { old: 'stopped', new: 'completed', sentDuringStop: false, sentAfterStop: true }],
    // V2-02b: claimed, then awaiting submission preparation when Stop completes.
    ['cli queue', 'before Stop', { old: 'stopped', sentDuringStop: false, sentAfterStop: false }],
    ['cli queue', 'during Stop, before the sweep', { old: 'stopped', sentDuringStop: false, sentAfterStop: false }],
    ['cli queue', 'during Stop, after the sweep', { old: 'stopped', new: 'completed', sentDuringStop: false, sentAfterStop: true }],
    ['cli queue', 'after Stop', { old: 'stopped', new: 'completed', sentDuringStop: false, sentAfterStop: true }],
    ['wakeup', 'before Stop', { old: 'cancelled', sentDuringStop: false, sentAfterStop: false }],
    ['wakeup', 'during Stop, before the sweep', { old: 'cancelled', sentDuringStop: false, sentAfterStop: false }],
    // V2-03: comes due between the pending sweep and the wakeup cancellation.
    ['wakeup', 'during Stop, after the sweep', { old: 'cancelled', sentDuringStop: false, sentAfterStop: false }],
    ['wakeup', 'after Stop', { old: 'cancelled', new: 'fired', sentDuringStop: false, sentAfterStop: true }],
  ])('%s, work begun %s', async (path, phase, expected) => {
    expect(await runStopRow(path, phase)).toEqual(expected);
  });

  // V2-02a exactly: the dispatch is awaiting listPending when Stop begins, and
  // resumes while Stop is still running.
  it('does not send a prompt whose dispatch was awaiting listPending when Stop began', async () => {
    const real = mocks.queueStore;
    await real.create({ id: 'q1', sessionId: 's1', prompt: 'queued' });
    let releaseList!: () => void;
    const listGate = new Promise<void>((resolve) => { releaseList = resolve; });
    let listing!: () => void;
    const listStarted = new Promise<void>((resolve) => { listing = resolve; });
    let stopFinished!: () => void;
    const stopDone = new Promise<void>((resolve) => { stopFinished = resolve; });
    const store = {
      ...real,
      listPending: async (id: string) => { const rows = await real.listPending(id); listing(); await listGate; return rows; },
      sweepExecutingForSession: async (id: string) => { releaseList(); await settleTicks(); return real.sweepExecutingForSession(id); },
    };
    mocks.queueStore = store;
    const guard = new SessionProcessingGuard();
    registerTurnControlHandlers({
      analytics: { sendEvent: vi.fn() },
      sessionsProcessingQueue: guard,
      publishQueueStateToSync: vi.fn(async () => {}),
      forceSessionIdleOnCancel: vi.fn(async () => {}),
    } as unknown as AIServiceContext);
    const send = vi.fn(async () => ({ content: 'ok' }));
    void tryClaimAndDispatchNextQueuedPrompt({
      queueStore: store, processingSet: guard, sendMessageHandler: send,
      continueQueuedPromptChain: async () => {}, logError: () => {}, logInfo: () => {}, onPromptClaimed: () => {},
      startSession: () => stopDone,
      targetWindow: { isDestroyed: () => false, webContents: { mainFrame: {} } } as unknown as Electron.BrowserWindow,
      sessionId: 's1', workspacePath: '/ws', source: 'V2-02a',
    });
    await listStarted;
    await mocks.handlers.get('ai:cancelRequest')!({}, 's1');
    stopFinished();
    await settleTicks();
    expect(send).not.toHaveBeenCalled();
    expect((await real.get('q1'))?.status).toBe('stopped');
  });

  it('dispatches normally after a Stop that threw part-way', async () => {
    const real = mocks.queueStore;
    mocks.sessionLookupError = new Error('database unavailable');
    registerTurnControlHandlers({
      analytics: { sendEvent: vi.fn() },
      sessionsProcessingQueue: new Set<string>(),
      publishQueueStateToSync: vi.fn(async () => {}),
      forceSessionIdleOnCancel: vi.fn(async () => {}),
    } as unknown as AIServiceContext);
    await expect(mocks.handlers.get('ai:cancelRequest')!({}, 's1')).rejects.toThrow('database unavailable');

    await real.create({ id: 'after', sessionId: 's1', prompt: 'queued after the failed Stop' });
    const send = vi.fn(async () => ({ content: 'ok' }));
    const dispatched = await tryClaimAndDispatchNextQueuedPrompt({
      queueStore: real, processingSet: new SessionProcessingGuard(), sendMessageHandler: send,
      continueQueuedPromptChain: async () => {}, logError: () => {}, logInfo: () => {}, onPromptClaimed: () => {},
      startSession: async () => {},
      targetWindow: { isDestroyed: () => false, webContents: { mainFrame: {} } } as unknown as Electron.BrowserWindow,
      sessionId: 's1', workspacePath: '/ws', source: 'after failed Stop',
    });
    expect(dispatched).toBe(true);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  });
  // #1744 review rounds 2 and 3: CLI schedules the first table missed. They
  // run the flush through its production singleton (in-flight guard, recorded
  // request, retry wiring) and the real submit composer with the production
  // write delay under fake timers. Only submission preparation and logging are
  // replaced, so the test can hold them open. Typing a prompt is one unit: a
  // Stop that lands while it is being typed lets it be submitted, then
  // interrupts the turn it started with exactly one Ctrl-C.
  type CliSchedule =
    | 'flush in flight before its first byte when Stop began; prompt queued after Stop'
    | 'Stop between first byte and Enter (desktop)'
    | 'Stop between first byte and Enter (phone)'
    | 'Stop before the first byte'
    | 'CLI became busy before the first byte'
    | 'Stop interrupts a submitted turn; prompt queued after Stop meets the guard';
  interface CliOutcome { old: string; new?: string; pty: string[] }

  async function runCliSchedule(schedule: CliSchedule, prompt = 'queued before Stop'): Promise<CliOutcome> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      return await runCliScheduleInner(schedule, prompt);
    } finally {
      vi.useRealTimers();
    }
  }

  async function runCliScheduleInner(schedule: CliSchedule, prompt: string): Promise<CliOutcome> {
    const store = mocks.queueStore;
    const sessionId = `cli-${Math.random().toString(36).slice(2)}`;
    sqlite.getRawHandle()!.prepare("INSERT INTO ai_sessions(id, provider, title) VALUES (?, 'claude-code-cli', 'CLI')").run(sessionId);
    noteClaudeCliTurnState(sessionId, 'idle');
    mocks.session = { id: sessionId, provider: 'claude-code-cli' };
    const pty: string[] = [];
    mocks.terminal.writeToTerminal = (_id: string, data: string) => { pty.push(data); };
    // The PID file: idle until our Enter; the first read after it is stale
    // (still idle), later reads show the turn running until a Ctrl-C ends it.
    let readsAfterEnter = 0;
    const readTurnState = async () => {
      if (!pty.includes('\r') || pty.includes('\x03')) return 'idle' as const;
      readsAfterEnter++;
      return readsAfterEnter === 1 ? 'idle' as const : 'running' as const;
    };
    mocks.cliTurnState = 'idle';
    const desktopStop = () => stopClaudeCliTurn(sessionId, (_id, options) => escalateClaudeCliInterrupt({
      write: (data) => { pty.push(data); },
      kill: () => {},
      readTurnState,
      justSubmitted: options?.justSubmitted,
    }));
    const phoneStop = () => mocks.handlers.get('ai:cancelRequest')!({}, sessionId);
    registerTurnControlHandlers({
      analytics: { sendEvent: vi.fn() },
      sessionsProcessingQueue: new Set<string>(),
      publishQueueStateToSync: vi.fn(async () => {}),
      forceSessionIdleOnCancel: vi.fn(async () => {}),
    } as unknown as AIServiceContext);

    let releasePrep!: () => void;
    const prep = new Promise<void>((resolve) => { releasePrep = resolve; });
    let releaseLog!: () => void;
    const logGate = new Promise<void>((resolve) => { releaseLog = resolve; });
    let stopping: Promise<unknown> | undefined;
    mocks.cliSubmit = async (input) => {
      if (input.prompt === prompt && schedule !== 'Stop between first byte and Enter (desktop)'
        && schedule !== 'Stop between first byte and Enter (phone)'
        && schedule !== 'Stop interrupts a submitted turn; prompt queued after Stop meets the guard') {
        await prep;
      }
      return submitClaudeCliPrompt(input, {
        writeToTerminal: (_id, data) => {
          pty.push(data);
          if (!stopping && schedule === 'Stop between first byte and Enter (desktop)') stopping = desktopStop();
          if (!stopping && schedule === 'Stop between first byte and Enter (phone)') stopping = phoneStop();
        },
        logUserPrompt: async (p) => { if (p.prompt === prompt.trim() && schedule === 'Stop interrupts a submitted turn; prompt queued after Stop meets the guard') await logGate; },
        sendAnalytics: () => {},
        delay: ptyWriteDelay,
      });
    };
    const advance = async () => { for (let i = 0; i < 40; i++) await vi.advanceTimersByTimeAsync(250); };

    await store.create({ id: `${sessionId}-old`, sessionId, prompt });
    const first = flushNextClaudeCliQueuedPromptForSession(sessionId, '/ws');
    const statusOf = async (id: string) => (await store.get(`${sessionId}-${id}`))?.status;

    if (schedule === 'flush in flight before its first byte when Stop began; prompt queued after Stop') {
      await vi.waitFor(async () => expect(await statusOf('old')).toBe('executing'));
      stopping = desktopStop();
      await advance();
      await stopping;
      await store.create({ id: `${sessionId}-new`, sessionId, prompt: 'queued after Stop' });
      expect(await flushNextClaudeCliQueuedPromptForSession(sessionId, '/ws')).toBe(false);
      releasePrep();
    } else if (schedule === 'Stop before the first byte') {
      await vi.waitFor(async () => expect(await statusOf('old')).toBe('executing'));
      stopping = desktopStop();
      await advance();
      releasePrep();
    } else if (schedule === 'CLI became busy before the first byte') {
      await vi.waitFor(async () => expect(await statusOf('old')).toBe('executing'));
      // The user started a turn in the CLI while the flush was preparing.
      noteClaudeCliTurnState(sessionId, 'running');
      mocks.cliTurnState = 'running';
      releasePrep();
    } else if (schedule === 'Stop interrupts a submitted turn; prompt queued after Stop meets the guard') {
      await vi.waitFor(() => expect(pty).toContain('\r'));
      stopping = desktopStop();
      await advance();
      await stopping;
      // The interrupted turn: the watcher saw it run and go idle again. Its
      // idle notification, and the new prompt's flush, meet the guard.
      noteClaudeCliTurnState(sessionId, 'running');
      noteClaudeCliTurnState(sessionId, 'idle');
      await store.create({ id: `${sessionId}-new`, sessionId, prompt: 'queued after Stop' });
      expect(await flushNextClaudeCliQueuedPromptForSession(sessionId, '/ws')).toBe(false);
      releaseLog();
    }
    await advance();
    await first;
    await stopping;
    await advance();

    const outcome: CliOutcome = { old: (await statusOf('old')) ?? 'none', pty: [...pty] };
    const created = await statusOf('new');
    if (created) outcome.new = created;

    // Never twice: once settled, another flush types nothing more.
    const before = pty.length;
    noteClaudeCliTurnState(sessionId, 'running');
    noteClaudeCliTurnState(sessionId, 'idle');
    const later = flushNextClaudeCliQueuedPromptForSession(sessionId, '/ws');
    await advance();
    await later;
    if (outcome.old !== 'pending') expect(pty.length).toBe(before);
    return outcome;
  }

  const PLAIN = '\x1b[200~queued before Stop\x1b[201~';
  it.each<[CliSchedule, CliOutcome]>([
    ['flush in flight before its first byte when Stop began; prompt queued after Stop', {
      old: 'stopped', new: 'completed', pty: ['\x1b[200~queued after Stop\x1b[201~', '\r'],
    }],
    ['Stop between first byte and Enter (desktop)', { old: 'completed', pty: [PLAIN, '\r', '\x03'] }],
    ['Stop between first byte and Enter (phone)', { old: 'completed', pty: [PLAIN, '\r', '\x03'] }],
    ['Stop before the first byte', { old: 'stopped', pty: [] }],
    ['CLI became busy before the first byte', { old: 'pending', pty: [] }],
    ['Stop interrupts a submitted turn; prompt queued after Stop meets the guard', {
      old: 'completed', new: 'completed', pty: [PLAIN, '\r', '\x03', '\x1b[200~queued after Stop\x1b[201~', '\r'],
    }],
  ])('cli queue, %s', async (schedule, expected) => {
    expect(await runCliSchedule(schedule)).toEqual(expected);
  });

  it.each<[string, string[]]>([
    ['/compact', ['/', 'compact', ' ', '\r', '\x03']],
    ['# remember this', ['#', ' remember this', '\r', '\x03']],
  ])('cli queue, Stop between first byte and Enter of %s (desktop)', async (prompt, pty) => {
    expect(await runCliSchedule('Stop between first byte and Enter (desktop)', prompt)).toEqual({ old: 'completed', pty });
  });

  // A due wakeup whose workspace window is closed is recorded as waiting for
  // the workspace instead of firing. A Stop that cancelled it in between used
  // to be undone by that write, and the wakeup fired when the workspace opened.
  it.each([true, false])('wakeup with its workspace closed: Stop while it is being recorded waiting (Stop: %s)', async (withStop) => {
    const real = createPGLiteSessionWakeupsStore(sqlite as never);
    const store = {
      ...real,
      markWaitingForWorkspace: async (id: string) => {
        if (withStop) await mocks.handlers.get('ai:cancelRequest')!({}, 's1');
        return real.markWaitingForWorkspace(id);
      },
    };
    const executor = vi.fn(async () => ({ triggered: true }));
    const scheduler = SessionWakeupScheduler.getInstance();
    let windowOpen = false;
    scheduler.configure({ store, executor, broadcastChanged: () => {}, hasWorkspaceWindow: () => windowOpen });
    await scheduler.start();
    registerTurnControlHandlers({
      analytics: { sendEvent: vi.fn() },
      sessionsProcessingQueue: new Set<string>(),
      publishQueueStateToSync: vi.fn(async () => {}),
      forceSessionIdleOnCancel: vi.fn(async () => {}),
    } as unknown as AIServiceContext);
    await real.create({ id: 'closed-ws', sessionId: 's1', workspaceId: '/ws', prompt: 'continue', fireAt: Date.now() + 60_000 });
    await scheduler.runNow('closed-ws');
    await vi.waitFor(async () => expect((await real.get('closed-ws'))?.status).not.toBe('pending'));
    await settleTicks();
    expect((await real.get('closed-ws'))?.status).toBe(withStop ? 'cancelled' : 'waiting_for_workspace');
    // Opening the workspace fires only a wakeup that Stop did not cancel.
    windowOpen = true;
    await scheduler.onWorkspaceOpened('/ws');
    await settleTicks();
    expect(executor).toHaveBeenCalledTimes(withStop ? 0 : 1);
  });
  // Our Enter was written, Stop ran, and the turn it started is awaited for a
  // bounded time. Stop writes Ctrl-C only to that turn: not to one that shows
  // up after the wait (nothing stays pending once Stop has returned), and not
  // to one the user started by pressing Enter in the CLI terminal themselves.
  type AfterEnter = 'turn shows running within the wait' | 'turn shows running after the wait'
    | 'the user presses Enter in the terminal, then a turn runs'
    | 'the user started a turn themselves before pressing Stop';
  it.each<[AfterEnter, string[]]>([
    ['turn shows running within the wait', ['\x03']],
    ['turn shows running after the wait', []],
    ['the user presses Enter in the terminal, then a turn runs', []],
    // The Stop was pressed after that turn began, so it is the one being stopped.
    ['the user started a turn themselves before pressing Stop', ['\x03']],
  ])('cli: Stop just after our Enter (%s)', async (order, expected) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const sessionId = `after-enter-${Math.random().toString(36).slice(2)}`;
      noteClaudeCliTurnState(sessionId, 'idle');
      const pty: string[] = [];
      let cli: 'idle' | 'running' = 'idle';
      // Our submit wrote Enter just before the Stop.
      beginClaudeCliTyping(sessionId)(true);
      await vi.advanceTimersByTimeAsync(10);
      if (order === 'the user started a turn themselves before pressing Stop') {
        noteClaudeCliUserTerminalInput(sessionId, 'my own prompt\r');
        cli = 'running';
        await vi.advanceTimersByTimeAsync(500);
      }
      const stopped = stopClaudeCliTurn(sessionId, (_id, options) => escalateClaudeCliInterrupt({
        write: (data) => { pty.push(data); if (data === '\x03') cli = 'idle'; },
        kill: () => {},
        readTurnState: async () => cli,
        justSubmitted: options?.justSubmitted,
        abandoned: options?.abandoned,
      }));
      await vi.advanceTimersByTimeAsync(1_000);
      if (order === 'the user presses Enter in the terminal, then a turn runs') {
        noteClaudeCliUserTerminalInput(sessionId, 'something else\r');
        cli = 'running';
      }
      if (order === 'turn shows running within the wait') cli = 'running';
      await vi.advanceTimersByTimeAsync(5_000);
      await stopped;
      if (order === 'turn shows running after the wait') {
        cli = 'running';
        noteClaudeCliTurnState(sessionId, 'running');
      }
      await vi.advanceTimersByTimeAsync(60_000);
      expect(pty).toEqual(expected);
    } finally {
      vi.useRealTimers();
    }
  });
});

async function settleTicks(): Promise<void> {
  for (let i = 0; i < 25; i++) await new Promise((resolve) => setTimeout(resolve, 1));
}
