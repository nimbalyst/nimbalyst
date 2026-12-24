/**
 * One encrypted pipe after its handshake: records, acknowledgement, the
 * window, the five timers, the ceilings and the ways it ends. The bytes it
 * carries are a stream for the existing line codec (`duplex`); nothing here
 * knows what they say.
 *
 * Order and loss are detected here and nowhere else. A record's counter is its
 * nonce, so one that was lost, repeated or moved makes the next decryption
 * fail, and the pipe closes. Nothing is ever sent again on a pipe: the client
 * connects again and catches up.
 *
 * A record that breaks any rule closes the pipe before anything in it is
 * acted on.
 *
 * What a side keeps: a list of what it sent and the peer has not yet counted
 * (`list`), and how much it accepted since it last sent anything (`owed`).
 * Every record says how many of the peer's this side has accepted, so sending
 * anything settles what is owed, and `ack` exists only for when there is
 * nothing else to send.
 */

import {
  RELAY_ACK_DELAY_MS,
  RELAY_ACK_SOON_BYTES,
  RELAY_ACK_SOON_MS,
  RELAY_ACK_SOON_RECORDS,
  RELAY_AEAD_TAG_BYTES,
  RELAY_CLOSE_REASON_NORMAL,
  RELAY_CLOSE_REASON_PROTOCOL_ERROR,
  RELAY_CLOSE_REASON_REKEY,
  RELAY_CLOSE_REASON_SLOW_CONSUMER,
  RELAY_CLOSE_REASON_TIMED_OUT,
  RELAY_DEAD_PEER_MS,
  RELAY_FRAME_RECORD,
  RELAY_FRAME_RESET,
  RELAY_HEADER_BYTES,
  RELAY_HOST_IDLE_MS,
  RELAY_HOST_IDLE_WAITING_MS,
  RELAY_MAX_RECORD_CIPHERTEXT_BYTES,
  RELAY_MAX_RECORD_DATA_BYTES,
  RELAY_OPEN_JOIN_BODY_BYTES,
  RELAY_PING_ACTIVE_MS,
  RELAY_PING_IDLE_MS,
  RELAY_PONG_WAIT_MS,
  RELAY_RECORD_ACK,
  RELAY_RECORD_CLOSE,
  RELAY_RECORD_DATA,
  RELAY_RECORD_HEADER_BYTES,
  RELAY_RECORD_OPEN,
  RELAY_RECORD_PING,
  RELAY_RECORD_PONG,
  RELAY_RECORD_RESULT,
  RELAY_REKEY_BYTES,
  RELAY_REKEY_DUE_BYTES,
  RELAY_REKEY_DUE_MS,
  RELAY_REKEY_DUE_RECORDS,
  RELAY_REKEY_MS,
  RELAY_REKEY_RECORDS,
  RELAY_RESET_HANDSHAKE_FAILED,
  RELAY_WINDOW_BYTES,
  type RelayFrameKind,
  type RelayRecordType,
  type RelayResultStatus,
} from '@nimbalyst/collab-protocol';

import type { ByteDuplex, HostRouteFailure } from '../pipe';
import { createDeadline, type RelayClock } from './clock';
import type { RelayTransportKeys } from './noise';
import { RELAY_FLUSH_MS } from './policy';

/** What a pipe needs of the socket it shares. */
export interface RecordTransport {
  send(kind: RelayFrameKind, payload: Uint8Array): void;
  /** Whether the socket's budget has room for a data record of this many frame bytes now. */
  hasRoomForData(frameBytes: number): boolean;
  /** Ask for `RelayRecordPipe.writable` once it may have room. */
  wantRoom(): void;
}

export interface RelayPipeEnd {
  /**
   * `local`: this side closed it, saying `reason`. `peer`: a `close` record
   * arrived with `reason`. `reset`: an unauthenticated reset frame named it.
   * `gone`: a socket ended, or the room could not deliver a frame.
   */
  by: 'local' | 'peer' | 'reset' | 'gone';
  /** A close reason for `local` and `peer`. */
  reason?: number;
  /** For a log. Never holds content. */
  detail?: string;
  /** On a host: it ended before a valid `open`. */
  beforeOpen: boolean;
}

/** Ceilings per direction. Lowered only by tests. */
export interface RekeyLimits {
  records: number;
  bytes: number;
  ms: number;
  dueRecords: number;
  dueBytes: number;
  dueMs: number;
}

export const REKEY_LIMITS: Readonly<RekeyLimits> = {
  records: RELAY_REKEY_RECORDS,
  bytes: RELAY_REKEY_BYTES,
  ms: RELAY_REKEY_MS,
  dueRecords: RELAY_REKEY_DUE_RECORDS,
  dueBytes: RELAY_REKEY_DUE_BYTES,
  dueMs: RELAY_REKEY_DUE_MS,
};

interface CommonOptions {
  /** Taken here, once: no other pipe can use them. */
  keys: RelayTransportKeys;
  transport: RecordTransport;
  clock: RelayClock;
  /** Once, whatever ended it. Nothing is called after it. */
  onEnd(end: RelayPipeEnd): void;
  /** What the stream's reader is told when the pipe ends, for a person. */
  failureFor?(end: RelayPipeEnd): HostRouteFailure | undefined;
  limits?: Partial<RekeyLimits>;
}

export interface ClientPipeOptions extends CommonOptions {
  side: 'client';
  /** Message 2 said `pending`: only `open` and `ping` are sent, and a `result` is awaited. */
  waiting: boolean;
  /** Body of `open`: 16 bytes when message 1 carried `join`, else absent. */
  openBody?: Uint8Array;
  onResult?(status: RelayResultStatus): void;
  /** Three quarters of a ceiling is used. Once. */
  onRekeyDue?(): void;
}

export interface HostPipeOptions extends CommonOptions {
  side: 'host';
  /** Whether `open` must carry the 16 bytes that go with a `join`. */
  joining: boolean;
  /** A valid `open` arrived. Records after it are held until `attach` or `wait`. */
  onOpen(body: Uint8Array): void;
  /** A record was accepted. */
  onAccepted?(): void;
}

/**
 * `opening`: a host's half-open pipe, before the client's first record.
 * `settling`: that record was a valid `open` and it is not yet decided what
 * becomes of the pipe. A client's pipe starts `attached` or `waiting`.
 */
export type RelayPipeState = 'opening' | 'settling' | 'attached' | 'waiting' | 'ended';

export interface RelayRecordPipe {
  readonly state: RelayPipeState;
  /** One record frame's payload. */
  receive(ciphertext: Uint8Array): void;
  writable(): void;
  /** The stream. On a host, only once attached. */
  readonly duplex: ByteDuplex;
  /** Host: the pipe is the protocol's from now on. */
  attach(): void;
  /** Host: the pipe waits for a person. */
  wait(): void;
  /** Host, on a waiting pipe: its one result, then a normal close. */
  resolve(status: RelayResultStatus): void;
  /** Client: whether the person has a session open, which sets how often to ping. */
  setActive(active: boolean): void;
  /** What `duplex.end()` will give as the reason. */
  setEndReason(reason: number): void;
  /** Say why and end. */
  close(reason: number): void;
  /** It ended without this side saying so. */
  ended(by: 'reset' | 'gone', detail?: string): void;
  /** For tests and logs. */
  readonly timers: { acknowledge: boolean; deadPeer: boolean };
}

const NO_BODY = Buffer.alloc(0);

export function createRecordPipe(options: ClientPipeOptions | HostPipeOptions): RelayRecordPipe {
  const { transport, clock } = options;
  const client = options.side === 'client' ? options : null;
  const host = options.side === 'host' ? options : null;
  const limits: RekeyLimits = { ...REKEY_LIMITS, ...options.limits };
  const keys = options.keys.take();
  const startedAt = clock.now();

  let state: RelayPipeState = client ? (client.waiting ? 'waiting' : 'attached') : 'opening';

  // Sending
  let sentBytes = 0;
  /** Sent and not yet covered, oldest first: every `data`, and the client's `open`. */
  let list: Array<{ counter: number; bytes: number }> = [];
  let listBytes = 0;
  let queue: Uint8Array[] = [];
  let queuedBytes = 0;

  // Receiving
  let acceptedBytes = 0;
  let peerReceived = 0;
  let owedRecords = 0;
  let owedBytes = 0;
  let lastAcceptedAt = startedAt;
  let resultSeen = false;
  /** Accepted while `settling`, in order. */
  let held: Array<{ type: RelayRecordType; body: Uint8Array }> = [];

  // The stream
  let onData: ((bytes: Uint8Array) => void) | null = null;
  let onStreamEnd: ((failure?: HostRouteFailure) => void) | null = null;
  let early: Uint8Array[] = [];
  let endReason: number = RELAY_CLOSE_REASON_NORMAL;
  let ending = false;
  let endFailure: HostRouteFailure | undefined;

  let active = false;
  let rekeyTold = false;

  const acknowledge = createDeadline(clock, () => sendRecord(RELAY_RECORD_ACK, NO_BODY));
  const deadPeer = createDeadline(clock, () => close(RELAY_CLOSE_REASON_TIMED_OUT, 'What was sent was not acknowledged.'));
  const ping = createDeadline(clock, () => {
    // Before the send: an answer can only stop a wait that has started.
    pongWait.set(clock.now() + RELAY_PONG_WAIT_MS);
    sendRecord(RELAY_RECORD_PING, NO_BODY);
  });
  const pongWait = createDeadline(clock, () => close(RELAY_CLOSE_REASON_TIMED_OUT, 'A ping was not answered.'));
  const idle = createDeadline(clock, () => close(RELAY_CLOSE_REASON_TIMED_OUT, 'Nothing arrived for too long.'));
  const lifetime = createDeadline(clock, () => close(RELAY_CLOSE_REASON_REKEY));
  const rekeyDue = createDeadline(clock, () => tellRekeyDue());
  const flushLimit = createDeadline(clock, () => close(endReason));
  const deadlines = [acknowledge, deadPeer, ping, pongWait, idle, lifetime, rekeyDue, flushLimit];

  // -------------------------------------------------------------------------
  // Sending
  // -------------------------------------------------------------------------

  /** Whether the record left. A ceiling reached closes the pipe instead. */
  function sendRecord(type: RelayRecordType, body: Uint8Array): boolean {
    if (state === 'ended') return false;
    const counter = Number(keys.send.counter);
    const bytes = RELAY_RECORD_HEADER_BYTES + body.length + RELAY_AEAD_TAG_BYTES;
    const rekeying = type === RELAY_RECORD_CLOSE && body[0] === RELAY_CLOSE_REASON_REKEY;
    if (counter >= limits.records) return false;
    if (!rekeying && (counter === limits.records - 1 || sentBytes + bytes > limits.bytes)) {
      close(RELAY_CLOSE_REASON_REKEY);
      return false;
    }
    const plaintext = Buffer.allocUnsafe(RELAY_RECORD_HEADER_BYTES + body.length);
    plaintext[0] = type;
    plaintext.writeBigUInt64BE(keys.receive.counter, 1);
    plaintext.set(body, RELAY_RECORD_HEADER_BYTES);
    const ciphertext = keys.send.encrypt(plaintext);
    sentBytes += ciphertext.length;
    // Every record says what was accepted, so nothing is owed any more.
    owedRecords = 0;
    owedBytes = 0;
    acknowledge.clear();
    if (type === RELAY_RECORD_DATA || type === RELAY_RECORD_OPEN) {
      if (list.length === 0) deadPeer.set(clock.now() + RELAY_DEAD_PEER_MS);
      const dataBytes = type === RELAY_RECORD_DATA ? body.length : 0;
      list.push({ counter, bytes: dataBytes });
      listBytes += dataBytes;
    }
    transport.send(RELAY_FRAME_RECORD, ciphertext);
    checkRekeyDue();
    return true;
  }

  /** Send what the window and the socket's budget allow. The rest stays here and counts as buffered. */
  function flush(): void {
    while (state === 'attached' && queuedBytes > 0) {
      const size = Math.min(queuedBytes, RELAY_MAX_RECORD_DATA_BYTES, RELAY_WINDOW_BYTES - listBytes);
      if (size <= 0) return;
      if (!transport.hasRoomForData(RELAY_HEADER_BYTES + RELAY_RECORD_HEADER_BYTES + size + RELAY_AEAD_TAG_BYTES)) { transport.wantRoom(); return; }
      if (!sendRecord(RELAY_RECORD_DATA, takeQueued(size))) return;
    }
    if (ending && queuedBytes === 0) close(endReason);
  }

  function takeQueued(size: number): Uint8Array {
    const first = queue[0];
    if (first.length >= size) {
      if (first.length === size) queue.shift(); else queue[0] = first.subarray(size);
      queuedBytes -= size;
      return first.subarray(0, size);
    }
    const out = new Uint8Array(size);
    let offset = 0;
    let used = 0;
    while (offset < size) {
      const chunk = queue[used];
      const part = chunk.subarray(0, size - offset);
      out.set(part, offset);
      offset += part.length;
      if (part.length === chunk.length) used += 1; else queue[used] = chunk.subarray(part.length);
    }
    queue.splice(0, used);
    queuedBytes -= size;
    return out;
  }

  // -------------------------------------------------------------------------
  // Receiving
  // -------------------------------------------------------------------------

  function receive(ciphertext: Uint8Array): void {
    if (state === 'ended') return;
    const counter = Number(keys.receive.counter);
    let plaintext: Buffer;
    try {
      if (counter >= limits.records || ciphertext.length > RELAY_MAX_RECORD_CIPHERTEXT_BYTES) throw new Error('past the limit');
      plaintext = keys.receive.decrypt(ciphertext);
    } catch {
      // Lost, repeated, moved, altered or not from the peer: it cannot be told which.
      if (state === 'opening') {
        // Nothing this peer sent has ever verified, so there is no pipe to close.
        transport.send(RELAY_FRAME_RESET, Buffer.of(RELAY_RESET_HANDSHAKE_FAILED));
        finish({ by: 'local', reason: RELAY_CLOSE_REASON_PROTOCOL_ERROR, detail: 'The first record did not verify.' });
      } else {
        close(RELAY_CLOSE_REASON_PROTOCOL_ERROR, 'A record did not verify.');
      }
      return;
    }
    const problem = check(plaintext, counter, ciphertext.length);
    if (problem) { close(RELAY_CLOSE_REASON_PROTOCOL_ERROR, problem); return; }

    acceptedBytes += ciphertext.length;
    lastAcceptedAt = clock.now();
    cover(Number(plaintext.readBigUInt64BE(1)));
    restartTimers();
    host?.onAccepted?.();
    const type = plaintext[0] as RelayRecordType;
    const body = plaintext.subarray(RELAY_RECORD_HEADER_BYTES);
    if (type === RELAY_RECORD_DATA) {
      owedRecords += 1;
      owedBytes += body.length;
      // The peer keeps at most a window unacknowledged, and everything owed is that.
      if (owedBytes > RELAY_WINDOW_BYTES) { close(RELAY_CLOSE_REASON_PROTOCOL_ERROR, 'More data than the window allows.'); return; }
      // Nothing may be sent while settling; what is owed then is settled by the acknowledgement that ends it.
      if (state !== 'settling') scheduleAcknowledge(body.length);
    }
    checkRekeyDue();
    if (state === 'settling' && type !== RELAY_RECORD_CLOSE) held.push({ type, body });
    else handle(type, body);
    // Records covered above may have opened the window.
    flush();
  }

  /** After a data record of `added` bytes was counted. */
  function scheduleAcknowledge(added: number): void {
    if (owedRecords === 1) acknowledge.set(clock.now() + RELAY_ACK_DELAY_MS);
    const reached = owedRecords >= RELAY_ACK_SOON_RECORDS || owedBytes >= RELAY_ACK_SOON_BYTES;
    const before = owedRecords - 1 >= RELAY_ACK_SOON_RECORDS || owedBytes - added >= RELAY_ACK_SOON_BYTES;
    if (reached && !before) acknowledge.set(clock.now() + RELAY_ACK_SOON_MS);
  }

  /** Why this record closes the pipe, or null when it is acceptable. */
  function check(plaintext: Buffer, counter: number, ciphertextBytes: number): string | null {
    if (plaintext.length < RELAY_RECORD_HEADER_BYTES) return 'A record was too short.';
    const type = plaintext[0];
    const bodyLength = plaintext.length - RELAY_RECORD_HEADER_BYTES;
    if (type !== RELAY_RECORD_CLOSE) {
      if (counter === limits.records - 1) return 'The peer went past the record limit.';
      if (acceptedBytes + ciphertextBytes > limits.bytes) return 'The peer went past the byte limit.';
    }
    const received = plaintext.readBigUInt64BE(1);
    if (received < BigInt(peerReceived)) return 'The peer counted down.';
    if (received > keys.send.counter) return 'The peer counted more than was sent.';
    if (state === 'opening' && type !== RELAY_RECORD_OPEN) return 'The first record was not an open.';
    switch (type) {
      case RELAY_RECORD_DATA:
        if (bodyLength === 0) return 'A data record was empty.';
        return state === 'waiting' ? 'Data on a waiting pipe.' : null;
      case RELAY_RECORD_ACK:
        return bodyLength === 0 ? null : 'An acknowledgement had a body.';
      case RELAY_RECORD_OPEN:
        if (!host || state !== 'opening') return 'An open that was not first.';
        return bodyLength === (host.joining ? RELAY_OPEN_JOIN_BODY_BYTES : 0) ? null : 'An open of the wrong length.';
      case RELAY_RECORD_PING:
        if (!host) return 'A ping from a host.';
        return bodyLength === 0 ? null : 'A ping had a body.';
      case RELAY_RECORD_PONG:
        if (!client) return 'A pong from a client.';
        return bodyLength === 0 ? null : 'A pong had a body.';
      case RELAY_RECORD_CLOSE:
        return bodyLength === 1 ? null : 'A close of the wrong length.';
      case RELAY_RECORD_RESULT:
        if (!client || state !== 'waiting' || resultSeen) return 'A result that was not expected.';
        return bodyLength === 1 && plaintext[RELAY_RECORD_HEADER_BYTES] >= 1 && plaintext[RELAY_RECORD_HEADER_BYTES] <= 3 ? null : 'A result with no meaning.';
      default:
        return 'A record of an unknown type.';
    }
  }

  function cover(received: number): void {
    peerReceived = received;
    let covered = 0;
    while (covered < list.length && list[covered].counter < received) { listBytes -= list[covered].bytes; covered += 1; }
    if (covered > 0) list = list.slice(covered);
  }

  function restartTimers(): void {
    pongWait.clear();
    if (list.length === 0) deadPeer.clear(); else deadPeer.set(lastAcceptedAt + RELAY_DEAD_PEER_MS);
    if (client) ping.set(lastAcceptedAt + pingInterval());
    if (state === 'attached' || state === 'waiting') restartIdle();
  }

  function pingInterval(): number {
    return active || state === 'waiting' ? RELAY_PING_ACTIVE_MS : RELAY_PING_IDLE_MS;
  }

  function restartIdle(): void {
    if (host) idle.set(lastAcceptedAt + (state === 'waiting' ? RELAY_HOST_IDLE_WAITING_MS : RELAY_HOST_IDLE_MS));
  }

  function handle(type: RelayRecordType, body: Uint8Array): void {
    switch (type) {
      case RELAY_RECORD_DATA:
        if (ending) return;
        if (onData) onData(body); else early.push(body);
        return;
      case RELAY_RECORD_OPEN:
        state = 'settling';
        host!.onOpen(body);
        return;
      case RELAY_RECORD_PING:
        sendRecord(RELAY_RECORD_PONG, NO_BODY);
        return;
      case RELAY_RECORD_CLOSE:
        finish({ by: 'peer', reason: body[0] });
        return;
      case RELAY_RECORD_RESULT:
        resultSeen = true;
        client!.onResult?.(body[0] as RelayResultStatus);
        return;
      default:
        // `ack` and `pong` said all they had to in their counts and by arriving.
    }
  }

  // -------------------------------------------------------------------------
  // Rekey, and the end
  // -------------------------------------------------------------------------

  function checkRekeyDue(): void {
    if (rekeyTold || !client) return;
    const most = Math.max(Number(keys.send.counter), Number(keys.receive.counter));
    if (most >= limits.dueRecords || Math.max(sentBytes, acceptedBytes) >= limits.dueBytes) tellRekeyDue();
  }

  function tellRekeyDue(): void {
    if (rekeyTold || state === 'ended') return;
    rekeyTold = true;
    client?.onRekeyDue?.();
  }

  function close(reason: number, detail?: string): void {
    if (state === 'ended') return;
    // At a ceiling the only thing that may still be sent is this reason.
    const atCeiling = Number(keys.send.counter) >= limits.records - 1
      || sentBytes + RELAY_RECORD_HEADER_BYTES + 1 + RELAY_AEAD_TAG_BYTES > limits.bytes;
    const said = atCeiling ? RELAY_CLOSE_REASON_REKEY : reason;
    sendRecord(RELAY_RECORD_CLOSE, Buffer.of(said));
    finish({ by: 'local', reason: said, ...(detail ? { detail } : {}) });
  }

  function finish(end: Omit<RelayPipeEnd, 'beforeOpen'>): void {
    if (state === 'ended') return;
    const beforeOpen = state === 'opening';
    state = 'ended';
    for (const deadline of deadlines) deadline.clear();
    keys.send.destroy();
    keys.receive.destroy();
    queue = [];
    queuedBytes = 0;
    list = [];
    held = [];
    const told: RelayPipeEnd = { ...end, beforeOpen };
    endFailure = options.failureFor?.(told);
    options.onEnd(told);
    onStreamEnd?.(endFailure);
  }

  function settle(next: 'attached' | 'waiting'): void {
    if (state !== 'settling') return;
    state = next;
    // One acknowledgement at once: the client's `open` is covered by it, whatever this side does next.
    if (!sendRecord(RELAY_RECORD_ACK, NO_BODY)) return;
    restartIdle();
    const waited = held;
    held = [];
    for (const { type, body } of waited) {
      // `ended` can be reached inside `handle`.
      if ((state as RelayPipeState) === 'ended') return;
      if (next === 'waiting' && type === RELAY_RECORD_DATA) { close(RELAY_CLOSE_REASON_PROTOCOL_ERROR, 'Data on a waiting pipe.'); return; }
      handle(type, body);
    }
  }

  const duplex: ByteDuplex = {
    write(bytes) {
      if (state !== 'attached' || ending || bytes.length === 0) return;
      queue.push(bytes);
      queuedBytes += bytes.length;
      flush();
    },
    bufferedBytes: () => queuedBytes,
    onData(cb) {
      onData = cb;
      const waited = early;
      early = [];
      for (const bytes of waited) cb(bytes);
    },
    onEnd(cb) {
      onStreamEnd = cb;
      if (state === 'ended') cb(endFailure);
    },
    end() {
      if (state === 'ended' || ending) return;
      ending = true;
      if (queuedBytes === 0) { close(endReason); return; }
      flushLimit.set(clock.now() + RELAY_FLUSH_MS);
    },
    // The codec asks for this only when the peer is not reading.
    destroy: () => close(RELAY_CLOSE_REASON_SLOW_CONSUMER),
  };

  lifetime.set(startedAt + limits.ms);
  if (client) {
    rekeyDue.set(startedAt + limits.dueMs);
    ping.set(startedAt + pingInterval());
    sendRecord(RELAY_RECORD_OPEN, client.openBody ?? NO_BODY);
  }

  return {
    get state() { return state; },
    receive,
    writable: flush,
    duplex,
    attach: () => settle('attached'),
    wait: () => settle('waiting'),
    resolve(status) {
      if (!host || state !== 'waiting') return;
      if (sendRecord(RELAY_RECORD_RESULT, Buffer.of(status))) close(RELAY_CLOSE_REASON_NORMAL);
    },
    setActive(next) {
      if (!client || state === 'ended' || active === next) return;
      active = next;
      // With a ping out, the next is not due until something arrives.
      if (!pongWait.running) ping.set(Math.max(clock.now(), lastAcceptedAt + pingInterval()));
    },
    setEndReason(reason) { endReason = reason; },
    close,
    ended(by, detail) { finish({ by, ...(detail ? { detail } : {}) }); },
    get timers() { return { acknowledge: acknowledge.running, deadPeer: deadPeer.running }; },
  };
}
