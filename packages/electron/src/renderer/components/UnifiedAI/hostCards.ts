/**
 * The state of every question and plan card of one watched remote host
 * session (`host:<routeId>:<sessionId>`), as one pure reducer. No React, no
 * Jotai, no IPC: `store/atoms/hostCardsStore.ts` holds the state per watched
 * session and is the only writer.
 *
 * Who feeds it (no one else):
 * 1. `remoteSessionViews.ts`: each `ai:remoteSessionSnapshot` of a watched
 *    host session, synchronously (`publication`), and `reset` on unwatch.
 * 2. `hostWidgetHost.ts`: a click (`beginHostAnswer`) and the settled
 *    `remote-hosts:answer-decision` call (`answerReply`).
 * 3. `HostSessionTranscript.tsx`: a settled Send again / Check status whose
 *    answer outcome leaves the decision open (`retryNote`), and the actions
 *    its strip shows as running (`stripActions`), so a card whose answer
 *    waits there says the same.
 *
 * Every held status is a function of the latest publication, plus a call
 * this window has out (`sending`) or a reply waiting for the one publication
 * main builds after it (`handoff`). Nothing else is remembered across
 * publications except a retry note and the answer id a same-body retry
 * reuses, and neither holds a card. Holds that outlive a call are main's:
 * the session state, the outbox entry (with whether the client is sending it
 * now) and `settling` (an outcome main is reading the state again for, ended
 * by main when that read finishes or gives up).
 *
 * Every asynchronous reply carries the watch, epoch, decision and answer id
 * of the attempt it settles, and is dropped unless the reducer still has that
 * watch, epoch and a `sending` attempt with that answer id.
 */

import type { WidgetDecisionStatus } from '@nimbalyst/runtime/ui/AgentTranscript/components/CustomToolWidgets/InteractiveWidgetHost';
import { classifyClosedReason, settlingRecord, type HostClosedReason, type HostDecisionSettling, type HostSettlingClosedState } from '../../../shared/hostDecisionSettling';
import { hostSessionStatus, type HostConnectionView } from './hostSessionStatus';
import type { HostOutboxItem, HostStripAction } from './hostSessionOutbox';
import { builtAfter, installsHandoff } from './publicationHandoff';

/** What the held rows show of where a card came from (main's `HostCardProvenance`). History only. */
export type HostCardProvenanceView =
  | { kind: 'paired'; decisionId: string; rowSeq: number; raisedRowHeld: boolean }
  | { kind: 'hostWitness' }
  | { kind: 'noneInHeldRows' };

/** A card as main publishes it (`HostDecisionCard`). */
export interface HostDecisionCardView {
  toolCallId: string;
  kind: string;
  provenance: HostCardProvenanceView;
  /** From the state main certified as current only; `unknown` when it certifies none (main's `HostCardDecisionState`). */
  decisionState: 'open' | 'delivering' | 'notListed' | 'unknown';
  closedBy: { answered: boolean; result: string } | null;
  /** The call has its own result in the rows held (main's `HostDecisionCard.callEnded`). */
  callEnded: boolean;
}

/** The decision a card is paired with, or null: only a pair names one. */
export function cardDecisionId(card: HostDecisionCardView): string | null {
  return card.provenance.kind === 'paired' ? card.provenance.decisionId : null;
}

type ClosedState = 'answered' | 'declined' | 'cancelled' | 'expired' | 'interrupted' | 'unknown' | 'unsupported' | (string & {});

/** What the client says became of one answer (`HostAnswerOutcome` in `hostClient.ts`). */
export type HostAnswerOutcome = { decisionId: string; answerId: string } & (
  | { outcome: 'applied'; state: 'answered' | 'declined'; duplicate: boolean }
  | { outcome: 'appliedUnknown'; reason?: string; duplicate: boolean }
  | { outcome: 'appliedUnconfirmed'; state: 'answered' | 'declined' | 'unknown'; reason?: string }
  | { outcome: 'decisionClosed'; state: ClosedState; reason?: string }
  | { outcome: 'answerInFlight'; byThisAnswer: boolean }
  | { outcome: 'answerRejected'; detail: string; retry: 'never' | 'sameId' }
  | { outcome: 'decisionNotFound' }
  | { outcome: 'notRecorded'; message: string }
  | { outcome: 'notConfirmed'; message: string }
  | { outcome: 'refused'; refusal: { code: string; message: string } }
);

/** What `remote-hosts:answer-decision` answers (main's `HostAnswerReply`): an outcome or a failure, with the publication it follows. */
export type HostAnswerResult = (HostAnswerOutcome | ({ decisionId: string; answerId: string } & (
  | { outcome: 'storeFailed'; disposition: 'notSaved' | 'queued' | 'unchanged' | 'unverified'; message: string }
  | { outcome: 'notSent'; message: string }
  | { outcome: 'notThisCard'; message: string }
  | { outcome: 'connectionClosed'; message: string }
  | { outcome: 'notAccepted'; message: string }
))) & { afterPubSeq?: number };

const OUTCOMES = new Set(['applied', 'appliedUnknown', 'appliedUnconfirmed', 'decisionClosed', 'answerInFlight', 'answerRejected', 'decisionNotFound', 'notRecorded', 'notConfirmed', 'refused']);

/** A Send again / Check status result that is an answer's outcome. */
export function isHostAnswerOutcome(value: unknown): value is HostAnswerOutcome {
  const v = value as { decisionId?: unknown; answerId?: unknown; outcome?: unknown } | null;
  return !!v && typeof v === 'object' && typeof v.decisionId === 'string' && typeof v.answerId === 'string' && typeof v.outcome === 'string' && OUTCOMES.has(v.outcome);
}

export interface HostOutboxAnswerView {
  id: string;
  decisionId: string;
  state: 'pending' | 'needsUser' | 'notConfirmed' | 'refused';
  refusal?: { code?: string };
  createdAt: number;
  /** The client is sending it (or reading its status) on its connection now (main's `HostOutboxView.active`). */
  active: boolean;
  /** A send record for it was committed at some point. */
  wasSent: boolean;
}

export interface HostCardsPublication {
  watchId: string;
  epoch: string | null;
  label: string;
  /** Main's `pubSeq`: the order main built its publications in. */
  mainPubSeq: number;
  /** The connection is ready (a pending entry not being sent then waits for the person). Says nothing about the session. */
  connectionReady: boolean;
  /** The composer's "can send" (`hostSessionStatus(...).canSend`): whether a saved answer is sent by itself once the host is reached. */
  connectionCanSend: boolean;
  cards: readonly HostDecisionCardView[];
  /**
   * Answer entries of this session, each live for its current life (main
   * leaves out a leftover the client already finished); null when main cannot
   * read the outbox store.
   */
  outbox: readonly HostOutboxAnswerView[] | null;
  outboxError?: string;
  settling: readonly HostDecisionSettling[];
}

export type HostAttempt =
  /** `remote-hosts:answer-decision` is in flight from this window. */
  | { phase: 'sending'; watchId: string; epoch: string; answerId: string; body: string }
  /** The reply arrived; it speaks for the card until main's first publication built after it (`afterPubSeq`). */
  | { phase: 'handoff'; afterPubSeq: number; title: string; text: string }
  /** A failure that leaves the decision open; the card is answerable with `note`. Not a hold. */
  | { phase: 'retry'; note: string };

/** What the strip shows about one answer while an action on it runs. */
export interface HostStripRunning {
  running: readonly HostStripAction[];
  /** The strip still offers something for it. */
  offered: boolean;
}

/** The `stripActions` of the strip's items. */
export function stripActionsOf(items: readonly HostOutboxItem[]): ReadonlyMap<string, HostStripRunning> {
  return new Map(items.flatMap((item) => {
    const running = (item.busy ?? []).flatMap((b) => (b.action ? [b.action] : []));
    return running.length > 0 ? [[item.id, { running, offered: item.actions.length > 0 }] as const] : [];
  }));
}

export interface HostCardsState {
  watchId: string | null;
  epoch: string | null;
  label: string;
  mainPubSeq: number;
  connectionReady: boolean;
  connectionCanSend: boolean;
  outboxUnknown: boolean;
  outboxError: string | null;
  /** By tool call id. */
  cards: ReadonlyMap<string, HostDecisionCardView>;
  /** By decision id: the entry that speaks for the decision. */
  outboxByDecision: ReadonlyMap<string, HostOutboxAnswerView>;
  /** By decision id: main's settling record. */
  settlingByDecision: ReadonlyMap<string, HostDecisionSettling>;
  /** By decision id. */
  attempts: ReadonlyMap<string, HostAttempt>;
  /** By decision id: the answer id a retry with the same body reuses. */
  retryIds: ReadonlyMap<string, { body: string; answerId: string }>;
  /** By outbox entry id: what this window's strip shows as running on it. */
  stripActions: ReadonlyMap<string, HostStripRunning>;
  /** By tool call id. */
  statuses: ReadonlyMap<string, WidgetDecisionStatus>;
}

export const EMPTY_HOST_CARDS: HostCardsState = Object.freeze({
  watchId: null,
  epoch: null,
  label: 'the host',
  mainPubSeq: 0,
  connectionReady: false,
  connectionCanSend: false,
  outboxUnknown: false,
  outboxError: null,
  cards: new Map(),
  outboxByDecision: new Map(),
  settlingByDecision: new Map(),
  attempts: new Map(),
  retryIds: new Map(),
  stripActions: new Map(),
  statuses: new Map(),
}) as HostCardsState;

const unknownText = (label: string) => `Current state from ${label} is not loaded here. See the connection status above.`;

/** Before the first publication reaches this window: the same as any card with no current state. */
export const WAITING_HOST_CARD_STATUS: WidgetDecisionStatus = Object.freeze({ phase: 'held', title: 'Status unknown', text: unknownText('the host') }) as WidgetDecisionStatus;

export interface HostSendCommand {
  watchId: string;
  epoch: string;
  toolCallId: string;
  decisionId: string;
  answerId: string;
}

export type HostCardsEvent =
  | { type: 'publication'; pub: HostCardsPublication }
  | { type: 'reset' }
  | {
    type: 'answerReply';
    watchId: string;
    epoch: string;
    decisionId: string;
    answerId: string;
    result: HostAnswerResult | { outcome: 'ipcError'; message: string };
  }
  /** A Send again / Check status result, with the watch and epoch shown when the person acted. Only a retry-class outcome changes anything. */
  | { type: 'retryNote'; watchId: string; epoch: string | null; result: HostAnswerOutcome }
  /** Every action the strip shows as running now, by outbox entry id. */
  | { type: 'stripActions'; actions: ReadonlyMap<string, HostStripRunning> };

// ---------------------------------------------------------------------------
// Copy (fixed sentences: no host text, error text, ids or codes)
//
// Two rules hold for every sentence here:
// 1. It names no control and tells the person to use none. It states a
//    condition and at most points at a region that is always drawn (the
//    connection status above, the items below the transcript). The controls'
//    labels are the instruction, so a sentence cannot outlive its control.
// 2. It asserts only what its inputs establish. A claim about a decision now
//    (open, being delivered, closed) rests on the card's `decisionState`,
//    which main derives from a state it certified as current; with none the
//    card says the current state is not loaded. History (the host's own result
//    row, an answer this window saved) needs no current state.
// ---------------------------------------------------------------------------

function whatOf(kind: string): string {
  return kind === 'exitPlanMode' ? 'plan' : 'question';
}

/**
 * Why a decision closed. `fromRow`: read from the transcript's result row,
 * where a decline may have been this window's own; otherwise from an outcome
 * of this window's answer, which another answer got to first.
 */
function closedMessage(state: ClosedState | HostSettlingClosedState, reason: HostClosedReason | null, label: string, fromRow: boolean): string {
  switch (state) {
    case 'answered': return fromRow ? 'Answered.' : 'This was already answered from another window or device.';
    case 'declined': return fromRow ? 'Declined.' : 'This was already declined from another window or device.';
    case 'cancelled':
      if (reason === 'superseded') return 'Skipped: a new message was sent instead of answering.';
      if (reason === 'declined') return 'Declined.';
      if (reason === 'stopped') return 'Closed because the turn was stopped.';
      // Any other reason is the host's own words: never shown.
      return 'Cancelled.';
    case 'expired': return 'This expired before it was answered.';
    case 'interrupted': return `This closed when ${label} restarted.`;
    case 'unknown': return 'An answer reached the agent, but whether it was applied is unknown.';
    case 'unsupported': return 'This cannot be answered from here.';
    case 'otherInFlight': return 'When this answer arrived, another answer was already being delivered.';
    case 'notFound': return `${label} had no record of this.`;
    default: return `${label} closed this.`;
  }
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** The title of a closed card from its result row: "May or may not have been applied" for an unknown outcome. */
export function closedTitle(result: string): string {
  return parseJson(result)?.outcome === 'unknown' ? 'May or may not have been applied' : 'Closed';
}

/** Why a closed decision closed, from the host's result row (not answered). Never raw JSON. */
export function closedResultText(kind: string, result: string, label: string): string {
  const parsed = parseJson(result);
  if (parsed) {
    const reason = classifyClosedReason(parsed.reason);
    if (typeof parsed.outcome === 'string') return closedMessage(parsed.outcome, reason, label, true);
    if (parsed.cancelled === true) return closedMessage('cancelled', reason, label, true);
    return `${label} closed this ${whatOf(kind)}.`;
  }
  const cancelled = /^Plan approval cancelled: (.*)$/s.exec(result);
  if (cancelled) return closedMessage('cancelled', classifyClosedReason(cancelled[1]), label, true);
  // Free-form text from the host: never shown.
  return `${label} closed this ${whatOf(kind)}.`;
}

/**
 * A refusal as words, by its code. The host's `message` is never shown: a
 * backend error becomes an `internal` refusal carrying whatever it threw.
 */
export function refusalText(code: string | undefined, label: string): string {
  switch (code) {
    case 'providerNotSignedIn': return `The agent was not signed in on ${label}.`;
    case 'providerUnsupported': return `${label} could not run this session's agent.`;
    case 'busy': return `${label} was busy.`;
    case 'shuttingDown': return `${label} was shutting down.`;
    case 'notReady': return `${label} was not ready.`;
    case 'unknownSession': return `${label} did not have this session.`;
    case 'epochChanged': return `${label} restarted this session.`;
    case 'tooLarge': return 'The answer was too large to send.';
    default: return `${label} could not take the answer.`;
  }
}

/** The title and words for main's settling record (past outcomes only). */
function settlingStatus(s: HostDecisionSettling, label: string): { title: string; text: string } {
  switch (s.kind) {
    case 'answerSent': return { title: 'Answer sent', text: `${label} received your answer.` };
    case 'unknown': return { title: 'May or may not have been applied', text: `Your answer reached the agent, but ${label} could not tell whether it was applied.` };
    case 'closed': return { title: s.closedState === 'unknown' ? 'May or may not have been applied' : 'Closed', text: closedMessage(s.closedState ?? 'other', s.closedReason ?? null, label, false) };
  }
}

const NOT_CONFIRMED_TEXT = (label: string) => `${label} did not confirm this answer. See below the transcript.`;

/**
 * Ends every note on a card that can be answered. Nothing is said of what the next answer becomes: the same choice
 * can go under the same id and another one never does, and a note stays while the person chooses.
 */
const AGAIN = 'You can answer again.';

const held = (title: string, text: string): WidgetDecisionStatus => ({ phase: 'held', title, text });

// ---------------------------------------------------------------------------
// Status derivation
// ---------------------------------------------------------------------------

/**
 * What one drawn card shows, from the state. Pure; top to bottom, first match
 * wins. Each row reads only the facts named beside it:
 * 1. a paired card with the host's own result row, not listed open or being
 *    delivered: that outcome (history, valid with no current state);
 * 2. not listed by the current state, and the host raised it: what main is settling, else closed, how not shown;
 * 3. listed as being delivered by the current state;
 * 4. main settling an outcome of an answer to it;
 * 5. this window's call out;
 * 6. this window's reply until main's next publication;
 * 7. an answer saved in the outbox;
 * 8. the outbox cannot be read;
 * 9. no current state: unknown;
 * 10. listed open by the current state: answerable when its raised row is held, else asked earlier;
 * 11. listed nowhere and raised by nothing held: the call's own result, or not asked.
 */
export function deriveCardStatus(state: HostCardsState, card: HostDecisionCardView): WidgetDecisionStatus {
  const what = whatOf(card.kind);
  const label = state.label;
  const decisionId = cardDecisionId(card);
  const paired = decisionId !== null;
  const raisedRowHeld = card.provenance.kind === 'paired' && card.provenance.raisedRowHeld;
  const attempt = decisionId ? state.attempts.get(decisionId) : undefined;
  const entry = decisionId ? state.outboxByDecision.get(decisionId) : undefined;
  const liveEntry = entry && entry.state !== 'refused' ? entry : undefined;
  const settling = decisionId ? state.settlingByDecision.get(decisionId) : undefined;
  // 1
  if (paired && card.closedBy && card.decisionState !== 'open' && card.decisionState !== 'delivering') {
    if (card.closedBy.answered) return { phase: 'answered' };
    return held(closedTitle(card.closedBy.result), closedResultText(card.kind, card.closedBy.result, label));
  }
  // 2
  if (card.decisionState === 'notListed' && card.provenance.kind !== 'noneInHeldRows') {
    // An answer the host took: said until its result row lands (main keeps the record for it, bounded).
    if (settling) { const s = settlingStatus(settling, label); return held(s.title, s.text); }
    return held('Closed', `This ${what} was asked earlier on ${label}; how it closed is not in the messages loaded here.`);
  }
  // 3
  if (card.decisionState === 'delivering') {
    const mine = attempt?.phase === 'sending' || settling?.kind === 'answerSent' || !!liveEntry;
    return held('Being delivered', mine ? 'Your answer is being delivered to the agent.' : 'An answer is being delivered to the agent.');
  }
  // 4
  if (settling) { const s = settlingStatus(settling, label); return held(s.title, s.text); }
  // 5: this window's own call is out: said of the window, not of the host.
  if (attempt?.phase === 'sending' && !liveEntry) return held('Sending', `Sending your answer to ${label} from this window.`);
  // 6
  if (attempt?.phase === 'handoff') return held(attempt.title, attempt.text);
  // 7: what this window's strip is doing about it, said here as it is there.
  const strip = liveEntry ? state.stripActions.get(liveEntry.id) : undefined;
  if (strip) {
    // Pointed at only while the strip still offers the other action.
    const below = strip.offered ? ' See below the transcript.' : '';
    if (strip.running.includes('sendAgain')) return held('Sending again', `Sending your answer to ${label} again from this window.${below}`);
    if (strip.running.includes('checkStatus')) return held('Checking', `Asking ${label} from this window whether your answer arrived.${below}`);
  }
  if (liveEntry) {
    switch (liveEntry.state) {
      case 'pending':
        if (!state.connectionCanSend) return held('Saved on this computer', `Your answer is saved on this computer. Nothing is sent to ${label} right now. See the connection status above.`);
        if (liveEntry.active || !state.connectionReady) return held(`Saved, waiting for ${label}`, `Your answer is saved on this computer and waiting to reach ${label}.`);
        return held('Waiting below', 'Your answer is saved on this computer and is not being sent right now. See below the transcript.');
      case 'needsUser':
      case 'notConfirmed':
        return held('Waiting below', NOT_CONFIRMED_TEXT(label));
    }
  }
  // 8
  if (paired && state.outboxUnknown) return held('Cannot confirm saved answers', `Cannot tell whether an answer for this ${what} is already saved on this computer. See below the transcript.`);
  // 9
  if (card.decisionState === 'unknown') return held('Status unknown', unknownText(label));
  // 10
  if (card.decisionState === 'open') {
    if (!raisedRowHeld) return held('Asked earlier', `This ${what} is waiting on ${label}, before the messages loaded here.`);
    if (attempt?.phase === 'retry') return { phase: 'open', note: attempt.note };
    if (entry?.state === 'refused') return { phase: 'open', note: `${refusalText(entry.refusal?.code, label)} ${AGAIN}` };
    return OPEN;
  }
  // 11: listed nowhere by the current state, and nothing held shows the host raised it.
  if (card.callEnded) return { phase: 'transcript' };
  return held('Not asked', `The messages loaded here do not show ${label} asking this ${what}.`);
}

const OPEN: WidgetDecisionStatus = Object.freeze({ phase: 'open' }) as WidgetDecisionStatus;

export function sameDecisionStatus(a: WidgetDecisionStatus | undefined, b: WidgetDecisionStatus): boolean {
  if (a === b) return true;
  if (!a || a.phase !== b.phase) return false;
  if (a.phase === 'open') return a.note === (b as typeof a).note;
  if (a.phase === 'held') return a.title === (b as typeof a).title && a.text === (b as typeof a).text;
  return true;
}

/** Recomputes every drawn card's status, keeping an unchanged status's object. */
function withStatuses(state: HostCardsState): HostCardsState {
  const statuses = new Map<string, WidgetDecisionStatus>();
  let changed = state.statuses.size !== state.cards.size;
  for (const [toolCallId, card] of state.cards) {
    const prev = state.statuses.get(toolCallId);
    const next = deriveCardStatus(state, card);
    const kept = prev && sameDecisionStatus(prev, next) ? prev : next;
    if (kept !== prev) changed = true;
    statuses.set(toolCallId, kept);
  }
  return changed ? { ...state, statuses } : state;
}

function cardForDecision(state: HostCardsState, decisionId: string): HostDecisionCardView | undefined {
  for (const card of state.cards.values()) if (cardDecisionId(card) === decisionId) return card;
  return undefined;
}

/** The current state no longer lists the card's decision: it is closed (with no current state nothing says so). */
const isClosed = (card: HostDecisionCardView | undefined) => card?.decisionState === 'notListed';

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/**
 * A click on a card: starts an attempt when the card shows `open`, and says
 * what to send. Same body as a retryable failure's: the same answer id.
 */
export function beginHostAnswer(state: HostCardsState, toolCallId: string, body: string, freshAnswerId: string): { state: HostCardsState; command: HostSendCommand | null } {
  const card = state.cards.get(toolCallId);
  const decisionId = card ? cardDecisionId(card) : null;
  if (state.watchId === null || state.epoch === null || !card || !decisionId || state.statuses.get(toolCallId)?.phase !== 'open') return { state, command: null };
  const reuse = state.retryIds.get(decisionId);
  const answerId = reuse && reuse.body === body ? reuse.answerId : freshAnswerId;
  const attempts = new Map(state.attempts);
  attempts.set(decisionId, { phase: 'sending', watchId: state.watchId, epoch: state.epoch, answerId, body });
  return {
    state: withStatuses({ ...state, attempts }),
    command: { watchId: state.watchId, epoch: state.epoch, toolCallId, decisionId, answerId },
  };
}

function rankOf(e: HostOutboxAnswerView): number {
  return e.state === 'pending' ? 3 : e.state === 'needsUser' ? 2 : e.state === 'notConfirmed' ? 1 : 0;
}

function reducePublication(prior: HostCardsState, pub: HostCardsPublication): HostCardsState {
  // A new watch starts empty.
  const base: HostCardsState = pub.watchId !== prior.watchId ? { ...EMPTY_HOST_CARDS, watchId: pub.watchId } : prior;
  const epochChanged = pub.epoch !== base.epoch;
  const attempts = epochChanged ? new Map<string, HostAttempt>() : new Map(base.attempts);
  const retryIds = epochChanged ? new Map<string, { body: string; answerId: string }>() : new Map(base.retryIds);
  const cards = new Map(pub.cards.map((c) => [c.toolCallId, c]));
  const outboxByDecision = new Map<string, HostOutboxAnswerView>();
  // Every listed entry is live for its current life: main leaves out a leftover the client already finished.
  for (const e of pub.outbox ?? []) {
    const cur = outboxByDecision.get(e.decisionId);
    if (!cur || rankOf(e) > rankOf(cur) || (rankOf(e) === rankOf(cur) && e.createdAt > cur.createdAt)) outboxByDecision.set(e.decisionId, e);
  }
  const settlingByDecision = new Map(pub.settling.map((s) => [s.decisionId, s]));
  const decisionCard = new Map<string, HostDecisionCardView>();
  for (const c of pub.cards) { const d = cardDecisionId(c); if (d) decisionCard.set(d, c); }
  for (const [d, attempt] of [...attempts]) {
    const card = decisionCard.get(d);
    // The publication built after the reply speaks for the card now: no condition on what it holds.
    if (attempt.phase === 'handoff' && builtAfter(pub.mainPubSeq, attempt.afterPubSeq)) attempts.delete(d);
    if (isClosed(card) && attempt.phase !== 'sending') attempts.delete(d);
    // Bounded by the cards drawn now, plus a call still out in this epoch.
    if (!card && attempt.phase !== 'sending') attempts.delete(d);
  }
  for (const [d, retry] of [...retryIds]) {
    const card = decisionCard.get(d);
    const entry = outboxByDecision.get(d);
    if (!card || isClosed(card) || (entry?.state === 'refused' && entry.id === retry.answerId)) retryIds.delete(d);
  }
  return withStatuses({
    ...base,
    epoch: pub.epoch,
    label: pub.label,
    mainPubSeq: pub.mainPubSeq,
    connectionReady: pub.connectionReady,
    connectionCanSend: pub.connectionCanSend,
    outboxUnknown: pub.outbox === null,
    outboxError: pub.outbox === null ? pub.outboxError ?? null : null,
    cards,
    outboxByDecision,
    settlingByDecision,
    attempts,
    retryIds,
  });
}

/** The fixed forms a reply's handoff takes until main's next publication (besides the settling mirrors). */
const SAVED = { title: 'Saved', text: 'Your answer is saved on this computer.' };
const MAYBE_SAVED = { title: 'May or may not be saved', text: 'Nimbalyst could not confirm whether your answer was saved. See below the transcript.' };
const updatingText = (what: string, label: string) => `Updating this ${what} from ${label}.`;

function reduceReply(state: HostCardsState, event: Extract<HostCardsEvent, { type: 'answerReply' }>): HostCardsState {
  if (state.watchId !== event.watchId || state.epoch !== event.epoch) return state;
  const cur = state.attempts.get(event.decisionId);
  if (!cur || cur.phase !== 'sending' || cur.answerId !== event.answerId) return state;
  const d = event.decisionId;
  const answerId = event.answerId;
  const label = state.label;
  const attempts = new Map(state.attempts);
  const retryIds = new Map(state.retryIds);
  const shownCard = cardForDecision(state, d);
  const closed = isClosed(shownCard);
  const what = whatOf(shownCard?.kind ?? 'askUserQuestion');
  const result = event.result;
  const after = 'afterPubSeq' in result && typeof result.afterPubSeq === 'number' ? result.afterPubSeq : null;
  /** Holds until main's first publication built after this reply; none when that publication is already here, or main named none. */
  const handoff = (title: string, text: string) => {
    if (closed || after === null || !installsHandoff(state.mainPubSeq, after)) attempts.delete(d);
    else attempts.set(d, { phase: 'handoff', afterPubSeq: after, title, text });
  };
  const retry = (note: string, sameId: boolean) => {
    if (closed) { attempts.delete(d); retryIds.delete(d); return; }
    attempts.set(d, { phase: 'retry', note });
    if (sameId) retryIds.set(d, { body: cur.body, answerId });
    else retryIds.delete(d);
  };
  switch (result.outcome) {
    case 'storeFailed':
      switch (result.disposition) {
        case 'queued':
        case 'unchanged': retryIds.delete(d); handoff(SAVED.title, SAVED.text); break;
        case 'unverified':
          // Same body again reuses this id, so it cannot become a second answer if it was saved.
          retryIds.set(d, { body: cur.body, answerId });
          handoff(MAYBE_SAVED.title, MAYBE_SAVED.text);
          break;
        case 'notSaved': retry(`Your answer could not be saved on this computer, so it was not sent. ${AGAIN}`, true); break;
      }
      break;
    case 'connectionClosed':
      retryIds.delete(d);
      handoff(SAVED.title, SAVED.text);
      break;
    case 'notSent':
      retry(`Could not send your answer to ${label}. ${AGAIN}`, true);
      break;
    case 'ipcError':
      // The call threw: it may have been saved or sent all the same.
      retry(`Nimbalyst could not tell whether your answer reached ${label}. ${AGAIN}`, true);
      break;
    case 'notAccepted': retry(`${label} did not accept this answer. ${AGAIN}`, false); break;
    case 'notThisCard': handoff('Updating', updatingText(what, label)); break;
    case 'answerRejected':
      if (result.retry === 'sameId') retry(`${label} could not take your answer just now. ${AGAIN}`, true);
      else retry(`${label} refused this answer. ${AGAIN}`, false);
      break;
    case 'refused': retry(`${refusalText(result.refusal.code, label)} ${AGAIN}`, false); break;
    // Until main's next publication lists the entry, the strip has no Send again for it: the words name none.
    case 'notRecorded':
    case 'notConfirmed': retryIds.delete(d); handoff('Updating', updatingText(what, label)); break;
    default: {
      // The host took it, may have applied it, or the decision closed: main settles it (`settling`); the same words until then.
      retryIds.delete(d);
      const record = settlingRecord(result);
      if (record) { const s = settlingStatus(record, label); handoff(s.title, s.text); } else attempts.delete(d);
    }
  }
  return withStatuses({ ...state, attempts, retryIds });
}

function reduceRetryNote(state: HostCardsState, event: Extract<HostCardsEvent, { type: 'retryNote' }>): HostCardsState {
  // Fenced like a reply: a result for an earlier watch or epoch changes nothing.
  if (state.watchId === null || state.watchId !== event.watchId || state.epoch !== event.epoch) return state;
  const d = event.result.decisionId;
  const card = cardForDecision(state, d);
  if (!card || isClosed(card) || state.attempts.get(d)?.phase === 'sending') return state;
  const label = state.label;
  let note: string;
  switch (event.result.outcome) {
    case 'answerRejected': note = `${label} ${event.result.retry === 'sameId' ? 'could not take your answer just now' : 'refused this answer'}. ${AGAIN}`; break;
    case 'refused': note = `${refusalText(event.result.refusal.code, label)} ${AGAIN}`; break;
    default: return state;
  }
  const attempts = new Map(state.attempts);
  const retryIds = new Map(state.retryIds);
  attempts.set(d, { phase: 'retry', note });
  // The body behind a strip action is not known here: the next answer gets a new id.
  retryIds.delete(d);
  return withStatuses({ ...state, attempts, retryIds });
}

export function reduceHostCards(state: HostCardsState, event: HostCardsEvent): HostCardsState {
  switch (event.type) {
    case 'reset': return EMPTY_HOST_CARDS;
    case 'publication': return reducePublication(state, event.pub);
    case 'answerReply': return reduceReply(state, event);
    case 'retryNote': return reduceRetryNote(state, event);
    case 'stripActions': {
      const same = state.stripActions.size === event.actions.size && [...event.actions].every(([id, next]) => {
        const held = state.stripActions.get(id);
        return !!held && held.offered === next.offered && held.running.join() === next.running.join();
      });
      return same ? state : withStatuses({ ...state, stripActions: new Map(event.actions) });
    }
  }
}

// ---------------------------------------------------------------------------
// From a snapshot
// ---------------------------------------------------------------------------

/** The host part of a snapshot, as far as the cards read it (main's `HostSessionSnapshot['host']`). */
export interface HostCardsSnapshotPart {
  label: string;
  epoch: string | null;
  connection: HostConnectionView;
  state: { status: string } | null;
  unavailable?: string;
  paused?: 'evicted' | 'catchUp';
  decisionCards: readonly HostDecisionCardView[];
  outbox: ReadonlyArray<{ id: string; op: string; state: string; decisionId?: string; refusal?: { code?: string; message?: string }; createdAt: number; active?: boolean; wasSent?: boolean }> | null;
  outboxError?: string;
  resolvedIds: readonly string[];
  failedIds?: readonly string[];
  settling?: readonly HostDecisionSettling[];
  pubSeq?: number;
}

const ANSWER_STATES = new Set(['pending', 'needsUser', 'notConfirmed', 'refused']);

export function publicationFromHostSnapshot(watchId: string, host: HostCardsSnapshotPart): HostCardsPublication {
  const outbox = host.outbox === null ? null : host.outbox
    .filter((e) => e.op === 'answerDecision' && typeof e.decisionId === 'string' && ANSWER_STATES.has(e.state))
    .map((e): HostOutboxAnswerView => ({
      id: e.id,
      decisionId: e.decisionId as string,
      state: e.state as HostOutboxAnswerView['state'],
      ...(e.refusal ? { refusal: { ...(typeof e.refusal.code === 'string' ? { code: e.refusal.code } : {}) } } : {}),
      createdAt: e.createdAt,
      active: e.active === true,
      wasSent: e.wasSent === true,
    }));
  // The composer's rule for "can send": whether a saved answer is sent by itself once the host is reached.
  const view = hostSessionStatus({
    connection: host.connection,
    label: host.label,
    sessionStatus: host.state?.status ?? null,
    ...(host.unavailable ? { unavailable: host.unavailable } : {}),
    ...(host.paused ? { paused: host.paused } : {}),
  });
  const canSend = view.canSend;
  return {
    watchId,
    epoch: host.epoch,
    label: host.label,
    mainPubSeq: host.pubSeq ?? 0,
    connectionReady: host.connection.state === 'ready',
    connectionCanSend: canSend,
    cards: host.decisionCards,
    outbox,
    ...(host.outboxError ? { outboxError: host.outboxError } : {}),
    settling: host.settling ?? [],
  };
}
