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
  sessionLookupError: null as Error | null,
  cliTurnState: 'idle' as string | null,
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
  getTerminalSessionManager: () => ({ getClaudeCliLiveTurnState: async () => mocks.cliTurnState }),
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
  // #1744 review round 2: schedules the first table missed. Both run the CLI
  // flush through its production singleton (in-flight guard, retry wiring)
  // and the real submit composer; only submission preparation is replaced, so
  // the test can hold it open. The third schedule, a Stop inside handle()
  // before the message is recorded, needs the real handle() and is in
  // __tests__/MessageStreamingHandler.externalOwnership.test.ts.
  type Schedule = 'a flush in flight when Stop began, and a prompt queued after Stop' | 'Stop between PTY writes';
  interface ScheduleOutcome { old: string; new?: string; writtenAfterStopBegan: string[] }

  async function runCliSchedule(schedule: Schedule): Promise<ScheduleOutcome> {
    const store = mocks.queueStore;
    const sessionId = 'cli1';
    const writes: Array<{ data: string; afterStop: boolean }> = [];
    let stopBegan = false;
    let releasePrep!: () => void;
    const prep = new Promise<void>((resolve) => { releasePrep = resolve; });
    let stopping: Promise<unknown> | undefined;
    const stop = () => stopClaudeCliTurn(sessionId, async () => ({ success: true }));
    mocks.cliSubmit = async (input) => {
      if (schedule === 'a flush in flight when Stop began, and a prompt queued after Stop' && input.prompt === 'queued before Stop') {
        await prep;
      }
      return submitClaudeCliPrompt(input, {
        writeToTerminal: (_id, data) => {
          writes.push({ data, afterStop: stopBegan });
          // Stop lands in the gap after the first write of the prompt.
          if (schedule === 'Stop between PTY writes' && !stopping) {
            stopBegan = true;
            stopping = stop();
          }
        },
        logUserPrompt: async () => {},
        sendAnalytics: () => {},
        delay: ptyWriteDelay,
      });
    };

    await store.create({ id: 'old', sessionId, prompt: 'queued before Stop' });
    const first = flushNextClaudeCliQueuedPromptForSession(sessionId, '/ws');

    if (schedule === 'a flush in flight when Stop began, and a prompt queued after Stop') {
      await vi.waitFor(async () => expect((await store.get('old'))?.status).toBe('executing'));
      stopBegan = true;
      await stop();
      // A prompt queued after the Stop; its flush meets the older one's guard.
      await store.create({ id: 'new', sessionId, prompt: 'queued after Stop' });
      expect(await flushNextClaudeCliQueuedPromptForSession(sessionId, '/ws')).toBe(false);
      releasePrep();
    }
    await first;
    await stopping;
    await settleTicks();

    const outcome: ScheduleOutcome = {
      old: (await store.get('old'))?.status ?? 'none',
      writtenAfterStopBegan: writes.filter((w) => w.afterStop).map((w) => w.data),
    };
    const created = await store.get('new');
    if (created) outcome.new = created.status;

    // Never twice: a later flush (the next idle transition) types nothing more.
    const writesBefore = writes.length;
    await flushNextClaudeCliQueuedPromptForSession(sessionId, '/ws');
    await settleTicks();
    expect(writes.length).toBe(writesBefore);
    return outcome;
  }

  it.each<[Schedule, ScheduleOutcome]>([
    ['a flush in flight when Stop began, and a prompt queued after Stop', {
      old: 'stopped', new: 'completed',
      writtenAfterStopBegan: ['\x1b[200~queued after Stop\x1b[201~', '\r'],
    }],
    ['Stop between PTY writes', { old: 'stopped', writtenAfterStopBegan: ['\x03'] }],
  ])('cli queue, %s', async (schedule, expected) => {
    expect(await runCliSchedule(schedule)).toEqual(expected);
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
});

async function settleTicks(): Promise<void> {
  for (let i = 0; i < 25; i++) await new Promise((resolve) => setTimeout(resolve, 1));
}
