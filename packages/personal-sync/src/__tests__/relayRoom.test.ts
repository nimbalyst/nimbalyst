import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { Lab, TEST_INTERNAL_SECRET, type TestSocket } from './lab';

const envelope = JSON.parse(readFileSync(new URL('../../../collab-protocol/fixtures/relay/envelope.json', import.meta.url), 'utf8'));
const KEY_1 = '11'.repeat(16);
const KEY_2 = '22'.repeat(16);

let lab: Lab;
beforeAll(async () => { lab = await Lab.start(); });
afterAll(async () => { await lab?.stop(); });

interface Who {
  endpoint?: string; device?: string; kind?: string; name?: string; auth?: 'user' | 'host'; userId?: string;
  keyId?: string; noiseKey?: string; expiresAt?: number; supersedes?: string;
}
let rooms = 0;
/** Each test has a room of its own, opened the way the worker opens it. */
function newRoom() {
  const room = `user:${++rooms}:relay`;
  const attempt = (who: Who = {}) => {
    const endpoint = who.endpoint ?? randomBytes(16).toString('hex');
    const connect = encodeURIComponent(JSON.stringify({ userId: 'u1', device: 'd1', kind: 'desktop', name: 'Laptop', auth: 'user', ...who, endpoint }));
    return lab.connect(`/test/room/connect?room=${encodeURIComponent(room)}`, endpoint, {
      'x-nimbalyst-worker-auth': TEST_INTERNAL_SECRET, 'x-nimbalyst-relay-connect': connect,
    });
  };
  const join = async (who: Who = {}): Promise<TestSocket> => {
    const result = await attempt(who);
    if (!result.open) throw new Error(`Refused with ${result.status}: ${result.body}`);
    await result.open.message('relayReady');
    return result.open;
  };
  return { room, attempt, join, stats: () => lab.json(`/test/stats?room=${encodeURIComponent(room)}`) };
}

const PIPE = 'c0c1c2c3c4c5c6c7c8c9cacbcccdcecf';
const frame = (to: string, payload: Uint8Array | string = 'x', header = '01030000') =>
  Buffer.concat([Buffer.from(header + to + PIPE, 'hex'), Buffer.from(payload as string)]);

it('T1.1 forwards a frame with storage, alarms and timers all throwing, and awaits nothing', async () => {
  const { join, stats } = newRoom();
  const a = await join();
  const b = await join();
  a.send(frame(b.endpoint, 'hello'));
  const [got] = await b.frameCount(1);
  expect(got!.subarray(36).toString()).toBe('hello');
  expect(await stats()).toEqual({ messages: 1, promises: 0, errors: [], storage: 'throws' });
});

const tick = (ms: number) => lab.json(`/test/clock?by=${ms}`);
const now = async (): Promise<number> => (await tick(0)).now;
const host = async (keyId: string, extra: Who = {}): Promise<Who> =>
  ({ auth: 'host', kind: 'host', device: 'host-1', keyId, expiresAt: (await now()) + 3_600_000, ...extra });

it('T1.2 refuses a request without the sentinel, on every path', async () => {
  for (const path of ['/connect', '/internal/extend-host', '/internal/close-host', '/anything']) {
    // Among them one of the right length and one that only starts right.
    const wrong = ['', 'wrong', `${TEST_INTERNAL_SECRET.slice(0, -1)}~`, TEST_INTERNAL_SECRET.slice(0, -1), `${TEST_INTERNAL_SECRET}~`];
    for (const headers of [new Headers(), ...wrong.map(value => new Headers({ 'x-nimbalyst-worker-auth': value }))]) {
      expect((await fetch(`${lab.url}/test/room${path}`, { method: 'POST', headers, body: '{}' })).status, path).toBe(403);
    }
  }
});

it('T1.5, T2.4 refuses the 65th socket with 503, and a repeated endpoint with 409 even when full', async () => {
  const { join, attempt } = newRoom();
  const sockets = await Promise.all(Array.from({ length: 64 }, () => join()));
  expect((await attempt()).status).toBe(503);
  expect((await attempt({ endpoint: sockets[5]!.endpoint })).status).toBe(409);
  // A place is free as soon as one leaves.
  sockets[0]!.socket.close();
  await sockets[1]!.message('relayPeerLeft', left => left.endpoint === sockets[0]!.endpoint);
  expect((await attempt()).status).toBe(101);
});

it('T2.6 supersedes only a socket of the same key', async () => {
  const { join } = newRoom();
  const watcher = await join();
  const mine = await join(await host(KEY_1));
  const other = await join(await host(KEY_2));
  const second = await join(await host(KEY_1, { supersedes: other.endpoint }));
  const third = await join(await host(KEY_1, { supersedes: mine.endpoint }));
  expect(await mine.closeCode()).toBe(4001);
  await join(await host(KEY_1, { supersedes: 'ee'.repeat(16) }));
  await watcher.message('relayPeerLeft', left => left.endpoint === mine.endpoint);
  for (const open of [other, second, third]) {
    watcher.send(frame(open.endpoint));
    await open.frameCount(1);
  }
});

it('T2.7 lists two sockets of one device, and announces an endpoint before its first frame', async () => {
  const { join, attempt } = newRoom();
  const first = await join({ device: 'same', name: '\u202e Build\u200b  box ' });
  const second = await join({ device: 'same' });
  const third = (await attempt()).open!;
  third.send(frame(first.endpoint));
  await first.frameCount(1);
  const ready = await third.message('relayReady');
  expect(ready.peers.map((peer: any) => [peer.device, peer.endpoint]).sort()).toEqual([['same', first.endpoint], ['same', second.endpoint]].sort());
  expect(ready.peers.find((peer: any) => peer.endpoint === first.endpoint).name).toBe('Build box');
  const joined = first.received.findIndex(r => r.text?.type === 'relayPeerJoined' && r.text.peer.endpoint === third.endpoint);
  expect(joined).toBeGreaterThan(-1);
  expect(first.received.findIndex(r => r.frame)).toBeGreaterThan(joined);
});

it('T2.8 answers the text ping without the room being called', async () => {
  const { join, stats } = newRoom();
  const a = await join();
  a.send('ping');
  await a.until('pong', () => a.received.some(r => r.text === 'pong'));
  expect((await stats()).messages).toBe(0);
});

it('T3.1 answers any other text with badFrame and forwards nothing', async () => {
  const { join } = newRoom();
  const a = await join();
  const b = await join();
  a.send('hello');
  expect(await a.message('relayError')).toEqual({ type: 'relayError', code: 'badFrame' });
  await b.settled();
  expect(b.frames()).toEqual([]);
});

it('T4.1 delivers every frame of the fixture unchanged but for the source endpoint', async () => {
  const { join } = newRoom();
  const a = await join({ endpoint: envelope.sender });
  const b = await join({ endpoint: envelope.frames[0].destination });
  const payloads = envelope.frames.map((sent: any) => sent.payload
    ? Buffer.from(sent.payload, 'hex')
    : Buffer.from(Uint8Array.from({ length: sent.payloadPattern.length }, (_, index) => index % sent.payloadPattern.modulus)));
  envelope.frames.forEach((sent: any, index: number) => a.send(Buffer.concat([Buffer.from(sent.sentHeader, 'hex'), payloads[index]])));
  const got = await b.frameCount(envelope.frames.length);
  envelope.frames.forEach((sent: any, index: number) => {
    expect(got[index]!.equals(Buffer.concat([Buffer.from(sent.deliveredHeader, 'hex'), payloads[index]])), sent.name).toBe(true);
  });
  expect(got.at(-1)!.length).toBe(65_571);
});

it('T4.2 delivers 1,000 frames in the order they were sent', async () => {
  const { join } = newRoom();
  const a = await join();
  const b = await join();
  for (let index = 0; index < 1_000; index += 1) a.send(frame(b.endpoint, String(index)));
  expect((await b.frameCount(1_000)).map(got => Number(got.subarray(36)))).toEqual(Array.from({ length: 1_000 }, (_, index) => index));
});

it('T4.3 answers each malformed frame of the fixture with its code, and no peer sees it', async () => {
  const { join } = newRoom();
  const a = await join();
  const b = await join({ endpoint: envelope.refused[1].endpoint });
  for (const { name, code, endpoint, pipe, ...refused } of envelope.refused) {
    const sent = refused.frame
      ? Buffer.from(refused.frame, 'hex')
      : Buffer.concat([Buffer.from(refused.prefix, 'hex'), Buffer.alloc(refused.length - refused.prefix.length / 2)]);
    const errors = () => a.received.filter(r => r.text?.type === 'relayError');
    const before = errors().length;
    a.send(sent);
    await a.until(name, () => errors().length > before);
    expect(errors().at(-1)!.text, name).toEqual({ type: 'relayError', code, ...(endpoint && { endpoint, pipe }) });
  }
  await b.settled();
  expect(b.frames()).toEqual([]);
});

it('T4.4 refuses a frame to the sender itself and to an absent endpoint', async () => {
  const { join } = newRoom();
  const a = await join();
  for (const endpoint of [a.endpoint, 'ee'.repeat(16)]) {
    a.send(frame(endpoint));
    expect(await a.message('relayError', error => error.endpoint === endpoint)).toEqual({ type: 'relayError', code: 'targetUnavailable', endpoint, pipe: PIPE });
  }
});

it('T4.5 refuses a frame to a host past its deadline and closes that host with 4004', async () => {
  const { join } = newRoom();
  const a = await join();
  const late = await join(await host(KEY_1, { expiresAt: (await now()) + 1_000 }));
  const later = await join(await host(KEY_2, { expiresAt: (await now()) + 2_000 }));
  await tick(999);
  a.send(frame(late.endpoint));
  await late.frameCount(1);
  await tick(1);
  a.send(frame(late.endpoint));
  expect((await a.message('relayError')).code).toBe('targetUnavailable');
  expect(await late.closeCode()).toBe(4004);
  await a.message('relayPeerLeft', left => left.endpoint === late.endpoint);
  expect(late.frames().length).toBe(1);
  // The next deadline is still kept after the first was handled.
  await tick(1_000);
  a.send('anything');
  expect(await later.closeCode()).toBe(4004);
});

it('T4.6 refuses the 6,001st message in a window and forwards again after 60 seconds', async () => {
  const { room, join } = newRoom();
  const a = await join();
  const b = await join();
  // Refused messages count as much as forwarded ones. The last ten before the limit are frames.
  await lab.json(`/test/repeat?room=${encodeURIComponent(room)}&endpoint=${a.endpoint}&count=5990`);
  for (let index = 0; index < 11; index += 1) a.send(frame(b.endpoint));
  expect(await a.message('relayError', error => error.code === 'rateLimited')).toEqual({ type: 'relayError', code: 'rateLimited', endpoint: b.endpoint, pipe: PIPE });
  expect((await b.frameCount(10)).length).toBe(10);
  await tick(59_999);
  a.send(frame(b.endpoint, 'too soon'));
  await a.until('second refusal', () => a.received.filter(r => r.text?.code === 'rateLimited').length === 2);
  await tick(1);
  a.send(frame(b.endpoint, 'new window'));
  expect((await b.frameCount(11)).at(-1)!.subarray(36).toString()).toBe('new window');
});

it.each([
  ['binary frames above the frame limit', `count=400&bytes=${1024 * 1024}`],
  ['text, by its UTF-8 bytes', `count=200&text=%C3%A9&times=${1024 * 1024}`],
])('T4.10 counts refused messages toward the 400 MiB: %s', async (_what, messages) => {
  const { room, join } = newRoom();
  const a = await join();
  const b = await join();
  // Exactly the limit, in far fewer messages than the message limit.
  await lab.json(`/test/repeat?room=${encodeURIComponent(room)}&endpoint=${a.endpoint}&${messages}`);
  a.send(frame(b.endpoint));
  expect(await a.message('relayError')).toEqual({ type: 'relayError', code: 'rateLimited', endpoint: b.endpoint, pipe: PIPE });
  await tick(60_000);
  a.send(frame(b.endpoint, 'new window'));
  expect((await b.frameCount(1)).map(got => got.subarray(36).toString())).toEqual(['new window']);
});

/** Mulberry32: a failing seed is repeated by its number. */
function random(seed: number) {
  let state = seed;
  return (below: number): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * below);
  };
}

/** What one socket was told, replayed. Throws where the room broke a promise it makes to a device. */
function replay(socket: TestSocket): Set<string> {
  const roster = new Set<string>();
  const last = new Map<string, number>();
  for (const { text, frame: got } of socket.received) {
    if (got) {
      const source = got.subarray(4, 20).toString('hex');
      if (!roster.has(source)) throw new Error(`a frame from ${source}, which is not in the roster`);
      const number = got.readUInt32BE(36);
      if (number <= (last.get(source) ?? -1)) throw new Error(`frame ${number} from ${source} after ${last.get(source)}`);
      last.set(source, number);
    } else if (text.type === 'relayReady') for (const peer of text.peers) roster.add(peer.endpoint);
    else if (text.type === 'relayPeerJoined') {
      if (roster.has(text.peer.endpoint)) throw new Error(`${text.peer.endpoint} joined twice`);
      roster.add(text.peer.endpoint);
    } else if (text.type === 'relayPeerLeft' && !roster.delete(text.endpoint)) throw new Error(`${text.endpoint} left without being there`);
  }
  return roster;
}

it.each([1, 2, 3, 4, 5, 6, 7, 8])('keeps every roster and every order while sockets join, leave and are superseded, seed %i', async seed => {
  const pick = random(seed);
  const { attempt, stats } = newRoom();
  const everyone: TestSocket[] = [];
  const sent: Array<{ from: TestSocket; to: string; pipe: string }> = [];
  const gone = new Set<TestSocket>();
  const joining: Array<Promise<void>> = [];
  const enter = (who: Who) => {
    joining.push(attempt(who).then(({ open }) => { if (open) everyone.push(open); }));
  };
  for (let count = 0; count < 4; count += 1) enter({});
  await Promise.all(joining);
  const hosts = [await host(KEY_1), await host(KEY_2)];

  for (let step = 0; step < 250; step += 1) {
    const open = everyone.filter(socket => !gone.has(socket) && !socket.closed);
    const any = everyone[pick(everyone.length)]!;
    const from = open[pick(open.length)];
    const choice = pick(20);
    if (choice === 0) enter({});
    else if (choice === 1) enter(hosts[pick(2)]!);
    // Sometimes its own, sometimes another key's or a user's, sometimes one that has gone.
    else if (choice === 2) enter({ ...hosts[pick(2)]!, supersedes: any.endpoint });
    else if (choice === 3 && open.length > 3) {
      gone.add(from!);
      from!.socket.close();
    } else if (from) {
      const pipe = sent.length.toString(16).padStart(32, '0');
      const payload = Buffer.alloc(4);
      payload.writeUInt32BE(sent.length);
      sent.push({ from, to: any.endpoint, pipe });
      from.send(Buffer.concat([Buffer.from(`01030000${any.endpoint}${pipe}`, 'hex'), payload]));
    }
    // Lets some of what is in flight land, in a place the seed chooses.
    if (pick(6) === 0) await new Promise(resolve => setImmediate(resolve));
    if (pick(25) === 0) await Promise.all(joining);
  }
  await Promise.all(joining);

  const open = () => everyone.filter(socket => !gone.has(socket) && !socket.closed);
  // Once for what each has sent, and again for what that sent to the others.
  for (let round = 0; round < 2; round += 1) await Promise.all(open().map(socket => socket.settled()));
  for (const socket of open()) {
    await socket.until('the roster to match who is open', () => {
      const expected = open().filter(other => other !== socket).map(other => other.endpoint).sort();
      return JSON.stringify([...replay(socket)].sort()) === JSON.stringify(expected);
    });
  }
  for (const socket of everyone) replay(socket);
  const byEndpoint = new Map(everyone.map(socket => [socket.endpoint, socket]));
  for (const { from, to, pipe } of sent) {
    if (!open().includes(from)) continue;
    const refused = from.received.filter(r => r.text?.pipe === pipe).length;
    const delivered = byEndpoint.get(to)!.frames().filter(got => got.subarray(20, 36).toString('hex') === pipe).length;
    if (open().includes(byEndpoint.get(to)!)) expect(refused + delivered, `frame ${pipe}`).toBe(1);
    else expect(refused + delivered, `frame ${pipe}`).toBeLessThanOrEqual(1);
  }
  expect(await stats()).toMatchObject({ promises: 0, errors: [] });
});
