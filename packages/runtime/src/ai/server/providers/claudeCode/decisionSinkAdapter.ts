/**
 * Claude's AskUserQuestion and ExitPlanMode, when a host has installed a
 * `DecisionSink` for the turn.
 *
 * The host's broker owns the record, every viewer and the answer, so this path
 * writes no transcript rows, emits no renderer events, starts no poller and no
 * timer. The tool call waits on one in-memory handle and is settled only by the
 * handle's `deliver()` or by its closure (abort, turn teardown). Nothing here
 * runs when no sink is installed: the desktop's waiters are unchanged.
 */

import type {
  AskUserQuestionAnswerValue,
  DecisionKind,
  DecisionRequest,
  DecisionSink,
  DeliveryOutcome,
  ExitPlanModeAnswerValue,
  LiveDecisionHandle,
  ProviderAnswer,
  ProviderClosure,
} from '../../decisionSink';
import { validateDecisionAnswer } from '../../decisionSink';
import { exitPlanModeDenialReason } from '../../../exitPlanModeDeferral';
import { DISMISSED_ANSWER_TEXT } from './askUserQuestion';

type ToolDecision = { behavior: 'allow' | 'deny'; updatedInput?: any; message?: string };

type Settlement =
  | { type: 'answer'; value: unknown }
  | { type: 'decline' }
  | { type: 'closed'; closure: ProviderClosure };

/** A raised decision as the provider holds it: the handle plus the provider-side close. */
export interface ClaudeLiveDecision {
  readonly handle: LiveDecisionHandle;
  /** Latch a closure and settle the waiter. No-op once answered or closed. */
  close(closure: ProviderClosure): void;
  readonly settled: Promise<Settlement>;
}

interface LiveDecisionParams {
  sessionId: string;
  generation: string;
  providerRequestId: string;
  kind: DecisionKind;
  title: string;
  request: DecisionRequest;
  /** Returns a reason when the answer value is not one this request can take. */
  validate: (value: unknown) => string | null;
}

export function createClaudeLiveDecision(params: LiveDecisionParams): ClaudeLiveDecision {
  let closed: ProviderClosure | null = null;
  let settled = false;
  const listeners = new Set<(closure: ProviderClosure) => void>();
  let resolveSettlement!: (settlement: Settlement) => void;
  const settledPromise = new Promise<Settlement>((resolve) => { resolveSettlement = resolve; });

  const close = (closure: ProviderClosure): void => {
    if (settled) return;
    settled = true;
    closed = closure;
    resolveSettlement({ type: 'closed', closure });
    const toNotify = [...listeners];
    listeners.clear();
    for (const listener of toNotify) {
      try {
        listener(closure);
      } catch (error) {
        console.error('[CLAUDE-CODE] decision closure listener threw:', error);
      }
    }
  };

  const handle: LiveDecisionHandle = {
    provider: 'claude-code',
    sessionId: params.sessionId,
    generation: params.generation,
    providerRequestId: params.providerRequestId,
    kind: params.kind,
    title: params.title,
    request: params.request,
    // A question's answer still matters after the turn ends (a host restart
    // ends it); a plan approval does not, so it closes with its turn.
    ...(params.kind === 'askUserQuestion' ? { survivesTurn: true } : {}),
    get closed() {
      return closed;
    },
    deliver(answer: ProviderAnswer): DeliveryOutcome {
      if (settled) return { outcome: 'notDelivered', reason: 'closed' };
      if (answer.type === 'answer') {
        const problem = params.validate(answer.value);
        if (problem) return { outcome: 'notDelivered', reason: 'invalid', detail: problem };
      } else if (answer.type !== 'decline') {
        return { outcome: 'notDelivered', reason: 'invalid', detail: 'unknown answer type' };
      }
      settled = true;
      listeners.clear();
      resolveSettlement(answer.type === 'decline' ? { type: 'decline' } : { type: 'answer', value: answer.value });
      return { outcome: 'accepted' };
    },
    onClosed(callback) {
      if (settled) return () => {};
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    },
  };

  return { handle, close, settled: settledPromise };
}

export interface DecisionSinkAdapterDeps {
  sink: DecisionSink;
  /** The provider's set of raised decisions, so abort and the stall watchdog can see them. */
  liveDecisions: Set<ClaudeLiveDecision>;
  sessionId: string | undefined;
  generation: string;
  /**
   * Persist the text this provider streamed before the tool call. The request
   * row takes the next transcript id the moment it is raised, so text still in
   * the write queue would otherwise land after the question for every viewer.
   */
  flushBeforeRaise?: () => Promise<void>;
}

/**
 * How long a raise waits for the provider's earlier text to be written. A
 * write that never settles must not keep the question from existing at all.
 */
export const FLUSH_BEFORE_RAISE_LIMIT_MS = 10_000;

type WaitResult = Settlement | { type: 'raiseFailed'; error: unknown };

async function raiseAndWait(
  deps: DecisionSinkAdapterDeps,
  params: Omit<LiveDecisionParams, 'sessionId' | 'generation'> & { sessionId: string },
  signal: AbortSignal,
): Promise<WaitResult> {
  // A listener added to an already-aborted signal never fires (#1549).
  if (signal.aborted) return { type: 'closed', closure: { reason: 'aborted' } };

  const live = createClaudeLiveDecision({ ...params, generation: deps.generation });
  const onAbort = () => live.close({ reason: 'aborted' });
  signal.addEventListener('abort', onAbort, { once: true });
  deps.liveDecisions.add(live);
  try {
    if (deps.flushBeforeRaise) {
      // Raced with the handle's own settlement, so an abort or teardown during
      // the flush ends the wait at once and nothing is raised. A failed or
      // stuck flush still raises: order is worth less than the question. The
      // limit bounds only this storage step, never the person's answer.
      const flushed = deps.flushBeforeRaise().then(
        () => 'flushed' as const,
        (error) => {
          console.error('[CLAUDE-CODE] could not persist streamed text before a decision:', error);
          return 'flushed' as const;
        },
      );
      let limitTimer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<'limit'>((resolve) => {
        limitTimer = setTimeout(() => resolve('limit'), FLUSH_BEFORE_RAISE_LIMIT_MS);
      });
      try {
        const first = await Promise.race([flushed, limit, live.settled]);
        if (first === 'limit') {
          console.error(
            `[CLAUDE-CODE] streamed text before decision ${params.providerRequestId} was not written within `
            + `${FLUSH_BEFORE_RAISE_LIMIT_MS}ms; raising the decision without it. The text may appear after the question.`,
          );
        } else if (first !== 'flushed') {
          return first;
        }
      } finally {
        clearTimeout(limitTimer);
      }
    }
    try {
      await deps.sink.raise(live.handle);
    } catch (error) {
      live.close({ reason: 'aborted', detail: 'not recorded' });
      return { type: 'raiseFailed', error };
    }
    return await live.settled;
  } finally {
    signal.removeEventListener('abort', onAbort);
    deps.liveDecisions.delete(live);
  }
}

function notRecordedMessage(what: string, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `This host could not record the ${what}, so nobody can answer it: ${detail}`;
}

export async function handleAskUserQuestionViaSink(
  deps: DecisionSinkAdapterDeps & { supportsUnansweredAnnotation?: () => boolean },
  params: { input: any; signal: AbortSignal; toolUseID?: string },
): Promise<ToolDecision> {
  const { input, signal, toolUseID } = params;
  const questions: any[] = input?.questions || [];
  if (questions.length === 0) {
    return { behavior: 'allow', updatedInput: { ...input, answers: {} } };
  }
  if (!deps.sessionId) {
    return { behavior: 'deny', message: 'This host has no session to record the question in.' };
  }

  const questionId = toolUseID || `ask-${deps.sessionId}-${Date.now()}`;
  const first = questions[0];
  const title = typeof first?.header === 'string' && first.header
    ? first.header
    : typeof first?.question === 'string' ? first.question : 'Question';

  const result = await raiseAndWait(deps, {
    sessionId: deps.sessionId,
    providerRequestId: questionId,
    kind: 'askUserQuestion',
    title,
    request: { questions },
    validate: (value) => validateDecisionAnswer('askUserQuestion', { questions }, { type: 'answer', value }),
  }, signal);

  switch (result.type) {
    case 'answer':
      return {
        behavior: 'allow',
        updatedInput: { ...input, answers: (result.value as AskUserQuestionAnswerValue).answers },
      };
    case 'decline': {
      // Same dismissal the desktop sends when the CLI understands it.
      if (deps.supportsUnansweredAnnotation?.()) {
        const answers: Record<string, string> = {};
        const annotations: Record<string, { unanswered: 'dismissed' }> = {};
        for (const q of questions) {
          if (typeof q?.question !== 'string') continue;
          answers[q.question] = DISMISSED_ANSWER_TEXT;
          annotations[q.question] = { unanswered: 'dismissed' };
        }
        return {
          behavior: 'allow',
          updatedInput: { ...input, answers, annotations: { ...(input?.annotations ?? {}), ...annotations } },
        };
      }
      return { behavior: 'deny', message: 'User cancelled the question' };
    }
    case 'closed':
      return { behavior: 'deny', message: 'Request aborted' };
    case 'raiseFailed':
      return { behavior: 'deny', message: notRecordedMessage('question', result.error) };
  }
}

/**
 * Called after the provider's own checks (planning mode, plan file path), so
 * the only waits that reach here are real approvals.
 */
export async function handleExitPlanModeViaSink(
  deps: DecisionSinkAdapterDeps & { onApproved: () => void },
  params: { input: any; signal: AbortSignal; toolUseID?: string },
): Promise<ToolDecision> {
  const { input, signal, toolUseID } = params;
  if (!deps.sessionId) {
    return { behavior: 'deny', message: 'This host has no session to record the plan approval in.' };
  }
  const requestId = toolUseID || `exit-plan-${deps.sessionId}-${Date.now()}`;

  const result = await raiseAndWait(deps, {
    sessionId: deps.sessionId,
    providerRequestId: requestId,
    kind: 'exitPlanMode',
    title: 'Plan approval',
    request: { plan: typeof input?.plan === 'string' ? input.plan : '', planFilePath: input?.planFilePath || '' },
    validate: (value) => validateDecisionAnswer('exitPlanMode', null, { type: 'answer', value }),
  }, signal);

  switch (result.type) {
    case 'answer': {
      const answer = result.value as ExitPlanModeAnswerValue;
      if (answer.approved) {
        deps.onApproved();
        return { behavior: 'allow', updatedInput: input };
      }
      return { behavior: 'deny', message: exitPlanModeDenialReason(answer) };
    }
    case 'decline':
      return { behavior: 'deny', message: exitPlanModeDenialReason({ approved: false }) };
    case 'closed':
      return { behavior: 'deny', message: 'ExitPlanMode was cancelled or interrupted.' };
    case 'raiseFailed':
      return { behavior: 'deny', message: notRecordedMessage('plan approval', result.error) };
  }
}
