/**
 * The provider-facing contract for decisions that wait for a person on a host.
 *
 * A provider that stops to ask something (a question, a plan approval) raises a
 * `LiveDecisionHandle` through the `DecisionSink` installed for the turn. The
 * host owns everything after that: the durable record, every viewer, the one
 * answer, and the truth about what happened to it. The provider writes no rows
 * of its own for a raised decision, starts no timer and no poller, and settles
 * its waiter only through `deliver()` or its own closure.
 *
 * With no sink installed (every desktop today) providers keep their existing
 * waiters untouched.
 *
 * Kept free of runtime imports so the host can depend on it without loading a
 * provider.
 */

/** Open union: new kinds are added by later slices without breaking hosts. */
export type DecisionKind = 'askUserQuestion' | 'exitPlanMode' | (string & {});

export type ProviderClosureReason =
  /** The provider withdrew or resolved the request itself. */
  | 'providerResolved'
  /** The provider's own deadline passed. */
  | 'expired'
  /** The provider process went away. */
  | 'processExited'
  /** The turn that asked ended. */
  | 'turnEnded'
  /** The turn was aborted or interrupted. */
  | 'aborted';

export interface ProviderClosure {
  reason: ProviderClosureReason;
  detail?: string;
}

/**
 * What happened when an answer was handed to the provider.
 *
 * - `accepted`: the provider has the answer and will act on it.
 * - `notDelivered`: definitely not applied. `closed` means the request is gone;
 *   `invalid` means the provider refused this payload and the request is still
 *   waiting for a different answer.
 * - `indeterminate`: the answer crossed a boundary with no proof it was applied
 *   (for example, bytes written to a child's stdin). Never reported as success.
 */
export type DeliveryOutcome =
  | { outcome: 'accepted' }
  | { outcome: 'notDelivered'; reason: 'closed' | 'invalid'; detail?: string }
  | { outcome: 'indeterminate'; reason: string };

/** `askUserQuestion` request: the questions exactly as the provider asked them. */
export interface AskUserQuestionDecisionRequest {
  questions: Array<{
    question: string;
    header?: string;
    options?: Array<{ label: string; description?: string }>;
    multiSelect?: boolean;
    /** Not produced by Claude today; honoured by redaction if a provider sets it. */
    secret?: boolean;
    [key: string]: unknown;
  }>;
}

/** `exitPlanMode` request. */
export interface ExitPlanModeDecisionRequest {
  plan: string;
  planFilePath: string;
}

export type DecisionRequest =
  | AskUserQuestionDecisionRequest
  | ExitPlanModeDecisionRequest
  | Record<string, unknown>;

/** `askUserQuestion` answer: answer text keyed by question text. */
export interface AskUserQuestionAnswerValue {
  answers: Record<string, string>;
}

/** `exitPlanMode` answer. */
export interface ExitPlanModeAnswerValue {
  approved: boolean;
  feedback?: string;
  clearContext?: boolean;
}

/** What a person sent: a kind-specific value, or a refusal to answer. */
export type ProviderAnswer =
  | { type: 'answer'; value: unknown }
  | { type: 'decline' };

export interface LiveDecisionHandle {
  readonly provider: 'claude-code' | 'openai-codex' | (string & {});
  readonly sessionId: string;
  /** Distinguishes provider processes, so an answer never reaches a successor. */
  readonly generation: string;
  /** The provider's own id for the request (Claude: the tool use id). */
  readonly providerRequestId: string;
  readonly kind: DecisionKind;
  readonly title: string;
  readonly request: DecisionRequest;
  /** Set when the host cannot represent this request; the broker declines it at once. */
  readonly unsupportedReason?: string;
  /**
   * The answer still means something to the agent after the turn that asked
   * has ended (a question, not an approval). A host that can queue prompts
   * keeps such a decision open past the end of its turn, a provider exit or a
   * host restart, and delivers a later answer as the session's next prompt.
   * A stop by the person still closes it. Absent: it closes with its turn.
   */
  readonly survivesTurn?: boolean;
  /**
   * The latched closure, readable synchronously, so a check never misses a
   * closure that fired before anyone subscribed.
   */
  readonly closed: ProviderClosure | null;
  /**
   * Hand an answer to the provider. Synchronous for an in-process waiter,
   * asynchronous for a provider across a process boundary. Never throws.
   */
  deliver(answer: ProviderAnswer): DeliveryOutcome | Promise<DeliveryOutcome>;
  /**
   * Fires at most once. If the handle is already closed the callback is not
   * invoked; read `closed` after subscribing. Returns an unsubscribe.
   */
  onClosed(callback: (closure: ProviderClosure) => void): () => void;
}

export interface DecisionSink {
  /**
   * Record the open decision durably and publish it. Rejects when it could not
   * be recorded; the provider must then refuse the request at once instead of
   * waiting on a decision nobody can see.
   */
  raise(handle: LiveDecisionHandle): Promise<void>;
}

/**
 * Whether an answer fits the request it is for, for the kinds this host
 * builds. Returns a reason when it does not, null when it does. Shared by the
 * host broker (checked before anything is recorded) and the Claude adapter
 * (checked again at delivery), so the two can never disagree. Kinds not listed
 * here are judged by their provider at delivery.
 */
export function validateDecisionAnswer(kind: DecisionKind, request: unknown, answer: ProviderAnswer): string | null {
  if (answer?.type === 'decline') return null;
  if (answer?.type !== 'answer') return 'unknown answer type';
  const value = answer.value as Record<string, unknown> | null;
  if (kind === 'askUserQuestion') {
    const answers = value?.answers as Record<string, unknown> | undefined;
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return 'answers must be an object';
    const asked = new Set(((request as { questions?: Array<{ question?: unknown }> } | null)?.questions ?? [])
      .map((q) => q?.question).filter((q): q is string => typeof q === 'string'));
    for (const [question, text] of Object.entries(answers)) {
      if (!asked.has(question)) return 'an answer names a question that was not asked';
      if (typeof text !== 'string') return 'every answer must be text';
    }
    return null;
  }
  if (kind === 'exitPlanMode') {
    if (!value || typeof value !== 'object') return 'answer must be an object';
    if (typeof value.approved !== 'boolean') return 'approved must be true or false';
    if (value.feedback !== undefined && typeof value.feedback !== 'string') return 'feedback must be text';
    if (value.clearContext !== undefined && typeof value.clearContext !== 'boolean') return 'clearContext must be true or false';
    return null;
  }
  return null;
}
