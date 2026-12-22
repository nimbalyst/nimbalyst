/**
 * The host's pending-decision broker.
 *
 * A provider raises a decision through the sink for its turn; the broker
 * records it, tells every viewer, takes one answer, hands it to the provider
 * once, and records what really happened. `host_decisions` (see
 * `decisionStore.ts`) is the only authority; memory holds just the live
 * provider handles, the answer currently being delivered, a latched provider
 * closure, and an outcome whose write failed.
 *
 * Rules this file keeps:
 * - An answer is never refused as "already answered" unless the row says
 *   `answered` (or `declined`) for that answer. A second answer while one is
 *   being delivered is told to wait (`answerInFlight`), never closed (#2126).
 * - A refused or failed answer leaves the decision answerable.
 * - An outcome nobody can prove (`unknown`) is reported as unknown on every
 *   path, never as success, cancellation or "not answered", and is never
 *   delivered again.
 * - No timers, queues or polling. A write that fails after the provider has the
 *   answer keeps the true outcome in memory and is retried the next time
 *   anything touches that decision and once at turn end; if it still fails the
 *   row stays `delivering`, which startup recovery reports as `unknown`.
 * - Nothing awaits anything queued behind itself: a closure that fires during
 *   a delivery is latched and finished by that delivery.
 * - Answer values marked secret never reach a row or a log.
 * - A decision that survives its turn (`survivesTurn`, with `answerPrompts`
 *   configured) stays open when its turn ends, its provider exits, its turn is
 *   aborted by anything but the person's stop, or the host restarts. An answer
 *   then closes it and inserts the session's next prompt in one transaction
 *   (`answerAsPrompt`), so the queue delivers it at most once (up to the
 *   queue's claim): a restart before that prompt starts runs it once, a
 *   restart while it runs fails it as interrupted and never replays it. A stop
 *   by the person closes it as before.
 * - A turn the person stopped never takes an answer. Every store write that
 *   hands an answer on or reopens a question (`claimForDelivery`,
 *   `answerAsPrompt`, `revertToOpen`) reads the stored stop inside its own
 *   transaction and cancels the question there instead. There is no `await`
 *   between the claim and `handle.deliver`, so a stop lands either before the
 *   claim (nothing handed over) or after the provider has the answer (its
 *   outcome is recorded as it happened).
 *
 * Integration (the connection layer wires these; see the handoff):
 *   `recoverOnStartup()` before listening or draining the queue,
 *   `sinkForTurn()` + `provider.setDecisionSink()` before each turn,
 *   `finishTurn()` in the turn's `finally`, and `answerDecision`,
 *   `getOperationStatus`, `listOpen`, `getDecision`, `subscribe` behind the wire.
 */

import type {
  DecisionSink,
  DeliveryOutcome,
  LiveDecisionHandle,
  ProviderAnswer,
  ProviderClosure,
} from '@nimbalyst/runtime/ai/server/decisionSink';
import { validateDecisionAnswer } from '@nimbalyst/runtime/ai/server/decisionSink';
import {
  AnswerPromptIdTakenError,
  STOPPED_REASON,
  TERMINAL_DECISION_STATES,
  type DecisionRow,
  type DecisionState,
  type DecisionStorePort,
  type OpenDecisionState,
  type PresentationRow,
  type PresentationRowInput,
  type StoppedPresentation,
  type TerminalDecisionState,
  type TerminalTransition,
} from './decisionStore.js';

// ---------------------------------------------------------------------------
// Public result shapes (camelCase; the wire layer maps them onto its frames)
// ---------------------------------------------------------------------------

export interface AnswerDecisionRequest {
  sessionId: string;
  decisionId: string;
  /** Client-minted, stable across that client's retries of this one answer. */
  answerId: string;
  answer: ProviderAnswer;
}

export type AnswerDecisionResult =
  | { ok: true; outcome: 'applied'; state: 'answered' | 'declined'; decisionId: string; answerId: string; duplicate?: true }
  | { ok: true; outcome: 'appliedUnknown'; state: 'unknown'; decisionId: string; answerId: string; reason: string | null; duplicate?: true }
  /** The provider has the outcome below; the host could not record it yet. */
  | { ok: true; outcome: 'appliedUnconfirmed'; state: 'answered' | 'declined' | 'unknown'; decisionId: string; answerId: string; reason?: string | null }
  | { ok: false; code: 'decisionClosed'; state: TerminalDecisionState; reason: string | null; retry: 'never' }
  | { ok: false; code: 'answerInFlight'; byThisAnswer: boolean; retry: 'afterState' }
  | { ok: false; code: 'answerRejected'; detail: string; retry: 'never' | 'sameId' }
  | { ok: false; code: 'decisionNotFound'; retry: 'never' };

export type AnswerOperationStatus =
  | { op: 'answerDecision'; outcome: 'notRecorded'; decisionState?: 'open' }
  | { op: 'answerDecision'; outcome: 'inFlight'; decisionState: 'delivering' }
  | { op: 'answerDecision'; outcome: 'otherInFlight'; decisionState: 'delivering' }
  | { op: 'answerDecision'; outcome: 'applied'; decisionState: 'answered' | 'declined' }
  | { op: 'answerDecision'; outcome: 'appliedUnconfirmed'; decisionState: 'answered' | 'declined' }
  | { op: 'answerDecision'; outcome: 'unknown'; decisionState: 'unknown'; reason: string | null }
  | { op: 'answerDecision'; outcome: 'closedWithoutThisAnswer'; decisionState: TerminalDecisionState; reason: string | null };

export interface DecisionSummary {
  decisionId: string;
  sessionId: string;
  promptId: string;
  provider: string;
  kind: string;
  title: string;
  state: OpenDecisionState;
  openedAt: number;
  /** UTF-8 bytes of the full request body. */
  bodyBytes: number;
  /** Present only when it fits the inline budgets; otherwise fetch with `getDecision`. */
  request?: unknown;
}

export interface DecisionDetail {
  decisionId: string;
  sessionId: string;
  promptId: string;
  provider: string;
  kind: string;
  title: string;
  state: DecisionState;
  closeReason: string | null;
  openedAt: number;
  closedAt: number | null;
  bodyBytes: number;
  request: unknown;
}

export type GetDecisionResult =
  | { ok: true; decision: DecisionDetail }
  | { ok: false; code: 'decisionNotFound' }
  /** The body cannot fit one reply frame. A typed refusal, never a silent timeout. */
  | { ok: false; code: 'decisionTooLarge'; bodyBytes: number; limitBytes: number };

export interface DecisionChange {
  sessionId: string;
  decisionId: string;
  state: DecisionState;
  /** Transcript rows committed with this change, for the connection layer to publish. */
  presentationRows: PresentationRow[];
}

export interface RecoveryResult {
  interrupted: number;
  unknown: number;
  /** Questions that survive their turn whose turn the person had stopped. */
  cancelled: number;
}

export interface DecisionBrokerOptions {
  store: DecisionStorePort;
  now?: () => number;
  /** Largest request body `getDecision` returns. Default fits `HOST_MAX_ENTRY_BYTES` with room for the envelope. */
  maxDecisionBodyBytes?: number;
  /** Largest single body `listOpen` inlines. */
  inlineBodyBytes?: number;
  /** Largest total of inlined bodies in one `listOpen`. */
  inlineTotalBytes?: number;
  /** Largest request `input` written into the transcript row; the table keeps the full body. */
  transcriptPreviewBytes?: number;
  log?: (message: string, data?: Record<string, unknown>) => void;
  /**
   * The session prompt queue, for answers to decisions whose turn has ended.
   * Absent: every decision closes with its turn, as before.
   */
  answerPrompts?: AnswerPromptQueue;
}

/** Where an answer given after its turn ended goes: the session's prompt queue. */
export interface AnswerPromptQueue {
  /**
   * Insert a pending prompt. Called inside the decision's answer transaction,
   * on the same database, so the two commit together. False: the id is taken.
   */
  enqueue(prompt: { id: string; sessionId: string; text: string; createdAt: number }): boolean;
  /** After the commit: the session has a new pending prompt to run. */
  queued(sessionId: string, promptId: string): void;
}

/** The prefix of the queue ids answers are delivered under; reserved, so no client prompt can take one. */
export const ANSWER_PROMPT_PREFIX = 'decision:';

/** The queue id an answer given after its turn is delivered under. One per decision. */
export function answerPromptId(decisionId: string): string {
  return `${ANSWER_PROMPT_PREFIX}${decisionId}`;
}

/**
 * The prompt that carries an answer given after the asking turn ended. It
 * quotes each question with its answer, so the agent can connect the reply to
 * what it asked in an earlier turn.
 */
export function answerPromptText(request: unknown, answer: ProviderAnswer): string {
  const questions = ((request as { questions?: Array<{ question?: unknown }> } | null)?.questions ?? [])
    .map((q) => q?.question).filter((q): q is string => typeof q === 'string');
  const answers = answer.type === 'answer' ? ((answer.value as { answers?: Record<string, string> } | null)?.answers ?? {}) : {};
  if (answer.type === 'decline') {
    const asked = questions.length === 1 ? `You asked me: "${questions[0]}"` : `You asked me:\n${questions.map((q) => `- ${q}`).join('\n')}`;
    return `${asked}\n\nI chose not to answer. Continue without an answer.`;
  }
  if (questions.length === 1) {
    return `You asked me: "${questions[0]}"\n\nMy answer: ${answers[questions[0]] ?? '(no answer)'}`;
  }
  const lines = questions.map((q, i) => `${i + 1}. ${q}\n   My answer: ${typeof answers[q] === 'string' ? answers[q] : '(no answer)'}`);
  return `You asked me these questions:\n\n${lines.join('\n')}`;
}

/** Why a question closed when the person sent a new prompt instead of answering. */
export const SUPERSEDED_REASON = 'The person sent a new message instead of answering';

const TURN_ENDED_REASON = 'Turn ended before decision was answered';

const STORAGE_FAILED = { ok: false, code: 'answerRejected', detail: 'hostStorageFailed', retry: 'sameId' } as const;

/** Closures after which a decision that survives its turn stays open. */
const KEPT_OPEN_AFTER: ReadonlySet<ProviderClosure['reason']> = new Set(['turnEnded', 'processExited', 'aborted']);

// ---------------------------------------------------------------------------

interface PendingPersist {
  transition: TerminalTransition;
  /** The answer this outcome belongs to; null for a closure without an answer. */
  answerId: string | null;
}

/** What a transcript row needs to name its decision. */
interface DecisionRef {
  decisionId: string;
  sessionId: string;
  provider: string;
  providerRequestId: string;
  kind: string;
}

interface LiveEntry extends DecisionRef {
  promptId: string;
  request: unknown;
  handle: LiveDecisionHandle;
  raising: boolean;
  providerClosure: ProviderClosure | null;
  inFlight: { answerId: string; promise: Promise<void> } | null;
  pendingPersist: PendingPersist | null;
  pendingRevertAnswerId: string | null;
  /** `finishTurn` ran for this entry's turn: once nothing is held, it is retired. */
  turnOver: boolean;
  /** Recorded as surviving its turn (see `answerPrompts`). */
  survivesTurn: boolean;
  unsubscribe: () => void;
}

const DEFAULTS = {
  maxDecisionBodyBytes: 512 * 1024,
  inlineBodyBytes: 48 * 1024,
  inlineTotalBytes: 128 * 1024,
  transcriptPreviewBytes: 32 * 1024,
};

const SECRET_PLACEHOLDER = '[secret]';

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof (value as Promise<T> | null)?.then === 'function';
}

const TURN_ENDED_CLOSURE: ProviderClosure = { reason: 'turnEnded', detail: TURN_ENDED_REASON };

/**
 * How the provider closed this request, if it did: what it reported, else
 * what the handle says, else `turnEnded` once `finishTurn` has run.
 */
function closureOf(entry: LiveEntry): ProviderClosure | null {
  return entry.providerClosure ?? entry.handle.closed ?? (entry.turnOver ? TURN_ENDED_CLOSURE : null);
}

/** The entry holds a write the store has not taken yet. */
function holdsWrite(entry: LiveEntry): boolean {
  return entry.pendingPersist !== null || entry.pendingRevertAnswerId !== null;
}

export function mapClosure(closure: ProviderClosure): TerminalDecisionState {
  switch (closure.reason) {
    case 'expired': return 'expired';
    case 'processExited': return 'interrupted';
    default: return 'cancelled';
  }
}

function describeClosure(closure: ProviderClosure): string {
  if (closure.detail) return closure.detail;
  switch (closure.reason) {
    case 'providerResolved': return 'The agent withdrew the request';
    case 'expired': return 'The request expired';
    case 'processExited': return 'The agent process exited';
    case 'turnEnded': return 'The turn ended';
    default: return 'The turn was stopped';
  }
}

function toolName(kind: string): string {
  if (kind === 'askUserQuestion') return 'AskUserQuestion';
  if (kind === 'exitPlanMode') return 'ExitPlanMode';
  return kind;
}

/** The answer as it may be stored: every question marked secret replaced. */
function redactAnswer(request: unknown, answer: ProviderAnswer): unknown {
  if (answer.type !== 'answer') return null;
  const value = answer.value as { answers?: Record<string, string> } | null;
  const questions = (request as { questions?: Array<{ question?: string; secret?: boolean; isSecret?: boolean }> })?.questions;
  if (!value?.answers || !Array.isArray(questions)) return value;
  const secret = new Set(questions.filter((q) => q?.secret === true || q?.isSecret === true).map((q) => q.question));
  const answers: Record<string, string> = {};
  for (const [question, text] of Object.entries(value.answers)) {
    answers[question] = secret.has(question) ? SECRET_PLACEHOLDER : text;
  }
  return { ...value, answers };
}

export class DecisionBroker {
  private readonly store: DecisionStorePort;
  private readonly now: () => number;
  private readonly limits: typeof DEFAULTS;
  private readonly log: (message: string, data?: Record<string, unknown>) => void;
  private readonly live = new Map<string, LiveEntry>();
  private readonly listeners = new Set<(change: DecisionChange) => void>();
  private readonly answerPrompts: AnswerPromptQueue | null;

  constructor(options: DecisionBrokerOptions) {
    this.store = options.store;
    this.answerPrompts = options.answerPrompts ?? null;
    this.now = options.now ?? Date.now;
    this.limits = {
      maxDecisionBodyBytes: options.maxDecisionBodyBytes ?? DEFAULTS.maxDecisionBodyBytes,
      inlineBodyBytes: options.inlineBodyBytes ?? DEFAULTS.inlineBodyBytes,
      inlineTotalBytes: options.inlineTotalBytes ?? DEFAULTS.inlineTotalBytes,
      transcriptPreviewBytes: options.transcriptPreviewBytes ?? DEFAULTS.transcriptPreviewBytes,
    };
    this.log = options.log ?? ((message, data) => console.warn(`[decision-broker] ${message}`, data ?? ''));
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Close every decision a previous run left open: `open` becomes
   * `interrupted`, `delivering` becomes `unknown` (keeping its answer id).
   * Runs across all sessions, whatever their turn's queue row says. Call once,
   * before listening or draining the queue.
   */
  recoverOnStartup(): RecoveryResult {
    const recovered = this.store.recoverAllOpen(this.now(), (row, to, reason) =>
      this.resultPresentation(row, to, reason, null));
    const result: RecoveryResult = { interrupted: 0, unknown: 0, cancelled: 0 };
    for (const r of recovered) {
      if (r.to === 'unknown') result.unknown += 1;
      else if (r.to === 'cancelled') result.cancelled += 1;
      else result.interrupted += 1;
      this.emit({ sessionId: r.row.sessionId, decisionId: r.row.decisionId, state: r.to, presentationRows: [r.presentation] });
    }
    return result;
  }

  /**
   * A prompt is starting its turn. Unless it is an answer prompt, a person
   * chose to move on instead of answering: every question of this session
   * still open from an earlier turn is closed as skipped, as the desktop does
   * when a human turn starts (`supersedeOpenQuestions.ts`). An answer being
   * delivered (`delivering`) and a question with a live handle are left
   * alone. Returns the decision ids it closed. Never throws: a failed close is
   * logged and that question stays open.
   */
  supersedeOpenQuestions(sessionId: string, promptId: string): string[] {
    if (!this.answerPrompts) return [];
    const closed: string[] = [];
    let rows: DecisionRow[];
    try {
      if (this.isAnswerPrompt(promptId)) return [];
      rows = this.store.listOpenForSession(sessionId);
    } catch (error) {
      this.log('could not close questions a new prompt skipped; they stay open', { sessionId, promptId, error: String(error) });
      return [];
    }
    for (const row of rows) {
      if (row.state !== 'open' || !row.survivesTurn || row.promptId === promptId || this.live.has(row.decisionId)) continue;
      try {
        const written = this.store.commitTerminal({
          decisionId: row.decisionId,
          from: 'open',
          to: 'cancelled',
          keepAnswer: false,
          closeReason: SUPERSEDED_REASON,
          presentation: this.resultPresentation(row, 'cancelled', SUPERSEDED_REASON, null, true),
          now: this.now(),
        });
        if (!written) continue; // an answer got there first; it stands
        closed.push(row.decisionId);
        this.emit({ sessionId, decisionId: row.decisionId, state: 'cancelled', presentationRows: [written] });
      } catch (error) {
        // One failed close leaves that question open; the others still close.
        this.log('could not close a question a new prompt skipped; it stays open', { sessionId, promptId, decisionId: row.decisionId, error: String(error) });
      }
    }
    return closed;
  }

  /** A prompt this broker queued to carry an answer. */
  private isAnswerPrompt(promptId: string): boolean {
    const prefix = answerPromptId('');
    if (!promptId.startsWith(prefix)) return false;
    return this.store.get(promptId.slice(prefix.length))?.answerPromptId === promptId;
  }

  /** Pending prompts that carry answers for a session, oldest answer first. */
  pendingAnswerPromptIds(sessionId: string): string[] {
    if (!this.answerPrompts) return [];
    try {
      return this.store.pendingAnswerPromptIds(sessionId);
    } catch (error) {
      this.log('could not list queued answers; the queue runs in acceptance order', { sessionId, error: String(error) });
      return [];
    }
  }

  /**
   * Whether the person stopped the turn that asked, from its stored queue
   * row (an accepted stop writes it before the runner is reached). Used only
   * where no answer is being taken: whether a closed or ended turn's question
   * stays open, and which reason a question that is closing anyway gets. A
   * read that fails counts as stopped, so the question closes: losing a
   * question is recoverable, leaving a stopped turn's question answerable is
   * not. The answer paths never use this; the store reads the stop inside
   * the transaction that would hand the answer on, and a failed read there
   * aborts that transaction instead.
   */
  private wasStopped(ref: { promptId: string }): boolean {
    try {
      return this.store.promptStoppedByUser(ref.promptId);
    } catch (error) {
      this.log('could not read whether a turn was stopped; closing its question', { promptId: ref.promptId, error: String(error) });
      return true;
    }
  }

  /** A live decision that stays open after this closure instead of closing. */
  private keepsOpen(entry: LiveEntry, closure: ProviderClosure): boolean {
    return entry.survivesTurn && !holdsWrite(entry) && KEPT_OPEN_AFTER.has(closure.reason) && !this.wasStopped(entry);
  }

  /** Let the live handle go and leave the row open for a later answer. Never while a write is held. */
  private detach(entry: LiveEntry, closure: ProviderClosure): void {
    if (holdsWrite(entry)) return;
    this.dropEntry(entry);
    this.log('decision kept open after its turn', { decisionId: entry.decisionId, reason: closure.reason });
    this.emit({ sessionId: entry.sessionId, decisionId: entry.decisionId, state: 'open', presentationRows: [] });
  }

  /** The sink to install on the provider for one turn. */
  sinkForTurn(sessionId: string, promptId: string): DecisionSink {
    return { raise: async (handle) => this.raise(sessionId, promptId, handle) };
  }

  /**
   * Run in the turn's `finally`, before the next turn starts and before the
   * session reports the turn ended. Waits for any delivery in progress, retries
   * any unrecorded outcome, then closes what is still open as `cancelled`.
   * Never overwrites a delivered or unknown outcome.
   */
  async finishTurn(sessionId: string, promptId: string): Promise<void> {
    const turnEntries = () => [...this.live.values()].filter((e) => e.sessionId === sessionId && e.promptId === promptId);
    // The turn's provider has returned. Latch that on every handle first, so
    // an answer arriving while this waits is never handed to the ended turn.
    // (`turnOver` reads as a `turnEnded` closure in `closureOf`; a closure
    // the provider reports later still wins, so a withdrawal is not masked.)
    for (const entry of turnEntries()) entry.turnOver = true;
    for (let busy = turnEntries().filter((e) => e.inFlight); busy.length > 0; busy = turnEntries().filter((e) => e.inFlight)) {
      await Promise.all(busy.map((e) => e.inFlight?.promise));
    }
    const entries = turnEntries();
    for (const entry of entries) this.flushPending(entry);

    let rows: Array<DecisionRef & { state: DecisionState; survivesTurn: boolean }>;
    try {
      rows = this.store.listOpenForTurn(sessionId, promptId);
    } catch (error) {
      // Decide from the turn's own handles instead: every close below is
      // conditional on the row still being open, so a guess is never wrong
      // in effect, and a failed close is held for the next touch.
      this.log('could not list open decisions at turn end; closing them from the live handles', { sessionId, promptId, error: String(error) });
      rows = entries.map((e) => ({ decisionId: e.decisionId, sessionId: e.sessionId, provider: e.provider, providerRequestId: e.providerRequestId, kind: e.kind, state: 'open' as const, survivesTurn: e.survivesTurn }));
    }
    const stoppedTurn = this.answerPrompts ? this.wasStopped({ promptId }) : false;
    for (const row of rows) {
      if (row.state !== 'open') continue; // `delivering` with an unrecorded outcome: recovery reports it unknown
      const entry = this.live.get(row.decisionId);
      // An unrecorded outcome (a withdrawal whose write failed) is the truth;
      // the entry keeps holding it until the write lands.
      if (entry && holdsWrite(entry)) continue;
      if (row.survivesTurn && this.answerPrompts && !stoppedTurn) {
        if (entry) this.detach(entry, { reason: 'turnEnded' });
        continue;
      }
      const reason = stoppedTurn ? STOPPED_REASON : TURN_ENDED_REASON;
      const transition: TerminalTransition = {
        decisionId: row.decisionId,
        from: 'open',
        to: 'cancelled',
        keepAnswer: false,
        closeReason: reason,
        presentation: this.resultPresentation(row, 'cancelled', reason, null),
        now: this.now(),
      };
      if (entry) {
        // A failed write is held on the entry and retried on the next touch.
        this.commitOrHold(entry, { transition, answerId: null });
        continue;
      }
      try {
        const written = this.store.commitTerminal(transition);
        if (written) this.emit({ sessionId, decisionId: row.decisionId, state: 'cancelled', presentationRows: [written] });
      } catch (error) {
        this.log('could not close a decision at turn end; recovery will close it', { decisionId: row.decisionId, error: String(error) });
      }
    }

    // A handle outlives its turn only while it still holds an unrecorded
    // outcome (or an answer is still on its way), so the next touch can
    // retry the write.
    for (const entry of entries) {
      if (entry.inFlight || entry.pendingPersist || entry.pendingRevertAnswerId) continue;
      this.dropEntry(entry);
    }
  }

  // -------------------------------------------------------------------------
  // Raising
  // -------------------------------------------------------------------------

  private decisionIdFor(handle: LiveDecisionHandle): string {
    // Claude tool-use ids are unique on their own; other providers' request
    // ids repeat across processes, so they carry the process generation.
    return handle.provider === 'claude-code'
      ? handle.providerRequestId
      : `${handle.provider}:${handle.generation}:${handle.providerRequestId}`;
  }

  private async raise(sessionId: string, promptId: string, handle: LiveDecisionHandle): Promise<void> {
    if (handle.sessionId !== sessionId) {
      throw new Error(`decision raised for session ${handle.sessionId} through the sink for ${sessionId}`);
    }
    const decisionId = this.decisionIdFor(handle);
    if (this.live.has(decisionId)) throw new Error(`decision ${decisionId} is already open`);

    const now = this.now();
    const requestJson = JSON.stringify(handle.request ?? null);
    // A secret answer would be written into the prompt queue, so such a
    // decision closes with its turn whatever the provider says.
    const survivesTurn = Boolean(this.answerPrompts && handle.survivesTurn && !hasSecretQuestion(handle.request));
    const base = {
      decisionId,
      sessionId,
      promptId,
      provider: handle.provider,
      providerRequestId: handle.providerRequestId,
      kind: handle.kind,
      title: handle.title,
      requestJson,
      openedAt: now,
      updatedAt: now,
    };

    if (handle.unsupportedReason) {
      const reason = handle.unsupportedReason;
      const rows = this.store.insertUnsupported({ ...base, closeReason: reason }, [
        this.requestPresentation(decisionId, sessionId, handle, now),
        this.resultPresentation({ decisionId, sessionId, provider: handle.provider, providerRequestId: handle.providerRequestId, kind: handle.kind }, 'unsupported', reason, null),
      ]);
      this.emit({ sessionId, decisionId, state: 'unsupported', presentationRows: rows });
      const declined = handle.deliver({ type: 'decline' });
      if (isPromiseLike(declined)) await declined.catch(() => undefined);
      return;
    }

    const entry: LiveEntry = {
      decisionId,
      sessionId,
      promptId,
      kind: handle.kind,
      provider: handle.provider,
      providerRequestId: handle.providerRequestId,
      request: handle.request,
      handle,
      raising: true,
      providerClosure: null,
      inFlight: null,
      pendingPersist: null,
      pendingRevertAnswerId: null,
      turnOver: false,
      survivesTurn,
      unsubscribe: () => {},
    };
    this.live.set(decisionId, entry);
    entry.unsubscribe = handle.onClosed((closure) => this.onProviderClosed(entry, closure));

    let requestRow: PresentationRow;
    try {
      requestRow = this.store.insertOpen({ ...base, survivesTurn }, this.requestPresentation(decisionId, sessionId, handle, now));
    } catch (error) {
      this.dropEntry(entry);
      throw error;
    }
    entry.raising = false;
    this.emit({ sessionId, decisionId, state: 'open', presentationRows: [requestRow] });

    // Raised after the person's stop was accepted but before the provider
    // closed: close it now rather than show it open. (No answer could be
    // taken either way; the store refuses it.)
    if (this.answerPrompts && this.wasStopped(entry)) entry.providerClosure ??= { reason: 'aborted', detail: STOPPED_REASON };
    const closure = entry.providerClosure ?? handle.closed;
    if (closure) {
      entry.providerClosure = closure;
      // As in `onProviderClosed`: an answer a subscriber started while the
      // open change was published owns the transition, and finishes it with
      // this closure latched; a held outcome is the truth.
      if (!entry.inFlight && !entry.pendingPersist) this.finalizeClosure(entry);
    }
  }

  private onProviderClosed(entry: LiveEntry, closure: ProviderClosure): void {
    entry.providerClosure ??= closure;
    // Raising finishes the closure itself once the row exists; a delivery in
    // progress owns the transition; a held outcome is the truth.
    if (entry.raising || entry.inFlight || entry.pendingPersist) return;
    this.finalizeClosure(entry);
  }

  // -------------------------------------------------------------------------
  // Answering
  // -------------------------------------------------------------------------

  async answerDecision(request: AnswerDecisionRequest): Promise<AnswerDecisionResult> {
    return this.answerOnce(request, false);
  }

  private async answerOnce(request: AnswerDecisionRequest, isRetry: boolean): Promise<AnswerDecisionResult> {
    const { decisionId, answerId } = request;
    const touched = this.live.get(decisionId);
    if (touched) this.flushPending(touched);

    let row: DecisionRow | null;
    try {
      row = this.store.get(decisionId);
    } catch (error) {
      this.log('could not read a decision', { decisionId, error: String(error) });
      return { ok: false, code: 'answerRejected', detail: 'hostStorageFailed', retry: 'sameId' };
    }
    if (!row || row.sessionId !== request.sessionId) {
      return { ok: false, code: 'decisionNotFound', retry: 'never' };
    }
    const entry = this.live.get(decisionId);

    if (TERMINAL_DECISION_STATES.has(row.state)) return this.terminalReply(row, answerId);

    if (row.state === 'delivering') {
      const held = entry?.pendingPersist;
      if (held && held.answerId === answerId) return this.unconfirmedReply(held, decisionId, answerId);
      return { ok: false, code: 'answerInFlight', byThisAnswer: row.answerId === answerId, retry: 'afterState' };
    }

    // The row is open.
    const problem = validateDecisionAnswer(row.kind, entry?.request ?? safeParse(row.requestJson), request.answer);
    if (problem) return { ok: false, code: 'answerRejected', detail: problem, retry: 'never' };
    return this.acceptOpenAnswer(row, entry, request, isRetry);
  }

  /**
   * The one way an answer to an open decision is taken. Every branch ends in
   * a store write that reads the stored stop inside its own transaction
   * (`claimForDelivery`, `answerAsPrompt`) or in a close that hands nothing on.
   */
  private async acceptOpenAnswer(row: DecisionRow, entry: LiveEntry | undefined, request: AnswerDecisionRequest, isRetry: boolean): Promise<AnswerDecisionResult> {
    const { answerId } = request;
    if (entry?.inFlight) {
      return { ok: false, code: 'answerInFlight', byThisAnswer: entry.inFlight.answerId === answerId, retry: 'afterState' };
    }

    let live = entry;
    const latched = live ? closureOf(live) : null;
    // A closure the store could not record yet (the flush above failed
    // again): refuse for retry; never overwrite it or report it recorded.
    if (live?.pendingPersist) return STORAGE_FAILED;
    if (live && latched) {
      live.providerClosure = latched;
      const closed = this.finalizeClosure(live);
      if (closed) return live.pendingPersist ? STORAGE_FAILED : this.closedReply(closed);
      live = undefined; // kept open and detached: the turn is gone
    }

    if (!live) {
      // Its turn ended (or the host restarted): the answer is the next prompt.
      if (row.survivesTurn && this.answerPrompts) return this.acceptAsPrompt(entry ?? rowRef(row), request, 'open');
      return this.closeOrphan(row);
    }
    return this.deliverLive(live, request, isRetry);
  }

  /** Claim the decision and hand the answer to the live provider. */
  private async deliverLive(entry: LiveEntry, request: AnswerDecisionRequest, isRetry: boolean): Promise<AnswerDecisionResult> {
    const { decisionId, answerId } = request;
    let settleInFlight!: () => void;
    entry.inFlight = { answerId, promise: new Promise<void>((resolve) => { settleInFlight = resolve; }) };
    try {
      let claim: ReturnType<DecisionStorePort['claimForDelivery']>;
      try {
        claim = this.store.claimForDelivery(
          decisionId,
          answerId,
          request.answer.type === 'decline' ? 'decline' : 'answer',
          request.answer.type === 'decline' ? null : JSON.stringify(redactAnswer(entry.request, request.answer)),
          this.now(),
          this.stoppedPresentation,
        );
      } catch (error) {
        this.log('could not record an answer before delivery; the decision stays open', { decisionId, error: String(error) });
        entry.inFlight = null;
        if (closureOf(entry)) {
          entry.providerClosure = closureOf(entry);
          this.finalizeClosure(entry);
        }
        return STORAGE_FAILED;
      }
      if (claim.status === 'stopped') return this.closedByStop(entry, claim.presentation);
      if (claim.status === 'changed') {
        entry.inFlight = null;
        if (isRetry) return { ok: false, code: 'answerRejected', detail: 'decisionChanged', retry: 'sameId' };
        return await this.answerOnce(request, true);
      }
      // The hand-over is the next thing after the claim: no `await` and no
      // callback (not even the `delivering` change) runs between them, so a
      // stop is ordered entirely before the claim (which cancelled) or after
      // the provider has the answer. The handle cannot have closed since the
      // open check above: nothing ran in between.
      let outcome: DeliveryOutcome;
      let delivered: DeliveryOutcome | Promise<DeliveryOutcome> | undefined;
      let threw: { error: unknown } | null = null;
      try {
        delivered = entry.handle.deliver(request.answer);
      } catch (error) {
        threw = { error };
      }
      this.emit({ sessionId: entry.sessionId, decisionId, state: 'delivering', presentationRows: [] });
      try {
        if (threw) throw threw.error;
        outcome = isPromiseLike(delivered!) ? await delivered : delivered!;
      } catch (error) {
        // The contract says deliver never throws; if it does, nobody knows
        // whether the provider took the answer.
        outcome = { outcome: 'indeterminate', reason: `delivery threw: ${error instanceof Error ? error.message : String(error)}` };
      }
      return this.afterDelivery(entry, request, outcome);
    } finally {
      entry.inFlight = null;
      settleInFlight();
    }
  }

  private afterDelivery(entry: LiveEntry, request: AnswerDecisionRequest, outcome: DeliveryOutcome): AnswerDecisionResult {
    const { decisionId, answerId } = request;
    if (outcome.outcome === 'notDelivered') return this.settleNotDelivered(entry, request, outcome);
    // The provider has it (or nobody can tell): record what happened, whatever
    // a stop did meanwhile. Never queued.
    const to: TerminalDecisionState = outcome.outcome === 'indeterminate'
      ? 'unknown'
      : request.answer.type === 'decline' ? 'declined' : 'answered';
    const reason = outcome.outcome === 'indeterminate' ? outcome.reason : null;
    const transition: TerminalTransition = {
      decisionId,
      from: 'delivering',
      expectedAnswerId: answerId,
      to,
      keepAnswer: true,
      closeReason: reason,
      presentation: this.resultPresentation(
        entry, to, reason,
        request.answer.type === 'answer' ? redactAnswer(entry.request, request.answer) : null,
      ),
      now: this.now(),
    };
    const held: PendingPersist = { transition, answerId };
    if (!this.commitOrHold(entry, held)) return this.unconfirmedReply(held, decisionId, answerId);
    if (to === 'unknown') {
      return { ok: true, outcome: 'appliedUnknown', state: 'unknown', decisionId, answerId, reason };
    }
    return { ok: true, outcome: 'applied', state: to as 'answered' | 'declined', decisionId, answerId };
  }

  /** The claimed answer was definitely not applied by the provider. */
  private settleNotDelivered(entry: LiveEntry, request: AnswerDecisionRequest, outcome: Extract<DeliveryOutcome, { outcome: 'notDelivered' }>): AnswerDecisionResult {
    const { decisionId, answerId } = request;
    const latched = closureOf(entry);
    if (latched) entry.providerClosure = latched;

    // The turn that asked is gone: the answer becomes the next prompt instead
    // of being lost (the store cancels it instead if the turn was stopped).
    if (latched && entry.survivesTurn && this.answerPrompts && !entry.pendingRevertAnswerId && KEPT_OPEN_AFTER.has(latched.reason)) {
      return this.acceptAsPrompt(entry, request, 'delivering', answerId);
    }

    if (outcome.reason === 'invalid' && !latched) {
      const refused = { ok: false, code: 'answerRejected', detail: outcome.detail ?? 'The agent refused this answer', retry: 'never' } as const;
      let reverted: ReturnType<DecisionStorePort['revertToOpen']>;
      try {
        reverted = this.store.revertToOpen(decisionId, answerId, this.now(), this.stoppedPresentation);
      } catch (error) {
        this.log('could not reopen a decision after the provider refused an answer', { decisionId, error: String(error) });
        entry.pendingRevertAnswerId = answerId;
        return refused;
      }
      if (reverted.status === 'stopped') return this.closedByStop(entry, reverted.presentation);
      if (reverted.status === 'reverted') this.emit({ sessionId: entry.sessionId, decisionId, state: 'open', presentationRows: [] });
      return refused;
    }

    // Closing anyway: name the person's stop if that is why.
    const closure: ProviderClosure = this.answerPrompts && this.wasStopped(entry)
      ? { reason: 'aborted', detail: STOPPED_REASON }
      : latched ?? { reason: 'aborted', detail: outcome.detail };
    entry.providerClosure = closure;
    return this.closedReply(this.closeDelivering(entry, answerId, closure));
  }

  /** The store cancelled the decision because the person stopped its turn. */
  private closedByStop(entry: LiveEntry, presentation: PresentationRow): AnswerDecisionResult {
    entry.pendingRevertAnswerId = null;
    this.dropEntry(entry);
    this.emit({ sessionId: entry.sessionId, decisionId: entry.decisionId, state: 'cancelled', presentationRows: [presentation] });
    return this.closedReply({ state: 'cancelled', reason: STOPPED_REASON });
  }

  private readonly stoppedPresentation: StoppedPresentation = (row) => this.resultPresentation(row, 'cancelled', STOPPED_REASON, null);

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  /** What became of one answer, by its id. Safe across a restart of this host. */
  getOperationStatus(query: { sessionId: string; decisionId: string; answerId: string }): AnswerOperationStatus {
    const touched = this.live.get(query.decisionId);
    if (touched) this.flushPending(touched);
    const row = this.store.get(query.decisionId);
    if (!row || row.sessionId !== query.sessionId) return { op: 'answerDecision', outcome: 'notRecorded' };
    const entry = this.live.get(query.decisionId);

    const held = entry?.pendingPersist;
    if (held && held.answerId === query.answerId) {
      const state = held.transition.to;
      if (state === 'unknown') return { op: 'answerDecision', outcome: 'unknown', decisionState: 'unknown', reason: held.transition.closeReason };
      if (state === 'answered' || state === 'declined') return { op: 'answerDecision', outcome: 'appliedUnconfirmed', decisionState: state };
    }

    switch (row.state) {
      case 'open':
        return entry?.inFlight?.answerId === query.answerId
          ? { op: 'answerDecision', outcome: 'inFlight', decisionState: 'delivering' }
          : { op: 'answerDecision', outcome: 'notRecorded', decisionState: 'open' };
      case 'delivering':
        return row.answerId === query.answerId
          ? { op: 'answerDecision', outcome: 'inFlight', decisionState: 'delivering' }
          : { op: 'answerDecision', outcome: 'otherInFlight', decisionState: 'delivering' };
      default: {
        const state = row.state as TerminalDecisionState;
        if (row.answerId === query.answerId) {
          if (state === 'answered' || state === 'declined') return { op: 'answerDecision', outcome: 'applied', decisionState: state };
          if (state === 'unknown') return { op: 'answerDecision', outcome: 'unknown', decisionState: 'unknown', reason: row.closeReason };
        }
        return { op: 'answerDecision', outcome: 'closedWithoutThisAnswer', decisionState: state, reason: row.closeReason };
      }
    }
  }

  /** Open and delivering decisions for a session, oldest first, from the table alone. */
  listOpen(sessionId: string): DecisionSummary[] {
    for (const entry of this.live.values()) {
      if (entry.sessionId === sessionId) this.flushPending(entry);
    }
    let inlineTotal = 0;
    return this.store.listOpenForSession(sessionId).map((row) => {
      const bodyBytes = utf8Bytes(row.requestJson);
      const summary: DecisionSummary = {
        decisionId: row.decisionId,
        sessionId: row.sessionId,
        promptId: row.promptId,
        provider: row.provider,
        kind: row.kind,
        title: row.title,
        state: row.state as OpenDecisionState,
        openedAt: row.openedAt,
        bodyBytes,
      };
      if (bodyBytes <= this.limits.inlineBodyBytes && inlineTotal + bodyBytes <= this.limits.inlineTotalBytes) {
        inlineTotal += bodyBytes;
        summary.request = safeParse(row.requestJson);
      }
      return summary;
    });
  }

  /** One decision with its full request, open or closed. */
  getDecision(sessionId: string, decisionId: string): GetDecisionResult {
    const row = this.store.get(decisionId);
    if (!row || row.sessionId !== sessionId) return { ok: false, code: 'decisionNotFound' };
    const bodyBytes = utf8Bytes(row.requestJson);
    if (bodyBytes > this.limits.maxDecisionBodyBytes) {
      return { ok: false, code: 'decisionTooLarge', bodyBytes, limitBytes: this.limits.maxDecisionBodyBytes };
    }
    return {
      ok: true,
      decision: {
        decisionId: row.decisionId,
        sessionId: row.sessionId,
        promptId: row.promptId,
        provider: row.provider,
        kind: row.kind,
        title: row.title,
        state: row.state,
        closeReason: row.closeReason,
        openedAt: row.openedAt,
        closedAt: row.closedAt,
        bodyBytes,
        request: safeParse(row.requestJson),
      },
    };
  }

  /** Called after every committed change. Listener errors are logged, never thrown. */
  subscribe(listener: (change: DecisionChange) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private emit(change: DecisionChange): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(change);
      } catch (error) {
        this.log('decision change listener threw', { decisionId: change.decisionId, error: String(error) });
      }
    }
  }

  /** Let a handle go. Never while it holds an unrecorded write: that write is the truth until it lands. */
  private dropEntry(entry: LiveEntry): void {
    if (holdsWrite(entry)) return;
    entry.unsubscribe();
    if (this.live.get(entry.decisionId) === entry) this.live.delete(entry.decisionId);
  }

  /** Retry a held outcome or a failed reopen. Called on every touch and at turn end. */
  private flushPending(entry: LiveEntry): void {
    if (entry.pendingRevertAnswerId) {
      try {
        const reverted = this.store.revertToOpen(entry.decisionId, entry.pendingRevertAnswerId, this.now(), this.stoppedPresentation);
        entry.pendingRevertAnswerId = null;
        if (reverted.status === 'stopped') {
          this.closedByStop(entry, reverted.presentation);
          return;
        }
        if (reverted.status === 'reverted') {
          this.emit({ sessionId: entry.sessionId, decisionId: entry.decisionId, state: 'open', presentationRows: [] });
          // Its turn is over: retire the entry in the same step, as turn end
          // would have. A question that survives becomes an ordinary orphan
          // (answerable as a prompt, skipped by a new prompt); any other closes.
          if (entry.turnOver && !entry.pendingPersist) {
            this.finalizeClosure(entry);
            return;
          }
        }
      } catch (error) {
        this.log('reopen retry failed', { decisionId: entry.decisionId, error: String(error) });
      }
    }
    if (entry.pendingPersist) {
      const held = entry.pendingPersist;
      entry.pendingPersist = null;
      this.commitOrHold(entry, held);
    }
  }

  /** Commit a closing transition, or hold it in memory if the write fails. Returns true once recorded. */
  private commitOrHold(entry: LiveEntry, held: PendingPersist): boolean {
    let written: PresentationRow | null;
    try {
      written = this.store.commitTerminal(held.transition);
    } catch (error) {
      this.log('could not record a decision outcome; holding it in memory', {
        decisionId: entry.decisionId,
        state: held.transition.to,
        error: String(error),
      });
      entry.pendingPersist = held;
      return false;
    }
    entry.pendingPersist = null;
    this.dropEntry(entry);
    // `null` means the row was no longer in the expected state: someone else
    // recorded it, and that record stands.
    let state: DecisionState = held.transition.to;
    if (!written) {
      try {
        state = this.store.get(entry.decisionId)?.state ?? state;
      } catch (error) {
        this.log('could not read a decision after another writer recorded it', { decisionId: entry.decisionId, error: String(error) });
      }
    }
    this.emit({ sessionId: entry.sessionId, decisionId: entry.decisionId, state, presentationRows: written ? [written] : [] });
    return true;
  }

  /**
   * Close a live decision whose provider closed it and that no answer is
   * delivering. Returns null when the decision survives this closure and was
   * left open instead.
   */
  private finalizeClosure(entry: LiveEntry): { state: TerminalDecisionState; reason: string } | null {
    // An outcome already held is the truth (an answer the provider took, or an
    // earlier closure); a later closure never overwrites it.
    if (entry.pendingPersist) {
      const held = entry.pendingPersist.transition;
      return { state: held.to, reason: held.closeReason ?? describeClosure(closureOf(entry) ?? { reason: 'aborted' }) };
    }
    const closure = closureOf(entry) ?? { reason: 'aborted' as const };
    if (this.keepsOpen(entry, closure)) {
      this.detach(entry, closure);
      return null;
    }
    if (entry.pendingRevertAnswerId) {
      // The row still says `delivering` for an answer that was refused.
      return this.closeDelivering(entry, entry.pendingRevertAnswerId, closure);
    }
    const to = mapClosure(closure);
    const reason = describeClosure(closure);
    this.commitOrHold(entry, {
      answerId: null,
      transition: {
        decisionId: entry.decisionId,
        from: 'open',
        to,
        keepAnswer: false,
        closeReason: reason,
        presentation: this.resultPresentation(entry, to, reason, null),
        now: this.now(),
      },
    });
    return { state: to, reason };
  }

  /** The provider closed the request without taking this answer. */
  private closeDelivering(entry: LiveEntry, answerId: string, closure: ProviderClosure): { state: TerminalDecisionState; reason: string } {
    const to = mapClosure(closure);
    const reason = describeClosure(closure);
    entry.pendingRevertAnswerId = null;
    this.commitOrHold(entry, {
      answerId: null,
      transition: {
        decisionId: entry.decisionId,
        from: 'delivering',
        expectedAnswerId: answerId,
        to,
        keepAnswer: false,
        closeReason: reason,
        presentation: this.resultPresentation(entry, to, reason, null),
        now: this.now(),
      },
    });
    return { state: to, reason };
  }

  /**
   * An open decision that does not survive its turn and has no live handle in
   * this boot: nothing can deliver an answer, so it closes without one.
   */
  private closeOrphan(row: DecisionRow): AnswerDecisionResult {
    const stopped = Boolean(this.answerPrompts) && this.wasStopped(row);
    const to: TerminalDecisionState = stopped ? 'cancelled' : 'interrupted';
    const reason = stopped ? STOPPED_REASON : 'The agent that asked is no longer waiting';
    try {
      const written = this.store.commitTerminal({
        decisionId: row.decisionId,
        from: 'open',
        to,
        keepAnswer: false,
        closeReason: reason,
        presentation: this.resultPresentation(row, to, reason, null),
        now: this.now(),
      });
      if (written) this.emit({ sessionId: row.sessionId, decisionId: row.decisionId, state: to, presentationRows: [written] });
    } catch (error) {
      this.log('could not close an orphaned decision; recovery will close it', { decisionId: row.decisionId, error: String(error) });
      return { ok: false, code: 'answerRejected', detail: 'hostStorageFailed', retry: 'never' };
    }
    return this.closedReply({ state: to, reason });
  }

  /**
   * Close a decision whose turn has ended with this answer and queue the
   * prompt that carries it, in one transaction that also reads the stored
   * stop (a stopped turn's question is cancelled there and nothing is
   * queued). `from: 'delivering'` is an answer the provider definitely did
   * not apply (its turn was gone).
   */
  private acceptAsPrompt(ref: DecisionRef & { request: unknown }, request: AnswerDecisionRequest, from: OpenDecisionState, expectedAnswerId?: string): AnswerDecisionResult {
    const queue = this.answerPrompts!;
    const { decisionId, answerId, answer } = request;
    const promptId = answerPromptId(decisionId);
    const to = answer.type === 'decline' ? 'declined' : 'answered';
    const redacted = answer.type === 'answer' ? redactAnswer(ref.request, answer) : null;
    const now = this.now();
    let result: ReturnType<DecisionStorePort['answerAsPrompt']>;
    try {
      result = this.store.answerAsPrompt({
        decisionId,
        from,
        expectedAnswerId,
        answerId,
        answerKind: answer.type === 'decline' ? 'decline' : 'answer',
        answerRedactedJson: answer.type === 'decline' ? null : JSON.stringify(redacted),
        to,
        promptId,
        presentation: this.resultPresentation(ref, to, null, redacted),
        now,
      }, () => queue.enqueue({ id: promptId, sessionId: ref.sessionId, text: answerPromptText(ref.request, answer), createdAt: now }), this.stoppedPresentation);
    } catch (error) {
      const taken = error instanceof AnswerPromptIdTakenError;
      this.log(taken ? 'the prompt id for an answer is already taken; nothing was written' : 'could not queue an answer; nothing was written', { decisionId, error: String(error) });
      const failed: AnswerDecisionResult = taken
        ? { ok: false, code: 'answerRejected', detail: 'promptIdTaken', retry: 'never' }
        : STORAGE_FAILED;
      if (from !== 'delivering') return failed;
      // Nothing was applied anywhere. The answer that holds the row reopens
      // it; if that write fails too the handle stays, holding the reopen for
      // the next touch (restart reports it unknown, never twice).
      const live = this.live.get(decisionId);
      try {
        const reverted = this.store.revertToOpen(decisionId, answerId, this.now(), this.stoppedPresentation);
        if (reverted.status === 'stopped') {
          if (live) return this.closedByStop(live, reverted.presentation);
          this.emit({ sessionId: ref.sessionId, decisionId, state: 'cancelled', presentationRows: [reverted.presentation] });
          return this.closedReply({ state: 'cancelled', reason: STOPPED_REASON });
        }
        if (reverted.status === 'reverted') this.emit({ sessionId: ref.sessionId, decisionId, state: 'open', presentationRows: [] });
        if (live) this.dropEntry(live);
      } catch (revertError) {
        this.log('could not reopen a decision after its answer was not queued', { decisionId, error: String(revertError) });
        if (live) live.pendingRevertAnswerId = answerId;
      }
      return failed;
    }

    if (result.status === 'stopped') {
      const live = this.live.get(decisionId);
      if (live) return this.closedByStop(live, result.presentation);
      this.emit({ sessionId: ref.sessionId, decisionId, state: 'cancelled', presentationRows: [result.presentation] });
      return this.closedReply({ state: 'cancelled', reason: STOPPED_REASON });
    }

    if (result.status === 'changed') {
      // Someone else changed the row first; what it says now stands.
      let row: DecisionRow | null;
      try {
        row = this.store.get(decisionId);
      } catch (error) {
        this.log('could not read a decision', { decisionId, error: String(error) });
        return STORAGE_FAILED;
      }
      const terminal = row !== null && TERMINAL_DECISION_STATES.has(row.state);
      // A live delivery may own the row (`from: 'open'`); leave its handle.
      const live = this.live.get(decisionId);
      if (live && (from === 'delivering' || terminal)) this.dropEntry(live);
      if (row && terminal) return this.terminalReply(row, answerId);
      return { ok: false, code: 'answerInFlight', byThisAnswer: row?.answerId === answerId, retry: 'afterState' };
    }

    const live = this.live.get(decisionId);
    if (live) this.dropEntry(live);
    this.emit({ sessionId: ref.sessionId, decisionId, state: to, presentationRows: [result.presentation] });
    try {
      queue.queued(ref.sessionId, promptId);
    } catch (error) {
      this.log('could not start the queued answer; it runs at the next drain', { decisionId, error: String(error) });
    }
    return { ok: true, outcome: 'applied', state: to, decisionId, answerId };
  }

  private terminalReply(row: DecisionRow, answerId: string): AnswerDecisionResult {
    if (row.answerId === answerId) {
      if (row.state === 'answered' || row.state === 'declined') {
        return { ok: true, outcome: 'applied', state: row.state, decisionId: row.decisionId, answerId, duplicate: true };
      }
      if (row.state === 'unknown') {
        return { ok: true, outcome: 'appliedUnknown', state: 'unknown', decisionId: row.decisionId, answerId, reason: row.closeReason, duplicate: true };
      }
    }
    return { ok: false, code: 'decisionClosed', state: row.state as TerminalDecisionState, reason: row.closeReason, retry: 'never' };
  }

  private unconfirmedReply(held: PendingPersist, decisionId: string, answerId: string): AnswerDecisionResult {
    return {
      ok: true,
      outcome: 'appliedUnconfirmed',
      state: held.transition.to as 'answered' | 'declined' | 'unknown',
      decisionId,
      answerId,
      reason: held.transition.closeReason,
    };
  }

  private closedReply(closed: { state: TerminalDecisionState; reason: string }): AnswerDecisionResult {
    return { ok: false, code: 'decisionClosed', state: closed.state, reason: closed.reason, retry: 'never' };
  }

  // -------------------------------------------------------------------------
  // Transcript presentation
  // -------------------------------------------------------------------------

  private requestPresentation(decisionId: string, sessionId: string, handle: LiveDecisionHandle, now: number): PresentationRowInput {
    return {
      sessionId,
      source: handle.provider,
      content: JSON.stringify({
        type: 'nimbalyst_tool_use',
        id: handle.providerRequestId,
        name: toolName(handle.kind),
        input: this.boundedInput(handle.kind, handle.request),
      }),
      metadata: { decisionId, kind: handle.kind },
      providerMessageId: `hd:req:${decisionId}`,
      createdAt: now,
    };
  }

  /** The request as the transcript may carry it; the table keeps the full body. */
  private boundedInput(kind: string, request: unknown): unknown {
    const limit = this.limits.transcriptPreviewBytes;
    const full = JSON.stringify(request ?? null);
    if (utf8Bytes(full) <= limit) return request;
    const bodyBytes = utf8Bytes(full);
    if (kind === 'exitPlanMode' && typeof (request as { plan?: unknown })?.plan === 'string') {
      const { plan, ...rest } = request as { plan: string };
      const marker = '\n\n[The plan is longer than the transcript shows; the host holds all of it.]';
      let cut = Math.max(0, limit - utf8Bytes(JSON.stringify(rest)) - utf8Bytes(marker) - 64);
      let preview = plan.slice(0, cut);
      while (preview.length > 0 && utf8Bytes(preview) > cut) preview = preview.slice(0, Math.floor(preview.length * 0.9));
      return { ...rest, plan: preview + marker, truncated: true, bodyBytes };
    }
    return { truncated: true, bodyBytes };
  }

  private resultPresentation(
    ref: DecisionRef,
    state: TerminalDecisionState,
    reason: string | null,
    redactedAnswer: unknown,
    /** Skipped by a new prompt: the result carries `reason: 'superseded'`, which the question widget renders as "Question Skipped". */
    superseded = false,
  ): PresentationRowInput {
    const { decisionId, sessionId, provider, kind } = ref;
    const now = this.now();
    let result: string;
    let isError = true;
    if (state === 'answered') {
      isError = false;
      if (kind === 'exitPlanMode') {
        const answer = redactedAnswer as { approved?: boolean; feedback?: string } | null;
        result = answer?.approved
          ? 'Plan approved'
          : `Plan denied: ${answer?.feedback || 'The user chose to continue planning.'}`;
      } else {
        result = JSON.stringify({ answers: (redactedAnswer as { answers?: unknown } | null)?.answers ?? redactedAnswer, respondedAt: now });
      }
    } else if (state === 'declined' || state === 'cancelled') {
      const why = reason ?? (state === 'declined' ? 'The person declined to answer' : 'Cancelled');
      result = kind === 'exitPlanMode'
        ? `Plan approval cancelled: ${why}`
        : JSON.stringify({ cancelled: true, outcome: state, reason: superseded ? 'superseded' : why });
    } else {
      result = JSON.stringify({ outcome: state, reason });
    }
    return {
      sessionId,
      source: provider,
      content: JSON.stringify({ type: 'nimbalyst_tool_result', tool_use_id: ref.providerRequestId, result, is_error: isError }),
      metadata: { decisionId, kind },
      providerMessageId: `hd:res:${decisionId}`,
      createdAt: now,
    };
  }
}

function rowRef(row: DecisionRow): DecisionRef & { request: unknown } {
  return { decisionId: row.decisionId, sessionId: row.sessionId, provider: row.provider, providerRequestId: row.providerRequestId, kind: row.kind, request: safeParse(row.requestJson) };
}

function hasSecretQuestion(request: unknown): boolean {
  const questions = (request as { questions?: Array<{ secret?: unknown; isSecret?: unknown }> } | null)?.questions;
  return Array.isArray(questions) && questions.some((q) => q?.secret === true || q?.isSecret === true);
}

function safeParse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}
