/**
 * The relay's two halves meet: the runtime's client, acceptor and socket
 * adapter, through the real room in a local workerd, over real WebSockets.
 *
 * Each half has its own tests against a stand-in for the other. What is here
 * is only what a stand-in cannot show: that both read the contract the same
 * way. Faults in the network stay with the runtime's in-process forwarder.
 *
 * It lives here because this package already depends on the runtime and is
 * where a host joins the two. The worker lab is borrowed from
 * `packages/personal-sync`, which must not depend on the runtime.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { RELAY_CLOSE_REASON_NORMAL, RELAY_FRAME_RECORD, RELAY_MAX_FRAME_BYTES, RELAY_PACE_FRAMES, RELAY_RESULT_APPROVED, relayRoomPath, type HostFrame } from '@nimbalyst/collab-protocol';
import { createMemoryHostClientStore, type HostClientEvent } from '@nimbalyst/runtime/sync/hostSession/hostClient';
import { createHostResponder } from '@nimbalyst/runtime/sync/hostSession/hostResponder';
import { openClientLinePipe, type HostPipe } from '@nimbalyst/runtime/sync/hostSession/pipe';
import { createFixedKeyPolicy, createRelayAcceptor, type RelayClientPeer } from '@nimbalyst/runtime/sync/hostSession/relay/acceptor';
import { createRelayHostClient } from '@nimbalyst/runtime/sync/hostSession/relay/clientTransport';
import { attemptRelayPipe } from '@nimbalyst/runtime/sync/hostSession/relay/connect';
import { createRelayDevice, type RelayAccess } from '@nimbalyst/runtime/sync/hostSession/relay/device';
import { RelayKeyPair, encodeRelayPublicKey } from '@nimbalyst/runtime/sync/hostSession/relay/keys';
import type { RelayLink } from '@nimbalyst/runtime/sync/hostSession/relay/link';
import { createWsRelaySocketFactory } from '@nimbalyst/runtime/sync/hostSession/relay/nodeSocket';
import { createFakeClock, type FakeClock } from '../../../runtime/src/sync/hostSession/relay/__tests__/fakeClock';
import { createDisk, startHost, type Disk, type TestHostOptions } from '../../../runtime/src/sync/hostSession/relay/__tests__/relayLab';
import { Api, TestHost, type Account } from '../../../personal-sync/src/__tests__/hostKeys';
import { Lab, TEST_INTERNAL_SECRET, WebSocket } from '../../../personal-sync/src/__tests__/lab';

/** Test-only values. */
const BEARER = 'bearer-secret-test-only';
const OWNER: Account = { orgId: 'standalone', userId: 'owner' };
const CLIENT_KEY = RelayKeyPair.fromPrivate(Buffer.alloc(32, 0x41));

/** The worker a person deploys, and the test worker whose clock and people a test chooses. */
let standalone: Lab;
let clocked: Lab;
beforeAll(async () => {
  [standalone, clocked] = await Promise.all([
    Lab.standalone({ WORKER_INTERNAL_SECRET: TEST_INTERNAL_SECRET, RELAY_BEARER_SECRET: BEARER, RELAY_SIGNING_SECRET_A: 'signing-secret-a-test-only' }),
    Lab.start(),
  ]);
});
const running: Array<{ stop(): void }> = [];
afterAll(async () => {
  for (const device of running) device.stop();
  await Promise.all([standalone?.stop(), clocked?.stop()]);
});

/** Real sockets take real time. The bound is only so that a broken room fails. */
const until = <T>(check: () => T) => vi.waitFor(check, { timeout: 15_000, interval: 10 });

let hosts = 0;
let people = 0;
const newAccount = (): Account => ({ orgId: `org-${++people}`, userId: `u-${people}` });

/** A device whose sockets the test can also reach. */
function startDevice(options: { kind: 'host' | 'desktop'; device: string; access: () => Promise<RelayAccess>; clock?: FakeClock }) {
  const sockets: WebSocket[] = [];
  const closes: Array<Record<string, unknown>> = [];
  /** What the room refused, as the link reads it. */
  const refused: unknown[] = [];
  /** Counted on the socket itself, for a test on a fake clock that has to know the real room answered. */
  const heard = { pongs: 0, messages: 0 };
  /** The code of each close frame, which `ws` answers through `close`. */
  const closeFrames: Array<number | undefined> = [];
  class WatchedSocket extends WebSocket {
    constructor(url: string, init: object) {
      super(url, init);
      sockets.push(this);
      this.on('pong', () => { heard.pongs += 1; });
      this.on('message', () => { heard.messages += 1; });
    }
    override close(code?: number, reason?: string | Buffer) {
      closeFrames.push(code);
      super.close(code, reason);
    }
  }
  const relay = createRelayDevice({
    ...options, name: () => `${options.device} \u202e`, random: () => 0, socket: createWsRelaySocketFactory(WatchedSocket as never),
    // Watched through the log, so what a close means is left to the device's own default.
    log(event, fields) {
      if (event === 'relay-down') closes.push(fields!);
      if (event === 'relay-frame-refused') refused.push(fields!.code);
    },
  });
  relay.start();
  running.push(relay);
  return { relay, sockets, closes, refused, heard, closeFrames, socket: () => sockets.at(-1)! };
}

function person(lab: Lab, account: Account, bearer: string, device = `desktop-${randomUUID()}`, clock?: FakeClock) {
  return startDevice({ kind: 'desktop', device, ...(clock ? { clock } : {}), access: async () => ({ origin: lab.url, roomPath: relayRoomPath(account.orgId, account.userId), token: bearer }) });
}

/** A host enrolled through the service's own endpoints, asking for a token before every connect. */
async function enrolledHost(lab: Lab, bearer: string) {
  const number = 7_000 + ++hosts;
  const identity = RelayKeyPair.fromPrivate(Buffer.alloc(32, hosts));
  const credentials = new TestHost(number, `host-${number}`, identity.publicKey);
  const api = new Api(lab);
  const enrolled = await api.call('enroll', { bearer, body: credentials.enrollBody() });
  expect(enrolled.status).toBe(200);
  const tokens: string[] = [];
  const access = async (): Promise<RelayAccess> => {
    const reply = await api.token(credentials, credentials.keyId);
    if (reply.status !== 200) throw new Error(reply.body.code);
    tokens.push(reply.body.token);
    return { origin: lab.url, roomPath: reply.body.roomPath, token: reply.body.token };
  };
  const start = (clock?: FakeClock) => startDevice({ kind: 'host', device: credentials.hostId, access, ...(clock ? { clock } : {}) });
  return { api, identity, credentials, tokens, start };
}

it('opens a pipe through the room and carries both directions in order', async () => {
  const host = await enrolledHost(standalone, BEARER);
  const hostDevice = host.start();
  const accepted: HostPipe[] = [];
  const atHost: HostFrame[] = [];
  const peers: Array<{ key: Buffer; device: string; name: string }> = [];
  createRelayAcceptor({
    relay: hostDevice.relay, identity: host.identity, hostName: () => 'devbox', policy: createFixedKeyPolicy([CLIENT_KEY.publicKey]),
    onPipe(pipe, peer) {
      accepted.push(pipe);
      peers.push(peer);
      pipe.onFrame(frame => atHost.push(frame));
    },
  });
  await hostDevice.relay.ready();

  const desktop = person(standalone, OWNER, BEARER, 'desktop-1');
  const link = await desktop.relay.ready();
  const peer = link.peers().find(one => one.keyId === host.credentials.keyId)!;
  expect(peer).toMatchObject({ device: host.credentials.hostId, kind: 'host', auth: 'host', name: host.credentials.hostId, noiseKey: encodeRelayPublicKey(host.identity.publicKey) });
  const attempt = await attemptRelayPipe({
    link, peer, device: desktop.relay.device, clock: desktop.relay.clock, identity: CLIENT_KEY, hostKey: host.identity.publicKey, name: 'Desk', kind: 'desktop',
  });
  if (attempt.result !== 'ok') throw new Error(JSON.stringify(attempt));
  expect(attempt.hostName).toBe('devbox');
  const client = await openClientLinePipe(attempt.pipe.duplex, { routeName: 'lab' });
  const atClient: HostFrame[] = [];
  client.onFrame(frame => atClient.push(frame));
  await until(() => expect(accepted.length).toBe(1));
  expect(peers[0]).toMatchObject({ key: CLIENT_KEY.publicKey, device: 'desktop-1', name: 'Desk' });

  // The large one crosses as several of the largest frames the room takes.
  const frames = (from: string) => Array.from({ length: 200 }, (_, n) => ({ type: 'test', from, n, body: n === 100 ? 'x'.repeat(500_000) : '' }) as unknown as HostFrame);
  for (let n = 0; n < 200; n += 1) {
    expect(client.send(frames('client')[n]!)).toBe('ok');
    expect(accepted[0]!.send(frames('host')[n]!)).toBe('ok');
  }
  await until(() => expect([atHost.length, atClient.length]).toEqual([200, 200]));
  expect(atHost).toEqual(frames('client'));
  expect(atClient).toEqual(frames('host'));

  // The room tells the host that the other end left, and its pipe ends there and then.
  desktop.relay.stop();
  await until(() => expect(accepted[0]!.closed).toBe(true));
});

it('reads the roster, joins, departures and refusals the room sends', async () => {
  const account = newAccount();
  const one = person(clocked, account, Api.bearer(account), 'one');
  const link = await one.relay.ready();
  expect(link.peers()).toEqual([]);
  const changes: string[] = [];
  link.onRoster(({ joined, left }) => changes.push(joined ? `joined ${joined.endpoint}` : `left ${left}`));

  const two = person(clocked, account, Api.bearer(account), 'two');
  const other = await two.relay.ready();
  expect(other.peers()).toEqual([expect.objectContaining({ endpoint: link.endpoint, device: 'one', kind: 'desktop', auth: 'user', name: 'one' })]);
  await until(() => expect(changes).toEqual([`joined ${other.endpoint}`]));
  expect(link.peer(other.endpoint)).toMatchObject({ device: 'two', name: 'two' });

  // A refusal ends the pair it names and no other.
  const ended: Record<string, string> = {};
  const claim = (endpoint: string, name: string) => {
    const pipe = randomUUID().replaceAll('-', '');
    return { pipe, channel: link.open(endpoint, pipe, { frame() {}, gone: detail => { ended[name] = detail; } }) };
  };
  const absent = claim('ee'.repeat(16), 'absent');
  const tooLarge = claim(other.endpoint, 'tooLarge');
  claim(other.endpoint, 'untouched');
  absent.channel.send(RELAY_FRAME_RECORD, Buffer.of(1));
  // The runtime cannot be made to write one, so this goes in underneath it.
  one.socket().send(Buffer.concat([Buffer.from(`01030000${other.endpoint}${tooLarge.pipe}`, 'hex'), Buffer.alloc(RELAY_MAX_FRAME_BYTES + 1 - 36)]));
  await until(() => expect(ended).toEqual({ absent: 'The relay refused a frame (targetUnavailable).', tooLarge: 'The relay refused a frame (tooLarge).' }));
  expect(link.closed).toBe(false);

  two.relay.stop();
  await until(() => expect(changes).toEqual([`joined ${other.endpoint}`, `left ${other.endpoint}`]));
  expect(ended.untouched).toBe('The other device left the relay.');
  expect(link.peers()).toEqual([]);
});

/** Resolves when the room's close frame reaches the socket, which can be long before the socket reports it. */
const closeFrame = (socket: WebSocket) => until(() => expect(socket.readyState).toBeGreaterThan(WebSocket.OPEN));

it('stops a removed and a superseded host, and brings back one whose token ended', async () => {
  const account = newAccount();
  const bearer = Api.bearer(account);
  const watcher = await person(clocked, account, bearer).relay.ready();
  const [removed, superseded, expired] = await Promise.all([enrolledHost(clocked, bearer), enrolledHost(clocked, bearer), enrolledHost(clocked, bearer)]);
  const devices = [removed.start(), superseded.start(), expired.start()] as const;
  const links = await Promise.all(devices.map(device => device.relay.ready())) as [RelayLink, RelayLink, RelayLink];

  // 4003.
  expect((await removed.api.call('remove', { bearer, body: { keyId: removed.credentials.keyId } })).status).toBe(200);
  // 4001: another socket of the same key names this one, as a second copy of the host would.
  const stale = superseded.credentials;
  const { token } = (await superseded.api.token(stale, stale.keyId)).body;
  const endpoint = randomUUID().replaceAll('-', '');
  const newer = await clocked.connect(`${relayRoomPath(account.orgId, account.userId)}?v=1&endpoint=${endpoint}&supersedes=${links[1].endpoint}`, endpoint, { Authorization: `Bearer ${token}` });
  expect(newer.status).toBe(101);
  await Promise.all([closeFrame(devices[0].socket()), closeFrame(devices[1].socket())]);
  // The others hear at once.
  await until(() => expect(links.map(link => watcher.peer(link.endpoint) !== undefined)).toEqual([false, false, true]));

  // The device is told by the frame. A local workerd ends the connection about ten seconds later.
  await until(() => expect([devices[0].closes, devices[1].closes]).toMatchObject([[{ code: 4003 }], [{ code: 4001 }]]));
  for (const device of [devices[0], devices[1]]) await expect(device.relay.ready()).rejects.toThrow('off');

  // 4004, when the room next handles anything after the deadline.
  await clocked.json('/test/clock?by=21601000');
  watcher.sendUnclaimed(RELAY_FRAME_RECORD, links[2].endpoint, 'ab'.repeat(16), Buffer.of(1));
  await until(() => expect(devices[2].closes).toMatchObject([{ code: 4004 }]));
  const again = await devices[2].relay.ready();
  expect(expired.tokens.length).toBe(2);
  expect(again.endpoint).not.toBe(links[2].endpoint);
  await until(() => expect(watcher.peer(again.endpoint)).toMatchObject({ keyId: expired.credentials.keyId }));

  // Refused at connect: the device is told the status and the service's code.
  await removed.api.call('enroll', { bearer, body: removed.credentials.enrollBody() });
  const { token: orphan } = (await removed.api.token(removed.credentials, removed.credentials.keyId)).body;
  await removed.api.call('remove', { bearer, body: { keyId: removed.credentials.keyId } });
  const late = startDevice({ kind: 'host', device: removed.credentials.hostId, access: async () => ({ origin: clocked.url, roomPath: relayRoomPath(account.orgId, account.userId), token: orphan }) });
  await until(() => expect(late.closes[0]).toMatchObject({ status: 401, refusal: 'notEnrolled' }));
  late.relay.stop();
});

it('keeps the code of the room\'s close frame although the connection outlives it and a probe times out', async () => {
  const account = newAccount();
  const bearer = Api.bearer(account);
  const host = await enrolledHost(clocked, bearer);
  const clock = createFakeClock();
  const { relay, socket, sockets, closes } = host.start(clock);
  await relay.ready();
  const first = socket();
  expect((await host.api.call('remove', { bearer, body: { keyId: host.credentials.keyId } })).status).toBe(200);
  await closeFrame(first);
  // The connection is still there: a local workerd keeps it for about ten seconds more.
  expect(first.readyState).toBe(WebSocket.CLOSING);
  relay.probe();
  // The probe's time runs out, and then ten minutes in which it could connect again.
  await clock.run(600_000);
  expect(closes).toMatchObject([{ code: 4003 }]);
  await expect(relay.ready()).rejects.toThrow('off');
  first.terminate();
  await until(() => expect(first.readyState).toBe(WebSocket.CLOSED));
  await clock.run(600_000);
  expect(closes).toHaveLength(1);
  expect(sockets).toHaveLength(1);
  expect(host.tokens).toHaveLength(1);
});

/** Only the runtime lab's backend is wanted: its own relay device is given a socket that never opens. */
function labBackend(disk: Disk, identity: RelayKeyPair) {
  const { backend, write } = startHost({
    clock: createFakeClock(), room: { socketFor: () => () => ({ send() {}, close() {} }) } as unknown as TestHostOptions['room'],
    disk, identity, allowed: [], bootId: 'unused',
  });
  return { backend, write };
}

/** The room's clock moves only here, and which of two sockets is newer is told by it. */
const moveRoomClock = (ms: number) => clocked.json(`/test/clock?by=${ms}`);

it('paces a burst so that the room never refuses it', async () => {
  const account = newAccount();
  const clock = createFakeClock();
  const one = person(clocked, account, Api.bearer(account), 'one', clock);
  const link = await one.relay.ready();
  const two = await person(clocked, account, Api.bearer(account), 'two').relay.ready();
  await until(() => expect(link.peer(two.endpoint)).toBeDefined());
  const pipe = 'ab'.repeat(16);
  const arrived: number[] = [];
  two.open(link.endpoint, pipe, { frame: (_kind, payload) => arrived.push(Buffer.from(payload).readUInt32BE(0)), gone() {} });
  let gone: string | null = null;
  const channel = link.open(two.endpoint, pipe, { frame() {}, gone: detail => { gone = detail; } });

  // More than the 6,000 the room takes in a minute; its clock stands still, so all of them fall in one.
  const total = 6_500;
  for (let n = 0; n < total; n += 1) {
    const payload = Buffer.alloc(4);
    payload.writeUInt32BE(n);
    channel.send(RELAY_FRAME_RECORD, payload);
  }
  await until(() => expect(arrived.length).toBe(RELAY_PACE_FRAMES));
  // A minute for both: the rest leaves on the device's clock and meets a new window in the room.
  await moveRoomClock(60_000);
  await clock.run(60_000);
  await until(() => expect(arrived.length).toBe(total));
  expect(arrived).toEqual(Array.from({ length: total }, (_, n) => n));
  expect(one.refused).toEqual([]);
  expect(gone).toBeNull();

  // The room was counting: without the pacer it refuses at its own limit.
  const frame = Buffer.concat([Buffer.from(`01030000${two.endpoint}${pipe}`, 'hex'), Buffer.alloc(4)]);
  for (let n = total - RELAY_PACE_FRAMES; n < 6_001; n += 1) one.socket().send(frame);
  await until(() => expect(one.refused).toEqual(['rateLimited']));
});

/** A host process as the client meets it: its own socket, acceptor and boot. */
function serve(host: Awaited<ReturnType<typeof enrolledHost>>, responder: ReturnType<typeof createHostResponder>, clock?: FakeClock) {
  const device = host.start(clock);
  const pipes: HostPipe[] = [];
  const frames: string[] = [];
  createRelayAcceptor({
    relay: device.relay, identity: host.identity, hostName: () => 'devbox', policy: createFixedKeyPolicy([CLIENT_KEY.publicKey]),
    onPipe(pipe) {
      pipes.push(pipe);
      pipe.onFrame(frame => frames.push(frame.type));
      responder.attach(pipe);
    },
  });
  return { ...device, pipes, frames };
}

function hostClient(host: Awaited<ReturnType<typeof enrolledHost>>, desktop: ReturnType<typeof person>, extra: Partial<Parameters<typeof createRelayHostClient>[0]> = {}) {
  const client = createRelayHostClient({
    relay: desktop.relay, identity: CLIENT_KEY, allowedOrigin: clocked.url, name: 'Desk', kind: 'desktop',
    host: { origin: clocked.url, noiseKey: encodeRelayPublicKey(host.identity.publicKey), find: { keyId: host.credentials.keyId }, label: 'lab' },
    store: createMemoryHostClientStore(), client: { name: 't', version: '0', instanceId: 't' }, renders: { decisionKinds: ['askUserQuestion'] }, ...extra,
  });
  return client;
}

it('of two sockets of one host keeps the newer, and of two computers with one key the one it knows', async () => {
  for (const how of ['oneBoot', 'twoBoots'] as const) {
    const account = newAccount();
    const bearer = Api.bearer(account);
    const host = await enrolledHost(clocked, bearer);
    const disks = how === 'oneBoot' ? [createDisk({ s1: 1 })] : [createDisk({ s1: 1 }), createDisk({ s1: 1 })];
    const responders = disks.map((disk, n) => createHostResponder({ backend: labBackend(disk, host.identity).backend, bootId: `boot-${n}` }));
    const older = serve(host, responders[0]!);
    await older.relay.ready();
    await moveRoomClock(1_000);
    const newer = serve(host, responders.at(-1)!);
    await newer.relay.ready();

    const duplicated: unknown[] = [];
    const store = createMemoryHostClientStore({ binding: { hostId: disks[0]!.hostId, hostName: 'lab', epoch: disks[0]!.epoch, bootId: 'boot-0', protocol: 1 } });
    const desktop = person(clocked, account, bearer);
    expect((await desktop.relay.ready()).peers().map(peer => peer.keyId)).toEqual([host.credentials.keyId, host.credentials.keyId]);
    const client = hostClient(host, desktop, { store, onHostDuplicated: info => duplicated.push(info) });
    client.start();
    await expect(client.submitPrompt({ sessionId: 's1', text: 'go', promptId: 'p1' })).resolves.toMatchObject({ promptId: 'p1', duplicate: false });
    expect(client.status()).toMatchObject({ state: 'ready', binding: { bootId: 'boot-0' } });

    const [kept, other] = how === 'oneBoot' ? [newer, older] : [older, newer];
    await until(() => expect(other.pipes.map(pipe => pipe.closed)).toEqual([true]));
    expect(kept.pipes.map(pipe => pipe.closed)).toEqual([false]);
    // Each was asked who it is, and only the kept one was given work.
    expect(other.frames).toEqual(['hello']);
    expect(disks.map(disk => disk.executions)).toEqual(how === 'oneBoot' ? [['p1']] : [['p1'], []]);
    expect(duplicated).toEqual(how === 'oneBoot' ? [] : [{ candidates: 2, kept: true }]);
    client.close();
    for (const device of [older, newer, desktop]) device.relay.stop();
    for (const responder of responders) responder.close();
  }
});

it('a host that lost its socket replaces it in the room, and the session goes on where it was', async () => {
  const account = newAccount();
  const bearer = Api.bearer(account);
  const host = await enrolledHost(clocked, bearer);
  const disk = createDisk({ s1: 3 });
  const { backend, write } = labBackend(disk, host.identity);
  const responder = createHostResponder({ backend, bootId: 'boot-0' });
  const clock = createFakeClock();
  const served = serve(host, responder, clock);
  const before = (await served.relay.ready()).endpoint;
  const desktop = person(clocked, account, bearer);
  const events: HostClientEvent[] = [];
  const client = hostClient(host, desktop);
  client.onEvent(event => events.push(event));
  client.openSession('s1');
  client.start();
  const rows = () => client.range('s1')?.rows.map(row => row.content);
  await until(() => expect(rows()).toEqual(['old 0', 'old 1', 'old 2']));

  // Its network changes while rows are on their way. The host knows; the room has heard nothing and still lists the socket.
  const old = served.socket();
  for (let n = 0; n < 20; n += 1) write('s1', `row ${n}`);
  old.emit('error', new Error('network changed'));
  expect(served.closes).toMatchObject([{ code: 1006 }]);
  for (let n = 20; n < 40; n += 1) write('s1', `row ${n}`);
  const sent = client.submitPrompt({ sessionId: 's1', text: 'go', promptId: 'p1' });
  expect(old.readyState).toBe(WebSocket.OPEN);

  await clock.run(1_000);
  const after = (await served.relay.ready()).endpoint;
  expect(new URL(served.socket().url).searchParams.get('supersedes')).toBe(before);
  // The room ended the old one because the new one named it.
  await until(() => expect(served.closeFrames).toEqual([4001]));
  await until(() => expect(desktop.relay.link()!.peers().map(peer => peer.endpoint)).toEqual([after]));
  await expect(sent).resolves.toMatchObject({ promptId: 'p1' });
  await until(() => expect(rows()).toEqual(disk.rows.get('s1')!.map(row => row.content)));
  expect(rows()).toHaveLength(44);
  expect(disk.executions).toEqual(['p1']);
  expect(events.some(event => event.type === 'hostRestarted')).toBe(false);
  // The device was not told of 4001: that was about a socket it had already given up.
  expect(served.closes).toHaveLength(1);
  expect(served.pipes.map(pipe => pipe.closed)).toEqual([true, false]);
  client.close();
  responder.close();
});

it('a request to join waits, is kept alive and gets its result; one that is given up is reported', async () => {
  const account = newAccount();
  const bearer = Api.bearer(account);
  const host = await enrolledHost(clocked, bearer);
  const clock = createFakeClock();
  const hostDevice = host.start(clock);
  const opened: RelayClientPeer[] = [];
  const ended: Array<{ peer: RelayClientPeer; state: unknown }> = [];
  const attached: HostPipe[] = [];
  let asked = 0;
  const acceptor = createRelayAcceptor({
    relay: hostDevice.relay, identity: host.identity, hostName: () => 'devbox', onPipe: pipe => attached.push(pipe),
    policy: {
      isAdmitted: () => false,
      onHello: () => { const requestId = `req-${++asked}`; return { reply: { result: 'pending', requestId, expiresInMs: 300_000, nonce: Buffer.alloc(16, 0xb0).toString('base64url') }, state: { requestId } }; },
      onOpen: peer => { opened.push(peer); return 'wait'; },
      onWaitingEnd: (peer, state) => { ended.push({ peer, state }); },
    },
  });
  await hostDevice.relay.ready();
  const desktop = person(clocked, account, bearer, 'desktop-1', clock);
  const link = await desktop.relay.ready();
  const ask = async () => {
    const attempt = await attemptRelayPipe({
      link, peer: link.peers()[0]!, device: 'desktop-1', clock, identity: CLIENT_KEY, hostKey: host.identity.publicKey, name: 'Desk', kind: 'desktop',
      join: { commit: 'commitment', opening: Buffer.alloc(16, 0xa0) },
    });
    if (attempt.result !== 'pending') throw new Error(JSON.stringify(attempt));
    await until(() => expect(acceptor.counts()).toMatchObject({ waiting: 1 }));
    return attempt;
  };

  const first = await ask();
  expect(first).toMatchObject({ requestId: 'req-1', expiresInMs: 300_000, hostName: 'devbox' });
  // The host's acknowledgement of `open`, then four minutes: past the 90 seconds a silent one is given.
  const devices = [hostDevice, desktop];
  await until(() => expect(desktop.heard.messages).toBeGreaterThanOrEqual(3));
  for (let n = 0; n < 8; n += 1) {
    const before = [desktop.heard.messages, ...devices.map(device => device.heard.pongs)];
    await clock.run(30_000);
    // What the fake clock sent is answered in real time, and it moves on only after that.
    await until(() => expect([desktop.heard.messages, ...devices.map(device => device.heard.pongs)]).toEqual(before.map(count => count + 1)));
  }
  expect(acceptor.counts()).toMatchObject({ waiting: 1 });
  expect(acceptor.resolve(opened[0]!, RELAY_RESULT_APPROVED)).toBe(true);
  await expect(first.waiting.outcome).resolves.toBe('approved');
  expect(ended).toEqual([]);

  const second = await ask();
  second.waiting.close(RELAY_CLOSE_REASON_NORMAL);
  await until(() => expect(ended).toHaveLength(1));
  expect(ended[0]!.peer).toBe(opened[1]);
  expect(ended[0]!.state).toEqual({ requestId: 'req-2' });
  expect(acceptor.counts()).toMatchObject({ waiting: 0 });
  expect(attached).toEqual([]);
  expect([hostDevice.closes, desktop.closes]).toEqual([[], []]);
});

it('runs the existing protocol: a client that was waiting opens a session and gets its page and a live row', async () => {
  const host = await enrolledHost(standalone, BEARER);
  const desktop = person(standalone, OWNER, BEARER);
  const events: HostClientEvent[] = [];
  const client = createRelayHostClient({
    relay: desktop.relay, identity: CLIENT_KEY, allowedOrigin: standalone.url, name: 'Desk', kind: 'desktop',
    host: { origin: standalone.url, noiseKey: encodeRelayPublicKey(host.identity.publicKey), find: { keyId: host.credentials.keyId }, label: 'lab' },
    store: createMemoryHostClientStore(), client: { name: 't', version: '0', instanceId: 't' }, renders: { decisionKinds: ['askUserQuestion'] },
  });
  client.onEvent(event => events.push(event));
  client.openSession('s1');
  client.start();
  await until(() => expect(events).toContainEqual(expect.objectContaining({ type: 'status', status: expect.objectContaining({ lastFailure: expect.objectContaining({ code: 'hostOffline' }) }) })));

  const { backend, write } = labBackend(createDisk({ s1: 3 }), host.identity);
  const responder = createHostResponder({ backend, bootId: 'boot-1' });
  const hostDevice = host.start();
  createRelayAcceptor({
    relay: hostDevice.relay, identity: host.identity, hostName: () => 'devbox', policy: createFixedKeyPolicy([CLIENT_KEY.publicKey]),
    onPipe: pipe => { responder.attach(pipe); },
  });

  const rows = () => client.range('s1')?.rows.map(row => row.content);
  await until(() => expect(rows()).toEqual(['old 0', 'old 1', 'old 2']));
  expect(client.status().state).toBe('ready');
  write('s1', 'a live row');
  await until(() => expect(rows()).toEqual(['old 0', 'old 1', 'old 2', 'a live row']));
  const transcripts = events.flatMap(event => (event.type === 'transcript' ? [event.live] : []));
  expect([transcripts[0], transcripts.at(-1)]).toEqual([false, true]);
  client.close();
  responder.close();
});
