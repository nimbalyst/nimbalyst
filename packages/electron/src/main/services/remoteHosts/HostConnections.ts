/**
 * The main process's connections to remote agent hosts. One app-wide
 * instance, built with injected dependencies (see `service.ts` for the
 * production wiring); no Electron import, so it runs under vitest as is.
 *
 * - One `HostClient` per route (an SSH alias and folder) for the whole app,
 *   shared by every window. A client starts on first demand, and at launch
 *   for a route whose outbox is not empty, so a prompt left unconfirmed at
 *   quit is reconciled. It runs until shutdown or until the host is removed.
 * - Each route keeps its data in `<root>/<routeId>/<host dir>/`, a
 *   `FileHostClientStore` (binding, outbox, cached session list, bounded
 *   transcript tails). `route.json` beside it names the current host
 *   directory: `unbound` until a replaced host is confirmed (slice 3), so a
 *   live store never has to be renamed.
 * - Windows watch sessions by key (`host:<hostId>:<sessionId>`). Watches are
 *   ref-counted per session: the first watcher opens it on the host, the
 *   last one to leave closes it, which also keeps one connection under the
 *   host's limit of open sessions. A reconnect reopens what is still watched
 *   (the client does that); a session the host paused is reopened by the
 *   next watcher.
 * - Host sessions are never written to the sessions database. A watcher gets
 *   `HostSessionSnapshot`s: the existing `RemoteSessionSnapshot` shape, with
 *   messages projected from the cached rows by a private `TranscriptRuntime`
 *   that only processes rows newer than it has seen, plus a `host` part with
 *   the rows, session state, connection and this session's outbox entries.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, renameSync } from 'node:fs';
import * as path from 'node:path';
import type {
  HostAnswerDecisionRequest,
  HostCreateSessionResult,
  HostError,
  HostListSessionsResult,
  HostPromptOptions,
  HostRegisterProjectResult,
  HostSessionState,
  HostSessionSummary,
  HostStopResult,
  HostSubmitPromptResult,
  HostTranscriptEntry,
} from '@nimbalyst/collab-protocol';
import {
  createHostClient,
  HostConnectionLostError,
  HostOutboxFullError,
  HostOutboxUnconfirmedError,
  HostRequestError,
  HostStoreWriteError,
  type CachedRange,
  type HostAnswerOutcome,
  type HostClient,
  type HostClientEvent,
  type HostClientStatus,
  type HostOlderPage,
  type OutboxEntry,
  type RouteBinding,
} from '@nimbalyst/runtime/sync/hostSession/hostClient';
import {
  createFileHostClientStore,
  hostStoreHasOutbox,
  HostStoreClosedError,
  HostStoreLockedError,
  HostStoreUnverifiedWriteError,
  removeHostStore,
  type FileHostClientState,
  type FileHostClientStore,
  type FileHostClientStoreOptions,
  type FileStoreReport,
} from '@nimbalyst/runtime/sync/hostSession/fileHostClientStore';
import type { HostPipe } from '@nimbalyst/runtime/sync/hostSession/pipe';
import { TranscriptRuntime } from '@nimbalyst/runtime/ai/server/transcript/TranscriptRuntime';
import type { RawMessage } from '@nimbalyst/runtime/ai/server/transcript/TranscriptTransformer';
import type { SessionData } from '@nimbalyst/runtime/ai/server/types';
import type { RemoteSessionSnapshot } from '../../../shared/remoteSessions';
import type { HostListStore, RemoteHostRecord } from './hostList';
import { hostSessionKey, parseHostSessionKey } from './sessionKey';

/** How long a call that needs the connection waits for it before answering with the status. */
export const HOST_READY_TIMEOUT_MS = 45_000;
/** Decision kinds the desktop answers. */
const DESKTOP_DECISION_KINDS = ['askUserQuestion', 'exitPlanMode'];
const INITIAL_DIR = 'unbound';

export interface HostConnectionsDeps {
  /** `userData/remote-hosts`. Nothing is created under it until a host is added or used. */
  root: string;
  hostList: HostListStore;
  /** The route's connect function (production: `createSshConnect` with the SSH policy). */
  connectFor(record: RemoteHostRecord): (signal?: AbortSignal) => Promise<HostPipe>;
  client: { name: string; version: string; instanceId: string };
  log(event: string, data?: Record<string, unknown>): void;
  /** Small host status, to every window. */
  broadcastStatus(view: HostView): void;
  /** Checks an alias before it is stored; production uses the transport's own check. */
  validateAlias?(alias: string): void;
  snapshotDelayMs?: number;
  readyTimeoutMs?: number;
  newId?: () => string;
  now?: () => number;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Tests: open the store another way (to fail a write). */
  openStore?: (dir: string, onReport: (report: FileStoreReport) => void) => FileHostClientStore;
  /** Tests: the store's file system seam, for opens and removals alike. */
  storeOptions?: Pick<FileHostClientStoreOptions, 'fs'>;
}

export type HostConnectionState = HostClientStatus['state'] | 'stopped' | 'storeUnavailable';

export interface HostView {
  routeId: string;
  label: string;
  sshAlias: string;
  remoteFolder: string;
  projectId: string | null;
  hostId: string | null;
  hostName: string | null;
  status: HostClientStatus | { state: 'stopped' } | { state: 'storeUnavailable'; message: string };
  /**
   * Unconfirmed requests in the outbox; null when the store cannot confirm
   * what it holds (an unverified write it cannot read back, or another
   * writer), never 0 for "unknown".
   */
  outbox: number | null;
  /** Why `outbox` is null. */
  outboxError?: string;
  /** What opening the store found (a kept copy of an unreadable file, and so on). */
  storeReports: FileStoreReport[];
  error?: string;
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
  message?: string;
  refusal?: HostError;
  createdAt: number;
}

export interface HostSessionSnapshot extends RemoteSessionSnapshot {
  host: {
    routeId: string;
    hostId: string;
    sessionId: string;
    connection: HostView['status'];
    epoch: string | null;
    rows: HostTranscriptEntry[];
    tailSeq: number;
    cursor: number;
    state: HostSessionState | null;
    /** No page from the host on this connection yet: what is shown is the cached tail. */
    cached: boolean;
    paused?: 'evicted' | 'catchUp';
    unavailable?: string;
    /** This session's outbox entries; null when the store cannot confirm what it holds, with `outboxError`. */
    outbox: HostOutboxView[] | null;
    outboxError?: string;
  };
}

export type HostRequestOutcome<T> =
  | { ok: true; id: string; result: T }
  | {
    ok: false;
    id: string;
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
  };

export class HostConnectionsError extends Error {
  constructor(readonly code: 'unknownHost' | 'unknownSession' | 'notReady' | 'notRegistered' | 'invalidInput' | 'shutDown' | 'storeUnavailable', message: string) {
    super(message);
    this.name = 'HostConnectionsError';
  }
}

export interface AddHostInput {
  label?: string;
  sshAlias: string;
  remoteFolder: string;
  remoteCommand?: string[];
  remoteStateDir?: string;
}

export interface HostConnections {
  add(input: AddHostInput): Promise<HostView>;
  list(): HostView[];
  status(routeId: string): HostView;
  /** Throws (and keeps the host) when its saved state cannot be opened for removal. */
  remove(routeId: string): Promise<{ removed: true; keptUnsent: number; keptRecovered: number }>;
  retry(routeId: string): HostView;
  listSessions(routeId: string): Promise<{ sessions: HostSessionListItem[]; cached: boolean; error?: string }>;
  createSession(routeId: string, input: { provider: string; model?: string; mode?: 'planning' | 'agent' | 'auto'; initialPrompt?: { text: string; options?: HostPromptOptions }; requestId?: string }): Promise<HostCreateSessionResult & { sessionKey: string }>;
  /** Synchronous: the open goes to the host in the background, and snapshots follow. */
  watch(sessionKey: string, watcherKey: string, listener: (snapshot: HostSessionSnapshot) => void): () => void;
  submitPrompt(sessionKey: string, input: { text: string; promptId?: string; options?: HostPromptOptions }): Promise<HostRequestOutcome<HostSubmitPromptResult>>;
  answerDecision(sessionKey: string, input: { decisionId: string; answer: HostAnswerDecisionRequest['answer']; answerId?: string }): Promise<HostAnswerOutcome>;
  /** Stops the session's running turn. */
  stop(sessionKey: string): Promise<HostStopResult | { stopped: false; reason: 'noTurn' }>;
  loadOlder(sessionKey: string, beforeSeq: number): Promise<HostOlderPage>;
  sendAgain(routeId: string, id: string): Promise<HostRequestOutcome<unknown>>;
  checkStatus(routeId: string, id: string): Promise<HostRequestOutcome<unknown>>;
  outbox(routeId: string): HostOutboxView[];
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
  range: CachedRange | null;
  state: HostSessionState | null;
  /** A page arrived on the current connection. */
  fresh: boolean;
  paused?: 'evicted' | 'catchUp';
  unavailable?: string;
  /** `from`..`cursor`: the rows the runtime has been given. Rebuilt when the range no longer extends that span. */
  projection: { runtime: TranscriptRuntime; rows: RawMessage[]; epoch: string | null; from: number; cursor: number; provider: string } | null;
  timer: unknown;
  publishing: Promise<void> | null;
  dirty: boolean;
  closed: boolean;
}

interface RouteEntry {
  record: RemoteHostRecord;
  store: FileHostClientStore | null;
  storeError: string | null;
  client: HostClient | null;
  offEvents: (() => void) | null;
  sessions: Map<string, SessionView>;
  registering: Promise<string> | null;
  lastState: string | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

export function createHostConnections(deps: HostConnectionsDeps): HostConnections {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? randomUUID;
  const setTimer = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const snapshotDelayMs = deps.snapshotDelayMs ?? 100;
  const readyTimeoutMs = deps.readyTimeoutMs ?? HOST_READY_TIMEOUT_MS;
  const entries = new Map<string, RouteEntry>();
  let shutDown = false;

  // -------------------------------------------------------------------------
  // Routes, stores and clients
  // -------------------------------------------------------------------------

  function recordOf(routeId: string): RemoteHostRecord {
    const record = deps.hostList.list().find((r) => r.routeId === routeId);
    if (!record) throw new HostConnectionsError('unknownHost', 'That remote host is not configured.');
    return record;
  }

  function entryOf(routeId: string): RouteEntry {
    if (shutDown) throw new HostConnectionsError('shutDown', 'Nimbalyst is quitting.');
    const record = recordOf(routeId);
    let entry = entries.get(routeId);
    if (!entry) {
      entry = { record, store: null, storeError: null, client: null, offEvents: null, sessions: new Map(), registering: null, lastState: null };
      entries.set(routeId, entry);
    } else {
      entry.record = record;
    }
    return entry;
  }

  function routeDir(routeId: string): string {
    return path.join(deps.root, routeId);
  }

  /** The current host directory of a route, from `route.json`; `unbound` when there is none yet. */
  function currentHostDir(routeId: string): string {
    const file = path.join(routeDir(routeId), 'route.json');
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { current?: unknown };
      if (typeof parsed.current === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(parsed.current)) return path.join(routeDir(routeId), parsed.current);
    } catch { /* none yet */ }
    return path.join(routeDir(routeId), INITIAL_DIR);
  }

  function writeRouteFile(routeId: string, current: string): void {
    const dir = routeDir(routeId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'route.json');
    const temp = `${file}.tmp-${process.pid}`;
    writeFileSync(temp, JSON.stringify({ current }), { mode: 0o600 });
    renameSync(temp, file);
  }

  function ensureStore(entry: RouteEntry): FileHostClientStore {
    if (entry.store) return entry.store;
    const dir = currentHostDir(entry.record.routeId);
    const onReport = (report: FileStoreReport) => deps.log('remote-hosts:store-report', { routeId: entry.record.routeId, ...report });
    try {
      if (!existsSync(path.join(routeDir(entry.record.routeId), 'route.json'))) writeRouteFile(entry.record.routeId, INITIAL_DIR);
      entry.store = deps.openStore ? deps.openStore(dir, onReport) : createFileHostClientStore(dir, { ...deps.storeOptions, onReport });
      entry.storeError = null;
      return entry.store;
    } catch (error) {
      entry.storeError = error instanceof HostStoreLockedError
        ? 'Another Nimbalyst window or process is using this host\'s saved state. Quit it, then retry.'
        : `This host's saved state could not be opened: ${errorMessage(error)}`;
      deps.log('remote-hosts:store-unavailable', { routeId: entry.record.routeId, error: errorMessage(error) });
      throw new HostConnectionsError('storeUnavailable', entry.storeError);
    }
  }

  function ensureClient(entry: RouteEntry): HostClient {
    if (entry.client) return entry.client;
    const store = ensureStore(entry);
    const { record } = entry;
    const client = createHostClient({
      connect: deps.connectFor(record),
      store,
      client: deps.client,
      hostLabel: record.label,
      renders: { decisionKinds: DESKTOP_DECISION_KINDS },
      now,
      onStoreError: (error, write) => deps.log('remote-hosts:store-error', { routeId: record.routeId, op: write.op, id: write.id, error: error.message }),
    });
    entry.client = client;
    entry.offEvents = client.onEvent((event) => onClientEvent(entry, event));
    deps.log('remote-hosts:client-start', { routeId: record.routeId, alias: record.sshAlias });
    client.start();
    return client;
  }

  /** One verified read of an open store, or why it cannot be had. A store not opened yet reads as null. */
  type StoreRead = { ok: true; state: FileHostClientState | null } | { ok: false; error: Error };
  function readStoreSafe(store: FileHostClientStore | null): StoreRead {
    if (!store) return { ok: true, state: null };
    try {
      return { ok: true, state: store.readFile() };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error : new Error(String(error)) };
    }
  }

  /** A store error that means "cannot confirm what is saved", as the service's error; null for any other error. */
  function storeUnavailable(error: unknown, what: 'outbox' | 'binding'): HostConnectionsError | null {
    if (error instanceof HostConnectionsError) return null;
    if (!(error instanceof HostStoreUnverifiedWriteError || error instanceof HostStoreLockedError || error instanceof HostStoreClosedError)) return null;
    return new HostConnectionsError('storeUnavailable', what === 'outbox'
      ? `Could not read this host's outbox: ${errorMessage(error)}`
      : `Could not read which host this route is bound to: ${errorMessage(error)}`);
  }

  function viewOf(entry: RouteEntry | undefined, record: RemoteHostRecord, read: StoreRead = readStoreSafe(entry?.store ?? null)): HostView {
    const store = entry?.store ?? null;
    const live = entry?.client?.status();
    // The live connection's binding when ready (its write may have failed), else the stored one.
    const binding = live?.state === 'ready' ? live.binding : read.ok ? read.state?.binding ?? null : null;
    const status: HostView['status'] = entry?.storeError
      ? { state: 'storeUnavailable', message: entry.storeError }
      : entry?.client ? entry.client.status() : { state: 'stopped' };
    return {
      routeId: record.routeId,
      label: record.label,
      sshAlias: record.sshAlias,
      remoteFolder: record.remoteFolder,
      projectId: record.projectId ?? null,
      hostId: binding?.hostId ?? null,
      hostName: binding?.hostName ?? null,
      status,
      outbox: read.ok ? read.state?.outbox.length ?? 0 : null,
      ...(read.ok ? {} : { outboxError: errorMessage(read.error) }),
      storeReports: store ? [...store.reports] : [],
    };
  }

  function broadcast(entry: RouteEntry): void {
    try { deps.broadcastStatus(viewOf(entry, entry.record)); } catch (error) { deps.log('remote-hosts:broadcast-failed', { error: errorMessage(error) }); }
  }

  function onClientEvent(entry: RouteEntry, event: HostClientEvent): void {
    const routeId = entry.record.routeId;
    switch (event.type) {
      case 'status': {
        const st = event.status.state;
        if (st !== entry.lastState) {
          entry.lastState = st;
          const failure = 'lastFailure' in event.status ? event.status.lastFailure : undefined;
          deps.log('remote-hosts:status', { routeId, state: st, ...(failure ? { failure: failure.code } : {}) });
        }
        if (st === 'ready') {
          for (const view of entry.sessions.values()) view.fresh = false;
          if (!entry.record.projectId) void registerProject(entry).catch((error) => deps.log('remote-hosts:register-failed', { routeId, error: errorMessage(error) }));
        } else if (st === 'connecting') {
          for (const view of entry.sessions.values()) view.fresh = false;
        }
        broadcast(entry);
        for (const view of entry.sessions.values()) schedule(entry, view);
        return;
      }
      case 'hostRestarted': deps.log('remote-hosts:host-restarted', { routeId, bootId: event.bootId }); return;
      case 'epochChanged': deps.log('remote-hosts:epoch-changed', { routeId, epoch: event.epoch }); return;
      case 'outboxResolved':
      case 'outboxFailed':
      case 'outboxNeedsUser': {
        const name = event.type === 'outboxResolved' ? 'outbox-resolved' : event.type === 'outboxFailed' ? 'outbox-failed' : 'outbox-needs-user';
        deps.log(`remote-hosts:${name}`, { routeId, id: event.entry.id, op: event.entry.op, ...(event.type === 'outboxNeedsUser' ? { state: event.entry.state } : {}) });
        broadcast(entry);
        const sessionId = sessionIdOfEntry(event.entry);
        const view = sessionId ? entry.sessions.get(sessionId) : undefined;
        if (view) schedule(entry, view);
        return;
      }
      case 'transcript': {
        const view = entry.sessions.get(event.sessionId);
        if (!view) return;
        view.range = event.range;
        view.fresh = true;
        // A replaced range starts the projection over: nothing from the old one survives, nothing new is skipped.
        if (event.replaced) view.projection = null;
        schedule(entry, view);
        return;
      }
      case 'sessionState': {
        const view = entry.sessions.get(event.state.sessionId);
        if (!view) return;
        view.state = event.state;
        schedule(entry, view);
        return;
      }
      case 'paused': {
        const view = entry.sessions.get(event.sessionId);
        if (!view) return;
        view.paused = event.reason;
        deps.log('remote-hosts:session-paused', { routeId, sessionId: event.sessionId, reason: event.reason });
        schedule(entry, view);
        return;
      }
      case 'unavailable': {
        const view = entry.sessions.get(event.sessionId);
        if (!view) return;
        view.unavailable = event.reason;
        schedule(entry, view);
        return;
      }
    }
  }

  function sessionIdOfEntry(entry: OutboxEntry): string | null {
    const request = entry.request as { sessionId?: unknown };
    return typeof request.sessionId === 'string' ? request.sessionId : null;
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

  function registerProject(entry: RouteEntry): Promise<string> {
    if (entry.record.projectId) return Promise.resolve(entry.record.projectId);
    if (entry.registering) return entry.registering;
    const routeId = entry.record.routeId;
    const attempt = (async () => {
      await ready(entry);
      const result = await ensureClient(entry).request<HostRegisterProjectResult>({ type: 'registerProject', requestId: `${routeId}:project`, path: entry.record.remoteFolder });
      // Re-read: the record may have changed while this was out.
      const current = deps.hostList.list().find((r) => r.routeId === routeId);
      if (!current) throw new HostConnectionsError('unknownHost', 'That remote host was removed.');
      const updated = { ...current, projectId: result.projectId };
      deps.hostList.put(updated);
      entry.record = updated;
      deps.log('remote-hosts:project-registered', { routeId, projectId: result.projectId, created: result.created });
      broadcast(entry);
      return result.projectId;
    })();
    entry.registering = attempt;
    attempt.finally(() => { if (entry.registering === attempt) entry.registering = null; }).catch(() => {});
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

  /** The route whose current host is `hostId`, opening stores (not connections) as needed. */
  function resolveKey(sessionKey: string): { entry: RouteEntry; sessionId: string; hostId: string } {
    if (shutDown) throw new HostConnectionsError('shutDown', 'Nimbalyst is quitting.');
    const { hostId, sessionId } = parseHostSessionKey(sessionKey);
    for (const record of deps.hostList.list()) {
      const entry = entryOf(record.routeId);
      let binding: RouteBinding | null = null;
      try { binding = bindingOf(entry); } catch { continue; }
      if (binding?.hostId === hostId) return { entry, sessionId, hostId };
    }
    throw new HostConnectionsError('unknownSession', 'That remote host session is not on a configured host.');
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

  function providerOf(entry: RouteEntry, sessionId: string): string {
    // Display only: a store that cannot say falls back to the default provider.
    const read = readStoreSafe(entry.store);
    return (read.ok ? read.state?.sessions?.sessions.find((s) => s.sessionId === sessionId)?.provider : undefined) ?? 'claude-code';
  }

  /** Project the cached rows; only rows newer than the last pass are processed, unless the range was replaced. */
  async function project(entry: RouteEntry, view: SessionView): Promise<SessionData['messages']> {
    const range = view.range;
    if (!range || range.rows.length === 0) return [];
    let projection = view.projection;
    const first = range.rows[0].seq;
    // Rebuilt for a first pass, another epoch, a cursor that went back, rows
    // older than the projected span (they would be skipped), or a gap after it
    // (the old span is not this range's history any more). Front trimming
    // within the span, and rows past the cursor, extend it.
    if (!projection || projection.epoch !== range.epoch || range.cursor < projection.cursor || first < projection.from || first > projection.cursor + 1) {
      const rows: RawMessage[] = [];
      const provider = providerOf(entry, view.sessionId);
      const runtime = new TranscriptRuntime({ getMessages: async (_id, afterId) => rows.filter((row) => afterId === undefined || row.id > afterId) }, { cacheCap: 1 });
      projection = { runtime, rows, epoch: range.epoch, from: first, cursor: first - 1, provider };
      view.projection = projection;
    }
    for (const row of range.rows) {
      if (row.seq <= projection.cursor) continue;
      projection.rows.push({ id: row.seq, sessionId: view.key, source: row.source, direction: row.direction as RawMessage['direction'], content: row.content, createdAt: new Date(row.createdAt), ...(row.metadata ? { metadata: row.metadata } : {}), hidden: row.hidden });
      projection.cursor = row.seq;
    }
    // Rows older than the cached tail are not kept here either.
    if (projection.rows.length > range.rows.length) projection.rows.splice(0, projection.rows.findIndex((row) => row.id >= first));
    projection.from = Math.max(projection.from, first);
    return projection.runtime.getViewMessages(view.key, projection.provider);
  }

  async function publish(entry: RouteEntry, view: SessionView): Promise<void> {
    const messages = await project(entry, view);
    if (view.closed || view.watchers.size === 0) return;
    // One verified read for the whole snapshot.
    const read = readStoreSafe(entry.store);
    const hostView = viewOf(entry, entry.record, read);
    const connection = hostView.status;
    const summary = read.ok ? read.state?.sessions?.sessions.find((s) => s.sessionId === view.sessionId) : undefined;
    const binding = hostView.hostId ? { hostId: hostView.hostId } : null;
    const outbox = read.ok ? (read.state?.outbox ?? []).filter((e) => sessionIdOfEntry(e) === view.sessionId).map(outboxView) : null;
    const session: SessionData = {
      id: view.key,
      title: summary?.title || 'Remote session',
      provider: summary?.provider ?? 'claude-code',
      ...(summary?.model ? { model: summary.model } : {}),
      sessionType: 'session',
      mode: 'agent',
      workspacePath: `${entry.record.label}:${entry.record.remoteFolder}`,
      createdAt: summary?.createdAt ?? 0,
      updatedAt: summary?.updatedAt ?? 0,
      messages,
      metadata: { remoteHostRouteId: entry.record.routeId, remoteHostId: binding?.hostId ?? null },
    };
    const range = view.range;
    const snapshot: HostSessionSnapshot = {
      session,
      connected: connection.state === 'ready',
      hostOnline: connection.state === 'ready',
      syncing: connection.state === 'connecting',
      executing: view.state?.status === 'running',
      queuedPrompts: (view.state?.queue ?? []).map((q) => ({ id: q.promptId, prompt: '', timestamp: q.queuedAt })),
      ...(view.unavailable ? { error: `The host does not have this session (${view.unavailable}).` } : connection.state !== 'ready' ? { error: statusMessage(connection, entry.record.label) } : {}),
      host: {
        routeId: entry.record.routeId,
        hostId: binding?.hostId ?? '',
        sessionId: view.sessionId,
        connection,
        epoch: range?.epoch ?? null,
        rows: range?.rows ?? [],
        tailSeq: range?.tailSeq ?? 0,
        cursor: range?.cursor ?? 0,
        state: view.state,
        cached: !view.fresh,
        ...(view.paused ? { paused: view.paused } : {}),
        ...(view.unavailable ? { unavailable: view.unavailable } : {}),
        outbox,
        ...(read.ok ? {} : { outboxError: errorMessage(read.error) }),
      },
    };
    for (const [watcherKey, listener] of [...view.watchers.entries()]) {
      // A listener before this one may have shut the service down, removed
      // the host, or ended this watcher: those that are gone get nothing.
      if (shutDown || view.closed || view.watchers.get(watcherKey) !== listener) continue;
      try { listener(snapshot); } catch (error) { deps.log('remote-hosts:watcher-threw', { error: errorMessage(error) }); }
    }
  }

  function outboxView(entry: OutboxEntry): HostOutboxView {
    return {
      id: entry.id,
      op: entry.op,
      state: entry.state,
      sessionId: sessionIdOfEntry(entry),
      ...(entry.message ? { message: entry.message } : {}),
      ...(entry.refusal ? { refusal: entry.refusal } : {}),
      createdAt: entry.createdAt,
    };
  }

  // -------------------------------------------------------------------------
  // Outcomes
  // -------------------------------------------------------------------------

  async function outcome<T>(id: string, run: () => Promise<T>): Promise<HostRequestOutcome<T>> {
    try {
      // A throw from the call itself is an outcome too.
      return { ok: true, id, result: await Promise.resolve().then(run) };
    } catch (error) {
      if (error instanceof HostOutboxUnconfirmedError) return { ok: false, id, state: error.state, message: error.message, ...(error.refusal ? { refusal: error.refusal } : {}) };
      if (error instanceof HostStoreWriteError) return { ok: false, id, state: error.disposition, message: error.message };
      if (error instanceof HostOutboxFullError) return { ok: false, id, state: 'outboxFull', message: error.message };
      if (error instanceof HostConnectionLostError) return { ok: false, id, state: 'closed', message: 'Nimbalyst closed this connection. The request is kept and checked on the next launch.' };
      if (error instanceof HostRequestError) return { ok: false, id, state: 'failed', message: error.message, refusal: error.error };
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Public surface
  // -------------------------------------------------------------------------

  return {
    async add(input) {
      if (shutDown) throw new HostConnectionsError('shutDown', 'Nimbalyst is quitting.');
      const sshAlias = typeof input.sshAlias === 'string' ? input.sshAlias.trim() : '';
      const remoteFolder = typeof input.remoteFolder === 'string' ? input.remoteFolder.trim() : '';
      if (!sshAlias) throw new HostConnectionsError('invalidInput', 'Enter the SSH host name.');
      if (!remoteFolder || /[\u0000-\u001f\u007f]/.test(remoteFolder)) throw new HostConnectionsError('invalidInput', 'Enter the folder on that machine.');
      deps.validateAlias?.(sshAlias);
      const record: RemoteHostRecord = {
        routeId: `rh_${newId()}`,
        label: (typeof input.label === 'string' && input.label.trim()) || sshAlias,
        sshAlias,
        remoteFolder,
        ...(input.remoteCommand?.length ? { remoteCommand: [...input.remoteCommand] } : {}),
        ...(input.remoteStateDir ? { remoteStateDir: input.remoteStateDir } : {}),
        createdAt: now(),
      };
      deps.hostList.put(record);
      deps.log('remote-hosts:added', { routeId: record.routeId, alias: sshAlias });
      const entry = entryOf(record.routeId);
      try {
        await registerProject(entry);
        return viewOf(entry, entry.record);
      } catch (error) {
        // Kept: the host is added, and registration runs again when it connects.
        return { ...viewOf(entry, entry.record), error: errorMessage(error) };
      }
    },

    list() {
      return deps.hostList.list().map((record) => viewOf(entries.get(record.routeId), record));
    },

    status(routeId) {
      const record = recordOf(routeId);
      return viewOf(entries.get(routeId), record);
    },

    async remove(routeId) {
      const record = recordOf(routeId);
      const entry = entries.get(routeId);
      if (entry) {
        for (const view of entry.sessions.values()) { view.closed = true; if (view.timer !== null) clearTimer(view.timer); }
        entry.sessions.clear();
        try {
          entry.offEvents?.();
          entry.client?.close();
          entry.store?.close();
        } finally {
          // A close that throws still leaves no closed entry cached for the route.
          entries.delete(routeId);
        }
      }
      // Each host directory is opened first (claimed, and the same keeping
      // and reporting of interrupted or unreadable files an open does), then
      // its cached tails go. A directory goes only when nothing the person
      // typed is in it; otherwise client.json and recovered/ stay.
      let keptUnsent = 0;
      let keptRecovered = 0;
      const dir = routeDir(routeId);
      const onReport = (report: FileStoreReport) => deps.log('remote-hosts:store-report', { routeId, ...report });
      if (existsSync(dir)) {
        for (const name of readdirSync(dir)) {
          const hostDir = path.join(dir, name);
          if (name === 'route.json' || name.startsWith('route.json.') || !statSync(hostDir).isDirectory()) continue;
          try {
            const result = removeHostStore(hostDir, { ...deps.storeOptions, onReport });
            keptUnsent += result.keptUnsent;
            keptRecovered += result.keptRecovered;
          } catch (error) {
            deps.log('remote-hosts:remove-failed', { routeId, dir: name, error: errorMessage(error) });
            // The host stays configured, so the removal can be tried again.
            throw new HostConnectionsError('storeUnavailable', error instanceof HostStoreLockedError
              ? 'Another Nimbalyst window or process is using this host\'s saved state. Quit it, then remove the host again.'
              : `This host's saved state could not be removed: ${errorMessage(error)}`);
          }
        }
      }
      deps.hostList.remove(routeId);
      if (existsSync(dir) && readdirSync(dir).every((name) => name === 'route.json' || name.startsWith('route.json.'))) rmSync(dir, { recursive: true, force: true });
      deps.log('remote-hosts:removed', { routeId, alias: record.sshAlias, keptUnsent, keptRecovered });
      return { removed: true, keptUnsent, keptRecovered };
    },

    retry(routeId) {
      const entry = entryOf(routeId);
      if (entry.storeError) { entry.storeError = null; entry.store = null; }
      const client = ensureClient(entry);
      client.retry();
      return viewOf(entry, entry.record);
    },

    async listSessions(routeId) {
      const entry = entryOf(routeId);
      const store = ensureStore(entry);
      const fromCache = (error?: unknown) => {
        const read = readStoreSafe(store);
        const binding = read.ok ? read.state?.binding ?? null : null;
        const cached = read.ok ? read.state?.sessions ?? null : null;
        const why = error ?? (read.ok ? undefined : read.error);
        return {
          sessions: binding && cached ? cached.sessions.map((s) => ({ ...s, sessionKey: hostSessionKey(binding.hostId, s.sessionId), routeId, hostId: binding.hostId })) : [],
          cached: true,
          ...(why !== undefined ? { error: errorMessage(why) } : {}),
        };
      };
      try {
        const projectId = await registerProject(entry);
        const binding = await ready(entry);
        const result = await ensureClient(entry).request<HostListSessionsResult>({ type: 'listSessions', projectId });
        try { store.setSessionList({ sessions: result.sessions, fetchedAt: now() }); } catch (error) { deps.log('remote-hosts:store-error', { routeId, op: 'setSessionList', error: errorMessage(error) }); }
        return { sessions: result.sessions.map((s) => ({ ...s, sessionKey: hostSessionKey(binding.hostId, s.sessionId), routeId, hostId: binding.hostId })), cached: false };
      } catch (error) {
        if (error instanceof HostConnectionsError && (error.code === 'shutDown' || error.code === 'unknownHost')) throw error;
        return fromCache(error);
      }
    },

    async createSession(routeId, input) {
      const entry = entryOf(routeId);
      const projectId = entry.record.projectId ?? await registerProject(entry);
      const client = ensureClient(entry);
      let binding: RouteBinding | null;
      try {
        binding = bindingOf(entry);
      } catch (error) {
        throw storeUnavailable(error, 'binding') ?? error;
      }
      if (!binding) throw new HostConnectionsError('notReady', `${entry.record.label} has not been reached yet.`);
      const result = await client.createSession({ projectId, ...input });
      return { ...result, sessionKey: hostSessionKey(binding.hostId, result.sessionId) };
    },

    watch(sessionKey, watcherKey, listener) {
      const { entry, sessionId } = resolveKey(sessionKey);
      const client = ensureClient(entry);
      let view = entry.sessions.get(sessionId);
      if (!view) {
        view = { sessionId, key: sessionKey, watchers: new Map(), range: client.range(sessionId), state: null, fresh: false, projection: null, timer: null, publishing: null, dirty: false, closed: false };
        entry.sessions.set(sessionId, view);
      }
      const current = view;
      const first = current.watchers.size === 0;
      current.watchers.set(watcherKey, listener);
      if (first || current.paused || current.unavailable) {
        current.paused = undefined;
        current.unavailable = undefined;
        client.openSession(sessionId);
        deps.log('remote-hosts:session-open', { routeId: entry.record.routeId, sessionId });
      }
      schedule(entry, current);
      return () => {
        if (current.watchers.get(watcherKey) !== listener) return;
        current.watchers.delete(watcherKey);
        if (current.watchers.size > 0 || entry.sessions.get(sessionId) !== current) return;
        current.closed = true;
        if (current.timer !== null) { clearTimer(current.timer); current.timer = null; }
        entry.sessions.delete(sessionId);
        if (entry.client === client) client.closeSession(sessionId);
        deps.log('remote-hosts:session-close', { routeId: entry.record.routeId, sessionId });
      };
    },

    async submitPrompt(sessionKey, input) {
      const { entry, sessionId } = resolveKey(sessionKey);
      const client = ensureClient(entry);
      if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 100_000) throw new HostConnectionsError('invalidInput', 'Enter a prompt of at most 100,000 characters.');
      const promptId = input.promptId ?? newId();
      return outcome(promptId, () => client.submitPrompt({ sessionId, text: input.text, promptId, ...(input.options ? { options: input.options } : {}) }));
    },

    async answerDecision(sessionKey, input) {
      const { entry, sessionId } = resolveKey(sessionKey);
      const client = ensureClient(entry);
      return client.answerDecision({ sessionId, decisionId: input.decisionId, answer: input.answer, answerId: input.answerId ?? newId() });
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
      deps.log('remote-hosts:stop', { routeId: entry.record.routeId, sessionId, promptId, stopped: result.stopped });
      return result;
    },

    async loadOlder(sessionKey, beforeSeq) {
      const { entry, sessionId } = resolveKey(sessionKey);
      if (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1) throw new HostConnectionsError('invalidInput', 'beforeSeq must be a positive row number.');
      await ready(entry);
      return ensureClient(entry).loadOlder(sessionId, beforeSeq);
    },

    async sendAgain(routeId, id) {
      const entry = entryOf(routeId);
      await ready(entry);
      return outcome(id, () => ensureClient(entry).sendAgain(id));
    },

    async checkStatus(routeId, id) {
      const entry = entryOf(routeId);
      await ready(entry);
      return outcome(id, () => ensureClient(entry).checkStatus(id));
    },

    outbox(routeId) {
      const entry = entryOf(routeId);
      try {
        return ensureStore(entry).read().outbox.map(outboxView);
      } catch (error) {
        // Never an empty list for "cannot say": the person would take it as not saved.
        throw storeUnavailable(error, 'outbox') ?? error;
      }
    },

    startAtLaunch() {
      if (shutDown) return;
      for (const record of deps.hostList.list()) {
        if (!hostStoreHasOutbox(currentHostDir(record.routeId))) continue;
        try {
          ensureClient(entryOf(record.routeId));
          deps.log('remote-hosts:launch-start', { routeId: record.routeId, reason: 'outbox' });
        } catch (error) {
          deps.log('remote-hosts:launch-failed', { routeId: record.routeId, error: errorMessage(error) });
        }
      }
    },

    async shutdown() {
      if (shutDown) return;
      shutDown = true;
      for (const entry of entries.values()) {
        for (const view of entry.sessions.values()) { view.closed = true; if (view.timer !== null) clearTimer(view.timer); }
        entry.sessions.clear();
        // Closing ends a connect attempt (its signal stops ssh) and the pipe.
        try { entry.client?.close(); } catch (error) { deps.log('remote-hosts:close-failed', { error: errorMessage(error) }); }
        entry.offEvents?.();
        try { entry.store?.close(); } catch (error) { deps.log('remote-hosts:store-close-failed', { error: errorMessage(error) }); }
      }
      deps.log('remote-hosts:shutdown', { routes: entries.size });
      entries.clear();
    },
  };
}
