/**
 * The ways to one host under its one client: ssh, and Nimbalyst sync beside or
 * instead of it. The client is given one `connect`, so its store, its outbox
 * and what it has open are the same whichever way carries them.
 *
 * ssh is used whenever it works. With no way through sync a connect is ssh's
 * own, as it was before there was another. With one:
 *
 * - ssh is tried first. Sync is tried when ssh fails, or once ssh has had
 *   `SSH_HEAD_START_MS` and not said how it went; whichever answers is used.
 * - While sync carries the client, ssh is tried again on a schedule, and when
 *   it answers, the client moves to it at a moment with no request out.
 * - A way that failed for a reason only a person can mend (a refused login) is
 *   not tried again by itself; the other one still is.
 * - When neither answers the client is told what ssh said, as it was before.
 *
 * No Electron import.
 */

import { createIdleCloser } from '@nimbalyst/runtime/sync/hostSession/idleClose';
import { HostRouteError, type HostPipe, type HostRouteFailure } from '@nimbalyst/runtime/sync/hostSession/pipe';
import type { RelayClientTransport } from '@nimbalyst/runtime/sync/hostSession/relay/clientTransport';
import { syncFailureWords } from '../../../shared/remoteHostSentences';
import type { HostWay, HostWayFailure, HostWays } from '../../../shared/remoteHostSync';

/** How long ssh is waited for before sync is tried beside it. */
export const SSH_HEAD_START_MS = 5_000;
/** Between two attempts of ssh while sync is in use: the first, and the longest it grows to. */
export const SSH_RETRY_MIN_MS = 60_000;
export const SSH_RETRY_MAX_MS = 10 * 60_000;
/** After ssh waits for a person and sync failed for a reason that passes. */
export const SYNC_RETRY_MS = 60_000;

/** A host's way through sync, as its owner hands it out. */
export interface SyncRoute extends RelayClientTransport {
  /** The client is reached another way: nothing has to be kept open for this one. */
  idle?(): void;
}

export interface HostRoutesOptions {
  /** The host's name on this computer. */
  label: string;
  /** Null for a host with no ssh. */
  ssh: ((signal?: AbortSignal) => Promise<HostPipe>) | null;
  /** The way through sync, when it may be used now. Asked at each connect. */
  sync(): SyncRoute | null;
  /** For a host with no ssh, why it cannot be reached while `sync` gives nothing. */
  noWay(): HostRouteError;
  /** The client should try now, though its schedule says wait or has stopped. */
  wake(): void;
  /** Which way is in use, or how one is doing, changed. */
  onChange(): void;
  now(): number;
  setTimer(cb: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  log(event: string, data?: Record<string, unknown>): void;
}

export interface HostRoutes {
  connect(signal?: AbortSignal): Promise<HostPipe>;
  ways(): HostWays;
  /** A person asked: whatever waits for one is tried again. The client is told by the caller. */
  retry(): void;
  /** The network may be back. */
  nudge(): void;
  setActive(active: boolean): void;
  /** The way through sync says that something changed for it. */
  syncWoke(): void;
  /** `sync` may answer differently now. */
  syncChanged(): void;
  close(): void;
}

interface SshAttempt {
  settled: Promise<{ pipe: HostPipe } | { error: unknown }>;
  abort(): void;
  /** A connect waits for it. When none does, what it brings takes over from sync. */
  awaited: boolean;
}

export function failureOf(error: unknown): HostWayFailure {
  const { failure } = (error ?? {}) as { failure?: { code?: unknown; message?: unknown; action?: unknown; transient?: unknown; refusal?: unknown } };
  if (failure && typeof failure.code === 'string' && typeof failure.message === 'string') {
    return {
      code: failure.code, message: failure.message, transient: failure.transient !== false,
      ...(typeof failure.action === 'string' ? { action: failure.action } : {}),
      ...(typeof failure.refusal === 'string' ? { refusal: failure.refusal } : {}),
    };
  }
  return { code: 'connectFailed', message: error instanceof Error ? error.message : String(error), transient: true };
}

export function createHostRoutes(options: HostRoutesOptions): HostRoutes {
  const { log } = options;
  let closed = false;
  let active = false;
  let inUse: 'ssh' | 'sync' | null = null;
  let endCurrent: (() => void) | null = null;
  let closer = createIdleCloser();
  let attempt: SshAttempt | null = null;
  /** An ssh connection waiting for the client to come over. */
  let next: HostPipe | null = null;
  let retryTimer: unknown = null;
  let retryDelay = SSH_RETRY_MIN_MS;
  let syncTimer: unknown = null;
  const failed: Record<'ssh' | 'sync', { since: number; error: unknown; failure: HostWayFailure } | null> = { ssh: null, sync: null };
  /** Waits for a person, or for the route itself to say that something changed. */
  const held = { ssh: false, sync: false };

  /** There is a way beside ssh. Without one the client's own status says everything, as it always did. */
  let beside = false;
  const changed = () => { if (!closed && beside) options.onChange(); };
  const syncNow = () => {
    const sync = options.sync();
    beside = sync !== null || !options.ssh;
    return sync;
  };

  function noteFailure(way: 'ssh' | 'sync', error: unknown): void {
    const failure = failureOf(error);
    failed[way] = { since: failed[way]?.since ?? options.now(), error, failure };
    held[way] = !failure.transient;
    log('remote-hosts:way-failed', { way, failure: failure.code, held: held[way] });
    changed();
  }

  // -------------------------------------------------------------------------
  // ssh
  // -------------------------------------------------------------------------

  /** The attempt that runs, or a new one. One at a time, whoever wants it. */
  function startSsh(): SshAttempt {
    if (attempt) return attempt;
    stopRetry();
    const abort = new AbortController();
    let asked: Promise<HostPipe>;
    try { asked = options.ssh!(abort.signal); } catch (error) { asked = Promise.reject(error); }
    const mine: SshAttempt = {
      awaited: false,
      abort: () => abort.abort(),
      settled: asked.then(
        (pipe) => {
          if (attempt === mine) attempt = null;
          if (closed || abort.signal.aborted) { pipe.close({ code: 'closed' }); return { error: new Error('Given up.') }; }
          if (!mine.awaited) takeOver(pipe);
          return { pipe };
        },
        (error: unknown) => {
          if (attempt === mine) attempt = null;
          // One that was given up says nothing about ssh.
          if (!abort.signal.aborted && !closed) {
            noteFailure('ssh', error);
            if (!mine.awaited) retryLater();
          }
          return { error };
        },
      ),
    };
    attempt = mine;
    return mine;
  }

  function stopRetry(): void {
    if (retryTimer !== null) { options.clearTimer(retryTimer); retryTimer = null; }
  }

  function retryLater(): void {
    stopRetry();
    if (closed || !options.ssh || inUse !== 'sync' || held.ssh || attempt || next) return;
    retryTimer = options.setTimer(() => { retryTimer = null; retryDelay = Math.min(retryDelay * 2, SSH_RETRY_MAX_MS); startSsh(); }, retryDelay);
  }

  /** ssh answered while sync is in use, or while nothing is. */
  function takeOver(pipe: HostPipe): void {
    next = pipe;
    failed.ssh = null;
    pipe.onClose(() => {
      if (next !== pipe) return;
      next = null;
      closer.cancel();
      retryLater();
    });
    log('remote-hosts:way-back', { way: 'ssh' });
    if (inUse === 'sync') closer.due(); else options.wake();
  }

  // -------------------------------------------------------------------------
  // One connection
  // -------------------------------------------------------------------------

  function adopt(way: 'ssh' | 'sync', pipe: HostPipe, sync: SyncRoute | null): HostPipe {
    inUse = way;
    failed[way] = null;
    held[way] = false;
    if (syncTimer !== null) { options.clearTimer(syncTimer); syncTimer = null; }
    closer = createIdleCloser();
    const end = () => pipe.close({ code: 'closed', failure: { code: 'connectionDropped', message: 'The connection moved to another way to the host.', action: 'Nimbalyst reconnects and catches up by itself.', transient: true } });
    endCurrent = end;
    pipe.onClose(() => {
      if (endCurrent !== end) return;
      endCurrent = null;
      inUse = null;
      stopRetry();
      changed();
    });
    if (way === 'ssh') { stopRetry(); sync?.idle?.(); } else {
      sync!.setActive(active);
      retryDelay = SSH_RETRY_MIN_MS;
      retryLater();
    }
    log('remote-hosts:way-in-use', { way });
    changed();
    // Only a connection through sync is ever moved off.
    return way === 'ssh' ? pipe : closer.watch(pipe, end);
  }

  async function viaSsh(signal: AbortSignal | undefined): Promise<{ pipe: HostPipe } | { error: unknown }> {
    const mine = startSsh();
    mine.awaited = true;
    const giveUp = () => mine.abort();
    if (signal?.aborted) giveUp(); else signal?.addEventListener('abort', giveUp, { once: true });
    try { return await mine.settled; } finally { signal?.removeEventListener('abort', giveUp); }
  }

  async function connect(signal?: AbortSignal): Promise<HostPipe> {
    const waiting = next;
    next = null;
    if (waiting && !waiting.closed) return adopt('ssh', waiting, syncNow());
    const sync = syncNow();
    if (!sync) {
      if (!options.ssh) throw options.noWay();
      // Every attempt the client makes is one of ssh's, as if there were no other way.
      const result = await viaSsh(signal);
      if ('error' in result) throw result.error;
      return adopt('ssh', result.pipe, null);
    }
    if (!options.ssh) return adopt('sync', await viaSync(sync, signal), sync);
    return either(sync, signal);
  }

  async function viaSync(sync: SyncRoute, signal: AbortSignal | undefined): Promise<HostPipe> {
    try {
      return inPageWords(await sync.connect(signal));
    } catch (error) {
      // The transport's own sentences are not for a person: the client publishes what it is given.
      const { failure } = error as { failure?: HostRouteFailure };
      const worded = error instanceof HostRouteError && failure ? new HostRouteError({ ...failure, ...syncFailureWords(failure.code, options.label, failure.refusal) }) : error;
      if (!signal?.aborted && !closed) noteFailure('sync', worded);
      throw worded;
    }
  }

  function inPageWords(pipe: HostPipe): HostPipe {
    return {
      get closed() { return pipe.closed; },
      send: pipe.send,
      onFrame: pipe.onFrame,
      onClose: (cb) => pipe.onClose((reason) => cb(reason.failure ? { ...reason, failure: { ...reason.failure, ...syncFailureWords(reason.failure.code, options.label) } } : reason)),
      close: pipe.close,
    };
  }

  async function either(sync: SyncRoute, signal: AbortSignal | undefined): Promise<HostPipe> {
    const ssh = held.ssh ? null : startSsh();
    const stopSync = new AbortController();
    const giveUp = () => { ssh?.abort(); stopSync.abort(); };
    if (signal?.aborted) giveUp(); else signal?.addEventListener('abort', giveUp, { once: true });
    if (ssh) ssh.awaited = true;
    try {
      let first: { pipe: HostPipe } | { error: unknown } | null = null;
      if (ssh) {
        let timer: unknown = null;
        const headStart = new Promise<null>((resolve) => { timer = options.setTimer(() => resolve(null), SSH_HEAD_START_MS); });
        first = await Promise.race([ssh.settled, headStart]);
        options.clearTimer(timer);
        if (first && 'pipe' in first) return adopt('ssh', first.pipe, sync);
        if (signal?.aborted || closed) throw new Error('Given up.');
        // ssh reached the machine and no host runs there, so none is connected anywhere else either.
        if (first && failureOf(first.error).code === 'hostNotRunning') throw first.error;
      }
      if (held.sync) throw await bothFailed(ssh);
      const throughSync = viaSync(sync, stopSync.signal).then((pipe) => ({ way: 'sync' as const, pipe }), () => null);
      const throughSsh = ssh && !first ? ssh.settled.then((result) => ('pipe' in result ? { way: 'ssh' as const, pipe: result.pipe } : null)) : Promise.resolve(null);
      const winner = await Promise.race([throughSync, throughSsh]).then(async (one) => one ?? (await throughSync) ?? (await throughSsh));
      if (!winner) {
        if (signal?.aborted || closed) throw new Error('Given up.');
        throw await bothFailed(ssh);
      }
      if (winner.way === 'ssh') {
        stopSync.abort();
        void throughSync.then((late) => late?.pipe.close({ code: 'closed' }));
      } else if (ssh && attempt === ssh) {
        // What it still brings takes over; the client no longer waits for it.
        ssh.awaited = false;
      } else if (ssh) {
        // It answered in the same moment, after sync did.
        void ssh.settled.then((late) => { if ('pipe' in late && !late.pipe.closed) takeOver(late.pipe); });
      }
      if (signal?.aborted || closed) { if (ssh) ssh.awaited = true; winner.pipe.close({ code: 'closed' }); throw new Error('Given up.'); }
      return adopt(winner.way, winner.pipe, sync);
    } finally {
      signal?.removeEventListener('abort', giveUp);
    }
  }

  /** What the client is told: ssh's own failure, so that a host which neither way reaches reads as it did with ssh alone. */
  async function bothFailed(ssh: SshAttempt | null): Promise<unknown> {
    if (ssh) await ssh.settled;
    // The client stops for a reason a person has to mend. Sync may only need time.
    if (held.ssh && !held.sync && syncTimer === null) syncTimer = options.setTimer(() => { syncTimer = null; options.wake(); }, SYNC_RETRY_MS);
    return failed.ssh?.error ?? failed.sync?.error ?? new Error('No way to the host answered.');
  }

  const wayOf = (way: 'ssh' | 'sync'): HostWay => {
    if (inUse === way) return { state: 'inUse' };
    const failure = failed[way];
    if (failure) return { state: 'failed', since: failure.since, failure: failure.failure, ...(held[way] ? { waitsForPerson: true as const } : {}) };
    return { state: way === 'ssh' && attempt ? 'trying' : 'idle' };
  };

  return {
    connect,
    ways: () => ({ inUse, ssh: options.ssh ? wayOf('ssh') : null, sync: wayOf('sync') }),
    retry() {
      held.ssh = false;
      held.sync = false;
      if (inUse === 'sync' && options.ssh && !next) { retryDelay = SSH_RETRY_MIN_MS; startSsh(); changed(); }
    },
    nudge() {
      if (inUse === 'sync' && options.ssh && !next && !held.ssh) { retryDelay = SSH_RETRY_MIN_MS; startSsh(); }
    },
    setActive(value) {
      active = value;
      if (inUse === 'sync') options.sync()?.setActive(value);
    },
    syncWoke() {
      held.sync = false;
      if (inUse === null) options.wake();
    },
    syncChanged() {
      const usable = syncNow() !== null;
      held.sync = false;
      failed.sync = null;
      if (!usable && inUse === 'sync') endCurrent?.();
      else if (usable && inUse === null) options.wake();
      if (!closed) options.onChange();
    },
    close() {
      closed = true;
      stopRetry();
      if (syncTimer !== null) options.clearTimer(syncTimer);
      attempt?.abort();
      next?.close({ code: 'closed' });
      next = null;
    },
  };
}
