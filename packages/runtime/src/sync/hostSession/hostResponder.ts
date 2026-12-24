/**
 * The host side of host session operations: `hello` and negotiation, request
 * dispatch, transcript subscriptions and live delivery, against an injected
 * `HostBackend`. One responder serves every connection of one host process;
 * `attach` is called once per pipe.
 *
 * What lives only in memory here, by design: subscriptions, the live cursor per
 * connection, `rev`, the in-flight count. A host restart ends all of it, and a
 * client learns that from a new `bootId` at `hello`.
 *
 * See `nimbalyst-local/plans/host-session-operations.md`, "Operations" and
 * "Transcript half".
 */

import {
  HOST_LIVE_TICK_MS,
  HOST_MAX_FRAME_BYTES,
  HOST_MAX_IN_FLIGHT,
  HOST_MAX_OPERATION_STATUS_OPS,
  HOST_MAX_PAGE_BYTES,
  HOST_MAX_PAGE_MESSAGES,
  HOST_MAX_SUBSCRIPTIONS,
  HOST_PROTOCOL_MAX,
  HOST_PROTOCOL_MIN,
  HOST_STATE_COALESCE_MS,
  RELAY_DEVICES_CAPABILITY,
  type HostAnswerDecisionRequest,
  type HostAnswerDecisionResult,
  type HostCancelPromptRequest,
  type HostCancelPromptResult,
  type HostClientFrame,
  type HostCreateSessionRequest,
  type HostCreateSessionResult,
  type HostDecisionDetail,
  type HostDecisionSummary,
  type HostDeviceRequest,
  type HostDevicesChangedFrame,
  type HostError,
  type HostErrorCode,
  type HostFrame,
  type HostGetOperationStatusRequest,
  type HostGetDecisionRequest,
  type HostGetOperationStatusResult,
  type HostHelloRequest,
  type HostHelloResult,
  type HostListProjectsRequest,
  type HostListProjectsResult,
  type HostListProvidersResult,
  type HostListQueueRequest,
  type HostListQueueResult,
  type HostListSessionsRequest,
  type HostListSessionsResult,
  type HostOpenRequest,
  type HostPageFrame,
  type HostPullRequest,
  type HostRegisterProjectRequest,
  type HostRegisterProjectResult,
  type HostRetry,
  type HostSessionState,
  type HostStopRequest,
  type HostStopResult,
  type HostSubmitPromptRequest,
  type HostSubmitPromptResult,
} from '@nimbalyst/collab-protocol';
import type { HostPipe } from './pipe';
import { clampBytes, clampLimit, readNewerPage, readOlderPage, type ScannedPage, type TranscriptSource } from './transcriptPages';

/** A refusal the client can act on. Anything else thrown becomes `internal`. */
export class HostOperationError extends Error {
  constructor(
    readonly code: HostErrorCode,
    message: string,
    readonly retry: HostRetry = 'never',
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'HostOperationError';
  }
}

/** The parts of `SessionState` the backend knows; the responder adds epoch, boot, rev and decisions. */
export type BackendSessionState = Omit<HostSessionState, 'epoch' | 'bootId' | 'rev' | 'decisions'>;

/** An open decision before it is rendered for one connection. `request` is present when within the inline budgets. */
export type HostDecisionRecord = Omit<HostDecisionSummary, 'renderable' | 'needs' | 'declineAvailable'>;

export interface HostBackend {
  readonly hostId: string;
  readonly hostName: string;
  readonly version: string;
  readonly platform: string;
  readonly capabilities: string[];
  /** Derived from the database; a hint that the database changed, not a unique identity. */
  epoch(): string;
  readonly transcript: TranscriptSource;
  hasSession(sessionId: string): boolean;
  getSessionState(sessionId: string): BackendSessionState | null;
  listQueue(request: HostListQueueRequest): HostListQueueResult;
  listProjects(request: HostListProjectsRequest): Promise<HostListProjectsResult>;
  registerProject(request: HostRegisterProjectRequest): Promise<HostRegisterProjectResult>;
  listSessions(request: HostListSessionsRequest): Promise<HostListSessionsResult>;
  createSession(request: HostCreateSessionRequest): Promise<HostCreateSessionResult>;
  submitPrompt(request: HostSubmitPromptRequest): Promise<HostSubmitPromptResult>;
  cancelPrompt(request: HostCancelPromptRequest): Promise<HostCancelPromptResult>;
  stop(request: HostStopRequest): Promise<HostStopResult>;
  getOperationStatus(request: HostGetOperationStatusRequest): Promise<HostGetOperationStatusResult>;
  /** Status, turn or queue changed. Not called for transcript rows alone. */
  onSessionStateChanged(cb: (sessionId: string) => void): () => void;
  /** Rows were committed for a session. */
  onTranscriptCommitted(cb: (sessionId: string) => void): () => void;

  // Providers. A backend without them advertises none and refuses `listProviders` as unknown.

  /** Providers a session can be created with, advertised in `hello`. */
  readonly providers?: string[];
  /** Each provider's install and sign-in status, checked on the call (results reused up to 30 s). */
  listProviders?(): Promise<HostListProvidersResult>;

  // Decisions. A backend without them raises none and advertises no kinds.

  /** Kinds this host can raise, advertised in `hello`. */
  readonly decisionKinds?: string[];
  /** Open and delivering decisions, oldest first. */
  listDecisions?(sessionId: string): HostDecisionRecord[];
  /** Refusals are thrown as `HostOperationError` with the broker's code. */
  answerDecision?(request: HostAnswerDecisionRequest): Promise<HostAnswerDecisionResult>;
  getDecision?(request: HostGetDecisionRequest): Promise<HostDecisionDetail>;
}

/**
 * How a pipe reached this host. `local` is a socket only the host's own user
 * can open, ssh included. `relay` is a device that proved it holds `key`.
 */
export type HostPipeOrigin = { route: 'local' } | { route: 'relay'; key: Uint8Array };

/** One connection, as the device requests see it. */
export interface HostDeviceConnection {
  /** Absent for a pipe nobody said the origin of, which may ask for nothing that needs one. */
  readonly origin: HostPipeOrigin | undefined;
  send(frame: HostFrame): void;
  onClose(cb: () => void): void;
}

/**
 * The host's relay and its list of devices: requests that are about the host
 * and not about a session. Absent on a host that has neither, which answers
 * them `unknownType` as it always did.
 */
export interface HostDeviceRequests {
  /** Advertised in `hello` behind the backend's own. Read for every `hello`: a host can lose its relay while it runs. */
  readonly capabilities: string[];
  handles(type: string): boolean;
  /**
   * Refusals are thrown as `HostOperationError`. `afterReply` runs once the
   * reply is written, for what would end the connection it goes out on.
   */
  run(request: HostDeviceRequest, connection: HostDeviceConnection): Promise<{ result: unknown; afterReply?(): void }>;
  onChanged(cb: (frame: HostDevicesChangedFrame) => void): () => void;
}

export interface HostResponderOptions {
  backend: HostBackend;
  devices?: HostDeviceRequests;
  bootId: string;
  log?: (event: string, fields?: Record<string, unknown>) => void;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Protocol range this host accepts. */
  protocol?: { min: number; max: number };
}

export interface HostResponder {
  attach(pipe: HostPipe, origin?: HostPipeOrigin): void;
  connectionCount(): number;
  /** Close every connection and stop timers and backend listeners. */
  close(reason?: 'shutdown'): void;
}

interface Subscription {
  /** Order of opening, for least-recently-opened eviction. */
  openedOrder: number;
  /**
   * Null until the connection has been served a page with `hasNewer: false`.
   * Both cursors are internal. `scanCursor` advances over every row, filtered
   * or not; `lastDelivered` is the newest row actually sent, and is what
   * `live.prevSeq` carries, so the client's head is always a row it holds.
   */
  live: { scanCursor: number; lastDelivered: number } | null;
}

interface Connection {
  id: number;
  pipe: HostPipe;
  ready: boolean;
  inFlight: number;
  subs: Map<string, Subscription>;
  /** Decision kinds the client declared in `hello.renders`. */
  renders: Set<string>;
  /** The client declared `devices.v1` in `hello.accepts`. */
  devicesChanged: boolean;
  origin: HostPipeOrigin | undefined;
}

/**
 * Live pages sent ahead of a state at once when rows it follows are waiting.
 * More than this (400 rows, or 2 MiB) committed within one coalescing window
 * lets the state go first and the rest follow on the live tick.
 */
const STATE_MAX_LIVE_PAGES = 4;

const MUTATING = new Set(['createSession', 'submitPrompt', 'cancelPrompt', 'stop', 'answerDecision']);
const CONTROL_TYPES = new Set([
  'listProjects', 'registerProject', 'listSessions', 'createSession', 'submitPrompt',
  'cancelPrompt', 'stop', 'getOperationStatus', 'getSessionState', 'listQueue',
  'answerDecision', 'getDecision', 'listProviders',
]);

/**
 * One open decision as one connection sees it. A kind the client did not
 * declare comes without its body and with decline as the only answer, so no
 * decision is ever left with nothing a client can do about it.
 */
function renderDecision(record: HostDecisionRecord, renders: Set<string>): HostDecisionSummary {
  const { request, ...rest } = record;
  if (renders.has(record.kind)) {
    return { ...rest, renderable: true, declineAvailable: true, ...(request !== undefined ? { request } : {}) };
  }
  return { ...rest, renderable: false, needs: [`decisionKind:${record.kind}`], declineAvailable: true };
}

function errorBody(code: HostErrorCode, message: string, retry: HostRetry = 'never', detail: Record<string, unknown> = {}): HostError {
  return { ...detail, code, message, retry };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function createHostResponder(options: HostResponderOptions): HostResponder {
  const { backend, bootId, devices } = options;
  const log = options.log ?? (() => {});
  const setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const range = options.protocol ?? { min: HOST_PROTOCOL_MIN, max: HOST_PROTOCOL_MAX };

  const connections = new Set<Connection>();
  let nextConnectionId = 1;
  let openCounter = 0;
  const revs = new Map<string, number>();
  const dirty = new Set<string>();
  let liveTimer: unknown = null;
  const stateTimers = new Map<string, unknown>();
  let closed = false;

  /** One read of the session's state and open decisions, rendered later per connection. */
  function nextState(sessionId: string): { state: Omit<HostSessionState, 'decisions'>; decisions: HostDecisionRecord[] } | null {
    const core = backend.getSessionState(sessionId);
    if (!core) return null;
    const rev = (revs.get(sessionId) ?? 0) + 1;
    revs.set(sessionId, rev);
    return { state: { ...core, sessionId, epoch: backend.epoch(), bootId, rev }, decisions: backend.listDecisions?.(sessionId) ?? [] };
  }

  function stateFor(connection: Connection, read: NonNullable<ReturnType<typeof nextState>>): HostSessionState {
    return { ...read.state, decisions: read.decisions.map((record) => renderDecision(record, connection.renders)) };
  }

  function send(connection: Connection, frame: HostFrame): void {
    const outcome = connection.pipe.send(frame);
    if (outcome !== 'tooLarge') return;
    // A frame the sender cannot fit gets an immediate typed error, never a
    // silent drop that leaves the request to time out.
    log('frame-too-large', { connection: connection.id, type: frame.type });
    const reqId = (frame as { reqId?: unknown }).reqId;
    if (typeof reqId === 'string') {
      connection.pipe.send({ type: 'reply', reqId, ok: false, error: errorBody('tooLarge', `The reply exceeded ${HOST_MAX_FRAME_BYTES} bytes.`) });
    }
  }

  function reply(connection: Connection, reqId: string, result: unknown): void {
    send(connection, { type: 'reply', reqId, ok: true, result });
  }

  function refuse(connection: Connection, reqId: string, error: HostError): void {
    send(connection, { type: 'reply', reqId, ok: false, error });
  }

  // -------------------------------------------------------------------------
  // Live delivery: committed rows, at most every 300 ms, only when subscribed
  //
  // Rows committed before a state was read go out ahead of it, up to
  // `STATE_MAX_LIVE_PAGES` pages, so a client that hears a decision opened or
  // closed usually holds the row that raised or closed it. Past that bound
  // the state goes first and the rest of the rows follow on the live tick.
  // One commit arms both timers with no order between them; whichever comes
  // due first sends the rows and then the state. A client must not depend on
  // the order: besides the bound, a host built before this sent either first.
  // -------------------------------------------------------------------------

  function hasSubscriber(sessionId: string): boolean {
    for (const connection of connections) {
      if (connection.subs.get(sessionId)?.live) return true;
    }
    return false;
  }

  function scheduleLive(): void {
    if (liveTimer !== null || closed || dirty.size === 0) return;
    liveTimer = setTimer(runLiveTick, HOST_LIVE_TICK_MS);
  }

  /** Send each live subscriber of the session its next page of rows, if it has any. `more`: a visible row was left out for one of them. */
  function deliverRows(sessionId: string): { sent: boolean; more: boolean } {
    let sent = false;
    let more = false;
    for (const connection of connections) {
      const sub = connection.subs.get(sessionId);
      if (!sub?.live) continue;
      const { body, scanEnd } = readNewerPage(backend.transcript, sessionId, sub.live.scanCursor, HOST_MAX_PAGE_MESSAGES, HOST_MAX_PAGE_BYTES);
      sub.live.scanCursor = Math.max(sub.live.scanCursor, scanEnd);
      if (body.hasNewer) more = true;
      // Only filtered rows: the cursor moved, nothing is sent. Every frame
      // costs the relay, and nobody would see an empty one.
      if (body.messages.length === 0) continue;
      const prevSeq = sub.live.lastDelivered;
      sub.live.lastDelivered = body.newestSeq;
      sent = true;
      send(connection, {
        type: 'live',
        sessionId,
        epoch: backend.epoch(),
        messages: body.messages,
        prevSeq,
        headSeq: body.headSeq,
        ...(body.hasNewer ? { more: true } : {}),
      });
    }
    return { sent, more };
  }

  function runLiveTick(): void {
    liveTimer = null;
    const sessions = [...dirty];
    dirty.clear();
    for (const sessionId of sessions) {
      const { sent, more } = deliverRows(sessionId);
      // The rest goes out on the next tick; the client does not have to pull.
      if (more) dirty.add(sessionId);
      // A state waiting for its window goes right behind the last of the rows.
      else if (sent && stateTimers.has(sessionId)) pushState(sessionId);
    }
    scheduleLive();
  }

  /** Send the session's waiting rows now, ahead of a state about to be read. Nothing when none are waiting. */
  function deliverWaitingRows(sessionId: string): void {
    if (!dirty.has(sessionId)) return;
    for (let page = 0; page < STATE_MAX_LIVE_PAGES; page++) {
      if (deliverRows(sessionId).more) continue;
      dirty.delete(sessionId);
      break;
    }
    // Nothing left for the tick: the next commit arms a whole one.
    if (dirty.size === 0 && liveTimer !== null) { clearTimer(liveTimer); liveTimer = null; }
  }

  /** Send the state to every connection that has the session open, ending its coalescing window. */
  function pushState(sessionId: string): void {
    const timer = stateTimers.get(sessionId);
    if (timer !== undefined) { clearTimer(timer); stateTimers.delete(sessionId); }
    const targets = [...connections].filter((connection) => connection.subs.has(sessionId));
    if (targets.length === 0) return;
    const read = nextState(sessionId);
    if (!read) return;
    for (const connection of targets) send(connection, { type: 'sessionState', state: stateFor(connection, read) });
  }

  function scheduleStatePush(sessionId: string): void {
    if (closed || stateTimers.has(sessionId)) return;
    let anyOpen = false;
    for (const connection of connections) if (connection.subs.has(sessionId)) anyOpen = true;
    if (!anyOpen) return;
    stateTimers.set(sessionId, setTimer(() => {
      stateTimers.delete(sessionId);
      deliverWaitingRows(sessionId);
      pushState(sessionId);
    }, HOST_STATE_COALESCE_MS));
  }

  const unsubscribeState = backend.onSessionStateChanged((sessionId) => scheduleStatePush(sessionId));
  const unsubscribeRows = backend.onTranscriptCommitted((sessionId) => {
    if (closed || !hasSubscriber(sessionId)) return;
    dirty.add(sessionId);
    scheduleLive();
  });

  const unsubscribeDevices = devices?.onChanged((frame) => {
    for (const connection of [...connections]) if (connection.devicesChanged) send(connection, frame);
  });

  // -------------------------------------------------------------------------
  // Transcript requests
  // -------------------------------------------------------------------------

  function trackOpen(connection: Connection, sessionId: string): Subscription {
    const existing = connection.subs.get(sessionId);
    if (existing) {
      existing.openedOrder = ++openCounter;
      existing.live = null;
      return existing;
    }
    if (connection.subs.size >= HOST_MAX_SUBSCRIPTIONS) {
      // Never refused: the least recently opened one is paused, and the client
      // shows it as paused until it is opened again.
      let oldest: [string, Subscription] | null = null;
      for (const entry of connection.subs) if (!oldest || entry[1].openedOrder < oldest[1].openedOrder) oldest = entry;
      if (oldest) {
        connection.subs.delete(oldest[0]);
        send(connection, { type: 'paused', sessionId: oldest[0] });
      }
    }
    const sub: Subscription = { openedOrder: ++openCounter, live: null };
    connection.subs.set(sessionId, sub);
    return sub;
  }

  function sendPage(connection: Connection, reqId: string, sessionId: string, page: ScannedPage, reset: boolean, withState = false): void {
    const frame: HostPageFrame = { type: 'page', reqId, sessionId, epoch: backend.epoch(), ...page.body, reset };
    const read = withState ? nextState(sessionId) : null;
    if (!read) { send(connection, frame); return; }
    // The reply to an open carries the session's current state, so a client
    // that opens or reopens sees status and decisions without asking. One
    // frame: every frame costs on the relay.
    const state = stateFor(connection, read);
    if (connection.pipe.send({ ...frame, state }) !== 'tooLarge') return;
    // Together they do not fit: the page, then the state, before anything else.
    send(connection, frame);
    send(connection, { type: 'sessionState', state });
  }

  /**
   * Serve a page and, when it reaches the head, start live delivery from its
   * last row. Both happen here with no await between them: a row committed a
   * moment later is above the scan cursor and goes out in the first live frame.
   */
  function servePage(connection: Connection, reqId: string, sessionId: string, page: ScannedPage, reset: boolean, withState = false): void {
    const sub = connection.subs.get(sessionId);
    if (sub && !page.body.hasNewer) {
      // The page reached the head: everything up to `scanEnd` was sent or
      // filtered, and its newest row is the client's head.
      sub.live = {
        scanCursor: Math.max(sub.live?.scanCursor ?? 0, page.scanEnd),
        lastDelivered: page.body.messages.length > 0 ? page.body.newestSeq : page.body.prevSeq,
      };
      // Anything committed since the last tick is now covered by this cursor;
      // re-check on the next tick in case rows landed above it.
      dirty.add(sessionId);
      scheduleLive();
    }
    sendPage(connection, reqId, sessionId, page, reset, withState);
  }

  function handleOpen(connection: Connection, frame: HostOpenRequest): void {
    if (!isNonEmptyString(frame.sessionId)) { refuse(connection, frame.reqId, errorBody('invalidRequest', 'open needs a sessionId.')); return; }
    if (!backend.hasSession(frame.sessionId)) {
      send(connection, { type: 'unavailable', reqId: frame.reqId, sessionId: frame.sessionId, reason: 'unknownSession' });
      return;
    }
    const limit = clampLimit(frame.limit);
    const maxBytes = clampBytes(frame.maxBytes);
    trackOpen(connection, frame.sessionId);
    const have = frame.have;
    // The anchor check runs on every open, also when the epoch matches: a
    // restored copy of the same database keeps its epoch and can lose rows.
    const anchored = have
      && typeof have.headSeq === 'number'
      && typeof have.headCreatedAt === 'number'
      && have.epoch === backend.epoch()
      && backend.transcript.hasRow(frame.sessionId, have.headSeq, have.headCreatedAt);
    if (anchored) {
      servePage(connection, frame.reqId, frame.sessionId, readNewerPage(backend.transcript, frame.sessionId, have.headSeq, limit, maxBytes), false, true);
    } else {
      servePage(connection, frame.reqId, frame.sessionId, readOlderPage(backend.transcript, frame.sessionId, null, limit, maxBytes), Boolean(have), true);
    }
  }

  function handlePull(connection: Connection, frame: HostPullRequest): void {
    if (!isNonEmptyString(frame.sessionId) || typeof frame.cursor !== 'number' || (frame.direction !== 'older' && frame.direction !== 'newer')) {
      refuse(connection, frame.reqId, errorBody('invalidRequest', 'pull needs a sessionId, a numeric cursor and a direction.'));
      return;
    }
    if (!backend.hasSession(frame.sessionId)) {
      send(connection, { type: 'unavailable', reqId: frame.reqId, sessionId: frame.sessionId, reason: 'unknownSession' });
      return;
    }
    const limit = clampLimit(frame.limit);
    const maxBytes = clampBytes(frame.maxBytes);
    if (frame.direction === 'newer') {
      servePage(connection, frame.reqId, frame.sessionId, readNewerPage(backend.transcript, frame.sessionId, frame.cursor, limit, maxBytes), false);
    } else {
      sendPage(connection, frame.reqId, frame.sessionId, readOlderPage(backend.transcript, frame.sessionId, frame.cursor, limit, maxBytes), false);
    }
  }

  // -------------------------------------------------------------------------
  // Control requests
  // -------------------------------------------------------------------------

  function handleHello(connection: Connection, frame: HostHelloRequest): void {
    if (connection.ready) { refuse(connection, frame.reqId, errorBody('invalidRequest', 'hello was already completed on this connection.')); return; }
    const clientRange = frame.protocol;
    if (!clientRange || typeof clientRange.min !== 'number' || typeof clientRange.max !== 'number') {
      refuse(connection, frame.reqId, errorBody('invalidRequest', 'hello needs a protocol range.'));
      return;
    }
    if (clientRange.max < range.min || clientRange.min > range.max) {
      // No half-working session: answer with what to update, then close.
      const action = range.max < clientRange.min ? 'updateHost' : 'updateClient';
      refuse(connection, frame.reqId, errorBody('protocolUnsupported', action === 'updateHost' ? 'Update the host.' : 'Update Nimbalyst.', 'never', { hostRange: range, action }));
      connection.pipe.close({ code: 'protocolUnsupported' });
      return;
    }
    connection.ready = true;
    const declared = frame.renders?.decisionKinds;
    connection.renders = new Set(Array.isArray(declared) ? declared.filter((kind): kind is string => typeof kind === 'string') : []);
    connection.devicesChanged = devices !== undefined && Array.isArray(frame.accepts) && frame.accepts.includes(RELAY_DEVICES_CAPABILITY);
    const result: HostHelloResult = {
      protocol: Math.min(range.max, clientRange.max),
      host: { hostId: backend.hostId, name: backend.hostName, version: backend.version, bootId, platform: backend.platform },
      epoch: backend.epoch(),
      capabilities: devices ? [...backend.capabilities, ...devices.capabilities] : backend.capabilities,
      decisionKinds: backend.decisionKinds ?? [],
      ...(backend.providers ? { providers: [...backend.providers] } : {}),
      limits: {
        maxFrameBytes: HOST_MAX_FRAME_BYTES,
        maxOpenSessions: HOST_MAX_SUBSCRIPTIONS,
        maxPageMessages: HOST_MAX_PAGE_MESSAGES,
        maxPageBytes: HOST_MAX_PAGE_BYTES,
      },
    };
    log('hello', { connection: connection.id, client: frame.client?.name, version: frame.client?.version });
    reply(connection, frame.reqId, result);
  }

  async function runControl(connection: Connection, frame: Extract<HostClientFrame, { reqId: string }>): Promise<unknown> {
    if (MUTATING.has(frame.type)) {
      const epoch = (frame as { epoch?: unknown }).epoch;
      if (epoch !== backend.epoch()) {
        throw new HostOperationError('epochChanged', 'The database behind this host changed. Reconnect before sending.', 'never', { epoch: backend.epoch() });
      }
    }
    switch (frame.type) {
      case 'listProjects': return backend.listProjects(frame);
      case 'listProviders':
        if (!backend.listProviders) throw new HostOperationError('unknownType', 'Unknown request type "listProviders".');
        return backend.listProviders();
      case 'registerProject': return backend.registerProject(frame);
      case 'listSessions': return backend.listSessions(frame);
      case 'createSession': return backend.createSession(frame);
      case 'submitPrompt': return backend.submitPrompt(frame);
      case 'cancelPrompt': return backend.cancelPrompt(frame);
      case 'stop': return backend.stop(frame);
      case 'getOperationStatus':
        if (!Array.isArray(frame.ops) || frame.ops.length > HOST_MAX_OPERATION_STATUS_OPS) {
          throw new HostOperationError('invalidRequest', `getOperationStatus takes 1 to ${HOST_MAX_OPERATION_STATUS_OPS} ops.`);
        }
        return backend.getOperationStatus(frame);
      case 'getSessionState': {
        // The same order as a pushed state: this one may show a decision whose row is waiting for the live tick.
        deliverWaitingRows(frame.sessionId);
        const read = nextState(frame.sessionId);
        if (!read) throw new HostOperationError('unknownSession', 'This session does not exist on this host.');
        return stateFor(connection, read);
      }
      case 'answerDecision':
        if (!backend.answerDecision) throw new HostOperationError('invalidRequest', 'This host raises no decisions.');
        return backend.answerDecision(frame);
      case 'getDecision': {
        if (!backend.getDecision) throw new HostOperationError('invalidRequest', 'This host raises no decisions.');
        const decision = await backend.getDecision(frame);
        // Same rule as state: a kind the client did not declare never sends its body.
        if (!connection.renders.has(decision.kind)) {
          throw new HostOperationError('decisionNotRenderable', 'This client did not declare this kind of decision; it can only decline it.', 'never', { needs: [`decisionKind:${decision.kind}`] });
        }
        return { decision };
      }
      case 'listQueue':
        if (!backend.hasSession(frame.sessionId)) throw new HostOperationError('unknownSession', 'This session does not exist on this host.');
        return backend.listQueue(frame);
      default:
        throw new HostOperationError('unknownType', `Unknown request type.`);
    }
  }

  function handleControl(connection: Connection, frame: Extract<HostClientFrame, { reqId: string }>): void {
    if (connection.inFlight >= HOST_MAX_IN_FLIGHT) {
      refuse(connection, frame.reqId, errorBody('busy', `More than ${HOST_MAX_IN_FLIGHT} requests in flight.`, 'sameId'));
      return;
    }
    connection.inFlight += 1;
    void runControl(connection, frame).then(
      (result) => reply(connection, frame.reqId, result),
      (error: unknown) => refuseFor(connection, frame, error),
    ).finally(() => { connection.inFlight -= 1; });
  }

  function refuseFor(connection: Connection, frame: { type: string; reqId: string }, error: unknown): void {
    if (error instanceof HostOperationError) {
      refuse(connection, frame.reqId, errorBody(error.code, error.message, error.retry, error.detail));
      return;
    }
    log('request-failed', { type: frame.type, error: error instanceof Error ? error.message : String(error) });
    refuse(connection, frame.reqId, errorBody('internal', error instanceof Error ? error.message : String(error), 'afterState'));
  }

  function handleDevices(port: HostDeviceRequests, connection: Connection, frame: HostDeviceRequest): void {
    if (connection.inFlight >= HOST_MAX_IN_FLIGHT) {
      // Never sent again by a client, so it is not told to.
      refuse(connection, frame.reqId, errorBody('busy', `More than ${HOST_MAX_IN_FLIGHT} requests in flight.`));
      return;
    }
    connection.inFlight += 1;
    const seen: HostDeviceConnection = {
      origin: connection.origin,
      send: (pushed) => send(connection, pushed),
      onClose: (cb) => connection.pipe.onClose(cb),
    };
    void port.run(frame, seen).then(
      ({ result, afterReply }) => {
        reply(connection, frame.reqId, result);
        try {
          afterReply?.();
        } catch (error) {
          // The reply is out, so there is nobody left to tell.
          log('request-failed', { type: frame.type, error: error instanceof Error ? error.message : String(error) });
        }
      },
      (error: unknown) => refuseFor(connection, frame, error),
    ).finally(() => { connection.inFlight -= 1; });
  }

  function onFrame(connection: Connection, frame: HostFrame): void {
    const reqId = (frame as { reqId?: unknown }).reqId;
    if (frame.type === 'close') {
      const sessionId = (frame as { sessionId?: unknown }).sessionId;
      if (typeof sessionId === 'string') connection.subs.delete(sessionId);
      return;
    }
    if (typeof reqId !== 'string' || reqId.length === 0) {
      // Not a request and not something a client sends. Ignored, like any
      // unknown field: the connection stays usable.
      log('frame-ignored', { connection: connection.id, type: frame.type });
      return;
    }
    if (frame.type === 'hello') { handleHello(connection, frame as HostHelloRequest); return; }
    if (!connection.ready) {
      refuse(connection, reqId, errorBody('notReady', 'Send hello first.', 'afterState'));
      return;
    }
    if (frame.type === 'open') { handleOpen(connection, frame as HostOpenRequest); return; }
    if (frame.type === 'pull') { handlePull(connection, frame as HostPullRequest); return; }
    if (CONTROL_TYPES.has(frame.type)) { handleControl(connection, frame as Extract<HostClientFrame, { reqId: string }>); return; }
    if (devices?.handles(frame.type)) { handleDevices(devices, connection, frame as HostDeviceRequest); return; }
    refuse(connection, reqId, errorBody('unknownType', `Unknown request type "${frame.type}".`));
  }

  return {
    attach(pipe: HostPipe, origin?: HostPipeOrigin): void {
      if (closed) { pipe.close({ code: 'shutdown' }); return; }
      const connection: Connection = { id: nextConnectionId++, pipe, ready: false, inFlight: 0, subs: new Map(), renders: new Set(), devicesChanged: false, origin };
      connections.add(connection);
      pipe.onFrame((frame) => onFrame(connection, frame));
      pipe.onClose(() => {
        connections.delete(connection);
        connection.subs.clear();
      });
    },
    connectionCount: () => connections.size,
    close(): void {
      if (closed) return;
      closed = true;
      unsubscribeState();
      unsubscribeRows();
      unsubscribeDevices?.();
      if (liveTimer !== null) clearTimer(liveTimer);
      for (const handle of stateTimers.values()) clearTimer(handle);
      stateTimers.clear();
      for (const connection of [...connections]) connection.pipe.close({ code: 'shutdown' });
      connections.clear();
    },
  };
}
