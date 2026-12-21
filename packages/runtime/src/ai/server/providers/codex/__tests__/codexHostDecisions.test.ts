// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import questionCaptures from '../../../protocols/__tests__/fixtures/codexAppServerQuestions.captured.json';
import type { DecisionSink, DeliveryOutcome, LiveDecisionHandle, ProviderClosure } from '../../../decisionSink';
import type { SteerTurnResult } from '../../../AIProvider';
import {
  CODEX_DECLINED_QUESTION_TEXT,
  asyncAnswerText,
  asyncQuestionsToDecision,
  createCodexHostDecisionBindings,
  decisionAnswerToRequestUserInputResponse,
  requestUserInputToDecision,
  type CodexLiveDecision,
} from '../codexHostDecisions';

/**
 * The Codex adapter against what Codex 0.177.1 actually sent (captured
 * frames), with every asynchronous boundary held by the test: the sink's
 * raise, the steer reply and the wait for Codex's confirmation. Each competing
 * event (turn end, child exit, Codex resolving the request, abort) is injected
 * while a boundary is held, then released, and the invariants are checked:
 * a decision settles once, an answer is accepted only on Codex's own word,
 * and a closure never lands on a decision whose answer Codex took.
 */

const captured = questionCaptures as Record<string, { frames: any[] }>;
const asyncFrame = captured['codex-0.177.1-async-question-sleeping'].frames[0];
const turnEndsFrames = captured['codex-0.177.1-async-question-turn-ends'].frames;
const [requestFrame, resolvedFrame] = captured['codex-0.177.1-request-user-input-schema'].frames;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** A fake child as the protocol presents it to a binding. */
function fakeChild() {
  const listeners = new Set<(method: string, params: unknown) => void>();
  const exitListeners = new Set<() => void>();
  let exited = false;
  const steers: Array<{ text: string; reply: ReturnType<typeof deferred<SteerTurnResult>> }> = [];
  return {
    steers,
    notify(method: string, params: unknown) { for (const l of [...listeners]) l(method, params); },
    exit() { exited = true; for (const l of [...exitListeners]) l(); exitListeners.clear(); },
    listenerCount: () => listeners.size + exitListeners.size,
    context(extra: Record<string, unknown> = {}) {
      return {
        nimbalystSessionId: 'session-1',
        workspacePath: '/home/me/app',
        onNotification(listener: (method: string, params: unknown) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
        onExit(listener: () => void) { if (exited) { listener(); return () => {}; } exitListeners.add(listener); return () => { exitListeners.delete(listener); }; },
        steer(text: string) { const reply = deferred<SteerTurnResult>(); steers.push({ text, reply }); return reply.promise; },
        ...extra,
      };
    },
  };
}

/** A sink that records raised handles and the closures each saw. */
function recordingSink(raise?: () => Promise<void>) {
  const raised: Array<{ handle: LiveDecisionHandle; closures: ProviderClosure[] }> = [];
  const sink: DecisionSink = {
    async raise(handle) {
      const entry = { handle, closures: [] as ProviderClosure[] };
      raised.push(entry);
      handle.onClosed((closure) => entry.closures.push(closure));
      if (raise) await raise();
    },
  };
  return { sink, raised };
}

function bindings(sink: DecisionSink | null, timers?: { fire: () => void }) {
  const live = new Set<CodexLiveDecision>();
  let pendingTimer: (() => void) | null = null;
  if (timers) timers.fire = () => { const cb = pendingTimer; pendingTimer = null; cb?.(); };
  const b = createCodexHostDecisionBindings({
    getSink: () => sink,
    generation: 'gen-1',
    live,
    ...(timers ? { setTimer: (cb: () => void) => { pendingTimer = cb; return 1; }, clearTimer: () => { pendingTimer = null; } } : {}),
  });
  return { ...b, live };
}

const answerBlue = { type: 'answer' as const, value: { answers: { 'Red or blue?': 'Blue' } } };

function asyncEvent(frame = asyncFrame) {
  const item = frame.params.item;
  return { threadId: frame.params.threadId, turnId: frame.params.turnId, itemId: item.id, text: item.text, questions: item.questions };
}

describe('Codex async questions on a host', () => {
  it('raises the captured question and steers one answer into the asking turn', async () => {
    const child = fakeChild();
    const { sink, raised } = recordingSink();
    const { onAsyncUserQuestions } = bindings(sink);
    onAsyncUserQuestions(asyncEvent(), child.context() as any);
    await vi.waitFor(() => expect(raised).toHaveLength(1));
    const { handle } = raised[0];
    expect(handle.provider).toBe('openai-codex');
    expect(handle.kind).toBe('askUserQuestion');
    expect(handle.providerRequestId).toBe(asyncFrame.params.item.id);
    expect(handle.request).toEqual({ questions: [{ question: 'Red or blue?', options: [{ label: 'Red' }, { label: 'Blue' }], multiSelect: false }] });
    // Its answer still matters after the turn ends; a host may deliver it as the next prompt.
    expect(handle.survivesTurn).toBe(true);

    const delivering = handle.deliver(answerBlue);
    await vi.waitFor(() => expect(child.steers).toHaveLength(1));
    expect(child.steers[0].text).toBe('Blue');
    child.steers[0].reply.resolve({ delivered: true });
    await expect(delivering).resolves.toEqual({ outcome: 'accepted' });
    await expect(handle.deliver(answerBlue)).resolves.toEqual({ outcome: 'notDelivered', reason: 'closed' });
    expect(child.steers).toHaveLength(1);
    expect(raised[0].closures).toEqual([]);
  });
});

type Competitor = 'turnCompleted' | 'otherTurnCompleted' | 'childExit' | 'abort' | 'secondAnswer';
const COMPETITORS: Competitor[] = ['turnCompleted', 'otherTurnCompleted', 'childExit', 'abort', 'secondAnswer'];

describe('Codex async questions: every competing event at every held boundary', () => {
  async function setup(raiseGate?: Promise<void>) {
    const child = fakeChild();
    const { sink, raised } = recordingSink(raiseGate ? () => raiseGate : undefined);
    const b = bindings(sink);
    const event = asyncEvent();
    b.onAsyncUserQuestions(event, child.context() as any);
    await vi.waitFor(() => expect(raised).toHaveLength(1));
    const inject = async (competitor: Competitor): Promise<DeliveryOutcome | null> => {
      switch (competitor) {
        case 'turnCompleted': child.notify('turn/completed', { threadId: event.threadId, turn: { id: event.turnId, status: 'completed' } }); return null;
        case 'otherTurnCompleted': child.notify('turn/completed', { threadId: event.threadId, turn: { id: 'another-turn' } }); return null;
        case 'childExit': child.exit(); return null;
        case 'abort': for (const live of [...b.live]) live.close({ reason: 'aborted' }); return null;
        case 'secondAnswer': return raised[0].handle.deliver({ type: 'answer', value: { answers: { 'Red or blue?': 'Red' } } });
      }
    };
    return { child, raised, b, event, inject };
  }

  it.each(['turnCompleted', 'childExit', 'abort'] as const)('raise held, %s injected: the closure ends it before any steer', async (competitor) => {
    const gate = deferred<void>();
    const { child, raised, inject } = await setup(gate.promise);
    await inject(competitor);
    gate.resolve();
    await expect(raised[0].handle.deliver(answerBlue)).resolves.toEqual({ outcome: 'notDelivered', reason: 'closed' });
    expect(child.steers).toHaveLength(0);
    expect(raised[0].closures).toHaveLength(1);
  });

  it('raise held, another turn completes: the question stays open and takes its answer', async () => {
    const gate = deferred<void>();
    const { child, raised, inject } = await setup(gate.promise);
    await inject('otherTurnCompleted');
    gate.resolve();
    const delivering = raised[0].handle.deliver(answerBlue);
    await vi.waitFor(() => expect(child.steers).toHaveLength(1));
    child.steers[0].reply.resolve({ delivered: true });
    await expect(delivering).resolves.toEqual({ outcome: 'accepted' });
    expect(raised[0].closures).toEqual([]);
  });

  for (const release of ['delivered', 'refused', 'threw'] as const) {
    it.each(COMPETITORS)(`steer held, %s injected, steer ${release}: one settlement on Codex's word`, async (competitor) => {
      const { child, raised, inject } = await setup();
      const delivering = raised[0].handle.deliver(answerBlue);
      await vi.waitFor(() => expect(child.steers).toHaveLength(1));
      const second = await inject(competitor);
      if (competitor === 'secondAnswer') expect(second).toEqual({ outcome: 'notDelivered', reason: 'invalid', detail: 'another answer is being delivered' });
      // Nothing lands while the answer is crossing.
      expect(raised[0].closures).toEqual([]);
      if (release === 'delivered') child.steers[0].reply.resolve({ delivered: true });
      else if (release === 'refused') child.steers[0].reply.resolve({ delivered: false });
      else child.steers[0].reply.reject(new Error('request timeout: turn/steer'));
      const outcome = await delivering;
      expect(child.steers).toHaveLength(1);
      if (release === 'delivered') {
        expect(outcome).toEqual({ outcome: 'accepted' });
        expect(raised[0].closures).toEqual([]);
      } else if (release === 'threw') {
        expect(outcome).toEqual({ outcome: 'indeterminate', reason: 'request timeout: turn/steer' });
        expect(raised[0].closures).toEqual([]);
      } else {
        expect(outcome).toMatchObject({ outcome: 'notDelivered', reason: 'closed' });
        expect(raised[0].closures).toHaveLength(1);
        // A refused steer means the asking turn is gone: `turnEnded`, so a
        // host can still take the answer as the session's next prompt.
        const expected = competitor === 'childExit' ? 'processExited'
          : competitor === 'abort' ? 'aborted' : 'turnEnded';
        expect(raised[0].closures[0].reason).toBe(expected);
      }
      // Settled either way: no answer is taken twice and the watchers are gone.
      await expect(raised[0].handle.deliver(answerBlue)).resolves.toEqual({ outcome: 'notDelivered', reason: 'closed' });
      await vi.waitFor(() => expect(child.listenerCount()).toBe(0));
    });
  }

  it('closes when the turn that asked ends without an answer (captured: sleep tool off)', async () => {
    const child = fakeChild();
    const { sink, raised } = recordingSink();
    const b = bindings(sink);
    b.onAsyncUserQuestions(asyncEvent(turnEndsFrames[0]), child.context() as any);
    await vi.waitFor(() => expect(raised).toHaveLength(1));
    child.notify(turnEndsFrames[1].method, turnEndsFrames[1].params);
    expect(raised[0].closures).toEqual([{ reason: 'turnEnded' }]);
    await expect(raised[0].handle.deliver(answerBlue)).resolves.toEqual({ outcome: 'notDelivered', reason: 'closed' });
    expect(child.steers).toHaveLength(0);
  });

  it('steers a decline as text, refuses an answer to a question not asked and keeps the decision open', async () => {
    const child = fakeChild();
    const { sink, raised } = recordingSink();
    bindings(sink).onAsyncUserQuestions(asyncEvent(), child.context() as any);
    await vi.waitFor(() => expect(raised).toHaveLength(1));
    const wrong = await raised[0].handle.deliver({ type: 'answer', value: { answers: { 'Green?': 'yes' } } });
    expect(wrong).toMatchObject({ outcome: 'notDelivered', reason: 'invalid' });
    const declining = raised[0].handle.deliver({ type: 'decline' });
    await vi.waitFor(() => expect(child.steers).toHaveLength(1));
    expect(child.steers[0].text).toBe(CODEX_DECLINED_QUESTION_TEXT);
    child.steers[0].reply.resolve({ delivered: true });
    await expect(declining).resolves.toEqual({ outcome: 'accepted' });
  });

  it('closes a question it could not record, and does nothing at all without a sink', async () => {
    const child = fakeChild();
    const failing: DecisionSink = { raise: async () => { throw new Error('disk full'); } };
    const live = new Set<CodexLiveDecision>();
    const withFailing = createCodexHostDecisionBindings({ getSink: () => failing, generation: 'g', live });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    withFailing.onAsyncUserQuestions(asyncEvent(), child.context() as any);
    await vi.waitFor(() => expect(live.size).toBe(0));
    errors.mockRestore();

    const bare = fakeChild();
    const none = bindings(null);
    none.onAsyncUserQuestions(asyncEvent(), bare.context() as any);
    expect(none.live.size).toBe(0);
    expect(bare.listenerCount()).toBe(0);
    expect(bare.steers).toHaveLength(0);
  });
});

type RequestCompetitor = 'resolvedThis' | 'resolvedOther' | 'turnCompleted' | 'childExit' | 'abort' | 'timerFires';
const REQUEST_COMPETITORS: RequestCompetitor[] = ['resolvedThis', 'resolvedOther', 'turnCompleted', 'childExit', 'abort', 'timerFires'];

describe('Codex requestUserInput on a host (schema-shaped frames)', () => {
  async function setup(raiseGate?: Promise<void>) {
    const child = fakeChild();
    const { sink, raised } = recordingSink(raiseGate ? () => raiseGate : undefined);
    const timers = { fire: () => {} };
    const b = bindings(sink, timers);
    const reply = b.handleToolUserInput(requestFrame.params, child.context({ rpcId: requestFrame.id }) as any) as Promise<unknown>;
    await vi.waitFor(() => expect(raised).toHaveLength(1));
    const inject = (competitor: RequestCompetitor) => {
      switch (competitor) {
        case 'resolvedThis': child.notify(resolvedFrame.method, resolvedFrame.params); break;
        case 'resolvedOther': child.notify('serverRequest/resolved', { threadId: 'thread-1', requestId: 99 }); break;
        case 'turnCompleted': child.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1' } }); break;
        case 'childExit': child.exit(); break;
        case 'abort': for (const live of [...b.live]) live.close({ reason: 'aborted' }); break;
        case 'timerFires': timers.fire(); break;
      }
    };
    return { child, raised, b, reply, inject };
  }

  it('maps the question, answers it by Codex question id and is accepted only on serverRequest/resolved', async () => {
    const { raised, reply, inject } = await setup();
    const { handle } = raised[0];
    expect(handle.title).toBe('Color');
    expect(handle.request).toEqual({ questions: [{ question: 'Red or blue?', header: 'Color', options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue', description: 'Cool' }], multiSelect: false }] });
    expect(handle.survivesTurn).toBe(true);
    const delivering = handle.deliver(answerBlue);
    await expect(reply).resolves.toEqual({ answers: { color: { answers: ['Blue'] } } });
    let settled = false;
    void Promise.resolve(delivering).then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    inject('resolvedThis');
    await expect(delivering).resolves.toEqual({ outcome: 'accepted' });
    expect(raised[0].closures).toEqual([]);
  });

  it('a secret question closes with its turn: its answer is never written to a prompt', async () => {
    const child = fakeChild();
    const { sink, raised } = recordingSink();
    const b = bindings(sink);
    const params = { ...requestFrame.params, questions: requestFrame.params.questions.map((q: Record<string, unknown>) => ({ ...q, isSecret: true })) };
    void b.handleToolUserInput(params, child.context({ rpcId: requestFrame.id }) as any);
    await vi.waitFor(() => expect(raised).toHaveLength(1));
    expect(raised[0].handle.survivesTurn).toBeFalsy();
    child.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1' } });
  });

  it.each(REQUEST_COMPETITORS)('confirmation held, %s injected: accepted only when Codex resolved this request', async (competitor) => {
    const { raised, reply, inject } = await setup();
    const delivering = raised[0].handle.deliver(answerBlue);
    await reply;
    inject(competitor);
    // Anything but this request's resolution leaves the outcome open until the bound or exit.
    if (competitor === 'resolvedOther' || competitor === 'turnCompleted' || competitor === 'abort') {
      inject('resolvedThis');
      await expect(delivering).resolves.toEqual({ outcome: 'accepted' });
    } else if (competitor === 'resolvedThis') {
      await expect(delivering).resolves.toEqual({ outcome: 'accepted' });
    } else if (competitor === 'childExit') {
      await expect(delivering).resolves.toMatchObject({ outcome: 'indeterminate', reason: expect.stringContaining('exited') });
    } else {
      await expect(delivering).resolves.toMatchObject({ outcome: 'indeterminate', reason: expect.stringContaining('did not confirm') });
    }
    // An answer Codex took, or might have taken, is never followed by a closure.
    expect(raised[0].closures).toEqual([]);
    await expect(raised[0].handle.deliver(answerBlue)).resolves.toEqual({ outcome: 'notDelivered', reason: 'closed' });
  });

  it.each(['resolvedThis', 'turnCompleted', 'childExit', 'abort'] as const)('no answer yet, %s: closed, and the request is answered with nothing', async (competitor) => {
    const { raised, reply, inject } = await setup();
    inject(competitor);
    await expect(reply).resolves.toEqual({ answers: {} });
    expect(raised[0].closures).toHaveLength(1);
    expect(raised[0].closures[0].reason).toBe({ resolvedThis: 'providerResolved', turnCompleted: 'turnEnded', childExit: 'processExited', abort: 'aborted' }[competitor]);
    await expect(raised[0].handle.deliver(answerBlue)).resolves.toEqual({ outcome: 'notDelivered', reason: 'closed' });
  });

  it.each(['resolvedThis', 'childExit', 'abort'] as const)('raise held, %s injected: nothing is written as an answer', async (competitor) => {
    const gate = deferred<void>();
    const { raised, reply, inject } = await setup(gate.promise);
    inject(competitor);
    gate.resolve();
    await expect(reply).resolves.toEqual({ answers: {} });
    expect(raised[0].closures).toHaveLength(1);
  });

  it('answers with nothing when the sink cannot record, and returns null without a sink', async () => {
    const child = fakeChild();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = createCodexHostDecisionBindings({ getSink: () => ({ raise: async () => { throw new Error('disk full'); } }), generation: 'g', live: new Set() });
    await expect(failing.handleToolUserInput(requestFrame.params, child.context({ rpcId: 7 }) as any)).resolves.toEqual({ answers: {} });
    errors.mockRestore();
    const none = bindings(null);
    await expect(none.handleToolUserInput(requestFrame.params, child.context({ rpcId: 7 }) as any)).resolves.toBeNull();
  });

  it('declines with an empty answer map', async () => {
    const { raised, reply, inject } = await setup();
    const declining = raised[0].handle.deliver({ type: 'decline' });
    await expect(reply).resolves.toEqual({ answers: {} });
    inject('resolvedThis');
    await expect(declining).resolves.toEqual({ outcome: 'accepted' });
  });
});

describe('question keys', () => {
  // Question text is the answer key; a repeat must not collide with another
  // question's own text or with a key made for an earlier repeat.
  const texts = ['Which color?', 'Which color?', 'Which color? (2)', 'Which color?'];

  it('requestUserInput: every question gets its own key and its answer reaches its own Codex id', () => {
    const { request, idByQuestion } = requestUserInputToDecision({ questions: texts.map((question, i) => ({ id: `q${i}`, question })) });
    const keys = request.questions.map((q) => q.question);
    expect(new Set(keys).size).toBe(texts.length);
    expect(keys[2]).toBe('Which color? (2)');
    expect(idByQuestion.size).toBe(texts.length);
    const answers = Object.fromEntries(keys.map((key, i) => [key, `a${i}`]));
    expect(decisionAnswerToRequestUserInputResponse({ type: 'answer', value: { answers } } as any, idByQuestion)).toEqual({
      answers: { q0: { answers: ['a0'] }, q1: { answers: ['a1'] }, q2: { answers: ['a2'] }, q3: { answers: ['a3'] } },
    });
  });

  it('async questions: every question gets its own key and the steered text carries each answer', () => {
    const { request } = asyncQuestionsToDecision({ threadId: 't', turnId: 'u', itemId: 'i', text: '', questions: texts.map((title) => ({ title, options: null })) });
    const keys = request.questions.map((q) => q.question);
    expect(new Set(keys).size).toBe(texts.length);
    expect(keys[2]).toBe('Which color? (2)');
    const answers = Object.fromEntries(keys.map((key, i) => [key, `a${i}`]));
    expect(asyncAnswerText({ type: 'answer', value: { answers } } as any, keys).split('\n')).toHaveLength(texts.length);
  });
});
