/**
 * A seeded model of one remote host session's question and plan cards, for
 * `hostCardsModel.test.ts`. It drives the real `HostProjection` and
 * `decorateHostTranscript` (main) and, through a window adapter, the real
 * card state and widget host adapter of each window.
 *
 * The model host raises questions and plans (Claude: unique tool use ids;
 * Codex: raw ids from a pool of two, reused by every generation), publishes
 * its session state behind its rows, delivers, cancels, closes and reopens
 * decisions, trims and replaces the cached range, rebuilds the projection
 * and changes epoch. The model main keeps the outbox (answers pending, not
 * being sent, needing the person, not confirmed, refused; Send again; Check
 * status; an unreadable store; resolved and failed ids, recorded when an
 * entry settles, a call's own included, and forgotten when a new call is
 * made under the id), main's card check,
 * and main's settling: after an answer outcome it publishes a settling
 * record for the decision and asks the host for its state; the read is
 * answered at a later step, or refused (up to three attempts, then main
 * gives up and the record goes), and a disconnect, an epoch change or every
 * window letting go ends it. Frames the host made after replying can reach
 * main first (sometimes the host reopens the decision then). A resolved or
 * failed entry's removal can fail, leaving it on disk beside its id; the
 * client finished it, so main does not list it (the model has no desktop
 * restart, after which the client would not know). Main
 * numbers each publication (`pubSeq`) and stamps every reply with the count
 * when it settled (`afterPubSeq`), then publishes. Two windows each receive
 * main's publications and replies in one channel with independent lag; a
 * reply can overtake publications main made before it. A window's view can
 * be remounted (a new watch, with old replies still in its channel) and the
 * window can reload (a fresh renderer; its channel is gone).
 *
 * Oracles, after every step, from the model's own record (never from the
 * reducer):
 * - C1: a click reaches the decision whose raised row made its card; an
 *   answer id is never applied to two decisions.
 * - C2: Submit only while the window's last publication lists the decision
 *   open with its row held, on a connection that can send, the outbox
 *   readable with no live entry for it (live, by the model's own entries:
 *   on disk, not refused, not settled), no settling record for it, no call of this window
 *   for it out, and no reply of this window for it stamped at or after that
 *   publication (`afterPubSeq >= pubSeq`).
 * - C3: answered only when that publication no longer lists the decision and
 *   holds the host's answered result row.
 * - C4: a card's decision never changes within an epoch.
 * - C5: a reply from an earlier watch or epoch changes no status.
 * - C7: after a retryable reply the card is open with a note when nothing
 *   else holds it; the next click with the same body sends the same answer
 *   id after a same-id failure, a new one after a refusal.
 * - C8: "Stop for now" stops the turn iff its reply was a decline the host
 *   applied while the watch was still the one shown.
 * - C9: the window's card state is bounded by the cards drawn plus calls
 *   out, and empty after a reset.
 * - C10: quiescence: the host goes silent (no frame of its own; the only
 *   ones are the reads main asked for). With nothing in flight, main's
 *   settling empty, the outbox readable with no live entry for `d`, the
 *   host's last state listing `d` open, its row held, the connection ready
 *   and the window's channel drained, the window shows `d` open.
 * - C11: two windows on the same watch generation of main's publications
 *   that last delivered the same `pubSeq` show the same status for every
 *   card neither has an attempt of its own on.
 * - C12: a card's words (`renderer/.../__tests__/cardWords.ts`) name no
 *   control and tell the person to use none, and say what the host or agent
 *   is doing now only when the publication's connection is ready.
 * - C13: a card the host never asked (Claude: the agent's own tool call with
 *   no presentation row) shows the transcript's result exactly when main has
 *   the host's state for this watch and the message drawn above it has its
 *   own result, which it does whenever the
 *   call's result row is among the rows shown; it is never answerable.
 *
 * - T1: with no current state (main has not certified one for this view:
 *   the connection is not ready, the view is paused or unavailable, or the
 *   open reply after a reconnect, reopen, restart or epoch change has not
 *   landed), no card is answerable or claims what the host does now (no
 *   "Asked earlier", "Closed", "Not asked", "Being delivered" or transcript
 *   result), every card's decision state is unknown, nothing is listed as
 *   waiting without a card, and the status line claims no work or wait and
 *   offers no Stop.
 * - T2: under a current state, "Asked earlier" only for a decision it lists
 *   open whose raised row is not held, "Being delivered" only for one it lists
 *   delivering, "Closed" and "Not asked" only for one it does not list ("Not
 *   asked" only when no raised row of it is held), and every decision it lists
 *   open is either drawn or listed as waiting without a card, never both;
 *   no held card says it waits or can be answered unless its decision is
 *   listed open;
 *   nothing delivering or closed is listed so.
 *
 * Main's currency, as `HostConnections` keeps it: a state is current only on
 * a ready connection, a view neither paused nor unavailable, after the open
 * reply of this binding landed (its page; a state frame can follow it in a
 * split reply), with the host's own bootId and epoch. A disconnect, a host
 * restart, an epoch change, a pause, an unavailable session, a reopen of a
 * paused or unavailable view, and a new view after every window let go each
 * drop it, and main's settling with it.
 *
 * Also generated (live check, 2026-12-22, and review round 8): such unasked
 * calls with and without their own result; a session that is running,
 * waiting or idle; a view reopened from the client's cache, with no host
 * state and no pairs until the next state frame; and a provider "Request
 * aborted" row for a question the host keeps open. And (consult 4): open
 * replies held, split (page, then state) and whole; paused and unavailable
 * views reopened by a remount; host restarts; an answer the host ran as a
 * prompt (`decision:<id>`) with the cached range trimmed past the raised and
 * result rows; a delivering decision trimmed off the rows shown. */

import type { HostSessionState, HostTranscriptEntry } from '@nimbalyst/collab-protocol';
import type { InteractiveWidgetHost, WidgetDecisionStatus } from '@nimbalyst/runtime/ui/AgentTranscript/components/CustomToolWidgets/InteractiveWidgetHost';
import { HostProjection } from '../hostProjection';
import { decorateHostTranscript, type HostCardPair, type HostDecisionCard } from '../hostTranscriptView';
import type { HostAnswerOutcome, HostCardsSnapshotPart } from '../../../../renderer/components/UnifiedAI/hostCards';
import { settlingRecord, type HostDecisionSettling } from '../../../../shared/hostDecisionSettling';
import { wordProblems } from '../../../../renderer/components/UnifiedAI/__tests__/cardWords';
import { hostSessionStatus, openWithoutCardText } from '../../../../renderer/components/UnifiedAI/hostSessionStatus';

/** A card's decision as main paired it, or null. */
const pairedId = (c: HostDecisionCard): string | null => c.provenance.kind === 'paired' ? c.provenance.decisionId : null;

export interface ModelWindow {
  /** Delivers a publication made for `watchId`. */
  publish(watchId: string, host: HostCardsSnapshotPart): void;
  /** The view let go of its watch. */
  reset(): void;
  host(): InteractiveWidgetHost;
  status(toolCallId: string): WidgetDecisionStatus | undefined;
  /** A settled Send again / Check status for an answer, started under `watchId` (the strip's retry note). */
  actOutcome(watchId: string, epoch: string | null, result: HostAnswerOutcome): void;
  /** The phase of this window's own attempt on a decision, if any. */
  attempt?(decisionId: string): string | undefined;
  sizes?(): { cards: number; statuses: number; attempts: number; retryIds: number; sending: number };
}

export interface ModelWindowOptions {
  sessionKey: string;
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  stop(): Promise<void>;
  newId(): string;
}

export type WindowFactory = (options: ModelWindowOptions) => ModelWindow;

export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const QUESTION = { questions: [{ header: 'Color', question: 'Red or blue?', options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }], multiSelect: false }] };
const PLAN = { plan: '# Plan\n1. do it', planFilePath: '/srv/app/plan.md' };
const ANSWERED = JSON.stringify({ answers: { 'Red or blue?': 'Blue' }, respondedAt: 1 });

type Kind = 'askUserQuestion' | 'exitPlanMode';
type Truth = 'open' | 'delivering' | 'answered' | 'declined' | 'cancelled' | 'unknown';
interface Raise { epoch: string; decisionId: string; kind: Kind; rawId: string; seq: number }
interface Rev { bootId: string; rev: number }
interface Listed { decisions: Map<string, 'open' | 'delivering'>; rev: Rev }
/**
 * `stale`: resolved or failed, but its removal from the store failed, so it is still on disk.
 * `idle`: pending, and the client is not sending it (a store write after a refusal or before a send failed).
 * `sent`: a send record was written for it.
 */
interface OutboxEntry { id: string; decisionId: string; state: 'pending' | 'needsUser' | 'notConfirmed' | 'refused'; createdAt: number; decline: boolean; message?: string; refusal?: { code: string; message: string }; stale?: boolean; idle?: boolean; sent?: boolean }
interface Delivered {
  epoch: string;
  cards: HostDecisionCard[];
  listed: Listed | null;
  seqs: Set<number>;
  answeredRows: Set<string>;
  outbox: OutboxEntry[] | null;
  settling: Set<string>;
  canSend: boolean;
  ready: boolean;
  pubSeq: number;
  latest: boolean;
  /** Unasked calls (by card id) whose drawn message has its own result (what the person sees above the card). */
  unaskedEnded: Set<string>;
  /** Unasked calls drawn (by card id). */
  unasked: Set<string>;
  /** Main certified a current state for this publication (`listed` is it). */
  current: boolean;
  openWithoutCard: Array<{ decisionId: string; title: string }>;
  host: HostCardsSnapshotPart;
  blocked: 'paused' | 'unavailable' | null;
}
interface Call {
  win: Win; gen: number; watchId: string; epoch: string; toolCallId: string; decisionId: string; answerId: string; body: string; decline: boolean; planCancel: boolean;
  valid: boolean; resolve(value: unknown): void; reject(error: unknown): void; settled: boolean;
  /** Made under an id main had recorded settled: that id's next life. */
  secondLife: boolean;
}
type Item =
  | { type: 'pub'; watchId: string; host: HostCardsSnapshotPart; meta: Omit<Delivered, 'latest'>; pubN: number }
  | { type: 'reply'; call: Call; value?: unknown; error?: unknown }
  | { type: 'act'; watchId: string; epoch: string | null; result: HostAnswerOutcome; afterPubSeq: number };
interface Win {
  name: string;
  adapter: ModelWindow;
  gen: number;
  watchId: string;
  watchN: number;
  channel: Item[];
  delivered: Delivered | null;
  out: Set<Call>;
  /** Decision -> the latest `afterPubSeq` of a reply of this watch for it that speaks for the card until a later publication. */
  fence: Map<string, number>;
  lastRetry: Map<string, { cls: 'sameId' | 'never'; answerId: string; body: string }>;
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

const ACCEPT = (o: { outcome: string; state?: string; byThisAnswer?: boolean }) => o.outcome === 'applied' || (o.outcome === 'appliedUnconfirmed' && o.state !== 'unknown') || (o.outcome === 'answerInFlight' && o.byThisAnswer === true);
const TERMINAL = (o: { outcome: string; state?: string; byThisAnswer?: boolean }) => o.outcome === 'appliedUnknown' || (o.outcome === 'appliedUnconfirmed' && o.state === 'unknown') || o.outcome === 'decisionClosed' || o.outcome === 'decisionNotFound' || (o.outcome === 'answerInFlight' && o.byThisAnswer === false);
const SAME_ID = new Set(['notSent', 'answerRejected:sameId', 'storeFailed:notSaved', 'ipcError']);
const NEVER = new Set(['answerRejected:never', 'refused', 'notAccepted']);
function classOf(value: { outcome: string; retry?: string; disposition?: string } | undefined): string {
  if (!value) return 'ipcError';
  if (value.outcome === 'answerRejected') return `answerRejected:${value.retry}`;
  if (value.outcome === 'storeFailed') return `storeFailed:${value.disposition}`;
  return value.outcome;
}

export const COUNT_KEYS = ['unaskedCalls', 'transcriptShown', 'unaskedHeld', 'wordsChecked', 'cachedReopens', 'abortedOpen', 'noStateShown', 'raisedUnpairedNoState', 'invokes', 'accepted', 'notThisCard', 'open', 'answered', 'held', 'epochs', 'remounts', 'reloads', 'staleReplies', 'retryChecks', 'idChecks', 'stops', 'stopRefusals', 'quiet', 'quietOpen', 'refusedEntries', 'unreadable', 'acts', 'reverts', 'resolutions', 'failures', 'absorbed', 'staleEntries', 'reads', 'refusedReads', 'gaveUp', 'settlingShown', 'disconnects', 'unwatchAll', 'overtaken', 'fenced', 'idle', 'agreed', 'secondLives', 'notCurrentChecked', 'currentChecked', 'askedEarlier', 'closedShown', 'notAskedShown', 'deliveringShown', 'witnessCards', 'openWithoutCardShown', 'deliveringTrimmed', 'answerPromptRows', 'promptOnlyTrims', 'heldOpens', 'splitOpens', 'wholeOpens', 'pausedViews', 'unavailableViews', 'blockedReopens', 'restarts', 'statusLines'] as const;
export type Counts = Record<typeof COUNT_KEYS[number], number>;

export async function runCardsModel(seed: number, steps: number, makeWindow: WindowFactory): Promise<{ failures: string[]; counts: Counts }> {
  const provider = seed % 2 === 0 ? 'openai-codex' : 'claude-code';
  const sessionKey = `host:h:s${seed}`;
  const random = rng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)];
  const failures: string[] = [];
  const counts = Object.fromEntries(COUNT_KEYS.map((k) => [k, 0])) as Counts;
  let clock = 1;
  let epochN = 1;
  let epoch = 'e1';
  let bootId = 'b1';
  let rev = 1;
  let rows: HostTranscriptEntry[] = [];
  let nextSeq = 1;
  let lo = 1;
  let projection = new HostProjection();
  let olderVersion = 0;
  let pairs = new Map<string, HostCardPair>();
  const raises: Raise[] = [];
  const truth = new Map<string, Truth>();
  const deliveringDecline = new Map<string, boolean>();
  /** The state main holds for the view (accepted from a state frame of this binding), current or not. */
  let listed: Listed | null = null;
  /** The open reply of this binding landed (its page) since main last dropped currency. */
  let openCurrent = true;
  /** What of an open reply main is still waiting for: nothing, its state frame (a split reply), or all of it. */
  let pendingOpen: 'none' | 'state' | 'all' = 'none';
  /** The host stopped sending updates for this view, or does not have the session. */
  let blocked: 'paused' | 'unavailable' | null = null;
  /** Answer prompt rows the host wrote (`decision:<id>`), by decision. */
  const answerPrompts = new Map<string, number>();
  let generation = 0;
  let outbox: OutboxEntry[] = [];
  let readable = true;
  /** Main's connection to the host: ready, or reconnecting (answers are saved and wait), or unreachable (nothing can be sent). */
  let conn: 'ready' | 'connecting' | 'unreachable' = 'ready';
  /** Main's settled ids (resolved, or failed for good), oldest first. */
  let settledIds: Array<{ id: string; failed: boolean }> = [];
  const appliedTo = new Map<string, string>();
  let mainDrawn = new Map<string, { decisionId: string | null; rowHeld: boolean }>();
  let mainEpoch: string | null = null;
  const calls: Call[] = [];
  const acts: Array<{ win: Win; gen: number; watchId: string; epoch: string | null; id: string; kind: 'sendAgain' | 'checkStatus' }> = [];
  /** Main's settling records, each with the state read it asked for after the outcome (and the attempts refused so far). */
  const settling = new Map<string, { rec: HostDecisionSettling; attempts: number }>();
  const firstDecision = new Map<string, string>();
  let ids = 0;
  /** Calls the host let through without a decision (Claude only), by epoch and tool use id. */
  const unaskedCalls = new Map<string, { epoch: string; rawId: string; callSeq: number; resultSeq: number | null }>();
  let unaskedN = 0;
  /** The host's session status. */
  let hostStatus: 'running' | 'waiting' | 'idle' = 'waiting';
  /** Main's publication counter (`pubSeq` of the last publication built). */
  let pubN = 0;
  /** Main settled a call or an entry, or changed its settling: it publishes this step. */
  let needPub = false;
  let watchSeq = 0;
  let step = 0;
  const where = () => `seed ${seed} step ${step}`;

  const append = (direction: 'input' | 'output', content: unknown, metadata?: Record<string, unknown>) => {
    rows.push({ seq: nextSeq++, createdAt: clock++, source: provider, direction, content: JSON.stringify(content), ...(metadata ? { metadata } : {}), hidden: false });
  };
  const producer = (at: string, cardId: string): Raise | undefined => {
    if (provider === 'claude-code') return raises.find((r) => r.epoch === at && r.rawId === cardId);
    const parts = cardId.split('|');
    const seq = Number(parts[parts.length - 1]);
    const raw = decodeURIComponent(parts[1] ?? '');
    return raises.find((r) => r.epoch === at && r.seq === seq && r.rawId === raw);
  };
  const setTruth = (d: string, t: Truth) => { truth.set(d, t); };
  // The host gives every state frame it sends the next rev (it reads the state when it sends it).
  const frame = (): Listed => ({ decisions: new Map([...truth].filter(([, t]) => t === 'open' || t === 'delivering') as Array<[string, 'open' | 'delivering']>), rev: { bootId, rev: ++rev } });
  /** Main accepts a state frame only on a ready connection, for a view neither paused nor unavailable. */
  const accepts = () => conn === 'ready' && blocked === null;
  const stateFrame = () => { if (accepts()) listed = frame(); };
  /** Main's certified state: what every claim about now is read from. */
  const certified = (): Listed | null => accepts() && openCurrent ? listed : null;
  /** Main drops currency (`invalidateObservation`): the state, the open's landing, and its settling. */
  const invalidate = () => { listed = null; openCurrent = false; settling.clear(); needPub = true; };
  /** The client opens the session again; its reply lands now (whole or its page only) or at a later step. */
  const startOpen = () => {
    invalidate();
    if (!accepts()) { pendingOpen = 'all'; return; }
    const r = random();
    if (r < 0.3) { pendingOpen = 'all'; counts.heldOpens++; }
    else if (r < 0.6) { openCurrent = true; pendingOpen = 'state'; counts.splitOpens++; }
    else { listed = frame(); openCurrent = true; pendingOpen = 'none'; counts.wholeOpens++; }
  };
  /** What of the open reply is still out lands (the state frame first, then the page, as the client emits them). */
  const finishOpen = () => {
    if (pendingOpen === 'none' || !accepts()) return;
    listed = frame();
    openCurrent = true;
    pendingOpen = 'none';
    needPub = true;
  };
  const MAIN_FAILURES = new Set(['storeFailed', 'notSent', 'notThisCard', 'connectionClosed', 'notAccepted']);
  /**
   * An answer outcome reaching main. Frames the host made after replying can
   * come in the same read and be applied first (sometimes the host reopens
   * the decision then: a delivery that failed). An outcome that says the
   * decision was taken or closed starts main's settling: a record in every
   * publication until the state read it asks for is answered or given up.
   * Returns main's publication count at settlement (the reply's `afterPubSeq`).
   */
  const arrive = (outcome: HostAnswerOutcome): number => {
    const decisionId = outcome.decisionId;
    if (random() < 0.3) {
      if (truth.get(decisionId) === 'delivering' && random() < 0.5) { setTruth(decisionId, 'open'); counts.reverts++; }
      stateFrame();
      counts.absorbed++;
    }
    const rec = settlingRecord(outcome);
    if (rec && accepts()) settling.set(decisionId, { rec, attempts: 0 });
    needPub = true;
    return pubN;
  };
  const closeRow = (d: string, how: Truth) => {
    const raise = raises.find((r) => r.decisionId === d && r.epoch === epoch);
    if (!raise) return;
    const result = raise.kind === 'exitPlanMode'
      ? (how === 'answered' ? (random() < 0.5 ? 'Plan approved' : 'Plan denied: handle the missing error case')
        : how === 'declined' ? 'Plan approval cancelled: The person declined to answer'
          : how === 'cancelled' ? 'Plan approval cancelled: Cancelled' : JSON.stringify({ outcome: how, reason: null }))
      : (how === 'answered' ? ANSWERED
        : how === 'declined' || how === 'cancelled' ? JSON.stringify({ cancelled: true, outcome: how, reason: how === 'declined' ? 'The person declined to answer' : 'Cancelled' })
          : JSON.stringify({ outcome: how, reason: null }));
    const answered = how === 'answered';
    append('output', { type: 'nimbalyst_tool_result', tool_use_id: raise.rawId, result, is_error: !answered }, { decisionId: d, kind: raise.kind });
    // The host ran the answer as a prompt of its own (`decision:<id>`), after the result row.
    if (answered && random() < 0.5) {
      answerPrompts.set(d, nextSeq);
      append('input', { prompt: 'Blue' }, { promptId: `decision:${d}` });
      counts.answerPromptRows++;
    }
  };
  /** An entry settles: resolved, or failed for good. Its removal from the store can fail, leaving it on disk. */
  const settleEntry = (id: string, outcome: HostAnswerOutcome, failed: boolean): number => {
    const left = outbox.find((e) => e.id === id);
    if (left && random() < 0.15) { left.stale = true; left.idle = false; counts.staleEntries++; }
    else outbox = outbox.filter((e) => e.id !== id);
    settledIds.push({ id, failed });
    if (failed) counts.failures++; else counts.resolutions++;
    const after = arrive(outcome);
    // The client settles a call waiting on this entry with the same outcome.
    for (const c of calls) if (!c.settled && c.answerId === id) settleCall(c, outcome, undefined, after);
    return after;
  };
  const hostTakes = (id: string, d: string, decline: boolean): HostAnswerOutcome => {
    const t = truth.get(d);
    const ids2 = { decisionId: d, answerId: id };
    const prior = appliedTo.get(id);
    if (prior !== undefined) {
      if (prior !== d) failures.push(`C1 ${where()}: answer ${id} applied to ${prior} and ${d}`);
      return { ...ids2, outcome: 'applied', state: decline ? 'declined' : 'answered', duplicate: true };
    }
    if (t === 'open') {
      setTruth(d, 'delivering');
      deliveringDecline.set(d, decline);
      appliedTo.set(id, d);
      counts.accepted++;
      return { ...ids2, outcome: 'applied', state: decline ? 'declined' : 'answered', duplicate: false };
    }
    if (t === 'delivering') return { ...ids2, outcome: 'answerInFlight', byThisAnswer: false };
    if (t === undefined) return { ...ids2, outcome: 'decisionNotFound' };
    return { ...ids2, outcome: 'decisionClosed', state: t };
  };
  /** Main answers a call: the outcome or its own failure, stamped with its publication count at settlement; it then publishes. */
  const settleCall = (c: Call, value: unknown, error?: unknown, after?: number) => {
    if (c.settled) return;
    c.settled = true;
    const i = calls.indexOf(c);
    if (i >= 0) calls.splice(i, 1);
    const o = value as { outcome?: string } | undefined;
    const isOutcome = !!o && typeof o.outcome === 'string' && !MAIN_FAILURES.has(o.outcome);
    let at = after;
    if (at === undefined) {
      if (isOutcome) at = arrive(value as HostAnswerOutcome);
      else { needPub = true; at = pubN; }
    }
    // A reloaded window's renderer is gone: its replies go nowhere.
    if (c.win.gen !== c.gen) return;
    c.win.channel.push(error !== undefined ? { type: 'reply', call: c, error } : { type: 'reply', call: c, value: { ...(value as object), afterPubSeq: at } });
  };

  function newWin(name: string): Win {
    const win = { name, gen: 0, watchId: '', watchN: 0, channel: [], delivered: null, out: new Set(), fence: new Map(), lastRetry: new Map() } as unknown as Win;
    makeAdapter(win);
    newWatch(win);
    return win;
  }
  function makeAdapter(win: Win) {
    const gen = win.gen;
    win.adapter = makeWindow({
      sessionKey,
      newId: () => `a${seed}-${++ids}`,
      stop: async () => { if (win.gen === gen) stopCalls.push(win); },
      invoke: (_channel, _key, raw) => new Promise((res, rej) => {
        const input = raw as { decisionId: string; answerId: string; answer: { type: string }; card: { toolCallId: string; epoch: string } };
        counts.invokes++;
        const made = producer(input.card.epoch, input.card.toolCallId);
        if (made?.decisionId !== input.decisionId) failures.push(`C1 ${where()}: click on ${input.card.toolCallId} reached ${input.decisionId}, its row raised ${made?.decisionId}`);
        const drawn = mainDrawn.get(input.card.toolCallId);
        const valid = mainEpoch === input.card.epoch && drawn?.decisionId === input.decisionId && !!drawn.rowHeld;
        const body = JSON.stringify(input.answer);
        const decline = input.answer.type === 'decline';
        // Main forgets what it retained for the id before it calls the client: a new call is that id's new life.
        const secondLife = valid && settledIds.some((r) => r.id === input.answerId);
        if (valid) settledIds = settledIds.filter((r) => r.id !== input.answerId);
        const c: Call = { win, gen, watchId: win.watchId, epoch: input.card.epoch, toolCallId: input.card.toolCallId, decisionId: input.decisionId, answerId: input.answerId, body, decline, planCancel: decline && made?.kind === 'exitPlanMode', valid, resolve: res, reject: rej, settled: false, secondLife };
        // C7: id discipline after a retryable failure.
        const last = win.lastRetry.get(input.decisionId);
        if (last && last.body === body) {
          counts.idChecks++;
          if (last.cls === 'sameId' && last.answerId !== input.answerId) failures.push(`C7 ${where()}: ${win.name} retried ${input.decisionId} after a same-id failure with ${input.answerId}, not ${last.answerId}`);
          if (last.cls === 'never' && last.answerId === input.answerId) failures.push(`C7 ${where()}: ${win.name} retried ${input.decisionId} after a refusal with the refused id ${input.answerId}`);
        }
        win.lastRetry.delete(input.decisionId);
        win.out.add(c);
        calls.push(c);
      }),
    });
  }
  function newWatch(win: Win) {
    win.watchId = `w${++watchSeq}`;
    win.watchN = pubN;
    win.delivered = null;
    win.fence.clear();
    win.lastRetry.clear();
    for (const c of win.out) win.out.delete(c);
  }
  const stopCalls: Win[] = [];

  /** After a retryable failure the person usually answers the same again. */
  const sameAgain = (win: Win, decisionId: string | null): string | undefined => {
    const last = decisionId ? win.lastRetry.get(decisionId) : undefined;
    if (!last || random() < 0.3) return undefined;
    const body = JSON.parse(last.body) as { type: string; value?: { answers?: Record<string, string> } };
    return body.value?.answers?.['Red or blue?'];
  };

  const windows = [newWin('A'), newWin('B')];
  append('input', { prompt: `start ${epoch}` });

  function statusesOf(win: Win): string {
    if (!win.delivered) return '';
    return win.delivered.cards.map((c) => `${c.toolCallId}=${JSON.stringify(win.adapter.status(c.toolCallId) ?? null)}`).join(',');
  }

  /** The model's own record of an entry at a publication: on disk, waiting, and not settled. */
  const liveFor = (e: OutboxEntry, d: string) => e.decisionId === d && e.state !== 'refused' && !e.stale;

  /** Whether the shown publication holds `d` for a reason other than this window's own record. */
  const heldByPublication = (pub: Delivered, d: string): boolean =>
    !pub.canSend || pub.outbox === null || pub.settling.has(d) || pub.outbox.some((e) => liveFor(e, d));

  async function deliver(win: Win, n: number) {
    for (let i = 0; i < n && win.channel.length > 0; i++) {
      let at = 0;
      // A reply can overtake publications main made before it (it travels on its own IPC path).
      if (win.channel[0].type === 'pub' && random() < 0.5) {
        const j = win.channel.findIndex((x) => x.type !== 'pub');
        if (j > 0) { at = j; counts.overtaken++; }
      }
      const item = win.channel.splice(at, 1)[0];
      if (item.type === 'pub') {
        // The listener drops a publication for a watch this window no longer has.
        if (item.watchId !== win.watchId) continue;
        win.adapter.publish(item.watchId, item.host);
        win.delivered = { ...item.meta, latest: item.pubN === pubN };
        for (const [d, after] of [...win.fence]) if (item.meta.pubSeq > after) win.fence.delete(d);
        for (const c of item.meta.cards) {
          const id = pairedId(c);
          if (id && (c.decisionState === 'notListed' || c.decisionState === 'delivering')) win.lastRetry.delete(id);
        }
        // What a window keeps is bounded by the cards drawn: a decision whose card is not drawn is forgotten.
        const drawnNow = new Set(item.meta.cards.map(pairedId).filter((x): x is string => !!x));
        for (const d of [...win.fence.keys()]) if (!drawnNow.has(d)) win.fence.delete(d);
        for (const d of [...win.lastRetry.keys()]) if (!drawnNow.has(d)) win.lastRetry.delete(d);
        await settle();
        // C9, right after a publication: bounded by the cards it draws plus calls out.
        const sizes = win.adapter.sizes?.();
        if (sizes && (sizes.statuses !== sizes.cards || sizes.cards !== item.meta.cards.length || sizes.attempts > sizes.cards + sizes.sending || sizes.retryIds > sizes.cards)) {
          failures.push(`C9 ${where()}: ${win.name} ${JSON.stringify(sizes)} for ${item.meta.cards.length} cards`);
        }
        continue;
      }
      if (item.type === 'act') {
        win.adapter.actOutcome(item.watchId, item.epoch, item.result);
        if (item.watchId === win.watchId) win.lastRetry.delete(item.result.decisionId);
        await settle();
        continue;
      }
      // A reply.
      const c = item.call;
      const stale = c.watchId !== win.watchId || c.epoch !== win.delivered?.epoch;
      const before = statusesOf(win);
      const stopsBefore = stopCalls.length;
      win.out.delete(c);
      if (item.error !== undefined) c.reject(item.error); else c.resolve(item.value);
      await settle();
      await settle();
      const value = item.value as { outcome: string; state?: string; retry?: string; disposition?: string; afterPubSeq?: number } | undefined;
      if (stale) {
        counts.staleReplies++;
        const after = statusesOf(win);
        if (after !== before) failures.push(`C5 ${where()}: ${win.name} reply from watch ${c.watchId} epoch ${c.epoch} changed ${before} to ${after}`);
      }
      if (c.planCancel) {
        const stopped = stopCalls.length > stopsBefore;
        const should = !!value && (value.outcome === 'applied' || value.outcome === 'appliedUnconfirmed') && value.state === 'declined' && !stale;
        if (stopped) counts.stops++; else counts.stopRefusals++;
        if (stopped !== should) failures.push(`C8 ${where()}: ${win.name} Stop for now got ${JSON.stringify(value ?? 'error')} (stale ${stale}); stop called ${stopped}`);
      }
      if (stale) continue;
      const cls = classOf(value);
      if (SAME_ID.has(cls) || NEVER.has(cls)) {
        win.lastRetry.set(c.decisionId, { cls: SAME_ID.has(cls) ? 'sameId' : 'never', answerId: c.answerId, body: c.body });
        // C7: open with a note when nothing else holds it.
        const pub = win.delivered;
        const card = pub?.cards.find((x) => x.toolCallId === c.toolCallId);
        const made = card ? producer(pub!.epoch, card.toolCallId) : undefined;
        const fenced = win.fence.has(c.decisionId) && win.fence.get(c.decisionId)! >= (pub?.pubSeq ?? 0);
        if (pub && card && made && pub.listed?.decisions.get(made.decisionId) === 'open' && pub.seqs.has(made.seq) && !heldByPublication(pub, made.decisionId)
          && !fenced && ![...win.out].some((o) => o.decisionId === made.decisionId)) {
          counts.retryChecks++;
          const s = win.adapter.status(card.toolCallId);
          if (s?.phase !== 'open' || !s.note) failures.push(`C7 ${where()}: ${win.name} after ${cls} ${card.toolCallId} shows ${JSON.stringify(s)}`);
        }
      } else if (value && typeof value.afterPubSeq === 'number') {
        // The reply speaks for the card until a publication built after it.
        win.fence.set(c.decisionId, Math.max(win.fence.get(c.decisionId) ?? -1, value.afterPubSeq));
        if ((win.delivered?.pubSeq ?? 0) <= value.afterPubSeq) counts.fenced++;
      }
    }
  }

  function checkWindow(win: Win, quiet: boolean) {
    const pub = win.delivered;
    if (!pub) return;
    for (const card of pub.cards) {
      const status = win.adapter.status(card.toolCallId);
      const made = producer(pub.epoch, card.toolCallId);
      const d = made?.decisionId;
      if (status?.phase === 'held') {
        counts.held++;
        if (d && pub.settling.has(d)) counts.settlingShown++;
      }
      if (status?.phase === 'open') {
        counts.open++;
        const reasons: string[] = [];
        if (!pub.canSend) reasons.push('connection cannot send');
        if (!pub.current) reasons.push('no current state');
        if (!made || pub.listed?.decisions.get(made.decisionId) !== 'open') reasons.push(`listed ${d ? pub.listed?.decisions.get(d) : 'no row'}`);
        if (!made || !pub.seqs.has(made.seq)) reasons.push('row not held');
        if (pub.outbox === null) reasons.push('outbox unreadable');
        else if (d && pub.outbox.some((e) => liveFor(e, d))) reasons.push('live entry');
        if (d && pub.settling.has(d)) reasons.push('main settling');
        if (d && [...win.out].some((c) => c.decisionId === d)) reasons.push('own call out');
        if (d && win.fence.has(d) && win.fence.get(d)! >= pub.pubSeq) reasons.push(`reply at ${win.fence.get(d)} newer than publication ${pub.pubSeq}`);
        if (reasons.length > 0) failures.push(`C2 ${where()}: ${win.name} ${card.toolCallId} shows Submit; ${reasons.join('; ')}`);
      }
      // C12: no control named, no imperative, and what the host does now only on a ready connection.
      if (status?.phase === 'held' || status?.phase === 'open') {
        counts.wordsChecked++;
        const words = status.phase === 'held' ? { title: status.title, text: status.text } : { text: status.note ?? '' };
        for (const problem of wordProblems(words, pub.current)) failures.push(`C12 ${where()}: ${win.name} ${card.toolCallId} ${problem}`);
      }
      if (!pub.listed && status?.phase === 'held') counts.noStateShown++;
      // The reviewer's G28 shape: a call the host raised, drawn with no pair (its raised row not held) and no host state.
      if (made && !pairedId(card) && !pub.listed) counts.raisedUnpairedNoState++;
      if (card.provenance.kind === 'hostWitness') counts.witnessCards++;
      const title = status?.phase === 'held' ? status.title : null;
      // The closed-history row (the decision is not listed, its close not in the rows held); a "Closed" read from
      // the result row, a settling record or this window's own reply reports an outcome, not the host's state now.
      const closedHistory = status?.phase === 'held' && status.title === 'Closed' && /how it closed is not in the messages loaded here/.test(status.text);
      if (!pub.current) {
        // T1: nothing about now without a current state.
        counts.notCurrentChecked++;
        const bad: string[] = [];
        if (status?.phase === 'open') bad.push('answerable');
        if (status?.phase === 'transcript') bad.push('shows the transcript result');
        if (title === 'Asked earlier' || closedHistory || title === 'Not asked' || title === 'Being delivered') bad.push(`reads "${title}"`);
        if (card.decisionState !== 'unknown') bad.push(`main drew decision state ${card.decisionState}`);
        if (bad.length > 0) failures.push(`T1 ${where()}: ${win.name} ${card.toolCallId} with no current state (${pub.blocked ?? (pub.ready ? 'open not landed' : 'not ready')}): ${bad.join('; ')} ${JSON.stringify(status)}`);
      } else {
        // T2: each claim against the state main certified and the rows it holds.
        counts.currentChecked++;
        const at = d ? pub.listed!.decisions.get(d) : undefined;
        const rowHeld = !!made && pub.seqs.has(made.seq);
        const bad: string[] = [];
        if (title === 'Asked earlier') { counts.askedEarlier++; if (at !== 'open' || rowHeld) bad.push(`"Asked earlier" for listed ${at ?? 'none'}, raised row held ${rowHeld}`); }
        if (title === 'Being delivered') { counts.deliveringShown++; if (at !== 'delivering') bad.push(`"Being delivered" for listed ${at ?? 'none'}`); }
        if (closedHistory) { counts.closedShown++; if (at !== undefined) bad.push(`"Closed" for listed ${at}`); }
        if (title === 'Not asked') { counts.notAskedShown++; if (at !== undefined || rowHeld) bad.push(`"Not asked" for listed ${at ?? 'none'}, raised row held ${rowHeld}`); }
        if (title === 'Status unknown') bad.push('"Status unknown" under a current state');
        // Any held card that says it waits or can be answered: only for a decision listed open.
        if (status?.phase === 'held' && /can be answered|is waiting on/.test(status.text) && at !== 'open') bad.push(`says it waits for listed ${at ?? 'none'}: ${status.text}`);
        if (bad.length > 0) failures.push(`T2 ${where()}: ${win.name} ${card.toolCallId} (${d ?? 'unasked'}): ${bad.join('; ')}; drawn ${JSON.stringify({ provenance: card.provenance, decisionState: card.decisionState, closedBy: card.closedBy })}; shows ${JSON.stringify(status)}`);
      }
      // C13: an unasked call shows the transcript exactly when its own result is shown, and is never answerable.
      if (pub.unasked.has(card.toolCallId)) {
        // Under host authority: only with the host's state for this watch, and the call's own result drawn.
        const ended = pub.unaskedEnded.has(card.toolCallId) && pub.listed !== null;
        if (ended) counts.transcriptShown++;
        else counts.unaskedHeld++;
        if ((status?.phase === 'transcript') !== ended || status?.phase === 'open' || status?.phase === 'answered') {
          failures.push(`C13 ${where()}: ${win.name} unasked ${card.toolCallId} (result shown ${ended}) shows ${JSON.stringify(status)}`);
        }
      } else if (status?.phase === 'transcript') failures.push(`C13 ${where()}: ${win.name} ${card.toolCallId} raised by the host shows the transcript`);
      if (status?.phase === 'answered') {
        counts.answered++;
        const ok = made && !pub.listed?.decisions.has(made.decisionId) && pub.answeredRows.has(made.decisionId);
        if (!ok) failures.push(`C3 ${where()}: ${win.name} ${card.toolCallId} reads answered; listed ${d ? pub.listed?.decisions.get(d) : 'no row'}, answered row ${d ? pub.answeredRows.has(d) : false}`);
      }
      if (quiet && made && pub.latest && win.channel.length === 0) {
        const q = made.decisionId;
        // A settled entry still on disk is not live.
        const live = outbox.some((e) => e.decisionId === q && e.state !== 'refused' && !e.stale);
        if (truth.get(q) === 'open' && readable && conn === 'ready' && settling.size === 0 && !live && pub.seqs.has(made.seq) && pub.listed?.decisions.get(q) === 'open' && calls.length === 0 && acts.length === 0) {
          counts.quiet++;
          if (status?.phase === 'open') counts.quietOpen++;
          else failures.push(`C10 ${where()}: ${win.name} ${card.toolCallId} (${q}) is open on the host with nothing in flight, but shows ${JSON.stringify(status)}`);
        }
      }
    }
    // T1 and T2 for the session: the status line and what is listed as waiting without a card.
    const line = hostSessionStatus({ connection: pub.host.connection, label: 'lab', sessionStatus: pub.host.state?.status ?? null, ...(pub.blocked === 'paused' ? { paused: 'evicted' as const } : {}), ...(pub.blocked === 'unavailable' ? { unavailable: 'gone' } : {}) });
    counts.statusLines++;
    const waiting = pub.openWithoutCard.map((x) => x.decisionId);
    if (!pub.current) {
      const bad: string[] = [];
      if (pub.host.state !== null) bad.push(`session status ${pub.host.state.status}`);
      if (line.canStop) bad.push('Stop offered');
      if (line.tone === 'working' || line.tone === 'waiting') bad.push(`status line "${line.text}"`);
      if (waiting.length > 0) bad.push(`waiting without a card: ${waiting.join(', ')}`);
      if (bad.length > 0) failures.push(`T1 ${where()}: ${win.name} with no current state: ${bad.join('; ')}`);
    } else {
      if (waiting.length > 0) {
        counts.openWithoutCardShown++;
        for (const problem of wordProblems({ text: openWithoutCardText(pub.openWithoutCard.map((x) => x.title)) }, true)) failures.push(`C12 ${where()}: ${win.name} waiting without a card: ${problem}`);
      }
      const drawn = new Set<string>();
      for (const c of pub.cards) {
        const id = pairedId(c) ?? (pub.listed!.decisions.has(c.toolCallId) ? c.toolCallId : null);
        if (id) drawn.add(id);
      }
      const bad: string[] = [];
      for (const x of waiting) {
        const at = pub.listed!.decisions.get(x);
        if (at !== 'open') bad.push(`${x} listed waiting without a card is ${at ?? 'not listed'}`);
        if (drawn.has(x)) bad.push(`${x} listed waiting without a card is drawn`);
      }
      for (const [x, at] of pub.listed!.decisions) {
        if (at === 'open' && !drawn.has(x) && !waiting.includes(x)) bad.push(`${x} open on the host is neither drawn nor listed waiting`);
        if (at === 'delivering' && !drawn.has(x)) counts.deliveringTrimmed++;
      }
      if (new Set(waiting).size !== waiting.length) bad.push(`listed twice: ${waiting.join(', ')}`);
      if (bad.length > 0) failures.push(`T2 ${where()}: ${win.name}: ${bad.join('; ')}`);
    }
  }

  /** C11: two windows holding the same publication show the same, except where one has an attempt of its own. */
  function checkAgreement() {
    const [a, b] = windows;
    if (!a.delivered || !b.delivered || a.delivered.pubSeq !== b.delivered.pubSeq || !a.adapter.attempt || !b.adapter.attempt) return;
    for (const card of a.delivered.cards) {
      const id = pairedId(card);
      if (id && (a.adapter.attempt(id) || b.adapter.attempt(id))) continue;
      const sa = JSON.stringify(a.adapter.status(card.toolCallId) ?? null);
      const sb = JSON.stringify(b.adapter.status(card.toolCallId) ?? null);
      counts.agreed++;
      if (sa !== sb) failures.push(`C11 ${where()}: at pubSeq ${a.delivered.pubSeq} ${card.toolCallId} shows ${sa} in A and ${sb} in B`);
    }
  }

  function publishAll() {
    const shownRows = rows.filter((r) => r.seq >= lo);
    return projection.project({ key: sessionKey, provider, epoch, rows: shownRows, olderVersion }).then((messages) => {
      // Main numbers a publication after its awaited projection, and reads its state from there on.
      const pubSeq = ++pubN;
      const current = certified();
      const hostState: HostSessionState | null = current ? {
        sessionId: 's', epoch, bootId: current.rev.bootId, rev: current.rev.rev, status: hostStatus, turn: null, queue: [], queueTotal: 0, lastTurn: null, headSeq: 0,
        decisions: [...current.decisions].map(([decisionId, s]) => ({ decisionId, kind: raises.find((r) => r.decisionId === decisionId)!.kind, title: 'Color', promptId: 'p1', state: s, openedAt: 1, bodyBytes: 10, renderable: true, declineAvailable: true })),
      } : null;
      const view = decorateHostTranscript(messages, shownRows, hostState, pairs);
      mainDrawn = new Map(view.decisionCards.map((c) => [c.toolCallId, c.provenance.kind === 'paired' ? { decisionId: c.provenance.decisionId, rowHeld: c.provenance.raisedRowHeld } : { decisionId: null, rowHeld: false }]));
      mainEpoch = epoch;
      const answeredRows = new Set<string>();
      for (const r of shownRows) {
        const c = JSON.parse(r.content) as { type?: string; is_error?: boolean };
        if (c.type === 'nimbalyst_tool_result' && c.is_error === false) answeredRows.add(String(r.metadata!.decisionId));
      }
      for (const card of view.decisionCards) {
        const id = pairedId(card);
        if (!id) continue;
        const made = producer(epoch, card.toolCallId);
        if (made?.decisionId !== id) failures.push(`C4 ${where()}: card ${card.toolCallId} paired with ${id}, its row raised ${made?.decisionId}`);
        const key = `${epoch}|${card.toolCallId}`;
        const first = firstDecision.get(key);
        if (first !== undefined && first !== id) failures.push(`C4 ${where()}: card ${card.toolCallId} changed from ${first} to ${id}`);
        firstDecision.set(key, id);
      }
      // Main's bound on settled ids: the newest 50, and every one still on disk.
      const staleIds = new Set(outbox.filter((e) => e.stale).map((e) => e.id));
      const kept = settledIds.filter((r, i) => i >= settledIds.length - 50 || staleIds.has(r.id));
      const connection: HostCardsSnapshotPart['connection'] = conn === 'ready' ? { state: 'ready' } : conn === 'connecting' ? { state: 'connecting', attempt: 1 } : { state: 'unreachable', since: 1 };
      const host: HostCardsSnapshotPart = {
        label: 'lab',
        epoch,
        connection,
        state: current ? { status: hostStatus } : null,
        ...(blocked === 'paused' ? { paused: 'evicted' as const } : {}),
        ...(blocked === 'unavailable' ? { unavailable: 'gone' } : {}),
        decisionCards: view.decisionCards,
        // A settled entry still on disk: the client finished it, and main leaves it out.
        outbox: readable ? outbox.filter((e) => !e.stale).map((e) => ({
          id: e.id, op: 'answerDecision', state: e.state, decisionId: e.decisionId, ...(e.message ? { message: e.message } : {}), ...(e.refusal ? { refusal: e.refusal } : {}), createdAt: e.createdAt,
          // The client sends a pending entry it owns on a ready connection; never a settled one or one it let go of.
          active: conn === 'ready' && e.state === 'pending' && !e.idle,
          wasSent: !!e.sent,
        })) : null,
        ...(readable ? {} : { outboxError: 'client.json is locked' }),
        resolvedIds: kept.filter((r) => !r.failed).map((r) => r.id),
        failedIds: kept.filter((r) => r.failed).map((r) => r.id),
        settling: [...settling.values()].map((x) => x.rec),
        pubSeq,
      };
      const meta = {
        epoch, cards: view.decisionCards, listed: current ? { decisions: new Map(current.decisions), rev: current.rev } : null, seqs: new Set(shownRows.map((r) => r.seq)), answeredRows,
        current: current !== null, openWithoutCard: view.openWithoutCard.map((x) => ({ decisionId: x.decisionId, title: x.title })), host, blocked,
        outbox: readable ? outbox.map((e) => ({ ...e })) : null, settling: new Set(settling.keys()),
        canSend: conn !== 'unreachable', ready: conn === 'ready', pubSeq,
        unasked: new Set(view.decisionCards.filter((c) => unaskedCalls.has(`${epoch}|${c.toolCallId}`)).map((c) => c.toolCallId)),
        unaskedEnded: new Set(view.decisionCards.filter((c) => {
          if (!unaskedCalls.has(`${epoch}|${c.toolCallId}`)) return false;
          const m = view.messages.find((x) => x.toolCall?.providerToolCallId === c.toolCallId);
          return !!m?.toolCall && m.toolCall.result !== undefined && m.toolCall.result !== null && m.toolCall.result !== '';
        }).map((c) => c.toolCallId)),
      };
      // C13, main's half: a call and its own result both among the rows shown draw with that result.
      for (const u of unaskedCalls.values()) {
        if (u.epoch !== epoch || u.resultSeq === null || u.callSeq < lo || u.resultSeq < lo) continue;
        if (!meta.unaskedEnded.has(u.rawId)) failures.push(`C13 ${where()}: unasked ${u.rawId} has its result row ${u.resultSeq} shown but draws without it`);
      }
      for (const win of windows) win.channel.push({ type: 'pub', watchId: win.watchId, host, meta, pubN: pubSeq });
    });
  }

  function hostResolveCall(c: Call) {
    const ids2 = { decisionId: c.decisionId, answerId: c.answerId };
    if (!c.valid) { counts.notThisCard++; settleCall(c, { ...ids2, outcome: 'notThisCard', message: 'This card no longer matches a question the host is asking, so the answer was not sent.' }); return; }
    let existing = outbox.find((e) => e.id === c.answerId);
    // The same id again while its settled entry is still on disk: the client sends that entry again.
    if (existing?.stale) { outbox = outbox.filter((e) => e !== existing); existing = undefined; }
    if (existing) {
      // Joins the waiting entry and settles when it resolves; one the client had let go of, it sends now.
      if (existing.state === 'pending') { existing.idle = false; return; }
      settleCall(c, { ...ids2, outcome: 'storeFailed', disposition: 'unchanged', message: 'Request could not be updated.' });
      return;
    }
    const add = (state: OutboxEntry['state'], extra: Partial<OutboxEntry> = {}) => outbox.push({ id: c.answerId, decisionId: c.decisionId, state, createdAt: clock++, decline: c.decline, ...extra });
    if (conn === 'unreachable') { settleCall(c, { ...ids2, outcome: 'notSent', message: 'lab is not reachable' }); return; }
    if (conn === 'connecting') { add('pending'); settleCall(c, { ...ids2, outcome: 'connectionClosed', message: 'The connection closed before the host answered.' }); return; }
    // The host's word on a call: the client resolves the entry it saved (fails it for a rejection with retry never), main records the id, and the call settles with it.
    const viaEntry = (outcome: HostAnswerOutcome) => {
      add('pending', { sent: true });
      settleEntry(c.answerId, outcome, outcome.outcome === 'answerRejected' && outcome.retry === 'never');
    };
    if (appliedTo.has(c.answerId) || truth.get(c.decisionId) !== 'open') { viaEntry(hostTakes(c.answerId, c.decisionId, c.decline)); return; }
    // A second life is often left waiting (saved and queued, or saved and not being sent), so its card is checked above a live entry under a once-settled id.
    if (c.secondLife && random() < 0.6) {
      counts.secondLives++;
      const idle = random() < 0.5;
      add('pending', idle ? { idle: true } : {});
      settleCall(c, { ...ids2, outcome: 'storeFailed', disposition: 'queued', message: 'Request is saved and queued.' });
      return;
    }
    const r = random();
    if (r < 0.30) viaEntry(hostTakes(c.answerId, c.decisionId, c.decline));
    else if (r < 0.40) { add('pending'); counts.accepted++; settleCall(c, { ...ids2, outcome: 'storeFailed', disposition: 'queued', message: 'Request is saved and queued.' }); }
    // A save whose send record could not be written: pending, and the client is not sending it.
    else if (r < 0.44) { add('pending', { idle: true }); counts.idle++; settleCall(c, { ...ids2, outcome: 'storeFailed', disposition: 'queued', message: 'Request is saved and queued.' }); }
    else if (r < 0.48) { add('pending', { sent: true }); settleCall(c, { ...ids2, outcome: 'connectionClosed', message: 'The connection closed before the host answered.' }); }
    else if (r < 0.52) { add('notConfirmed', { message: 'Not confirmed by lab.', sent: true }); settleCall(c, { ...ids2, outcome: 'notConfirmed', message: 'Not confirmed by lab.' }); }
    else if (r < 0.58) { if (random() < 0.5) add('pending', { idle: random() < 0.5 }); settleCall(c, { ...ids2, outcome: 'storeFailed', disposition: 'unverified', message: 'Could not confirm.' }); }
    else if (r < 0.63) settleCall(c, { ...ids2, outcome: 'storeFailed', disposition: 'notSaved', message: 'Not saved.' });
    else if (r < 0.69) settleCall(c, { ...ids2, outcome: 'notSent', message: 'lab is not reachable' });
    else if (r < 0.74) viaEntry({ ...ids2, outcome: 'answerRejected', detail: 'hostStorageFailed', retry: 'sameId' });
    else if (r < 0.79) viaEntry({ ...ids2, outcome: 'answerRejected', detail: 'promptIdTaken', retry: 'never' });
    else if (r < 0.82) settleCall(c, { ...ids2, outcome: 'notAccepted', message: 'The host did not accept this answer.' });
    else if (r < 0.86) settleCall(c, undefined, new Error('ipc failed'));
    else if (r < 0.90) {
      appliedTo.set(c.answerId, c.decisionId);
      setTruth(c.decisionId, 'unknown');
      closeRow(c.decisionId, 'unknown');
      settleCall(c, { ...ids2, outcome: 'appliedUnknown', duplicate: false });
    } else {
      const refusal = { code: 'providerNotSignedIn', message: 'Claude is not signed in on lab' };
      add('refused', { refusal, message: refusal.message, sent: true });
      counts.refusedEntries++;
      settleCall(c, { ...ids2, outcome: 'refused', refusal });
    }
  }

  /** The client sends a pending entry (or Send again / Check status's read): the host's outcome, and the entry settles. */
  function backgroundEntry(e: OutboxEntry, act?: { win: Win; gen: number; watchId: string; epoch: string | null }) {
    const r = random();
    const ids2 = { decisionId: e.decisionId, answerId: e.id };
    const t = truth.get(e.decisionId);
    e.sent = true;
    let outcome: HostAnswerOutcome;
    if (t === 'open' && r < 0.15) outcome = { ...ids2, outcome: 'answerRejected', detail: 'hostStorageFailed', retry: 'sameId' };
    else if (t === 'open' && r < 0.25) outcome = { ...ids2, outcome: 'answerRejected', detail: 'promptIdTaken', retry: 'never' };
    else outcome = hostTakes(e.id, e.decisionId, e.decline);
    // A rejection with retry never fails the entry for good (the client's outboxFailed).
    const failed = outcome.outcome === 'answerRejected' && outcome.retry === 'never';
    const after = settleEntry(e.id, outcome, failed);
    if (act && act.win.gen === act.gen) act.win.channel.push({ type: 'act', watchId: act.watchId, epoch: act.epoch, result: outcome, afterPubSeq: after });
  }

  /**
   * Main's state reads after outcomes: each is answered (a new frame) or
   * refused; main gives up after three refused attempts, or at once on a
   * refusal that says never. With `all`, every read runs to its end.
   */
  function answerReads(all: boolean) {
    for (const [d, s] of [...settling]) {
      if (!all && random() >= 0.5) continue;
      for (;;) {
        if (random() < 0.25) {
          counts.refusedReads++;
          s.attempts++;
          if (s.attempts >= 3 || random() < 0.2) { settling.delete(d); counts.gaveUp++; needPub = true; break; }
          if (!all) break;
          continue;
        }
        stateFrame();
        settling.delete(d);
        counts.reads++;
        needPub = true;
        break;
      }
    }
  }

  const reconnect = () => {
    conn = 'ready';
    // The client opens every watched session again (its reply may land later or split); its pass sends every pending entry it owns.
    startOpen();
    for (const e of outbox) if (e.state === 'pending' && !e.stale) e.idle = false;
    needPub = true;
  };
  /** A watch on a paused or unavailable view opens it again (`watch`, transition 7). */
  const reopenBlocked = () => {
    if (blocked === null) return;
    blocked = null;
    counts.blockedReopens++;
    startOpen();
  };

  for (step = 0; step < steps; step++) {
    if (accepts()) answerReads(false);
    // The client reconnects by itself, a paused or unavailable view is reopened by a watch, and the rest of an
    // open reply lands, each a few steps later.
    if (conn !== 'ready' && random() < 0.1) reconnect();
    else if (blocked !== null && random() < 0.1) reopenBlocked();
    else if (pendingOpen !== 'none' && random() < 0.35) finishOpen();
    const roll = random();
    const inBand = (from: number, to: number) => roll >= from && roll < to;
    const openNow = [...truth].filter(([, t]) => t === 'open').map(([d]) => d);
    const deliveringNow = [...truth].filter(([, t]) => t === 'delivering').map(([d]) => d);
    const quietStep = step % 40 === 39;
    const sendable = (x: OutboxEntry) => x.state === 'pending' && !x.stale && !x.idle;
    // After a retryable reply the person often answers again soon (steered: otherwise a second life is rarely reached).
    const hasNote = (w: Win) => !!w.delivered?.cards.some((c) => { const st = w.adapter.status(c.toolCallId); return st?.phase === 'open' && !!st.note; });
    const retryNow = !quietStep && windows.some(hasNote) && random() < 0.3;
    if (quietStep) {
      // Quiescence: the connection comes back, everything in flight settles, main's reads end, every window drains.
      if (conn !== 'ready') reconnect();
      reopenBlocked();
      finishOpen();
      for (let guard = 0; guard < 20 && (calls.length > 0 || acts.length > 0); guard++) {
        for (const c of [...calls]) if (!c.settled) hostResolveCall(c);
        for (const e of outbox.filter(sendable)) backgroundEntry(e);
        for (const a of acts.splice(0)) {
          const e = outbox.find((x) => x.id === a.id);
          if (e) { e.state = 'pending'; e.stale = false; e.idle = false; backgroundEntry(e, a); }
        }
      }
      readable = true;
      // The host says nothing unasked from here: the only frames are the reads main asked for.
      answerReads(true);
    } else if (retryNow || inBand(0.555, 0.68)) {
      // The person clicks any drawn card in either window, whatever it shows.
      const win = retryNow ? pick(windows.filter(hasNote)) : pick(windows);
      const pub = win.delivered;
      if (pub && pub.cards.length > 0) {
        // Mostly (90%) a card that is open after a retryable reply, when there is one: the person answers again.
        const noted = pub.cards.filter((c) => { const st = win.adapter.status(c.toolCallId); return st?.phase === 'open' && !!st.note; });
        const card = pick(noted.length > 0 && random() < 0.9 ? noted : pub.cards);
        const h = win.adapter.host();
        const r = random();
        const click = card.kind === 'exitPlanMode'
          ? (r < 0.45 ? h.exitPlanModeApprove(card.toolCallId) : r < 0.7 ? h.exitPlanModeDeny(card.toolCallId, 'no') : h.exitPlanModeCancel(card.toolCallId))
          : (r < 0.8 ? h.askUserQuestionSubmit(card.toolCallId, { 'Red or blue?': sameAgain(win, pairedId(card)) ?? pick(['Red', 'Blue']) }) : h.askUserQuestionCancel(card.toolCallId));
        click.catch(() => {});
        await settle();
      }
    } else if (inBand(0, 0.09) && openNow.length < 3) {
      const kind: Kind = random() < 0.6 ? 'askUserQuestion' : 'exitPlanMode';
      const name = kind === 'askUserQuestion' ? 'AskUserQuestion' : 'ExitPlanMode';
      const input = kind === 'askUserQuestion' ? QUESTION : PLAN;
      generation++;
      let rawId: string;
      let decisionId: string;
      if (provider === 'claude-code') { rawId = `toolu_${seed}_${generation}`; decisionId = rawId; }
      else { rawId = pick(['7', '8']); decisionId = `openai-codex:s${seed}g${generation}:${rawId}`; }
      const sdk = provider === 'claude-code' ? random() : 1;
      if (sdk < 0.4) append('output', { type: 'assistant', message: { id: `msg_${rawId}`, role: 'assistant', content: [{ type: 'tool_use', id: rawId, name, input }] } });
      raises.push({ epoch, decisionId, kind, rawId, seq: nextSeq });
      append('output', { type: 'nimbalyst_tool_use', id: rawId, name, input }, { decisionId, kind });
      if (sdk >= 0.4 && sdk < 0.8) append('output', { type: 'assistant', message: { id: `msg_${rawId}`, role: 'assistant', content: [{ type: 'tool_use', id: rawId, name, input }] } });
      setTruth(decisionId, 'open');
    } else if (inBand(0.09, 0.19)) {
      // The host's session state reaches main.
      if (accepts()) { stateFrame(); hostStatus = pick(['running', 'waiting', 'idle'] as const); }
    } else if (inBand(0.19, 0.22) && openNow.length > 0) {
      // Another device answers.
      const d = pick(openNow);
      setTruth(d, 'delivering');
      deliveringDecline.set(d, random() < 0.3);
    } else if (inBand(0.22, 0.28) && (deliveringNow.length > 0 || openNow.length > 0)) {
      const delivering = deliveringNow.length > 0 && (openNow.length === 0 || random() < 0.8);
      const d = delivering ? pick(deliveringNow) : pick(openNow);
      const how: Truth = delivering ? (deliveringDecline.get(d) ? 'declined' : random() < 0.8 ? 'answered' : 'unknown') : 'cancelled';
      closeRow(d, how);
      if (provider === 'claude-code' && random() < 0.3) {
        const raise = raises.find((x) => x.decisionId === d)!;
        append('output', { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: raise.rawId, content: 'Request aborted', is_error: true }] } });
      }
      setTruth(d, how);
    } else if (inBand(0.28, 0.30) && deliveringNow.length > 0) {
      // A delivering decision whose turn is gone goes back to open.
      setTruth(pick(deliveringNow), 'open');
      counts.reverts++;
    } else if (inBand(0.30, 0.41) && calls.some((c) => !c.settled)) {
      hostResolveCall(pick(calls.filter((c) => !c.settled)));
    } else if (inBand(0.41, 0.46) && conn === 'ready' && outbox.some(sendable)) {
      const e = pick(outbox.filter(sendable));
      const r = random();
      if (r < 0.5) backgroundEntry(e);
      else if (r < 0.6) {
        // A store write after the send fails: the entry stays pending, and the client lets go of it.
        e.idle = true;
        e.sent = true;
        counts.idle++;
      } else {
        // The entry comes to wait for the person, or is refused.
        e.sent = true;
        e.state = r < 0.72 ? 'needsUser' : r < 0.86 ? 'notConfirmed' : 'refused';
        e.message = e.state === 'needsUser' ? 'lab restarted and has no record of this.' : e.state === 'notConfirmed' ? 'Not confirmed by lab.' : 'Claude is not signed in on lab';
        if (e.state === 'refused') { e.refusal = { code: 'providerNotSignedIn', message: 'Claude is not signed in on lab' }; counts.refusedEntries++; }
        const outcome: HostAnswerOutcome = e.state === 'refused'
          ? { decisionId: e.decisionId, answerId: e.id, outcome: 'refused', refusal: e.refusal! }
          : { decisionId: e.decisionId, answerId: e.id, outcome: e.state === 'needsUser' ? 'notRecorded' : 'notConfirmed', message: e.message };
        needPub = true;
        for (const c of [...calls]) if (!c.settled && c.answerId === e.id) settleCall(c, outcome, undefined, pubN);
      }
    } else if (inBand(0.46, 0.51) && outbox.some((e) => (e.state !== 'pending' || e.idle) && !e.stale)) {
      // Send again or Check status from a window's strip.
      const win = pick(windows);
      const e = pick(outbox.filter((x) => (x.state !== 'pending' || x.idle) && !x.stale));
      const kind = e.state === 'refused' || e.state === 'pending' || random() < 0.6 ? 'sendAgain' : 'checkStatus';
      if (kind === 'sendAgain') { e.state = 'pending'; e.idle = false; }
      acts.push({ win, gen: win.gen, watchId: win.watchId, epoch: win.delivered?.epoch ?? null, id: e.id, kind });
      counts.acts++;
    } else if (inBand(0.51, 0.54) && acts.length > 0 && conn === 'ready') {
      const a = acts.splice(Math.floor(random() * acts.length), 1)[0];
      const e = outbox.find((x) => x.id === a.id);
      if (e) e.stale = false;
      if (e && a.kind === 'sendAgain') backgroundEntry(e, a);
      else if (e && a.kind === 'checkStatus') {
        if (appliedTo.has(e.id) || truth.get(e.decisionId) !== 'open') backgroundEntry(e, a);
        else {
          e.state = 'needsUser';
          e.message = 'lab restarted and has no record of this.';
          const result: HostAnswerOutcome = { decisionId: e.decisionId, answerId: e.id, outcome: 'notRecorded', message: e.message };
          const after = arrive(result);
          if (a.win.gen === a.gen) a.win.channel.push({ type: 'act', watchId: a.watchId, epoch: a.epoch, result, afterPubSeq: after });
        }
      }
    } else if (inBand(0.54, 0.555)) {
      // The store cannot be read for a while.
      if (readable) counts.unreadable++;
      readable = false;
      needPub = true;
    } else if (inBand(0.68, 0.71)) {
      lo = Math.min(nextSeq - 1, lo + 1 + Math.floor(random() * 4));
    } else if (inBand(0.71, 0.73)) {
      lo = 1 + Math.floor(random() * (nextSeq - 1));
      olderVersion++;
    } else if (inBand(0.73, 0.74)) {
      projection = new HostProjection();
    } else if (inBand(0.74, 0.75)) {
      counts.epochs++;
      epoch = `e${++epochN}`;
      bootId = `b${epochN}`;
      rev = 1;
      rows = [];
      nextSeq = 1;
      lo = 1;
      truth.clear();
      answerPrompts.clear();
      pairs = new Map();
      append('input', { prompt: `start ${epoch}` });
      // An epoch change drops currency and main's settling (transition 4); the new epoch's page and state follow.
      startOpen();
    } else if (inBand(0.75, 0.78)) {
      // A view of the session is remounted: a new watch; old replies are still on their way.
      const win = pick(windows);
      win.adapter.reset();
      const sizes = win.adapter.sizes?.();
      if (sizes && (sizes.cards || sizes.statuses || sizes.attempts || sizes.retryIds)) failures.push(`C9 ${where()}: ${win.name} after reset ${JSON.stringify(sizes)}`);
      newWatch(win);
      reopenBlocked();
      counts.remounts++;
    } else if (inBand(0.78, 0.79)) {
      // The window reloads: a fresh renderer; its channel is gone.
      const win = pick(windows);
      win.gen++;
      win.channel = [];
      makeAdapter(win);
      newWatch(win);
      reopenBlocked();
      counts.reloads++;
    } else if (inBand(0.79, 0.81)) {
      // Every window lets go of the session (then watches it again): main ends its settling and asks nothing more.
      // Main drops the view; the next watch makes a new one, with nothing held, and opens the session.
      for (const win of windows) { win.adapter.reset(); newWatch(win); }
      blocked = null;
      pairs = new Map();
      projection = new HostProjection();
      startOpen();
      counts.unwatchAll++;
    } else if (inBand(0.81, 0.83)) {
      if (conn === 'ready') {
        // The connection drops: main ends its settling; the client sends nothing until it is back.
        conn = random() < 0.6 ? 'connecting' : 'unreachable';
        invalidate();
        pendingOpen = 'all';
        counts.disconnects++;
      } else reconnect();
    } else if (inBand(0.87, 0.89)) {
      // The view is opened again from the client's cache (every window let go, then watches again): main has
      // no state and no pairs for it until the host's next state frame, and the cached tail may start anywhere.
      for (const win of windows) { win.adapter.reset(); newWatch(win); }
      blocked = null;
      pairs = new Map();
      projection = new HostProjection();
      startOpen();
      if (nextSeq > 2 && random() < 0.6) { lo = 1 + Math.floor(random() * (nextSeq - 1)); olderVersion++; }
      needPub = true;
      counts.cachedReopens++;
    } else if (inBand(0.89, 0.91) && provider === 'claude-code' && openNow.some((d) => raises.find((r) => r.decisionId === d)?.kind === 'askUserQuestion')) {
      // The provider gives up its wait on a question the host keeps open for a later answer: its own error row, no close.
      const d = pick(openNow.filter((x) => raises.find((r) => r.decisionId === x)?.kind === 'askUserQuestion'));
      const raise = raises.find((x) => x.decisionId === d)!;
      append('output', { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: raise.rawId, content: 'Request aborted', is_error: true }] } });
      counts.abortedOpen++;
    } else if (inBand(0.83, 0.87) && provider === 'claude-code') {
      // The agent's own question or plan call that the host never asked (an
      // ExitPlanMode the CLI let through, or one it refused): no presentation
      // row; mostly with the provider's own result row.
      const isPlan = random() < 0.6;
      const rawId = `toolu_${seed}_u${++unaskedN}`;
      const callSeq = nextSeq;
      append('output', { type: 'assistant', message: { id: `msg_${rawId}`, role: 'assistant', content: [{ type: 'tool_use', id: rawId, name: isPlan ? 'ExitPlanMode' : 'AskUserQuestion', input: isPlan ? PLAN : QUESTION }] } });
      let resultSeq: number | null = null;
      if (random() < 0.7) {
        resultSeq = nextSeq;
        const content = isPlan
          ? pick(['User has approved your plan. You can now start coding.', '<tool_use_error>You are not in plan mode. To enter plan mode, call the EnterPlanMode tool first.</tool_use_error>'])
          : 'User has answered your questions: "Red or blue?"="Red". You can now continue.';
        append('input', { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: rawId, content, ...(content.startsWith('<tool_use_error>') ? { is_error: true } : {}) }] } });
      }
      unaskedCalls.set(`${epoch}|${rawId}`, { epoch, rawId, callSeq, resultSeq });
      counts.unaskedCalls++;
    } else if (inBand(0.93, 0.945) && accepts()) {
      // The host stops sending updates for this view, or says it does not have the session (transitions 5, 6).
      blocked = random() < 0.6 ? 'paused' : 'unavailable';
      if (blocked === 'paused') counts.pausedViews++; else counts.unavailableViews++;
      invalidate();
    } else if (inBand(0.945, 0.955) && conn === 'ready') {
      // The host restarts with the same session (transition 3): a new boot, the client opens it again.
      counts.restarts++;
      bootId = `${bootId}r`;
      if (!blocked) startOpen(); else invalidate();
    } else if (inBand(0.955, 0.97) && nextSeq > 2) {
      // The cached range is trimmed past a decision's raised and result rows, keeping its answer prompt,
      // or past a delivering decision's raised row.
      const prompted = [...answerPrompts].filter(([, seq]) => seq >= lo);
      const deliveringRaised = deliveringNow.map((x) => raises.find((r) => r.decisionId === x && r.epoch === epoch)).filter((r): r is Raise => !!r && r.seq >= lo);
      if (prompted.length > 0 && (deliveringRaised.length === 0 || random() < 0.5)) {
        lo = pick(prompted)[1];
        olderVersion++;
        counts.promptOnlyTrims++;
      } else if (deliveringRaised.length > 0) {
        lo = pick(deliveringRaised).seq + 1;
        olderVersion++;
      }
    } else {
      append(random() < 0.5 ? 'input' : 'output', random() < 0.5 ? { prompt: `p${step}` } : { type: 'text', content: `t${step}` });
    }

    if (!readable && random() < 0.3) { readable = true; needPub = true; }
    // Main publishes after everything it settles; otherwise it coalesces, publishing on some steps only.
    if (quietStep || needPub || random() < 0.5) { needPub = false; await publishAll(); }
    for (const win of windows) {
      const n = quietStep ? Infinity : random() < 0.4 ? Infinity : random() < 0.5 ? 1 : 0;
      await deliver(win, n);
    }
    for (const win of windows) checkWindow(win, quietStep);
    checkAgreement();
    if (failures.length > 0) break;
  }
  return { failures, counts };
}
