/**
 * Codex questions, when a host has installed a `DecisionSink` for the turn.
 *
 * Codex asks a person something in two ways, and both become an
 * `askUserQuestion` decision the host's broker owns:
 *
 * - `item/tool/requestUserInput`, a server request. The answer is the reply
 *   to that request. Writing the reply proves nothing, so delivery waits for
 *   Codex's `serverRequest/resolved` naming the request; without it the
 *   outcome is `indeterminate`, never success.
 * - An `agentMessage` with `delivery: "async"` and `questions`, which is what
 *   Codex 0.177 sends by default (captured fixtures in
 *   `__tests__/fixtures/codexAsyncQuestion.jsonl`). There is no request to
 *   reply to: Codex keeps the turn running and the answer goes in through
 *   `turn/steer` on that turn. Codex's steer reply names the turn it took the
 *   input into, which is the acceptance; a refused steer means the turn that
 *   asked is gone and nothing was applied.
 *
 * With no sink installed (every desktop) nothing here acts: the request
 * handler returns what the protocol returned without a binding (`null`), and
 * async questions are left to the transcript as before.
 */

import type {
  AskUserQuestionAnswerValue,
  DecisionRequest,
  DecisionSink,
  DeliveryOutcome,
  LiveDecisionHandle,
  ProviderAnswer,
  ProviderClosure,
} from '../../decisionSink';
import { validateDecisionAnswer } from '../../decisionSink';
import type {
  CodexAppServerHostBindings,
  CodexAsyncQuestionContext,
  CodexAsyncUserQuestions,
  CodexServerRequestContext,
} from '../../protocols/CodexAppServerProtocol';

type Settlement =
  | { type: 'answer'; value: unknown }
  | { type: 'decline' }
  | { type: 'closed'; closure: ProviderClosure };

export interface CodexLiveDecision {
  readonly handle: LiveDecisionHandle;
  /** Latch a closure and settle the waiter. No-op once answered or closed. */
  close(closure: ProviderClosure): void;
  readonly settled: Promise<Settlement>;
}

interface LiveDecisionParams {
  sessionId: string;
  generation: string;
  providerRequestId: string;
  title: string;
  request: DecisionRequest;
  /** See `LiveDecisionHandle.survivesTurn`. */
  survivesTurn?: boolean;
  /**
   * Hand the answer to Codex. Called at most once at a time; `notDelivered
   * invalid` leaves the decision open for another answer, every other outcome
   * ends it.
   */
  send(answer: ProviderAnswer): Promise<DeliveryOutcome>;
}

export function createCodexLiveDecision(params: LiveDecisionParams): CodexLiveDecision {
  let closed: ProviderClosure | null = null;
  /** No further answer may be sent: answered, closed, or an outcome nobody can undo. */
  let finished = false;
  let sending = false;
  /** A closure that arrived while an answer was crossing; applied only if the answer did not land. */
  let closeAfterSend: ProviderClosure | null = null;
  const listeners = new Set<(closure: ProviderClosure) => void>();
  let resolveSettlement!: (settlement: Settlement) => void;
  const settledPromise = new Promise<Settlement>((resolve) => { resolveSettlement = resolve; });

  const close = (closure: ProviderClosure): void => {
    if (finished) return;
    if (sending) { closeAfterSend ??= closure; return; }
    finished = true;
    closed = closure;
    resolveSettlement({ type: 'closed', closure });
    const toNotify = [...listeners];
    listeners.clear();
    for (const listener of toNotify) {
      try { listener(closure); } catch (error) { console.error('[CODEX] decision closure listener threw:', error); }
    }
  };

  const handle: LiveDecisionHandle = {
    provider: 'openai-codex',
    sessionId: params.sessionId,
    generation: params.generation,
    providerRequestId: params.providerRequestId,
    kind: 'askUserQuestion',
    title: params.title,
    request: params.request,
    ...(params.survivesTurn ? { survivesTurn: true } : {}),
    get closed() { return closed; },
    async deliver(answer: ProviderAnswer): Promise<DeliveryOutcome> {
      if (finished) return { outcome: 'notDelivered', reason: 'closed' };
      if (sending) return { outcome: 'notDelivered', reason: 'invalid', detail: 'another answer is being delivered' };
      const problem = validateDecisionAnswer('askUserQuestion', params.request, answer);
      if (problem) return { outcome: 'notDelivered', reason: 'invalid', detail: problem };
      sending = true;
      let outcome: DeliveryOutcome;
      try {
        outcome = await params.send(answer);
      } catch (error) {
        outcome = { outcome: 'indeterminate', reason: error instanceof Error ? error.message : String(error) };
      } finally {
        sending = false;
      }
      const deferred = closeAfterSend;
      closeAfterSend = null;
      if (outcome.outcome === 'notDelivered') {
        if (deferred) close(deferred);
        else if (outcome.reason === 'closed') close({ reason: 'providerResolved', detail: outcome.detail });
        return outcome;
      }
      // Accepted or indeterminate: either way this request takes no other answer.
      finished = true;
      listeners.clear();
      resolveSettlement(answer.type === 'decline' ? { type: 'decline' } : { type: 'answer', value: answer.type === 'answer' ? answer.value : undefined });
      return outcome;
    },
    onClosed(callback) {
      if (finished) return () => {};
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    },
  };

  return { handle, close, settled: settledPromise };
}

export interface CodexHostDecisionDeps {
  /** The sink installed for the current turn, or null (the desktop). */
  getSink(): DecisionSink | null;
  /** Distinguishes provider instances, so an answer never reaches a successor. */
  generation: string;
  /** The provider's raised decisions, so abort and turn teardown can close them. */
  live: Set<CodexLiveDecision>;
  /** How long to wait for `serverRequest/resolved` after replying. Not a deadline on the person. */
  confirmTimeoutMs?: number;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** Bounds only the wait for Codex's confirmation after an answer was written. */
export const CODEX_ANSWER_CONFIRM_TIMEOUT_MS = 10_000;

/** Text sent into the turn when the person declines an async question. */
export const CODEX_DECLINED_QUESTION_TEXT = 'The person chose not to answer this question. Continue without an answer.';

type RequestUserInputQuestion = {
  id: string;
  header?: string;
  question: string;
  isOther?: boolean;
  isSecret?: boolean;
  options?: Array<{ label: string; description?: string }> | null;
};

/**
 * Question text is the answer key on the wire; make repeated texts distinct.
 * The first occurrence of a text keeps it. A repeat gets the lowest free
 * " (n)" suffix, free against every original text and every key already made,
 * so `["A", "A", "A (2)"]` becomes `["A", "A (3)", "A (2)"]`.
 */
function distinctTexts(texts: string[]): string[] {
  const used = new Set(texts);
  const kept = new Set<string>();
  return texts.map((text) => {
    if (!kept.has(text)) { kept.add(text); return text; }
    let n = 2;
    while (used.has(`${text} (${n})`)) n += 1;
    const key = `${text} (${n})`;
    used.add(key);
    return key;
  });
}

/** `item/tool/requestUserInput` params as an `askUserQuestion` request, with the Codex id for each question. */
export function requestUserInputToDecision(params: { questions?: RequestUserInputQuestion[] }): {
  request: { questions: Array<Record<string, unknown> & { question: string }> };
  idByQuestion: Map<string, string>;
  title: string;
} {
  const questions = (params.questions ?? []).filter((q) => q && typeof q.id === 'string' && typeof q.question === 'string');
  const texts = distinctTexts(questions.map((q) => q.question));
  const idByQuestion = new Map<string, string>();
  const mapped = questions.map((q, i) => {
    idByQuestion.set(texts[i], q.id);
    return {
      question: texts[i],
      ...(q.header ? { header: q.header } : {}),
      ...(q.options && q.options.length > 0
        ? { options: q.options.map((o) => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })) }
        : {}),
      multiSelect: false,
      ...(q.isOther ? { allowOther: true } : {}),
      ...(q.isSecret ? { secret: true } : {}),
    };
  });
  const first = questions[0];
  return { request: { questions: mapped }, idByQuestion, title: first?.header || first?.question || 'Question' };
}

/** An answer value as Codex's `ToolRequestUserInputResponse`. A decline answers nothing. */
export function decisionAnswerToRequestUserInputResponse(
  answer: ProviderAnswer,
  idByQuestion: Map<string, string>,
): { answers: Record<string, { answers: string[] }> } {
  const answers: Record<string, { answers: string[] }> = {};
  if (answer.type !== 'answer') return { answers };
  for (const [question, text] of Object.entries((answer.value as AskUserQuestionAnswerValue).answers ?? {})) {
    const id = idByQuestion.get(question);
    if (id) answers[id] = { answers: [text] };
  }
  return { answers };
}

/** An async question item as an `askUserQuestion` request. */
export function asyncQuestionsToDecision(event: CodexAsyncUserQuestions): {
  request: { questions: Array<{ question: string; options?: Array<{ label: string }>; multiSelect: false }> };
  title: string;
} {
  const texts = distinctTexts(event.questions.map((q) => q.title));
  return {
    request: {
      questions: event.questions.map((q, i) => ({
        question: texts[i],
        ...(q.options && q.options.length > 0 ? { options: q.options.map((label) => ({ label })) } : {}),
        multiSelect: false as const,
      })),
    },
    title: event.questions[0]?.title ?? 'Question',
  };
}

/** The text steered into the turn for an async question's answer. */
export function asyncAnswerText(answer: ProviderAnswer, questions: string[]): string {
  if (answer.type !== 'answer') return CODEX_DECLINED_QUESTION_TEXT;
  const answers = (answer.value as AskUserQuestionAnswerValue).answers ?? {};
  const given = questions.filter((q) => typeof answers[q] === 'string');
  if (given.length === 1 && questions.length === 1) return answers[given[0]];
  return given.map((q) => `${q}: ${answers[q]}`).join('\n') || CODEX_DECLINED_QUESTION_TEXT;
}

/** Closes `live` when the turn that asked completes or the child exits. Returns an unsubscribe. */
function closeWithTurn(
  live: CodexLiveDecision,
  context: Pick<CodexServerRequestContext, 'onNotification' | 'onExit'>,
  turnId: string,
  extra?: (method: string, params: unknown) => void,
): () => void {
  const offNotification = context.onNotification((method, params) => {
    if (method === 'turn/completed') {
      const turn = (params as { turn?: { id?: unknown } } | undefined)?.turn;
      if (turn?.id === turnId) live.close({ reason: 'turnEnded' });
      return;
    }
    extra?.(method, params);
  });
  const offExit = context.onExit(() => live.close({ reason: 'processExited' }));
  return () => { offNotification(); offExit(); };
}

export function createCodexHostDecisionBindings(
  deps: CodexHostDecisionDeps,
): Required<Pick<CodexAppServerHostBindings, 'handleToolUserInput' | 'onAsyncUserQuestions'>> {
  const setTimer = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const confirmTimeoutMs = deps.confirmTimeoutMs ?? CODEX_ANSWER_CONFIRM_TIMEOUT_MS;

  async function handleToolUserInput(raw: unknown, context: CodexServerRequestContext): Promise<unknown> {
    const sink = deps.getSink();
    // No sink: exactly what the protocol returns with no binding.
    if (!sink) return null;
    const params = (raw ?? {}) as { threadId?: string; turnId?: string; itemId?: string; questions?: RequestUserInputQuestion[] };
    const { request, idByQuestion, title } = requestUserInputToDecision(params);
    const sessionId = context.nimbalystSessionId;
    if (!sessionId || request.questions.length === 0) return { answers: {} };

    let reply!: (response: unknown) => void;
    const replied = new Promise<unknown>((resolve) => { reply = resolve; });
    /** Set once Codex says the request is settled (`serverRequest/resolved`). */
    let resolvedByCodex = false;
    const resolvedWaiters = new Set<() => void>();
    const isThisRequest = (p: unknown) => {
      const requestId = (p as { requestId?: unknown } | undefined)?.requestId;
      return requestId === context.rpcId || String(requestId) === String(context.rpcId);
    };

    const live = createCodexLiveDecision({
      sessionId,
      generation: deps.generation,
      providerRequestId: `${params.itemId ?? 'request'}:${String(context.rpcId)}`,
      title,
      request,
      // A secret answer is never written to the prompt queue, so it closes with its turn.
      survivesTurn: !request.questions.some((q) => q.secret === true),
      send: async (answer) => {
        // Listen before writing, so a fast confirmation is not missed.
        const confirmation = new Promise<'resolved' | 'exited' | 'timeout'>((resolve) => {
          if (resolvedByCodex) { resolve('resolved'); return; }
          const timer = setTimer(() => { cleanup(); resolve('timeout'); }, confirmTimeoutMs);
          const onResolved = () => { cleanup(); resolve('resolved'); };
          const offExit = context.onExit(() => { cleanup(); resolve('exited'); });
          function cleanup() { clearTimer(timer); resolvedWaiters.delete(onResolved); offExit(); }
          resolvedWaiters.add(onResolved);
        });
        reply(decisionAnswerToRequestUserInputResponse(answer, idByQuestion));
        const how = await confirmation;
        if (how === 'resolved') return { outcome: 'accepted' };
        return {
          outcome: 'indeterminate',
          reason: how === 'exited'
            ? 'Codex exited after the answer was written, before confirming it.'
            : `Codex did not confirm the answer within ${confirmTimeoutMs} ms.`,
        };
      },
    });

    const unsubscribe = closeWithTurn(live, context, params.turnId ?? '', (method, p) => {
      if (method !== 'serverRequest/resolved' || !isThisRequest(p)) return;
      resolvedByCodex = true;
      for (const waiter of [...resolvedWaiters]) waiter();
      // Before any answer was written, the request is gone. During delivery
      // the closure is deferred and dropped once the answer is accepted.
      live.close({ reason: 'providerResolved' });
    });
    deps.live.add(live);
    try {
      try {
        await sink.raise(live.handle);
      } catch (error) {
        console.error('[CODEX] could not record a question; answering it with nothing:', error);
        live.close({ reason: 'aborted', detail: 'not recorded' });
        return { answers: {} };
      }
      const outcome = await Promise.race([replied, live.settled.then((s) => (s.type === 'closed' ? s : null))]);
      if (outcome && typeof outcome === 'object' && (outcome as Settlement).type === 'closed') {
        // Closed without an answer. If the request is still open on Codex's side, refuse it.
        return { answers: {} };
      }
      return outcome ?? replied;
    } finally {
      deps.live.delete(live);
      // The turn and exit watchers end once the decision is settled.
      void live.settled.then(() => unsubscribe());
    }
  }

  function onAsyncUserQuestions(event: CodexAsyncUserQuestions, context: CodexAsyncQuestionContext): void {
    const sink = deps.getSink();
    if (!sink) return;
    const sessionId = context.nimbalystSessionId;
    if (!sessionId) return;
    const { request, title } = asyncQuestionsToDecision(event);
    const texts = request.questions.map((q) => q.question);
    const live = createCodexLiveDecision({
      sessionId,
      generation: deps.generation,
      providerRequestId: event.itemId,
      title,
      request,
      // The answer still matters after the turn ends: the host sends it as the next prompt.
      survivesTurn: true,
      send: async (answer) => {
        const result = await context.steer(asyncAnswerText(answer, texts));
        if (result.delivered) return { outcome: 'accepted' };
        // Codex refused the steer: the turn that asked has ended. Said as
        // `turnEnded`, not a withdrawal, so a host can still take the answer
        // as the session's next prompt.
        live.close({ reason: 'turnEnded' });
        return { outcome: 'notDelivered', reason: 'closed', detail: 'The turn that asked is no longer running.' };
      },
    });
    const unsubscribe = closeWithTurn(live, context, event.turnId);
    deps.live.add(live);
    void live.settled.then(() => { unsubscribe(); deps.live.delete(live); });
    sink.raise(live.handle).catch((error) => {
      console.error('[CODEX] could not record an async question:', error);
      live.close({ reason: 'aborted', detail: 'not recorded' });
    });
  }

  return { handleToolUserInput, onAsyncUserQuestions };
}
