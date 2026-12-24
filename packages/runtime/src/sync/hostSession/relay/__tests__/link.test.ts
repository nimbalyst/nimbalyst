// @vitest-environment node
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import {
  RELAY_FRAME_MESSAGE_1,
  RELAY_FRAME_RECORD,
  RELAY_FRAME_RESET,
  RELAY_PACE_BYTES,
  RELAY_PACE_FRAMES,
  cleanDeviceName,
} from '@nimbalyst/collab-protocol';

import { createRelayDevice } from '../device';
import { openRelayLink, relaySocketUrl, type RelayLink, type RelaySocketEvents } from '../link';
import { createPacer } from '../pacer';
import { createWsRelaySocketFactory, type WsConstructor } from '../nodeSocket';
import { decodeRelayFrame, encodeRelayFrame, parseHelloPayload, parseReplyPayload, parseRoomMessage } from '../wire';
import { createFakeClock, type FakeClock } from './fakeClock';
import { createForwarder } from './forwarder';

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../collab-protocol/fixtures/relay');
const fixtureText = (name: string) => readFileSync(path.join(fixtures, `${name}.json`), 'utf8');
const fixture = (name: string) => JSON.parse(fixtureText(name));

const PEER = 'b0b1b2b3b4b5b6b7b8b9babbbcbdbebf';
const OTHER = 'd0d1d2d3d4d5d6d7d8d9dadbdcdddedf';
const PIPE = 'c0c1c2c3c4c5c6c7c8c9cacbcccdcecf';
const ACCESS = { origin: 'https://relay.example.test', roomPath: '/sync/org:o:user:u:relay', token: 'tok-secret' };

/** A link over a socket the test is the other end of. */
async function bareLink(clock: FakeClock, socket: { ping?: boolean; pong?: boolean } = {}) {
  const sent: Array<string | Buffer> = [];
  const pings: number[] = [];
  let events!: RelaySocketEvents;
  let request!: { url: string; headers: Record<string, string> };
  let closes = 0;
  const opening = openRelayLink({
    ...ACCESS, device: 'desktop-1', kind: 'desktop', name: 'Desk', clock,
    socket: (asked, given) => {
      request = asked;
      events = given;
      return {
        send: (data) => { sent.push(typeof data === 'string' ? data : Buffer.from(data)); },
        close: () => { closes += 1; },
        ...(socket.ping ? { ping: () => { pings.push(clock.now()); } } : {}),
        ...(socket.pong ? { reportsPong: true } : {}),
      };
    },
  });
  const endpoint = new URL(request.url).searchParams.get('endpoint')!;
  const peer = (id: string) => ({ endpoint: id, device: 'host_1', kind: 'host', name: '', auth: 'host', connectedAt: 1 });
  events.text(JSON.stringify({ type: 'relayReady', v: 1, endpoint, peers: [peer(PEER), peer(OTHER)], limits: {} }));
  const link = await opening;
  return { link, events, sent, pings, request, endpoint, closes: () => closes };
}

describe('the envelope', () => {
  const golden = fixture('envelope') as { sender: string; frames: Array<{ kind: number; destination: string; pipe: string; sentHeader: string; deliveredHeader: string; payload?: string; payloadPattern?: { length: number; modulus: number } }> };

  it('writes and reads the golden headers (T4.9, T3.3)', () => {
    for (const frame of golden.frames) {
      const payload = frame.payload !== undefined ? Buffer.from(frame.payload, 'hex') : Buffer.from(Array.from({ length: frame.payloadPattern!.length }, (_, i) => i % frame.payloadPattern!.modulus));
      const bytes = encodeRelayFrame({ kind: frame.kind as never, endpoint: frame.destination, pipe: frame.pipe, payload });
      expect(bytes.subarray(0, 36).toString('hex')).toBe(frame.sentHeader);
      const read = decodeRelayFrame(Buffer.concat([Buffer.from(frame.deliveredHeader, 'hex'), payload]))!;
      expect({ ...read, payload: Buffer.from(read.payload).equals(payload) }).toEqual({ kind: frame.kind, endpoint: golden.sender, pipe: frame.pipe, payload: true });
    }
  });

  it('drops what a device does not accept, and matches a frame by endpoint and pipe together (T4.8)', async () => {
    const lab = await bareLink(createFakeClock());
    const got: string[] = [];
    lab.link.open(PEER, PIPE, { frame: (kind, payload) => got.push(`${kind}:${Buffer.from(payload).toString()}`), gone: () => got.push('gone') });
    const good = encodeRelayFrame({ kind: RELAY_FRAME_RECORD, endpoint: PEER, pipe: PIPE, payload: Buffer.from('x') });
    const broken = (change: (bytes: Buffer) => void) => { const copy = Buffer.from(good); change(copy); return copy; };
    lab.events.binary(good.subarray(0, 36));
    lab.events.binary(broken((b) => { b[0] = 2; }));
    lab.events.binary(broken((b) => { b[2] = 1; }));
    lab.events.binary(broken((b) => { b[1] = 9; }));
    lab.events.binary(broken((b) => { b[1] = 0; }));
    expect(got).toEqual([]);
    expect(lab.sent).toEqual([]);
    // The same pipe id from another endpoint is another pipe, and nobody has it.
    lab.events.binary(encodeRelayFrame({ kind: RELAY_FRAME_RECORD, endpoint: OTHER, pipe: PIPE, payload: Buffer.from('forged') }));
    expect(got).toEqual([]);
    lab.events.binary(good);
    expect(got).toEqual(['3:x']);
  });

  it('answers records of an unknown pair with one reset in 10 seconds, and ignores resets of one (T6.10)', async () => {
    const clock = createFakeClock();
    const lab = await bareLink(clock);
    const stray = (kind: number, payload: Buffer, pipe = PIPE) => lab.events.binary(encodeRelayFrame({ kind: kind as never, endpoint: PEER, pipe, payload }));
    const got: string[] = [];
    lab.link.open(OTHER, PIPE, { frame: (kind) => got.push(`frame ${kind}`), gone: () => got.push('gone') });
    stray(RELAY_FRAME_RESET, Buffer.of(2));
    stray(2, Buffer.alloc(64));
    stray(RELAY_FRAME_MESSAGE_1, Buffer.alloc(100));
    expect(lab.sent).toEqual([]);
    for (let i = 0; i < 5; i++) stray(RELAY_FRAME_RECORD, Buffer.alloc(30));
    expect(lab.sent).toHaveLength(1);
    expect(decodeRelayFrame(lab.sent[0] as Buffer)).toMatchObject({ kind: RELAY_FRAME_RESET, endpoint: PEER, pipe: PIPE });
    expect([...(lab.sent[0] as Buffer).subarray(36)]).toEqual([4]);
    stray(RELAY_FRAME_RECORD, Buffer.alloc(30), 'c1'.repeat(16));
    expect(lab.sent).toHaveLength(2);
    clock.advance(9_999);
    stray(RELAY_FRAME_RECORD, Buffer.alloc(30));
    expect(lab.sent).toHaveLength(2);
    clock.advance(1);
    stray(RELAY_FRAME_RECORD, Buffer.alloc(30));
    expect(lab.sent).toHaveLength(3);
    // A reset of a known pair with two bytes is no reset.
    lab.events.binary(encodeRelayFrame({ kind: RELAY_FRAME_RESET, endpoint: OTHER, pipe: PIPE, payload: Buffer.of(4, 4) }));
    expect(got).toEqual([]);
    lab.events.binary(encodeRelayFrame({ kind: RELAY_FRAME_RESET, endpoint: OTHER, pipe: PIPE, payload: Buffer.of(4) }));
    expect(got).toEqual(['frame 4']);
  });
});

describe('what the room says', () => {
  it('reads the four golden messages (T3.3)', () => {
    for (const name of ['relayReady', 'relayPeerJoined', 'relayPeerLeft', 'relayError', 'relayErrorNoFrame']) {
      expect(parseRoomMessage(fixtureText(name)), name).toEqual(fixture(name));
    }
  });

  it('ignores members and message types it does not know (T3.2)', async () => {
    const lab = await bareLink(createFakeClock());
    const ready = { ...fixture('relayReady'), later: { x: 1 } };
    ready.peers[0].later = true;
    expect(parseRoomMessage(JSON.stringify(ready))).toEqual(fixture('relayReady'));
    for (const text of ['{"type":"relayLater","x":1}', 'pong', '[]', '{"type":"relayPeerJoined"}', 'not json']) lab.events.text(text);
    expect(lab.link.closed).toBe(false);
    expect(lab.link.peers()).toHaveLength(2);
  });

  it('leaves a stated key out of the roster unless it is exactly 32 bytes (T5.9)', () => {
    const peer = fixture('relayPeerJoined');
    for (const bytes of [31, 44]) {
      const read = parseRoomMessage(JSON.stringify({ ...peer, peer: { ...peer.peer, noiseKey: Buffer.alloc(bytes, 1).toString('base64url') } }));
      expect(read).toMatchObject({ peer: { device: 'host_1' } });
      expect((read as { peer: object }).peer).not.toHaveProperty('noiseKey');
    }
  });

  it('cleans a name the way the shared table says, wherever one arrives', () => {
    for (const { sent, cleaned } of (fixture('names') as { names: Array<{ sent: string; cleaned: string }> }).names) {
      expect(cleanDeviceName(sent)).toBe(cleaned);
      expect(parseHelloPayload({ v: 1, kind: 'desktop', name: sent })).toMatchObject({ name: cleaned });
      expect(parseReplyPayload(Buffer.from(JSON.stringify({ v: 1, result: 'ok', hostName: sent })), false)).toMatchObject({ hostName: cleaned });
    }
  });

  it('ends a pair on a refusal that names it, and nothing on one that names another pipe of the same peer (T6.13)', async () => {
    const lab = await bareLink(createFakeClock());
    const ended: string[] = [];
    const other = 'c1'.repeat(16);
    lab.link.open(PEER, PIPE, { frame: () => {}, gone: () => ended.push('first') });
    lab.link.open(PEER, other, { frame: () => {}, gone: () => ended.push('second') });
    lab.events.text(JSON.stringify({ type: 'relayError', code: 'targetUnavailable', endpoint: PEER, pipe: 'c2'.repeat(16) }));
    lab.events.text(JSON.stringify({ type: 'relayError', code: 'badFrame' }));
    expect(ended).toEqual([]);
    lab.events.text(JSON.stringify({ type: 'relayError', code: 'targetUnavailable', endpoint: PEER, pipe: PIPE }));
    expect(ended).toEqual(['first']);
    lab.events.text(JSON.stringify({ type: 'relayPeerLeft', endpoint: OTHER }));
    expect(ended).toEqual(['first']);
    lab.events.text(JSON.stringify({ type: 'relayPeerLeft', endpoint: PEER }));
    expect(ended).toEqual(['first', 'second']);
  });
});

describe('the socket', () => {
  it('sends the token in the header and never in the address (T2.2)', async () => {
    const opened: Array<{ url: string; options: { headers: Record<string, string>; followRedirects: boolean } }> = [];
    class FakeWs {
      readyState = 0;
      constructor(url: string, options: never) { opened.push({ url, options }); }
      on() { return this; }
      send() {} ping() {} close() {} terminate() {}
    }
    void openRelayLink({ ...ACCESS, device: 'desktop-1', kind: 'desktop', name: 'Desk', clock: createFakeClock(), socket: createWsRelaySocketFactory(FakeWs as unknown as WsConstructor) }).catch(() => {});
    expect(opened).toHaveLength(1);
    const url = new URL(opened[0].url);
    expect(opened[0].options.headers).toEqual({ Authorization: 'Bearer tok-secret' });
    expect(opened[0].options.followRedirects).toBe(false);
    expect(opened[0].url).not.toContain('tok-secret');
    expect([...url.searchParams.keys()].sort()).toEqual(['device', 'endpoint', 'kind', 'name', 'v']);
    expect(`${url.protocol}//${url.host}${url.pathname}`).toBe('wss://relay.example.test/sync/org:o:user:u:relay');
  });

  it('reads a refusal of the connect itself, with its code', async () => {
    const listeners: Record<string, (...args: never[]) => void> = {};
    class FakeWs {
      readyState = 0;
      on(event: string, cb: (...args: never[]) => void) { listeners[event] = cb; return this; }
      send() {} ping() {} close() {}
      terminate() { listeners.error(new Error('closed before open') as never); listeners.close(1006 as never, Buffer.alloc(0) as never); }
    }
    const closes: unknown[] = [];
    createWsRelaySocketFactory(FakeWs as unknown as WsConstructor)({ url: 'wss://x', headers: {} }, { text() {}, binary() {}, pong() {}, close: (info) => closes.push(info) });
    const body: Record<string, (...args: never[]) => void> = {};
    listeners['unexpected-response'](null as never, { statusCode: 401, headers: { 'retry-after': '7' }, on(event: string, cb: never) { body[event] = cb; return this; } } as never);
    body.data(Buffer.from('{"code":"notEnrolled"}') as never);
    body.end();
    expect(closes).toEqual([{ code: 1006, status: 401, refusal: 'notEnrolled', retryAfterMs: 7_000 }]);
  });

  it('refuses an address that is not https, except on this machine, and a path that is not a room', () => {
    const base = { ...ACCESS, device: 'd', kind: 'desktop' as const, name: '' };
    expect(() => relaySocketUrl({ ...base, origin: 'http://relay.example.test' }, PEER)).toThrow('https');
    expect(relaySocketUrl({ ...base, origin: 'http://localhost:8787' }, PEER)).toMatch(/^ws:\/\/localhost:8787\//);
    for (const roomPath of ['//evil.example/sync/x', '/sync/x?token=a', 'sync/x', '/other']) expect(() => relaySocketUrl({ ...base, roomPath }, PEER), roomPath).toThrow();
  });

  it('keeps the socket alive with a ping every 30 seconds, and with text only when it cannot (T2.9)', async () => {
    const clock = createFakeClock();
    const start = clock.now();
    const can = await bareLink(clock, { ping: true });
    clock.advance(120_000);
    expect(can.pings.map((at) => at - start)).toEqual([30_000, 60_000, 90_000, 120_000]);
    expect(can.sent).toEqual([]);
    const cannot = await bareLink(clock);
    clock.advance(30_000);
    cannot.events.text('pong');
    clock.advance(30_000);
    expect(cannot.sent).toEqual(['ping', 'ping']);
  });

  it('takes a socket that stops answering for dead', async () => {
    const clock = createFakeClock();
    const lab = await bareLink(clock, { ping: true, pong: true });
    const closes: unknown[] = [];
    lab.link.onClose((info) => closes.push(info));
    clock.advance(30_000);
    lab.events.pong();
    clock.advance(30_000 + 44_999);
    expect(closes).toEqual([]);
    clock.advance(1);
    expect(closes).toMatchObject([{ code: 1006 }]);
    expect(lab.closes()).toBe(1);
    // Asked to find out, it waits less.
    const asked = await bareLink(clock, { ping: true, pong: true });
    asked.link.probe();
    clock.advance(15_000);
    expect(asked.link.closed).toBe(true);
  });
});

describe('pacing (T4.7)', () => {
  /** The most sent in any 60 seconds, and whether what left kept its order. */
  function widest(times: number[], sizes?: number[]) {
    let most = 0;
    for (let from = 0, to = 0, sum = 0; to < times.length; to++) {
      sum += sizes ? sizes[to] : 1;
      while (times[to] - times[from] >= 60_000) { sum -= sizes ? sizes[from] : 1; from += 1; }
      most = Math.max(most, sum);
    }
    return most;
  }

  it('10,000 frames given at once leave in order, at most 5,400 in any 60 seconds', async () => {
    const clock = createFakeClock();
    const at: number[] = [];
    const order: number[] = [];
    const lab = await bareLink(clock);
    const push = vi.spyOn(lab.sent, 'push').mockImplementation((...items) => {
      for (const item of items) if (typeof item !== 'string') { at.push(clock.now()); order.push(item.readUInt32BE(36)); }
      return 0;
    });
    const channel = lab.link.open(PEER, PIPE, { frame: () => {}, gone: () => {} });
    for (let i = 0; i < 10_000; i++) { const payload = Buffer.alloc(4); payload.writeUInt32BE(i); channel.send(RELAY_FRAME_RECORD, payload); }
    expect(at).toHaveLength(RELAY_PACE_FRAMES);
    for (let i = 0; i < 4; i++) { clock.advance(30_000); lab.events.text('pong'); }
    expect(order).toEqual(Array.from({ length: 10_000 }, (_, i) => i));
    expect(widest(at)).toBe(RELAY_PACE_FRAMES);
    push.mockRestore();
  });

  it('the largest frames are held by their number, which stays under 360 MiB, and data waits in its pipe while something is held', async () => {
    const clock = createFakeClock();
    const at: number[] = [];
    const sizes: number[] = [];
    const lab = await bareLink(clock);
    vi.spyOn(lab.sent, 'push').mockImplementation((...items) => { for (const item of items) if (typeof item !== 'string') { at.push(clock.now()); sizes.push(item.length); } return 0; });
    let writable = 0;
    const channel = lab.link.open(PEER, PIPE, { frame: () => {}, writable: () => { writable += 1; }, gone: () => {} });
    const payload = Buffer.alloc(65_535);
    const total = Math.ceil((RELAY_PACE_BYTES * 1.2) / 65_571);
    // 5,400 of the largest frames are 338 MiB, so the frame limit always comes first.
    for (let i = 0; i < total; i++) channel.send(RELAY_FRAME_RECORD, payload);
    expect(channel.hasRoomForData(1_000)).toBe(false);
    channel.wantRoom();
    for (let i = 0; i < 4; i++) { clock.advance(30_000); lab.events.text('pong'); }
    expect(at).toHaveLength(total);
    expect(widest(at)).toBe(RELAY_PACE_FRAMES);
    expect(widest(at, sizes)).toBeLessThanOrEqual(RELAY_PACE_BYTES);
    expect(writable).toBe(1);
    expect(channel.hasRoomForData(1_000)).toBe(true);
  });
});

describe('pacing by bytes (T4.10)', () => {
  it('with a lower byte limit it is the bytes that hold, in order, for frames given and for data that asks', () => {
    const clock = createFakeClock();
    const sent: Array<{ at: number; size: number; n: number }> = [];
    const limit = 10 * 1024 * 1024;
    let room = 0;
    const pacer = createPacer(clock, (frame) => sent.push({ at: clock.now(), size: frame.length, n: frame[0] }), () => { room += 1; }, { frames: RELAY_PACE_FRAMES, bytes: limit });
    // Of two sizes, so that a count of frames could not give the same answer.
    for (let i = 0; i < 250; i++) { const frame = Buffer.alloc(i % 2 ? 60_000 : 30_000); frame[0] = i; pacer.push(frame); }
    const first = sent.reduce((sum, one) => sum + one.size, 0);
    expect(first).toBeLessThanOrEqual(limit);
    expect(first).toBeGreaterThan(limit - 60_000);
    expect(sent.length).toBeLessThan(250);
    // Data waits while anything does, and for the part of the limit kept free of it.
    expect(pacer.hasRoomForData(1)).toBe(false);
    pacer.wantRoom();
    clock.advance(59_999);
    expect(sent.reduce((sum, one) => sum + one.size, 0)).toBe(first);
    clock.advance(1);
    expect(sent.map((one) => one.n)).toEqual(Array.from({ length: 250 }, (_, i) => i));
    expect(room).toBe(1);
    const second = sent.filter((one) => one.at === clock.now()).reduce((sum, one) => sum + one.size, 0);
    const free = limit - 1024 * 1024 - second;
    expect([pacer.hasRoomForData(free), pacer.hasRoomForData(free + 1)]).toEqual([true, false]);
    pacer.stop();
  });
});

describe('a device', () => {
  function device(options: { kind?: 'desktop' | 'host'; random?: number; onDown?: () => 'retry' | 'stop'; access?: () => Promise<typeof ACCESS> } = {}) {
    const clock = createFakeClock();
    const room = createForwarder(clock);
    const links: RelayLink[] = [];
    const relay = createRelayDevice({
      access: options.access ?? (async () => ACCESS), device: 'd-1', kind: options.kind ?? 'desktop', name: () => 'Desk', clock, random: () => options.random ?? 1,
      socket: room.socketFor(options.kind === 'host' ? { auth: 'host', hostId: 'd-1', keyId: 'ab'.repeat(16), noiseKey: 'x' } : { auth: 'user' }),
      ...(options.onDown ? { onDown: options.onDown } : {}),
    });
    relay.onLink((link) => links.push(link));
    return { clock, room, relay, links };
  }

  it('opens another socket on a schedule that doubles, and starts it again after a stable one', async () => {
    const lab = device();
    const times: number[] = [];
    const start = lab.clock.now();
    lab.room.refuseConnects(() => { times.push(lab.clock.now() - start); return { status: 503 }; });
    lab.relay.start();
    await lab.clock.run(130_000);
    expect(times).toEqual([0, 1_000, 3_000, 7_000, 15_000, 31_000, 63_000, 123_000]);
    lab.room.refuseConnects(null);
    await lab.clock.run(60_000);
    expect(lab.links).toHaveLength(1);
    await lab.clock.run(60_000);
    lab.room.sockets()[0].close(1011);
    await lab.clock.run(999);
    expect(lab.links).toHaveLength(1);
    await lab.clock.run(1);
    expect(lab.links).toHaveLength(2);
    expect(lab.links[1].endpoint).not.toBe(lab.links[0].endpoint);
  });

  it('waits as long as a refusal asks', async () => {
    const lab = device();
    lab.room.refuseConnects(() => ({ status: 429, retryAfterMs: 20_000 }));
    lab.relay.start();
    await lab.clock.run(19_999);
    expect(lab.room.connects()).toBe(1);
    await lab.clock.run(1);
    expect(lab.room.connects()).toBe(2);
  });

  it('stops when it was superseded or its host removed, and otherwise as its owner says', async () => {
    for (const code of [4001, 4003]) {
      const lab = device({ kind: 'host' });
      lab.relay.start();
      await lab.clock.run(0);
      lab.room.sockets()[0].close(code);
      await lab.clock.run(600_000);
      expect(lab.room.connects()).toBe(1);
      await expect(lab.relay.ready()).rejects.toThrow('off');
    }
  });

  it('a host names its own dropped socket so that the room lists one, a person\'s device never does', async () => {
    for (const kind of ['host', 'desktop'] as const) {
      const lab = device({ kind });
      lab.relay.start();
      await lab.clock.run(0);
      lab.room.sockets()[0].cutDeviceSide();
      await lab.clock.run(1_000);
      expect(lab.links).toHaveLength(2);
      const asked = new URL(lab.room.all()[1].url).searchParams.get('supersedes');
      expect(asked).toBe(kind === 'host' ? lab.links[0].endpoint : null);
      expect(lab.room.sockets()).toHaveLength(kind === 'host' ? 1 : 2);
    }
  });

  it('a failure to get access is a failed connect', async () => {
    let fail = true;
    const lab = device({ access: async () => { if (fail) throw new Error('offline'); return ACCESS; } });
    lab.relay.start();
    await lab.clock.run(500);
    expect(lab.room.connects()).toBe(0);
    fail = false;
    await lab.clock.run(500);
    expect(lab.links).toHaveLength(1);
  });

  it('stopping while a socket opens leaves none', async () => {
    const lab = device();
    lab.room.setDelay(100);
    lab.relay.start();
    await lab.clock.run(150);
    lab.relay.stop();
    await lab.clock.run(60_000);
    expect(lab.links).toHaveLength(0);
    expect(lab.room.sockets()).toHaveLength(0);
    lab.relay.start();
    await lab.clock.run(1_000);
    expect(lab.links).toHaveLength(1);
  });
});

describe('the close frame', () => {
  /**
   * What the `ws` package does, and in its order: a close frame from the other
   * side makes it call its own `close` with the frame's code and reason, and
   * it reports `close` only when the connection ends. `relayMeeting.test.ts` in
   * the node package holds the real one to this.
   */
  class FakeWs {
    static all: FakeWs[] = [];
    readyState = 0;
    /** What was written, by whoever; the reply to a close frame is in it too. */
    written: Array<string | Uint8Array | { close?: number }> = [];
    #listeners: Record<string, Array<(...args: never[]) => void>> = {};
    #code = 1006;
    constructor(readonly url: string) { FakeWs.all.push(this); }
    on(event: string, cb: (...args: never[]) => void) { (this.#listeners[event] ??= []).push(cb); return this; }
    #emit(event: string, ...args: unknown[]) { for (const cb of this.#listeners[event] ?? []) cb(...(args as never[])); }
    send(data: string | Uint8Array) { this.written.push(data); }
    ping() { this.written.push('ping'); }
    close(code?: number, _reason?: unknown) { if (this.readyState !== 1) return; this.written.push({ close: code }); this.readyState = 2; }
    terminate() { if (this.readyState === 3) return; this.readyState = 2; queueMicrotask(() => this.end()); }
    /** The room's first message. */
    open() {
      this.readyState = 1;
      this.text({ type: 'relayReady', v: 1, endpoint: new URL(this.url).searchParams.get('endpoint'), peers: [{ endpoint: PEER, device: 'p', kind: 'desktop', name: '', auth: 'user', connectedAt: 1 }], limits: {} });
    }
    text(message: object) { this.#emit('message', Buffer.from(JSON.stringify(message)), false); }
    frame(code: number, reason = '') { this.#code = code; if (code === 1005) this.close(); else this.close(code, Buffer.from(reason)); }
    /** Bytes that are no WebSocket frame: it closes with a code of its own and says why. */
    garbage() { this.close(1002); this.#emit('error', new Error('Invalid WebSocket frame')); }
    /** The same from a socket that only shows it: the state changes and nobody is told. */
    quietFrame(code: number) { this.#code = code; this.readyState = 2; }
    end() { this.readyState = 3; this.#emit('close', this.#code, Buffer.alloc(0)); }
  }

  async function device() {
    const clock = createFakeClock();
    FakeWs.all = [];
    const downs: Array<Record<string, unknown>> = [];
    const relay = createRelayDevice({
      access: async () => ACCESS, device: 'host-1', kind: 'host', name: () => '', clock, random: () => 1,
      socket: createWsRelaySocketFactory(FakeWs as unknown as WsConstructor),
      log: (event, fields) => { if (event === 'relay-down') downs.push(fields!); },
    });
    relay.start();
    await clock.run(0);
    const ws = FakeWs.all[0];
    ws.open();
    const link = await relay.ready();
    const gone: string[] = [];
    link.open(PEER, PIPE, { frame: () => {}, gone: (detail) => gone.push(detail) });
    return { clock, relay, ws, link, downs, gone };
  }

  it.each([4001, 4003, 4004])('%i ends the link when it arrives, and stays the reason whatever the connection does after (T2.10)', async (code) => {
    const { clock, relay, ws, link, downs, gone } = await device();
    ws.frame(code, 'why');
    const written = ws.written.length;
    // Now, with the connection still there.
    expect(downs).toMatchObject([{ code }]);
    expect(link.closed).toBe(true);
    expect(relay.link()).toBeNull();
    expect(gone).toHaveLength(1);
    // Whoever still holds the link, or asks the device, writes nothing on it.
    link.probe();
    link.sendUnclaimed(RELAY_FRAME_RECORD, PEER, PIPE, Buffer.of(1));
    relay.probe();
    await clock.run(20_000);
    expect(ws.written).toHaveLength(written);
    ws.end();
    await clock.run(600);
    const told: unknown[] = [];
    link.onClose((info) => told.push(info));
    expect(told).toEqual([{ code, reason: 'why' }]);
    expect(downs[0]).toMatchObject({ code });
    if (code === 4004) {
      expect(FakeWs.all.length).toBeGreaterThan(1);
      expect(new URL(FakeWs.all[1].url).searchParams.get('supersedes')).toBe(link.endpoint);
    } else {
      expect(downs).toHaveLength(1);
      expect(FakeWs.all).toHaveLength(1);
      await expect(relay.ready()).rejects.toThrow('off');
    }
  });

  it('a socket that shows only that it is closing is not given up as 1006: its end brings the code', async () => {
    const { clock, relay, ws, link, downs } = await device();
    ws.quietFrame(4003);
    link.probe();
    await clock.run(29_000);
    expect(downs).toEqual([]);
    ws.end();
    expect(downs).toMatchObject([{ code: 4003 }]);
    await expect(relay.ready()).rejects.toThrow('off');
    expect(FakeWs.all).toHaveLength(1);
  });

  it('a close this side began is told once, and the room\'s answer to it changes nothing', async () => {
    const { clock, relay, ws, link, downs } = await device();
    const closes: unknown[] = [];
    link.onClose((info) => closes.push(info));
    link.close(1000);
    expect(ws.written).toEqual([{ close: 1000 }]);
    expect(closes).toEqual([{ code: 1000 }]);
    ws.frame(4003);
    ws.end();
    expect(closes).toHaveLength(1);
    expect(downs).toMatchObject([{ code: 1000 }]);
    await clock.run(1_000);
    expect(FakeWs.all).toHaveLength(2);
    relay.stop();
  });

  it('a connection that ends with no close frame, or with bytes that are none, is reported as 1006 and tried again', async () => {
    for (const how of ['end', 'garbage'] as const) {
      const { clock, relay, ws, link, downs } = await device();
      const closes: unknown[] = [];
      link.onClose((info) => closes.push(info));
      ws[how]();
      expect(closes).toEqual([how === 'end' ? { code: 1006 } : { code: 1006, reason: 'Invalid WebSocket frame' }]);
      expect(downs).toHaveLength(1);
      await clock.run(1_000);
      expect(FakeWs.all).toHaveLength(2);
      relay.stop();
    }
  });

  it('a close frame with no code in it ends the link as well', async () => {
    const { relay, ws, link, downs } = await device();
    ws.frame(1005);
    expect(link.closed).toBe(true);
    expect(downs).toMatchObject([{ code: 1005 }]);
    relay.stop();
  });
});
