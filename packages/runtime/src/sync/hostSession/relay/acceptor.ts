/**
 * The host's end: which handshakes are answered, how, and what becomes of the
 * pipes they make. Whether a key is let in is not decided here but by an
 * `AdmissionPolicy`; this file makes sure it is asked at the right moments.
 *
 * Message 1 can be a replay, or made by someone who stole the host's own key,
 * and nothing in it can show that it is not. So until the client's first
 * record verifies, a handshake changes nothing but an entry in memory that
 * lives 5 seconds: no pipe, no slot, no event, nothing shown. That record
 * could only be made by whoever holds the client's key, now.
 *
 * Every table here is bounded, and an unadmitted key's half-open handshakes
 * are counted apart from an admitted one's, so a device that is not let in
 * cannot keep out one that is.
 */

import {
  RELAY_CLOSE_REASON_BUSY,
  RELAY_CLOSE_REASON_SHUTTING_DOWN,
  RELAY_FAILURES_BEFORE_IGNORE,
  RELAY_FAILURE_TABLE_ENDPOINTS,
  RELAY_FAILURE_WINDOW_MS,
  RELAY_FRAME_MESSAGE_2,
  RELAY_FRAME_RECORD,
  RELAY_FRAME_RESET,
  RELAY_HALF_OPEN_ADMITTED,
  RELAY_HALF_OPEN_OTHER,
  RELAY_HALF_OPEN_PER_ENDPOINT,
  RELAY_HANDSHAKE_WAIT_MS,
  RELAY_IGNORE_MS,
  RELAY_MAX_ATTACHED,
  RELAY_MAX_ATTACHED_PER_KEY,
  RELAY_MAX_SEEN_PAIRS,
  RELAY_MAX_WAITING,
  RELAY_MESSAGE_1_MAX_BYTES,
  RELAY_MESSAGE_1_MIN_BYTES,
  RELAY_MESSAGE_1_PER_ENDPOINT,
  RELAY_MESSAGE_1_TOTAL,
  RELAY_MESSAGE_1_WINDOW_MS,
  RELAY_ON_OPEN_TIMEOUT_MS,
  RELAY_RESET_HANDSHAKE_FAILED,
  cleanDeviceName,
  type RelayHelloPayload,
  type RelayRefusalReason,
  type RelayResultStatus,
} from '@nimbalyst/collab-protocol';

import { createHostLinePipe, type HostPipe } from '../pipe';
import { createDeadline, type Deadline, type RelayClock } from './clock';
import { withCloseReason } from './closeReasons';
import type { RelayDevice } from './device';
import type { RelayKeyPair } from './keys';
import type { RelayChannel, RelayLink } from './link';
import { RelayHandshake, type RelayTransportKeys } from './noise';
import { createRecordPipe, type RelayPipeEnd, type RelayRecordPipe } from './recordPipe';
import { encodeHandshakePayload, parseHelloPayload, parseJsonObject, relayPrologue } from './wire';

// ---------------------------------------------------------------------------
// The admission boundary
// ---------------------------------------------------------------------------

/** A client whose key the handshake authenticated. Everything but `key` is what it or the service said. */
export interface RelayClientPeer {
  /** Raw X25519 public key. */
  key: Buffer;
  endpoint: string;
  pipe: string;
  device: string;
  /** Cleaned. May be empty. */
  name: string;
  kind: 'desktop' | 'mobile';
}

/** The body of message 2, without what the acceptor adds. */
export type AdmissionReply =
  | { result: 'ok' }
  | { result: 'refused'; reason: RelayRefusalReason }
  | { result: 'pending'; requestId: string; expiresInMs: number; nonce?: string };

export type AdmissionOutcome = 'attach' | 'wait' | { close: number };

export interface AdmissionPolicy {
  /** Whether the key is on the allow-list. No effect of any kind. */
  isAdmitted(key: Buffer): boolean;
  /**
   * What to answer message 1. It may be a replay: nothing may be written,
   * shown or sent here. `state` is kept in memory and handed to `onOpen` and
   * `onWaitingEnd`, or dropped when the handshake comes to nothing.
   */
  onHello(peer: RelayClientPeer, payload: RelayHelloPayload): { reply: AdmissionReply; state?: unknown };
  /** The client is there and holds its key. Admissions are made here. */
  onOpen(peer: RelayClientPeer, payload: RelayHelloPayload, openBody: Uint8Array, state: unknown): AdmissionOutcome | Promise<AdmissionOutcome>;
  /**
   * What `onOpen` answered `wait` for is over without a result: the client
   * left or fell silent, the key was closed, a socket went, the host stops, or
   * there was no place for it to wait. Once for each such request, always
   * after `onOpen` has answered, and never after `resolve`.
   *
   * Both arguments are the ones that request had in `onOpen`. Tell requests
   * apart by `state` or by `peer.endpoint` with `peer.pipe`, not by the key:
   * the same key may have another one waiting.
   */
  onWaitingEnd?(peer: RelayClientPeer, state: unknown): void;
}

/** Lets in a fixed set of keys. */
export function createFixedKeyPolicy(allowed: Iterable<Uint8Array>): AdmissionPolicy {
  const keys = new Set([...allowed].map((key) => Buffer.from(key).toString('hex')));
  const isAdmitted = (key: Buffer) => keys.has(key.toString('hex'));
  return {
    isAdmitted,
    onHello: (peer) => ({ reply: isAdmitted(peer.key) ? { result: 'ok' } : { result: 'refused', reason: 'notAllowed' } }),
    onOpen: () => 'attach',
  };
}

// ---------------------------------------------------------------------------
// The acceptor
// ---------------------------------------------------------------------------

export interface RelayAcceptorOptions {
  relay: RelayDevice;
  identity: RelayKeyPair;
  hostName(): string;
  policy: AdmissionPolicy;
  /** A pipe that carries the protocol, with the peer whose key it was opened with. */
  onPipe(pipe: HostPipe, peer: RelayClientPeer): void;
  /** Lowered only by tests. */
  maxSeenPairs?: number;
  log?: (event: string, fields?: Record<string, unknown>) => void;
}

export interface RelayAcceptor {
  /** Give a waiting pipe its result and close it. False when it no longer waits. */
  resolve(pipe: Pick<RelayClientPeer, 'endpoint' | 'pipe'>, status: RelayResultStatus): boolean;
  /** Close every attached and waiting pipe of a key. */
  closeKey(key: Uint8Array, reason: number): void;
  /** Off: every message 1 is dropped. Pipes are untouched. */
  setAccepting(accepting: boolean): void;
  counts(): { halfOpen: number; attached: number; waiting: number; seen: number };
  /** Whether an endpoint's handshakes are being ignored, and its recent failures. */
  failures(endpoint: string): { count: number; ignored: boolean };
  close(): void;
}

/** One handshake that was answered, through to the end of its pipe. */
interface Entry {
  peer: RelayClientPeer;
  keyHex: string;
  admitted: boolean;
  /** Message 2 said `pending`. */
  pending: boolean;
  payload: RelayHelloPayload;
  /** What the policy's `onHello` returned. */
  state: unknown;
  /** A waiting pipe was given its result. */
  resolved: boolean;
  pipe: RelayRecordPipe;
  channel: RelayChannel;
  stage: 'halfOpen' | 'settling' | 'attached' | 'waiting';
  /** The bound of the first two stages. */
  limit: Deadline;
  /** Order of the last record accepted. */
  heard: number;
}

const COUNTED_REFUSALS: ReadonlySet<RelayRefusalReason> = new Set(['notAllowed', 'inviteInvalid', 'denied']);

export function createRelayAcceptor(options: RelayAcceptorOptions): RelayAcceptor {
  const { relay, identity, policy } = options;
  const clock: RelayClock = relay.clock;
  const log = options.log ?? (() => {});
  const maxSeen = options.maxSeenPairs ?? RELAY_MAX_SEEN_PAIRS;

  const entries = new Map<string, Entry>();
  /** Pairs answered with a half-open entry on the current socket. Starts empty with each socket. */
  let seen = new Set<string>();
  /** Handshakes let past the rate limit in the last second. */
  let recent: Array<{ at: number; endpoint: string }> = [];
  const failed = createFailureTable(clock);
  let accepting = true;
  let closed = false;
  let heard = 0;

  const pairKey = (endpoint: string, pipe: string) => `${endpoint}:${pipe}`;
  const inStage = (stage: Entry['stage']) => [...entries.values()].filter((entry) => entry.stage === stage);

  /** Row 1: ten a second from one endpoint, twenty in all. */
  function overRate(endpoint: string): boolean {
    const now = clock.now();
    recent = recent.filter((one) => now - one.at < RELAY_MESSAGE_1_WINDOW_MS);
    if (recent.length >= RELAY_MESSAGE_1_TOTAL) return true;
    if (recent.filter((one) => one.endpoint === endpoint).length >= RELAY_MESSAGE_1_PER_ENDPOINT) return true;
    recent.push({ at: now, endpoint });
    return false;
  }

  /** The rows of the specification's table, in its order; the first that applies decides. */
  function onMessage1(link: RelayLink, endpoint: string, pipe: string, message: Uint8Array): void {
    if (closed || !accepting) return;
    if (failed.ignored(endpoint) || overRate(endpoint)) return; // 1
    const from = link.peer(endpoint);
    if (!from) { failed.add(endpoint); return; } // 2
    const id = pairKey(endpoint, pipe);
    if (entries.has(id) || seen.has(id)) return; // 3
    if (seen.size >= maxSeen) return; // Full: the next socket, already asked for, answers.
    const reset = () => {
      link.sendUnclaimed(RELAY_FRAME_RESET, endpoint, pipe, Uint8Array.of(RELAY_RESET_HANDSHAKE_FAILED));
      failed.add(endpoint);
    };
    if (message.length < RELAY_MESSAGE_1_MIN_BYTES || message.length > RELAY_MESSAGE_1_MAX_BYTES) { reset(); return; } // 4

    const handshake = RelayHandshake.responder({
      local: identity,
      prologue: relayPrologue({ initiatorEndpoint: endpoint, responderEndpoint: link.endpoint, pipe, initiatorDevice: from.device, responderDevice: relay.device }),
    });
    let read: { payload: Buffer; remotePublic: Buffer };
    try { read = handshake.readMessage1(message); } catch { reset(); return; } // 5
    const body = parseJsonObject(read.payload);
    if (!body) { handshake.destroy(); reset(); return; } // 5

    const answer = (reply: AdmissionReply): RelayTransportKeys => {
      const { message: message2, keys } = handshake.writeMessage2(encodeHandshakePayload({ v: 1, ...reply, hostName: cleanDeviceName(options.hostName()) }));
      link.sendUnclaimed(RELAY_FRAME_MESSAGE_2, endpoint, pipe, message2);
      return keys;
    };
    const refuse = (reason: RelayRefusalReason) => {
      log('relay-hello-refused', { reason });
      answer({ result: 'refused', reason }).destroy();
      if (COUNTED_REFUSALS.has(reason)) failed.add(endpoint);
    };

    const payload = body.v === 1 ? parseHelloPayload(body) : null;
    if (!payload) { refuse('unsupported'); return; } // 6
    const key = read.remotePublic;
    const admitted = policy.isAdmitted(key);
    const halfOpen = inStage('halfOpen');
    const full = inStage('attached').length >= RELAY_MAX_ATTACHED;
    if (halfOpen.filter((entry) => entry.peer.endpoint === endpoint).length >= RELAY_HALF_OPEN_PER_ENDPOINT
      || halfOpen.filter((entry) => entry.admitted === admitted).length >= (admitted ? RELAY_HALF_OPEN_ADMITTED : RELAY_HALF_OPEN_OTHER)
      || (admitted && full)) { refuse('busy'); return; } // 7

    const peer: RelayClientPeer = { key, endpoint, pipe, device: from.device, name: payload.name, kind: payload.kind };
    let decided: ReturnType<AdmissionPolicy['onHello']>;
    try {
      decided = policy.onHello(peer, payload);
    } catch (error) {
      log('relay-policy-failed', { step: 'onHello', error: error instanceof Error ? error.message : String(error) });
      refuse('busy');
      return;
    }
    const { reply, state } = decided;
    if (reply.result === 'refused') { refuse(reply.reason); return; } // 8
    // 7 again, for a key that is not on the list yet and would be attached.
    if (reply.result === 'ok' && full) { refuse('busy'); return; }

    // 9. The pipe listens before its message 2 leaves.
    const { message: message2, keys } = handshake.writeMessage2(encodeHandshakePayload({ v: 1, ...reply, hostName: cleanDeviceName(options.hostName()) }));
    const entry = makeEntry(link, peer, { admitted, pending: reply.result === 'pending', payload, state, keys });
    entries.set(id, entry);
    seen.add(id);
    entry.limit.set(clock.now() + RELAY_HANDSHAKE_WAIT_MS);
    entry.channel.send(RELAY_FRAME_MESSAGE_2, message2);
    if (seen.size >= maxSeen) {
      log('relay-socket-replaced', { pairs: seen.size });
      relay.replace();
    }
  }

  function makeEntry(link: RelayLink, peer: RelayClientPeer, from: { admitted: boolean; pending: boolean; payload: RelayHelloPayload; state: unknown; keys: RelayTransportKeys }): Entry {
    const entry = {
      peer, keyHex: peer.key.toString('hex'), admitted: from.admitted, pending: from.pending,
      payload: from.payload, state: from.state, resolved: false, stage: 'halfOpen', heard: ++heard,
    } as Entry;
    entry.channel = link.open(peer.endpoint, peer.pipe, {
      frame(kind, payload) {
        if (kind === RELAY_FRAME_RECORD) entry.pipe.receive(payload);
        else if (kind === RELAY_FRAME_RESET) entry.pipe.ended('reset');
      },
      writable: () => entry.pipe.writable(),
      gone: (detail) => entry.pipe.ended('gone', detail),
    });
    entry.pipe = createRecordPipe({
      side: 'host',
      joining: from.payload.join !== undefined,
      keys: from.keys,
      transport: entry.channel,
      clock,
      onAccepted: () => { entry.heard = ++heard; },
      onOpen: (openBody) => onOpen(entry, openBody),
      onEnd: (end) => onEnd(entry, end),
    });
    entry.limit = createDeadline(clock, () => {
      if (entry.stage === 'halfOpen') {
        // No `open` in time: nobody proved they are there, so nobody is told.
        failed.add(peer.endpoint);
        entry.pipe.ended('gone', 'No open arrived.');
      } else {
        log('relay-policy-failed', { step: 'onOpen', error: 'timed out' });
        entry.pipe.close(RELAY_CLOSE_REASON_BUSY);
      }
    });
    return entry;
  }

  function onOpen(entry: Entry, openBody: Uint8Array): void {
    entry.stage = 'settling';
    entry.limit.set(clock.now() + RELAY_ON_OPEN_TIMEOUT_MS);
    // Asked before the policy is, so that a pipe there is no place for admits nobody and asks nobody anything.
    if (!hasPlace(entry)) { entry.pipe.close(RELAY_CLOSE_REASON_BUSY); return; }
    const { state } = entry;
    let outcome: AdmissionOutcome | Promise<AdmissionOutcome>;
    try {
      outcome = policy.onOpen(entry.peer, entry.payload, openBody, state);
    } catch (error) {
      outcome = Promise.reject(error);
    }
    if (!isPromise(outcome)) { onDecision(entry, outcome); return; }
    outcome.then((answer) => onDecision(entry, answer), (error: unknown) => {
      if (entry.stage !== 'settling' || entry.pipe.state === 'ended') return;
      log('relay-policy-failed', { step: 'onOpen', error: error instanceof Error ? error.message : String(error) });
      entry.pipe.close(RELAY_CLOSE_REASON_BUSY);
    });
  }

  function hasPlace(entry: Entry): boolean {
    if (!entry.pending) return inStage('attached').length < RELAY_MAX_ATTACHED;
    const waiting = inStage('waiting');
    return waiting.length < RELAY_MAX_WAITING
      && !waiting.some((other) => other.keyHex === entry.keyHex || other.peer.endpoint === entry.peer.endpoint);
  }

  function onDecision(entry: Entry, outcome: AdmissionOutcome): void {
    settle(entry, outcome);
    // The policy has a request on its hands that never came to wait. One that did is `onEnd`'s to tell of.
    if (outcome === 'wait' && entry.stage === 'settling') waitingEnded(entry);
  }

  function waitingEnded(entry: Entry): void {
    try {
      policy.onWaitingEnd?.(entry.peer, entry.state);
    } catch (error) {
      log('relay-policy-failed', { step: 'onWaitingEnd', error: error instanceof Error ? error.message : String(error) });
    }
  }

  function settle(entry: Entry, outcome: AdmissionOutcome): void {
    // The pipe ended, or the bound passed, while the policy was deciding.
    if (entry.stage !== 'settling' || entry.pipe.state !== 'settling') return;
    if (typeof outcome === 'object') { entry.pipe.close(outcome.close); return; }
    // The client was told which of the two to expect, and would take the other for a broken host.
    if ((outcome === 'wait') !== entry.pending || !hasPlace(entry)) { entry.pipe.close(RELAY_CLOSE_REASON_BUSY); return; }
    entry.limit.clear();
    if (outcome === 'wait') {
      entry.stage = 'waiting';
      entry.pipe.wait();
      return;
    }
    const ofKey = inStage('attached').filter((other) => other.keyHex === entry.keyHex);
    if (ofKey.length >= RELAY_MAX_ATTACHED_PER_KEY) {
      // Only the holder of a key can push out that key's pipes.
      ofKey.reduce((quietest, other) => (other.heard < quietest.heard ? other : quietest)).pipe.close(RELAY_CLOSE_REASON_BUSY);
    }
    entry.stage = 'attached';
    entry.state = undefined;
    // Sends the acknowledgement, then lets go of what was held; it waits in the duplex for the codec made next.
    entry.pipe.attach();
    // One of the held records may have ended it.
    if ((entry.pipe.state as string) === 'ended') return;
    options.onPipe(withCloseReason(createHostLinePipe(entry.pipe.duplex), entry.pipe.setEndReason), entry.peer);
  }

  function onEnd(entry: Entry, end: RelayPipeEnd): void {
    entry.limit.clear();
    entry.channel.release();
    entries.delete(pairKey(entry.peer.endpoint, entry.peer.pipe));
    // A bad first record, or a reset in its place. A socket that went is nobody's failure.
    if (end.beforeOpen && end.by !== 'gone') failed.add(entry.peer.endpoint);
    log('relay-pipe-ended', { stage: entry.stage, by: end.by, reason: end.reason, detail: end.detail });
    if (entry.stage === 'waiting' && !entry.resolved) waitingEnded(entry);
  }

  const offLink = relay.onLink((link) => {
    seen = new Set();
    link.onMessage1((endpoint, pipe, message) => {
      if (relay.link() !== link) return;
      try {
        onMessage1(link, endpoint, pipe, message);
      } catch (error) {
        // A bug in the policy or here, not something a peer can be told about.
        log('relay-handshake-error', { error: error instanceof Error ? error.message : String(error) });
      }
    });
  });

  return {
    resolve(pipe, status) {
      const entry = entries.get(pairKey(pipe.endpoint, pipe.pipe));
      if (entry?.stage !== 'waiting') return false;
      entry.resolved = true;
      entry.pipe.resolve(status);
      return true;
    },
    closeKey(key, reason) {
      const keyHex = Buffer.from(key).toString('hex');
      for (const entry of [...entries.values()]) {
        // One still being decided on is closed too: what decided to remove the key came later.
        if (entry.keyHex === keyHex && entry.stage !== 'halfOpen') entry.pipe.close(reason);
      }
    },
    setAccepting(next) { accepting = next; },
    counts: () => ({ halfOpen: inStage('halfOpen').length, attached: inStage('attached').length, waiting: inStage('waiting').length, seen: seen.size }),
    failures: (endpoint) => ({ count: failed.count(endpoint), ignored: failed.ignored(endpoint) }),
    close() {
      if (closed) return;
      closed = true;
      offLink();
      for (const entry of [...entries.values()]) {
        if (entry.stage === 'halfOpen') entry.pipe.ended('gone', 'The host is shutting down.');
        else entry.pipe.close(RELAY_CLOSE_REASON_SHUTTING_DOWN);
      }
    },
  };
}

function isPromise(value: unknown): value is Promise<AdmissionOutcome> {
  return typeof (value as { then?: unknown } | null)?.then === 'function';
}

/** Failed handshakes per endpoint: three in a minute and the endpoint is ignored for one. */
function createFailureTable(clock: RelayClock) {
  /** Least recently used first. */
  const table = new Map<string, { times: number[]; ignoredUntil: number }>();

  function use(endpoint: string): { times: number[]; ignoredUntil: number } | undefined {
    const entry = table.get(endpoint);
    if (!entry) return undefined;
    table.delete(endpoint);
    table.set(endpoint, entry);
    entry.times = entry.times.filter((at) => clock.now() - at < RELAY_FAILURE_WINDOW_MS);
    return entry;
  }

  return {
    add(endpoint: string): void {
      const entry = use(endpoint) ?? { times: [], ignoredUntil: -Infinity };
      entry.times.push(clock.now());
      if (entry.times.length >= RELAY_FAILURES_BEFORE_IGNORE) {
        entry.times = [];
        entry.ignoredUntil = clock.now() + RELAY_IGNORE_MS;
      }
      table.set(endpoint, entry);
      if (table.size > RELAY_FAILURE_TABLE_ENDPOINTS) table.delete(table.keys().next().value!);
    },
    ignored: (endpoint: string) => (use(endpoint)?.ignoredUntil ?? -Infinity) > clock.now(),
    count: (endpoint: string) => use(endpoint)?.times.length ?? 0,
  };
}
