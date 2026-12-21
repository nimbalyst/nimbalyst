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
  TERMINAL_DECISION_STATES,
  type DecisionRow,
  type DecisionState,
  type DecisionStorePort,
  type OpenDecisionState,
  type PresentationRow,
  type PresentationRowInput,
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
}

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

  constructor(options: DecisionBrokerOptions) {
    this.store = options.store;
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
    const result: RecoveryResult = { interrupted: 0, unknown: 0 };
    for (const r of recovered) {
      if (r.to === 'unknown') result.unknown += 1;
      else result.interrupted += 1;
      this.emit({ sessionId: r.row.sessionId, decisionId: r.row.decisionId, state: r.to, presentationRows: [r.presentation] });
    }
    return result;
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
    const entries = [...this.live.values()].filter((e) => e.sessionId === sessionId && e.promptId === promptId);
    await Promise.all(entries.map((e) => e.inFlight?.promise));
    for (const entry of entries) this.flushPending(entry);

    let rows: DecisionRow[] = [];
    try {
      rows = this.store.listOpenForTurn(sessionId, promptId);
    } catch (error) {
      this.log('could not list open decisions at turn end; recovery will close them', { sessionId, promptId, error: String(error) });
    }
    for (const row of rows) {
      if (row.state !== 'open') continue; // `delivering` with an unrecorded outcome: recovery reports it unknown
      const entry = this.live.get(row.decisionId);
      if (entry) entry.providerClosure ??= { reason: 'turnEnded' };
      const reason = 'Turn ended before decision was answered';
      const transition: TerminalTransition = {
        decisionId: row.decisionId,
        from: 'open',
        to: 'cancelled',
        keepAnswer: false,
        closeReason: reason,
        presentation: this.resultPresentation(row, 'cancelled', reason, null),
        now: this.now(),
      };
      try {
        const written = this.store.commitTerminal(transition);
        if (written) this.emit({ sessionId, decisionId: row.decisionId, state: 'cancelled', presentationRows: [written] });
      } catch (error) {
        this.log('could not close a decision at turn end; recovery will close it', { decisionId: row.decisionId, error: String(error) });
      }
    }

    // A handle outlives its turn only while it still holds an unrecorded
    // outcome, so the next touch can retry the write.
    for (const entry of entries) {
      if (entry.pendingPersist || entry.pendingRevertAnswerId) continue;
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
      unsubscribe: () => {},
    };
    this.live.set(decisionId, entry);
    entry.unsubscribe = handle.onClosed((closure) => this.onProviderClosed(entry, closure));

    let requestRow: PresentationRow;
    try {
      requestRow = this.store.insertOpen(base, this.requestPresentation(decisionId, sessionId, handle, now));
    } catch (error) {
      this.dropEntry(entry);
      throw error;
    }
    entry.raising = false;
    this.emit({ sessionId, decisionId, state: 'open', presentationRows: [requestRow] });

    const closure = entry.providerClosure ?? handle.closed;
    if (closure) {
      entry.providerClosure = closure;
      this.finalizeClosure(entry);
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

    if (!entry) {
      // Open with no live handle in this boot: nothing can deliver it.
      const reason = 'The agent that asked is no longer waiting';
      const closed = this.commitClosed(row, 'open', undefined, 'interrupted', reason);
      return closed ?? { ok: false, code: 'decisionClosed', state: 'interrupted', reason, retry: 'never' };
    }

    if (entry.inFlight) {
      return { ok: false, code: 'answerInFlight', byThisAnswer: entry.inFlight.answerId === answerId, retry: 'afterState' };
    }

    const latched = entry.providerClosure ?? entry.handle.closed;
    if (latched) {
      entry.providerClosure = latched;
      return this.closedReply(this.finalizeClosure(entry));
    }

    let settleInFlight!: () => void;
    entry.inFlight = { answerId, promise: new Promise<void>((resolve) => { settleInFlight = resolve; }) };
    try {
      let claimed: boolean;
      try {
        claimed = this.store.claimForDelivery(
          decisionId,
          answerId,
          request.answer.type === 'decline' ? 'decline' : 'answer',
          request.answer.type === 'decline' ? null : JSON.stringify(redactAnswer(entry.request, request.answer)),
          this.now(),
        );
      } catch (error) {
        this.log('could not record an answer before delivery; the decision stays open', { decisionId, error: String(error) });
        entry.inFlight = null;
        if (entry.providerClosure ?? entry.handle.closed) {
          entry.providerClosure ??= entry.handle.closed;
          this.finalizeClosure(entry);
        }
        return { ok: false, code: 'answerRejected', detail: 'hostStorageFailed', retry: 'sameId' };
      }
      if (!claimed) {
        entry.inFlight = null;
        if (isRetry) return { ok: false, code: 'answerRejected', detail: 'decisionChanged', retry: 'sameId' };
        return await this.answerOnce(request, true);
      }
      this.emit({ sessionId: entry.sessionId, decisionId, state: 'delivering', presentationRows: [] });

      // An asynchronous store could have yielded between the open check and the
      // claim; never deliver to a request that closed meanwhile.
      const closedDuringClaim = entry.providerClosure ?? entry.handle.closed;
      if (closedDuringClaim) {
        entry.providerClosure = closedDuringClaim;
        return this.closedReply(this.closeDelivering(entry, answerId, closedDuringClaim));
      }

      let outcome: DeliveryOutcome;
      try {
        const delivered = entry.handle.deliver(request.answer);
        outcome = isPromiseLike(delivered) ? await delivered : delivered;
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
    if (outcome.outcome === 'accepted' || outcome.outcome === 'indeterminate') {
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

    const latched = entry.providerClosure ?? entry.handle.closed;
    if (outcome.reason === 'invalid' && !latched) {
      try {
        this.store.revertToOpen(decisionId, answerId, this.now());
        this.emit({ sessionId: entry.sessionId, decisionId, state: 'open', presentationRows: [] });
      } catch (error) {
        this.log('could not reopen a decision after the provider refused an answer', { decisionId, error: String(error) });
        entry.pendingRevertAnswerId = answerId;
      }
      return { ok: false, code: 'answerRejected', detail: outcome.detail ?? 'The agent refused this answer', retry: 'never' };
    }

    const closure = latched ?? { reason: 'aborted' as const, detail: outcome.detail };
    entry.providerClosure = closure;
    return this.closedReply(this.closeDelivering(entry, answerId, closure));
  }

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

  private dropEntry(entry: LiveEntry): void {
    entry.unsubscribe();
    if (this.live.get(entry.decisionId) === entry) this.live.delete(entry.decisionId);
  }

  /** Retry a held outcome or a failed reopen. Called on every touch and at turn end. */
  private flushPending(entry: LiveEntry): void {
    if (entry.pendingRevertAnswerId) {
      try {
        this.store.revertToOpen(entry.decisionId, entry.pendingRevertAnswerId, this.now());
        entry.pendingRevertAnswerId = null;
        this.emit({ sessionId: entry.sessionId, decisionId: entry.decisionId, state: 'open', presentationRows: [] });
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
    const state = written ? held.transition.to : (this.store.get(entry.decisionId)?.state ?? held.transition.to);
    this.emit({ sessionId: entry.sessionId, decisionId: entry.decisionId, state, presentationRows: written ? [written] : [] });
    return true;
  }

  /** Close a live decision whose provider closed it and that no answer is delivering. */
  private finalizeClosure(entry: LiveEntry): { state: TerminalDecisionState; reason: string } {
    const closure = entry.providerClosure ?? entry.handle.closed ?? { reason: 'aborted' as const };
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

  private commitClosed(row: DecisionRow, from: OpenDecisionState, expectedAnswerId: string | undefined, to: TerminalDecisionState, reason: string): AnswerDecisionResult | null {
    try {
      const written = this.store.commitTerminal({
        decisionId: row.decisionId,
        from,
        expectedAnswerId,
        to,
        keepAnswer: false,
        closeReason: reason,
        presentation: this.resultPresentation(row, to, reason, null),
        now: this.now(),
      });
      if (written) this.emit({ sessionId: row.sessionId, decisionId: row.decisionId, state: to, presentationRows: [written] });
      return null;
    } catch (error) {
      this.log('could not close an orphaned decision; recovery will close it', { decisionId: row.decisionId, error: String(error) });
      return { ok: false, code: 'answerRejected', detail: 'hostStorageFailed', retry: 'never' };
    }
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
        : JSON.stringify({ cancelled: true, outcome: state, reason: why });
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

function safeParse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}
