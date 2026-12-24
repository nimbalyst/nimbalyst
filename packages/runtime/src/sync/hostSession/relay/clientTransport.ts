/**
 * How a client reaches one host through the relay: the `connect` that
 * `createHostClient` is given, and the few things around it that a route over
 * ssh has no need of.
 *
 * Several sockets may claim to be the host: a stale one the service has not
 * dropped yet, or a second machine running from a copy of the host's files.
 * They are tried newest first, 5 seconds each. When one answers and there are
 * others, every one is asked who it is before anything that changes the host
 * is sent, and one is kept. A prompt never goes to one and then to another.
 *
 * The key a client expects is the one in its own record of the host. What the
 * roster states about a host is only used to find it.
 */

import {
  HOST_PROTOCOL_MAX,
  HOST_PROTOCOL_MIN,
  RELAY_CLIENT_HANDSHAKES_PER_ENDPOINT,
  RELAY_CLIENT_HANDSHAKE_WINDOW_MS,
  RELAY_CLOSE_REASON_NORMAL,
  RELAY_CLOSE_REASON_REKEY,
  RELAY_COULD_NOT_VERIFY_MS,
  RELAY_COULD_NOT_VERIFY_RETRY_MS,
  RELAY_HANDSHAKE_WAIT_MS,
  type HostFrame,
  type HostHelloResult,
  type RelayPeer,
} from '@nimbalyst/collab-protocol';

import { createHostClient, type HostClient, type HostClientOptions, type HostClientStore } from '../hostClient';
import { HostRouteError, openClientLinePipe, type HostPipe, type HostRouteFailure, type HostRouteFailureCode, type PipeCloseReason } from '../pipe';
import { createDeadline } from './clock';
import { describeEnd, withCloseReason } from './closeReasons';
import { attemptRelayPipe, type RelayAttemptResult } from './connect';
import type { RelayDevice } from './device';
import { decodeRelayPublicKey, type RelayKeyPair } from './keys';
import type { RelayLink } from './link';
import { RELAY_CONNECT_SOCKET_WAIT_MS, RELAY_PROBE_HELLO_MS, RELAY_ROSTER_WAKE_MIN_MS } from './policy';
import type { RekeyLimits, RelayPipeEnd, RelayRecordPipe } from './recordPipe';

/** What a client keeps about a host it can reach through the relay. */
export interface RelayHostRecord {
  /** The service both are signed in to. */
  origin: string;
  /** The host's X25519 public key, base64url. */
  noiseKey: string;
  /** A headless host is found by its key id, a desktop by its device id. */
  find: { keyId: string } | { device: string };
  label: string;
}

/** A name for the origin rule: a person's sign-in goes to these and nowhere else. */
export function assertRelayOrigin(origin: string, allowed: string): void {
  let same = false;
  try { same = new URL(origin).origin === new URL(allowed).origin && new URL(origin).origin !== 'null'; } catch { /* not an address */ }
  if (!same) throw routeError('invalidRoute', 'This host uses another relay server.', 'This version of Nimbalyst connects only through its own relay.', false);
}

function routeError(code: HostRouteFailureCode, message: string, action: string, transient: boolean): HostRouteError {
  return new HostRouteError({ code, message, action, transient });
}

export interface RelayClientTransportOptions {
  /** Started and stopped by its owner. */
  relay: RelayDevice;
  identity: RelayKeyPair;
  host: RelayHostRecord;
  /** The built-in origin, or a developer override set outside the app's data. */
  allowedOrigin: string;
  /** This device, as the host and its other devices are shown it. */
  name: string;
  kind: 'desktop' | 'mobile';
  /**
   * The `hello` the client will send, without its `reqId`. Several candidates
   * are asked with the same one, and the kept one's answer is what the client
   * gets, since a host takes one `hello` on a pipe.
   */
  hello: Record<string, unknown> & { type: 'hello' };
  /** The boot id this device last saw of the host. Tells two live machines apart. */
  storedBootId(): string | null;
  /**
   * Two live machines answered as this host, with the same key and different
   * boots: one runs from a copy of the other's files. Called on every connect
   * that finds it. `candidates` counts those that answered. `kept`: the one
   * this device knew was among them and is used. When it is false the connect
   * also fails, as `hostDuplicated`.
   */
  onHostDuplicated?(info: { candidates: number; kept: boolean }): void;
  /** The client should try again now, though its own schedule says wait or has stopped. */
  onWake(): void;
  /** Lowered only by tests. */
  limits?: Partial<RekeyLimits>;
  log?: (event: string, fields?: Record<string, unknown>) => void;
}

export interface RelayClientTransport {
  connect(signal?: AbortSignal): Promise<HostPipe>;
  /** Whether a session is open: sets how often an otherwise silent pipe is pinged. */
  setActive(active: boolean): void;
  /** Whether the host has a socket in the room now. Says nothing about whether it will answer. */
  present(): boolean;
  close(): void;
}

type Unopened = Exclude<RelayAttemptResult, { result: 'ok' | 'pending' }>;

interface OpenPipe {
  peer: RelayPeer;
  record: RelayRecordPipe;
  pipe: HostPipe;
}

const REFUSALS: Record<string, { message: string; action: string; transient: boolean }> = {
  notAllowed: { message: 'does not allow this device.', action: 'Add this device from one that already has access.', transient: false },
  denied: { message: 'did not allow this device.', action: 'Ask again from this device, or use a code.', transient: false },
  inviteInvalid: { message: 'did not accept the code.', action: 'Make a new code and use it within 5 minutes.', transient: false },
  unsupported: { message: 'uses a different version of the relay connection.', action: 'Update Nimbalyst on both computers.', transient: false },
  busy: { message: 'has too many connections right now.', action: 'Nimbalyst tries again by itself.', transient: true },
  shuttingDown: { message: 'is shutting down.', action: 'Nimbalyst reconnects when it is back.', transient: true },
};

export function createRelayClientTransport(options: RelayClientTransportOptions): RelayClientTransport {
  const { relay, host } = options;
  const { clock } = relay;
  const log = options.log ?? (() => {});
  /** When handshakes were started with each endpoint in the last minute. */
  const started = new Map<string, number[]>();
  /** Since when every candidate has failed to prove itself. */
  let failingSince: number | null = null;
  let active = false;
  let current: RelayRecordPipe | null = null;
  let closed = false;
  let lastWakeAt = -Infinity;
  const wake = createDeadline(clock, () => { lastWakeAt = clock.now(); options.onWake(); });
  /** After a failure nothing here can mend: tried again anyway, rarely. */
  const later = createDeadline(clock, () => options.onWake());

  function isCandidate(peer: RelayPeer): boolean {
    const { find } = host;
    if ('keyId' in find) return peer.auth === 'host' && peer.keyId === find.keyId;
    return peer.auth === 'user' && peer.device === find.device && peer.noiseKey !== undefined;
  }

  /** Newest first. */
  function candidates(link: RelayLink): RelayPeer[] {
    return link.peers().filter(isCandidate).sort((a, b) => b.connectedAt - a.connectedAt);
  }

  // A host that comes back is tried at once, however far the schedule has backed off.
  const offLink = relay.onLink((link) => {
    link.onRoster(({ joined }) => { if (joined && isCandidate(joined)) wakeSoon(); });
    if (candidates(link).length > 0) wakeSoon();
  });
  function wakeSoon(): void {
    if (closed || current || wake.running) return;
    wake.set(Math.max(clock.now(), lastWakeAt + RELAY_ROSTER_WAKE_MIN_MS));
  }

  /** The one place a handshake starts, so no path can pass the limit. */
  function mayStart(endpoint: string): boolean {
    for (const [id, times] of started) {
      const kept = times.filter((at) => clock.now() - at < RELAY_CLIENT_HANDSHAKE_WINDOW_MS);
      if (kept.length > 0) started.set(id, kept); else started.delete(id);
    }
    return (started.get(endpoint)?.length ?? 0) < RELAY_CLIENT_HANDSHAKES_PER_ENDPOINT;
  }

  function attempt(link: RelayLink, hostKey: Buffer, peer: RelayPeer, signal: AbortSignal | undefined, onRekeyDue: () => void): Promise<RelayAttemptResult> {
    started.set(peer.endpoint, [...(started.get(peer.endpoint) ?? []), clock.now()]);
    return attemptRelayPipe({
      link, device: relay.device, clock, identity: options.identity, peer, hostKey,
      name: options.name, kind: options.kind, onRekeyDue,
      failureFor: (end) => endFailure(host.label, end),
      ...(options.limits ? { limits: options.limits } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  /** Handshake and, if it opens, wait for the stream's first line. */
  async function open(link: RelayLink, hostKey: Buffer, peer: RelayPeer, signal: AbortSignal | undefined): Promise<OpenPipe | Unopened> {
    const rekey = createRekeyWatch();
    const result = await attempt(link, hostKey, peer, signal, rekey.due);
    if (result.result === 'pending') {
      // Nothing was asked that a person has to answer.
      result.waiting.close(RELAY_CLOSE_REASON_NORMAL);
      return { result: 'failed', why: 'notVerified' };
    }
    if (result.result !== 'ok') return result;
    const record = result.pipe;
    const aborted = () => record.close(RELAY_CLOSE_REASON_NORMAL);
    if (signal?.aborted) aborted(); else signal?.addEventListener('abort', aborted);
    try {
      const line = await openClientLinePipe(record.duplex, { routeName: host.label, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
      return { peer, record, pipe: rekey.watch(withCloseReason(line, record.setEndReason), record) };
    } finally {
      signal?.removeEventListener('abort', aborted);
    }
  }

  const isOpen = (value: Awaited<ReturnType<typeof open>>): value is OpenPipe => 'pipe' in value;

  async function connect(signal?: AbortSignal): Promise<HostPipe> {
    // Before anything else is touched: neither a socket nor a token for an origin a record happens to name.
    assertRelayOrigin(host.origin, options.allowedOrigin);
    const hostKey = decodeRelayPublicKey(host.noiseKey);
    if (!hostKey) throw routeError('invalidRoute', `What is saved for ${host.label} has no usable key.`, 'Remove the host and add it again.', false);
    later.clear();
    wake.clear();
    const link = await waitForLink(signal);
    const present = candidates(link);
    if (present.length === 0) {
      failingSince = null;
      throw routeError('hostOffline', `${host.label} is not connected to the relay.`, 'Nimbalyst connects when it is back.', true);
    }

    const attemptedAt = clock.now();
    const failed = new Map<string, Unopened>();
    /** The last pipe that opened and ended before it said anything. */
    let endedEarly: unknown = null;
    let first: OpenPipe | null = null;
    // Twice through: a second message that was lost is asked for once more, after the others had their turn.
    for (const round of [1, 2]) {
      for (const peer of present) {
        if (first) break;
        if (round === 2 && !isNoAnswer(failed.get(peer.endpoint))) continue;
        if (!link.peer(peer.endpoint) || !mayStart(peer.endpoint)) continue;
        const opened = await open(link, hostKey, peer, signal).catch((error: unknown): Unopened => {
          endedEarly = error;
          return { result: 'failed', why: 'gone' };
        });
        if (signal?.aborted) { if (isOpen(opened)) opened.pipe.close(); throw new Error('Given up.'); }
        if (isOpen(opened)) first = opened; else failed.set(peer.endpoint, opened);
      }
    }
    if (!first) throw endedEarly ?? failure(link, present, failed, attemptedAt);
    failingSince = null;

    // One that failed a moment ago is not asked again; it did not prove to be the host.
    const others = present.filter((peer) => peer !== first!.peer && !failed.has(peer.endpoint) && link.peer(peer.endpoint) && mayStart(peer.endpoint));
    const kept = others.length === 0 ? first : await compare(link, hostKey, first, others, signal);
    if (closed || signal?.aborted) { kept.pipe.close(); throw new Error('Given up.'); }
    if (kept.pipe.closed) throw routeError('connectionDropped', `The connection to ${host.label} ended.`, 'Nimbalyst reconnects and catches up by itself.', true);
    current = kept.record;
    kept.record.setActive(active);
    kept.pipe.onClose(() => { if (current === kept.record) current = null; });
    log('relay-connected', { endpoint: kept.peer.endpoint, candidates: present.length });
    return kept.pipe;
  }

  async function waitForLink(signal: AbortSignal | undefined): Promise<RelayLink> {
    const waited = new AbortController();
    const giveUp = () => waited.abort();
    const limit = createDeadline(clock, giveUp);
    limit.set(clock.now() + RELAY_CONNECT_SOCKET_WAIT_MS);
    if (signal?.aborted) giveUp(); else signal?.addEventListener('abort', giveUp);
    try {
      return await relay.ready(waited.signal);
    } catch {
      throw routeError('relayUnreachable', 'The relay could not be reached.', 'Check that this computer is online and signed in. Nimbalyst keeps trying.', true);
    } finally {
      limit.clear();
      signal?.removeEventListener('abort', giveUp);
    }
  }

  /** Ask every candidate that opens who it is, keep one, and close the rest. Throws when none may be kept. */
  async function compare(link: RelayLink, hostKey: Buffer, first: OpenPipe, others: RelayPeer[], signal: AbortSignal | undefined): Promise<OpenPipe> {
    // One that opens and then says nothing may not hold up the one that answered.
    const bounded = new AbortController();
    const giveUp = () => bounded.abort();
    const limit = createDeadline(clock, giveUp);
    limit.set(clock.now() + RELAY_HANDSHAKE_WAIT_MS + RELAY_PROBE_HELLO_MS);
    if (signal?.aborted) giveUp(); else signal?.addEventListener('abort', giveUp);
    const asked = await Promise.all([
      ask(first),
      ...others.map(async (peer) => {
        const opened = await open(link, hostKey, peer, bounded.signal).catch(() => null);
        return opened && isOpen(opened) ? ask(opened) : null;
      }),
    ]);
    limit.clear();
    signal?.removeEventListener('abort', giveUp);
    const answered = asked.filter((one): one is Answered => one?.bootId !== undefined);
    // Newest first, as they were listed.
    answered.sort((a, b) => b.open.peer.connectedAt - a.open.peer.connectedAt);
    let kept: Answered | undefined;
    let duplicated = false;
    if (answered.length > 0) {
      duplicated = answered.some((one) => one.bootId !== answered[0].bootId);
      const stored = duplicated ? options.storedBootId() : null;
      kept = duplicated ? answered.find((one) => one.bootId === stored) : answered[0];
    }
    for (const one of asked) if (one && one !== kept) one.open.pipe.close();
    if (duplicated) {
      const info = { candidates: answered.length, kept: kept !== undefined };
      log('relay-host-duplicated', info);
      try { options.onHostDuplicated?.(info); } catch (error) { log('relay-callback-failed', { error: error instanceof Error ? error.message : String(error) }); }
    }
    if (kept) return { ...kept.open, pipe: withAnsweredHello(kept.open.pipe, options.hello, kept.reply) };
    if (duplicated) {
      retryLater();
      throw routeError('hostDuplicated', `Two computers are connected as ${host.label}.`, 'One of them runs from a copy of the other\'s files. Stop one of them, then choose Retry.', false);
    }
    throw routeError('noResponse', `${host.label} did not answer.`, 'Nimbalyst tries again by itself.', true);
  }

  interface Answered { open: OpenPipe; bootId: string; reply: HostFrame }

  function ask(opened: OpenPipe): Promise<Answered | { open: OpenPipe; bootId?: undefined }> {
    return new Promise((resolve) => {
      const reqId = 'relay-hello';
      const settle = (reply: HostFrame | null) => {
        limit.clear();
        off();
        const result = reply?.type === 'reply' && reply.ok ? (reply.result as HostHelloResult) : null;
        resolve(reply && typeof result?.host?.bootId === 'string' ? { open: opened, bootId: result.host.bootId, reply } : { open: opened });
      };
      const limit = createDeadline(clock, () => settle(null));
      limit.set(clock.now() + RELAY_PROBE_HELLO_MS);
      const off = opened.pipe.onFrame((frame) => { if ((frame as { reqId?: unknown }).reqId === reqId) settle(frame); });
      opened.pipe.onClose(() => settle(null));
      if (opened.pipe.send({ ...options.hello, reqId } as HostFrame) !== 'ok') settle(null);
    });
  }

  function failure(link: RelayLink, present: RelayPeer[], failed: Map<string, Unopened>, attemptedAt: number): Error {
    const outcomes = [...failed.values()];
    const refused = outcomes.find((one) => one.result === 'refused');
    if (refused?.result === 'refused') {
      // It proved to be the host, so this is its answer and not a doubt about who it is.
      failingSince = null;
      const known = REFUSALS[refused.reason] ?? { message: 'refused the connection.', action: 'Nimbalyst tries again by itself.', transient: true };
      retryLater();
      return routeError('hostRefused', `${host.label} ${known.message}`, known.action, known.transient);
    }
    const unproven = outcomes.filter((one) => one.result === 'failed' && one.why !== 'gone');
    const left = present.filter((peer) => link.peer(peer.endpoint));
    if (left.length === 0 || (outcomes.length > 0 && unproven.length === 0)) {
      failingSince = null;
      return routeError('hostOffline', `${host.label} left the relay.`, 'Nimbalyst connects when it is back.', true);
    }
    if (unproven.length > 0) {
      failingSince ??= attemptedAt;
      // Our own socket may be the one that is dead: then nobody would answer.
      if (unproven.every(isNoAnswer)) link.probe();
      if (clock.now() - failingSince >= RELAY_COULD_NOT_VERIFY_MS) {
        retryLater();
        return routeError('hostNotVerified', `Could not verify ${host.label}.`, 'What answers through the relay does not hold the key saved for this host, or does not answer. If the host was set up again, remove it and add it again.', false);
      }
    }
    return routeError('noResponse', `${host.label} did not answer.`, 'Nimbalyst tries again by itself.', true);
  }

  function retryLater(): void { if (!closed) later.set(clock.now() + RELAY_COULD_NOT_VERIFY_RETRY_MS); }

  return {
    connect,
    setActive(next) {
      active = next;
      current?.setActive(next);
    },
    present() {
      const link = relay.link();
      return link !== null && candidates(link).length > 0;
    },
    close() {
      closed = true;
      offLink();
      wake.clear();
      later.clear();
    },
  };
}

function isNoAnswer(result: RelayAttemptResult | undefined): boolean {
  return result?.result === 'failed' && result.why === 'noAnswer';
}

function endFailure(label: string, end: RelayPipeEnd): HostRouteFailure {
  return {
    code: 'connectionDropped',
    message: `${label}: ${describeEnd(end)}`,
    action: 'Nimbalyst reconnects and catches up by itself.',
    transient: true,
  };
}

/**
 * Closes a pipe for its rekey at the first moment no request is out on it, so
 * that nothing a person asked for is cut off. The client then connects again
 * at once, since the connection it lost had recovered.
 */
function createRekeyWatch() {
  let due = false;
  let check: (() => void) | null = null;
  return {
    due() { due = true; check?.(); },
    watch(inner: HostPipe, record: RelayRecordPipe): HostPipe {
      const out = new Set<string>();
      check = () => {
        if (due && out.size === 0 && !inner.closed) {
          // The codec's side ends with the record pipe.
          record.close(RELAY_CLOSE_REASON_REKEY);
        }
      };
      return {
        get closed() { return inner.closed; },
        send(frame) {
          const outcome = inner.send(frame);
          const { reqId } = frame as { reqId?: unknown };
          if (outcome === 'ok' && typeof reqId === 'string') out.add(reqId);
          return outcome;
        },
        onFrame: (cb) => inner.onFrame((frame) => {
          const { reqId } = frame as { reqId?: unknown };
          if (typeof reqId === 'string') out.delete(reqId);
          cb(frame);
          check?.();
        }),
        onClose: inner.onClose,
        close: inner.close,
      };
    },
  };
}

/** The pipe of a host that was already greeted: the client's own `hello` gets the answer that came. */
function withAnsweredHello(inner: HostPipe, greeted: Record<string, unknown>, reply: HostFrame): HostPipe {
  let answered = false;
  let deliver: ((frame: HostFrame) => void) | null = null;
  return {
    get closed() { return inner.closed; },
    send(frame) {
      if (frame.type !== 'hello' || answered) return inner.send(frame);
      if (inner.closed) return 'closed';
      const { reqId, ...asked } = frame as unknown as Record<string, unknown>;
      if (JSON.stringify(asked) !== JSON.stringify(greeted)) {
        // It would be bound to an answer to a different question.
        inner.close({ code: 'closed', message: 'The hello differs from the one the host was asked with.' });
        return 'closed';
      }
      answered = true;
      queueMicrotask(() => { if (!inner.closed) deliver?.({ ...reply, reqId } as HostFrame); });
      return 'ok';
    },
    onFrame(cb) {
      deliver = cb;
      return inner.onFrame(cb);
    },
    onClose: (cb: (reason: PipeCloseReason) => void) => inner.onClose(cb),
    close: (reason) => inner.close(reason),
  };
}

// ---------------------------------------------------------------------------
// The client over the relay
// ---------------------------------------------------------------------------

export interface RelayHostClientOptions extends Omit<HostClientOptions, 'connect' | 'onSessionsOpen' | 'setTimer' | 'clearTimer'> {
  relay: RelayDevice;
  identity: RelayKeyPair;
  host: RelayHostRecord;
  allowedOrigin: string;
  name: string;
  kind: 'desktop' | 'mobile';
  /** See `RelayClientTransportOptions`. */
  onHostDuplicated?: RelayClientTransportOptions['onHostDuplicated'];
  /** Lowered only by tests. */
  limits?: Partial<RekeyLimits>;
  log?: (event: string, fields?: Record<string, unknown>) => void;
}

/** `createHostClient` with its transport joined to it: the same `hello`, the store's boot id, and waking it. */
export function createRelayHostClient(options: RelayHostClientOptions): HostClient {
  const { relay, identity, host, allowedOrigin, name, kind, onHostDuplicated, limits, log, ...rest } = options;
  let store: HostClientStore = options.store;
  const transport = createRelayClientTransport({
    relay, identity, host, allowedOrigin, name, kind, ...(onHostDuplicated ? { onHostDuplicated } : {}), ...(limits ? { limits } : {}), ...(log ? { log } : {}),
    hello: {
      type: 'hello',
      protocol: options.protocol ?? { min: HOST_PROTOCOL_MIN, max: HOST_PROTOCOL_MAX },
      client: options.client,
      ...(options.renders ? { renders: options.renders } : {}),
    },
    storedBootId() {
      try { return store.read().binding?.bootId ?? null; } catch { return null; }
    },
    onWake() {
      const { state } = client.status();
      if (state === 'unreachable') client.retry();
      else if (state === 'connecting') client.nudge();
    },
  });
  const client = createHostClient({
    hostLabel: host.label,
    ...rest,
    setTimer: relay.clock.setTimer,
    clearTimer: relay.clock.clearTimer,
    connect: transport.connect,
    onSessionsOpen: transport.setActive,
  });
  return {
    ...client,
    confirmReplacedHost(next, beforeSwitch) {
      const replaced = client.status().state === 'replacedHost';
      client.confirmReplacedHost(next, beforeSwitch);
      if (replaced) store = next;
    },
    close() {
      client.close();
      transport.close();
    },
  };
}
