/**
 * The client side of host session operations: connect, check `hello`, run
 * requests with timeouts, keep an outbox under the resend rule, and keep a
 * cached transcript range current with the `prevSeq` guard.
 *
 * The resend rule is the part that is easy to get backwards. An outbox entry
 * remembers the `bootId` of the connection it was sent on. On a new connection
 * to the SAME boot, it is resent with the same idempotency key and the host's
 * durable dedupe decides. On a connection to a DIFFERENT boot it is never
 * resent: the client asks `getOperationStatus` and, when the host has no
 * record, waits for the user to choose "Send again". A restore or snapshot
 * always implies a restart, so this can never resend automatically into a
 * database that may have lost the record of the original. `stop` and
 * `cancelPrompt` are never resent at all. Answers to decisions follow the same
 * rule: the answer id is minted once, before the first send, and a later boot
 * is asked what became of it.
 *
 * Every repeat is bounded and ends in a visible state: one connect attempt
 * for 30 seconds; reconnect for 30 minutes, counted until a connection has
 * also finished its outbox pass and transcript repair (a route that answers
 * hello and then fails is still failing); same-boot resend on 5 sends; a send
 * whose record could not be written, 3 more tries on its connection; 100
 * unconfirmed entries drained 16 at a time; two catch-up requests at a time
 * over all sessions; a catch-up pull to a fixed head plus 10 pages or 10
 * minutes, then that session is paused. No bound applies to a person
 * answering a decision.
 *
 * Pages and live frames for a session are applied in the frame listener, in
 * pipe order, never in a later continuation: a live frame that arrives right
 * behind a page (both lines in one byte chunk, or a reset to another epoch)
 * finds the range that page installed.
 *
 * How the client stays consistent while many flows interleave:
 *
 * - Every change of state is a synchronous `transition`: client state, the
 *   store, the waiting callers and the outbox send queue reach their new
 *   state first, and the events raised are delivered to listeners only after
 *   it returns. A listener that calls back into the client starts the next
 *   transition; it never sees or interrupts one half done. Transitions wrap
 *   every public method that changes anything, the frame and close
 *   listeners, every timer, connect-attempt settlement, and every
 *   continuation after an await that changes anything. Only reads (`status`,
 *   `range`) and listener registration run outside one.
 * - Every outbox write is one `store.update` that decides from the entry as
 *   stored (never from an entry read earlier), and is stamped after it
 *   commits (`stampEntry`, `settleEntry`); the store has a generation. Apart
 *   from the binding step, each goes through `clientUpdate`, which keeps the
 *   host rule: client.json never holds outbox work for a host other than its
 *   binding, and nothing goes to a host unless the file is bound to it. Every outbox outcome applied after an await (a send's
 *   reply, restart reconciliation, a Check status read) goes through one
 *   check, `commitTarget`: the client is not terminal, the reply arrived while
 *   its connection scope owned the connection (recorded in the frame
 *   listener), and the entry is still the one the work captured. A stale
 *   reply or status read cannot overwrite newer state, and no outbox outcome
 *   is applied after `close()`. Other continuations have their own narrower
 *   checks: a failed Check status read settles only its own waiter, and only
 *   while the client is not terminal; connect and deadline continuations
 *   check the terminal state and their attempt; `request` and
 *   `getOperationStatus` hand the reply to their caller and write nothing;
 *   transcript pages are applied in the frame listener, and catch-up
 *   continuations check the scope and the open token before the next pull.
 * - A send in the outbox queue belongs to one entry life and is retired
 *   inside the transition that settles it. An id is an operation's
 *   idempotency key: repeating the same operation under it joins its entry,
 *   and a different operation under it is refused (`enqueue`).
 * - An entry this client settled (resolved or failed) has one future:
 *   removal (`removalOwed`). If the removal fails, the leftover is never sent,
 *   status-read, joined, reset or handed to the person again, and a new
 *   request under its id replaces it; the removal is retried on one bounded
 *   timer and rides along with the next write that commits.
 * - Whatever a caller reads about the outbox (the entries, `outboxLife`, the
 *   store being readable) is followed by an event when it changes: a
 *   settlement, `outboxNeedsUser`, or `outboxChanged`.
 * - `close()` and an incompatible host set one terminal state, checked first
 *   by every public entry point; the connect attempt and its deadline belong
 *   to the client and end with it.
 * - The client's own sends on a connection (hello, reconciliation, the outbox,
 *   catch-up) go through `sendOnScope`. The public status becomes `ready` only
 *   after entries sent to an earlier boot are reconciled, so no public call
 *   can race that pass.
 *
 * Storage is injected so the desktop, a phone and a test can each persist the
 * route binding, outbox and ranges their own way. A store may keep fewer rows
 * than it was given (the desktop keeps a bounded tail): the client reads what
 * it kept back before showing it, and never derives the cursor or the anchor
 * from the rows. A store write that throws is reported through
 * `onStoreError`; a request whose entry, or whose being sent, could not be
 * recorded is refused and never sent, and any other failed write leaves the
 * stored entry as it was, which the resend rules already treat safely. One store holds one host's
 * data: confirming a replaced host switches to a separate store, and the old
 * host's binding, ranges and outbox stay in the old one.
 */

import {
  HOST_CLIENT_BUSY_RETRY_MS,
  HOST_CLIENT_CATCH_UP_DEADLINE_MS,
  HOST_CLIENT_CATCH_UP_TAIL_PAGES,
  HOST_CLIENT_CONNECT_TIMEOUT_MS,
  HOST_CLIENT_CONTROL_TIMEOUT_MS,
  HOST_CLIENT_MAX_OUTBOX,
  HOST_CLIENT_OUTBOX_CONCURRENCY,
  HOST_CLIENT_MAX_RESEND_CONNECTIONS,
  HOST_CLIENT_PAGE_TIMEOUT_MS,
  HOST_CLIENT_RECONNECT_GIVE_UP_MS,
  HOST_CLIENT_RECONNECT_MAX_MS,
  HOST_CLIENT_RECONNECT_MIN_MS,
  HOST_CLIENT_STATUS_READ_ATTEMPTS,
  HOST_PROTOCOL_MAX,
  HOST_PROTOCOL_MIN,
  RELAY_CATCH_UP_CONCURRENCY,
  type HostAnswerDecisionRequest,
  type HostAnswerDecisionResult,
  type HostAnswerOperationStatus,
  type HostCapability,
  type HostClientRenders,
  type HostClosedDecisionState,
  type HostCreateSessionRequest,
  type HostCreateSessionResult,
  type HostDevicesChangedFrame,
  type HostError,
  type HostFrame,
  type HostHelloRequest,
  type HostHelloResult,
  type HostLiveFrame,
  type HostOperationRef,
  type HostOperationStatus,
  type HostPageFrame,
  type HostPromptOptions,
  type HostSessionState,
  type HostSubmitPromptRequest,
  type HostSubmitPromptResult,
  type HostTranscriptEntry,
  type HostUnavailableFrame,
} from '@nimbalyst/collab-protocol';
import type { ClientFramingFailure, HostPipe, HostRouteFailure, PipeCloseReason } from './pipe';

export interface RouteBinding {
  hostId: string;
  hostName: string;
  epoch: string;
  bootId: string;
  protocol: number;
}

export type OutboxOp = 'createSession' | 'submitPrompt' | 'answerDecision';

/** `HostClient.outboxLife`: what the client knows of an outbox entry's current life. */
export type HostOutboxLife = 'active' | 'removalOwed' | 'idle';

/**
 * A settled entry whose removal from the store failed is removed again on a
 * timer this many times, this far apart, before it waits for the next write
 * that commits (any outbox write or binding drops it in the same commit).
 */
export const HOST_CLIENT_REMOVAL_RETRY_ATTEMPTS = 3;
export const HOST_CLIENT_REMOVAL_RETRY_MS = 1_500;

/**
 * An entry whose send record could not be written (so it was not sent) is
 * tried again on the same connection this many times, this far apart, before
 * it waits for Send again or the next connection's pass.
 */
export const HOST_CLIENT_SEND_RETRY_ATTEMPTS = 3;
export const HOST_CLIENT_SEND_RETRY_MS = 1_000;

/**
 * `nudge()` on a ready connection asks the host one cheap question. After a
 * sleep ssh can take up to 45 s to notice a dead peer; a probe that times out
 * closes the pipe through the request-timeout path, so the connection is
 * reported dropped and the reconnect starts. It times out once no frame of any
 * kind has arrived for this long, and at `HOST_CLIENT_CONTROL_TIMEOUT_MS`
 * whatever arrives: on a slow link the reply waits behind the frames already
 * on their way.
 */
export const HOST_CLIENT_PROBE_TIMEOUT_MS = 10_000;

export interface OutboxEntry {
  /** The idempotency key: `promptId` for a submit, `requestId` for a create, `answerId` for an answer. */
  id: string;
  op: OutboxOp;
  /** The request without `reqId` or `epoch`; both are per connection. */
  request:
    | Omit<HostSubmitPromptRequest, 'reqId' | 'epoch'>
    | Omit<HostCreateSessionRequest, 'reqId' | 'epoch'>
    | Omit<HostAnswerDecisionRequest, 'reqId' | 'epoch'>;
  /** Boot of the last connection it was sent on; null until sent. */
  sentOnBootId: string | null;
  /** Connections to the same boot it has been sent on. */
  sends: number;
  /**
   * `refused`: the host refused it with `retry: 'afterState'` (a provider not
   * signed in or not installed, a backend that threw) and stored nothing, so
   * this entry is the only copy. It is never sent by itself; Send again sends
   * it, with the same id and body, once the person has fixed the cause.
   */
  state: 'pending' | 'needsUser' | 'notConfirmed' | 'refused';
  /** What the user is shown for `needsUser`, `notConfirmed` and `refused`. */
  message?: string;
  /** For `refused`: the host's refusal as it gave it, reason and detail included. */
  refusal?: HostError;
  createdAt: number;
}

export interface CachedRange {
  epoch: string;
  /** Delivered rows, ascending by seq. */
  rows: HostTranscriptEntry[];
  /** The newest row held (0 when none). Always a delivered row: the host sends cursors in filtered order. */
  cursor: number;
  /** The oldest row held. */
  tailSeq: number;
  /** The newest held row with its `createdAt`, for the anchor check on the next open. */
  anchor?: { seq: number; createdAt: number };
}

/** What a store holds durably for one host: the binding and the outbox. */
export interface HostClientState {
  binding: RouteBinding | null;
  outbox: OutboxEntry[];
}

/** What `update`'s `fn` decides: a next state to write (or none) and a result for the caller. */
export type HostClientUpdate<R = void> =
  | { next: HostClientState; result: R }
  | { next?: undefined; result: R };

/**
 * Durable state for one host. Two rules, checkable here:
 *
 * - No blind writes. There is no setter for the binding or the outbox. Every
 *   change goes through `update(fn)`, which first verifies what is stored
 *   and hands `fn` a fresh copy of it; `fn` decides from that copy alone,
 *   with no side effects, and returns `{ next?, result }`. Whatever the
 *   caller does because of the result (stamps, waiters, events, sends)
 *   happens after `update` returns.
 * - Reads fail closed. `read()` and `update()` never answer with state the
 *   store cannot confirm is what it holds durably (closed, another writer,
 *   or a write whose outcome is unknown and cannot be read back). They throw.
 */
export interface HostClientStore {
  /** Verified durable state, cloned. Throws when it cannot be confirmed. */
  read(): HostClientState;
  /**
   * Read, decide and write in one synchronous step over verified state. Throws
   * when the state cannot be confirmed before `fn` runs (nothing is decided),
   * when `fn` throws (nothing is written), or when writing `next` fails. May
   * not be called from inside `fn`.
   */
  update<R>(fn: (state: HostClientState) => HostClientUpdate<R>): R;
  getRange(sessionId: string): CachedRange | null;
  setRange(sessionId: string, range: CachedRange): void;
}

export interface MemoryHostClientStore extends HostClientStore {
  /** A deep copy, for handing the same persisted state to another client. */
  snapshot(): { binding: RouteBinding | null; outbox: OutboxEntry[]; ranges: Record<string, CachedRange> };
}

export function createMemoryHostClientStore(initial?: Partial<ReturnType<MemoryHostClientStore['snapshot']>>): MemoryHostClientStore {
  const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  let state: HostClientState = { binding: initial?.binding ? clone(initial.binding) : null, outbox: (initial?.outbox ?? []).map(clone) };
  const ranges = new Map(Object.entries(initial?.ranges ?? {}).map(([id, range]) => [id, clone(range)]));
  let inUpdate = false;
  return {
    read: () => clone(state),
    update<R>(fn: (current: HostClientState) => HostClientUpdate<R>): R {
      if (inUpdate) throw new Error('Host store update cannot be re-entered.');
      let decision: HostClientUpdate<R>;
      inUpdate = true;
      try {
        decision = fn(clone(state));
      } finally {
        inUpdate = false;
      }
      if (decision.next !== undefined) {
        const ids = new Set<string>();
        for (const entry of decision.next.outbox) {
          if (ids.has(entry.id)) throw new Error(`An update would put two outbox entries under ${entry.id}.`);
          ids.add(entry.id);
        }
        state = clone(decision.next);
      }
      return decision.result;
    },
    getRange: (id) => { const range = ranges.get(id); return range ? clone(range) : null; },
    setRange: (id, range) => { ranges.set(id, clone(range)); },
    snapshot: () => ({ ...clone(state), ranges: Object.fromEntries([...ranges].map(([id, range]) => [id, clone(range)])) }),
  };
}

/** `outbox` with the entry under `next.id` replaced by `next`. */
function replaceOutboxEntry(outbox: OutboxEntry[], next: OutboxEntry): OutboxEntry[] {
  return outbox.map((entry) => (entry.id === next.id ? next : entry));
}

/** Why the last connect attempt failed, kept until a connection recovers fully. */
export type HostConnectFailure =
  | ClientFramingFailure
  /** What the route (SSH) reported, with the action to take. See `HostRouteFailure`. */
  | HostRouteFailure
  | { code: 'connectTimeout'; message: string }
  | { code: 'connectFailed'; message: string }
  /**
   * The host answered, but what this client saved for it (binding and outbox)
   * cannot be read, so the connection is not used: becoming ready on state
   * it cannot confirm could send work to the wrong host or send it twice.
   * Retried on the reconnect schedule; it connects once the file reads.
   * `message` is the read's own error: whoever shows it says what it is a
   * cause of.
   */
  | { code: 'storeUnreadable'; message: string };

export type HostClientStatus =
  | { state: 'idle' }
  /**
   * `waiting`: no attempt is running; the next (`attempt`) starts when its
   * delay ends, or at once on `retry()` or `nudge()`. Absent while an attempt
   * is running. A drop or a failed attempt is one status, already waiting.
   */
  | { state: 'connecting'; attempt: number; lastFailure?: HostConnectFailure; waiting?: true }
  | { state: 'ready'; binding: RouteBinding }
  /** The route now reaches a different host. Nothing but hello is sent until the user confirms. */
  /**
   * `hostName`: the name the new host gave itself in its hello, when it gave
   * one; for the person deciding. Memory only (the pending replacement keeps
   * it after that connection ends); `hostId` is what a confirmation is for.
   */
  | { state: 'replacedHost'; previousHostId: string; hostId: string; hostName?: string }
  /** Protocol ranges or framing versions do not overlap. Retries end here. */
  | { state: 'incompatible'; action: 'updateHost' | 'updateClient'; message: string }
  /** The reconnect schedule ran out. `retry()` restarts it. */
  | { state: 'unreachable'; since: number; lastFailure?: HostConnectFailure }
  | { state: 'closed' };

export type HostClientEvent =
  | { type: 'status'; status: HostClientStatus }
  | { type: 'hostRestarted'; previousBootId: string; bootId: string }
  | { type: 'epochChanged'; previousEpoch: string; epoch: string }
  | { type: 'outboxResolved'; entry: OutboxEntry; result: unknown }
  | { type: 'outboxFailed'; entry: OutboxEntry; error: HostError }
  | { type: 'outboxNeedsUser'; entry: OutboxEntry }
  /**
   * Something a caller reads about the outbox changed with no event above to
   * say so: an entry saved, reset or recorded as sent, a send or a status
   * read of it starting or ending (`outboxLife`), or the store reading again
   * after it could not say what it holds. `sessionId`: the session of the
   * entry that changed; null for an entry with no session (a new session's
   * create); omitted when it concerns every entry (the store reads again).
   * `countChanged`: an entry may have been added to the store.
   */
  | { type: 'outboxChanged'; sessionId?: string | null; countChanged?: true }
  /**
   * `replaced`: the range was replaced rather than extended (no cache, or a reset page); a view built from the old one starts over.
   * `caughtUp`: when the host sent these rows it had none newer. False on every page of a catch-up but its last, and on a live
   * frame the host cut short; a catch-up that ends any other way (paused, unavailable, a lost connection) never says true.
   */
  | { type: 'transcript'; sessionId: string; range: CachedRange; live: boolean; replaced: boolean; caughtUp: boolean }
  | { type: 'sessionState'; state: HostSessionState }
  /**
   * The session is no longer kept current: `evicted` when the host paused it
   * for a ninth open, `catchUp` when catching up hit its bound. Opening it
   * again resumes from the cached range.
   */
  | { type: 'paused'; sessionId: string; reason: 'evicted' | 'catchUp' }
  | { type: 'unavailable'; sessionId: string; reason: HostUnavailableFrame['reason'] }
  /** The host's list of devices changed, or a device asks to be let in. Only for a client that `accepts` it, on a ready connection. */
  | { type: 'devicesChanged'; change: HostDevicesChangedFrame };

/**
 * What became of one answer, as the caller must show it. Every refusal the
 * host can give is its own outcome, so none is mistaken for another:
 *
 * - `applied`: the provider has it and the host recorded it.
 * - `appliedUnknown`: it crossed to the provider with no proof it was applied.
 *   Never shown as success; never sent again.
 * - `appliedUnconfirmed`: delivered with outcome `state`; the host could not
 *   record it yet ("delivered, not recorded"; for `unknown`, "outcome unknown").
 * - `decisionClosed`: closed without this answer. "Already answered" only when
 *   `state` is `answered`.
 * - `answerInFlight`: an answer (this one when `byThisAnswer`) is being
 *   delivered; wait for state.
 * - `answerRejected`: not delivered, decision still open. `retry: 'sameId'`
 *   means send this answer again with the same id.
 * - `decisionNotFound`: the session has no such decision.
 * - `notRecorded`: a later host boot has no record of the answer. Shown with
 *   `message`; the entry waits for the person's "Send again".
 * - `notConfirmed`: sent the most times the bound allows without an answer
 *   from the host. Shown with `message`; the entry waits for "Send again".
 * - `refused`: refused with `retry: 'afterState'` and not recorded; `refusal`
 *   says why. The entry waits for "Send again" once the cause is fixed.
 */
export type HostAnswerOutcome = { decisionId: string; answerId: string } & (
  | { outcome: 'applied'; state: 'answered' | 'declined'; duplicate: boolean }
  | { outcome: 'appliedUnknown'; reason?: string; duplicate: boolean }
  | { outcome: 'appliedUnconfirmed'; state: 'answered' | 'declined' | 'unknown'; reason?: string }
  | { outcome: 'decisionClosed'; state: HostClosedDecisionState; reason?: string }
  | { outcome: 'answerInFlight'; byThisAnswer: boolean }
  | { outcome: 'answerRejected'; detail: string; retry: 'never' | 'sameId' }
  | { outcome: 'decisionNotFound' }
  | { outcome: 'notRecorded'; message: string }
  | { outcome: 'notConfirmed'; message: string }
  | { outcome: 'refused'; refusal: HostError }
);

const ANSWER_REFUSALS = new Set(['decisionClosed', 'answerInFlight', 'answerRejected', 'decisionNotFound']);

function answerOutcomeFromResult(result: HostAnswerDecisionResult): HostAnswerOutcome {
  const ids = { decisionId: result.decisionId, answerId: result.answerId };
  const reason = 'reason' in result && result.reason !== undefined ? { reason: result.reason } : {};
  switch (result.outcome) {
    case 'applied': return { ...ids, outcome: 'applied', state: result.state, duplicate: result.duplicate === true };
    case 'appliedUnknown': return { ...ids, outcome: 'appliedUnknown', ...reason, duplicate: result.duplicate === true };
    default: return { ...ids, outcome: 'appliedUnconfirmed', state: result.state, ...reason };
  }
}

function answerOutcomeFromError(ids: { decisionId: string; answerId: string }, error: HostError): HostAnswerOutcome | null {
  if (!ANSWER_REFUSALS.has(error.code)) return null;
  const reason = typeof error.reason === 'string' ? { reason: error.reason } : {};
  switch (error.code) {
    case 'decisionClosed': return { ...ids, outcome: 'decisionClosed', state: error.state as HostClosedDecisionState, ...reason };
    case 'answerInFlight': return { ...ids, outcome: 'answerInFlight', byThisAnswer: error.byThisAnswer === true };
    case 'answerRejected': return { ...ids, outcome: 'answerRejected', detail: typeof error.detail === 'string' ? error.detail : error.message, retry: error.retry === 'sameId' ? 'sameId' : 'never' };
    default: return { ...ids, outcome: 'decisionNotFound' };
  }
}

/** A status query's answer as an outcome; `notRecorded` is handled by the caller. */
function answerOutcomeFromStatus(status: Exclude<HostAnswerOperationStatus, { outcome: 'notRecorded' }>): HostAnswerOutcome {
  const ids = { decisionId: status.decisionId, answerId: status.answerId };
  switch (status.outcome) {
    case 'applied': return { ...ids, outcome: 'applied', state: status.decisionState, duplicate: true };
    case 'appliedUnconfirmed': return { ...ids, outcome: 'appliedUnconfirmed', state: status.decisionState };
    case 'unknown': return { ...ids, outcome: 'appliedUnknown', ...(status.reason !== undefined ? { reason: status.reason } : {}), duplicate: true };
    case 'inFlight': return { ...ids, outcome: 'answerInFlight', byThisAnswer: true };
    case 'otherInFlight': return { ...ids, outcome: 'answerInFlight', byThisAnswer: false };
    default: return { ...ids, outcome: 'decisionClosed', state: status.decisionState, ...(status.reason !== undefined ? { reason: status.reason } : {}) };
  }
}

export class HostRequestError extends Error {
  constructor(readonly error: HostError) {
    super(error.message);
    this.name = 'HostRequestError';
  }
}

export class HostConnectionLostError extends Error {
  constructor(readonly reason: PipeCloseReason | { code: 'notConnected' }) {
    super(`The connection to the host closed (${reason.code}).`);
    this.name = 'HostConnectionLostError';
  }
}

/**
 * How a waiting `submitPrompt` or `createSession` learns that its entry now
 * needs the person: `notConfirmed` (sent the most times allowed without an
 * answer) or `needsUser` (a restarted host has no record of it). The entry
 * stays in the outbox; `sendAgain(id)` sends it and returns a new promise.
 * Answers get the same news as a `notConfirmed` or `notRecorded` outcome.
 * `hostReplaced`: the route was confirmed to a new host; the entry stays in
 * the old host's store and this client will not send it.
 */
export class HostOutboxUnconfirmedError extends Error {
  constructor(
    readonly id: string,
    readonly state: 'notConfirmed' | 'needsUser' | 'hostReplaced' | 'refused',
    message: string,
    /** For `refused`: the host's refusal, so the caller can name the cause (`providerNotSignedIn`, ...). */
    readonly refusal?: HostError,
  ) {
    super(message);
    this.name = 'HostOutboxUnconfirmedError';
  }
}

/**
 * What is true of a request after a write before its send failed, read from
 * the store by one rule (see `failedWriteError` in the client):
 * - `notSaved`: no entry. Nothing was kept and nothing will be sent; a retry
 *   under a new id is safe.
 * - `queued`: saved, as a pending entry. It is sent by a retry of the client's
 *   within seconds or when the host is reached again, under the same id; or, if
 *   the host restarted first and the entry
 *   had been sent to the earlier boot, it is shown as needing the person's
 *   decision (never resent across a boot by itself). Its outcome arrives as
 *   an outbox event, not to this caller.
 * - `unchanged`: an entry waiting for the person (`entryState`), as it was.
 *   Nothing is sent by itself.
 * - `unverified`: the store could not tell what landed. Never shown as not
 *   saved: the outbox says whether it is there.
 */
export type HostStoreWriteDisposition = 'notSaved' | 'queued' | 'unchanged' | 'unverified';

const WRITE_FAILURE_TEXT: Record<HostStoreWriteDisposition, (id: string) => string> = {
  notSaved: (id) => `Request ${id} could not be saved, so it was not sent.`,
  queued: (id) => `Request ${id} was saved on this computer, but it was not sent then.`,
  unchanged: (id) => `Request ${id} could not be updated, so it was not sent then.`,
  unverified: (id) => `Could not confirm whether request ${id} was saved.`,
};

export class HostStoreWriteError extends Error {
  constructor(
    readonly id: string,
    readonly cause: unknown,
    readonly disposition: HostStoreWriteDisposition,
    /** For `unchanged`: the state the entry is still in. */
    readonly entryState?: 'needsUser' | 'notConfirmed' | 'refused',
  ) {
    super(`${WRITE_FAILURE_TEXT[disposition](id)} (${cause instanceof Error ? cause.message : String(cause)})`);
    this.name = 'HostStoreWriteError';
  }
}

export class HostOutboxFullError extends Error {
  constructor() {
    super(`${HOST_CLIENT_MAX_OUTBOX} requests to this host are unconfirmed.`);
    this.name = 'HostOutboxFullError';
  }
}

export interface HostClientOptions {
  /**
   * One connect attempt. `signal` aborts when the client gives the attempt up
   * (its deadline, or `close()`), so a route can stop what it started, such as
   * an `ssh` child, instead of leaving it to its own bounds.
   */
  connect(signal?: AbortSignal): Promise<HostPipe>;
  store: HostClientStore;
  client: { name: string; version: string; instanceId: string };
  /** For user-visible text: "<host> has no record of this". */
  hostLabel?: string;
  newId?: () => string;
  now?: () => number;
  random?: () => number;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Between two retries of an owed removal (default `HOST_CLIENT_REMOVAL_RETRY_MS`). */
  removalRetryMs?: number;
  /** Between two retries of a send whose record could not be written (default `HOST_CLIENT_SEND_RETRY_MS`). */
  sendRetryMs?: number;
  protocol?: { min: number; max: number };
  /** Decision kinds this client can show and answer. Undeclared kinds arrive as decline-only. */
  renders?: HostClientRenders;
  /** Capabilities whose unasked-for frames this client takes: `devices.v1` for `devicesChanged`. */
  accepts?: HostCapability[];
  /**
   * `true` when the caller comes to have a session open, `false` when it has
   * none. Not called for a connection that drops and returns: the open
   * sessions are opened again on it. A transport may use it to decide how
   * closely to watch an otherwise silent connection.
   */
  onSessionsOpen?(open: boolean): void;
  /** A store write threw. Default: logged. The client carries on as the file header describes. */
  onStoreError?: (error: Error, write: { op: 'setBinding' | 'putOutbox' | 'removeOutbox'; id?: string }) => void;
}

/**
 * The `hello` a client with these options sends, without its `reqId`. A route
 * that greets a host before the client does (`relay/clientTransport.ts`) sends
 * the same one: a host takes one `hello` on a connection.
 */
export function hostClientHello(options: Pick<HostClientOptions, 'protocol' | 'client' | 'renders' | 'accepts'>): Omit<HostHelloRequest, 'reqId'> {
  return {
    type: 'hello',
    protocol: options.protocol ?? { min: HOST_PROTOCOL_MIN, max: HOST_PROTOCOL_MAX },
    client: options.client,
    ...(options.renders ? { renders: options.renders } : {}),
    ...(options.accepts ? { accepts: options.accepts } : {}),
  };
}

interface PendingRequest {
  resolve(frame: HostFrame): void;
  reject(error: Error): void;
  timer: unknown;
  /** Runs in the frame listener before the next frame is dispatched. */
  apply?: (frame: HostFrame) => void;
}

/**
 * Everything that belongs to one connection: the outbox send queue and its
 * in-flight count, timers (busy waits, status-read waits) and catch-up
 * repairs. Disposed when the pipe closes, before the next connection's outbox
 * pass, so nothing from it can strand or act on a later connection.
 */
interface ConnectionScope {
  pipe: HostPipe;
  disposed: boolean;
  /** Bound and reconciled: the outbox may send on it. */
  bound: boolean;
  /** Sends waiting for an in-flight slot, in order. */
  sendQueue: SendItem[];
  /** The live send item per entry id; an item names the entry life it sends. */
  queued: Map<string, SendItem>;
  outboxInFlight: number;
  /** Pending timers with what to do if the connection ends first. */
  timers: Set<{ handle: unknown; cancel(): void }>;
  /** The repair in flight per session; the object is the repair's token. */
  repairs: Map<string, Repair>;
  /** What the host at the other end said of itself in its hello. The client's own (`features`) only once the host is bound. */
  offered: HostFeatures | null;
  /** `open` and newer `pull` requests sent and not answered, and the ones waiting (`catchUpTurn`). */
  catchUpOut: number;
  catchUpWaiting: CatchUpWaiter[];
  /** Entries sent to an earlier boot whose status read for a joined caller is in flight on this connection. */
  statusReads: Set<string>;
  /** Entries whose send record failed on this connection, with the retry each has (`retrySendRecord`). */
  sendRetries: Map<string, SendRetry>;
  /** When the last frame arrived, on `now()`; null when none has since the running probe was sent. */
  lastFrameAt: number | null;
}

/** The tries one entry life has had after its send record failed. `waiting`: a timer for the next one is armed. */
interface SendRetry { readonly life: number; tries: number; waiting: boolean }

/** One open of a session. Replaced on reopen, removed on close, eviction or pause. */
interface OpenToken {
  readonly sessionId: string;
  /** Order of opening by the caller; the highest is the session on screen. */
  readonly opened: number;
  /** Whether the host has visible rows older than the held range; null until a page that starts the range says so. Memory only. */
  hasOlder: boolean | null;
}

interface Repair { open: OpenToken; again: boolean }

/** A catch-up request that waits its turn. `go` is told whether it may be sent. */
interface CatchUpWaiter { open: OpenToken; first: boolean; go(granted: boolean): void }

interface OutboxWaiter { resolve(value: unknown): void; reject(error: Error): void }

/** What an asynchronous outbox worker captured before it awaited; see `stampEntry`. */
interface EntryRef { gen: number; id: string; life: number; version: number }

/**
 * One scheduled send of one entry life on one connection. Retired
 * (`finished`) synchronously, inside the transition that settles it, so a
 * listener that runs after that transition never joins a finished item.
 */
interface SendItem { id: string; life: number; finished: boolean; done: Promise<void>; resolve(): void; sessionId: string | null }

/** Whether a reply arrived while its connection scope owned the connection; set in the frame listener. */
interface Receipt { owned: boolean }

/** The sentences the client publishes in its own failures and states; exported so a page's tests use them as written. */
export function connectTimeoutMessage(): string {
  return `No connection within ${HOST_CLIENT_CONNECT_TIMEOUT_MS} ms.`;
}

export function hostIncompatibleMessage(action: 'updateHost' | 'updateClient', hostLabel: string): string {
  return action === 'updateHost' ? `Update the host on ${hostLabel}.` : 'Update Nimbalyst.';
}

class HostConnectTimeoutError extends Error {
  constructor() {
    super(connectTimeoutMessage());
    this.name = 'HostConnectTimeoutError';
  }
}

/** A write refused because the store is bound to another host; nothing was written. Internal: callers see a `HostStoreWriteError`. */
class RouteReplacedError extends Error {
  constructor(readonly previousHostId: string) {
    super(`What is saved for this route belongs to host ${previousHostId}; nothing was written.`);
    this.name = 'RouteReplacedError';
  }
}

/** JSON with object keys sorted, so two equal requests compare equal whatever order their fields were given in. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function connectFailure(error: unknown): HostConnectFailure {
  // By name and shape, so a second copy of the pipe module still matches.
  const failure = (error as { name?: unknown; failure?: ClientFramingFailure } | null);
  if (failure && failure.name === 'HostFramingError' && failure.failure) return failure.failure;
  const route = (error as { name?: unknown; failure?: HostRouteFailure } | null);
  if (route && route.name === 'HostRouteError' && route.failure) return route.failure;
  if (error instanceof HostConnectTimeoutError) return { code: 'connectTimeout', message: error.message };
  return { code: 'connectFailed', message: error instanceof Error ? error.message : String(error) };
}

/** What a host can do, as its `hello` said. */
export interface HostFeatures {
  capabilities: string[];
  decisionKinds: string[];
  /** Absent when the host did not say. */
  providers?: string[];
}

export interface HostClient {
  start(): void;
  /** Resolves once a connection has completed hello and the outbox pass ran. */
  whenReady(): Promise<RouteBinding>;
  status(): HostClientStatus;
  /**
   * What the host said of itself in the last `hello` this client accepted; null before the first. Replaced on
   * each connect. A hello from a host other than the bound one counts once the person accepts that host. A copy.
   */
  hostFeatures(): HostFeatures | null;
  onEvent(cb: (event: HostClientEvent) => void): () => void;
  close(): void;
  /**
   * After `unreachable`: restart the reconnect schedule. While `connecting`
   * and waiting out a reconnect delay: attempt now, with the schedule restarted.
   * Otherwise nothing.
   */
  retry(): void;
  /**
   * The network may have come back (wake, unlock, an online edge). Waiting
   * out a reconnect delay: attempt now. Given up (`unreachable` after transient
   * failures): restart the schedule. Ready: one cheap request with a short
   * deadline (`HOST_CLIENT_PROBE_TIMEOUT_MS`); no answer in time is a dropped
   * connection. Stopped until the person acts (a failure that is not
   * transient), connecting, or anything else: nothing.
   */
  nudge(): void;
  /**
   * After `replacedHost`: bind the route to the new host and continue with
   * `store`, which must be a different store from the old host's (empty, or
   * already bound to the new host). The old host's binding, cached ranges and
   * outbox stay where they are and are never sent to the new host.
   * `beforeSwitch` runs before anything switches, and only once `store` is
   * bound to this host on disk: where a caller records which store it chose. If
   * it throws, nothing has switched. When that binding cannot be written it is
   * not called: the switch still happens, and what the caller recorded before
   * stays, so its next run asks about the host again instead of opening a store
   * that the next host to answer could take.
   */
  confirmReplacedHost(store: HostClientStore, beforeSwitch?: () => void): void;

  request<T = unknown>(frame: Record<string, unknown> & { type: string }): Promise<T>;
  createSession(input: Omit<HostCreateSessionRequest, 'type' | 'reqId' | 'epoch' | 'requestId'> & { requestId?: string }): Promise<HostCreateSessionResult>;
  submitPrompt(input: { sessionId: string; text: string; promptId?: string; options?: HostPromptOptions }): Promise<HostSubmitPromptResult>;
  /** "Send again" for an entry the host has no record of. Same key, sent now. */
  sendAgain(id: string): Promise<unknown>;
  getOperationStatus(ops: HostOperationRef[]): Promise<HostOperationStatus[]>;
  /**
   * "Check status" for an entry that is not confirmed or needs the person:
   * read what the host recorded and adopt it. Never resends. Resolves or
   * rejects like the original request would have.
   */
  checkStatus(id: string): Promise<unknown>;
  /**
   * What this client knows of outbox entry `id`'s current life. Read-only: no
   * field, timer or event changes.
   * - `active`: working on it on the connection it owns now: a send of it is
   *   queued, in flight or waiting out a busy reply, or a status read for an
   *   entry sent to an earlier boot is out. A Check status read of a pending
   *   entry is not counted.
   * - `removalOwed`: this client resolved or failed the id's life in this
   *   process and has not yet confirmed its removal from the store. An entry
   *   on disk under it is a settled leftover: never sent, status-read, joined
   *   or handed to the person again; only removed (a new request under the
   *   id replaces it). Memory only, so a restarted client has none; cleared
   *   with the store on a replaced host.
   * - `idle`: neither: nothing sends it until the person's Send again or the
   *   next connection's pass (no connection, or a waiting-state write failed),
   *   or, after its send record failed, one of the client's few retries on
   *   this connection.
   * Every change of it is followed by an event (`outboxChanged`, or a
   * settlement).
   */
  outboxLife(id: string): HostOutboxLife;
  /**
   * Answer a decision. Mint `answerId` once per answer and pass the same one
   * to any retry of it; omitted, one is minted here. Resolves with the outcome
   * (refusals included); rejects only for errors that are not about the answer.
   * A retry while the answer is waiting joins it. A retry once it is
   * `notConfirmed` or `notRecorded` resolves with that outcome again and sends
   * nothing: only `sendAgain(answerId)` sends it, and `checkStatus` reads it.
   * The same answer id with a different decision or answer is refused.
   */
  answerDecision(input: { sessionId: string; decisionId: string; answer: HostAnswerDecisionRequest['answer']; answerId?: string }): Promise<HostAnswerOutcome>;

  openSession(sessionId: string): void;
  closeSession(sessionId: string): void;
  range(sessionId: string): CachedRange | null;
  /**
   * Whether the host has visible rows older than the held range of an open
   * session. Null while that is not known: before its open is answered, for a
   * range held from an earlier run (the host then sends only what is newer),
   * and for a session that is not open. Changes only with a `transcript`
   * event, or when the session is closed or paused.
   */
  hasOlder(sessionId: string): boolean | null;
  /**
   * The visible rows before `beforeSeq`, oldest first, one page, from the
   * host. Not added to the cached range: older history stays on the host.
   * Rejects while not connected, and when the host does not have the session.
   */
  loadOlder(sessionId: string, beforeSeq: number): Promise<HostOlderPage>;
}

export interface HostOlderPage {
  epoch: string;
  messages: HostTranscriptEntry[];
  /** The oldest row returned (0 when none). */
  oldestSeq: number;
  hasOlder: boolean;
}

export function createHostClient(options: HostClientOptions): HostClient {
  /** The current host's store. Replaced only by `confirmReplacedHost`. */
  let store = options.store;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const newId = options.newId ?? (() => globalThis.crypto.randomUUID());
  const removalRetryMs = options.removalRetryMs ?? HOST_CLIENT_REMOVAL_RETRY_MS;
  const sendRetryMs = options.sendRetryMs ?? HOST_CLIENT_SEND_RETRY_MS;
  const hostLabel = options.hostLabel ?? 'The host';
  const onStoreError = options.onStoreError ?? ((error, write) => console.error(`[hostClient] store ${write.op} failed`, write.id ?? '', error));

  function reportStoreError(op: 'setBinding' | 'putOutbox' | 'removeOutbox', id: string | undefined, error: unknown): void {
    try { onStoreError(error instanceof Error ? error : new Error(String(error)), { op, ...(id !== undefined ? { id } : {}) }); } catch { /* reporting only */ }
  }

  /** Run one store write; a throw is reported and returned as false. */
  function storeWrite(op: 'setBinding' | 'putOutbox' | 'removeOutbox', id: string | undefined, write: () => void): boolean {
    try {
      write();
      return true;
    } catch (error) {
      reportStoreError(op, id, error);
      return false;
    }
  }

  /**
   * The one rule for a failed write before a send (a new request, Send again,
   * the record of which boot it goes to): the caller is told what the store
   * now holds for `id`. A store that says it cannot tell, or that cannot be
   * read, is `unverified`, never `notSaved`.
   */
  function differentRequestError(id: string): Error {
    return new Error(`Outbox entry ${id} is a different request; a new request needs a new id.`);
  }

  /**
   * The one way this client writes the store outside the binding step. Rule:
   * client.json never holds outbox work for a host other than its binding, and
   * nothing goes to a host unless the file's binding is that host. So while
   * this client is bound to a host:
   * - a stored binding that is null gets the live one in the same commit as
   *   whatever `fn` writes. When `fn` writes nothing (a join, a full outbox,
   *   a refused id, a skipped send), the binding is written on its own right
   *   after, as a separate attempt whose failure is only reported, so it
   *   never changes what the caller is told. Only an entry saved before any
   *   host was live can sit beside a null binding, and it is never sent
   *   before a commit that carries the binding (the send record);
   * - a stored binding for another host gets nothing written, and the client
   *   stops at `replacedHost` (`RouteReplacedError` is thrown).
   * With no live binding (before the first host answered, or after
   * `confirmReplacedHost`), `fn` runs as is: an entry written then goes to
   * the first host the file is bound to.
   *
   * Settled entries (`removalOwed`) are not in the state `fn` sees, so no
   * decision can act on one, join one or count it toward the bound, and any
   * write `fn` makes drops them in the same commit; that runs after the host
   * check, so nothing is written to another host's store. When `fn` writes
   * nothing, they are dropped by a separate attempt whose failure is only
   * reported, as with the binding. Ids the verified state no longer holds
   * leave the set.
   */
  function clientUpdate<R>(fn: (state: HostClientState) => HostClientUpdate<R>): R {
    const live = binding;
    const owedNow = new Set(removalOwed);
    type Outcome = { replaced: RouteBinding } | { value: R; unbound: boolean; wrote: boolean; owedOnDisk: boolean };
    const outcome = storeUpdate<Outcome>((state) => {
      if (live && state.binding && state.binding.hostId !== live.hostId) return { result: { replaced: state.binding } };
      const owedOnDisk = owedNow.size > 0 && state.outbox.some((e) => owedNow.has(e.id));
      const decided = fn(owedOnDisk ? { ...state, outbox: state.outbox.filter((e) => !owedNow.has(e.id)) } : state);
      const unbound = !!live && !state.binding;
      if (!decided.next) return { result: { value: decided.result, unbound, wrote: false, owedOnDisk } };
      return { next: unbound ? { ...decided.next, binding: live } : decided.next, result: { value: decided.result, unbound: false, wrote: true, owedOnDisk } };
    });
    if ('replaced' in outcome) {
      if (live) becomeReplaced(outcome.replaced.hostId, live);
      throw new RouteReplacedError(outcome.replaced.hostId);
    }
    // Verified: what was owed is gone now (written out) or was already gone.
    if (outcome.wrote || !outcome.owedOnDisk) forgetOwed(owedNow);
    if (outcome.unbound && live) {
      storeWrite('setBinding', undefined, () => storeUpdate((state) => (state.binding ? { result: undefined } : { next: { ...state, binding: live }, result: undefined })));
    }
    if (!outcome.wrote && outcome.owedOnDisk) drainOwedRemovals();
    return outcome.value;
  }

  /**
   * The store, read or updated with what the client learns from it: a store
   * that could not say what it holds (an unverified write or read) and now
   * can is reported once, to every entry (`outboxChanged`), since whatever
   * read it last may have shown the outbox as unknown.
   */
  function storeRead(): HostClientState {
    return noteStore(() => store.read());
  }
  function storeUpdate<R>(fn: (state: HostClientState) => HostClientUpdate<R>): R {
    return noteStore(() => store.update(fn));
  }
  function noteStore<T>(op: () => T): T {
    let value: T;
    try {
      value = op();
    } catch (error) {
      if ((error as { unverified?: unknown } | null)?.unverified === true) storeUnknown = true;
      throw error;
    }
    if (storeUnknown) {
      storeUnknown = false;
      emit({ type: 'outboxChanged' });
    }
    return value;
  }

  /** The route reaches `next`, but what is saved belongs to `previousHostId`: stop and wait for the person. */
  function becomeReplaced(previousHostId: string, next: RouteBinding): void {
    pendingReplacement = next;
    stopReconnecting();
    setStatus({ state: 'replacedHost', previousHostId, hostId: next.hostId, ...(next.hostName ? { hostName: next.hostName } : {}) });
  }

  function failedWriteError(id: string, cause: unknown, attempted?: OutboxEntry): Error {
    reportStoreError('putOutbox', id, cause);
    if ((cause as { unverified?: unknown } | null)?.unverified === true) return new HostStoreWriteError(id, cause, 'unverified');
    let entry: OutboxEntry | undefined;
    try {
      // Throws whenever the store cannot confirm what it holds: then it cannot say "not saved", or anything else.
      entry = storeRead().outbox.find((e) => e.id === id);
    } catch {
      return new HostStoreWriteError(id, cause, 'unverified');
    }
    // A settled leftover under the id is not what was asked for: the write failed before it landed, so nothing new is there.
    if (!entry || removalOwed.has(id)) return new HostStoreWriteError(id, cause, 'notSaved');
    // Nothing was written, and the id holds another operation: the same refusal the write itself would have given.
    // Told "queued", the person would wait for a request that is not saved.
    if (attempted && operationKey(entry.op, entry.request) !== operationKey(attempted.op, attempted.request)) return differentRequestError(id);
    if (entry.state === 'pending') return new HostStoreWriteError(id, cause, 'queued');
    return new HostStoreWriteError(id, cause, 'unchanged', entry.state);
  }

  let status: HostClientStatus = { state: 'idle' };
  let pipe: HostPipe | null = null;
  /**
   * The host this client is bound to in this run: set when a connection binds
   * (even when writing the binding failed), kept across disconnects, cleared
   * only when `confirmReplacedHost` swaps the store.
   */
  let binding: RouteBinding | null = null;
  let features: HostFeatures | null = null;
  let reqCounter = 0;
  const pending = new Map<string, PendingRequest>();
  /** Callers waiting on an outbox entry's outcome, by entry id. */
  const outboxWaiters = new Map<string, OutboxWaiter[]>();
  /**
   * Sessions the caller has open, each with the token of its current open.
   * Every open reply, repair and pull checks it, so work for a session that
   * was closed, evicted or reopened stops and its late pages are dropped.
   */
  const openSessions = new Map<string, OpenToken>();
  let openedSeq = 0;
  /** The current connection's scope; null between connections. */
  let scope: ConnectionScope | null = null;
  /** The newest state shown per session, so an older or other-boot one is never shown after it. */
  const lastState = new Map<string, { bootId: string; rev: number }>();
  let readyWaiters: Array<{ resolve(binding: RouteBinding): void; reject(error: Error): void }> = [];
  let pendingReplacement: RouteBinding | null = null;

  let reconnectTimer: unknown = null;
  /** The connect attempt in progress, so `close()` can end it and its deadline. */
  let connectAttempt: { abandon(): void } | null = null;
  let attempt = 0;
  let failingSince: number | null = null;
  let lastFailure: HostConnectFailure | null = null;

  // -------------------------------------------------------------------------
  // Transitions and events
  // -------------------------------------------------------------------------

  const listeners = new Set<(event: HostClientEvent) => void>();
  /** Events committed by a transition and not yet delivered, each with an optional "still true" check. */
  const eventQueue: Array<{ event: HostClientEvent; still?: () => boolean } | { call: () => void }> = [];
  let depth = 0;
  let delivering = false;

  /**
   * Run one state transition. Client state, the store and waiting callers are
   * all brought to their new state inside `fn`; the events it raised reach
   * listeners only after it returns. A listener that calls back into the
   * client (close on `ready`, Send again on `outboxNeedsUser`) therefore starts
   * the next transition against committed state, never one half done.
   * See the file header for which code runs as a transition.
   */
  function transition<T>(fn: () => T): T {
    depth += 1;
    try {
      return fn();
    } finally {
      depth -= 1;
      if (depth === 0) deliver();
    }
  }

  function deliver(): void {
    if (delivering) return;
    delivering = true;
    try {
      for (let next = eventQueue.shift(); next; next = eventQueue.shift()) {
        if ('call' in next) {
          try { next.call(); } catch (error) { console.error('[hostClient] callback threw', error); }
          continue;
        }
        if (next.still && !next.still()) continue;
        for (const listener of [...listeners]) {
          try { listener(next.event); } catch (error) { console.error('[hostClient] listener threw', error); }
        }
      }
    } finally {
      delivering = false;
    }
  }

  function emit(event: HostClientEvent, still?: () => boolean): void {
    eventQueue.push(still ? { event, still } : { event });
    if (depth === 0) deliver();
  }

  function setStatus(next: HostClientStatus): void {
    status = next;
    emit({ type: 'status', status: next });
  }

  // -------------------------------------------------------------------------
  // The terminal gate
  // -------------------------------------------------------------------------

  /**
   * Set once, by `close()` or an incompatible host. Every public entry point
   * checks it first and refuses: nothing is written, joined or sent after it.
   * `ready` is what `whenReady` rejects with.
   */
  let terminal: { error: Error; ready: Error } | null = null;

  function becomeIncompatible(action: 'updateHost' | 'updateClient', message: string, readyError: Error, code: 'framingUnsupported' | 'protocolUnsupported', detail: string): void {
    stopReconnecting();
    stopRemovalRetry();
    const error = new HostConnectionLostError({ code, message: detail });
    terminal = { error, ready: new Error(message) };
    setStatus({ state: 'incompatible', action, message });
    rejectReady(readyError);
    // Terminal until one side is updated: waiting callers are told; entries stay.
    failAllOutboxWaiters(() => error);
  }

  // -------------------------------------------------------------------------
  // Connection scopes
  // -------------------------------------------------------------------------

  function createScope(forPipe: HostPipe): ConnectionScope {
    return { pipe: forPipe, disposed: false, bound: false, sendQueue: [], queued: new Map(), outboxInFlight: 0, timers: new Set(), repairs: new Map(), catchUpOut: 0, catchUpWaiting: [], statusReads: new Set(), sendRetries: new Map(), offered: null, lastFrameAt: null };
  }

  /** End a connection's work: cancel its timers, finish its queued sends, drop its repairs. */
  function disposeScope(s: ConnectionScope): void {
    if (s.disposed) return;
    s.disposed = true;
    for (const timer of [...s.timers]) { clearTimer(timer.handle); timer.cancel(); }
    s.timers.clear();
    // Queued sends stay in the store; the next connection's pass picks them up.
    s.sendQueue.length = 0;
    for (const item of [...s.queued.values()]) finishItem(s, item);
    s.repairs.clear();
    for (const waiter of s.catchUpWaiting.splice(0)) waiter.go(false);
  }

  /** A timer owned by a connection: `fire` runs only while it lives, `cancel` if it ends first. */
  function scopeTimer(s: ConnectionScope, ms: number, fire: () => void, cancel: () => void): void {
    if (s.disposed) { cancel(); return; }
    const timer = {
      handle: null as unknown,
      cancel,
    };
    timer.handle = setTimer(() => transition(() => {
      if (!s.timers.delete(timer)) return;
      if (s.disposed) { cancel(); return; }
      fire();
    }), ms);
    s.timers.add(timer);
  }

  /** The caller no longer has the session open: its open token goes, and with it any repair. */
  function endOpen(sessionId: string): void {
    const had = openSessions.delete(sessionId);
    scope?.repairs.delete(sessionId);
    if (had && openSessions.size === 0) tellSessionsOpen(false);
  }

  /** After the transition, like an event: a transport may answer by sending, or by closing. */
  function tellSessionsOpen(open: boolean): void {
    if (options.onSessionsOpen) eventQueue.push({ call: () => options.onSessionsOpen!(open) });
  }

  // -------------------------------------------------------------------------
  // Connection and reconnect schedule
  // -------------------------------------------------------------------------

  function reconnectDelay(): number {
    const base = Math.min(HOST_CLIENT_RECONNECT_MAX_MS, HOST_CLIENT_RECONNECT_MIN_MS * 2 ** Math.max(0, attempt - 2));
    // Jitter within [50%, 100%] so many clients do not reconnect in step.
    return Math.round(base * (0.5 + random() * 0.5));
  }

  function scheduleReconnect(): void {
    if (terminal || reconnectTimer !== null) return;
    if (status.state === 'replacedHost' || status.state === 'unreachable') return;
    failingSince ??= now();
    if (now() - failingSince >= HOST_CLIENT_RECONNECT_GIVE_UP_MS) {
      setStatus({ state: 'unreachable', since: failingSince, ...(lastFailure ? { lastFailure } : {}) });
      return;
    }
    attempt += 1;
    reconnectTimer = setTimer(() => transition(() => { reconnectTimer = null; void connectOnce(); }), attempt === 1 ? 0 : reconnectDelay());
    // The one status of a drop or a failed attempt. `waiting` is said, so a Retry offered now is one that acts (`attemptNow`).
    if (status.state === 'connecting' || status.state === 'ready') setStatus({ state: 'connecting', attempt, waiting: true, ...(lastFailure ? { lastFailure } : {}) });
  }

  /** Waiting out a reconnect delay: start the schedule again from its first step, which attempts at once. */
  function attemptNow(): void {
    if (terminal || status.state !== 'connecting' || !status.waiting || reconnectTimer === null) return;
    stopReconnecting();
    failingSince = null;
    attempt = 0;
    scheduleReconnect();
  }

  /** One probe at a time, on the connection it was sent on. */
  let probing: ConnectionScope | null = null;
  function probe(): void {
    const s = readyScope();
    if (!s || probing === s) return;
    probing = s;
    s.lastFrameAt = null;
    // Any frame is the host still there: the deadline moves to a full quiet period after the last one, within the total.
    const extend = (waited: number): number => {
      if (s.lastFrameAt === null) return 0;
      const quiet = Math.max(0, now() - s.lastFrameAt);
      return Math.min(HOST_CLIENT_PROBE_TIMEOUT_MS - quiet, HOST_CLIENT_CONTROL_TIMEOUT_MS - waited);
    };
    // Any answer, a refusal included, is the host answering. A timeout closes the pipe (`send`).
    sendOnScope(s, { type: 'listProjects' }, HOST_CLIENT_PROBE_TIMEOUT_MS, undefined, extend)
      .catch(() => {})
      .finally(() => { if (probing === s) probing = null; });
  }

  /**
   * `options.connect()` with a deadline. The attempt belongs to the client:
   * `close()` abandons it and clears the deadline, and a pipe that arrives
   * after the deadline or the close is closed. Either one also aborts the
   * signal the route was given, so it stops what it started.
   */
  function connectWithDeadline(): Promise<HostPipe> {
    return new Promise<HostPipe>((resolve, reject) => {
      let settled = false;
      let timer: unknown = null;
      const abort = new AbortController();
      const finish = () => {
        settled = true;
        clearTimer(timer);
        if (connectAttempt === handle) connectAttempt = null;
      };
      const giveUp = (error: Error) => {
        finish();
        abort.abort();
        reject(error);
      };
      const handle = {
        abandon(): void {
          if (!settled) giveUp(new HostConnectionLostError({ code: 'closed' }));
        },
      };
      connectAttempt = handle;
      timer = setTimer(() => transition(() => {
        if (!settled) giveUp(new HostConnectTimeoutError());
      }), HOST_CLIENT_CONNECT_TIMEOUT_MS);
      let attemptPipe: Promise<HostPipe>;
      try { attemptPipe = options.connect(abort.signal); } catch (error) { attemptPipe = Promise.reject(error); }
      attemptPipe.then(
        (late) => transition(() => {
          if (settled) { late.close({ code: 'timeout', message: 'Connected after the deadline.' }); return; }
          finish();
          resolve(late);
        }),
        (error: unknown) => transition(() => {
          if (settled) return;
          finish();
          reject(error);
        }),
      );
    });
  }

  async function connectOnce(): Promise<void> {
    if (terminal) return;
    transition(() => setStatus({ state: 'connecting', attempt, ...(lastFailure ? { lastFailure } : {}) }));
    // A listener may have closed the client on that status.
    if (terminal) return;
    let next: HostPipe;
    try {
      next = await connectWithDeadline();
    } catch (error) {
      transition(() => {
        if (terminal) return;
        const failure = connectFailure(error);
        lastFailure = failure;
        if (failure.code === 'framingUnsupported') {
          // The host speaks a framing this client cannot. Retrying cannot help;
          // the person updates one side.
          becomeIncompatible(failure.action, failure.message, error instanceof Error ? error : new Error(failure.message), 'framingUnsupported', failure.message);
          return;
        }
        if ('transient' in failure && failure.incompatible) {
          // The route says one side is too old for the other (a host whose
          // nimbalyst-node has no bridge command, or a bridge version this
          // client does not speak). Same end as a framing mismatch.
          becomeIncompatible(failure.incompatible, failure.message, error instanceof Error ? error : new Error(failure.message), 'framingUnsupported', failure.message);
          return;
        }
        if ('transient' in failure && !failure.transient) {
          // Retrying cannot help until the person acts (a refused login, a
          // changed host key, a missing command). Shown at once, with Retry.
          stopReconnecting();
          failingSince ??= now();
          setStatus({ state: 'unreachable', since: failingSince, lastFailure: failure });
          return;
        }
        // The failure is on the status while the schedule continues, so a wrong
        // command or a shell error on the route is visible, not a bare reconnect loop.
        scheduleReconnect();
      });
      return;
    }
    const s = transition(() => {
      if (terminal) { next.close({ code: 'closed' }); return null; }
      pipe = next;
      if (scope) disposeScope(scope);
      const created = createScope(next);
      scope = created;
      next.onFrame((frame) => transition(() => { created.lastFrameAt = now(); onFrame(frame); }));
      next.onClose((reason) => transition(() => onPipeClosed(next, reason)));
      return created;
    });
    if (!s) return;
    try {
      await handshake(s);
    } catch {
      // A failed hello either closed the pipe (and the close handler schedules
      // the next attempt) or set a terminal status; nothing else to do here.
      transition(() => {
        if (!terminal && !next.closed && status.state !== 'replacedHost') next.close({ code: 'closed' });
      });
    }
  }

  function onPipeClosed(closedPipe: HostPipe, reason: PipeCloseReason): void {
    if (pipe !== closedPipe) return;
    pipe = null;
    // Readiness does not survive the connection, whoever closed it (the peer,
    // the transport, or this client's own request deadline) and whether or not
    // the close says why: `ready` goes here, before any event this close
    // raises, not when the next attempt starts, which may be a minute. A route
    // that knows why it ended (an ssh that exited) says so; otherwise the close
    // is reported as a dropped connection. Scheduling the next attempt is what
    // says it, once.
    if (!terminal) {
      const failure = reason.failure ?? (status.state === 'ready' ? droppedFailure(reason) : undefined);
      if (failure) lastFailure = failure;
      scheduleReconnect();
    }
    for (const [reqId, request] of pending) {
      clearTimer(request.timer);
      request.reject(new HostConnectionLostError(reason));
      pending.delete(reqId);
    }
    if (scope && scope.pipe === closedPipe) { disposeScope(scope); scope = null; }
  }

  /** A connection that was working ended with no route diagnosis: the client's own timeout, or a plain close. */
  function droppedFailure(reason: PipeCloseReason): HostRouteFailure {
    return {
      code: 'connectionDropped',
      message: reason.message ?? `The connection to ${hostLabel} ended.`,
      action: 'Nimbalyst reconnects and catches up by itself.',
      transient: true,
    };
  }

  /** The scope still owns the connection and the client can still act on it. */
  function owning(s: ConnectionScope): boolean {
    return !terminal && scope === s && !s.disposed && pipe === s.pipe;
  }

  /**
   * Hello, decided in the frame listener. A host that refuses hello closes
   * the pipe right behind the refusal, so the close is processed before any
   * continuation of this send; deciding there, in pipe order, means the
   * refusal is what the person sees, not a reconnect loop. The same holds for
   * a hello that names a different host.
   */
  async function handshake(s: ConnectionScope): Promise<void> {
    type HelloOutcome = ReturnType<typeof decideHello>;
    const box: { outcome: HelloOutcome } = { outcome: null };
    await sendOnScope(s, hostClientHello(options) as unknown as Record<string, unknown> & { type: string }, HOST_CLIENT_CONTROL_TIMEOUT_MS, (frame) => { box.outcome = decideHello(s, frame); });
    const decided = box.outcome;
    if (!decided) return;
    if ('error' in decided) throw decided.error;
    if (!transition(() => owning(s))) return;
    await bindAndResume(s, decided.next, decided.previous);
  }

  /** Runs in the frame listener with the hello reply. */
  function decideHello(s: ConnectionScope, frame: HostFrame): { next: RouteBinding; previous: RouteBinding | null } | { error: Error } | null {
    if (!owning(s) || frame.type !== 'reply') return null;
    if (!frame.ok) {
      const error = frame.error;
      if (error.code === 'protocolUnsupported') {
        const action = error.action === 'updateHost' ? 'updateHost' : 'updateClient';
        becomeIncompatible(action, hostIncompatibleMessage(action, hostLabel), new HostRequestError(error), 'protocolUnsupported', error.message);
        return null;
      }
      return { error: new HostRequestError(error) };
    }
    const hello = frame.result as HostHelloResult;
    let previous: RouteBinding | null;
    try {
      // A binding this run holds but could not write counts as much as a saved one.
      previous = storeRead().binding ?? binding;
    } catch (error) {
      // Which host this route was bound to cannot be read: comparing against
      // nothing would let a replaced host in, so this connection is not used.
      return { error: storeUnreadable(error) };
    }
    const next: RouteBinding = { hostId: hello.host.hostId, hostName: hello.host.name, epoch: hello.epoch, bootId: hello.host.bootId, protocol: hello.protocol };
    s.offered = {
      capabilities: [...(hello.capabilities ?? [])],
      decisionKinds: [...(hello.decisionKinds ?? [])],
      ...(hello.providers ? { providers: [...hello.providers] } : {}),
    };
    if (previous && previous.hostId !== next.hostId) {
      becomeReplaced(previous.hostId, next);
      return null;
    }
    return { next, previous };
  }

  /**
   * Bind the route, reconcile, then become ready. The public status stays
   * `connecting` until the entries sent to an earlier boot have their status
   * read and applied and the same-boot sends are queued; `ready` and the
   * callers waiting for it come in that same commit. Before it, only this
   * pass sends on the connection (`sendOnScope`); public requests, Send again
   * and Check status wait for `ready`, so none of them can race the pass.
   */
  async function bindAndResume(s: ConnectionScope, next: RouteBinding, previous: RouteBinding | null): Promise<void> {
    const gen = storeGen;
    const live = () => owning(s) && storeGen === gen;
    const otherBoot = transition(() => {
      if (!live()) return null;
      type Bound = { kind: 'replaced'; previousHostId: string } | { kind: 'bound'; outbox: OutboxEntry[] };
      const held = binding;
      // Settled entries are never sent or read again: dropped with the binding
      // (after the host check), or skipped when that write fails.
      const owedNow = new Set(removalOwed);
      const decide = (state: HostClientState): Bound => {
        const bound = state.binding ?? held;
        return bound && bound.hostId !== next.hostId ? { kind: 'replaced', previousHostId: bound.hostId } : { kind: 'bound', outbox: state.outbox.filter((e) => !owedNow.has(e.id)) };
      };
      let bound: Bound;
      try {
        bound = storeUpdate<Bound>((state) => {
          const decided = decide(state);
          return decided.kind === 'replaced' ? { result: decided } : { next: { ...state, binding: next, outbox: decided.outbox }, result: decided };
        });
        if (bound.kind === 'bound') forgetOwed(owedNow);
      } catch (error) {
        reportStoreError('setBinding', undefined, error);
        let verified: HostClientState;
        try {
          verified = storeRead();
        } catch (readError) {
          // What is saved for this host cannot be confirmed: never ready on it.
          storeUnreadable(readError);
          s.pipe.close({ code: 'closed' });
          return null;
        }
        // The binding write failed cleanly and the store still reads: this
        // connection is served from the live binding. The next launch compares
        // against the older one, which only means a restart or epoch event that
        // already happened is reported again.
        bound = decide(verified);
      }
      if (bound.kind === 'replaced') {
        becomeReplaced(bound.previousHostId, next);
        return null;
      }
      binding = next;
      features = s.offered;
      // The reconnect budget is not reset here. A route that answers hello and
      // then fails what follows is still failing; it resets below, once the
      // outbox pass and every open session's repair have finished on this pipe.
      if (previous && previous.epoch !== next.epoch) emit({ type: 'epochChanged', previousEpoch: previous.epoch, epoch: next.epoch });
      if (previous && previous.bootId !== next.bootId) emit({ type: 'hostRestarted', previousBootId: previous.bootId, bootId: next.bootId });
      return bound.outbox
        .filter((entry) => entry.state === 'pending' && entry.sentOnBootId !== null && entry.sentOnBootId !== next.bootId)
        .map((entry) => ({ entry, ref: refTo(entry.id) }));
    });
    if (!otherBoot) return;
    // Sent to an earlier boot. Never resent by itself: the host process that
    // may or may not have stored it is gone, and the database may be a restore.
    const receipt: Receipt = { owned: otherBoot.length === 0 };
    const results = otherBoot.length > 0 ? await readStatus(s, otherBoot.map(({ entry }) => refFor(entry)), receipt) : [];
    const drained = transition(() => {
      // This pass sets up the connection, so it also needs the connection now.
      if (!live() || results === 'lost') return null; // Asked again on the next connection.
      otherBoot.forEach(({ entry, ref }, index) => {
        // Applied only to the entry as it was read; each write re-reads it.
        if (!commitTarget(receipt, ref, true)) return;
        if (results === 'failed') {
          // The host is answering but will not say. Still never resent: the
          // entry goes to the person with Check status and Send again.
          entryNeedsUser(entry, 'notConfirmed', `Could not check with ${next.hostName} whether this arrived before it restarted.`);
        } else {
          adoptStatus(entry, results[index], next);
        }
      });
      // What to send is read after those writes, from verified state; a store
      // that cannot say does not become ready.
      let outbox: OutboxEntry[];
      try {
        outbox = storeRead().outbox;
      } catch (error) {
        storeUnreadable(error);
        s.pipe.close({ code: 'closed' });
        return null;
      }
      // Same-boot and never-sent entries go out under the send bound.
      s.bound = true;
      const sends: Promise<void>[] = [];
      for (const entry of outbox) {
        if (entry.state !== 'pending' || removalOwed.has(entry.id)) continue;
        if (entry.sentOnBootId !== null && entry.sentOnBootId !== next.bootId) continue;
        if (entry.sentOnBootId === next.bootId && entry.sends >= HOST_CLIENT_MAX_RESEND_CONNECTIONS) {
          entryNeedsUser(entry, 'notConfirmed', `Not confirmed by ${next.hostName}.`);
          continue;
        }
        sends.push(queueTransmit(entry.id, sessionOf(entry)));
      }
      // The writes above may have left the store unable to say what it holds
      // (a write that landed unconfirmed); the last thing before ready is a
      // verified read, or the connection is not used.
      try {
        storeRead();
      } catch (error) {
        storeUnreadable(error);
        s.pipe.close({ code: 'closed' });
        return null;
      }
      setStatus({ state: 'ready', binding: next });
      const waiters = readyWaiters;
      readyWaiters = [];
      for (const waiter of waiters) waiter.resolve(next);
      // The one opened last is the one on screen: it goes first.
      const catchUps = [...openSessions.values()].sort((a, b) => b.opened - a.opened).map((open) => sendOpen(open.sessionId));
      return Promise.all([...sends, ...catchUps]);
    });
    if (!drained) return;
    await drained;
    // Every request above either got an answer or closed this pipe (each has
    // its timeout), so a pipe still open here has recovered.
    transition(() => {
      if (live() && !s.pipe.closed && status.state === 'ready') {
        attempt = 0;
        failingSince = null;
        lastFailure = null;
      }
    });
  }

  /**
   * What this client saved for the host cannot be read: the reason stays on
   * the status until a connection recovers fully, and the reconnect schedule
   * (with its bound) tries again. Returns the error for the hello path.
   */
  function storeUnreadable(error: unknown): Error {
    const cause = error instanceof Error ? error : new Error(String(error));
    const failure: HostConnectFailure = {
      code: 'storeUnreadable',
      message: cause.message,
    };
    lastFailure = failure;
    if (status.state === 'connecting' || status.state === 'idle') setStatus({ state: 'connecting', attempt, lastFailure: failure });
    return cause;
  }

  function stopReconnecting(): void {
    if (reconnectTimer !== null) { clearTimer(reconnectTimer); reconnectTimer = null; }
  }

  function rejectReady(error: Error): void {
    const waiters = readyWaiters;
    readyWaiters = [];
    for (const waiter of waiters) waiter.reject(error);
  }

  // -------------------------------------------------------------------------
  // Requests
  // -------------------------------------------------------------------------

  /**
   * Send a request. `apply`, when given, runs inside the frame listener with
   * the reply, before the pipe dispatches the frame behind it; the returned
   * promise settles later, in a continuation. `extend`, when given, is asked at
   * the deadline with the time waited so far: more than 0 is how much longer.
   */
  function send(current: HostPipe, frame: Record<string, unknown> & { type: string }, timeoutMs: number, apply?: (frame: HostFrame) => void, extend?: (waitedMs: number) => number): Promise<HostFrame> {
    const reqId = `r${++reqCounter}`;
    return new Promise<HostFrame>((resolve, reject) => {
      const outcome = current.send({ ...frame, reqId } as unknown as HostFrame);
      if (outcome === 'closed') { reject(new HostConnectionLostError({ code: 'closed' })); return; }
      if (outcome === 'tooLarge') {
        // Answered here and now, on this connection: tell `apply` it was answered.
        const refusal: HostError = { code: 'tooLarge', message: 'The request is larger than a frame may be.', retry: 'never' };
        apply?.({ type: 'reply', reqId, ok: false, error: refusal } as HostFrame);
        reject(new HostRequestError(refusal));
        return;
      }
      // A request that times out on an open pipe means the pipe is broken.
      // There is no per-request retry: the pipe closes and the reconnect path,
      // with its own bound, catches up.
      let waited = timeoutMs;
      const expire = () => transition(() => {
        const request = pending.get(reqId);
        if (!request) return;
        const more = extend?.(waited) ?? 0;
        if (more > 0) {
          waited += more;
          request.timer = setTimer(expire, more);
          return;
        }
        pending.delete(reqId);
        reject(new HostConnectionLostError({ code: 'timeout' }));
        current.close({ code: 'timeout', message: `No reply to ${frame.type} within ${waited} ms.` });
      });
      pending.set(reqId, { resolve, reject, timer: setTimer(expire, timeoutMs), ...(apply ? { apply } : {}) });
    });
  }

  /** The client's own sends on a connection, before and after `ready`. Refused once the scope no longer owns it. */
  function sendOnScope(s: ConnectionScope, frame: Record<string, unknown> & { type: string }, timeoutMs: number, apply?: (frame: HostFrame) => void, extend?: (waitedMs: number) => number): Promise<HostFrame> {
    if (!owning(s)) return Promise.reject(new HostConnectionLostError({ code: 'notConnected' }));
    return send(s.pipe, frame, timeoutMs, apply, extend);
  }

  /** A control request; `receipt`, when given, records whether its reply arrived while `s` owned the connection. */
  async function requestOnScope<T>(s: ConnectionScope, frame: Record<string, unknown> & { type: string }, receipt?: Receipt): Promise<T> {
    const response = await sendOnScope(s, frame, HOST_CLIENT_CONTROL_TIMEOUT_MS, receipt ? () => { receipt.owned = owning(s); } : undefined);
    const replyFrame = response as Extract<HostFrame, { type: 'reply' }>;
    if (!replyFrame.ok) throw new HostRequestError(replyFrame.error);
    return replyFrame.result as T;
  }

  /**
   * The one check in front of every result applied after an await, to the
   * store, a waiter or the event queue: the client is not terminal, the reply
   * arrived while its connection scope owned the connection (the receipt is
   * set in the frame listener, in pipe order), and, for an outbox entry, the
   * entry is still the one the work captured (`exact`: not written since).
   * A stamp alone proves which entry a result belongs to, not that the client
   * may still apply it.
   */
  function admitted(receipt: Receipt): boolean {
    return !terminal && receipt.owned;
  }

  /**
   * Whether a result may still be applied to the entry life `ref` was taken
   * from: admitted, the same store, the same life and, with `exact`, no write
   * since. Memory only: the write that applies the result re-reads the entry
   * inside `update`. Every ref names a life of at least 1 (`ensureStamp`) and
   * settling a life deletes its stamp, so a second result for a life this
   * client already resolved or failed is refused here, whether or not its
   * removal from the store has been confirmed.
   */
  function commitTarget(receipt: Receipt, ref: EntryRef, exact: boolean): boolean {
    if (!admitted(receipt) || ref.gen !== storeGen || removalOwed.has(ref.id)) return false;
    const stamp = stampOf(ref.id);
    return stamp.life === ref.life && (!exact || stamp.version === ref.version);
  }

  /** The connection a public request may use: one that has finished its pass and is `ready`. */
  function readyScope(): ConnectionScope | null {
    return status.state === 'ready' && scope && scope.bound && owning(scope) ? scope : null;
  }

  function control<T>(frame: Record<string, unknown> & { type: string }): Promise<T> {
    return transition(() => {
      if (terminal) return Promise.reject(terminal.error);
      const s = readyScope();
      if (!s) return Promise.reject(new HostConnectionLostError({ code: 'notConnected' }));
      return requestOnScope<T>(s, frame);
    });
  }

  function onFrame(frame: HostFrame): void {
    const reqId = (frame as { reqId?: unknown }).reqId;
    if ((frame.type === 'reply' || frame.type === 'page' || frame.type === 'unavailable') && typeof reqId === 'string') {
      const request = pending.get(reqId);
      if (request) {
        pending.delete(reqId);
        clearTimer(request.timer);
        if (request.apply) {
          try { request.apply(frame); } catch (error) { console.error('[hostClient] applying a reply threw', error); }
        }
        request.resolve(frame);
      }
      return;
    }
    switch (frame.type) {
      case 'live': applyLive(frame); return;
      case 'sessionState': applyState(frame.state); return;
      // Before the host is bound it may be another host's news.
      case 'devicesChanged': if (readyScope()) emit({ type: 'devicesChanged', change: frame }); return;
      case 'paused': endOpen(frame.sessionId); emit({ type: 'paused', sessionId: frame.sessionId, reason: 'evicted' }); return;
      default: return;
    }
  }

  /** Show a state unless one at least as new from this boot was already shown. */
  function applyState(state: HostSessionState): void {
    if (!binding || state.bootId !== binding.bootId) return;
    const last = lastState.get(state.sessionId);
    if (last && last.bootId === state.bootId && state.rev <= last.rev) return;
    lastState.set(state.sessionId, { bootId: state.bootId, rev: state.rev });
    emit({ type: 'sessionState', state });
  }

  // -------------------------------------------------------------------------
  // Outbox entries: versioned writes
  // -------------------------------------------------------------------------

  /**
   * Every outbox write is one `store.update` that decides from the entry as
   * stored; after it commits, `stampEntry` stamps the entry, and
   * `settleEntry` deletes its stamp: `life` changes when it is created or
   * settled, `version` on any write. `storeGen` changes when the store is swapped. A worker that awaits
   * (a send, a status read) captures a ref first and applies its result only
   * when `commitTarget` passes, so an older result never lands on a newer
   * state: a removed or recreated entry, a resend, another status read, or
   * another host's store. Stamps are this client's own: one client owns a
   * store at a time.
   */
  const stamps = new Map<string, { life: number; version: number }>();
  let stampSeq = 0;
  let storeGen = 0;
  /**
   * Ids whose life this client resolved or failed in this process and whose
   * removal from the store it has not confirmed. Such an entry has one
   * future: removal. It is invisible to every decision (`clientUpdate`,
   * `bindAndResume`, `checkStatus`), so it is never sent, status-read,
   * joined, reset or handed to the person again; a new request under the id
   * replaces it. Added only by `settleEntry`; an id leaves when a verified
   * write drops it or a verified read shows it gone, when a save under the id
   * could not be verified (that save may be on disk, and is never dropped on
   * a guess), and with the store on a replaced host. Memory only.
   */
  const removalOwed = new Set<string>();
  /** The one removal retry timer, and how many it has fired since an id last became owed. */
  let removalTimer: unknown = null;
  let removalAttempts = 0;
  /** The store could not say what it holds at its last use (an unverified write or read). */
  let storeUnknown = false;

  function stampOf(id: string): { life: number; version: number } {
    return stamps.get(id) ?? { life: 0, version: 0 };
  }

  /**
   * The entry's stamp, giving an entry this client never stamped (one read
   * from the store) a life of its own first. Every ref and send item names a
   * life of at least 1, so the deleted stamp of a settled life fences every
   * late result for it.
   */
  function ensureStamp(id: string): { life: number; version: number } {
    let stamp = stamps.get(id);
    if (!stamp) {
      stampSeq += 1;
      stamp = { life: stampSeq, version: stampSeq };
      stamps.set(id, stamp);
    }
    return stamp;
  }

  function refTo(id: string): EntryRef {
    return { gen: storeGen, id, ...ensureStamp(id) };
  }

  /** Stamp an entry after a write to it committed. */
  function stampEntry(id: string, created: boolean): EntryRef {
    stampSeq += 1;
    stamps.set(id, { life: created ? stampSeq : (stampOf(id).life || stampSeq), version: stampSeq });
    return refTo(id);
  }

  /** The session an entry is for; null for a new session's create. */
  function sessionOf(entry: OutboxEntry): string | null {
    const request = entry.request as { sessionId?: unknown };
    return entry.op !== 'createSession' && typeof request.sessionId === 'string' ? request.sessionId : null;
  }

  /** The entry's life is over in this client: its stamp goes (fencing late results), and its removal is owed. */
  function settleEntry(id: string): void {
    stamps.delete(id);
    if (!removalOwed.has(id)) {
      removalOwed.add(id);
      removalAttempts = 0;
    }
    drainOwedRemovals(id);
  }

  function forgetOwed(ids: Iterable<string>): void {
    for (const id of ids) removalOwed.delete(id);
    if (removalOwed.size === 0) stopRemovalRetry();
  }

  /**
   * Remove every owed entry from the store in one write, after the host
   * check (a store bound to another host gets nothing). Ids it does not hold
   * leave the set with nothing written. A failure is reported and retried on
   * the client's one timer, a bounded number of times; a closed store or one
   * another writer took is not retried.
   */
  function drainOwedRemovals(reportId?: string): void {
    if (removalOwed.size === 0) return;
    const owedNow = new Set(removalOwed);
    const live = binding;
    try {
      const done = storeUpdate<boolean>((state) => {
        if (live && state.binding && state.binding.hostId !== live.hostId) return { result: false };
        const kept = state.outbox.filter((e) => !owedNow.has(e.id));
        return kept.length === state.outbox.length ? { result: true } : { next: { ...state, outbox: kept }, result: true };
      });
      if (done) forgetOwed(owedNow);
    } catch (error) {
      reportStoreError('removeOutbox', reportId, error);
      const name = (error as { name?: unknown } | null)?.name;
      if (name !== 'HostStoreLockedError' && name !== 'HostStoreClosedError') scheduleRemovalRetry();
    }
  }

  function scheduleRemovalRetry(): void {
    if (terminal || removalTimer !== null || removalOwed.size === 0 || removalAttempts >= HOST_CLIENT_REMOVAL_RETRY_ATTEMPTS) return;
    removalAttempts += 1;
    removalTimer = setTimer(() => transition(() => {
      removalTimer = null;
      if (!terminal) drainOwedRemovals();
    }), removalRetryMs);
  }

  function stopRemovalRetry(): void {
    if (removalTimer !== null) { clearTimer(removalTimer); removalTimer = null; }
  }

  // -------------------------------------------------------------------------
  // Outbox outcomes: store, then waiters, then the event
  // -------------------------------------------------------------------------

  function settleOutbox(id: string, outcome: { ok: true; value: unknown } | { ok: false; error: Error }): void {
    const waiters = outboxWaiters.get(id) ?? [];
    outboxWaiters.delete(id);
    for (const waiter of waiters) {
      if (outcome.ok) waiter.resolve(outcome.value);
      else waiter.reject(outcome.error);
    }
  }

  /** Settle every waiting caller with an error; the entries themselves stay. */
  function failAllOutboxWaiters(errorFor: (id: string) => Error): void {
    for (const id of [...outboxWaiters.keys()]) settleOutbox(id, { ok: false, error: errorFor(id) });
  }

  function addWaiter<T>(id: string): { promise: Promise<T>; waiter: OutboxWaiter } {
    let waiter!: OutboxWaiter;
    const promise = new Promise<T>((resolve, reject) => {
      waiter = { resolve: resolve as (value: unknown) => void, reject };
    });
    const list = outboxWaiters.get(id) ?? [];
    list.push(waiter);
    outboxWaiters.set(id, list);
    return { promise, waiter };
  }

  function waitForOutbox<T>(id: string): Promise<T> {
    return addWaiter<T>(id).promise;
  }

  /** Take one waiter back; false when an outcome already settled it. */
  function removeWaiter(id: string, waiter: OutboxWaiter): boolean {
    const list = outboxWaiters.get(id);
    const index = list?.indexOf(waiter) ?? -1;
    if (!list || index < 0) return false;
    list.splice(index, 1);
    if (list.length === 0) outboxWaiters.delete(id);
    return true;
  }

  // Once per life: every caller reaches these through `commitTarget`, which
  // refuses a life `settleEntry` ended.
  function resolveEntry(entry: OutboxEntry, result: unknown): void {
    settleEntry(entry.id);
    settleOutbox(entry.id, { ok: true, value: result });
    emit({ type: 'outboxResolved', entry, result });
  }

  function failEntry(entry: OutboxEntry, error: HostRequestError): void {
    settleEntry(entry.id);
    settleOutbox(entry.id, { ok: false, error });
    emit({ type: 'outboxFailed', entry, error: error.error });
  }

  /**
   * The entry now waits for the person, in the state `change` makes from the
   * entry as stored. A caller waiting on it gets that as its outcome; the
   * entry stays for Send again, which makes a new waiter. An entry the store
   * verifiably no longer holds is left gone and nothing is reported. When the
   * write fails the stored entry keeps its older state; the caller is still
   * told the host's outcome (from `fallback`, what the work was about), and
   * the next connection's pass treats the older state by the resend rules.
   */
  function entryWaits(fallback: OutboxEntry, change: (stored: OutboxEntry) => OutboxEntry): void {
    // A settled life is never handed to the person, even when the store cannot be written.
    if (removalOwed.has(fallback.id)) return;
    const box: { written: OutboxEntry | null } = { written: null };
    const saved = storeWrite('putOutbox', fallback.id, () => {
      box.written = clientUpdate((state) => {
        const stored = state.outbox.find((e) => e.id === fallback.id);
        if (!stored) return { result: null };
        const next = change(stored);
        return { next: { ...state, outbox: replaceOutboxEntry(state.outbox, next) }, result: next };
      });
    });
    if (box.written) stampEntry(fallback.id, false);
    else if (saved) return;
    const told = box.written ?? change(fallback);
    settleOutbox(told.id, needsUserOutcome(told));
    emit({ type: 'outboxNeedsUser', entry: told });
  }

  function entryNeedsUser(fallback: OutboxEntry, state: 'needsUser' | 'notConfirmed', message: string): void {
    entryWaits(fallback, (stored) => {
      const { refusal: _refusal, ...rest } = stored;
      return { ...rest, state, message };
    });
  }

  /**
   * Refused with `afterState`: the host stored nothing, so the entry is kept,
   * with its id and body, for Send again once the person fixes the cause.
   * The rule is the retry class, not the error code.
   */
  function entryRefused(fallback: OutboxEntry, refusal: HostError): void {
    entryWaits(fallback, (stored) => ({ ...stored, state: 'refused', message: refusal.message, refusal }));
  }

  /** What a caller waiting on an entry that needs the person is told: an answer outcome, or the unconfirmed error. */
  function needsUserOutcome(entry: OutboxEntry): { ok: true; value: HostAnswerOutcome } | { ok: false; error: Error } {
    const message = entry.message ?? '';
    if (entry.state === 'refused' && entry.refusal) {
      if (entry.op === 'answerDecision') return { ok: true, value: { ...answerIds(entry), outcome: 'refused', refusal: entry.refusal } };
      return { ok: false, error: new HostOutboxUnconfirmedError(entry.id, 'refused', message, entry.refusal) };
    }
    const state = entry.state === 'notConfirmed' ? 'notConfirmed' : 'needsUser';
    if (entry.op === 'answerDecision') {
      return { ok: true, value: state === 'notConfirmed'
        ? { ...answerIds(entry), outcome: 'notConfirmed', message }
        : { ...answerIds(entry), outcome: 'notRecorded', message } };
    }
    return { ok: false, error: new HostOutboxUnconfirmedError(entry.id, state, message) };
  }

  // -------------------------------------------------------------------------
  // Outbox sends
  // -------------------------------------------------------------------------

  // Outbox sends go through one queue per connection with at most
  // HOST_CLIENT_OUTBOX_CONCURRENCY in flight, below the host's per-connection
  // limit, so a full outbox drains instead of tripping `busy` on most of it.
  // The queue, its busy waits and its in-flight count belong to the
  // connection scope and end with it (see `disposeScope`). A send item belongs
  // to one entry life and is retired inside the transition that settles it.

  // A live item is what makes an entry `active` (`outboxLife`): creating or
  // retiring one is reported (`outboxChanged`).
  function finishItem(s: ConnectionScope, item: SendItem): void {
    if (item.finished) return;
    item.finished = true;
    if (s.queued.get(item.id) === item) s.queued.delete(item.id);
    emit({ type: 'outboxChanged', sessionId: item.sessionId });
    item.resolve();
  }

  /**
   * Queue one send of the entry's current life on this connection. A live
   * item for that life is joined (its send, busy wait or reply settles the
   * entry); an item for an earlier life does not count. Resolves once the item
   * is retired: settled, kept for later, or the connection went; with no
   * connection, or for a settled life, at once.
   */
  function queueTransmit(id: string, sessionId: string | null): Promise<void> {
    const s = scope;
    if (!s || s.disposed || removalOwed.has(id)) return Promise.resolve();
    const life = ensureStamp(id).life;
    const existing = s.queued.get(id);
    if (existing && !existing.finished && existing.life === life) return existing.done;
    let resolve!: () => void;
    const done = new Promise<void>((r) => { resolve = r; });
    const item: SendItem = { id, life, finished: false, done, resolve, sessionId };
    s.queued.set(id, item);
    s.sendQueue.push(item);
    emit({ type: 'outboxChanged', sessionId });
    pumpOutbox(s);
    return done;
  }

  function pumpOutbox(s: ConnectionScope): void {
    while (!s.disposed && s.outboxInFlight < HOST_CLIENT_OUTBOX_CONCURRENCY && s.sendQueue.length > 0) {
      const item = s.sendQueue.shift()!;
      if (item.finished) continue;
      const current = binding;
      if (stampOf(item.id).life !== item.life || removalOwed.has(item.id) || !current || !s.bound || !owning(s)) { finishItem(s, item); continue; }
      // Which boot it goes to is on disk before it goes, or it does not go.
      // Only an entry still pending, and not sent to another boot, is sent.
      let decided: { kind: 'send' | 'otherBoot'; entry: OutboxEntry } | null;
      try {
        decided = clientUpdate<typeof decided>((state) => {
          const stored = state.outbox.find((e) => e.id === item.id);
          if (!stored || stored.state !== 'pending') return { result: null };
          if (stored.sentOnBootId !== null && stored.sentOnBootId !== current.bootId) return { result: { kind: 'otherBoot', entry: stored } };
          const next: OutboxEntry = { ...stored, sentOnBootId: current.bootId, sends: stored.sends + 1, state: 'pending' };
          return { next: { ...state, outbox: replaceOutboxEntry(state.outbox, next) }, result: { kind: 'send', entry: next } };
        });
      } catch (error) {
        finishItem(s, item);
        // Not sent. What the caller is told comes from what the store holds (pending: queued).
        settleOutbox(item.id, { ok: false, error: failedWriteError(item.id, error) });
        retrySendRecord(s, item, error);
        continue;
      }
      s.sendRetries.delete(item.id);
      if (!decided) { finishItem(s, item); continue; }
      if (decided.kind === 'otherBoot') {
        // Sent to an earlier boot and still pending (its outcome could not be
        // written when this connection was set up). Never resent: a status
        // read on this connection decides it, for every caller joined to it.
        finishItem(s, item);
        askOtherBoot(s, decided.entry, current);
        continue;
      }
      const sending = decided.entry;
      const ref = stampEntry(item.id, false);
      // The send record is on disk (`wasSent`).
      emit({ type: 'outboxChanged', sessionId: item.sessionId });
      // The item follows the entry's life, so a later queueTransmit joins it.
      item.life = ref.life;
      s.outboxInFlight += 1;
      void transmit(s, item, sending, current, ref);
    }
  }

  /** A send of the entry is queued, in flight or waiting out a busy reply on `s`, or a status read for it is out. */
  function onItsWay(s: ConnectionScope, id: string): boolean {
    const item = s.queued.get(id);
    return (!!item && !item.finished) || s.statusReads.has(id);
  }

  /**
   * The send record failed, so the entry was not sent and nothing on this
   * connection would send it: queue it again shortly, a bounded number of
   * times per entry life. Owned by the connection, like a busy wait: a drop,
   * `close()` or a replaced host ends it, and the next connection's pass sends
   * the entry by the resend rules. When it comes due the entry must still be
   * the same life in the same store, neither owed its removal nor on its way;
   * `pumpOutbox` then decides from the entry as stored. Not for a store this
   * client may no longer write.
   */
  function retrySendRecord(s: ConnectionScope, item: SendItem, error: unknown): void {
    const name = (error as { name?: unknown } | null)?.name;
    if (name === 'HostStoreLockedError' || name === 'HostStoreClosedError' || error instanceof RouteReplacedError) return;
    const { id, life, sessionId } = item;
    const known = s.sendRetries.get(id);
    const retry: SendRetry = known?.life === life ? known : { life, tries: 0, waiting: false };
    s.sendRetries.set(id, retry);
    if (retry.waiting || retry.tries >= HOST_CLIENT_SEND_RETRY_ATTEMPTS) return;
    retry.tries += 1;
    retry.waiting = true;
    const gen = storeGen;
    scopeTimer(s, sendRetryMs, () => {
      // Send again since: that send, and its own retry, decide.
      if (s.sendRetries.get(id) !== retry) return;
      retry.waiting = false;
      if (readyScope() !== s || storeGen !== gen || removalOwed.has(id) || stampOf(id).life !== life || onItsWay(s, id)) return;
      void queueTransmit(id, sessionId);
    }, () => {});
  }

  /**
   * One send of one entry life. Its outcome, the entry's store and waiters,
   * the item's retirement or busy wait, and the next pump all commit in one
   * transition, behind `commitTarget`. A reply to a send of the same key stays
   * the entry's after a Send again or a status read touched it (same life);
   * a removed or recreated entry, another host's store, a reply that arrived
   * after the connection ended, and a terminal client get nothing.
   */
  async function transmit(s: ConnectionScope, item: SendItem, entry: OutboxEntry, current: RouteBinding, ref: EntryRef): Promise<void> {
    const receipt: Receipt = { owned: false };
    let raw: unknown;
    let failure: unknown = null;
    try {
      raw = await requestOnScope(s, { ...entry.request, type: entry.op, epoch: current.epoch } as Record<string, unknown> & { type: string }, receipt);
    } catch (error) {
      failure = error;
    }
    transition(() => {
      s.outboxInFlight -= 1;
      // The entry this send carried; each write below re-reads it from the store.
      const latest = commitTarget(receipt, ref, false) ? entry : null;
      if (!latest) {
        // Lost, superseded or terminal: nothing applies. The entry, if it is
        // still there, is the next connection's to send or ask about.
        finishItem(s, item);
      } else if (failure === null) {
        resolveEntry(latest, latest.op === 'answerDecision' ? answerOutcomeFromResult(raw as HostAnswerDecisionResult) : raw);
        finishItem(s, item);
      } else if (!(failure instanceof HostRequestError)) {
        finishItem(s, item);
      } else {
        const refusal = latest.op === 'answerDecision' ? answerOutcomeFromError(answerIds(latest), failure.error) : null;
        if (refusal) {
          // A refusal about the answer is an outcome the caller shows, not a failure.
          resolveEntry(latest, refusal);
          finishItem(s, item);
        } else if (failure.error.retry === 'sameId') {
          // The host did not take it (busy) and asks for the same id again.
          retryLater(s, item, latest, current.hostName);
        } else if (failure.error.retry === 'afterState') {
          // Not taken until something on the host changes; kept for the person.
          finishItem(s, item);
          entryRefused(latest, failure.error);
        } else {
          failEntry(latest, failure);
          finishItem(s, item);
        }
      }
      pumpOutbox(s);
    });
  }

  /**
   * The status read the connection pass makes for an entry sent to an
   * earlier boot, made for a caller that joined it later: recorded resolves
   * it, not recorded hands it to the person, a host that will not say leaves
   * it not confirmed. One read at a time per entry on a connection: a later
   * joiner reads again if that outcome could not be written. A connection
   * that ends first leaves it to the next connection's pass.
   */
  function askOtherBoot(s: ConnectionScope, entry: OutboxEntry, current: RouteBinding): void {
    if (removalOwed.has(entry.id) || s.statusReads.has(entry.id)) return;
    s.statusReads.add(entry.id);
    emit({ type: 'outboxChanged', sessionId: sessionOf(entry) });
    const ref = refTo(entry.id);
    const receipt: Receipt = { owned: false };
    void readStatus(s, [refFor(entry)], receipt).then((results) => transition(() => {
      s.statusReads.delete(entry.id);
      emit({ type: 'outboxChanged', sessionId: sessionOf(entry) });
      if (results === 'lost' || !commitTarget(receipt, ref, true)) return;
      if (results === 'failed') entryNeedsUser(entry, 'notConfirmed', `Could not check with ${current.hostName} whether this arrived before it restarted.`);
      else adoptStatus(entry, results[0], current);
    }));
  }

  function retryLater(s: ConnectionScope, item: SendItem, entry: OutboxEntry, hostName: string): void {
    // Every send counts toward the same bound as a same-boot resend. The item
    // is retired before the event, so a Send again from a listener schedules
    // a new one.
    if (entry.sends >= HOST_CLIENT_MAX_RESEND_CONNECTIONS) {
      finishItem(s, item);
      entryNeedsUser(entry, 'notConfirmed', `Not confirmed by ${hostName}.`);
      return;
    }
    // Owned by the connection: if it closes first, the wait is cancelled and
    // the item finished, so the next connection's outbox pass sends the entry.
    scopeTimer(s, HOST_CLIENT_BUSY_RETRY_MS, () => {
      if (item.finished) return;
      s.sendQueue.unshift(item);
      pumpOutbox(s);
    }, () => finishItem(s, item));
  }

  /**
   * Read `getOperationStatus` for entries sent to an earlier boot. A refusal
   * on a live pipe is retried, HOST_CLIENT_STATUS_READ_ATTEMPTS reads in all,
   * HOST_CLIENT_BUSY_RETRY_MS apart; `never` refusals are not retried.
   * `lost`: the connection went and the next one asks again. `failed`: the
   * bound was reached on a live pipe.
   */
  async function readStatus(s: ConnectionScope, refs: HostOperationRef[], receipt: Receipt): Promise<HostOperationStatus[] | 'lost' | 'failed'> {
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await requestOnScope<{ results: HostOperationStatus[] }>(s, { type: 'getOperationStatus', ops: refs }, receipt);
        return result.results;
      } catch (error) {
        if (!(error instanceof HostRequestError)) return 'lost';
        if (error.error.retry === 'never' || attempt >= HOST_CLIENT_STATUS_READ_ATTEMPTS) return 'failed';
      }
      const waited = await new Promise<boolean>((resolve) => transition(() => {
        scopeTimer(s, HOST_CLIENT_BUSY_RETRY_MS, () => resolve(true), () => resolve(false));
      }));
      if (!waited) return 'lost';
    }
  }

  /**
   * Apply what the host recorded for one entry: adopt it, or hand the entry
   * to the person. `entry` is what the read was about; a write re-reads it.
   */
  function adoptStatus(entry: OutboxEntry, result: HostOperationStatus | undefined, current: RouteBinding): void {
    if (result?.op === 'answerDecision' && result.outcome !== 'notRecorded') {
      resolveEntry(entry, answerOutcomeFromStatus(result));
      return;
    }
    if (result && result.op !== 'answerDecision' && 'recorded' in result && result.recorded) {
      resolveEntry(entry, result.op === 'createSession'
        ? { sessionId: result.sessionId, created: false, ...(result.initialPromptId ? { initialPromptId: result.initialPromptId } : {}) }
        : { promptId: result.promptId, status: result.status, duplicate: true });
      return;
    }
    // Not recorded. Refused before, and as expected not recorded: still the
    // refusal, with its reason. Otherwise the person decides.
    entryWaits(entry, (stored) => {
      if (stored.state === 'refused' && stored.refusal) return { ...stored, state: 'refused', message: stored.refusal.message };
      const { refusal: _refusal, ...rest } = stored;
      const message = stored.sentOnBootId === current.bootId
        ? `${current.hostName} has no record of this.`
        : `${current.hostName} has no record of this. It restarted before confirming it.`;
      return { ...rest, state: 'needsUser', message };
    });
  }

  function answerIds(entry: OutboxEntry): { decisionId: string; answerId: string } {
    const request = entry.request as Omit<HostAnswerDecisionRequest, 'reqId' | 'epoch'>;
    return { decisionId: request.decisionId, answerId: request.answerId };
  }

  function refFor(entry: OutboxEntry): HostOperationRef {
    if (entry.op === 'createSession') return { op: 'createSession', requestId: entry.id };
    if (entry.op === 'answerDecision') {
      const request = entry.request as Omit<HostAnswerDecisionRequest, 'reqId' | 'epoch'>;
      return { op: 'answerDecision', sessionId: request.sessionId, decisionId: request.decisionId, answerId: request.answerId };
    }
    const request = entry.request as Omit<HostSubmitPromptRequest, 'reqId' | 'epoch'>;
    return { op: 'submitPrompt', sessionId: request.sessionId, promptId: request.promptId };
  }

  /** The operation an entry asks for, without what differs between two submissions of it (`sentAt`). */
  function operationKey(op: OutboxOp, request: OutboxEntry['request']): string {
    const { sentAt: _sentAt, ...rest } = request as Record<string, unknown>;
    return `${op} ${canonicalJson(rest)}`;
  }

  /**
   * A repeated id. The id is the operation's idempotency key, so the same
   * operation under it is the same entry, one rule for submit, create and
   * answer: an identical repeat of a pending entry joins that entry and its
   * life (one send, one outcome for every caller); an identical repeat of an
   * entry that needs the person is told that entry's outcome at once and
   * changes nothing (the entry and its boot stamp stay; only Send again sends
   * it, and Check status reads it), since a client cannot tell a person's
   * second tap from a retry loop. A different operation under an id already in
   * the outbox is refused; it never replaces another operation's entry.
   * A settled leftover under the id (`removalOwed`) is not an entry here: the
   * new request replaces it in the same commit, whatever its body, as if its
   * removal had landed, and it does not count toward the bound.
   * All of it is decided inside one `update` from the outbox as stored, as is
   * the outbox bound.
   */
  function enqueue<T>(entry: OutboxEntry): Promise<T> {
    return transition(() => {
      if (terminal) return Promise.reject(terminal.error);
      type Enqueued =
        | { kind: 'conflict' }
        | { kind: 'full' }
        | { kind: 'existingPending' }
        | { kind: 'existingWaiting'; entry: OutboxEntry }
        | { kind: 'created' };
      let decided: Enqueued;
      try {
        // Persisted before it is sent, so a client that dies mid-send still
        // knows the request exists and which boot to ask about.
        decided = clientUpdate<Enqueued>((state) => {
          const existing = state.outbox.find((e) => e.id === entry.id);
          if (existing) {
            if (operationKey(existing.op, existing.request) !== operationKey(entry.op, entry.request)) return { result: { kind: 'conflict' } };
            if (existing.state === 'pending') return { result: { kind: 'existingPending' } };
            return { result: { kind: 'existingWaiting', entry: existing } };
          }
          if (state.outbox.length >= HOST_CLIENT_MAX_OUTBOX) return { result: { kind: 'full' } };
          return { next: { ...state, outbox: [...state.outbox, entry] }, result: { kind: 'created' } };
        });
      } catch (error) {
        const failure = failedWriteError(entry.id, error, entry);
        // A save over a settled leftover that may have landed: the entry under
        // the id may be this new request, so its removal is no longer owed
        // (nothing is dropped on a guess). If the save did not land, the
        // leftover is an ordinary saved entry again, as after a restart: Send
        // again sends it under the same id, which the host takes once.
        // `notSaved`: nothing new is on disk, and the removal stays owed.
        if (failure instanceof HostStoreWriteError && failure.disposition === 'unverified' && removalOwed.delete(entry.id)) {
          if (removalOwed.size === 0) stopRemovalRetry();
          emit({ type: 'outboxChanged', sessionId: sessionOf(entry), countChanged: true });
        }
        return Promise.reject(failure);
      }
      switch (decided.kind) {
        case 'conflict': return Promise.reject(differentRequestError(entry.id));
        case 'full': return Promise.reject(new HostOutboxFullError());
        case 'existingWaiting': {
          const told = needsUserOutcome(decided.entry);
          return (told.ok ? Promise.resolve(told.value) : Promise.reject(told.error)) as Promise<T>;
        }
        case 'existingPending': {
          const joined = waitForOutbox<T>(entry.id);
          if (readyScope() && binding) void queueTransmit(entry.id, sessionOf(entry));
          return joined;
        }
        case 'created': {
          // A new life, also when it replaced a settled leftover under the id.
          stampEntry(entry.id, true);
          emit({ type: 'outboxChanged', sessionId: sessionOf(entry), countChanged: true });
          // Before `ready`, the connection's pass picks it up.
          const result = waitForOutbox<T>(entry.id);
          if (readyScope() && binding) void queueTransmit(entry.id, sessionOf(entry));
          return result;
        }
      }
    });
  }

  async function getOperationStatus(ops: HostOperationRef[]): Promise<HostOperationStatus[]> {
    const result = await control<{ results: HostOperationStatus[] }>({ type: 'getOperationStatus', ops });
    return result.results;
  }

  // -------------------------------------------------------------------------
  // Transcript
  // -------------------------------------------------------------------------

  function emptyRange(epoch: string): CachedRange {
    return { epoch, rows: [], cursor: 0, tailSeq: 0 };
  }

  /** Only `cursor` and `anchor` say where the range ends; a store may trim `rows` from the front. */
  function appendRows(range: CachedRange, messages: HostTranscriptEntry[]): void {
    for (const message of messages) {
      if (message.seq <= range.cursor) continue;
      range.rows.push(message);
      range.cursor = message.seq;
      range.anchor = { seq: message.seq, createdAt: message.createdAt };
    }
  }

  /** A transcript event, delivered only if the session is still open with the same token by then. */
  function emitTranscript(sessionId: string, range: CachedRange, what: { live: boolean; replaced: boolean; caughtUp: boolean }): void {
    const open = openSessions.get(sessionId);
    emit({ type: 'transcript', sessionId, range, ...what }, () => open !== undefined && openSessions.get(sessionId) === open);
  }

  /** Store a range and return what the store kept, which may be fewer rows: rows it trimmed from the front are older rows the host has. */
  function keepRange(sessionId: string, range: CachedRange): CachedRange {
    const front = range.rows[0]?.seq ?? 0;
    store.setRange(sessionId, range);
    const kept = store.getRange(sessionId) ?? range;
    const open = openSessions.get(sessionId);
    if (open && (kept.rows[0]?.seq ?? 0) > front) open.hasOlder = true;
    return kept;
  }

  /**
   * One place in line for a catch-up request. A reconnect catches up every
   * open session, and on a slow link eight first pages at once would keep the
   * reply to a person's answer waiting behind all of them, so at most
   * RELAY_CATCH_UP_CONCURRENCY are out, over every route. The session on
   * screen goes first, then the sessions not yet opened again (their status
   * and questions come with that reply), then the rest of what each missed.
   *
   * Null: it has its place now, and sends. Otherwise a promise of whether it
   * got one. A place is given back with `catchUpDone` once the request is
   * answered, also when its session was closed meanwhile: it is the requests
   * out that are counted. `holding`: the caller has a place from the page
   * before and offers it back, to get it again unless another goes first.
   */
  function catchUpTurn(s: ConnectionScope, open: OpenToken, first: boolean, holding = false): Promise<boolean> | null {
    if (s.disposed) {
      if (holding) catchUpDone(s);
      return Promise.resolve(false);
    }
    if (holding && s.catchUpWaiting.length === 0) return null;
    if (!holding && s.catchUpOut < RELAY_CATCH_UP_CONCURRENCY) { s.catchUpOut += 1; return null; }
    const turn = new Promise<boolean>((resolve) => { s.catchUpWaiting.push({ open, first, go: resolve }); });
    if (holding) catchUpDone(s);
    return turn;
  }

  function catchUpDone(s: ConnectionScope): void {
    s.catchUpOut -= 1;
    if (s.disposed) return;
    let onScreen = 0;
    for (const open of openSessions.values()) onScreen = Math.max(onScreen, open.opened);
    const rank = (waiter: CatchUpWaiter) => (waiter.open.opened === onScreen ? 2 : waiter.first ? 1 : 0);
    while (s.catchUpOut < RELAY_CATCH_UP_CONCURRENCY && s.catchUpWaiting.length > 0) {
      let next = 0;
      for (let i = 1; i < s.catchUpWaiting.length; i++) {
        const better = rank(s.catchUpWaiting[i]) - rank(s.catchUpWaiting[next]) || s.catchUpWaiting[i].open.opened - s.catchUpWaiting[next].open.opened;
        if (better > 0) next = i;
      }
      const [waiter] = s.catchUpWaiting.splice(next, 1);
      // Its session was closed or opened again since: nothing to send, and no place taken.
      if (openSessions.get(waiter.open.sessionId) !== waiter.open) { waiter.go(false); continue; }
      s.catchUpOut += 1;
      waiter.go(true);
    }
  }

  /** Open (or reopen) a session and catch it up. Resolves when that has an answer, the pipe went, or the session was closed. */
  async function sendOpen(sessionId: string): Promise<void> {
    const s = readyScope();
    const open = openSessions.get(sessionId);
    if (!s || !open || !binding) return;
    const turn = catchUpTurn(s, open, true);
    if (turn && !(await turn)) return;
    let frame: HostFrame | null = null;
    try {
      frame = await transition(() => {
        // Closed or opened again between its turn coming and this.
        if (openSessions.get(sessionId) !== open) return null;
        const cached = store.getRange(sessionId);
        // `have` names the newest row held, which is always a row the host sent.
        const have = cached?.anchor ? { epoch: cached.epoch, headSeq: cached.anchor.seq, headCreatedAt: cached.anchor.createdAt } : undefined;
        return sendOnScope(s, { type: 'open', sessionId, ...(have ? { have } : {}) }, HOST_CLIENT_PAGE_TIMEOUT_MS, (reply) => {
          // A reply for an open that was closed or replaced since is dropped.
          if (openSessions.get(sessionId) === open) applyOpenReply(sessionId, Boolean(have), reply);
        });
      });
    } catch {
      // Re-sent on the next connection.
    }
    if (frame?.type === 'page' && frame.hasNewer && openSessions.get(sessionId) === open) await pullNewer(sessionId, frame.headSeq, s);
    else transition(() => catchUpDone(s));
  }

  /**
   * Install the reply to an open. Runs in the frame listener, so a live frame
   * right behind this page (or behind a reset to another epoch) is applied to
   * the range installed here, not dropped for want of one.
   */
  function applyOpenReply(sessionId: string, hadAnchor: boolean, frame: HostFrame): void {
    if (frame.type === 'unavailable') { emit({ type: 'unavailable', sessionId, reason: frame.reason }); return; }
    if (frame.type !== 'page') return;
    if (frame.state) applyState(frame.state);
    // Read now, not when the open was sent: live frames of an earlier
    // subscription on this pipe may have advanced it since.
    const latest = store.getRange(sessionId);
    let range: CachedRange;
    const replaced = !hadAnchor || frame.reset || !latest;
    if (replaced) {
      // No cache, or the host no longer has our anchor (a restore, a different
      // database): replace the range with what the host has now.
      range = emptyRange(frame.epoch);
      range.tailSeq = frame.oldestSeq;
      appendRows(range, frame.messages);
      // Only a page that starts the range says what is before it: an anchored page's `hasOlder` counts the rows held here.
      const open = openSessions.get(sessionId);
      if (open) open.hasOlder = frame.hasOlder;
    } else {
      range = latest;
      appendRows(range, frame.messages);
    }
    emitTranscript(sessionId, keepRange(sessionId, range), { live: false, replaced, caughtUp: !frame.hasNewer });
  }

  /** Install one newer page. Runs in the frame listener, like `applyOpenReply`. */
  function applyPullReply(sessionId: string, frame: HostFrame): { hasNewer: boolean; advanced: boolean; cursor: number; headSeq: number } | null {
    if (frame.type === 'unavailable') { emit({ type: 'unavailable', sessionId, reason: frame.reason }); return null; }
    if (frame.type !== 'page') return null;
    const latest = store.getRange(sessionId);
    if (!latest) return null;
    // Live frames may have advanced the range while this page was in flight;
    // rows at or below the cursor are already applied.
    const before = latest.cursor;
    appendRows(latest, frame.messages);
    emitTranscript(sessionId, keepRange(sessionId, latest), { live: false, replaced: false, caughtUp: !frame.hasNewer });
    return { hasNewer: frame.hasNewer, advanced: latest.cursor > before, cursor: latest.cursor, headSeq: frame.headSeq };
  }

  /**
   * Pull newer pages until the host says there is nothing newer. Bounded: the
   * target is the head known when the episode started (or its first page's),
   * fixed for the episode; past it, or on pages that do not advance, at most
   * HOST_CLIENT_CATCH_UP_TAIL_PAGES more, and the whole episode within
   * HOST_CLIENT_CATCH_UP_DEADLINE_MS. A producer that outruns that leaves the
   * session paused, which opening it again resumes.
   *
   * A repair belongs to its connection and to the session's current open.
   * Before every pull and when every page lands it checks that it still owns
   * the session's repair slot, that the session is still open with the same
   * token, and that its connection is the current one; otherwise it stops and
   * the page is dropped. Closing, evicting or pausing the session, a reopen,
   * and a closed pipe each end it.
   *
   * Each page waits for its place among the catch-up requests, and that wait
   * does not count toward the deadline. `place`: the connection on which the
   * caller already holds one, which this takes over.
   */
  async function pullNewer(sessionId: string, knownHead?: number, place?: ConnectionScope): Promise<void> {
    const started = transition(() => {
      const current = scope;
      const opened = openSessions.get(sessionId);
      if (!current || !owning(current) || !opened) return null;
      const running = current.repairs.get(sessionId);
      if (running && running.open === opened) { running.again = true; return null; }
      const created: Repair = { open: opened, again: false };
      current.repairs.set(sessionId, created);
      return { s: current, open: opened, repair: created };
    });
    if (place && started?.s !== place) transition(() => catchUpDone(place));
    if (!started) return;
    const { s, open, repair } = started;
    let holding = s === place;
    const owns = () => owning(s) && s.repairs.get(sessionId) === repair && openSessions.get(sessionId) === open;
    const startedAt = now();
    let target = knownHead ?? null;
    let extraPages = 0;
    let waited = 0;
    try {
      for (;;) {
        const from = now();
        const turn = transition(() => catchUpTurn(s, open, false, holding));
        if (turn) {
          holding = false;
          if (!(await turn)) return;
          waited += now() - from;
        }
        holding = true;
        const applied: { value: ReturnType<typeof applyPullReply> } = { value: null };
        const sent = transition(() => {
          const range = store.getRange(sessionId);
          if (!owns() || !range || status.state !== 'ready') return null;
          if (extraPages > HOST_CLIENT_CATCH_UP_TAIL_PAGES || now() - startedAt - waited >= HOST_CLIENT_CATCH_UP_DEADLINE_MS) {
            pauseCatchUp(sessionId, s.pipe);
            return null;
          }
          return sendOnScope(s, { type: 'pull', sessionId, direction: 'newer', cursor: range.cursor }, HOST_CLIENT_PAGE_TIMEOUT_MS, (reply) => {
            // A page for a repair that no longer owns the session is dropped, events and all.
            if (owns()) applied.value = applyPullReply(sessionId, reply);
          });
        });
        if (!sent) return;
        try {
          await sent;
        } catch {
          return;
        }
        const page = applied.value;
        if (!page) return;
        const more = transition(() => {
          target ??= page.headSeq;
          if (!page.hasNewer || !page.advanced) {
            // A live frame showed a gap while this repair was finishing: its
            // trigger was folded into this episode, so pull once more.
            if (repair.again) { repair.again = false; extraPages += 1; return true; }
            // A page that does not advance would loop; the next live frame
            // triggers another repair.
            return false;
          }
          if (page.cursor >= target) extraPages += 1;
          return true;
        });
        if (!more) return;
      }
    } finally {
      transition(() => {
        if (s.repairs.get(sessionId) === repair) s.repairs.delete(sessionId);
        if (holding) catchUpDone(s);
      });
    }
  }

  function pauseCatchUp(sessionId: string, current: HostPipe): void {
    endOpen(sessionId);
    current.send({ type: 'close', sessionId });
    emit({ type: 'paused', sessionId, reason: 'catchUp' });
  }

  function applyLive(frame: HostLiveFrame): void {
    if (!openSessions.has(frame.sessionId)) return;
    const range = store.getRange(frame.sessionId);
    if (!range || range.epoch !== frame.epoch) return;
    if (frame.prevSeq > range.cursor) {
      // A frame was skipped: what lies between our head and its start is
      // unknown. Pull from the head instead of applying a range with a hole.
      // At or below the head means a repair pull already covered part of it;
      // only the rows above the head are applied.
      void pullNewer(frame.sessionId, frame.headSeq);
      return;
    }
    appendRows(range, frame.messages);
    emitTranscript(frame.sessionId, keepRange(frame.sessionId, range), { live: true, replaced: false, caughtUp: frame.more !== true });
  }

  // -------------------------------------------------------------------------
  // Public surface. Each entry point checks the terminal gate first.
  // -------------------------------------------------------------------------

  return {
    start(): void {
      transition(() => {
        if (terminal || status.state !== 'idle') return;
        scheduleReconnect();
      });
    },
    whenReady(): Promise<RouteBinding> {
      // Nothing would ever settle it after close or in the terminal incompatible state.
      if (terminal) return Promise.reject(terminal.ready);
      if (status.state === 'ready' && binding) return Promise.resolve(binding);
      return new Promise((resolve, reject) => transition(() => { readyWaiters.push({ resolve, reject }); }));
    },
    status: () => status,
    hostFeatures: () => features && structuredClone(features),
    onEvent(cb) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    close(): void {
      transition(() => {
        if (status.state === 'closed') return;
        const closed = new HostConnectionLostError({ code: 'closed' });
        terminal = { error: closed, ready: closed };
        stopReconnecting();
        stopRemovalRetry();
        connectAttempt?.abandon();
        pipe?.close({ code: 'closed' });
        if (scope) { disposeScope(scope); scope = null; }
        // Nothing settles these after close. The entries stay in the store for
        // whichever client opens it next.
        rejectReady(closed);
        failAllOutboxWaiters(() => closed);
        // Events committed before the close are still delivered, ahead of this one.
        setStatus({ state: 'closed' });
      });
    },
    retry(): void {
      transition(() => {
        if (terminal) return;
        if (status.state === 'connecting') { attemptNow(); return; }
        if (status.state !== 'unreachable') return;
        failingSince = null;
        attempt = 0;
        setStatus({ state: 'idle' });
        scheduleReconnect();
      });
    },
    nudge(): void {
      transition(() => {
        if (terminal) return;
        if (status.state === 'connecting') { attemptNow(); return; }
        if (status.state === 'ready') { probe(); return; }
        if (status.state !== 'unreachable') return;
        const last = status.lastFailure;
        // A failure that waits for the person (a refused login, a changed host key) is not retried by a network edge.
        if (last && 'transient' in last && !last.transient) return;
        failingSince = null;
        attempt = 0;
        setStatus({ state: 'idle' });
        scheduleReconnect();
      });
    },
    confirmReplacedHost(nextStore: HostClientStore, beforeSwitch?: () => void): void {
      transition(() => {
        if (terminal || status.state !== 'replacedHost' || !pendingReplacement) return;
        // One store holds one host's binding, ranges and outbox. Reusing the old
        // host's store would send its unconfirmed work to this host and show its
        // ranges as this host's sessions.
        if (!nextStore || nextStore === store) {
          throw new Error('confirmReplacedHost needs a separate store for the new host; the old host keeps its own.');
        }
        const nextBinding = nextStore.read().binding;
        if (nextBinding && nextBinding.hostId !== pendingReplacement.hostId) {
          throw new Error(`That store belongs to host ${nextBinding.hostId}, not ${pendingReplacement.hostId}.`);
        }
        const live = scope;
        if (!nextBinding && (!live || !owning(live) || live.pipe.closed)) {
          // The connection that brought this host is gone, so the next hello may come from any host. The new
          // store belongs to the host the person confirmed from the moment it is chosen: written now, before
          // anything switches, so a different next peer is a new replacement and never ready in it. On a live
          // pipe the binding step below writes it within this call.
          nextStore.update((state) => (state.binding ? { result: undefined } : { next: { ...state, binding: pendingReplacement! }, result: undefined }));
        } else if (!nextBinding && beforeSwitch) {
          // The caller is about to record its choice, and may only name a store that is this host's on disk: the
          // process can die at any point after it does, and an unbound store is taken by the next host to answer.
          // A failure refuses nothing, since the binding step below writes it again; the choice is not recorded.
          try {
            nextStore.update((state) => (state.binding ? { result: undefined } : { next: { ...state, binding: pendingReplacement! }, result: undefined }));
          } catch (error) {
            reportStoreError('setBinding', undefined, error);
            beforeSwitch = undefined;
          }
        }
        // Throws: nothing has switched, and the replacement still waits to be confirmed.
        beforeSwitch?.();
        const next = pendingReplacement;
        pendingReplacement = null;
        // The old store is left as it is: still bound to the old host, with its
        // cached ranges readable and its outbox never sent here. Callers waiting
        // on its entries learn that now, since this client will not send them.
        let oldHost = 'the previous host';
        try { oldHost = store.read().binding?.hostName ?? oldHost; } catch { /* the old store cannot say; the label is enough */ }
        failAllOutboxWaiters((id) => new HostOutboxUnconfirmedError(id, 'hostReplaced', `Kept for ${oldHost}; not sent to the new host.`));
        store = nextStore;
        storeGen += 1;
        // Bound to no host until the new store's binding step: the old host's binding is never written into it.
        binding = null;
        features = null;
        stamps.clear();
        // The old host's leftovers stay in its store; this client no longer writes it.
        stopRemovalRetry();
        removalOwed.clear();
        removalAttempts = 0;
        storeUnknown = false;
        lastState.clear();
        // The new store holds other ranges.
        for (const open of openSessions.values()) open.hasOlder = null;
        const s = scope;
        if (!s || !owning(s) || s.pipe.closed) {
          // The pipe that brought the new host went meanwhile: connect again,
          // and the next hello binds against the new store.
          setStatus({ state: 'idle' });
          scheduleReconnect();
          return;
        }
        // Binding and reconciling against the new store, on the same pipe.
        setStatus({ state: 'connecting', attempt });
        void bindAndResume(s, next, nextBinding);
      });
    },

    request: <T>(frame: Record<string, unknown> & { type: string }) => control<T>(frame),

    createSession(input) {
      const requestId = input.requestId ?? newId();
      const { requestId: _ignored, ...rest } = input;
      return enqueue<HostCreateSessionResult>({
        id: requestId,
        op: 'createSession',
        request: { ...rest, type: 'createSession', requestId },
        sentOnBootId: null,
        sends: 0,
        state: 'pending',
        createdAt: now(),
      });
    },

    submitPrompt(input) {
      // One promptId per composer submission, generated before the first send.
      const promptId = input.promptId ?? newId();
      return enqueue<HostSubmitPromptResult>({
        id: promptId,
        op: 'submitPrompt',
        request: {
          type: 'submitPrompt',
          sessionId: input.sessionId,
          promptId,
          text: input.text,
          sentAt: now(),
          ...(input.options ? { options: input.options } : {}),
        },
        sentOnBootId: null,
        sends: 0,
        state: 'pending',
        createdAt: now(),
      });
    },

    answerDecision(input) {
      return transition(() => {
        if (terminal) return Promise.reject(terminal.error);
        const answerId = input.answerId ?? newId();
        // A retry of an answer still waiting on its outcome joins it instead of
        // sending a second copy; the entry's own resend rule decides. A retry
        // of one that needs the person gets that outcome again (`enqueue`).
        return enqueue<HostAnswerOutcome>({
          id: answerId,
          op: 'answerDecision',
          request: { type: 'answerDecision', sessionId: input.sessionId, decisionId: input.decisionId, answerId, answer: input.answer },
          sentOnBootId: null,
          sends: 0,
          state: 'pending',
          createdAt: now(),
        });
      });
    },

    sendAgain(id: string): Promise<unknown> {
      return transition(() => {
        if (terminal) return Promise.reject(terminal.error);
        type Decided = { kind: 'missing' } | { kind: 'notConnected' | 'alreadyPending' | 'reset'; sessionId: string | null };
        let decided: Decided;
        try {
          // A settled leftover is not in the state `clientUpdate` hands over: missing.
          decided = clientUpdate<Decided>((state) => {
            const existing = state.outbox.find((e) => e.id === id);
            if (!existing) return { result: { kind: 'missing' } };
            const sessionId = sessionOf(existing);
            if (!binding || status.state !== 'ready') return { result: { kind: 'notConnected', sessionId } };
            // Already on its way, or held back by a failed send record: nothing
            // is written, and this joins its send.
            if (existing.state === 'pending') return { result: { kind: 'alreadyPending', sessionId } };
            // The person chose this: pending again, never sent as far as the
            // resend rules go (so a failed send record still sends it on the
            // next connection), and a fresh send bound.
            const { message: _message, refusal: _refusal, ...rest } = existing;
            const reset: OutboxEntry = { ...rest, state: 'pending', sentOnBootId: null, sends: 0 };
            return { next: { ...state, outbox: replaceOutboxEntry(state.outbox, reset) }, result: { kind: 'reset', sessionId } };
          });
        } catch (error) {
          return Promise.reject(failedWriteError(id, error));
        }
        if (decided.kind === 'missing') return Promise.reject(new Error(`No outbox entry ${id}`));
        if (decided.kind === 'notConnected') return Promise.reject(new HostConnectionLostError({ code: 'notConnected' }));
        if (decided.kind === 'reset') {
          stampEntry(id, false);
          emit({ type: 'outboxChanged', sessionId: decided.sessionId });
        }
        const result = waitForOutbox(id);
        // The person's own try: the bound on retries of a failed send record starts over.
        scope?.sendRetries.delete(id);
        void queueTransmit(id, decided.sessionId);
        return result;
      });
    },

    getOperationStatus,

    checkStatus(id: string): Promise<unknown> {
      return transition(() => {
        if (terminal) return Promise.reject(terminal.error);
        let entry: OutboxEntry | undefined;
        try {
          entry = storeRead().outbox.find((e) => e.id === id);
        } catch (error) {
          return Promise.reject(new HostStoreWriteError(id, error, 'unverified'));
        }
        // A settled leftover is never read again: as if its removal had landed.
        if (!entry || removalOwed.has(id)) return Promise.reject(new Error(`No outbox entry ${id}`));
        const current = binding;
        const s = readyScope();
        if (!current || !s) return Promise.reject(new HostConnectionLostError({ code: 'notConnected' }));
        // Waiting from now: whatever settles the entry first settles this
        // caller, including a send or another read that lands before this one.
        const { promise, waiter } = addWaiter(id);
        // Already on its way (a send queued, in flight or waiting out busy, or
        // a status read for it): that decides. A pending entry that is not on
        // its way (its send record failed) is read like any other.
        if (entry.state === 'pending' && onItsWay(s, id)) return promise;
        // Read-only. Whatever the host recorded is adopted; nothing is resent.
        const ref = refTo(id);
        const receipt: Receipt = { owned: false };
        requestOnScope<{ results: HostOperationStatus[] }>(s, { type: 'getOperationStatus', ops: [refFor(entry)] }, receipt).then(
          (result) => transition(() => {
            // Touched since the read was sent: the newer state is the entry's,
            // and whatever touched it settles (or will settle) this caller.
            if (commitTarget(receipt, ref, true)) adoptStatus(entry, result.results[0], current);
          }),
          (error: unknown) => transition(() => {
            // After close, close settled this caller already.
            if (!terminal && removeWaiter(id, waiter)) waiter.reject(error instanceof Error ? error : new Error(String(error)));
          }),
        );
        return promise;
      });
    },

    outboxLife(id: string): HostOutboxLife {
      if (removalOwed.has(id)) return 'removalOwed';
      const s = scope;
      return s && !s.disposed && owning(s) && onItsWay(s, id) ? 'active' : 'idle';
    },

    openSession(sessionId: string): void {
      transition(() => {
        if (terminal) return;
        // A new token: a reply or repair still in flight for an earlier open ends.
        // The range is the same one, so what is known of the rows before it still holds.
        const first = openSessions.size === 0;
        openSessions.set(sessionId, { sessionId, opened: ++openedSeq, hasOlder: openSessions.get(sessionId)?.hasOlder ?? null });
        if (first) tellSessionsOpen(true);
        scope?.repairs.delete(sessionId);
        void sendOpen(sessionId);
      });
    },
    closeSession(sessionId: string): void {
      transition(() => {
        endOpen(sessionId);
        if (!terminal) pipe?.send({ type: 'close', sessionId });
      });
    },
    range: (sessionId) => store.getRange(sessionId),
    hasOlder: (sessionId) => openSessions.get(sessionId)?.hasOlder ?? null,

    loadOlder(sessionId: string, beforeSeq: number): Promise<HostOlderPage> {
      return transition(() => {
        if (terminal) return Promise.reject(terminal.error);
        const s = readyScope();
        if (!s) return Promise.reject(new HostConnectionLostError({ code: 'notConnected' }));
        // Read-only: the page goes to the caller and nothing is stored.
        return sendOnScope(s, { type: 'pull', sessionId, direction: 'older', cursor: beforeSeq }, HOST_CLIENT_PAGE_TIMEOUT_MS).then((frame) => {
          if (frame.type === 'unavailable') throw new Error(`The host cannot page this session (${frame.reason}).`);
          if (frame.type === 'reply' && !frame.ok) throw new HostRequestError(frame.error);
          if (frame.type !== 'page') throw new Error(`Unexpected ${frame.type} for an older page.`);
          return { epoch: frame.epoch, messages: frame.messages, oldestSeq: frame.oldestSeq, hasOlder: frame.hasOlder };
        });
      });
    },
  };
}
