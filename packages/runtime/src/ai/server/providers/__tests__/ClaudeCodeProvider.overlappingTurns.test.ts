// @vitest-environment node
/**
 * Two sendMessage calls can overlap on one provider: an answer to a form whose
 * waiter is gone resumes the session while its turn is still running. The newer
 * turn takes over the provider's live fields, so the older turn's teardown must
 * leave them alone. If it clears them, the newer subprocess has no handle: it
 * cannot be aborted, the provider reports idle, and the next message starts
 * another subprocess beside it.
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

vi.mock('electron', async () => ({
  app: { ...(await import('../../../../../../electron/test-stubs/privateUserData')).testApp, isPackaged: false },
}));

vi.mock('../claudeCode/cliPathResolver', () => ({
  resolveClaudeAgentCliPath: async () => '/fake/claude',
}));

vi.mock('../../../../electron/claudeCodeEnvironment', () => ({
  setupClaudeCodeEnvironment: () => ({}),
  resolveNativeBinaryPath: () => undefined,
}));

const queryMock = vi.fn();
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (args: unknown) => queryMock(args),
}));

// Pass-through by default; one test holds attachment preparation open.
const prepareGate = vi.hoisted(() => ({ hold: null as Promise<void> | null, entered: 0 }));
vi.mock('../claudeCode/turnPrologue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../claudeCode/turnPrologue')>();
  return {
    ...actual,
    prepareTurnAttachments: async (params: Parameters<typeof actual.prepareTurnAttachments>[0]) => {
      prepareGate.entered += 1;
      if (prepareGate.hold) await prepareGate.hold;
      return actual.prepareTurnAttachments(params);
    },
  };
});

import os from 'os';
import { ClaudeCodeProvider } from '../ClaudeCodeProvider';
import { AISessionsRepository } from '../../../../storage/repositories/AISessionsRepository';

const INIT_CHUNK = {
  type: 'system',
  subtype: 'init',
  session_id: 'sdk-session-1',
  slash_commands: [],
  skills: [],
  mcp_servers: [],
  tools: [],
};

type LiveQuery = AsyncIterable<unknown> & { close: ReturnType<typeof vi.fn>; controller: AbortController };

/** A subprocess that stays busy until its turn's controller aborts. */
function liveQuery(controller: AbortController): LiveQuery {
  return {
    async *[Symbol.asyncIterator]() {
      yield INIT_CHUNK;
      if (!controller.signal.aborted) {
        await new Promise((resolve) => controller.signal.addEventListener('abort', resolve, { once: true }));
      }
    },
    interrupt: async () => {},
    streamInput: async () => {},
    close: vi.fn(),
    controller,
  } as unknown as LiveQuery;
}

async function makeProvider(): Promise<ClaudeCodeProvider> {
  const provider = new ClaudeCodeProvider();
  await provider.initialize({ provider: 'claude-code', model: 'sonnet' } as never);
  const internals = provider as unknown as Record<string, unknown>;
  internals.logAgentMessage = vi.fn(async () => {});
  internals.logAgentMessageNonBlocking = vi.fn();
  internals.logError = vi.fn();
  internals.logSecurity = vi.fn();
  internals.flushPendingWrites = vi.fn(async () => {});
  internals.processTranscriptMessages = vi.fn(async () => {});
  internals.scheduleTranscriptProcessing = vi.fn();
  internals.emitTodoUpdate = vi.fn(async () => {});
  internals.emitTaskUpdate = vi.fn(async () => {});
  internals.maybeApplyDefaultSessionPhase = vi.fn(async () => {});
  internals.checkSessionExists = vi.fn(async () => true);
  internals.getMcpServersSnapshot = vi.fn(async () => ({}));
  internals.ensureGitContext = vi.fn(async () => {});
  internals.sessions = {
    getSessionId: () => null,
    captureSessionId: vi.fn(),
    expireSession: vi.fn(),
    getBranchedFrom: () => null,
  };
  return provider;
}

async function drain(provider: ClaudeCodeProvider, message: string): Promise<void> {
  const turn = provider.sendMessage(message, { mode: 'agent' } as never, 'nimbalyst-session-1', undefined, os.tmpdir());
  for await (const _chunk of turn) {
    // Only the provider's state matters here.
  }
}

const ASSISTANT_CHUNK = {
  type: 'assistant',
  session_id: 'sdk-session-1',
  message: { id: 'msg_1', content: [{ type: 'text', text: 'done' }] },
};

const RESULT_CHUNK = { type: 'result', subtype: 'success', is_error: false, num_turns: 1 };

/** A subprocess that finishes its turn, then stays alive the way the CLI does between turns. */
function finishedQuery(controller: AbortController): LiveQuery {
  return {
    async *[Symbol.asyncIterator]() {
      yield INIT_CHUNK;
      yield ASSISTANT_CHUNK;
      yield RESULT_CHUNK;
      if (!controller.signal.aborted) {
        await new Promise((resolve) => controller.signal.addEventListener('abort', resolve, { once: true }));
      }
    },
    interrupt: async () => {},
    streamInput: async () => {},
    close: vi.fn(),
    controller,
  } as unknown as LiveQuery;
}

type PromptController = { isEnded(): boolean };

async function waitForQueries(count: number): Promise<void> {
  await vi.waitFor(() => expect(queryMock.mock.calls.length).toBe(count), { timeout: 5000 });
}

describe('overlapping ClaudeCodeProvider turns', () => {
  const started: LiveQuery[] = [];

  beforeEach(() => {
    AISessionsRepository.setStore({ get: async () => ({ metadata: {} }) } as never);
    started.length = 0;
    queryMock.mockReset();
    queryMock.mockImplementation(({ options }: { options: { abortController: AbortController } }) => {
      const query = liveQuery(options.abortController);
      started.push(query);
      return query;
    });
  });
  afterEach(() => AISessionsRepository.clearStore());

  async function waitForInterruptWaiter(provider: ClaudeCodeProvider) {
    const internals = provider as unknown as { interruptResolve: (() => void) | null };
    await waitForQueries(1);
    await vi.waitFor(() => expect(typeof internals.interruptResolve).toBe('function'));
  }

  it('keeps the original reply active until the SDK acknowledges the interrupt', async () => {
    const provider = await makeProvider();
    let acknowledge!: () => void;
    const ack = new Promise<void>(resolve => { acknowledge = resolve; });
    const interrupt = vi.fn(() => ack);
    queryMock.mockImplementationOnce(({ options }: { options: { abortController: AbortController } }) => ({
      ...liveQuery(options.abortController), interrupt,
    }));
    let settled = false;
    const running = drain(provider, 'ordinary message').then(() => { settled = true; });
    let cut: ReturnType<typeof provider.interruptCurrentTurn> | undefined;
    try {
      await waitForInterruptWaiter(provider);
      cut = provider.interruptCurrentTurn();
      await vi.waitFor(() => expect(interrupt).toHaveBeenCalledOnce());
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(settled).toBe(false);
      expect(provider.isLeadBusy()).toBe(true);
      acknowledge();
      expect(await cut).toEqual({ method: 'interrupt' });
      await running;
      expect(settled).toBe(true);
    } finally { acknowledge(); provider.abort(); await running; await cut; }
  });

  it('a rejected interrupt leaves the original response available for normal terminal settlement', async () => {
    const provider = await makeProvider();
    let rejectAck!: (cause: Error) => void;
    let resolveAck!: () => void;
    let terminal!: () => void;
    const ack = new Promise<void>((resolve, reject) => { resolveAck = resolve; rejectAck = reject; });
    const terminalFrame = new Promise<void>(resolve => { terminal = resolve; });
    const interrupt = vi.fn(() => ack);
    queryMock.mockImplementationOnce(() => ({
      async *[Symbol.asyncIterator]() {
        yield INIT_CHUNK;
        await terminalFrame;
        yield ASSISTANT_CHUNK;
        yield RESULT_CHUNK;
      },
      interrupt, streamInput: async () => {}, close: vi.fn(),
    }));
    let settled = false;
    const running = drain(provider, 'ordinary message').then(() => { settled = true; });
    let cut: ReturnType<typeof provider.interruptCurrentTurn> | undefined;
    try {
      await waitForInterruptWaiter(provider);
      cut = provider.interruptCurrentTurn();
      await vi.waitFor(() => expect(interrupt).toHaveBeenCalledOnce());
      rejectAck(new Error('fixture acknowledgement lost'));
      expect(await cut).toEqual({ method: 'interrupt' });
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(settled).toBe(false);
      expect(provider.isLeadBusy()).toBe(true);
      terminal();
      await running;
      expect(settled).toBe(true);
    } finally { terminal(); resolveAck(); provider.abort(); await running; await cut; }
  });

  it.each(['terminal frame', 'SDK iterator end'] as const)('allows %s before ACK without affecting the next reply', async ending => {
    const provider = await makeProvider();
    let acknowledge!: () => void;
    let terminal!: () => void;
    const ack = new Promise<void>(resolve => { acknowledge = resolve; });
    const finish = new Promise<void>(resolve => { terminal = resolve; });
    const interrupt = vi.fn(() => ack);
    queryMock.mockImplementationOnce(() => ({
      async *[Symbol.asyncIterator]() {
        yield INIT_CHUNK;
        await finish;
        if (ending === 'terminal frame') {
          yield ASSISTANT_CHUNK;
          yield RESULT_CHUNK;
        }
      },
      interrupt, streamInput: async () => {}, close: vi.fn(),
    }));
    let settled = false;
    const first = drain(provider, 'first').then(() => { settled = true; });
    let second: Promise<void> | undefined;
    let secondSettled = false;
    let cut: ReturnType<typeof provider.interruptCurrentTurn> | undefined;
    try {
      await waitForInterruptWaiter(provider);
      cut = provider.interruptCurrentTurn();
      await vi.waitFor(() => expect(interrupt).toHaveBeenCalledOnce());
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(settled).toBe(false);
      terminal();
      await first;
      expect(settled).toBe(true);
      second = drain(provider, 'second').then(() => { secondSettled = true; });
      await waitForQueries(2);
      const internals = provider as unknown as { leadQuery: unknown; abortController: AbortController | null; interruptResolve: (() => void) | null };
      await vi.waitFor(() => expect(typeof internals.interruptResolve).toBe('function'));
      const next = started[0];
      expect(internals.leadQuery).toBe(next);
      const nextWaiter = internals.interruptResolve;
      acknowledge();
      expect(await cut).toEqual({ method: 'interrupt' });
      expect(internals.leadQuery).toBe(next);
      expect(internals.abortController).toBe(next.controller);
      expect(internals.interruptResolve).toBe(nextWaiter);
      expect(next.controller.signal.aborted).toBe(false);
      expect(secondSettled).toBe(false);
    } finally { terminal(); acknowledge(); provider.abort(); await first; await second; await cut; }
  });

  // #2119 follow-up: the SDK's control request has no timeout, so an interrupt
  // the CLI never answers must not hold Send now until a hard Stop.
  it('falls back to ending the turn when the SDK never acknowledges the interrupt', async () => {
    const provider = await makeProvider();
    (provider as unknown as { interruptAckTimeoutMs: number }).interruptAckTimeoutMs = 20;
    const interrupt = vi.fn(() => new Promise<void>(() => {}));
    queryMock.mockImplementationOnce(({ options }: { options: { abortController: AbortController } }) => ({
      ...liveQuery(options.abortController), interrupt,
    }));
    let settled = false;
    const running = drain(provider, 'ordinary message').then(() => { settled = true; });
    try {
      await waitForInterruptWaiter(provider);
      expect(await provider.interruptCurrentTurn()).toEqual({ method: 'interrupt' });
      await running;
      expect(settled).toBe(true);
      expect(provider.isLeadBusy()).toBe(false);
    } finally { provider.abort(); await running; }
  });

  // A rejected interrupt is not an acknowledgement either. When the original
  // iterator then never reaches a terminal frame, Send now must still not wait
  // without limit (the stream watchdog is off during a foreground tool).
  it('falls back to ending the turn when the interrupt is rejected and no terminal frame follows', async () => {
    const provider = await makeProvider();
    (provider as unknown as { interruptAckTimeoutMs: number }).interruptAckTimeoutMs = 20;
    const interrupt = vi.fn(() => Promise.reject(new Error('fixture: transport closed')));
    queryMock.mockImplementationOnce(() => ({
      async *[Symbol.asyncIterator]() {
        yield INIT_CHUNK;
        await new Promise<void>(() => {});
      },
      interrupt, streamInput: async () => {}, close: vi.fn(),
    }));
    let settled = false;
    const running = drain(provider, 'ordinary message').then(() => { settled = true; });
    try {
      await waitForInterruptWaiter(provider);
      expect(await provider.interruptCurrentTurn()).toEqual({ method: 'interrupt' });
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 2000 });
    } finally { provider.abort(); await running; }
  });

  // V1-18: the host cancels in-flight background-result wakes on Stop only.
  // Send now on a session with no turn falls back to abort() internally; that
  // reset is not a Stop and must not cancel them.
  it('counts a Stop, but not the reset Send now does on a session with no turn', async () => {
    const provider = await makeProvider();
    const before = provider.getStopCount();
    expect(await provider.interruptCurrentTurn()).toEqual(expect.objectContaining({ hadActiveTurn: false }));
    expect(provider.getStopCount()).toBe(before);
    provider.abort();
    expect(provider.getStopCount()).toBe(before + 1);
  });

  it('hard Stop stays responsive when an SDK interrupt acknowledgement is pending', async () => {
    const provider = await makeProvider();
    let acknowledge!: () => void;
    const ack = new Promise<void>(resolve => { acknowledge = resolve; });
    const interrupt = vi.fn(() => ack);
    let controller!: AbortController;
    queryMock.mockImplementationOnce(({ options }: { options: { abortController: AbortController } }) => {
      controller = options.abortController;
      return { ...liveQuery(controller), interrupt };
    });
    const running = drain(provider, 'ordinary message');
    let cut: ReturnType<typeof provider.interruptCurrentTurn> | undefined;
    let cutSettled = false;
    try {
      await waitForInterruptWaiter(provider);
      cut = provider.interruptCurrentTurn().then(result => { cutSettled = true; return result; });
      await vi.waitFor(() => expect(interrupt).toHaveBeenCalledOnce());
      provider.abort();
      await running;
      expect(controller.signal.aborted).toBe(true);
      expect(cutSettled).toBe(false);
      acknowledge();
      await cut;
    } finally { acknowledge(); provider.abort(); await running; await cut; }
  });

  it('keeps the newer turn stoppable after the older turn tears down', async () => {
    const provider = await makeProvider();
    const internals = provider as unknown as { leadQuery: unknown; abortController: AbortController | null };

    const first = drain(provider, 'first');
    await waitForQueries(1);
    const second = drain(provider, 'second');
    await waitForQueries(2);
    await first;

    expect(started[0].controller.signal.aborted).toBe(true);
    expect(internals.leadQuery).toBe(started[1]);
    expect(internals.abortController).toBe(started[1].controller);
    expect(provider.isLeadBusy()).toBe(true);

    provider.abort();
    expect(started[1].controller.signal.aborted).toBe(true);
    await second;
  });

  it('never leaves two subprocesses running when a third message arrives', async () => {
    const provider = await makeProvider();

    const first = drain(provider, 'first');
    await waitForQueries(1);
    const second = drain(provider, 'second');
    await waitForQueries(2);
    await first;
    const third = drain(provider, 'third');
    await waitForQueries(3);
    await second;

    expect(started[0].controller.signal.aborted).toBe(true);
    expect(started[1].controller.signal.aborted).toBe(true);
    expect(started[2].controller.signal.aborted).toBe(false);

    provider.abort();
    await third;
  });

  it('closes the superseded subprocess', async () => {
    const provider = await makeProvider();

    const first = drain(provider, 'first');
    await waitForQueries(1);
    const second = drain(provider, 'second');
    await waitForQueries(2);
    await first;

    expect(started[0].close).toHaveBeenCalled();
    expect(started[1].close).not.toHaveBeenCalled();

    provider.abort();
    await second;
  });

  it('does not let the older turn\'s grace timer close the newer turn\'s prompt stream', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      queryMock.mockImplementationOnce(({ options }: { options: { abortController: AbortController } }) => {
        const query = finishedQuery(options.abortController);
        started.push(query);
        return query;
      });
      const provider = await makeProvider();
      const internals = provider as unknown as { promptController: PromptController | null };

      // The consumer stops pulling right after `complete`, so the first turn's
      // grace timer is armed and its teardown has not run yet.
      const firstTurn = provider.sendMessage('first', { mode: 'agent' } as never, 'nimbalyst-session-1', undefined, os.tmpdir());
      const firstIterator = firstTurn[Symbol.asyncIterator]();
      for (;;) {
        const { value, done } = await firstIterator.next();
        if (done || (value as { type?: string }).type === 'complete') break;
      }

      const second = drain(provider, 'second');
      await waitForQueries(2);
      const secondPrompt = internals.promptController;
      expect(secondPrompt?.isEnded()).toBe(false);

      vi.advanceTimersByTime(31_000);
      expect(secondPrompt?.isEnded()).toBe(false);

      while (!(await firstIterator.next()).done) { /* let the first turn tear down */ }
      expect(internals.promptController).toBe(secondPrompt);
      expect(secondPrompt?.isEnded()).toBe(false);

      provider.abort();
      await second;
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the newer turn\'s prompt stream when the older turn finishes building its prompt last', async () => {
    const provider = await makeProvider();
    const internals = provider as unknown as {
      promptController: PromptController | null;
      getMcpServersSnapshot: () => Promise<Record<string, unknown>>;
    };
    let releaseFirstBuild!: () => void;
    const firstBuildGate = new Promise<void>((resolve) => { releaseFirstBuild = resolve; });
    let snapshotCalls = 0;
    internals.getMcpServersSnapshot = vi.fn(async () => {
      snapshotCalls += 1;
      if (snapshotCalls === 1) await firstBuildGate;
      return {};
    });

    const first = drain(provider, 'first');
    await vi.waitFor(() => expect(snapshotCalls).toBe(1), { timeout: 5000 });
    const second = drain(provider, 'second');
    await waitForQueries(1);
    const secondPrompt = internals.promptController;
    expect(secondPrompt?.isEnded()).toBe(false);

    releaseFirstBuild();
    await first;

    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(internals.promptController).toBe(secondPrompt);
    expect(secondPrompt?.isEnded()).toBe(false);

    provider.abort();
    await second;
  });

  // A host stop that lands while the provider is still preparing the turn finds
  // no query to interrupt. The host's signal is read at the last step before the
  // query is created, so the SDK is never started for a stopped turn.
  it('creates no query when the host signal aborts during attachment preparation', async () => {
    const provider = await makeProvider();
    let release!: () => void;
    prepareGate.hold = new Promise<void>((resolve) => { release = resolve; });
    prepareGate.entered = 0;
    const host = new AbortController();
    // If a query does start, it ends at once so the assertion, not a timeout, reports it.
    queryMock.mockImplementationOnce(({ options }: { options: { abortController: AbortController } }) => finishedQuery(options.abortController));
    try {
      provider.setHostTurnSignal(host.signal);
      const turn = provider.sendMessage('stopped early', { mode: 'agent' } as never, 'nimbalyst-session-1', undefined, os.tmpdir(), []);
      const chunks: unknown[] = [];
      const running = (async () => { for await (const chunk of turn) chunks.push(chunk); })();
      await vi.waitFor(() => expect(prepareGate.entered).toBe(1), { timeout: 5000 });
      host.abort();
      await provider.interruptCurrentTurn();
      release();
      await running;
      expect(queryMock).not.toHaveBeenCalled();
    } finally {
      prepareGate.hold = null;
      release();
      provider.abort();
    }
  });

  // An adopted query awaits the built prompt before it pushes the follow-up, so
  // a host stop can land after the pre-query check. It must not reach the CLI.
  it('pushes no follow-up into an adopted query when the host signal aborts while the prompt is read', async () => {
    const provider = await makeProvider();
    const deliver = (provider as unknown as {
      deliverToAdoptedQuery(adopted: unknown, promptInput: AsyncIterable<unknown>, built: { end(reason: string): void }, uuid: string | null, send: boolean, hostSignal?: AbortSignal): Promise<{ unsent: unknown; stopped?: true }>;
    }).deliverToAdoptedQuery.bind(provider);
    const run = async (hostSignal: AbortSignal | undefined, abortDuringRead: AbortController | null) => {
      let releaseRead!: () => void;
      const reading = new Promise<void>((resolve) => { releaseRead = resolve; });
      let entered!: () => void;
      const enteredRead = new Promise<void>((resolve) => { entered = resolve; });
      const promptInput: AsyncIterable<unknown> = {
        [Symbol.asyncIterator]: () => ({
          next: async () => { entered(); await reading; return { value: { type: 'user', message: { content: 'follow up' } }, done: false }; },
        }),
      };
      const push = vi.fn(() => true);
      const ends: string[] = [];
      const delivering = deliver({ promptController: { push }, query: {} }, promptInput, { end: (reason) => ends.push(reason) }, null, true, hostSignal);
      await enteredRead;
      abortDuringRead?.abort();
      releaseRead();
      return { result: await delivering, push, ends };
    };

    const host = new AbortController();
    const stopped = await run(host.signal, host);
    expect(stopped.push).not.toHaveBeenCalled();
    expect(stopped.result.stopped).toBe(true);
    expect(stopped.ends).toEqual(['stopped']);

    // No signal (every desktop turn): the follow-up is pushed as before.
    const desktop = await run(undefined, null);
    expect(desktop.push).toHaveBeenCalledOnce();
    expect(desktop.result.stopped).toBeUndefined();
    expect(desktop.ends).toEqual(['adopted-live-query']);
  });

  it('without a host signal a turn still starts its query after preparation', async () => {
    const provider = await makeProvider();
    const running = drain(provider, 'desktop turn');
    await waitForQueries(1);
    provider.abort();
    await running;
  });
});
