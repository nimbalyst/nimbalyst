/**
 * Host session operations: the frames a client and a host exchange over one
 * ordered pipe (in-memory pair, local Unix socket, later SSH and the relay).
 *
 * The contract is `nimbalyst-local/plans/host-session-operations.md`. Protocol
 * 1 is not frozen until the first SSH release; until then a shape here can
 * change without a version bump. Only what is built is declared: decisions for
 * `askUserQuestion` and `exitPlanMode` are; uploads, review and provider
 * status are proposals in the spec and get their types when the slice that
 * builds them lands.
 *
 * Rules every frame follows: a camelCase `type`; requests carry a `reqId`
 * unique within the connection; optional fields are omitted, never `null`;
 * timestamps are epoch milliseconds; unknown fields are ignored.
 */

export const HOST_PROTOCOL_MIN = 1;
export const HOST_PROTOCOL_MAX = 1;

/** Line framing on byte pipes. The host's first output is the marker line. */
export const HOST_FRAMING_VERSION = 1;
export const HOST_FRAMING_MARKER_PREFIX = 'nimbalyst-host framing=';
export function hostFramingMarker(version: number = HOST_FRAMING_VERSION): string {
  return `${HOST_FRAMING_MARKER_PREFIX}${version}\n`;
}

/** Measured on the UTF-8 bytes of one frame's JSON, before transport encoding. */
export const HOST_MAX_FRAME_BYTES = 640 * 1024;
/** One transcript entry whose projection is still above this is sent elided. */
export const HOST_MAX_ENTRY_BYTES = 600 * 1024;
export const HOST_MAX_PAGE_MESSAGES = 100;
export const HOST_MAX_PAGE_BYTES = 512 * 1024;
export const HOST_MAX_SUBSCRIPTIONS = 8;
export const HOST_MAX_IN_FLIGHT = 32;
export const HOST_MAX_LOCAL_CONNECTIONS = 16;
export const HOST_MAX_OPERATION_STATUS_OPS = 100;
export const HOST_MAX_LIST_PAGE = 100;
/** Queue entries carried inline in `SessionState`; the rest via `listQueue`. */
export const HOST_STATE_QUEUE_INLINE = 50;
/** Preamble bound before the marker (login-script output on SSH). */
export const HOST_PREAMBLE_MAX_BYTES = 64 * 1024;
export const HOST_PREAMBLE_TIMEOUT_MS = 10_000;
/** A byte pipe whose unsent output exceeds this is closed as a slow consumer. */
export const HOST_SLOW_CONSUMER_BYTES = 8 * 1024 * 1024;
export const HOST_LIVE_TICK_MS = 300;
export const HOST_STATE_COALESCE_MS = 250;

/** Client bounds from "Bounds on anything that repeats". */
export const HOST_CLIENT_CONTROL_TIMEOUT_MS = 30_000;
export const HOST_CLIENT_PAGE_TIMEOUT_MS = 60_000;
export const HOST_CLIENT_RECONNECT_MIN_MS = 1_000;
export const HOST_CLIENT_RECONNECT_MAX_MS = 60_000;
export const HOST_CLIENT_RECONNECT_GIVE_UP_MS = 30 * 60_000;
export const HOST_CLIENT_MAX_RESEND_CONNECTIONS = 5;
export const HOST_CLIENT_MAX_OUTBOX = 100;
/** One connect attempt, including the preamble on a byte pipe. Past it the attempt failed and the schedule continues. */
export const HOST_CLIENT_CONNECT_TIMEOUT_MS = 30_000;
/** Outbox requests one client keeps in flight at once: below HOST_MAX_IN_FLIGHT, so its other requests still fit. */
export const HOST_CLIENT_OUTBOX_CONCURRENCY = 16;
/** Wait before sending an entry again that the host refused with `busy`. Each send counts toward HOST_CLIENT_MAX_RESEND_CONNECTIONS. */
export const HOST_CLIENT_BUSY_RETRY_MS = 1_000;
/** Reads of `getOperationStatus` after a restart before its entries go to the person as not confirmed. Never a resend. */
export const HOST_CLIENT_STATUS_READ_ATTEMPTS = 3;
/** One catch-up episode: pages allowed after the cursor passes the head seen at its start, and its deadline. */
export const HOST_CLIENT_CATCH_UP_TAIL_PAGES = 10;
export const HOST_CLIENT_CATCH_UP_DEADLINE_MS = 10 * 60_000;

export type HostCapability = 'transcript.v1' | 'projects.register' | 'providers.v1' | (string & {});

export interface HostLimits {
  maxFrameBytes: number;
  maxOpenSessions: number;
  maxPageMessages: number;
  maxPageBytes: number;
}

export type HostRetry = 'never' | 'sameId' | 'afterState';

export type HostErrorCode =
  | 'badFrame'
  | 'busy'
  | 'notReady'
  | 'unknownType'
  | 'invalidRequest'
  | 'protocolUnsupported'
  | 'epochChanged'
  | 'unknownSession'
  | 'unknownProject'
  | 'unknownPrompt'
  | 'promptIdConflict'
  | 'notADirectory'
  | 'providerUnsupported'
  /** The session's provider is not signed in on this host. Carries `provider` and `detail?`. */
  | 'providerNotSignedIn'
  | 'tooLarge'
  | 'shuttingDown'
  | 'internal'
  // answerDecision and getDecision
  | 'decisionClosed'
  | 'answerInFlight'
  | 'answerRejected'
  | 'decisionNotFound'
  | 'decisionTooLarge'
  | 'decisionNotRenderable'
  | (string & {});

export interface HostError {
  code: HostErrorCode;
  message: string;
  retry: HostRetry;
  [detail: string]: unknown;
}

/** How a prompt stands. `cancelled` covers both a cancel before it ran and a stop. */
export type HostPromptStatus = 'queued' | 'running' | 'completed' | 'failed' | 'interrupted' | 'cancelled';

export type HostSessionStatus = 'idle' | 'running' | 'waiting' | 'interrupted' | 'failed';

export type HostTurnOutcome = 'completed' | 'failed' | 'interrupted' | 'cancelled' | 'unknown';

// ---------------------------------------------------------------------------
// Client to host
// ---------------------------------------------------------------------------

/** Open union: a client treats a kind it does not know as not renderable, never as an error. */
export type HostDecisionKind = 'askUserQuestion' | 'exitPlanMode' | (string & {});

/** What a client can show and answer. Only `decisionKinds` is read today; other fields are ignored. */
export interface HostClientRenders {
  decisionKinds?: HostDecisionKind[];
}

export interface HostHelloRequest {
  type: 'hello';
  reqId: string;
  protocol: { min: number; max: number };
  client: { name: string; version: string; instanceId: string };
  /** Omitted means the client renders no decision kind: it is offered decline only. */
  renders?: HostClientRenders;
}

export interface HostListProjectsRequest { type: 'listProjects'; reqId: string; cursor?: string }
/** Which providers this host runs and whether each is signed in, checked again on the call. */
export interface HostListProvidersRequest { type: 'listProviders'; reqId: string }
export interface HostRegisterProjectRequest { type: 'registerProject'; reqId: string; requestId: string; path: string }
export interface HostListSessionsRequest {
  type: 'listSessions'; reqId: string; projectId?: string; limit?: number; cursor?: string;
}

/** Mirrors the sync route's `RemoteTurnOptions`, so both routes queue the same row. */
export interface HostPromptOptions {
  model?: string;
  mode?: 'planning' | 'agent';
  effortLevel?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
}

export interface HostCreateSessionRequest {
  type: 'createSession';
  reqId: string;
  requestId: string;
  epoch: string;
  projectId: string;
  provider: string;
  model?: string;
  mode?: 'planning' | 'agent' | 'auto';
  initialPrompt?: { text: string; options?: HostPromptOptions };
}

export interface HostSubmitPromptRequest {
  type: 'submitPrompt';
  reqId: string;
  sessionId: string;
  epoch: string;
  promptId: string;
  text: string;
  /** The sender's clock. Display only: execution order is host acceptance order. */
  sentAt?: number;
  options?: HostPromptOptions;
}

export interface HostCancelPromptRequest { type: 'cancelPrompt'; reqId: string; sessionId: string; epoch: string; promptId: string }
export interface HostStopRequest { type: 'stop'; reqId: string; sessionId: string; epoch: string; promptId: string }

/** What a person sent for a decision: a kind-specific value, or a refusal to answer. */
export type HostDecisionAnswer =
  | { type: 'answer'; value: unknown }
  | { type: 'decline' };

export interface HostAnswerDecisionRequest {
  type: 'answerDecision';
  reqId: string;
  sessionId: string;
  epoch: string;
  decisionId: string;
  /** Client-minted; the same across that client's retries of this one answer. */
  answerId: string;
  answer: HostDecisionAnswer;
}

export interface HostGetDecisionRequest { type: 'getDecision'; reqId: string; sessionId: string; decisionId: string }

export type HostOperationRef =
  | { op: 'createSession'; requestId: string }
  | { op: 'submitPrompt'; sessionId: string; promptId: string }
  | { op: 'answerDecision'; sessionId: string; decisionId: string; answerId: string };

export interface HostGetOperationStatusRequest { type: 'getOperationStatus'; reqId: string; ops: HostOperationRef[] }
export interface HostGetSessionStateRequest { type: 'getSessionState'; reqId: string; sessionId: string }
export interface HostListQueueRequest { type: 'listQueue'; reqId: string; sessionId: string; cursor?: string }

/** The client's newest cached row, for the anchor check. */
export interface HostTranscriptAnchor { epoch: string; headSeq: number; headCreatedAt: number }

export interface HostOpenRequest {
  type: 'open'; reqId: string; sessionId: string; have?: HostTranscriptAnchor; limit?: number; maxBytes?: number;
}
export interface HostPullRequest {
  type: 'pull'; reqId: string; sessionId: string; direction: 'older' | 'newer'; cursor: number; limit?: number; maxBytes?: number;
}
export interface HostCloseRequest { type: 'close'; sessionId: string }

export type HostControlRequest =
  | HostHelloRequest
  | HostListProjectsRequest
  | HostListProvidersRequest
  | HostRegisterProjectRequest
  | HostListSessionsRequest
  | HostCreateSessionRequest
  | HostSubmitPromptRequest
  | HostCancelPromptRequest
  | HostStopRequest
  | HostGetOperationStatusRequest
  | HostGetSessionStateRequest
  | HostListQueueRequest
  | HostAnswerDecisionRequest
  | HostGetDecisionRequest;

export type HostClientFrame = HostControlRequest | HostOpenRequest | HostPullRequest | HostCloseRequest;

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export interface HostHelloResult {
  protocol: number;
  host: { hostId: string; name: string; version: string; bootId: string; platform: string };
  epoch: string;
  capabilities: HostCapability[];
  /** Kinds this host can raise today. */
  decisionKinds: HostDecisionKind[];
  /**
   * Providers a session on this host can be created with, as `createSession`
   * takes them. Sign-in is not here: `listProviders` checks it on the call.
   * Omitted by a host without `providers.v1`, which runs `claude-code` only.
   */
  providers?: string[];
  limits: HostLimits;
}

/**
 * `signedIn` and `notSignedIn` come from the provider's own check on the host
 * (Codex: its account read); `unknown` when there is no cheap check (Claude)
 * or the check failed. No credential, account name or address is ever sent.
 */
export type HostProviderSignIn = 'signedIn' | 'notSignedIn' | 'unknown';

export interface HostProviderStatus {
  provider: string;
  /** The provider's executable resolves on the host. */
  installed: boolean;
  signIn: HostProviderSignIn;
  /** What to do, for a person: e.g. "Run `codex login` on <host>." */
  detail?: string;
  /** When the host checked, epoch ms. A result may be reused for up to 30 s. */
  checkedAt: number;
}

export interface HostListProvidersResult { providers: HostProviderStatus[] }

export interface HostProject { projectId: string; name: string; path: string }
export interface HostListProjectsResult { projects: HostProject[]; nextCursor?: string }
export interface HostRegisterProjectResult { projectId: string; created: boolean }

export interface HostSessionSummary {
  sessionId: string;
  projectId: string;
  title: string;
  provider: string;
  model?: string;
  createdAt: number;
  updatedAt: number;
  status: HostSessionStatus;
  openDecisions: number;
  queued: number;
}
export interface HostListSessionsResult { sessions: HostSessionSummary[]; nextCursor?: string }

export interface HostCreateSessionResult { sessionId: string; created: boolean; initialPromptId?: string }
export interface HostSubmitPromptResult { promptId: string; status: HostPromptStatus; duplicate: boolean }
export interface HostCancelPromptResult { status: HostPromptStatus }
export interface HostStopResult { stopped: boolean; status: HostPromptStatus }

/** Typed per operation kind; never a free status string. */
export type HostOperationStatus =
  | { op: 'createSession'; requestId: string; recorded: true; sessionId: string; initialPromptId?: string }
  | { op: 'createSession'; requestId: string; recorded: false }
  | { op: 'submitPrompt'; sessionId: string; promptId: string; recorded: true; status: HostPromptStatus }
  | { op: 'submitPrompt'; sessionId: string; promptId: string; recorded: false }
  | HostAnswerOperationStatus;
export interface HostGetOperationStatusResult { results: HostOperationStatus[] }

/** Decision states. `open` and `delivering` are open; the rest are terminal and never change. */
export type HostOpenDecisionState = 'open' | 'delivering';
export type HostClosedDecisionState = 'answered' | 'declined' | 'cancelled' | 'expired' | 'interrupted' | 'unknown' | 'unsupported';
export type HostDecisionState = HostOpenDecisionState | HostClosedDecisionState;

/**
 * What became of one answer, by its id. `notRecorded` after a host restart is
 * shown as "<host> has no record of this", never as "not delivered".
 * `unknown` is never shown as success.
 */
export type HostAnswerOperationStatus =
  { op: 'answerDecision'; sessionId: string; decisionId: string; answerId: string } & (
    | { outcome: 'notRecorded'; decisionState?: 'open' }
    | { outcome: 'inFlight'; decisionState: 'delivering' }
    | { outcome: 'otherInFlight'; decisionState: 'delivering' }
    | { outcome: 'applied'; decisionState: 'answered' | 'declined' }
    /** The provider has the answer; the host could not record it yet. */
    | { outcome: 'appliedUnconfirmed'; decisionState: 'answered' | 'declined' }
    | { outcome: 'unknown'; decisionState: 'unknown'; reason?: string }
    | { outcome: 'closedWithoutThisAnswer'; decisionState: HostClosedDecisionState; reason?: string }
  );

/**
 * `answerDecision` success. A refusal is an `ok: false` reply whose error code
 * is `decisionClosed` (with `state`, `reason`), `answerInFlight` (with
 * `byThisAnswer`), `answerRejected` (with `detail`; `retry: 'sameId'` means
 * retry with the same answer id) or `decisionNotFound`.
 */
export type HostAnswerDecisionResult =
  | { outcome: 'applied'; state: 'answered' | 'declined'; decisionId: string; answerId: string; duplicate?: true }
  | { outcome: 'appliedUnknown'; state: 'unknown'; decisionId: string; answerId: string; reason?: string; duplicate?: true }
  /** Delivered with the outcome in `state`; the host could not record it yet. */
  | { outcome: 'appliedUnconfirmed'; state: 'answered' | 'declined' | 'unknown'; decisionId: string; answerId: string; reason?: string };

/** An open decision as `SessionState` carries it, computed per connection. */
export interface HostDecisionSummary {
  decisionId: string;
  kind: HostDecisionKind;
  title: string;
  /** The queued prompt whose turn raised it. */
  promptId: string;
  state: HostOpenDecisionState;
  openedAt: number;
  /** UTF-8 bytes of the full request body. */
  bodyBytes: number;
  /** False when this client did not declare the kind in `hello.renders`. */
  renderable: boolean;
  /** What is missing when not renderable, e.g. `['decisionKind:exitPlanMode']`. */
  needs?: string[];
  /** Always true: decline is the answer a client offers for a decision it cannot show. */
  declineAvailable: true;
  /** The request body, when renderable and within the inline budgets (48 KiB each, 128 KiB per state). Otherwise `getDecision`. */
  request?: unknown;
}

export interface HostDecisionDetail {
  decisionId: string;
  sessionId: string;
  promptId: string;
  provider: string;
  kind: HostDecisionKind;
  title: string;
  state: HostDecisionState;
  closeReason?: string;
  openedAt: number;
  closedAt?: number;
  bodyBytes: number;
  request: unknown;
}

/** `getDecision` result. A body above 512 KiB is refused with `decisionTooLarge` (`bodyBytes`, `limitBytes`). */
export interface HostGetDecisionResult { decision: HostDecisionDetail }

export interface HostQueueEntry { promptId: string; queuedAt: number }
export interface HostListQueueResult { queue: HostQueueEntry[]; nextCursor?: string }

export interface HostLastTurn {
  promptId: string;
  outcome: HostTurnOutcome;
  endedAt: number;
  errorCode?: string;
  error?: string;
}

export interface HostSessionState {
  sessionId: string;
  epoch: string;
  bootId: string;
  /** Per session per boot; orders state frames, never transcript. */
  rev: number;
  status: HostSessionStatus;
  turn: { promptId: string; startedAt: number } | null;
  /** Oldest first, first 50; the rest via `listQueue`. */
  queue: HostQueueEntry[];
  queueTotal: number;
  /** Open and delivering decisions, oldest first. Closed ones leave this list; the transcript records how. */
  decisions: HostDecisionSummary[];
  lastTurn: HostLastTurn | null;
  /** Informational; a client never advances its transcript cursor from it. */
  headSeq: number;
}

// ---------------------------------------------------------------------------
// Host to client
// ---------------------------------------------------------------------------

export type HostReplyFrame =
  | { type: 'reply'; reqId: string; ok: true; result: unknown }
  | { type: 'reply'; reqId: string; ok: false; error: HostError };

export interface HostTranscriptEntry {
  seq: number;
  createdAt: number;
  source: string;
  direction: string;
  content: string;
  /**
   * The row's metadata as stored. A local host's turn stamps `promptId` (the
   * queued prompt's id) on the input row it writes for that prompt; an
   * answer given after its turn runs as prompt `decision:<decisionId>`, so a
   * client can recognise that row exactly. Hosts without the stamp leave it out.
   */
  metadata?: Record<string, unknown>;
  hidden: boolean;
}

export interface HostPageFrame {
  type: 'page';
  reqId: string;
  sessionId: string;
  epoch: string;
  messages: HostTranscriptEntry[];
  /**
   * `oldestSeq`, `newestSeq` and `prevSeq` are in the host's filtered order:
   * each is a row the client is or was sent (0 when there is none). Filtered
   * rows never appear as cursors; the host scans past them itself.
   */
  oldestSeq: number;
  newestSeq: number;
  /** For a newer page, the cursor it continues from; for the newest or an older page, the visible row just below it. */
  prevSeq: number;
  /** Exact: true only when a visible row was left out on that side. */
  hasOlder: boolean;
  hasNewer: boolean;
  /** The session's highest row id, filtered or not. Informational. */
  headSeq: number;
  /** The client's anchor was not found: replace the cached range with this page. */
  reset: boolean;
  /**
   * On the reply to `open` only: the session's current state, so opening or
   * reopening shows status and decisions without a separate request. When the
   * page and the state do not fit in one frame, the host omits it here and
   * sends a `sessionState` frame right after the page.
   */
  state?: HostSessionState;
}

export interface HostLiveFrame {
  type: 'live';
  sessionId: string;
  epoch: string;
  messages: HostTranscriptEntry[];
  /** The newest row the host sent this connection before this frame, in filtered order. */
  prevSeq: number;
  headSeq: number;
  more?: boolean;
}

export type HostUnavailableReason = 'unknownSession' | 'notHost' | 'transcriptDisabled' | 'busy';
export interface HostUnavailableFrame { type: 'unavailable'; reqId: string; sessionId: string; reason: HostUnavailableReason }

export interface HostSessionStateFrame { type: 'sessionState'; state: HostSessionState }

/** A subscription the host ended because the connection opened too many. */
export interface HostPausedFrame { type: 'paused'; sessionId: string }

/** Unsolicited: a frame that could not be read, or a connection refused. Followed by close. */
export interface HostErrorFrame { type: 'error'; code: 'badFrame' | 'busy' | 'slowConsumer' | (string & {}); message: string }

export type HostServerFrame =
  | HostReplyFrame
  | HostPageFrame
  | HostLiveFrame
  | HostUnavailableFrame
  | HostSessionStateFrame
  | HostPausedFrame
  | HostErrorFrame;

export type HostFrame = HostClientFrame | HostServerFrame;
