// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  HOST_SLOW_CONSUMER_BYTES,
  RELAY_CLOSE_REASON_NORMAL,
  RELAY_CLOSE_REASON_PROTOCOL_ERROR,
  RELAY_CLOSE_REASON_REKEY,
  RELAY_CLOSE_REASON_SLOW_CONSUMER,
  RELAY_CLOSE_REASON_TIMED_OUT,
  RELAY_FRAME_RECORD,
  RELAY_FRAME_RESET,
  RELAY_RECORD_ACK,
  RELAY_RECORD_CLOSE,
  RELAY_RECORD_DATA,
  RELAY_RECORD_OPEN,
  RELAY_RECORD_PING,
  RELAY_RECORD_PONG,
  RELAY_RECORD_RESULT,
  RELAY_RESULT_APPROVED,
  type HostFrame,
  type RelayFrameKind,
} from '@nimbalyst/collab-protocol';

import { createHostLinePipe, openClientLinePipe } from '../../pipe';
import { RelayCipher, RelayTransportKeys } from '../noise';
import { REKEY_LIMITS, createRecordPipe, type ClientPipeOptions, type HostPipeOptions, type RelayPipeEnd, type RelayRecordPipe } from '../recordPipe';
import { createFakeClock, type FakeClock } from './fakeClock';
import golden from '../../../../../../collab-protocol/fixtures/relayPipe/records.json';

/** Fixed test keys: k1 encrypts client to host, k2 host to client. */
const K1 = Buffer.alloc(32, 0x11);
const K2 = Buffer.alloc(32, 0x22);
const NAMES: Record<number, string> = { 0: 'data', 1: 'ack', 2: 'open', 3: 'ping', 4: 'pong', 5: 'close', 6: 'result' };

function clientKeys(sent = 0n, accepted = 0n): RelayTransportKeys {
  return new RelayTransportKeys({ send: new RelayCipher(K1, sent), receive: new RelayCipher(K2, accepted) }, Buffer.alloc(32));
}
function hostKeys(sent = 0n, accepted = 0n): RelayTransportKeys {
  return new RelayTransportKeys({ send: new RelayCipher(K2, sent), receive: new RelayCipher(K1, accepted) }, Buffer.alloc(32));
}

interface Seen { at: number; type: string; received: number; body: Buffer }

/** Reads one direction with its own cipher, as the peer would. */
function reader(key: Buffer, clock: FakeClock, from = 0n) {
  const cipher = new RelayCipher(key, from);
  const seen: Seen[] = [];
  const start = clock.now();
  return {
    seen,
    read(ciphertext: Uint8Array) {
      const plaintext = cipher.decrypt(ciphertext);
      seen.push({ at: clock.now() - start, type: NAMES[plaintext[0]], received: Number(plaintext.readBigUInt64BE(1)), body: Buffer.from(plaintext.subarray(9)) });
    },
    count: (type: string) => seen.filter((record) => record.type === type).length,
    types: () => seen.map((record) => record.type),
  };
}

/** A peer that is only its cipher: it sends whatever plaintext a test gives it. */
function rawPeer(key: Buffer, from = 0n) {
  const cipher = new RelayCipher(key, from);
  return (type: number, received: number | bigint, body: Uint8Array = Buffer.alloc(0)) => {
    const plaintext = Buffer.alloc(9 + body.length);
    plaintext[0] = type;
    plaintext.writeBigUInt64BE(BigInt(received), 1);
    plaintext.set(body, 9);
    return cipher.encrypt(plaintext);
  };
}

const always = { hasRoomForData: () => true, wantRoom: () => {} };

/** Both pipes with nothing between them but a queue: no delay, no loss, no re-entry. */
function pair(options: { client?: Partial<ClientPipeOptions>; host?: Partial<HostPipeOptions>; answer?: 'attach' | 'wait' } = {}) {
  const clock = createFakeClock();
  const wire: Array<() => void> = [];
  // Held until both pipes exist: a client's `open` leaves while it is being made.
  let pumping = true;
  const pump = () => {
    if (pumping) return;
    pumping = true;
    for (let next = wire.shift(); next; next = wire.shift()) next();
    pumping = false;
  };
  const fromClient = reader(K1, clock);
  const fromHost = reader(K2, clock);
  const ends: { client: RelayPipeEnd | null; host: RelayPipeEnd | null } = { client: null, host: null };
  /** Set to change what happens to a record on its way. */
  const faults: { toHost?: (ciphertext: Uint8Array, deliver: (c: Uint8Array) => void) => void; toClient?: (ciphertext: Uint8Array, deliver: (c: Uint8Array) => void) => void } = {};
  let client!: RelayRecordPipe;
  const host: RelayRecordPipe = createRecordPipe({
    side: 'host', joining: false, keys: hostKeys(), clock,
    transport: {
      ...always,
      send: (_kind, payload) => {
        if (_kind === RELAY_FRAME_RECORD) fromHost.read(payload);
        const deliver = (c: Uint8Array) => { wire.push(() => client.receive(c)); pump(); };
        if (faults.toClient) faults.toClient(payload, deliver); else deliver(payload);
      },
    },
    onOpen: () => { if (options.answer === 'wait') host.wait(); else host.attach(); },
    onEnd: (end) => { ends.host = end; },
    ...options.host,
  });
  client = createRecordPipe({
    side: 'client', waiting: options.answer === 'wait', keys: clientKeys(), clock,
    transport: {
      ...always,
      send: (_kind, payload) => {
        fromClient.read(payload);
        const deliver = (c: Uint8Array) => { wire.push(() => host.receive(c)); pump(); };
        if (faults.toHost) faults.toHost(payload, deliver); else deliver(payload);
      },
    },
    onEnd: (end) => { ends.client = end; },
    ...options.client,
  });
  pumping = false;
  pump();
  return { clock, client, host, fromClient, fromHost, ends, faults, pump };
}

const HOUR = 3_600_000;

describe('records', () => {
  it('equal the pinned bytes for each type (T6.1)', () => {
    const clock = createFakeClock();
    const out: Record<string, string[]> = { client: [], host: [], waiting: [] };
    const collect = (name: string) => ({ ...always, send: (_k: RelayFrameKind, payload: Uint8Array) => { out[name].push(Buffer.from(payload).toString('hex')); } });
    const toHost = rawPeer(K1);
    const toClient = rawPeer(K2);
    const host = createRecordPipe({ side: 'host', joining: false, keys: hostKeys(), clock, transport: collect('host'), onOpen: () => host.attach(), onEnd: () => {} });
    host.receive(toHost(RELAY_RECORD_OPEN, 0)); // ack
    host.duplex.write(Buffer.from('from the host')); // data
    host.receive(toHost(RELAY_RECORD_PING, 2)); // pong
    host.close(RELAY_CLOSE_REASON_REKEY); // close
    const client = createRecordPipe({ side: 'client', waiting: false, keys: clientKeys(), clock, transport: collect('client'), onEnd: () => {} }); // open
    client.duplex.write(Buffer.from('from the client')); // data
    client.receive(toClient(RELAY_RECORD_DATA, 2, Buffer.from('x')));
    clock.advance(10_000); // ack
    clock.advance(290_000); // ping
    client.close(RELAY_CLOSE_REASON_NORMAL); // close
    const waiting = createRecordPipe({ side: 'host', joining: true, keys: hostKeys(), clock, transport: collect('waiting'), onOpen: () => waiting.wait(), onEnd: () => {} });
    waiting.receive(rawPeer(K1)(RELAY_RECORD_OPEN, 0, Buffer.alloc(16, 0xa0)));
    waiting.resolve(RELAY_RESULT_APPROVED); // ack, result, close
    expect(out).toEqual(golden.records);
  });

  it('counts the open in the host\'s first record (T6.3)', () => {
    const { fromHost } = pair();
    expect(fromHost.seen).toMatchObject([{ type: 'ack', received: 1 }]);
  });

  it('carries a 514,444-byte frame in 8 records, and any cut gives the same frame (T6.4)', async () => {
    const lab = pair();
    const received: HostFrame[] = [];
    const opening = openClientLinePipe(lab.client.duplex, { setTimer: lab.clock.setTimer, clearTimer: lab.clock.clearTimer });
    const host = createHostLinePipe(lab.host.duplex);
    (await opening).onFrame((frame) => received.push(frame));
    const shell = JSON.stringify({ type: 'page', text: '' }).length;
    const frame = { type: 'page', text: 'a'.repeat(514_444 - shell) } as unknown as HostFrame;
    expect(JSON.stringify(frame).length).toBe(514_444);
    const before = lab.fromHost.count('data');
    host.send(frame);
    expect(lab.fromHost.count('data') - before).toBe(8);
    expect(received).toEqual([frame]);
    // The same bytes, cut elsewhere by whoever writes them.
    const line = Buffer.from(`${JSON.stringify(frame)}\n`);
    for (let at = 0, size = 1; at < line.length; at += size, size = (size * 7 + 13) % 90_001 + 1) lab.host.duplex.write(line.subarray(at, at + size));
    expect(received).toEqual([frame, frame]);
  });
});

describe('what closes a pipe (T6.2)', () => {
  type Send = ReturnType<typeof rawPeer>;
  const empty = Buffer.alloc(0);

  function attachedHost() {
    const clock = createFakeClock();
    const sent: Array<{ kind: number; payload: Uint8Array }> = [];
    let end: RelayPipeEnd | null = null;
    const host = createRecordPipe({ side: 'host', joining: false, keys: hostKeys(), clock, transport: { ...always, send: (kind, payload) => { sent.push({ kind, payload }); } }, onOpen: () => host.attach(), onEnd: (e) => { end = e; } });
    const send = rawPeer(K1);
    return { host, send, sent, clock, end: () => end };
  }
  function openedClient(waiting = false) {
    const clock = createFakeClock();
    const sent: Array<{ kind: number; payload: Uint8Array }> = [];
    let end: RelayPipeEnd | null = null;
    const client = createRecordPipe({ side: 'client', waiting, keys: clientKeys(), clock, transport: { ...always, send: (kind, payload) => { sent.push({ kind, payload }); } }, onEnd: (e) => { end = e; } });
    return { client, send: rawPeer(K2), sent, clock, end: () => end };
  }

  const toHost: Array<[string, (send: Send) => Uint8Array[]]> = [
    ['a flipped bit', (send) => { const c = send(RELAY_RECORD_DATA, 1, Buffer.from('x')); c[3] ^= 1; return [c]; }],
    ['type 0x07', (send) => [send(7, 1)]],
    ['a data body of 0 bytes', (send) => [send(RELAY_RECORD_DATA, 1)]],
    ['an ack with a body', (send) => [send(RELAY_RECORD_ACK, 1, Buffer.of(0))]],
    ['a ping with a body', (send) => [send(RELAY_RECORD_PING, 1, Buffer.of(0))]],
    ['a close with 2 bytes', (send) => [send(RELAY_RECORD_CLOSE, 1, Buffer.of(1, 1))]],
    ['received going down', (send) => [send(RELAY_RECORD_ACK, 1), send(RELAY_RECORD_ACK, 0)]],
    ['received above what was sent', (send) => [send(RELAY_RECORD_ACK, 2)]],
    ['received far above what was sent', (send) => [send(RELAY_RECORD_ACK, 2n ** 64n - 1n)]],
    ['open twice', (send) => [send(RELAY_RECORD_OPEN, 1)]],
    ['pong from the client', (send) => [send(RELAY_RECORD_PONG, 1)]],
    ['result from the client', (send) => [send(RELAY_RECORD_RESULT, 1, Buffer.of(1))]],
    ['a record dropped', (send) => { send(RELAY_RECORD_PING, 1); return [send(RELAY_RECORD_PING, 1)]; }],
    ['a record repeated', (send) => { const c = send(RELAY_RECORD_ACK, 1); return [c, c]; }],
    ['a record swapped with its neighbour', (send) => { const a = send(RELAY_RECORD_ACK, 1); const b = send(RELAY_RECORD_ACK, 1); return [b, a]; }],
    ['a record with no room for its header', () => { const cipher = new RelayCipher(K1, 1n); return [cipher.encrypt(Buffer.alloc(8))]; }],
  ];
  it.each(toHost)('at an attached host: %s', (_name, make) => {
    const { host, send, sent, end } = attachedHost();
    host.receive(send(RELAY_RECORD_OPEN, 0));
    expect(host.state).toBe('attached');
    const delivered: Uint8Array[] = [];
    host.duplex.onData((bytes) => delivered.push(bytes));
    for (const record of make(send)) host.receive(record);
    expect(host.state).toBe('ended');
    expect(end()).toMatchObject({ by: 'local', reason: RELAY_CLOSE_REASON_PROTOCOL_ERROR, beforeOpen: false });
    expect(delivered).toEqual([]);
    const from = createFakeClock();
    const read = reader(K2, from);
    for (const { payload } of sent) read.read(payload);
    expect(read.seen.at(-1)).toMatchObject({ type: 'close', body: Buffer.of(3) });
    // Nothing more leaves an ended pipe, whatever is asked of it.
    const count = sent.length;
    host.receive(send(RELAY_RECORD_PING, 1));
    host.duplex.write(Buffer.from('x'));
    host.close(1);
    host.duplex.end();
    expect(sent.length).toBe(count);
  });

  it.each([
    ['ping from the host', (send: Send) => send(RELAY_RECORD_PING, 1)],
    ['open from the host', (send: Send) => send(RELAY_RECORD_OPEN, 1)],
    ['a result on an attached pipe', (send: Send) => send(RELAY_RECORD_RESULT, 1, Buffer.of(1))],
  ])('at a client: %s', (_name, make) => {
    const { client, send, end } = openedClient();
    client.receive(make(send));
    expect(end()).toMatchObject({ by: 'local', reason: RELAY_CLOSE_REASON_PROTOCOL_ERROR });
  });

  it('at a waiting client: data, a second result, a result with no meaning', () => {
    for (const make of [
      (send: Send) => [send(RELAY_RECORD_DATA, 1, Buffer.of(1))],
      (send: Send) => [send(RELAY_RECORD_RESULT, 1, Buffer.of(1)), send(RELAY_RECORD_RESULT, 1, Buffer.of(1))],
      (send: Send) => [send(RELAY_RECORD_RESULT, 1, Buffer.of(4))],
      (send: Send) => [send(RELAY_RECORD_RESULT, 1, empty)],
    ]) {
      const { client, send, end } = openedClient(true);
      for (const record of make(send)) client.receive(record);
      expect(end()).toMatchObject({ by: 'local', reason: RELAY_CLOSE_REASON_PROTOCOL_ERROR });
    }
  });

  it.each([
    ['data first', (send: Send) => send(RELAY_RECORD_DATA, 0, Buffer.of(1))],
    ['an open of 5 bytes', (send: Send) => send(RELAY_RECORD_OPEN, 0, Buffer.alloc(5))],
    ['an open of 16 bytes with no join', (send: Send) => send(RELAY_RECORD_OPEN, 0, Buffer.alloc(16))],
  ])('a first record that is not a valid open: %s gets close 3', (_name, make) => {
    const { host, send, sent, end } = attachedHost();
    host.receive(make(send));
    expect(end()).toMatchObject({ by: 'local', beforeOpen: true });
    expect(sent).toHaveLength(1);
    const read = reader(K2, createFakeClock());
    read.read(sent[0].payload);
    expect(read.seen).toMatchObject([{ type: 'close', body: Buffer.of(3) }]);
  });

  it('a first record that does not decrypt gets reset 2', () => {
    const { host, sent, end } = attachedHost();
    host.receive(Buffer.alloc(40));
    expect(end()).toMatchObject({ beforeOpen: true });
    expect(sent.map(({ kind, payload }) => [kind, [...payload]])).toEqual([[RELAY_FRAME_RESET, [2]]]);
  });

  it('data past the window that was never acknowledged', () => {
    const { host, send, clock, end } = attachedHost();
    host.receive(send(RELAY_RECORD_OPEN, 0));
    // 2 MiB is a peer using its whole window; one byte more is not.
    for (let sent = 0; sent < 2 * 1024 * 1024; sent += 65_510) host.receive(send(RELAY_RECORD_DATA, 1, Buffer.alloc(Math.min(65_510, 2 * 1024 * 1024 - sent), 1)));
    expect(end()).toBeNull();
    host.receive(send(RELAY_RECORD_DATA, 1, Buffer.of(1)));
    expect(end()).toMatchObject({ reason: RELAY_CLOSE_REASON_PROTOCOL_ERROR });
    expect(clock.pending).toBe(0);
  });
});

describe('acknowledgement and timers', () => {
  it('an idle pipe for an hour is 13 records each way, exactly as worked (T6.5)', () => {
    const lab = pair();
    lab.clock.advance(HOUR);
    const pings = Array.from({ length: 12 }, (_, i) => i + 1);
    expect(lab.fromClient.seen.map(({ at, type, received }) => [at, type, received])).toEqual([[0, 'open', 0], ...pings.map((k) => [k * 300_000, 'ping', k])]);
    expect(lab.fromHost.seen.map(({ at, type, received }) => [at, type, received])).toEqual([[0, 'ack', 1], ...pings.map((k) => [k * 300_000, 'pong', k + 1])]);
    expect(lab.client.timers).toEqual({ acknowledge: false, deadPeer: false });
    expect(lab.host.timers).toEqual({ acknowledge: false, deadPeer: false });
  });

  it('an active one is 121 each way, with one ack (T6.5)', () => {
    const lab = pair();
    lab.client.setActive(true);
    lab.clock.advance(HOUR);
    expect(lab.fromClient.types()).toEqual(['open', ...Array(120).fill('ping')]);
    expect(lab.fromHost.types()).toEqual(['ack', ...Array(120).fill('pong')]);
    expect(lab.client.timers).toEqual({ acknowledge: false, deadPeer: false });
  });

  it('one data record each way with no reply is one ack each way, 10 seconds later (T6.6)', () => {
    const lab = pair();
    lab.clock.advance(1_000);
    lab.host.duplex.write(Buffer.from('h'));
    lab.clock.advance(20_000);
    lab.client.duplex.write(Buffer.from('c'));
    lab.clock.advance(HOUR);
    const acks = (seen: Seen[]) => seen.filter((record) => record.type === 'ack').map((record) => record.at);
    expect(acks(lab.fromClient.seen)).toEqual([11_000]);
    expect(acks(lab.fromHost.seen)).toEqual([0, 31_000]);
    expect(new Set(lab.fromClient.types())).toEqual(new Set(['open', 'data', 'ack', 'ping']));
    expect(new Set(lab.fromHost.types())).toEqual(new Set(['ack', 'data', 'pong']));
    expect(lab.ends).toEqual({ client: null, host: null });
  });

  it('a page answered by a request within 50 ms needs no ack, however large the page (T6.6)', () => {
    for (const size of [514 * 1024, 1_500_000]) {
      const lab = pair();
      for (let round = 0; round < 5; round++) {
        lab.host.duplex.write(Buffer.alloc(size, 1));
        lab.clock.advance(49);
        lab.client.duplex.write(Buffer.from('pull'));
        lab.clock.advance(20);
      }
      expect(lab.fromClient.count('ack')).toBe(0);
      // The one that answered `open`.
      expect(lab.fromHost.count('ack')).toBe(1);
    }
  });

  it('32 records or 1 MiB owed is acknowledged 50 ms later', () => {
    const many = pair();
    for (let i = 0; i < 31; i++) many.host.duplex.write(Buffer.of(i));
    many.clock.advance(1_000);
    expect(many.fromClient.count('ack')).toBe(0);
    many.host.duplex.write(Buffer.of(31));
    many.clock.advance(49);
    expect(many.fromClient.count('ack')).toBe(0);
    many.clock.advance(1);
    expect(many.fromClient.seen.at(-1)).toMatchObject({ type: 'ack', received: 33 });
    const large = pair();
    large.host.duplex.write(Buffer.alloc(1024 * 1024));
    large.clock.advance(50);
    expect(large.fromClient.count('ack')).toBe(1);
    large.clock.advance(60_000);
    expect(large.fromClient.count('ack')).toBe(1);
  });

  it('timer D: an open never answered, and data never covered, close at 30 seconds (T6.7)', () => {
    const silent = pair({ host: { onOpen: () => {} } });
    silent.clock.advance(29_999);
    expect(silent.ends.client).toBeNull();
    silent.clock.advance(1);
    expect(silent.ends.client).toMatchObject({ by: 'local', reason: RELAY_CLOSE_REASON_TIMED_OUT });

    // A host whose data is not counted, by a client that is otherwise there.
    const clock = createFakeClock();
    let end: RelayPipeEnd | null = null;
    const send = rawPeer(K1);
    const host = createRecordPipe({ side: 'host', joining: false, keys: hostKeys(), clock, transport: { ...always, send: () => {} }, onOpen: () => host.attach(), onEnd: (e) => { end = e; } });
    host.receive(send(RELAY_RECORD_OPEN, 0));
    host.duplex.write(Buffer.of(1));
    clock.advance(20_000);
    host.receive(send(RELAY_RECORD_PING, 1)); // accepted, but it counts only the ack
    clock.advance(29_999);
    expect(end).toBeNull();
    clock.advance(1);
    expect(end).toMatchObject({ by: 'local', reason: RELAY_CLOSE_REASON_TIMED_OUT });
  });

  it('timer Q: a ping with no answer closes at 15 seconds (T6.7)', () => {
    const lab = pair();
    lab.faults.toHost = () => {};
    lab.clock.advance(314_999);
    expect(lab.fromClient.count('ping')).toBe(1);
    expect(lab.ends.client).toBeNull();
    lab.clock.advance(1);
    expect(lab.ends.client).toMatchObject({ by: 'local', reason: RELAY_CLOSE_REASON_TIMED_OUT });
  });

  it('timer I: a silent peer is closed at 11 minutes, or 90 seconds on a waiting pipe (T6.7)', () => {
    for (const [answer, after] of [['attach', 660_000], ['wait', 90_000]] as const) {
      const lab = pair({ answer });
      lab.clock.advance(5_000);
      lab.faults.toHost = () => {};
      lab.clock.advance(after - 5_001);
      expect(lab.ends.host).toBeNull();
      lab.clock.advance(1);
      expect(lab.ends.host).toMatchObject({ by: 'local', reason: RELAY_CLOSE_REASON_TIMED_OUT });
    }
  });

  it('a record accepted at the instant a timer is due is handled first', () => {
    const lab = pair();
    lab.client.setActive(true);
    // The ping goes out at 30 s and its answer arrives at the very instant the wait for it ends.
    lab.faults.toClient = (record, deliver) => { lab.clock.setTimer(() => deliver(record), 15_000); };
    lab.clock.advance(45_000);
    expect(lab.ends.client).toBeNull();
    expect(lab.fromClient.count('ping')).toBe(1);
  });

  it('becoming active makes a ping due from the last record, not from now (T6.9)', () => {
    const late = pair();
    late.clock.advance(200_000);
    late.client.setActive(true);
    late.clock.advance(0);
    expect(late.fromClient.seen.at(-1)).toMatchObject({ type: 'ping', at: 200_000 });
    const early = pair();
    early.clock.advance(10_000);
    early.client.setActive(true);
    early.clock.advance(19_999);
    expect(early.fromClient.count('ping')).toBe(0);
    early.clock.advance(1);
    expect(early.fromClient.seen.at(-1)).toMatchObject({ type: 'ping', at: 30_000 });
    // And back: the next is due at the idle interval again.
    early.client.setActive(false);
    early.clock.advance(299_999);
    expect(early.fromClient.count('ping')).toBe(1);
    early.clock.advance(1);
    expect(early.fromClient.count('ping')).toBe(2);
  });
});

describe('the window (T6.8)', () => {
  it('sends 2 MiB to a peer that never acknowledges, buffers the rest, and closes as a slow consumer at 8 MiB', () => {
    const clock = createFakeClock();
    const fromHost = reader(K2, clock);
    let end: RelayPipeEnd | null = null;
    const raw = createRecordPipe({ side: 'host', joining: false, keys: hostKeys(), clock, transport: { ...always, send: (_k, payload) => fromHost.read(payload) }, onOpen: () => raw.attach(), onEnd: (e) => { end = e; } });
    raw.receive(rawPeer(K1)(RELAY_RECORD_OPEN, 0));
    const host = createHostLinePipe(raw.duplex);
    const dataBytes = () => fromHost.seen.reduce((sum, record) => sum + (record.type === 'data' ? record.body.length : 0), 0);
    const frame = { type: 'page', text: 'a'.repeat(500_000) } as unknown as HostFrame;
    let written = 'nimbalyst-host framing=1\n'.length;
    while (!host.closed) {
      host.send(frame);
      written += JSON.stringify(frame).length + 1;
      if (!host.closed) {
        expect(raw.duplex.bufferedBytes()).toBe(Math.max(0, written - 2 * 1024 * 1024));
        expect(raw.duplex.bufferedBytes()).toBeLessThanOrEqual(HOST_SLOW_CONSUMER_BYTES);
      }
    }
    expect(written - 2 * 1024 * 1024).toBeGreaterThan(HOST_SLOW_CONSUMER_BYTES);
    expect(dataBytes()).toBe(2 * 1024 * 1024);
    expect(end).toMatchObject({ by: 'local', reason: RELAY_CLOSE_REASON_SLOW_CONSUMER });
    expect(fromHost.seen.at(-1)).toMatchObject({ type: 'close', body: Buffer.of(4) });
  });

  it('continues as the peer acknowledges, and loses nothing of 20 MiB', () => {
    const lab = pair();
    const total = 20 * 1024 * 1024;
    let received = 0;
    lab.client.duplex.onData((bytes) => { received += bytes.length; });
    lab.host.duplex.write(Buffer.alloc(total, 5));
    lab.clock.advance(2_000);
    expect(received).toBe(total);
    expect(lab.host.duplex.bufferedBytes()).toBe(0);
    // One acknowledgement per window or so, not per record.
    expect(lab.fromClient.count('ack')).toBeLessThanOrEqual(11);
  });

  it('end() lets what is buffered leave first, within a bound', () => {
    const lab = pair();
    let received = 0;
    lab.client.duplex.onData((bytes) => { received += bytes.length; });
    lab.host.duplex.write(Buffer.alloc(5 * 1024 * 1024, 5));
    lab.host.duplex.end();
    expect(lab.ends.host).toBeNull();
    lab.clock.advance(1_000);
    expect(received).toBe(5 * 1024 * 1024);
    expect(lab.ends.client).toMatchObject({ by: 'peer', reason: RELAY_CLOSE_REASON_NORMAL });
    const stuck = pair();
    stuck.faults.toHost = () => {};
    stuck.host.duplex.write(Buffer.alloc(5 * 1024 * 1024, 5));
    stuck.host.duplex.end();
    stuck.clock.advance(5_000);
    expect(stuck.ends.host).toMatchObject({ by: 'local', reason: RELAY_CLOSE_REASON_NORMAL });
  });
});

describe('ceilings (T6.11)', () => {
  const LAST = 2n ** 20n - 1n;

  function hostAt(sent: bigint, accepted: bigint, limits = {}) {
    const clock = createFakeClock();
    const fromHost = reader(K2, clock, sent);
    let end: RelayPipeEnd | null = null;
    // Counters are the ciphers' own, so a pipe can start far into its life. Its `open` is record `accepted`.
    const host = createRecordPipe({ side: 'host', joining: false, keys: hostKeys(sent, accepted), clock, limits, transport: { ...always, send: (_k, payload) => fromHost.read(payload) }, onOpen: () => host.attach(), onEnd: (e) => { end = e; } });
    return { clock, host, fromHost, end: () => end, send: rawPeer(K1, accepted) };
  }

  it('the last counter carries only a close for rekey', () => {
    expect(REKEY_LIMITS).toMatchObject({ records: 1_048_576, bytes: 17_179_869_184, ms: 86_400_000, dueRecords: 786_432, dueBytes: 12_884_901_888, dueMs: 64_800_000 });
    const lab = hostAt(LAST - 1n, 0n);
    lab.host.receive(lab.send(RELAY_RECORD_OPEN, 0)); // the ack takes 2^20 - 2
    expect(lab.fromHost.types()).toEqual(['ack']);
    lab.host.duplex.write(Buffer.from('x'));
    expect(lab.fromHost.seen.slice(1)).toMatchObject([{ type: 'close', body: Buffer.of(RELAY_CLOSE_REASON_REKEY) }]);
    expect(lab.end()).toMatchObject({ by: 'local', reason: RELAY_CLOSE_REASON_REKEY });
    // Another reason for closing there is still said as rekey.
    const closing = hostAt(LAST - 1n, 0n);
    closing.host.receive(closing.send(RELAY_RECORD_OPEN, 0));
    closing.host.close(RELAY_CLOSE_REASON_NORMAL);
    expect(closing.fromHost.seen.at(-1)).toMatchObject({ type: 'close', body: Buffer.of(RELAY_CLOSE_REASON_REKEY) });
  });

  it('a receiver closes on data with the last counter, and accepts a close with it', () => {
    const data = hostAt(0n, LAST - 1n);
    data.host.receive(data.send(RELAY_RECORD_OPEN, 0));
    data.host.receive(data.send(RELAY_RECORD_DATA, 1, Buffer.of(1)));
    expect(data.end()).toMatchObject({ by: 'local', reason: RELAY_CLOSE_REASON_PROTOCOL_ERROR });
    const closed = hostAt(0n, LAST - 1n);
    closed.host.receive(closed.send(RELAY_RECORD_OPEN, 0));
    closed.host.receive(closed.send(RELAY_RECORD_CLOSE, 1, Buffer.of(RELAY_CLOSE_REASON_REKEY)));
    expect(closed.end()).toMatchObject({ by: 'peer', reason: RELAY_CLOSE_REASON_REKEY });
  });

  it('the same for the record that would pass the byte ceiling', () => {
    // The ack is 25 bytes, a record of 100 is 125: 25 + 125 = 150 fits, one more byte does not.
    const sender = hostAt(0n, 0n, { bytes: 150 });
    sender.host.receive(sender.send(RELAY_RECORD_OPEN, 0));
    sender.host.duplex.write(Buffer.alloc(100));
    expect(sender.fromHost.types()).toEqual(['ack', 'data']);
    sender.host.duplex.write(Buffer.of(1));
    expect(sender.fromHost.seen.slice(2)).toMatchObject([{ type: 'close', body: Buffer.of(RELAY_CLOSE_REASON_REKEY) }]);
    const receiver = hostAt(0n, 0n, { bytes: 150 });
    receiver.host.receive(receiver.send(RELAY_RECORD_OPEN, 0));
    receiver.host.receive(receiver.send(RELAY_RECORD_DATA, 1, Buffer.alloc(100)));
    expect(receiver.end()).toBeNull();
    receiver.host.receive(receiver.send(RELAY_RECORD_DATA, 1, Buffer.of(1)));
    expect(receiver.end()).toMatchObject({ by: 'local' });
  });

  it('each side closes for rekey 24 hours after its handshake', () => {
    for (const quiet of ['client', 'host'] as const) {
      const lab = pair();
      // The other side's own timer is due at the same instant; hold its close back to see this one's.
      lab.clock.advance(24 * HOUR - 1);
      expect(lab.ends).toEqual({ client: null, host: null });
      lab.faults[quiet === 'client' ? 'toHost' : 'toClient'] = () => {};
      lab.clock.advance(1);
      const other = quiet === 'client' ? 'client' : 'host';
      expect(lab.ends[other]).toMatchObject({ reason: RELAY_CLOSE_REASON_REKEY });
    }
  });

  it('says once that a rekey is due, at three quarters of each ceiling', () => {
    const told: number[] = [];
    const clock = createFakeClock();
    const start = (sent: bigint, limits = {}) => createRecordPipe({ side: 'client', waiting: false, keys: clientKeys(sent), clock, limits, transport: { ...always, send: () => {} }, onEnd: () => {}, onRekeyDue: () => told.push(clock.now()) });
    const byRecords = start(786_430n);
    expect(told).toHaveLength(0);
    byRecords.duplex.write(Buffer.of(1));
    byRecords.duplex.write(Buffer.of(1));
    expect(told).toHaveLength(1);
    byRecords.close(1);
    const byBytes = start(0n, { dueBytes: 100 });
    byBytes.duplex.write(Buffer.alloc(50));
    expect(told).toHaveLength(2);
    byBytes.close(1);
    const lab = pair({ client: { onRekeyDue: () => told.push(lab.clock.now()) } });
    lab.clock.advance(18 * HOUR - 1);
    expect(told).toHaveLength(2);
    lab.clock.advance(1);
    expect(told).toHaveLength(3);
    lab.clock.advance(HOUR);
    expect(told).toHaveLength(3);
  });
});

describe('the waiting state', () => {
  it('lives by ping and pong, then ends with one result and a close', () => {
    const results: number[] = [];
    const lab = pair({ answer: 'wait', client: { onResult: (status) => results.push(status) } });
    lab.clock.advance(240_000);
    expect(lab.fromClient.types()).toEqual(['open', ...Array(8).fill('ping')]);
    lab.host.resolve(RELAY_RESULT_APPROVED);
    lab.host.resolve(RELAY_RESULT_APPROVED);
    expect(results).toEqual([RELAY_RESULT_APPROVED]);
    expect(lab.fromHost.types().slice(-2)).toEqual(['result', 'close']);
    expect(lab.ends.client).toMatchObject({ by: 'peer', reason: RELAY_CLOSE_REASON_NORMAL });
  });

  it('records that arrive before the host has decided are held, in order, and nothing is sent meanwhile', () => {
    const lab = pair({ host: { onOpen: () => {} } });
    const received: string[] = [];
    lab.host.duplex.onData((bytes) => received.push(Buffer.from(bytes).toString()));
    for (let i = 0; i < 40; i++) lab.client.duplex.write(Buffer.from(`${i},`));
    lab.clock.advance(9_000);
    expect(received).toEqual([]);
    expect(lab.fromHost.seen).toEqual([]);
    lab.host.attach();
    expect(received.join('')).toBe(Array.from({ length: 40 }, (_, i) => `${i},`).join(''));
    expect(lab.fromHost.seen).toMatchObject([{ type: 'ack', received: 41 }]);
  });
});
