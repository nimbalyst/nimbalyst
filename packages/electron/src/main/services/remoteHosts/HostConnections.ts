/**
 * The main process's connections to remote agent hosts. One app-wide
 * instance, built with injected dependencies (see `service.ts` for the
 * production wiring); no Electron import, so it runs under vitest as is.
 *
 * - One `HostClient`, one store and one outbox per host for the whole app,
 *   shared by every window and by every folder of the host. "Route" below is
 *   a configured host: its key (`HostRecord.hostKey`) is published as
 *   `routeId`. A client starts on first demand, and at launch for a route whose outbox is not empty, so a prompt left unconfirmed at
 *   quit is reconciled. It runs until shutdown or until the host is removed.
 * - A host has folders: each is registered on the host by itself and has its
 *   own session list, fetched for its project. The store has one cached list
 *   for them all; each summary says its project (`folderSessions`).
 * - Each route keeps its data in `<root>/<routeId>/<host dir>/`, a
 *   `FileHostClientStore` (binding, outbox, cached session list, bounded
 *   transcript tails). `route.json` beside it names the current host
 *   directory: `unbound` until a replaced host is confirmed, then
 *   `host-<hash of the new host id>`, so a live store never has to be
 *   renamed and the old host's directory stays as it was.
 * - Removing a host first takes its requests out of every outbox it has
 *   (`setAsideHostOutbox`) and only then out of the list. So whichever list a
 *   launch goes by, this version's or an earlier one's, an older copy or a
 *   restored one, there is nothing to send for a host that was removed. It
 *   writes neither `route.json` nor a binding.
 * - Windows watch sessions by key (`host:<routeId>:<sessionId>`): the route
 *   in the key owns the watch, so two routes to one host never share a view
 *   and removing a route ends every view it owns, with one last publication.
 *   Watches are ref-counted per session: the first watcher opens it on the
 *   host, the last one to leave closes it, which also keeps one connection
 *   under the host's limit of open sessions. A reconnect reopens what is
 *   still watched (the client does that); a session the host paused is
 *   reopened by the next watcher.
 * - Currency. A view's session state is published only while main certifies
 *   it as a current observation of this subscription (`certifiedState`): the
 *   connection ready, the subscription neither paused nor unavailable, an
 *   open of it answered on this connection, and the state from the live
 *   boot and epoch. Every transition that ends that goes through
 *   `invalidateObservation`; otherwise the published state is null and
 *   nothing a window shows reads as what the host is doing now.
 * - Session lists have no push on the wire, so main asks again: when a watched
 *   session's certified state changes, when a create or prompt resolves (at
 *   most once per `LIST_COALESCE_MS` per folder), and every `LIST_POLL_MS`
 *   while the route is ready and a window shows the folder's group (`showList`). Never
 *   two of its own at once, none while nothing shows the route, and it never
 *   starts a connection.
 * - Host sessions are never written to the sessions database. A watcher gets
 *   `HostSessionSnapshot`s: the existing `RemoteSessionSnapshot` shape, with
 *   messages projected from the cached rows by a private `TranscriptRuntime`
 *   that only processes rows newer than it has seen, plus a `host` part with
 *   the rows, session state, connection and this session's outbox entries.
 */

import { createHash, randomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, renameSync } from 'node:fs';
import * as path from 'node:path';
import type {
  HostAnswerDecisionRequest,
  HostCreateSessionResult,
  HostDevicesChangedFrame,
  HostError,
  HostListProjectsResult,
  HostListProvidersResult,
  HostListSessionsResult,
  HostPromptOptions,
  HostRegisterProjectResult,
  HostSessionState,
  HostSessionSummary,
  HostStopResult,
  HostSubmitPromptResult,
  HostTranscriptEntry,
} from '@nimbalyst/collab-protocol';
import { HOST_CLIENT_MAX_OUTBOX, RELAY_DEVICES_CAPABILITY } from '@nimbalyst/collab-protocol';
import {
  createHostClient,
  HostConnectionLostError,
  HostOutboxFullError,
  HostOutboxUnconfirmedError,
  HostRequestError,
  hostClientHello,
  HostStoreWriteError,
  type CachedRange,
  type HostAnswerOutcome,
  type HostClient,
  type HostClientOptions,
  type HostClientEvent,
  type HostClientStatus,
  type HostOlderPage,
  type OutboxEntry,
  type RouteBinding,
} from '@nimbalyst/runtime/sync/hostSession/hostClient';
import { createHostRoutes, type HostRoutes, type SyncRoute } from './hostRoutes';
import { retryActs } from './retryActs';
import { hostNotReachableHere, STORE_IN_USE, storeOpenFailed } from '../../../shared/remoteHostSentences';
import {
  createFileHostClientStore,
  hostStoreHasOutbox,
  hostStoreHoldsAnything,
  HostStoreClosedError,
  HostStoreLockedError,
  HostStoreUnverifiedWriteError,
  removeCachedTails,
  removeHostStore,
  setAsideHostOutbox,
  type FileHostClientState,
  type FileHostClientStore,
  type FileHostClientStoreOptions,
  type FileStoreReport,
} from '@nimbalyst/runtime/sync/hostSession/fileHostClientStore';
import { HostRouteError, type HostPipe } from '@nimbalyst/runtime/sync/hostSession/pipe';
import type { RelayClientTransportOptions } from '@nimbalyst/runtime/sync/hostSession/relay/clientTransport';
import type { SessionData } from '@nimbalyst/runtime/ai/server/types';
import type { RemoteSessionSnapshot } from '../../../shared/remoteSessions';
import type { HostInstall, HostRemovalReply } from '../../../shared/remoteHostSetup';
import type { HostSyncView, HostWays } from '../../../shared/remoteHostSync';
import { foldersOf, HostListUnverifiedWriteError, relayOf, sshOf, withFolder, withRelay, type HostRelayTransport, type HostFolder, type HostListStore, type HostRecord } from './hostList';
import { hostSessionKey, parseHostSessionKey } from './sessionKey';
import { HOST_VIEW_BOUNDS, HostProjection, rowBytes, type HostProjectionBounds } from './hostProjection';
import { decorateHostTranscript, type HostCardPair, type HostDecisionCard, type HostOpenDecisionWithoutCard } from './hostTranscriptView';
import { settlingRecord, type HostDecisionSettling } from '../../../shared/hostDecisionSettling';
import { checkAddHostInput, checkFolder, type AddHostField, type AddHostFields } from './addHostInput';

export type { HostDecisionSettling } from '../../../shared/hostDecisionSettling';

/** How long a call that needs the connection waits for it before answering with the status. */
export const HOST_READY_TIMEOUT_MS = 45_000;
/**
 * Settled outbox ids (resolved or failed for good) remembered per route
 * beyond those still in the outbox, so a view never offers one again. An id
 * whose entry is still in the outbox (its removal failed) is kept for as long
 * as the entry is, so the list holds at most this many plus the outbox's own
 * bound (`HOST_CLIENT_MAX_OUTBOX`, 100); an unreadable store defers the prune
 * until it reads again.
 */
const RESOLVED_IDS_KEPT = 500;
/** Reads of a session's state after an answer outcome, at most, before main gives up and the card follows the last state it has. */
export const MAX_STATE_READ_ATTEMPTS = 3;
/** Between two of those reads after a refusal the host asks to retry. */
export const STATE_READ_RETRY_MS = 1_000;
/**
 * How long an "Answer sent" record outlives its state read while the state no
 * longer lists the decision and its result row has not arrived. A host built
 * before 2026-12-23 sends that row on a timer of its own (up to 300 ms), after
 * the state; one built since sends the row first, and nothing is held.
 */
export const ANSWER_ROW_HOLD_MS = 2_000;
/** Between two of main's own fetches of a route's session list, at least. */
export const LIST_COALESCE_MS = 2_000;
/** Between two of them while a group is shown and nothing else asked. */
export const LIST_POLL_MS = 30_000;
/** At most this many settling records per view; the oldest goes first. */
export const MAX_SETTLING_RECORDS = 32;
/** Decision kinds the desktop answers. */
const DESKTOP_DECISION_KINDS = ['askUserQuestion', 'exitPlanMode'];
const INITIAL_DIR = 'unbound';
/** In a host's directory, `route.json` and what an interrupted write of it leaves; everything else there is a store. */
const isRouteFile = (name: string) => name === 'route.json' || name.startsWith('route.json.');

/** What the way through sync takes from the client it carries. */
export type SyncRouteClient = Pick<RelayClientTransportOptions, 'hello' | 'storedBootId' | 'onWake'>;

/** How a host is connected now, for whoever answers for its way through sync. */
export interface HostConnectionFacts { ways: HostWays | null; state: HostConnectionState; capabilities: string[] | null }

/** Reaching hosts through Nimbalyst sync (production: `hostSync.ts`). */
export interface HostSyncPort {
  /** The way through sync to a host, when it may be used now: the same one for the same `client` until something about it changes, which `HostConnections.syncChanged` then says. */
  routeFor(record: HostRecord, client: SyncRouteClient): SyncRoute | null;
  /** The client `routeFor` was asked for is over. */
  closeRoute?(routeId: string): void;
  /** For a host with no ssh, why `routeFor` gives nothing. */
  noWay?(record: HostRecord): HostRouteError;
  viewOf?(record: HostRecord, facts: HostConnectionFacts): HostSyncView | null;
  /** The connection became ready, or stopped being it. */
  onConnection?(routeId: string, ready: boolean): void;
  onDevicesChanged?(routeId: string, change: HostDevicesChangedFrame): void;
  /** The host is no longer in the list. */
  onGone?(routeId: string): void;
}

export interface HostConnectionsDeps {
  /** `userData/remote-hosts`. Nothing is created under it until a host is added or used. */
  root: string;
  hostList: HostListStore;
  /** The route's connect function (production: `createSshConnect` with the SSH policy). */
  connectFor(record: HostRecord): (signal?: AbortSignal) => Promise<HostPipe>;
  /** Absent: ssh is the only way to a host. */
  sync?: HostSyncPort;
  client: { name: string; version: string; instanceId: string };
  log(event: string, data?: Record<string, unknown>): void;
  /** Small host status, to every window. */
  broadcastStatus(view: HostView): void;
  /** A host left the host list, to every window (each drops its group, rows and selections: every session key of the route). */
  broadcastRemoved?(routeId: string): void;
  /** A folder's session list as the host just gave it, fetched by main itself, to every window. */
  broadcastSessions?(routeId: string, sessions: HostSessionListItem[], folderId: string): void;
  /**
   * A route was bound to a different host (the person confirmed it), to every
   * window: each drops what it showed of the route's sessions, which were the
   * old host's, and lists the new host's. The route itself stays.
   */
  broadcastHostReplaced?(routeId: string): void;
  /**
   * Wake, unlock or an online edge (production: `onNetworkAvailable`).
   * Subscribed when the service is created, which happens only once a host is
   * configured or used; unsubscribed on shutdown.
   */
  onNetworkAvailable?(cb: () => void): () => void;
  /** Checks an alias before it is stored; production uses the transport's own check. */
  validateAlias?(alias: string): void;
  snapshotDelayMs?: number;
  readyTimeoutMs?: number;
  newId?: () => string;
  now?: () => number;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Tests: the client's own timers too, for its reconnect schedule. */
  clientTimers?: Required<Pick<HostClientOptions, 'setTimer' | 'clearTimer'>>;
  /** Tests: open the store another way (to fail a write). */
  openStore?: (dir: string, onReport: (report: FileStoreReport) => void) => FileHostClientStore;
  /** Tests: the store's file system seam, for opens and removals alike. */
  storeOptions?: Pick<FileHostClientStoreOptions, 'fs'>;
  /** What one watched session's view holds at most (cached tail plus loaded older rows). */
  viewBounds?: HostProjectionBounds;
  /** Resolved ids kept per route beyond those still in the outbox (default `RESOLVED_IDS_KEPT`). */
  resolvedIdsKept?: number;
  /** Between two state reads after a retryable refusal (default `STATE_READ_RETRY_MS`). */
  stateReadRetryMs?: number;
  /** Between two retries of a client's owed outbox removal (default: the client's `HOST_CLIENT_REMOVAL_RETRY_MS`). */
  removalRetryMs?: number;
  /** Bound on a view's settling records (`MAX_SETTLING_RECORDS`). */
  maxSettlingRecords?: number;
  /** How long an "Answer sent" record waits for the decision's result row (default `ANSWER_ROW_HOLD_MS`). */
  answerRowHoldMs?: number;
}

export type HostConnectionState = HostClientStatus['state'] | 'stopped' | 'storeUnavailable';

/** One folder of a host, as published. */
export interface HostFolderView {
  folderId: string;
  path: string;
  label?: string;
  /** Its project on the host, once registered. */
  projectId: string | null;
  /** The folder is being registered on the host now. */
  registering: boolean;
  /** The host refused the folder (missing, not a directory, unreadable): its reason. Memory only; Retry asks again. */
  error?: string;
}

export interface HostView {
  /** The host's key (`HostRecord.hostKey`). */
  routeId: string;
  label: string;
  /** Null for a host with no ssh transport this version can use. */
  sshAlias: string | null;
  /** The ways to the host and the one in use. Null while no connection was asked for. */
  ways: HostWays | null;
  /** The line about Nimbalyst sync on the card. Null: none, and the card is as it is without sync. */
  sync: HostSyncView | null;
  folders: HostFolderView[];
  hostId: string | null;
  hostName: string | null;
  /** `after`: why a stopped route is stopped, when a removal closed it and did not finish. */
  status: HostClientStatus | { state: 'stopped'; after?: 'removalFailed' } | { state: 'storeUnavailable'; message: string };
  /**
   * Unconfirmed requests in the outbox; null when the store cannot confirm
   * what it holds (an unverified write it cannot read back, another writer,
   * or saved state that could not be opened), never 0 for "unknown".
   */
  outbox: number | null;
  /** Why `outbox` is null. */
  outboxError?: string;
  /**
   * Of `outbox`, those in state `pending`: the ones the client sends by itself
   * once connected. The rest wait for the person (Send again, Check status).
   * Null when `outbox` is.
   */
  outboxPending: number | null;
  /**
   * Of `outboxPending`, those the client is not sending on a ready connection
   * now (`HostOutboxView.active` is false): the record of the send could not be
   * written. 0 while not ready; null when `outbox` is.
   */
  outboxIdle: number | null;
  /**
   * Of `outbox`, those not being sent by themselves (not `pending`) that
   * belong to no session: a create the host refused, say. Null when `outbox` is.
   */
  outboxNoSession: number | null;
  /** The new-session requests saved here that the host has not confirmed, oldest first; null when `outbox` is. */
  pendingCreates: HostPendingCreate[] | null;
  /**
   * Another host directory of this route (a host it reached before a replaced
   * host was confirmed) holds saved requests, or cannot be read. Those are
   * never sent, and a removal keeps them.
   */
  earlierHostsUnsent: boolean;
  /** What opening the store found (a kept copy of an unreadable file, and so on). */
  storeReports: FileStoreReport[];
  /** Retry does something in this state (`retryActs`); `retry` is a no-op otherwise. */
  retryActs: boolean;
  /** Nimbalyst's setup installed the host this route runs, and which version. Absent otherwise. */
  installed?: HostInstall;
  error?: string;
}

/** A new session asked for on this computer that the host has not confirmed. Send again re-sends it under `id`. */
export interface HostPendingCreate {
  id: string;
  /** The folder it is for; null when that folder is no longer shown. */
  folderId: string | null;
  provider: string;
  /** Its first prompt, when it has one. */
  text?: string;
  createdAt: number;
  state: OutboxEntry['state'];
  /** The client is working on it on its connection now (as `HostOutboxView.active`). */
  active: boolean;
  /** Why the host refused it, as a code; its words are not published. */
  refusalCode?: string;
}

export interface HostSessionListItem extends HostSessionSummary {
  sessionKey: string;
  routeId: string;
  hostId: string;
}

export interface HostOutboxView {
  id: string;
  op: OutboxEntry['op'];
  state: OutboxEntry['state'];
  sessionId: string | null;
  /** An answer's decision, so a view can hold that decision's card while its answer waits. */
  decisionId?: string;
  /** A prompt's text, so a view can show what is waiting. */
  text?: string;
  message?: string;
  refusal?: HostError;
  createdAt: number;
  /**
   * The client is working on it on its connection now (`HostClient.outboxLife`
   * is `active`): a send queued, in flight or waiting out busy, or a status
   * read for an entry sent to an earlier boot. Read from the client at each
   * publication, never inferred. A pending entry that is not active on a ready
   * connection is sent only by the person's Send again (or the next
   * connection's pass).
   */
  active: boolean;
  /**
   * A send record exists on the stored entry now (`sentOnBootId` or `sends`). Not
   * "ever transmitted": a chosen Send again resets both before its own send
   * record is written.
   */
  wasSent: boolean;
}

export interface HostSessionSnapshot extends RemoteSessionSnapshot {
  host: {
    routeId: string;
    hostId: string;
    sessionId: string;
    connection: HostView['status'];
    epoch: string | null;
    tailSeq: number;
    cursor: number;
    /**
     * The session's state, non-null only while main certifies it as a current
     * observation of this subscription (`certifiedState`). Null while
     * connecting, before the open's reply on a new connection, after a host
     * restart or an epoch change until the new state, while paused or
     * unavailable, and in the last publication of a removed route.
     */
    state: HostSessionState | null;
    /** No open of this session answered on this connection yet: what is shown is the cached tail. */
    cached: boolean;
    /** The last publication of a view whose route was removed: nothing follows it. */
    removed?: true;
    paused?: 'evicted' | 'catchUp';
    unavailable?: string;
    /** This session's outbox entries; null when the store cannot confirm what it holds, with `outboxError`. */
    outbox: HostOutboxView[] | null;
    outboxError?: string;
    /** The route's name for the host, for what the view says. */
    label: string;
    /** Each question or plan card in `session.messages` with its decision. */
    decisionCards: HostDecisionCard[];
    /** Open decisions whose card is older than the rows held. */
    openWithoutCard: HostOpenDecisionWithoutCard[];
    /**
     * Older rows loaded into this view (before the cached tail), and whether
     * the host has more: null while no page has said, `limitReached` once the view
     * holds as much as it may.
     */
    older: { loaded: number; oldestSeq: number; hasOlder: boolean | null; limitReached: boolean };
    /**
     * Requests of this session that resolved since this app started (newest
     * last). Every id whose entry is still in the outbox is here; others are
     * bounded. A view treats them as done whatever a later write says.
     */
    resolvedIds: string[];
    /** Requests of this session that failed for good since this app started (`outboxFailed`); same bound. Never live, whatever the disk still holds. */
    failedIds: string[];
    /**
     * Decisions whose answer outcome reached main while it reads the
     * session's state again (bounded, `MAX_STATE_READ_ATTEMPTS`). Each is
     * removed in the publication that carries the read's state, or when the
     * read gives up, the connection leaves ready, the epoch changes or the
     * last watcher goes.
     */
    settling: HostDecisionSettling[];
    /**
     * This publication's place in main's order (one counter for the whole
     * service, so it only grows). A reply carries `afterPubSeq`: a
     * publication with a higher `pubSeq` was built after that reply settled.
     */
    pubSeq: number;
  };
}

export type HostRequestOutcome<T> =
  | { ok: true; id: string; result: T; afterPubSeq?: number }
  | {
    ok: false;
    id: string;
    afterPubSeq?: number;
    /**
     * After a failed save, what the outbox holds (`HostStoreWriteDisposition`):
     * `notSaved`: nothing was kept and nothing will be sent. `queued`: saved,
     * not sent yet; it is sent when the host is reached again, or, if the host
     * restarted first, it is shown as needing the person's decision; its
     * outcome arrives as an outbox event. `unchanged`: still waiting for the person as it
     * was; nothing is sent by itself. `unverified`: whether it was saved could
     * not be told; the outbox shows it if it was, and it is never shown as
     * not saved. `closed`: the app is shutting down; the entry stays for the
     * next launch.
     */
    state: 'needsUser' | 'notConfirmed' | 'refused' | 'hostReplaced' | 'notSaved' | 'queued' | 'unchanged' | 'unverified' | 'outboxFull' | 'closed' | 'failed';
    message: string;
    refusal?: HostError;
    /** For a failed save: what the write failed with, for a view to quote after its own sentence. */
    cause?: string;
  };

export class HostConnectionsError extends Error {
  constructor(
    readonly code: 'unknownHost' | 'unknownFolder' | 'unknownSession' | 'notReady' | 'notRegistered' | 'invalidInput' | 'shutDown' | 'storeUnavailable' | 'cardMismatch',
    message: string,
    /** For `invalidInput`: which field of the add form it is about. */
    readonly field?: AddHostField,
  ) {
    super(message);
    this.name = 'HostConnectionsError';
  }
}

/**
 * A failed request as the outcome a view reads, or null for an error that
 * says nothing about what was saved (the caller treats it as unknown).
 * `beforeSave`: a `HostConnectionsError` is raised by the service before the
 * client is called (validation, an unknown session, a store that would not
 * open, a host not reached yet), so nothing was saved: `notSaved`.
 */
export function requestFailure(id: string, error: unknown, beforeSave = true): Extract<HostRequestOutcome<never>, { ok: false }> | null {
  if (error instanceof HostOutboxUnconfirmedError) return { ok: false, id, state: error.state, message: error.message, ...(error.refusal ? { refusal: error.refusal } : {}) };
  if (error instanceof HostStoreWriteError) return { ok: false, id, state: error.disposition, message: error.message, cause: errorMessage(error.cause) };
  if (error instanceof HostOutboxFullError) return { ok: false, id, state: 'outboxFull', message: error.message };
  if (error instanceof HostConnectionLostError) return { ok: false, id, state: 'closed', message: 'The connection closed before the host confirmed this request.' };
  if (error instanceof HostRequestError) return { ok: false, id, state: 'failed', message: error.message, refusal: error.error };
  if (beforeSave && error instanceof HostConnectionsError) return { ok: false, id, state: 'notSaved', message: error.message };
  return null;
}

/**
 * An answer call that rejected, as an outcome the widget shows. The client
 * rejects only for errors that are not about the answer; these say what is
 * true of the answer's outbox entry. Null for anything else.
 */
export type HostAnswerFailure = { decisionId: string; answerId: string } & (
  | { outcome: 'storeFailed'; disposition: HostStoreWriteError['disposition']; message: string }
  | { outcome: 'notSent'; message: string }
  /** The card the answer came from is not the one that raised this decision, or is no longer held: nothing was sent. */
  | { outcome: 'notThisCard'; message: string }
  | { outcome: 'connectionClosed'; message: string }
  /** The host refused it for good (a `never` failure that is not about the answer, such as a malformed or too large request); nothing waits. */
  | { outcome: 'notAccepted'; message: string }
);

/** What `answerDecision` resolves with: the client's outcome or a failure, and the publication it follows (`afterPubSeq`). */
export type HostAnswerReply = (HostAnswerOutcome | HostAnswerFailure) & { afterPubSeq: number };

export function answerFailure(ids: { decisionId: string; answerId: string }, error: unknown): HostAnswerFailure | null {
  if (error instanceof HostStoreWriteError) return { ...ids, outcome: 'storeFailed', disposition: error.disposition, message: error.message };
  if (error instanceof HostRequestError) return { ...ids, outcome: 'notAccepted', message: 'The host did not accept this answer.' };
  if (error instanceof HostConnectionsError && error.code === 'cardMismatch') return { ...ids, outcome: 'notThisCard', message: error.message };
  if (error instanceof HostConnectionsError) return { ...ids, outcome: 'notSent', message: error.message };
  if (error instanceof HostConnectionLostError) return { ...ids, outcome: 'connectionClosed', message: 'The connection closed before the host confirmed this answer.' };
  return null;
}

export interface AddHostInput extends AddHostFields {
  label?: string;
  sshAlias: string;
  remoteFolder: string;
  remoteCommand?: string[];
  /** The host command as the form has it, one line (see `addHostInput.ts`); used when `remoteCommand` is not given. */
  remoteCommandText?: string;
  remoteStateDir?: string;
  /** Also reach it through Nimbalyst sync: set up the first time it is connected over ssh. */
  throughSync?: boolean;
}

/**
 * What confirming a replaced host came to. The confirmation names the host it
 * confirms (the one the card showed); a route that now reaches another host,
 * or none, is refused with what is true, and nothing changes.
 */
export type HostReplacementReply =
  | { ok: true; hostId: string; keptUnconfirmed: number | null }
  | { ok: false; reason: 'notReplaced'; message: string }
  | { ok: false; reason: 'differentHost'; hostId: string; message: string };

/** A host this computer was let in to through Nimbalyst sync. */
export interface LinkedHost { label: string; relay: HostRelayTransport }

export interface HostConnections {
  /**
   * Checks the input (throws `invalidInput` with the field, saving nothing),
   * saves the host with its first folder and starts connecting, and returns
   * its view at once. Always a new host, also for a destination another host
   * has. The folder is registered when the host is reached; a refusal shows
   * as the folder's `error`.
   */
  add(input: AddHostInput): Promise<HostView>;
  /**
   * Shows another folder of a host, over the connection it has (starting it
   * when there is none), and returns the view at once. Checked as `add` checks
   * its folder. A path the host already lists changes nothing.
   */
  addFolder(routeId: string, input: { path: unknown }): Promise<HostView>;
  /**
   * Stops showing a folder. Nothing on the host changes, an open session stays
   * open, and saved requests stay in the host's outbox as they are.
   */
  removeFolder(routeId: string, folderId: string): HostView;
  list(): HostView[];
  status(routeId: string): HostView;
  /**
   * Takes a host out of the list, with its cached transcripts. What the person
   * typed for it is kept on disk and never sent. One that failed is an answer,
   * not an error, and leaves the host in the list; only an unknown host throws.
   */
  remove(routeId: string): Promise<HostRemovalReply>;
  /**
   * Acts at once where it can: restarts a route that stopped or gave up,
   * attempts now while waiting out a reconnect delay, asks for refused folders
   * again on a ready connection, and opens a store that could not be opened.
   */
  retry(routeId: string): HostView;
  /** The stored record of a route, as a copy. Throws `unknownHost`. */
  record(routeId: string): HostRecord;
  /** Every stored record, as copies. */
  records(): HostRecord[];
  /**
   * The result of a setup action the person started. `command` becomes the
   * route's stored command. `rebuild` connects anew with what is stored,
   * whatever state the connection was in (a client that found the host too old
   * never connects again by itself); what the windows watch stays watched.
   * `installed: null` takes back the note that Nimbalyst installed the host.
   * Not a general edit: the SSH destination, folder and state directory never
   * change here.
   */
  setInstall(routeId: string, change: { installed: HostInstall | null; command?: string[]; rebuild?: boolean }): void;
  /**
   * After `replacedHost`: bind the route to the host it reaches now. Every view
   * of the route ends with a last publication; the old host's binding, outbox
   * and cached tails stay in their directory, never sent to the new host
   * (`keptUnconfirmed`: requests the old host had not confirmed). Refused, with
   * a typed reply, unless the route reaches `hostId` now.
   */
  confirmReplacedHost(routeId: string, hostId: string): Promise<HostReplacementReply>;
  /**
   * A window (`watcher`) shows a folder's group: main keeps its list fresh
   * (`broadcastSessions`) until `hideList` with the same name. Starts no
   * connection and fetches nothing by itself. Here and below, no `folderId`
   * is the folder the host was added with.
   */
  showList(routeId: string, watcher: string, folderId?: string): void;
  /** Ends one. Without `routeId`: every group this watcher shows. */
  hideList(routeId: string | null, watcher: string, folderId?: string): void;
  listSessions(routeId: string, folderId?: string): Promise<{ sessions: HostSessionListItem[]; cached: boolean; error?: string }>;
  /** What the host reports for each provider (installed, signed in). Throws when the host is not ready. */
  listProviders(routeId: string): Promise<HostListProvidersResult>;
  /** What the host has registered, whichever of it is shown here. Needs no folder. */
  listProjects(routeId: string): Promise<HostListProjectsResult>;
  createSession(routeId: string, input: { folderId?: string; provider: string; model?: string; mode?: 'planning' | 'agent' | 'auto'; initialPrompt?: { text: string; options?: HostPromptOptions }; requestId?: string }): Promise<HostCreateSessionResult & { sessionKey: string }>;
  /**
   * Synchronous: the open goes to the host in the background, and snapshots
   * follow. `onClosed`: main ended this watch itself (its route was removed),
   * right after the watch's last publication; the caller lets go of it.
   */
  watch(sessionKey: string, watcherKey: string, listener: (snapshot: HostSessionSnapshot) => void, onClosed?: () => void): () => void;
  submitPrompt(sessionKey: string, input: { text: string; promptId?: string; options?: HostPromptOptions }): Promise<HostRequestOutcome<HostSubmitPromptResult>>;
  /**
   * `card`: the drawn card the answer came from (its tool call id and the
   * epoch it was drawn in). When given, the answer is sent only if that card
   * was last published paired with `decisionId` and its presentation row is
   * held; otherwise it throws `cardMismatch` and nothing is saved.
   */
  answerDecision(sessionKey: string, input: { decisionId: string; answer: HostAnswerDecisionRequest['answer']; answerId?: string; card?: { toolCallId: string; epoch: string } }): Promise<HostAnswerReply>;
  /** Stops the session's running turn. */
  stop(sessionKey: string): Promise<HostStopResult | { stopped: false; reason: 'noTurn' }>;
  /**
   * One older page from the host. When the session is watched and the page
   * joins what its view shows, it is added to the view (`added` rows; none
   * when `limitReached`).
   */
  loadOlder(sessionKey: string, beforeSeq: number): Promise<HostOlderPage & { added: number; limitReached: boolean }>;
  sendAgain(routeId: string, id: string): Promise<HostRequestOutcome<unknown>>;
  checkStatus(routeId: string, id: string): Promise<HostRequestOutcome<unknown>>;
  outbox(routeId: string): HostOutboxView[];
  /** Publishes a watched session's view again (reads the outbox again); nothing when it is not watched. */
  refreshView(sessionKey: string): void;
  /** One request to a connected host, sent once and never again by itself: for what is asked of a host's list of devices. Rejects when it is not connected. */
  request<T>(routeId: string, frame: Record<string, unknown> & { type: string }): Promise<T>;
  /** How the host is connected now, and its record. Null for a host that is not in the list. */
  facts(routeId: string): (HostConnectionFacts & { record: HostRecord; hostId: string | null }) | null;
  /** Every configured host's record, whether or not anything asked for it yet. */
  configured(): HostRecord[];
  /** Saves the host's way through sync. Throws when it cannot be saved. What changed is used from `syncChanged` on. */
  setSync(routeId: string, relay: HostRelayTransport | null): void;
  /** Adds a host that is reached through sync, with no folder yet, and starts connecting. Throws when it cannot be saved. */
  addLinked(host: LinkedHost): HostView;
  /** `routeFor` may answer differently for this host now. */
  syncChanged(routeId: string): void;
  /** Tells every window how the host is now. */
  publish(routeId: string): void;
  /** Start every route whose outbox is not empty. Reads files only; starts nothing otherwise. */
  startAtLaunch(): void;
  /**
   * Synchronous inside: closes every client (which aborts connect attempts and
   * closes pipes), then flushes and closes every store. The range flush writes
   * dirty cached tails with fsync, so its time grows with what is dirty; it is
   * not time-bounded.
   */
  shutdown(): Promise<void>;
}

interface SessionView {
  sessionId: string;
  key: string;
  watchers: Map<string, (snapshot: HostSessionSnapshot) => void>;
  /** Per watcher: what to call when main ends the watch itself (route removal). */
  closers: Map<string, () => void>;
  range: CachedRange | null;
  /** The last state accepted on this subscription; null once `invalidateObservation` ran. Published only through `certifiedState`. */
  state: HostSessionState | null;
  /** A transcript event of this open (or reopen) landed on a live, ready subscription. Cleared by `invalidateObservation`. */
  openCurrent: boolean;
  /** The newest rev accepted per boot, so a late state never replaces a newer one after `state` was cleared. Cleared on an epoch change. */
  lastRev: { bootId: string; rev: number } | null;
  paused?: 'evicted' | 'catchUp';
  unavailable?: string;
  projection: HostProjection;
  /** Card to decision pairs for `pairsEpoch`, fixed when a card is first seen (see `hostTranscriptView.ts`). */
  pairs: Map<string, HostCardPair>;
  pairsEpoch: string | null;
  /** The cards of the last publication: what a window can have drawn. */
  drawn: Map<string, { decisionId: string | null; rowHeld: boolean }>;
  drawnEpoch: string | null;
  /** Older rows a window loaded, valid while the range still starts at `anchorSeq` in `epoch`. */
  older: { epoch: string; anchorSeq: number; rows: HostTranscriptEntry[]; bytes: number; hasOlder: boolean; limitReached: boolean } | null;
  olderVersion: number;
  timer: unknown;
  publishing: Promise<void> | null;
  dirty: boolean;
  closed: boolean;
  /** Decisions whose outcome arrived while main reads the state again (`beginSettling`), by decision id. Memory only. */
  settling: Map<string, SettlingEntry>;
  /** The state read in progress (`runStateRead`); null when none is. */
  stateRead: ViewStateRead | null;
  /** Last generation given to a state read of this view. */
  stateReadSeq: number;
  /** The `pubSeq` of this view's last publication. */
  pubSeq: number;
  /** Title, model and provider as last published (`headerOf`). */
  header: string | null;
  /** The certified status, open decisions and queue length last published (`listFactsOf`): a change makes the list stale. */
  listFacts: string | null;
  /** The last projection and drawing, kept so a publication still goes out when projecting the rows fails. */
  lastProjected: SessionData['messages'];
  lastShown: ReturnType<typeof decorateHostTranscript> | null;
}

interface SettlingEntry {
  record: HostDecisionSettling;
  /** The generation of the state read asked after this outcome arrived; the entry goes when that read finishes or gives up. */
  waitForReadGen: number;
  /** After that read: an "Answer sent" record waiting for the decision's result row, until this timer ends it. */
  rowTimer: unknown;
}

/** What keeps one folder's session list fresh. Kept apart from the route's entry, which a failed removal replaces. */
interface ListRefresh {
  routeId: string;
  folderId: string;
  /** The windows showing the folder's group. */
  watchers: Set<string>;
  poll: unknown;
  soon: unknown;
}

/**
 * The fetches of one project's list. The host registers two spellings of a
 * path as one project, so its folders share these: what is saved, and what
 * windows are told of a session, is the project's.
 */
interface ListFetches {
  /** The fetch now out, whoever asked; settles, never rejecting, when it has ended and been applied. */
  out: Promise<void> | null;
  /** The fetch that starts when `out` ends, for every caller that asked meanwhile. */
  next: Promise<HostSessionListItem[] | null> | null;
  /** Something changed while one was out. */
  again: boolean;
  /** When the last fetch started. */
  startedAt: number;
}

interface ViewStateRead {
  gen: number;
  /** Set when an outcome arrives while this read is out: the read asked after it, run when this one ends. */
  nextGen: number | null;
  /** Ends a retry wait early (disconnect, unwatch, epoch change); null when not waiting. */
  cancelWait: (() => void) | null;
}

/** What main knows of a folder besides its record (memory only). */
interface FolderState {
  registering: Promise<string> | null;
  /** The host's refusal of the folder, until a registration succeeds or Retry asks again. */
  error: string | null;
}

interface RouteEntry {
  record: HostRecord;
  store: FileHostClientStore | null;
  storeError: string | null;
  client: HostClient | null;
  /** The ways that client goes by. */
  routes: HostRoutes | null;
  offEvents: (() => void) | null;
  sessions: Map<string, SessionView>;
  /** By folder id; made when first needed. */
  folders: Map<string, FolderState>;
  lastState: string | null;
  /** Settled outbox ids by session, oldest first: those still in the outbox, plus at most `RESOLVED_IDS_KEPT` others. `failed`: `outboxFailed`. */
  resolved: Array<{ sessionId: string; id: string; failed: boolean }>;
  /** Main's last read of this route's store failed: the next one that succeeds wakes every view (memory only). */
  storeUnread: boolean;
  /** The directory `route.json` names, as last read or written here. */
  dirName: string;
  /** `outboxIdle` as last broadcast. */
  idle: number | null;
}

const isListed = (v: HostOutboxView | null): v is HostOutboxView => v !== null;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const PLACEHOLDER_TITLE = 'Remote session';

function headerOf(title: string, model: string | undefined, provider: string): string {
  return JSON.stringify([title, model ?? null, provider]);
}

function listFactsOf(status: string, openDecisions: number, queued: number): string {
  return JSON.stringify([status, openDecisions, queued]);
}

/** Fsynced where the platform allows it (Windows cannot open a directory for this); the rename is visible either way. */
function syncDir(dir: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } catch { /* less certain to survive a power cut, nothing else */ } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* nothing to undo */ } }
  }
}

function statusMessage(status: HostView['status'], label: string): string {
  switch (status.state) {
    case 'unreachable': return status.lastFailure?.message ?? `Could not reach ${label}.`;
    case 'incompatible': return status.message;
    case 'replacedHost': return `${label} now reaches a different Nimbalyst host.`;
    case 'closed': return 'The connection was closed.';
    case 'storeUnavailable': return status.message;
    case 'connecting': return status.lastFailure?.message ?? `Connecting to ${label}.`;
    default: return `${label} is not connected.`;
  }
}

const ANSWER_OUTCOMES = new Set(['applied', 'appliedUnknown', 'appliedUnconfirmed', 'decisionClosed', 'answerInFlight', 'answerRejected', 'decisionNotFound', 'notRecorded', 'notConfirmed', 'refused']);

function isAnswerOutcome(value: unknown): value is HostAnswerOutcome {
  const v = value as { decisionId?: unknown; answerId?: unknown; outcome?: unknown } | null;
  return !!v && typeof v === 'object' && typeof v.decisionId === 'string' && typeof v.answerId === 'string' && typeof v.outcome === 'string' && ANSWER_OUTCOMES.has(v.outcome);
}

export function createHostConnections(deps: HostConnectionsDeps): HostConnections {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? randomUUID;
  const setTimer = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const snapshotDelayMs = deps.snapshotDelayMs ?? 100;
  const readyTimeoutMs = deps.readyTimeoutMs ?? HOST_READY_TIMEOUT_MS;
  const viewBounds = deps.viewBounds ?? HOST_VIEW_BOUNDS;
  const resolvedIdsKept = deps.resolvedIdsKept ?? RESOLVED_IDS_KEPT;
  const stateReadRetryMs = deps.stateReadRetryMs ?? STATE_READ_RETRY_MS;
  const maxSettlingRecords = deps.maxSettlingRecords ?? MAX_SETTLING_RECORDS;
  const answerRowHoldMs = deps.answerRowHoldMs ?? ANSWER_ROW_HOLD_MS;
  const entries = new Map<string, RouteEntry>();
  const lists = new Map<string, ListRefresh>();
  /** By `<route>/<project>`. Kept while the route is: a folder removed and added again finds the fetch that is out. */
  const fetches = new Map<string, ListFetches>();
  /** Routes whose last removal closed the connection and did not finish, until a client starts again (memory only). */
  const removalFailed = new Set<string>();
  let shutDown = false;
  /** The last `pubSeq` given to a publication, for every view of the service. Only grows. */
  let pubCounter = 0;
  /** Views whose projection or decoration threw on their last publication (memory only; for logging once per run of failures). */
  const failingProjections = new WeakSet<SessionView>();
  const failingDecorations = new WeakSet<SessionView>();
  /** Wake, unlock or an online edge: every started route is nudged (see `HostClient.nudge`). */
  const offNetwork = deps.onNetworkAvailable?.(() => {
    if (shutDown) return;
    const started = [...entries.values()].filter((entry) => entry.client);
    deps.log('remote-hosts:network-available', { routes: started.length });
    for (const entry of started) {
      try { entry.routes?.nudge(); entry.client?.nudge(); } catch (error) { deps.log('remote-hosts:nudge-failed', { routeId: entry.record.hostKey, error: errorMessage(error) }); }
    }
  }) ?? null;

  // -------------------------------------------------------------------------
  // Routes, stores and clients
  // -------------------------------------------------------------------------

  /** Hosts whose removal was written to the list but could not be read back. They are removed for the rest of this run. */
  const unlisted = new Set<string>();

  /** The configured hosts. */
  function hosts(): HostRecord[] {
    return deps.hostList.list().filter((record) => !unlisted.has(record.hostKey));
  }

  /**
   * Saves a host. The list may be read again for it (one that could not be
   * read at launch), and then have other hosts than before: windows learn them.
   * It can then also hold more of this one than was given, so every open route
   * takes its record as it was stored.
   */
  function saveHost(record: HostRecord): void {
    const before = new Set(hosts().map((r) => r.hostKey));
    try {
      deps.hostList.put(record);
    } finally {
      const after = hosts().map((r) => r.hostKey);
      for (const hostKey of after) if (!before.has(hostKey) && hostKey !== record.hostKey) publishRoute(hostKey);
      for (const hostKey of before) if (!after.includes(hostKey)) dropGone(hostKey);
    }
    for (const stored of hosts()) {
      const entry = entries.get(stored.hostKey);
      if (entry) entry.record = stored;
    }
  }

  /** A host a list read again no longer has. */
  function dropGone(routeId: string): void {
    try { endEntry(routeId); } catch (error) { deps.log('remote-hosts:close-failed', { error: errorMessage(error) }); }
    forgetRoute(routeId);
  }

  function endEntry(routeId: string): void {
    const entry = entries.get(routeId);
    if (!entry) return;
    endViews(entry);
    try {
      entry.offEvents?.();
      // First: the client's own end is no news of a way.
      closeRoutes(entry);
      entry.client?.close();
      entry.store?.close();
    } finally {
      // A close that throws still leaves no closed entry cached for the route.
      entries.delete(routeId);
    }
  }

  function forgetRoute(routeId: string): void {
    for (const [key, list] of lists) if (list.routeId === routeId) { clearListTimers(list); lists.delete(key); }
    for (const key of fetches.keys()) if (key.startsWith(`${routeId}/`)) fetches.delete(key);
    removalFailed.delete(routeId);
    earlierUnsent.delete(routeId);
    try { deps.sync?.onGone?.(routeId); } catch (error) { deps.log('remote-hosts:sync-failed', { routeId, error: errorMessage(error) }); }
    try { deps.broadcastRemoved?.(routeId); } catch (error) { deps.log('remote-hosts:broadcast-failed', { error: errorMessage(error) }); }
  }

  function recordOf(routeId: string): HostRecord {
    const record = hosts().find((r) => r.hostKey === routeId);
    if (!record) throw new HostConnectionsError('unknownHost', 'That remote host is not configured.');
    return record;
  }

  function entryOf(routeId: string): RouteEntry {
    if (shutDown) throw new HostConnectionsError('shutDown', 'Nimbalyst is quitting.');
    const record = recordOf(routeId);
    let entry = entries.get(routeId);
    if (!entry) {
      entry = { record, store: null, storeError: null, client: null, routes: null, offEvents: null, sessions: new Map(), folders: new Map(), lastState: null, resolved: [], storeUnread: false, dirName: INITIAL_DIR, idle: null };
      entries.set(routeId, entry);
    } else {
      entry.record = record;
    }
    return entry;
  }

  function folderStateOf(entry: RouteEntry, folderId: string): FolderState {
    let state = entry.folders.get(folderId);
    if (!state) entry.folders.set(folderId, state = { registering: null, error: null });
    return state;
  }

  const folderIn = (record: HostRecord, folderId: string) => foldersOf(record).find((folder) => folder.folderId === folderId);

  function requireFolder(record: HostRecord, folderId: string): HostFolder {
    const folder = folderIn(record, folderId);
    if (!folder) throw new HostConnectionsError('unknownFolder', `That folder is not one shown from ${record.label}.`);
    return folder;
  }

  /**
   * The folders a session shows in: those of its project, or, when that is not
   * known (a session no list has named yet), any of them.
   */
  function foldersShowing(entry: RouteEntry, sessionId: string | null, projectId?: string): HostFolder[] {
    const folders = foldersOf(entry.record);
    if (folders.length <= 1) return folders;
    let project = projectId;
    if (project === undefined && sessionId !== null) {
      const read = readRoute(entry);
      project = read.ok ? read.state?.sessions?.sessions.find((s) => s.sessionId === sessionId)?.projectId : undefined;
    }
    const own = folders.filter((folder) => folder.projectId !== undefined && folder.projectId === project);
    return own.length > 0 ? own : folders;
  }

  /**
   * The folder a host was added with, while it is the only one the host ever
   * had: whatever is saved for the host is that folder's, also before it has a
   * project id (it loses it when a different host is being confirmed). For any
   * other folder, only the project id says what belongs to it.
   */
  function onlyFolderEver(record: HostRecord): HostFolder | undefined {
    const folders = foldersOf(record);
    return folders.length === 1 && folders[0].folderId === record.hostKey && !record.hadOtherFolders ? folders[0] : undefined;
  }

  /** Of the host's cached list, what one folder shows. */
  function folderSessions(record: HostRecord, folder: HostFolder, sessions: readonly HostSessionSummary[]): HostSessionSummary[] {
    if (folder.projectId === undefined) return onlyFolderEver(record)?.folderId === folder.folderId ? [...sessions] : [];
    return sessions.filter((s) => s.projectId === folder.projectId);
  }

  /** Where a session is, as `host:folder`; the host alone when its folder is not known or not shown. */
  function placeOf(record: HostRecord, summary: HostSessionSummary | undefined): string {
    const only = onlyFolderEver(record);
    const folder = foldersOf(record).find((f) => summary && f.projectId === summary.projectId) ?? (!summary || only?.projectId === undefined ? only : undefined);
    return folder ? `${record.label}:${folder.path}` : record.label;
  }

  /** Registers every folder the host has not registered and is not registering. */
  function registerFolders(entry: RouteEntry): void {
    for (const folder of foldersOf(entry.record)) {
      if (folder.projectId || entry.folders.get(folder.folderId)?.registering) continue;
      void registerProject(entry, folder.folderId).catch((error) => deps.log('remote-hosts:register-failed', { routeId: entry.record.hostKey, error: errorMessage(error) }));
    }
  }

  function routeDir(routeId: string): string {
    return path.join(deps.root, routeId);
  }

  /**
   * What `route.json` names; null when there is no such file yet. Throws, with
   * the cause and no path, when the file is there and does not say: guessing
   * would open an earlier host's saved state.
   */
  function namedDir(routeId: string): string | null {
    let text: string;
    try {
      text = readFileSync(path.join(routeDir(routeId), 'route.json'), 'utf8');
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === 'ENOENT') return null;
      throw new Error(`route.json, which says which host it belongs to, cannot be read (${typeof code === 'string' ? code : 'unknown error'}).`);
    }
    let current: unknown;
    try { current = (JSON.parse(text) as { current?: unknown } | null)?.current; } catch { /* damaged, below */ }
    if (typeof current !== 'string' || !/^[A-Za-z0-9_.-]{1,100}$/.test(current) || current === '.' || current === '..') throw new Error('route.json, which says which host it belongs to, is damaged.');
    return current;
  }

  /** Listing, reading and removing whole directories, through the store's seam, so a test can fail them. */
  const dirFs = { ...nodeFs, ...deps.storeOptions?.fs };

  /** The names of a host's store directories; none when it has no directory. Throws when that cannot be told. */
  function storeNames(routeId: string): string[] {
    const dir = routeDir(routeId);
    let names: string[];
    try { names = dirFs.readdirSync(dir); } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') return [];
      throw error;
    }
    return names.filter((name) => !isRouteFile(name) && dirFs.statSync(path.join(dir, name)).isDirectory());
  }

  /**
   * After the list no longer has a host: its cached transcripts go, and so does
   * every directory that holds nothing the person typed. The removal does not
   * depend on it: what fails is logged, and nothing sends from what is left.
   * `stores`: each store directory, and whether setting its requests aside
   * found it empty. One that is not is not opened again: that would keep
   * another copy of a damaged file. The empty ones are read once more before
   * the whole directory goes: this is the one place that deletes a store
   * without opening it.
   *
   * The store `route.json` names goes only together with the whole directory.
   * Named and gone, it would be made again bound to no host, and the next
   * machine the alias reached would be taken for it without asking.
   */
  function cleanUp(routeId: string, stores: ReadonlyMap<string, boolean>): void {
    const dir = routeDir(routeId);
    try {
      let named: string | null = null;
      try { named = namedDir(routeId) ?? INITIAL_DIR; } catch { /* it may be any of them */ }
      let empty = true;
      for (const [name, storeEmpty] of stores) {
        const store = path.join(dir, name);
        if (!storeEmpty) empty = false;
        try {
          if (!storeEmpty || named === null || name === named) removeCachedTails(store, deps.storeOptions);
          else if (!removeHostStore(store, { ...deps.storeOptions, onReport: reporter(routeId) }).removedDir) empty = false;
        } catch (error) {
          empty = false;
          deps.log('remote-hosts:cleanup-failed', { routeId, dir: name, error: errorMessage(error) });
        }
      }
      if (empty && existsSync(dir) && dirFs.readdirSync(dir).every((name) => isRouteFile(name) || stores.has(name))) {
        const changed = [...stores.keys()].filter((name) => hostStoreHoldsAnything(path.join(dir, name)));
        if (changed.length > 0) deps.log('remote-hosts:cleanup-skipped', { routeId, dirs: changed });
        else {
          // Out of the way in one step: deleting it takes several, and a part of it must not stay under this name.
          const going = `${dir}.deleting`;
          dirFs.renameSync(dir, going);
          dirFs.rmSync(going, { recursive: true, force: true });
        }
      }
    } catch (error) {
      deps.log('remote-hosts:cleanup-failed', { routeId, error: errorMessage(error) });
    }
    if (deps.hostList.list().length > 0) return;
    // The last host: the host list file goes, so a later launch creates nothing; the folder goes only when
    // empty (kept requests keep their route folder, and so this one).
    try { deps.hostList.removeFile?.(); } catch (error) { deps.log('remote-hosts:list-file-remove-failed', { error: errorMessage(error) }); }
    try { if (existsSync(deps.root) && readdirSync(deps.root).length === 0) rmSync(deps.root, { recursive: true, force: true }); } catch (error) { deps.log('remote-hosts:root-remove-failed', { error: errorMessage(error) }); }
  }

  /**
   * Per route, whether a host directory other than the current one holds saved
   * requests. Those directories are never written once the route moved on, so
   * this is read once per route and again only when its current directory
   * changes (a confirmed replaced host) or it is removed.
   */
  const earlierUnsent = new Map<string, boolean>();
  function earlierHostsUnsent(routeId: string): boolean {
    const known = earlierUnsent.get(routeId);
    if (known !== undefined) return known;
    const dir = routeDir(routeId);
    let current: string | null;
    // Not remembered when it cannot say which directory is current: every one that holds requests counts then.
    let certain = true;
    try { current = namedDir(routeId) ?? INITIAL_DIR; } catch { current = null; certain = false; }
    let found = false;
    try {
      if (existsSync(dir)) {
        for (const name of readdirSync(dir)) {
          if (name === current || isRouteFile(name)) continue;
          const hostDir = path.join(dir, name);
          // Cannot tell counts as holding something: nothing typed is ever reported as gone.
          if (statSync(hostDir).isDirectory() && hostStoreHasOutbox(hostDir)) { found = true; break; }
        }
      }
    } catch {
      found = true;
    }
    if (certain) earlierUnsent.set(routeId, found);
    return found;
  }

  function writeRouteFile(routeId: string, current: string): void {
    const dir = routeDir(routeId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'route.json');
    const temp = `${file}.tmp-${process.pid}`;
    try {
      writeFileSync(temp, JSON.stringify({ current }), { mode: 0o600, flush: true });
      renameSync(temp, file);
    } catch (error) {
      try { rmSync(temp, { force: true }); } catch { /* the error below says what happened */ }
      throw error;
    }
    syncDir(dir);
  }

  const reporter = (routeId: string) => (report: FileStoreReport) => deps.log('remote-hosts:store-report', { routeId, ...report });

  function ensureStore(entry: RouteEntry): FileHostClientStore {
    if (entry.store) return entry.store;
    const onReport = reporter(entry.record.hostKey);
    try {
      const named = namedDir(entry.record.hostKey);
      if (named === null) writeRouteFile(entry.record.hostKey, INITIAL_DIR);
      const dir = path.join(routeDir(entry.record.hostKey), named ?? INITIAL_DIR);
      entry.store = deps.openStore ? deps.openStore(dir, onReport) : createFileHostClientStore(dir, { ...deps.storeOptions, onReport });
      entry.dirName = named ?? INITIAL_DIR;
      entry.storeError = null;
      return entry.store;
    } catch (error) {
      // The cause only, published and thrown alike: the settings card adds what to do when that control is on it.
      entry.storeError = error instanceof HostStoreLockedError ? STORE_IN_USE : storeOpenFailed(errorMessage(error));
      deps.log('remote-hosts:store-unavailable', { routeId: entry.record.hostKey, error: errorMessage(error) });
      // Whatever asked for the store, the route is now unavailable: every window learns it.
      publishRoute(entry.record.hostKey);
      throw new HostConnectionsError('storeUnavailable', entry.storeError);
    }
  }

  /** This version has a way to the host, whether or not it works now. */
  const hasWay = (record: HostRecord) => sshOf(record) !== null || (deps.sync !== undefined && relayOf(record)?.link !== undefined);

  function closeRoutes(entry: RouteEntry): void {
    if (!entry.routes) return;
    entry.routes.close();
    entry.routes = null;
    deps.sync?.closeRoute?.(entry.record.hostKey);
  }

  function ensureClient(entry: RouteEntry): HostClient {
    if (entry.client) return entry.client;
    const ssh = sshOf(entry.record);
    // Before the store: what another version keeps for a host only it can reach is not opened here.
    if (!hasWay(entry.record)) throw new HostConnectionsError('notReady', hostNotReachableHere(entry.record.label));
    const store = ensureStore(entry);
    const { record } = entry;
    const greeting = { client: deps.client, renders: { decisionKinds: DESKTOP_DECISION_KINDS }, accepts: [RELAY_DEVICES_CAPABILITY] };
    const syncClient: SyncRouteClient = {
      hello: hostClientHello(greeting) as unknown as SyncRouteClient['hello'],
      storedBootId: () => { const read = readStoreSafe(entry.store); return read.ok ? read.state?.binding?.bootId ?? null : null; },
      onWake: () => routes.syncWoke(),
    };
    const routes: HostRoutes = createHostRoutes({
      label: record.label,
      ssh: ssh ? deps.connectFor(record) : null,
      sync: () => (entry.routes === routes ? deps.sync?.routeFor(entry.record, syncClient) ?? null : null),
      noWay: () => deps.sync?.noWay?.(entry.record) ?? new HostRouteError({ code: 'invalidRoute', message: hostNotReachableHere(record.label), action: '', transient: false }),
      wake: () => {
        const state = entry.routes === routes ? entry.client?.status().state : undefined;
        if (state === 'unreachable') entry.client!.retry(); else if (state === 'connecting') entry.client!.nudge();
      },
      onChange: () => { if (entry.routes === routes) broadcast(entry); },
      now, setTimer, clearTimer,
      log: (event, data) => deps.log(event, { routeId: record.hostKey, ...data }),
    });
    entry.routes = routes;
    const client = createHostClient({
      connect: routes.connect,
      onSessionsOpen: routes.setActive,
      store,
      ...greeting,
      hostLabel: record.label,
      now,
      ...deps.clientTimers,
      ...(deps.removalRetryMs !== undefined ? { removalRetryMs: deps.removalRetryMs } : {}),
      onStoreError: (error, write) => {
        deps.log('remote-hosts:store-error', { routeId: record.hostKey, op: write.op, id: write.id, error: error.message });
        // A wakeup only, nothing recorded: what the entry is now (pending and
        // not being sent, say, after a background pass's send record failed)
        // is read from the store and the client by the next publication.
        for (const view of entry.sessions.values()) schedule(entry, view);
      },
    });
    entry.client = client;
    removalFailed.delete(record.hostKey);
    entry.offEvents = client.onEvent((event) => onClientEvent(entry, event));
    deps.log('remote-hosts:client-start', { routeId: record.hostKey, alias: ssh?.alias ?? null });
    client.start();
    return client;
  }

  /**
   * Ends the route's client and starts another from the stored record, over
   * the same store. Requests out on the old connection answer as when a
   * connection closes; their entries stay in the store, and the new client
   * reconciles them when it connects, as after a restart.
   */
  function rebuildClient(entry: RouteEntry): void {
    const old = entry.client;
    entry.offEvents?.();
    entry.offEvents = null;
    entry.client = null;
    entry.lastState = null;
    closeRoutes(entry);
    old?.close();
    for (const view of entry.sessions.values()) {
      // (10) Nothing seen on the old connection is current; the new one opens what is watched.
      invalidateObservation(view);
      view.paused = undefined;
      view.unavailable = undefined;
    }
    try {
      const client = ensureClient(entry);
      for (const sessionId of entry.sessions.keys()) client.openSession(sessionId);
    } finally {
      broadcast(entry);
      for (const view of entry.sessions.values()) schedule(entry, view);
    }
  }

  /**
   * One verified read of an open store, or why it cannot be had. A store not
   * opened yet reads as null. A read that succeeds after one of main's failed
   * wakes the route's views (a publication may show the outbox as unknown),
   * except `publishing`, which is building its publication from this read.
   */
  type StoreRead = { ok: true; state: FileHostClientState | null } | { ok: false; error: Error };
  function readStoreSafe(store: FileHostClientStore | null, publishing?: SessionView): StoreRead {
    if (!store) return { ok: true, state: null };
    const route = [...entries.values()].find((e) => e.store === store);
    let state: FileHostClientState;
    try {
      state = store.readFile();
    } catch (error) {
      if (route) route.storeUnread = true;
      return { ok: false, error: error instanceof Error ? error : new Error(String(error)) };
    }
    if (route) storeReadable(route, publishing);
    return { ok: true, state };
  }

  /**
   * The one place a route's store is known to read again after main saw it
   * fail: a read that succeeded (`readStoreSafe`) or a write of main's own that
   * the store verified (the session list). Wakes the route's views, which may
   * show the outbox as unknown, except `publishing`, which is building its
   * publication from the read. Nothing when the last read did not fail, so an
   * ordinary read or write publishes nothing.
   */
  function storeReadable(route: RouteEntry, publishing?: SessionView): void {
    if (!route.storeUnread) return;
    route.storeUnread = false;
    for (const view of route.sessions.values()) if (view !== publishing) schedule(route, view);
  }

  /** A store error that means "cannot confirm what is saved", as the service's error; null for any other error. */
  function storeUnavailable(error: unknown, what: 'outbox' | 'binding'): HostConnectionsError | null {
    if (error instanceof HostConnectionsError) return null;
    if (!(error instanceof HostStoreUnverifiedWriteError || error instanceof HostStoreLockedError || error instanceof HostStoreClosedError)) return null;
    return new HostConnectionsError('storeUnavailable', what === 'outbox'
      ? `Could not read this host's outbox: ${errorMessage(error)}`
      : `Could not read which host this route is bound to: ${errorMessage(error)}`);
  }

  function readRoute(entry: RouteEntry | undefined): StoreRead {
    // Saved state that would not open holds what it holds: unknown, never "nothing".
    if (entry?.storeError) return { ok: false, error: new Error(entry.storeError) };
    return readStoreSafe(entry?.store ?? null);
  }

  /** Pending entries nothing is sending on a ready connection. */
  function idleCount(entry: RouteEntry | undefined, read: StoreRead): number | null {
    if (!read.ok) return null;
    const client = entry?.client;
    if (!client || client.status().state !== 'ready') return 0;
    return (read.state?.outbox ?? []).filter((e) => e.state === 'pending' && client.outboxLife(e.id) === 'idle').length;
  }

  function pendingCreate(entry: RouteEntry | undefined, record: HostRecord, e: OutboxEntry): HostPendingCreate {
    const request = e.request as { projectId?: unknown; provider?: unknown; initialPrompt?: { text?: unknown } };
    return {
      id: e.id,
      folderId: foldersOf(record).find((folder) => folder.projectId !== undefined && folder.projectId === request.projectId)?.folderId ?? null,
      provider: typeof request.provider === 'string' ? request.provider : '',
      ...(typeof request.initialPrompt?.text === 'string' ? { text: request.initialPrompt.text } : {}),
      createdAt: e.createdAt,
      state: e.state,
      active: entry?.client?.outboxLife(e.id) === 'active',
      ...(e.refusal ? { refusalCode: e.refusal.code } : {}),
    };
  }

  function viewOf(entry: RouteEntry | undefined, record: HostRecord, read: StoreRead = readRoute(entry)): HostView {
    const store = entry?.store ?? null;
    const live = entry?.client?.status();
    // The live connection's binding when ready (its write may have failed), else the stored one.
    const binding = live?.state === 'ready' ? live.binding : read.ok ? read.state?.binding ?? null : null;
    const ssh = sshOf(record);
    const folders = foldersOf(record).map((folder): HostFolderView => {
      const state = entry?.folders.get(folder.folderId);
      return {
        folderId: folder.folderId,
        path: folder.path,
        ...(folder.label !== undefined ? { label: folder.label } : {}),
        projectId: folder.projectId ?? null,
        registering: !!state?.registering,
        ...(state?.error ? { error: state.error } : {}),
      };
    });
    const status: HostView['status'] = !hasWay(record)
      ? { state: 'incompatible', action: 'updateClient', message: hostNotReachableHere(record.label) }
      : entry?.storeError
      ? { state: 'storeUnavailable', message: entry.storeError }
      : entry?.client ? entry.client.status() : { state: 'stopped', ...(removalFailed.has(record.hostKey) ? { after: 'removalFailed' as const } : {}) };
    const ways = entry?.routes?.ways() ?? null;
    const sync = deps.sync?.viewOf?.(record, { ways, state: status.state, capabilities: live?.state === 'ready' ? entry!.client!.hostFeatures()?.capabilities ?? null : null }) ?? null;
    return {
      routeId: record.hostKey,
      label: record.label,
      sshAlias: ssh?.alias ?? null,
      ways,
      sync,
      folders,
      hostId: binding?.hostId ?? null,
      hostName: binding?.hostName ?? null,
      status,
      // A settled entry whose removal failed is not work: not counted (`outboxView` does not list it either).
      outbox: read.ok ? (read.state?.outbox ?? []).filter((e) => entry?.client?.outboxLife(e.id) !== 'removalOwed').length : null,
      outboxPending: read.ok ? (read.state?.outbox ?? []).filter((e) => e.state === 'pending' && entry?.client?.outboxLife(e.id) !== 'removalOwed').length : null,
      outboxNoSession: read.ok ? (read.state?.outbox ?? []).filter((e) => e.state !== 'pending' && sessionIdOfEntry(e) === null && entry?.client?.outboxLife(e.id) !== 'removalOwed').length : null,
      outboxIdle: idleCount(entry, read),
      pendingCreates: read.ok ? (read.state?.outbox ?? []).filter((e) => e.op === 'createSession' && entry?.client?.outboxLife(e.id) !== 'removalOwed').map((e) => pendingCreate(entry, record, e)) : null,
      earlierHostsUnsent: earlierHostsUnsent(record.hostKey),
      ...(read.ok ? {} : { outboxError: errorMessage(read.error) }),
      storeReports: store ? [...store.reports] : [],
      retryActs: retryActs({ status, folders, sshWaits: ways?.ssh?.waitsForPerson === true }),
      ...(ssh?.installed ? { installed: ssh.installed } : {}),
    };
  }

  function retryRoute(routeId: string): HostView {
    const entry = entryOf(routeId);
    // The published rule decides: what the page offers Retry for is exactly what this acts on.
    const before = viewOf(entry, entry.record);
    if (!before.retryActs) {
      deps.log('remote-hosts:retry', { routeId, state: before.status.state, acted: false });
      return before;
    }
    if (entry.storeError) { entry.storeError = null; entry.store = null; }
    const client = ensureClient(entry);
    entry.routes?.retry();
    if (client.status().state === 'ready') {
      // Connected, but a folder is not registered (the host refused it, or an attempt ended with the
      // connection): ask again now (the person may have created it).
      registerFolders(entry);
    } else {
      // Restarts a stopped or given-up route, or attempts now while waiting out a delay.
      client.retry();
    }
    deps.log('remote-hosts:retry', { routeId, state: client.status().state });
    return viewOf(entry, entry.record);
  }

  async function confirmRoute(routeId: string, hostId: string): Promise<HostReplacementReply> {
    const entry = entryOf(routeId);
    const client = entry.client;
    const status = client?.status();
    if (!client || status?.state !== 'replacedHost') {
      return { ok: false, reason: 'notReplaced', message: `${entry.record.label} was not waiting on a different host.` };
    }
    if (status.hostId !== hostId) {
      // The card showed another host than the one the route reaches now: the person has not seen this one.
      return { ok: false, reason: 'differentHost', hostId: status.hostId, message: `${entry.record.label} had reached another host than the one confirmed.` };
    }
    const oldStore = ensureStore(entry);
    // Null when the old store cannot say; its file stays either way.
    let keptUnconfirmed: number | null = null;
    try { keptUnconfirmed = oldStore.readFile().outbox.length; } catch { /* unknown */ }
    const dirName = `host-${createHash('sha256').update(status.hostId).digest('hex').slice(0, 32)}`;
    const nextDir = path.join(routeDir(routeId), dirName);
    const onReport = reporter(routeId);
    let nextStore: FileHostClientStore;
    try {
      nextStore = deps.openStore ? deps.openStore(nextDir, onReport) : createFileHostClientStore(nextDir, { ...deps.storeOptions, onReport });
    } catch (error) {
      deps.log('remote-hosts:confirm-failed', { routeId, error: errorMessage(error) });
      // The cause, without the directory's path; nothing has changed yet.
      throw new HostConnectionsError('storeUnavailable', error instanceof HostStoreLockedError
        ? STORE_IN_USE
        : 'The saved state for the new host could not be opened.');
    }
    let switched = false;
    try {
      // The directory is named for this host; one bound to another (damaged, or written by hand) is refused before
      // anything changes. Checked here so the reason names no host id (the client's own check does).
      const nextHostId = nextStore.read().binding?.hostId;
      if (nextHostId !== undefined && nextHostId !== status.hostId) {
        deps.log('remote-hosts:confirm-failed', { routeId, reason: 'storeOfAnotherHost' });
        throw new HostConnectionsError('storeUnavailable', 'The saved state kept for the new host belongs to another host.');
      }
      // Every view was the old host's: each ends with a last publication, as removal does, and the client
      // stops asking for its session, so nothing of the old host is opened on the new one.
      const sessionIds = [...entry.sessions.keys()];
      endViews(entry);
      for (const sessionId of sessionIds) client.closeSession(sessionId);
      // What the route knew of the old host goes before the client binds the new one (its ready can arrive
      // within that call): the store, settled ids, the folders' project ids (registered on the old host).
      const previous = { record: entry.record, resolved: entry.resolved };
      const withoutProjects = (record: HostRecord): HostRecord => foldersOf(record).reduce((host, { folderId }) => withFolder(host, folderId, ({ projectId: _old, ...rest }) => rest), record);
      const current = hosts().find((r) => r.hostKey === routeId);
      if (current) {
        saveHost(withoutProjects(current));
      }
      entry.store = nextStore;
      entry.resolved = [];
      entry.storeUnread = false;
      entry.folders = new Map();
      // Windows drop the old host's rows before any status of the new host reaches them (its ready can come within
      // the client's call). Harmless if the call below throws: they list the route's sessions again.
      try { deps.broadcastHostReplaced?.(routeId); } catch (error) { deps.log('remote-hosts:broadcast-failed', { error: errorMessage(error) }); }
      // The next launch opens the new host's directory, from before the switch on. The pointer only ever names a
      // directory bound to the confirmed host on disk: the client calls this once it is. If the binding or this
      // write fails, the pointer stays as it was, the switch holds for this run, and the next launch asks again
      // (its client sees the replaced host).
      const previousDir = entry.dirName;
      let pointed = false;
      const point = (name: string) => {
        pointed = true;
        try { writeRouteFile(routeId, name); entry.dirName = name; } catch (error) {
          // What the pointer last written here names: after a rollback that failed, still the host the person confirmed.
          deps.log('remote-hosts:route-file-failed', { routeId, stillNames: entry.dirName === dirName ? 'confirmedHost' : 'previousHost', error: errorMessage(error) });
        }
      };
      try {
        client.confirmReplacedHost(nextStore, () => point(dirName));
        if (!pointed) deps.log('remote-hosts:route-file-kept', { routeId, reason: 'newStoreNotBound' });
      } catch (error) {
        entry.store = oldStore;
        entry.resolved = previous.resolved;
        entry.record = previous.record;
        // The route stays on the old host in this run, so the next launch must open it there too.
        if (pointed) point(previousDir);
        if (current) saveHost(current);
        throw error;
      }
      switched = true;
    } finally {
      // Left open, its directory would read as in use for the rest of the run.
      if (!switched) { try { nextStore.close(); } catch { /* the store was never used */ } }
    }
    earlierUnsent.delete(routeId);
    try { oldStore.close(); } catch (error) { deps.log('remote-hosts:store-close-failed', { routeId, error: errorMessage(error) }); }
    // Ready may already have come (and found no project id, so registration started); if not, it starts on ready.
    if (client.status().state === 'ready') registerFolders(entry);
    deps.log('remote-hosts:host-replaced', { routeId, previousHostId: status.previousHostId, hostId: status.hostId, keptUnconfirmed });
    broadcast(entry);
    return { ok: true as const, hostId: status.hostId, keptUnconfirmed };
  }

  /**
   * Publishes what main holds for a configured route now, whatever entry (if
   * any) it has: the last word of an action that failed after changing
   * something, so no window keeps showing the state before it. Nothing for a
   * route that is no longer configured.
   */
  function publishRoute(routeId: string): void {
    const record = hosts().find((r) => r.hostKey === routeId);
    if (!record) return;
    try { deps.broadcastStatus(viewOf(entries.get(routeId), record)); } catch (error) { deps.log('remote-hosts:broadcast-failed', { error: errorMessage(error) }); }
  }

  function broadcast(entry: RouteEntry): void {
    // A removed route is never described again: windows learn routes from
    // these, and a late one would bring a removed host back.
    if (entries.get(entry.record.hostKey) !== entry) return;
    const view = viewOf(entry, entry.record);
    entry.idle = view.outboxIdle;
    try { deps.broadcastStatus(view); } catch (error) { deps.log('remote-hosts:broadcast-failed', { error: errorMessage(error) }); }
  }

  // -------------------------------------------------------------------------
  // Session list freshness
  // -------------------------------------------------------------------------

  /** Host keys hold no slash. */
  const listKey = (routeId: string, folderId: string) => `${routeId}/${folderId}`;
  const listIn = (entry: RouteEntry, folderId: string) => lists.get(listKey(entry.record.hostKey, folderId));
  const listsOf = (routeId: string) => [...lists.values()].filter((list) => list.routeId === routeId);

  function listOf(routeId: string, folderId: string): ListRefresh {
    let list = lists.get(listKey(routeId, folderId));
    if (!list) lists.set(listKey(routeId, folderId), list = { routeId, folderId, watchers: new Set(), poll: null, soon: null });
    return list;
  }

  function fetchesOf(entry: RouteEntry, projectId: string): ListFetches {
    const key = `${entry.record.hostKey}/${projectId}`;
    let known = fetches.get(key);
    if (!known) fetches.set(key, known = { out: null, next: null, again: false, startedAt: Number.NEGATIVE_INFINITY });
    return known;
  }

  const foldersOfProject = (entry: RouteEntry, projectId: string) => foldersOf(entry.record).filter((folder) => folder.projectId === projectId);

  function clearListTimers(list: ListRefresh): void {
    if (list.poll !== null) { clearTimer(list.poll); list.poll = null; }
    if (list.soon !== null) { clearTimer(list.soon); list.soon = null; }
  }

  /** Something shows this folder's sessions: a group in a window, or one of them open. */
  function listWanted(entry: RouteEntry, folderId: string): boolean {
    if (listIn(entry, folderId)?.watchers.size) return true;
    return [...entry.sessions.keys()].some((sessionId) => foldersShowing(entry, sessionId).some((folder) => folder.folderId === folderId));
  }

  /** The host can be asked for this folder's list now, on the connection it has. */
  function canList(entry: RouteEntry, folderId: string): boolean {
    return !shutDown && entries.get(entry.record.hostKey) === entry && !!folderIn(entry.record, folderId)?.projectId && entry.client?.status().state === 'ready';
  }

  /** The 30 second fetch: armed only while a group is shown on a route that can be asked, with no fetch out. */
  function armPoll(entry: RouteEntry, folderId: string): void {
    const list = listIn(entry, folderId);
    if (!list) return;
    if (list.poll !== null) { clearTimer(list.poll); list.poll = null; }
    if (list.watchers.size === 0 || !canList(entry, folderId)) return;
    const { out, next } = fetchesOf(entry, folderIn(entry.record, folderId)!.projectId!);
    if (out || next) return;
    list.poll = setTimer(() => { list.poll = null; void refetchList(entry, folderId); }, LIST_POLL_MS);
  }

  /** Something the list shows may have changed: one fetch now, or one when the last is `LIST_COALESCE_MS` old. */
  function listStale(entry: RouteEntry, folderId: string): void {
    if (!canList(entry, folderId) || !listWanted(entry, folderId)) return;
    const projectId = folderIn(entry.record, folderId)!.projectId!;
    const known = fetchesOf(entry, projectId);
    if (known.out || known.next) { known.again = true; return; }
    if (foldersOfProject(entry, projectId).some((folder) => (listIn(entry, folder.folderId)?.soon ?? null) !== null)) return;
    const wait = Math.min(known.startedAt + LIST_COALESCE_MS - now(), LIST_COALESCE_MS);
    if (wait <= 0) { void refetchList(entry, folderId); return; }
    const list = listOf(entry.record.hostKey, folderId);
    list.soon = setTimer(() => { list.soon = null; void refetchList(entry, folderId); }, wait);
  }

  /** A fetch nobody asked for: none while another is out or waiting, or while nothing shows the folder. */
  async function refetchList(entry: RouteEntry, folderId: string): Promise<void> {
    if (!canList(entry, folderId) || !listWanted(entry, folderId)) return;
    const projectId = folderIn(entry.record, folderId)!.projectId!;
    const { out, next } = fetchesOf(entry, projectId);
    if (out || next) return;
    try {
      await startListFetch(entry, projectId, false);
    } catch (error) {
      // What the windows show stays, and the next fetch tries again.
      deps.log('remote-hosts:list-refresh-failed', { routeId: entry.record.hostKey, error: errorMessage(error) });
    }
  }

  /**
   * The folder's list for a caller, never older than its call: a fetch started
   * now, or, with one of its project already out, the one that starts when
   * that ends (every caller meanwhile shares it). Null as for `startListFetch`.
   */
  function askList(entry: RouteEntry, folderId: string): Promise<HostSessionListItem[] | null> {
    const projectId = folderIn(entry.record, folderId)?.projectId;
    if (!projectId) return Promise.resolve(null);
    const known = fetchesOf(entry, projectId);
    if (known.next) return known.next;
    if (!known.out) return startListFetch(entry, projectId, true);
    const next = known.out.then(() => {
      known.next = null;
      return startListFetch(entry, projectId, true);
    });
    known.next = next;
    return next;
  }

  /**
   * The only fetch of a project's list. One is out at a time, so replies are
   * applied in the order their requests started: the saved list, the open
   * views' headers and what every window is told never go back to an older
   * one. `asked`: a caller waits for it, and it is saved whether or not it
   * changed; main's own writes nothing when nothing did. Null, with nothing
   * applied, when the route moved to another host or client, or its folders went, meanwhile.
   */
  function startListFetch(entry: RouteEntry, projectId: string, asked: boolean): Promise<HostSessionListItem[] | null> {
    // One that waited while its route or folders were removed: no record is made for it again.
    if (entries.get(entry.record.hostKey) !== entry || foldersOfProject(entry, projectId).length === 0) return Promise.resolve(null);
    for (const folder of foldersOfProject(entry, projectId)) { const list = listIn(entry, folder.folderId); if (list) clearListTimers(list); }
    const known = fetchesOf(entry, projectId);
    // What changed before now is in this one.
    known.again = false;
    known.startedAt = now();
    const fetched = fetchList(entry, projectId, asked);
    const out = fetched.then(() => {}, () => {}).then(() => {
      if (known.out === out) known.out = null;
      const live = entries.get(entry.record.hostKey);
      // One that waits starts next, after anything that changed while this one was out.
      if (!live || known.next || fetches.get(`${live.record.hostKey}/${projectId}`) !== known) return;
      const { again } = known;
      known.again = false;
      for (const folder of foldersOfProject(live, projectId)) { armPoll(live, folder.folderId); if (again) listStale(live, folder.folderId); }
    });
    known.out = out;
    return fetched;
  }

  async function fetchList(entry: RouteEntry, projectId: string, asked: boolean): Promise<HostSessionListItem[] | null> {
    const routeId = entry.record.hostKey;
    if (shutDown || entries.get(routeId) !== entry) return null;
    const client = ensureClient(entry);
    const store = ensureStore(entry);
    const status = client.status();
    const result = await client.request<HostListSessionsResult>({ type: 'listSessions', projectId });
    if (entries.get(routeId) !== entry || entry.client !== client || entry.store !== store || foldersOfProject(entry, projectId).length === 0) return null;
    // The store has one list for the host: what the other folders' last fetches brought stays in it, and what it says
    // of a session open in a window whose folder is no longer shown (its title, its model).
    const others = new Set(foldersOf(entry.record).map((folder) => folder.projectId).filter((id) => id !== undefined && id !== projectId));
    const stays = (s: HostSessionSummary) => s.projectId !== projectId && (others.has(s.projectId) || entry.sessions.has(s.sessionId));
    const held = asked && others.size === 0 && entry.sessions.size === 0 ? null : readStoreSafe(store);
    const heldSessions = held?.ok ? held.state?.sessions?.sessions : undefined;
    const kept = (heldSessions ?? []).filter(stays);
    const own = heldSessions?.filter((s) => !stays(s));
    if (others.size > 0 && held && !held.ok) {
      // What the other folders have there is not known, so it is not replaced.
      deps.log('remote-hosts:store-error', { routeId, op: 'setSessionList', error: errorMessage(held.error) });
    } else if (asked || !held?.ok || JSON.stringify(own) !== JSON.stringify(result.sessions)) {
      try {
        store.setSessionList({ sessions: [...kept, ...result.sessions], fetchedAt: now() });
        // A verified write: if main last saw this store fail to read, it reads again, and the views are told.
        storeReadable(entry);
      } catch (error) {
        deps.log('remote-hosts:store-error', { routeId, op: 'setSessionList', error: errorMessage(error) });
        // A write that leaves the store unable to say what it holds: what the views show of the outbox is unknown now.
        if (storeUnavailable(error, 'outbox')) for (const view of entry.sessions.values()) schedule(entry, view);
      }
    }
    // An open view whose title, model or provider the list now has: a new session is not in any list when it opens.
    for (const view of entry.sessions.values()) {
      const found = result.sessions.find((s) => s.sessionId === view.sessionId);
      if (found && view.header !== null && view.header !== headerOf(found.title || PLACEHOLDER_TITLE, found.model, found.provider)) schedule(entry, view);
    }
    const hostId = status.state === 'ready' ? status.binding.hostId : bindingOf(entry, false)?.hostId ?? '';
    const sessions = result.sessions.map((s) => ({ ...s, sessionKey: hostSessionKey(routeId, s.sessionId), routeId, hostId }));
    for (const folder of foldersOfProject(entry, projectId)) {
      try { deps.broadcastSessions?.(routeId, sessions, folder.folderId); } catch (error) { deps.log('remote-hosts:broadcast-failed', { error: errorMessage(error) }); }
    }
    return sessions;
  }

  function onClientEvent(entry: RouteEntry, event: HostClientEvent): void {
    const routeId = entry.record.hostKey;
    switch (event.type) {
      case 'status': {
        const st = event.status.state;
        const was = entry.lastState;
        if (st !== entry.lastState) {
          entry.lastState = st;
          const failure = 'lastFailure' in event.status ? event.status.lastFailure : undefined;
          deps.log('remote-hosts:status', { routeId, state: st, ...(failure ? { failure: failure.code } : {}) });
        }
        // Leaving ready ends every observation (1); entering ready starts none until each open is answered (2).
        // A ready that follows ready is the same connection: nothing ends.
        if (st !== 'ready' || was !== 'ready') for (const view of entry.sessions.values()) invalidateObservation(view);
        // A new connection: the client opens every session it still has open again (it ends the open of a paused
        // one, not of one the host said it did not have), and that open's reply says again whether the host has it.
        if (st === 'ready' && was !== 'ready') for (const view of entry.sessions.values()) view.unavailable = undefined;
        if (st === 'ready') registerFolders(entry);
        broadcast(entry);
        for (const view of entry.sessions.values()) schedule(entry, view);
        // Leaving ready ends the list's timers; entering it starts the 30 second one (the windows list by themselves then).
        if ((st === 'ready') !== (was === 'ready')) deps.sync?.onConnection?.(routeId, st === 'ready');
        if (st !== 'ready') listsOf(routeId).forEach(clearListTimers); else if (was !== 'ready') for (const list of listsOf(routeId)) armPoll(entry, list.folderId);
        return;
      }
      case 'devicesChanged': deps.sync?.onDevicesChanged?.(routeId, event.change); return;
      case 'hostRestarted': {
        deps.log('remote-hosts:host-restarted', { routeId, bootId: event.bootId });
        // (3) Whatever main heard was the earlier boot's.
        for (const view of entry.sessions.values()) { invalidateObservation(view); schedule(entry, view); }
        return;
      }
      case 'epochChanged': {
        deps.log('remote-hosts:epoch-changed', { routeId, epoch: event.epoch });
        // (4) Another epoch: its revs start again.
        for (const view of entry.sessions.values()) { invalidateObservation(view); view.lastRev = null; schedule(entry, view); }
        return;
      }
      case 'outboxResolved':
      case 'outboxFailed':
      case 'outboxNeedsUser': {
        const name = event.type === 'outboxResolved' ? 'outbox-resolved' : event.type === 'outboxFailed' ? 'outbox-failed' : 'outbox-needs-user';
        deps.log(`remote-hosts:${name}`, { routeId, id: event.entry.id, op: event.entry.op, ...(event.type === 'outboxNeedsUser' ? { state: event.entry.state } : {}) });
        const sessionId = sessionIdOfEntry(event.entry);
        // Settled for good either way: an entry a failed removal left on disk is never live again.
        if (event.type !== 'outboxNeedsUser' && sessionId) {
          entry.resolved.push({ sessionId, id: event.entry.id, failed: event.type === 'outboxFailed' });
          if (entry.resolved.length > resolvedIdsKept) pruneResolved(entry);
        }
        if (event.type === 'outboxResolved') {
          // An answer entry resolves with its outcome (`HostAnswerOutcome`, see hostClient `resolveEntry`), once per life.
          if (sessionId && event.entry.op === 'answerDecision' && isAnswerOutcome(event.result)) beginSettling(entry, sessionId, event.result);
          // A new session, or a prompt a session now has.
          if (event.entry.op !== 'answerDecision') {
            const { projectId } = event.entry.request as { projectId?: string };
            for (const folder of foldersShowing(entry, sessionId, projectId)) listStale(entry, folder.folderId);
          }
        }
        broadcast(entry);
        const view = sessionId ? entry.sessions.get(sessionId) : undefined;
        if (view) schedule(entry, view);
        return;
      }
      case 'outboxChanged': {
        // What a publication shows of the outbox changed (an entry saved, sent or retired, or the store reading again).
        // The route's count rides on its status; a view's entries on its publication, built from the store and the client then.
        if (event.sessionId === undefined) {
          broadcast(entry);
          for (const view of entry.sessions.values()) schedule(entry, view);
          return;
        }
        // The route also says how many saved requests nothing is sending: only when that number changes.
        if (event.sessionId === null || event.countChanged || idleCount(entry, readRoute(entry)) !== entry.idle) broadcast(entry);
        const view = event.sessionId ? entry.sessions.get(event.sessionId) : undefined;
        if (view) schedule(entry, view);
        return;
      }
      case 'transcript': {
        const view = entry.sessions.get(event.sessionId);
        if (!view) return;
        const epochChanged = !!view.range && view.range.epoch !== event.range.epoch;
        // (8) Rows of another epoch than the state held: that state is not about them. (A reset page in the same
        // epoch keeps it: the client applies the open reply's state just before this event.)
        if (view.state && view.state.epoch !== event.range.epoch) { view.state = null; view.lastRev = null; endSettling(view); }
        view.range = event.range;
        // This open's rows landed on a live subscription and the host had none newer: the state accepted with them is a
        // current observation. Between the pages of a catch-up it is not shown beside rows it is not about.
        if (event.caughtUp && entry.client?.status().state === 'ready' && !view.paused && !view.unavailable) view.openCurrent = true;
        // A replaced range starts the projection over: nothing from the old one survives, nothing new is skipped.
        if (event.replaced) { view.projection.reset(); dropOlder(view); }
        // The old epoch's decisions are gone, and so is what main was settling for them.
        if (event.replaced || epochChanged) endSettling(view);
        schedule(entry, view);
        return;
      }
      case 'sessionState': {
        const view = entry.sessions.get(event.state.sessionId);
        if (!view) return;
        applyViewState(entry, view, event.state);
        return;
      }
      case 'paused': {
        const view = entry.sessions.get(event.sessionId);
        if (!view) return;
        view.paused = event.reason;
        // (5) The host stopped sending this session's updates.
        invalidateObservation(view);
        deps.log('remote-hosts:session-paused', { routeId, sessionId: event.sessionId, reason: event.reason });
        schedule(entry, view);
        return;
      }
      case 'unavailable': {
        const view = entry.sessions.get(event.sessionId);
        if (!view) return;
        view.unavailable = event.reason;
        // (6) The host does not have this session.
        invalidateObservation(view);
        schedule(entry, view);
        return;
      }
    }
  }

  /**
   * The one place a view's observation ends: its state goes, it is not
   * current until an open of it is answered again, and whatever main was
   * settling ends. Called on every transition that ends a current
   * observation (numbered at each call): the connection leaving ready (1) or
   * entering it (2), a host restart (3), an epoch change (4), the session
   * paused (5) or unavailable (6), a watcher reopening a paused or
   * unavailable view (7), rows of another epoch (8, inline), the route's
   * removal (9), and a client rebuilt after setup (10).
   */
  function invalidateObservation(view: SessionView): void {
    view.state = null;
    view.openCurrent = false;
    endSettling(view);
  }

  /**
   * The one acceptance gate for a session state (state frames and the read
   * after an outcome alike): taken only on a ready connection, for a
   * subscription neither paused nor unavailable, from the live boot and
   * epoch, and newer than any rev accepted from that boot, so a late frame
   * never replaces a newer read. No hold depends on a rev.
   */
  function applyViewState(entry: RouteEntry, view: SessionView, state: HostSessionState): void {
    const live = entry.client?.status();
    if (live?.state !== 'ready' || view.paused || view.unavailable) return;
    if (state.bootId !== live.binding.bootId || state.epoch !== live.binding.epoch) return;
    if (view.lastRev && view.lastRev.bootId === state.bootId && state.rev <= view.lastRev.rev) return;
    view.lastRev = { bootId: state.bootId, rev: state.rev };
    view.state = state;
    schedule(entry, view);
  }

  /**
   * The one certification gate: the view's state as a current observation of
   * this subscription, or null. Everything a publication says about what the
   * host is doing now (the snapshot's state, `executing`, the queue, each
   * card's decision state, the decisions asked before the rows held) is read
   * from this, never from `view.state`.
   */
  function certifiedState(entry: RouteEntry, view: SessionView): HostSessionState | null {
    const live = entry.client?.status();
    const state = view.state;
    if (live?.state !== 'ready' || view.paused || view.unavailable || !view.openCurrent || !state) return null;
    if (state.bootId !== live.binding.bootId || state.epoch !== live.binding.epoch) return null;
    if (view.range && view.range.epoch !== state.epoch) return null;
    return state;
  }

  /**
   * An answer outcome reached main (the client's `outboxResolved`, emitted
   * once for every life it settles, background or not). For an outcome that says
   * the host took the answer, may have applied it, or closed the decision,
   * main records a settling entry, published to every window, and asks the
   * host for the session's state once more after it (`runStateRead`). The
   * entry goes when that read finishes or gives up. Nothing when no window
   * watches the session or the connection is not ready.
   */
  function beginSettling(entry: RouteEntry, sessionId: string, outcome: HostAnswerOutcome): void {
    const view = entry.sessions.get(sessionId);
    const client = entry.client;
    if (!view || view.closed || view.paused || view.unavailable || !client || client.status().state !== 'ready') return;
    const record = settlingRecord(outcome);
    if (!record) return;
    let gen: number;
    const read = view.stateRead;
    if (read) {
      // The read out now was asked before this outcome: one more follows it.
      if (read.nextGen === null) read.nextGen = ++view.stateReadSeq;
      gen = read.nextGen;
    } else {
      gen = ++view.stateReadSeq;
      runStateRead(entry, view, client, gen);
    }
    // Newest last; bounded, oldest first out (each record is for one decision's latest outcome).
    dropSettling(view, record.decisionId);
    view.settling.set(record.decisionId, { record, waitForReadGen: gen, rowTimer: null });
    for (const oldest of view.settling.keys()) {
      if (view.settling.size <= maxSettlingRecords) break;
      dropSettling(view, oldest);
    }
    schedule(entry, view);
  }

  /**
   * Reads the session's state from the host, at most
   * `MAX_STATE_READ_ATTEMPTS` times: again after a refusal the host asks to
   * retry (`stateReadRetryMs` apart), never after a `never` refusal, a lost
   * connection or a timeout (the client closes a silent pipe). A state read
   * is applied through `applyViewState`. In every case the `finally` removes
   * the settling entries this read was asked for and schedules a
   * publication, so the state and the removal land in the same snapshot and
   * nothing is held after the read ends. Stops early on unwatch, a client
   * change or a connection that leaves ready.
   */
  function runStateRead(entry: RouteEntry, view: SessionView, client: HostClient, gen: number): void {
    const read: ViewStateRead = { gen, nextGen: null, cancelWait: null };
    view.stateRead = read;
    const sessionId = view.sessionId;
    const live = () => !view.closed && !view.paused && !view.unavailable && view.stateRead === read && entry.sessions.get(sessionId) === view && entry.client === client && client.status().state === 'ready';
    const wait = () => new Promise<boolean>((resolve) => {
      const handle = setTimer(() => { read.cancelWait = null; resolve(true); }, stateReadRetryMs);
      read.cancelWait = () => { read.cancelWait = null; clearTimer(handle); resolve(false); };
    });
    void (async () => {
      let attempts = 0;
      try {
        while (live()) {
          attempts++;
          try {
            const state = await client.request<HostSessionState>({ type: 'getSessionState', sessionId });
            if (live() && state && typeof state.rev === 'number') applyViewState(entry, view, state);
            return;
          } catch (error) {
            const retryable = error instanceof HostRequestError && error.error.retry !== 'never';
            if (!retryable || attempts >= MAX_STATE_READ_ATTEMPTS) {
              // Once per read; the card then follows the last state main has. No host text here.
              deps.log('remote-hosts:state-read-gave-up', { routeId: entry.record.hostKey, sessionId, attempts, reason: error instanceof HostRequestError ? (retryable ? 'refused' : 'refusedForGood') : 'connection' });
              return;
            }
          }
          if (!(await wait())) return;
        }
      } finally {
        for (const [decisionId, s] of [...view.settling]) {
          if (s.waitForReadGen > gen || s.rowTimer !== null) continue;
          if (awaitsRow(entry, view, s)) holdForRow(entry, view, s); else dropSettling(view, decisionId);
        }
        const followUp = read.nextGen;
        read.cancelWait?.();
        const current = view.stateRead === read;
        if (current) view.stateRead = null;
        const still = !view.closed && entry.sessions.get(sessionId) === view;
        if (current && still && followUp !== null && view.settling.size > 0 && !view.paused && !view.unavailable && entry.client === client && client.status().state === 'ready') runStateRead(entry, view, client, followUp);
        else if (current) for (const [decisionId, s] of [...view.settling]) if (s.rowTimer === null) dropSettling(view, decisionId);
        if (still) schedule(entry, view);
      }
    })().catch((error: unknown) => {
      // The cleanup above has run; a throwing logger or timer dependency ends the task here, never as an unhandled rejection.
      try { deps.log('remote-hosts:state-read-task-failed', { sessionId, error: error instanceof Error ? error.name : typeof error }); } catch { /* the logger is what threw */ }
    });
  }

  /** Ends any state read of a view and drops every settling entry (disconnect, epoch change, another boot, unwatch). */
  function endSettling(view: SessionView): void {
    const read = view.stateRead;
    view.stateRead = null;
    read?.cancelWait?.();
    for (const decisionId of [...view.settling.keys()]) dropSettling(view, decisionId);
  }

  function dropSettling(view: SessionView, decisionId: string): void {
    const s = view.settling.get(decisionId);
    if (!s) return;
    if (s.rowTimer !== null) clearTimer(s.rowTimer);
    view.settling.delete(decisionId);
  }

  /**
   * The host took this answer and the certified state no longer lists its
   * decision, so its result row is on its way: until it lands, "how it closed
   * is not loaded" would be shown between "Answer sent" and the result.
   */
  function awaitsRow(entry: RouteEntry, view: SessionView, s: SettlingEntry): boolean {
    const state = s.record.kind === 'answerSent' ? certifiedState(entry, view) : null;
    return !!state && !state.decisions.some((d) => d.decisionId === s.record.decisionId);
  }

  /** Keeps such a record until the row lands (`snapshotOf` drops it then) or the bound ends it. Asks the host nothing. */
  function holdForRow(entry: RouteEntry, view: SessionView, s: SettlingEntry): void {
    if (answerRowHoldMs <= 0) { dropSettling(view, s.record.decisionId); return; }
    s.rowTimer = setTimer(() => {
      s.rowTimer = null;
      if (view.settling.get(s.record.decisionId) !== s) return;
      dropSettling(view, s.record.decisionId);
      schedule(entry, view);
    }, answerRowHoldMs);
  }

  /**
   * A new call that can create an outbox entry under `id` (an answer, a
   * prompt, a new session) starts a new life for it: main's retained record of
   * an earlier life's settlement goes first, so it never speaks for the new one.
   */
  function forgetSettled(entry: RouteEntry, id: string): void {
    if (entry.resolved.some((r) => r.id === id)) entry.resolved = entry.resolved.filter((r) => r.id !== id);
  }

  function sessionIdOfEntry(entry: OutboxEntry): string | null {
    const request = entry.request as { sessionId?: unknown };
    return typeof request.sessionId === 'string' ? request.sessionId : null;
  }

  /**
   * Drops the oldest resolved ids beyond `RESOLVED_IDS_KEPT`, but never one
   * whose entry is still in the outbox (a removal that failed): a view would
   * offer it again. An unreadable store keeps them all until it reads again.
   */
  function pruneResolved(entry: RouteEntry): void {
    const read = readStoreSafe(entry.store);
    if (!read.ok) return;
    const outstanding = new Set((read.state?.outbox ?? []).map((e) => e.id));
    let droppable = entry.resolved.filter((r) => !outstanding.has(r.id)).length - resolvedIdsKept;
    if (droppable <= 0) return;
    entry.resolved = entry.resolved.filter((r) => {
      if (droppable > 0 && !outstanding.has(r.id)) { droppable--; return false; }
      return true;
    });
  }

  /** Resolves with the binding once ready; rejects with the status when it settles elsewhere or the wait runs out. */
  function ready(entry: RouteEntry): Promise<RouteBinding> {
    const client = ensureClient(entry);
    const settledElsewhere = (status: HostClientStatus) => status.state === 'unreachable' || status.state === 'incompatible' || status.state === 'replacedHost' || status.state === 'closed';
    const first = client.status();
    if (first.state === 'ready') return Promise.resolve(first.binding);
    if (settledElsewhere(first)) return Promise.reject(new HostConnectionsError('notReady', statusMessage(first, entry.record.label)));
    return new Promise<RouteBinding>((resolve, reject) => {
      const timer = setTimer(() => {
        off();
        reject(new HostConnectionsError('notReady', statusMessage(client.status(), entry.record.label)));
      }, readyTimeoutMs);
      const off = client.onEvent((event) => {
        if (event.type !== 'status') return;
        if (event.status.state === 'ready') { clearTimer(timer); off(); resolve(event.status.binding); return; }
        if (settledElsewhere(event.status)) { clearTimer(timer); off(); reject(new HostConnectionsError('notReady', statusMessage(event.status, entry.record.label))); }
      });
    });
  }

  function registerProject(entry: RouteEntry, folderId: string): Promise<string> {
    const { projectId: registered, path: folderPath } = requireFolder(entry.record, folderId);
    if (registered) return Promise.resolve(registered);
    const state = folderStateOf(entry, folderId);
    if (state.registering) return state.registering;
    const routeId = entry.record.hostKey;
    const attempt = (async () => {
      const bound = await ready(entry);
      const sameHost = () => { try { return bindingOf(entry, false)?.hostId === bound.hostId; } catch { return false; } };
      let result: HostRegisterProjectResult;
      try {
        result = await ensureClient(entry).request<HostRegisterProjectResult>({ type: 'registerProject', requestId: `${folderId}:project`, path: folderPath });
      } catch (error) {
        // The host answered and refused the folder: kept for the page until a later registration or Retry.
        // Only for the host this route is still bound to; a refusal from a host since replaced says nothing now.
        if (error instanceof HostRequestError && entries.get(routeId) === entry && sameHost()) {
          state.error = error.message;
          deps.log('remote-hosts:project-refused', { routeId, code: error.error.code });
        }
        throw error;
      }
      // Re-read: the record may have changed while this was out.
      const current = hosts().find((r) => r.hostKey === routeId);
      if (!current) throw new HostConnectionsError('unknownHost', 'That remote host was removed.');
      // Registered on a host this route is no longer bound to (a replaced host was confirmed meanwhile): not this host's project.
      if (!sameHost()) throw new HostConnectionsError('notRegistered', 'The route now reaches a different host.');
      requireFolder(current, folderId);
      const updated = withFolder(current, folderId, (folder) => ({ ...folder, projectId: result.projectId }));
      saveHost(updated);
      state.error = null;
      deps.log('remote-hosts:project-registered', { routeId, projectId: result.projectId, created: result.created });
      return result.projectId;
    })();
    state.registering = attempt;
    // The previous refusal was for the previous attempt; this one's outcome replaces it.
    state.error = null;
    // Whatever the outcome, the page learns it: registering now, then registered or refused.
    broadcast(entry);
    attempt.finally(() => {
      if (state.registering === attempt) state.registering = null;
      broadcast(entry);
    }).catch(() => {});
    return attempt;
  }

  /**
   * The host this route is bound to: the live connection's when it is ready
   * (its binding may not have reached the store if that write failed), else
   * the stored one.
   */
  function bindingOf(entry: RouteEntry, open = true): RouteBinding | null {
    const live = entry.client?.status();
    if (live?.state === 'ready') return live.binding;
    return (open ? ensureStore(entry) : entry.store)?.read().binding ?? null;
  }

  /** The route a session key names (its owner), and the session. Opens nothing. */
  function resolveKey(sessionKey: string): { entry: RouteEntry; sessionId: string } {
    if (shutDown) throw new HostConnectionsError('shutDown', 'Nimbalyst is quitting.');
    let parsed: { routeId: string; sessionId: string };
    try { parsed = parseHostSessionKey(sessionKey); } catch { throw new HostConnectionsError('unknownSession', 'That is not a remote host session.'); }
    if (!hosts().some((r) => r.hostKey === parsed.routeId)) throw new HostConnectionsError('unknownSession', 'That remote host session is not on a configured host.');
    return { entry: entryOf(parsed.routeId), sessionId: parsed.sessionId };
  }

  // -------------------------------------------------------------------------
  // Snapshots
  // -------------------------------------------------------------------------

  function schedule(entry: RouteEntry, view: SessionView): void {
    if (view.closed) return;
    view.dirty = true;
    if (view.timer !== null || view.publishing) return;
    view.timer = setTimer(() => {
      view.timer = null;
      view.dirty = false;
      view.publishing = publish(entry, view).catch((error) => deps.log('remote-hosts:snapshot-failed', { sessionId: view.sessionId, error: errorMessage(error) })).finally(() => {
        view.publishing = null;
        if (view.dirty && !view.closed) schedule(entry, view);
      });
    }, snapshotDelayMs);
  }

  /**
   * A session's provider. It picks the parser its rows are read with, so it is
   * never a guess while rows are held: the host's own summary first, then the
   * rows themselves (every row a host sends carries its provider as `source`).
   * The cached list does not hold a session until a list is fetched after it
   * was created, and a Codex session read as the default shows no reply.
   */
  function providerFor(summary: HostSessionSummary | undefined, rows: readonly HostTranscriptEntry[]): string {
    return summary?.provider || rows[rows.length - 1]?.source || 'claude-code';
  }

  function providerOf(entry: RouteEntry, view: SessionView, rows: readonly HostTranscriptEntry[]): string {
    const read = readStoreSafe(entry.store, view);
    return providerFor(read.ok ? read.state?.sessions?.sessions.find((s) => s.sessionId === view.sessionId) : undefined, rows);
  }

  /** Older rows go when the range they were loaded before is no longer the one held (another epoch, or its front trimmed). */
  function dropOlder(view: SessionView): void {
    if (!view.older) return;
    view.older = null;
    view.olderVersion++;
  }

  /** The rows a view shows: loaded older rows (while they still join the range) then the cached range. */
  function viewRows(view: SessionView): HostTranscriptEntry[] {
    const range = view.range;
    if (!range) return [];
    if (view.older && (view.older.epoch !== range.epoch || range.rows[0]?.seq !== view.older.anchorSeq)) dropOlder(view);
    return view.older ? [...view.older.rows, ...range.rows] : range.rows;
  }

  /** Project the shown rows; only rows newer than the last pass are processed, within the view's bound. */
  async function project(entry: RouteEntry, view: SessionView, rows: HostTranscriptEntry[]): Promise<SessionData['messages']> {
    const range = view.range;
    if (!range || rows.length === 0) { view.projection.reset(); return []; }
    return view.projection.project({ key: view.key, provider: providerOf(entry, view, rows), epoch: range.epoch, rows, olderVersion: view.olderVersion });
  }

  async function publish(entry: RouteEntry, view: SessionView): Promise<void> {
    const rows = viewRows(view);
    // A projection that throws still publishes (the last messages it made), so
    // a window waiting on a publication after a settled call always gets one.
    let projected: SessionData['messages'];
    try {
      projected = await project(entry, view, rows);
      view.lastProjected = projected;
      failingProjections.delete(view);
    } catch (error) {
      // Once per run of failures, with no host text (the rows are the host's).
      if (!failingProjections.has(view)) deps.log('remote-hosts:projection-failed', { sessionId: view.sessionId, error: error instanceof Error ? error.name : typeof error });
      failingProjections.add(view);
      projected = view.lastProjected;
    }
    // Everything below runs without a pause: the publication is made after every settlement main saw before this point.
    if (view.closed || view.watchers.size === 0) return;
    const snapshot = snapshotOf(entry, view, rows, projected, false);
    for (const [watcherKey, listener] of [...view.watchers.entries()]) {
      // A listener before this one may have shut the service down, removed
      // the host, or ended this watcher: those that are gone get nothing.
      if (shutDown || view.closed || view.watchers.get(watcherKey) !== listener) continue;
      try { listener(snapshot); } catch (error) { deps.log('remote-hosts:watcher-threw', { error: errorMessage(error) }); }
    }
    noteListFacts(entry, view, snapshot.host.state);
  }

  /** What the session's row in the list says changed, or was never in it: the list is asked for again. */
  function noteListFacts(entry: RouteEntry, view: SessionView, state: HostSessionState | null): void {
    if (!state || view.closed) return;
    const facts = listFactsOf(state.status, state.decisions.filter((d) => d.state === 'open').length, state.queueTotal);
    if (facts === view.listFacts) return;
    const first = view.listFacts === null;
    view.listFacts = facts;
    if (first) {
      const read = readStoreSafe(entry.store, view);
      const listed = read.ok ? read.state?.sessions?.sessions.find((s) => s.sessionId === view.sessionId) : undefined;
      if (listed && listFactsOf(listed.status, listed.openDecisions, listed.queued) === facts) return;
    }
    for (const folder of foldersShowing(entry, view.sessionId)) listStale(entry, folder.folderId);
  }

  /**
   * One publication of a view, synchronously, from rows already projected.
   * `removed`: the last one of a view whose route is being removed: closed,
   * with no state, settling, outbox or open decisions, and no store read.
   */
  function snapshotOf(entry: RouteEntry, view: SessionView, rows: HostTranscriptEntry[], projected: SessionData['messages'], removed: boolean): HostSessionSnapshot {
    view.pubSeq = ++pubCounter;
    const epoch = view.range?.epoch ?? null;
    if (view.pairsEpoch !== epoch) { view.pairs = new Map(); view.pairsEpoch = epoch; }
    // The only state this publication speaks from: certified current, or none.
    const current = removed ? null : certifiedState(entry, view);
    let shown: ReturnType<typeof decorateHostTranscript>;
    try {
      shown = decorateHostTranscript(projected, rows, current, view.pairs);
      view.lastShown = shown;
      failingDecorations.delete(view);
    } catch (error) {
      if (!failingDecorations.has(view)) deps.log('remote-hosts:decorate-failed', { sessionId: view.sessionId, error: error instanceof Error ? error.name : typeof error });
      failingDecorations.add(view);
      // The rows last decorated, with nothing said about any decision now: what that decoration read from the
      // state it had is not certified here, so every card's decision state is unknown and nothing is listed waiting.
      const last = view.lastShown ?? { messages: [], decisionCards: [], openWithoutCard: [], hiddenAnswerPrompts: [] };
      shown = { ...last, decisionCards: last.decisionCards.map((c) => ({ ...c, decisionState: 'unknown' as const })), openWithoutCard: [] };
    }
    const messages = shown.messages;
    view.drawn = new Map(shown.decisionCards.map((c) => [c.toolCallId, c.provenance.kind === 'paired' ? { decisionId: c.provenance.decisionId, rowHeld: c.provenance.raisedRowHeld } : { decisionId: null, rowHeld: false }]));
    view.drawnEpoch = epoch;
    // A held "Answer sent" ends with the row it waited for, with a state that lists the decision again, and with its card.
    for (const [decisionId, s] of [...view.settling]) {
      if (s.rowTimer === null) continue;
      const card = shown.decisionCards.find((c) => c.provenance.kind === 'paired' && c.provenance.decisionId === decisionId);
      if (!card || card.closedBy || !awaitsRow(entry, view, s)) dropSettling(view, decisionId);
    }
    // One verified read for the whole snapshot (none for a removed route's last one: its store is closing).
    const read: StoreRead = removed ? { ok: false, error: new Error('This host was removed.') } : readStoreSafe(entry.store, view);
    const hostView = viewOf(entry, entry.record, read);
    const connection: HostView['status'] = removed ? { state: 'closed' } : hostView.status;
    const summary = read.ok ? read.state?.sessions?.sessions.find((s) => s.sessionId === view.sessionId) : undefined;
    const binding = hostView.hostId ? { hostId: hostView.hostId } : null;
    const outbox = read.ok ? (read.state?.outbox ?? []).filter((e) => sessionIdOfEntry(e) === view.sessionId).map((e) => outboxView(entry, e)).filter(isListed) : null;
    const session: SessionData = {
      id: view.key,
      title: summary?.title || PLACEHOLDER_TITLE,
      provider: providerFor(summary, rows),
      ...(summary?.model ? { model: summary.model } : {}),
      sessionType: 'session',
      mode: 'agent',
      workspacePath: placeOf(entry.record, summary),
      createdAt: summary?.createdAt ?? 0,
      updatedAt: summary?.updatedAt ?? 0,
      messages,
      metadata: { remoteHostRouteId: entry.record.hostKey, remoteHostId: binding?.hostId ?? null },
    };
    view.header = headerOf(session.title ?? PLACEHOLDER_TITLE, session.model, session.provider);
    const range = view.range;
    const snapshot: HostSessionSnapshot = {
      session,
      connected: connection.state === 'ready',
      hostOnline: connection.state === 'ready',
      syncing: connection.state === 'connecting',
      executing: current?.status === 'running',
      queuedPrompts: (current?.queue ?? []).map((q) => ({ id: q.promptId, prompt: '', timestamp: q.queuedAt })),
      ...(view.unavailable ? { error: `The host does not have this session (${view.unavailable}).` } : connection.state !== 'ready' ? { error: statusMessage(connection, entry.record.label) } : {}),
      host: {
        routeId: entry.record.hostKey,
        hostId: binding?.hostId ?? '',
        sessionId: view.sessionId,
        connection,
        epoch: range?.epoch ?? null,
        tailSeq: range?.tailSeq ?? 0,
        cursor: range?.cursor ?? 0,
        state: current,
        cached: !view.openCurrent,
        ...(removed ? { removed: true as const } : {}),
        ...(view.paused ? { paused: view.paused } : {}),
        ...(view.unavailable ? { unavailable: view.unavailable } : {}),
        outbox,
        ...(read.ok ? {} : { outboxError: errorMessage(read.error) }),
        label: entry.record.label,
        decisionCards: shown.decisionCards,
        openWithoutCard: shown.openWithoutCard,
        older: {
          loaded: view.older?.rows.length ?? 0,
          oldestSeq: rows[0]?.seq ?? 0,
          // Before any older page: what the host said of the page this range starts with, while it is known.
          hasOlder: view.older ? view.older.hasOlder : entry.client?.hasOlder(view.sessionId) ?? null,
          limitReached: view.older?.limitReached ?? false,
        },
        resolvedIds: entry.resolved.filter((r) => r.sessionId === view.sessionId && !r.failed).map((r) => r.id),
        failedIds: entry.resolved.filter((r) => r.sessionId === view.sessionId && r.failed).map((r) => r.id),
        settling: removed ? [] : [...view.settling.values()].map((s) => s.record),
        pubSeq: view.pubSeq,
      },
    };
    return snapshot;
  }

  /**
   * An outbox entry as a view shows it, or null for a leftover the client
   * settled whose removal it still owes (a failed removal left it on disk;
   * the client never sends or reads it again). Whether the entry listed under
   * an id is that leftover or a live one is the client's knowledge
   * (`outboxLife`), asked here; main's retained settled ids never decide it,
   * since a same-id retry makes a new life under an old id.
   */
  function outboxView(route: RouteEntry, entry: OutboxEntry): HostOutboxView | null {
    // Asked of the client now, in the same synchronous step as the store read.
    const life = route.client?.outboxLife(entry.id) ?? 'idle';
    if (life === 'removalOwed') return null;
    return {
      id: entry.id,
      op: entry.op,
      state: entry.state,
      sessionId: sessionIdOfEntry(entry),
      ...(entry.op === 'answerDecision' && typeof (entry.request as { decisionId?: unknown }).decisionId === 'string' ? { decisionId: (entry.request as { decisionId: string }).decisionId } : {}),
      ...(entry.op === 'submitPrompt' && typeof (entry.request as { text?: unknown }).text === 'string' ? { text: (entry.request as { text: string }).text } : {}),
      ...(entry.message ? { message: entry.message } : {}),
      ...(entry.refusal ? { refusal: entry.refusal } : {}),
      createdAt: entry.createdAt,
      active: life === 'active',
      wasSent: entry.sentOnBootId !== null || entry.sends > 0,
    };
  }

  /** A snapshot after a request was saved, for the session's watchers. */
  function afterSave(entry: RouteEntry, sessionId: string): void {
    const view = entry.sessions.get(sessionId);
    if (view) schedule(entry, view);
  }

  /**
   * The publication after a settled call whose reply carries `afterPubSeq`,
   * to every view that could have received the reply: the session's, or,
   * when main cannot name the session (its store read failed, or the entry
   * is not there), every watched view of the route (they coalesce). A window
   * holds the reply's word until a publication built after it, so one must come.
   */
  function afterCall(entry: RouteEntry, sessionId: string | null): void {
    if (sessionId) { afterSave(entry, sessionId); return; }
    for (const view of entry.sessions.values()) schedule(entry, view);
  }

  /**
   * Adds an older page to a watched session's view when it joins what the
   * view shows (same epoch, loaded before the oldest row shown). Refused as a
   * whole when the view would hold more than its bound; `limitReached` then
   * says so and nothing more is loaded into it.
   */
  function mergeOlder(entry: RouteEntry, sessionId: string, beforeSeq: number, page: HostOlderPage): { added: number; limitReached: boolean } {
    const view = entry.sessions.get(sessionId);
    const range = view?.range;
    if (!view || !range || view.closed) return { added: 0, limitReached: false };
    const shown = viewRows(view);
    if (page.epoch !== range.epoch || shown.length === 0 || shown[0].seq !== beforeSeq) return { added: 0, limitReached: view.older?.limitReached ?? false };
    const rows = page.messages.filter((row) => row.seq < beforeSeq);
    const bytes = rows.reduce((sum, row) => sum + rowBytes(row), 0);
    const heldRows = shown.length;
    const heldBytes = shown.reduce((sum, row) => sum + rowBytes(row), 0);
    const anchorSeq = range.rows[0]?.seq ?? 0;
    const current = view.older ?? { epoch: range.epoch, anchorSeq, rows: [], bytes: 0, hasOlder: true, limitReached: false };
    if (heldRows + rows.length > viewBounds.maxRows || heldBytes + bytes > viewBounds.maxBytes) {
      view.older = { ...current, limitReached: true };
      schedule(entry, view);
      return { added: 0, limitReached: true };
    }
    view.older = { epoch: range.epoch, anchorSeq, rows: [...rows, ...current.rows], bytes: current.bytes + bytes, hasOlder: page.hasOlder, limitReached: false };
    view.olderVersion++;
    schedule(entry, view);
    return { added: rows.length, limitReached: false };
  }

  /**
   * Every view the route owns ends here, with one last publication to each
   * watcher (closed, nothing current), then main lets go of the watch itself,
   * so nothing is left waiting for a later one. Removal and a confirmed
   * replaced host both end a route's views this way.
   */
  function endViews(entry: RouteEntry): void {
    const routeId = entry.record.hostKey;
    for (const view of [...entry.sessions.values()]) {
      // (9)
      invalidateObservation(view);
      if (view.timer !== null) { clearTimer(view.timer); view.timer = null; }
      let last: HostSessionSnapshot | null = null;
      try {
        last = snapshotOf(entry, view, viewRows(view), view.lastProjected, true);
      } catch (error) {
        deps.log('remote-hosts:last-snapshot-failed', { routeId, sessionId: view.sessionId, error: errorMessage(error) });
      }
      view.closed = true;
      const watchers = [...view.watchers.entries()];
      const closers = new Map(view.closers);
      view.watchers.clear();
      view.closers.clear();
      for (const [watcherKey, listener] of watchers) {
        if (last) { try { listener(last); } catch (error) { deps.log('remote-hosts:watcher-threw', { error: errorMessage(error) }); } }
        try { closers.get(watcherKey)?.(); } catch (error) { deps.log('remote-hosts:watcher-threw', { error: errorMessage(error) }); }
      }
    }
    entry.sessions.clear();
  }

  // -------------------------------------------------------------------------
  // Outcomes
  // -------------------------------------------------------------------------

  async function outcome<T>(id: string, run: () => Promise<T>): Promise<HostRequestOutcome<T>> {
    try {
      // A throw from the call itself is an outcome too.
      return { ok: true, id, result: await Promise.resolve().then(run) };
    } catch (error) {
      const failure = requestFailure(id, error, false);
      if (failure) return failure;
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Public surface
  // -------------------------------------------------------------------------

  return {
    async add(input) {
      if (shutDown) throw new HostConnectionsError('shutDown', 'Nimbalyst is quitting.');
      const checked = checkAddHostInput(input, deps.validateAlias);
      if (!checked.ok) throw new HostConnectionsError('invalidInput', checked.message, checked.field);
      const { value } = checked;
      const hostKey = `rh_${newId()}`;
      const createdAt = now();
      const record: HostRecord = {
        hostKey,
        label: value.label ?? value.sshAlias,
        transports: {
          ssh: {
            alias: value.sshAlias,
            ...(value.remoteCommand ? { command: value.remoteCommand } : {}),
            ...(value.remoteStateDir ? { stateDir: value.remoteStateDir } : {}),
          },
          ...(input.throughSync === true && deps.sync ? { relay: { wanted: true } } : {}),
        },
        folders: [{ folderId: hostKey, path: value.remoteFolder, addedAt: createdAt }],
        createdAt,
      };
      saveHost(record);
      deps.log('remote-hosts:added', { routeId: hostKey, alias: value.sshAlias });
      const entry = entryOf(record.hostKey);
      // Connecting starts now; the folder is registered when the host is reached (the `ready` status).
      try {
        ensureClient(entry);
      } catch (error) {
        // Kept: the host is added; the view says why it cannot connect, and Retry tries again. Every window learns
        // the saved host now, so it has a card.
        broadcast(entry);
        return { ...viewOf(entry, entry.record), error: errorMessage(error) };
      }
      broadcast(entry);
      return viewOf(entry, entry.record);
    },

    async addFolder(routeId, { path: input }) {
      const entry = entryOf(routeId);
      const checked = checkFolder(input);
      if (!checked.ok) throw new HostConnectionsError('invalidInput', checked.message, checked.field);
      if (foldersOf(entry.record).some((folder) => folder.path === checked.value)) return viewOf(entry, entry.record);
      const folder: HostFolder = { folderId: `fd_${newId()}`, path: checked.value, addedAt: now() };
      const record: HostRecord = { ...entry.record, folders: [...entry.record.folders, folder], hadOtherFolders: true };
      saveHost(record);
      deps.log('remote-hosts:folder-added', { routeId, folders: foldersOf(entry.record).length });
      let error: string | undefined;
      try {
        if (ensureClient(entry).status().state === 'ready') registerFolders(entry);
      } catch (failure) {
        // The folder is saved; the view says why the host is not connected.
        error = errorMessage(failure);
      }
      broadcast(entry);
      return { ...viewOf(entry, entry.record), ...(error ? { error } : {}) };
    },

    removeFolder(routeId, folderId) {
      const entry = entryOf(routeId);
      requireFolder(entry.record, folderId);
      const record = { ...entry.record, folders: entry.record.folders.filter((folder) => folder?.folderId !== folderId) };
      saveHost(record);
      entry.folders.delete(folderId);
      const list = listIn(entry, folderId);
      if (list) clearListTimers(list);
      lists.delete(listKey(routeId, folderId));
      deps.log('remote-hosts:folder-removed', { routeId, folders: foldersOf(entry.record).length });
      broadcast(entry);
      return viewOf(entry, entry.record);
    },

    list() {
      return hosts().map((record) => viewOf(entries.get(record.hostKey), record));
    },

    status(routeId) {
      const record = recordOf(routeId);
      return viewOf(entries.get(routeId), record);
    },

    async remove(routeId) {
      const record = recordOf(routeId);
      const kept = { setAside: 0, keptUnsent: 0, keptRecovered: 0 };
      const stores = new Map<string, boolean>();
      let listUnconfirmed = false;
      try {
        endEntry(routeId);
        // 1. From here on nothing is left to send for this host, whatever happens to the list.
        for (const name of storeNames(routeId)) {
          const { setAside, keptUnsent, keptRecovered, empty } = setAsideHostOutbox(path.join(routeDir(routeId), name), { ...deps.storeOptions, onReport: reporter(routeId) });
          kept.setAside += setAside;
          kept.keptUnsent += keptUnsent;
          kept.keptRecovered += keptRecovered;
          stores.set(name, empty);
        }
        // 2. The list.
        try { deps.hostList.remove(routeId); } catch (error) {
          if (!(error instanceof HostListUnverifiedWriteError)) throw error;
          unlisted.add(routeId);
          listUnconfirmed = true;
          deps.log('remote-hosts:list-unconfirmed', { routeId, error: errorMessage(error.cause) });
        }
      } catch (error) {
        // The connection was already closed: the route is left stopped, and the page says why. What was set aside stays so:
        // the person asked for the host to go, and sending its requests after that is the one thing this must not do.
        removalFailed.add(routeId);
        const setAside = error instanceof HostStoreUnverifiedWriteError ? null : kept.setAside;
        deps.log('remote-hosts:remove-failed', { routeId, setAside, error: errorMessage(error) });
        return { removed: false, setAside, cause: error instanceof HostStoreLockedError ? STORE_IN_USE : errorMessage(error) };
      } finally {
        listsOf(routeId).forEach(clearListTimers);
        earlierUnsent.delete(routeId);
        // However it failed (the store's close included), every window learns the state left, not the one before the
        // removal. Nothing for a route that is gone.
        publishRoute(routeId);
      }
      forgetRoute(routeId);
      // 3. Only once the list is known to be without it.
      if (!listUnconfirmed) cleanUp(routeId, stores);
      const { keptUnsent: keptUnconfirmed, keptRecovered } = kept;
      deps.log('remote-hosts:removed', { routeId, alias: sshOf(record)?.alias ?? null, keptUnconfirmed, keptRecovered, listUnconfirmed });
      return { removed: true, keptUnconfirmed, keptRecovered, ...(listUnconfirmed ? { listUnconfirmed: true as const } : {}) };
    },

    record: (routeId) => structuredClone(recordOf(routeId)),

    records: () => [...entries.values()].map((entry) => structuredClone(entry.record)),

    setInstall(routeId, { installed, command, rebuild }) {
      const entry = entryOf(routeId);
      const { ssh } = entry.record.transports;
      if (!ssh || !sshOf(entry.record)) throw new HostConnectionsError('notReady', hostNotReachableHere(entry.record.label));
      const { installed: _previous, ...rest } = ssh;
      const record: HostRecord = { ...entry.record, transports: { ...entry.record.transports, ssh: { ...rest, ...(command ? { command: [...command] } : {}), ...(installed ? { installed } : {}) } } };
      saveHost(record);
      deps.log('remote-hosts:install-recorded', { routeId, installed: installed?.version ?? null, commandChanged: !!command });
      if (rebuild) rebuildClient(entry); else broadcast(entry);
    },

    retry(routeId) {
      // Whatever happens below (a store that will not open, a client that throws), every window learns the state left.
      try { return retryRoute(routeId); } finally { publishRoute(routeId); }
    },

    async confirmReplacedHost(routeId, hostId) {
      try {
        return await confirmRoute(routeId, hostId);
      } catch (error) {
        // A confirmation that failed after ending views or touching the store: every window learns the state left.
        publishRoute(routeId);
        throw error;
      }
    },

    showList(routeId, watcher, folderId = routeId) {
      const entry = entryOf(routeId);
      requireFolder(entry.record, folderId);
      const list = listOf(routeId, folderId);
      if (list.watchers.has(watcher)) return;
      list.watchers.add(watcher);
      if (list.poll === null) armPoll(entry, folderId);
    },

    hideList(routeId, watcher, folderId = routeId ?? undefined) {
      for (const list of [...lists.values()]) {
        if ((routeId !== null && (list.routeId !== routeId || list.folderId !== folderId)) || !list.watchers.delete(watcher)) continue;
        if (list.watchers.size > 0) continue;
        // A session of the folder still open in a window keeps what an event asked for.
        const entry = entries.get(list.routeId);
        const soon = entry && listWanted(entry, list.folderId) ? list.soon : null;
        if (soon !== null) list.soon = null;
        clearListTimers(list);
        list.soon = soon;
      }
    },

    async listSessions(routeId, folderId = routeId) {
      const entry = entryOf(routeId);
      requireFolder(entry.record, folderId);
      if (!hasWay(entry.record)) return { sessions: [], cached: true, error: hostNotReachableHere(entry.record.label) };
      const store = ensureStore(entry);
      const fromCache = (error?: unknown) => {
        const read = readStoreSafe(entry.store ?? store);
        const binding = read.ok ? read.state?.binding ?? null : null;
        const cached = read.ok ? read.state?.sessions ?? null : null;
        const folder = folderIn(entry.record, folderId);
        const why = error ?? (read.ok ? undefined : read.error);
        return {
          sessions: binding && cached && folder ? folderSessions(entry.record, folder, cached.sessions).map((s) => ({ ...s, sessionKey: hostSessionKey(routeId, s.sessionId), routeId, hostId: binding.hostId })) : [],
          cached: true,
          ...(why !== undefined ? { error: errorMessage(why) } : {}),
        };
      };
      try {
        await registerProject(entry, folderId);
        await ready(entry);
        const asked = folderIn(entry.record, folderId)?.projectId;
        const listed = await askList(entry, folderId);
        const sessions = folderIn(entry.record, folderId)?.projectId === asked ? listed : null;
        // The route moved to another host or folder while this was out: what is saved for where it is now.
        return sessions ? { sessions, cached: false } : fromCache();
      } catch (error) {
        if (error instanceof HostConnectionsError && (error.code === 'shutDown' || error.code === 'unknownHost')) throw error;
        return fromCache(error);
      }
    },

    async listProviders(routeId) {
      const entry = entryOf(routeId);
      await ready(entry);
      return ensureClient(entry).request<HostListProvidersResult>({ type: 'listProviders' });
    },

    async listProjects(routeId) {
      const entry = entryOf(routeId);
      await ready(entry);
      return ensureClient(entry).request<HostListProjectsResult>({ type: 'listProjects' });
    },

    async createSession(routeId, { folderId = routeId, ...input }) {
      const entry = entryOf(routeId);
      const projectId = requireFolder(entry.record, folderId).projectId ?? await registerProject(entry, folderId);
      const client = ensureClient(entry);
      let binding: RouteBinding | null;
      try {
        binding = bindingOf(entry);
      } catch (error) {
        throw storeUnavailable(error, 'binding') ?? error;
      }
      if (!binding) throw new HostConnectionsError('notReady', `${entry.record.label} has not been reached yet.`);
      if (input.requestId) forgetSettled(entry, input.requestId);
      const result = await client.createSession({ projectId, ...input });
      return { ...result, sessionKey: hostSessionKey(routeId, result.sessionId) };
    },

    watch(sessionKey, watcherKey, listener, onClosed) {
      const { entry, sessionId } = resolveKey(sessionKey);
      const client = ensureClient(entry);
      let view = entry.sessions.get(sessionId);
      if (!view) {
        view = { sessionId, key: sessionKey, watchers: new Map(), closers: new Map(), range: client.range(sessionId), state: null, openCurrent: false, lastRev: null, projection: new HostProjection(viewBounds), pairs: new Map(), pairsEpoch: null, drawn: new Map(), drawnEpoch: null, older: null, olderVersion: 0, timer: null, publishing: null, dirty: false, closed: false, settling: new Map(), stateRead: null, stateReadSeq: 0, pubSeq: 0, header: null, listFacts: null, lastProjected: [], lastShown: null };
        entry.sessions.set(sessionId, view);
      }
      const current = view;
      const first = current.watchers.size === 0;
      current.watchers.set(watcherKey, listener);
      if (onClosed) current.closers.set(watcherKey, onClosed); else current.closers.delete(watcherKey);
      if (first || current.paused || current.unavailable) {
        // (7) A reopen: nothing held is current until its reply lands.
        if (current.paused || current.unavailable) invalidateObservation(current);
        current.paused = undefined;
        current.unavailable = undefined;
        client.openSession(sessionId);
        deps.log('remote-hosts:session-open', { routeId: entry.record.hostKey, sessionId });
      }
      schedule(entry, current);
      return () => {
        if (current.watchers.get(watcherKey) !== listener) return;
        current.watchers.delete(watcherKey);
        current.closers.delete(watcherKey);
        if (current.watchers.size > 0 || entry.sessions.get(sessionId) !== current) return;
        current.closed = true;
        endSettling(current);
        if (current.timer !== null) { clearTimer(current.timer); current.timer = null; }
        entry.sessions.delete(sessionId);
        // The route's client now: setup may have replaced the one this watch opened the session on.
        entry.client?.closeSession(sessionId);
        deps.log('remote-hosts:session-close', { routeId: entry.record.hostKey, sessionId });
      };
    },

    async submitPrompt(sessionKey, input) {
      const { entry, sessionId } = resolveKey(sessionKey);
      const client = ensureClient(entry);
      if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 100_000) throw new HostConnectionsError('invalidInput', 'Enter a prompt of at most 100,000 characters.');
      const promptId = input.promptId ?? newId();
      forgetSettled(entry, promptId);
      // The client reports the saved entry (`outboxChanged`); a snapshot then shows it waiting while the reply is out.
      const result = outcome(promptId, () => client.submitPrompt({ sessionId, text: input.text, promptId, ...(input.options ? { options: input.options } : {}) }));
      try {
        const settled = await result;
        return { ...settled, afterPubSeq: pubCounter };
      } finally {
        // And one after it settles, whatever it settled as (a send record that failed leaves it not being sent).
        afterSave(entry, sessionId);
      }
    },

    async answerDecision(sessionKey, input) {
      const { entry, sessionId } = resolveKey(sessionKey);
      const answerId = input.answerId ?? newId();
      const ids = { decisionId: input.decisionId, answerId };
      if (input.card) {
        const view = entry.sessions.get(sessionId);
        const drawn = view?.drawn.get(input.card.toolCallId);
        if (!view || view.drawnEpoch !== input.card.epoch || !drawn || drawn.decisionId !== input.decisionId || !drawn.rowHeld) {
          deps.log('remote-hosts:answer-card-mismatch', { sessionId, decisionId: input.decisionId, toolCallId: input.card.toolCallId });
          // A publication after the refusal, so the window that asked sees a drawing made after it.
          if (view) afterSave(entry, sessionId);
          return { ...answerFailure(ids, new HostConnectionsError('cardMismatch', 'This card no longer matches a question the host is asking, so the answer was not sent.'))!, afterPubSeq: pubCounter };
        }
      }
      const client = ensureClient(entry);
      forgetSettled(entry, answerId);
      // The saved entry and its send are reported by the client (`outboxChanged`), its settlement by `outboxResolved`.
      const result = client.answerDecision({ sessionId, decisionId: input.decisionId, answer: input.answer, answerId });
      // Every settled call, failed or not, is followed by one publication
      // built after it (`afterPubSeq`), so a window's card never waits on a
      // reply's word longer than that publication.
      try {
        const settled = await result;
        return { ...settled, afterPubSeq: pubCounter };
      } catch (error) {
        const failure = answerFailure(ids, error);
        if (failure) return { ...failure, afterPubSeq: pubCounter };
        throw error;
      } finally {
        afterSave(entry, sessionId);
      }
    },

    async stop(sessionKey) {
      const { entry, sessionId } = resolveKey(sessionKey);
      const binding = await ready(entry);
      const client = ensureClient(entry);
      // The running turn now, not as last shown.
      const state = await client.request<HostSessionState>({ type: 'getSessionState', sessionId });
      const promptId = state.turn?.promptId;
      if (!promptId) return { stopped: false, reason: 'noTurn' };
      const result = await client.request<HostStopResult>({ type: 'stop', sessionId, epoch: binding.epoch, promptId });
      deps.log('remote-hosts:stop', { routeId: entry.record.hostKey, sessionId, promptId, stopped: result.stopped });
      return result;
    },

    async loadOlder(sessionKey, beforeSeq) {
      const { entry, sessionId } = resolveKey(sessionKey);
      if (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1) throw new HostConnectionsError('invalidInput', 'beforeSeq must be a positive row number.');
      await ready(entry);
      const page = await ensureClient(entry).loadOlder(sessionId, beforeSeq);
      return { ...page, ...mergeOlder(entry, sessionId, beforeSeq, page) };
    },

    async sendAgain(routeId, id) {
      const entry = entryOf(routeId);
      await ready(entry);
      const stored = readStoreSafe(entry.store);
      const waiting = stored.ok ? (stored.state?.outbox ?? []).find((e) => e.id === id) : undefined;
      const sessionId = waiting ? sessionIdOfEntry(waiting) : null;
      // The entry pending again, and its send, are reported by the client (`outboxChanged`).
      const result = outcome(id, () => ensureClient(entry).sendAgain(id));
      try {
        return { ...(await result), afterPubSeq: pubCounter };
      } finally {
        afterCall(entry, sessionId);
      }
    },

    async checkStatus(routeId, id) {
      const entry = entryOf(routeId);
      await ready(entry);
      const stored = readStoreSafe(entry.store);
      const asked = stored.ok ? (stored.state?.outbox ?? []).find((e) => e.id === id) : undefined;
      const sessionId = asked ? sessionIdOfEntry(asked) : null;
      try {
        return { ...(await outcome(id, () => ensureClient(entry).checkStatus(id))), afterPubSeq: pubCounter };
      } finally {
        afterCall(entry, sessionId);
      }
    },

    async request<T>(routeId: string, frame: Record<string, unknown> & { type: string }) {
      const client = entries.get(routeId)?.client;
      if (!client) throw new HostConnectionLostError({ code: 'notConnected' });
      return client.request<T>(frame);
    },

    facts(routeId) {
      const record = shutDown ? undefined : hosts().find((r) => r.hostKey === routeId);
      if (!record) return null;
      const entry = entries.get(routeId);
      const status = entry?.client?.status();
      const read = status?.state === 'ready' ? null : readRoute(entry);
      return {
        record,
        ways: entry?.routes?.ways() ?? null,
        state: status?.state ?? 'stopped',
        capabilities: status?.state === 'ready' ? entry!.client!.hostFeatures()?.capabilities ?? null : null,
        hostId: status?.state === 'ready' ? status.binding.hostId : read?.ok ? read.state?.binding?.hostId ?? null : null,
      };
    },

    configured: () => hosts().map((record) => structuredClone(record)),

    setSync(routeId, relay) {
      const entry = entryOf(routeId);
      saveHost(withRelay(entry.record, relay));
      deps.log('remote-hosts:sync-recorded', { routeId, wanted: relay?.wanted ?? null, linked: !!relay?.link, removed: !!relay?.removed });
    },

    addLinked({ label, relay }) {
      if (shutDown) throw new HostConnectionsError('shutDown', 'Nimbalyst is quitting.');
      const hostKey = `rh_${newId()}`;
      saveHost(withRelay({ hostKey, label, transports: {}, folders: [], createdAt: now() }, relay));
      deps.log('remote-hosts:added', { routeId: hostKey, alias: null });
      const entry = entryOf(hostKey);
      try {
        ensureClient(entry);
      } catch (error) {
        broadcast(entry);
        return { ...viewOf(entry, entry.record), error: errorMessage(error) };
      }
      broadcast(entry);
      return viewOf(entry, entry.record);
    },

    syncChanged(routeId) {
      const entry = entries.get(routeId);
      if (!entry || shutDown) return;
      if (entry.routes) entry.routes.syncChanged(); else broadcast(entry);
    },

    publish: publishRoute,

    refreshView(sessionKey) {
      // Only a view someone watches now, on the route its key names: any other
      // key, or a host that is not configured, opens, allocates and throws nothing.
      if (shutDown) return;
      let parsed: { routeId: string; sessionId: string };
      try { parsed = parseHostSessionKey(sessionKey); } catch { return; }
      const entry = entries.get(parsed.routeId);
      const view = entry?.sessions.get(parsed.sessionId);
      if (entry && view && view.key === sessionKey && !view.closed) schedule(entry, view);
    },

    outbox(routeId) {
      const entry = entryOf(routeId);
      // Through `readStoreSafe`, so a read that finds the store readable again wakes the views that showed it unknown.
      const read = readStoreSafe(ensureStore(entry));
      // Never an empty list for "cannot say": the person would take it as not saved.
      if (!read.ok) throw storeUnavailable(read.error, 'outbox') ?? read.error;
      return (read.state?.outbox ?? []).map((e) => outboxView(entry, e)).filter(isListed);
    },

    startAtLaunch() {
      if (shutDown) return;
      for (const record of hosts()) {
        try {
          // Nothing here can send for it; its saved requests wait for a version that can.
          if (!hasWay(record)) continue;
          // A route.json that cannot be read cannot rule out saved requests: opening it below says why it is not sent.
          let named: string | null | undefined;
          try { named = namedDir(record.hostKey) ?? INITIAL_DIR; } catch { named = null; }
          if (named !== null && !hostStoreHasOutbox(path.join(routeDir(record.hostKey), named))) continue;
          ensureClient(entryOf(record.hostKey));
          deps.log('remote-hosts:launch-start', { routeId: record.hostKey, reason: 'outbox' });
        } catch (error) {
          deps.log('remote-hosts:launch-failed', { routeId: record.hostKey, error: errorMessage(error) });
        }
      }
    },

    async shutdown() {
      if (shutDown) return;
      shutDown = true;
      try { offNetwork?.(); } catch { /* nothing to undo */ }
      for (const list of lists.values()) clearListTimers(list);
      lists.clear();
      fetches.clear();
      for (const entry of entries.values()) {
        for (const view of entry.sessions.values()) { view.closed = true; endSettling(view); if (view.timer !== null) clearTimer(view.timer); }
        entry.sessions.clear();
        // Closing ends a connect attempt (its signal stops ssh) and the pipe.
        try { closeRoutes(entry); entry.client?.close(); } catch (error) { deps.log('remote-hosts:close-failed', { error: errorMessage(error) }); }
        entry.offEvents?.();
        try { entry.store?.close(); } catch (error) { deps.log('remote-hosts:store-close-failed', { error: errorMessage(error) }); }
      }
      deps.log('remote-hosts:shutdown', { routes: entries.size });
      entries.clear();
    },
  };
}
