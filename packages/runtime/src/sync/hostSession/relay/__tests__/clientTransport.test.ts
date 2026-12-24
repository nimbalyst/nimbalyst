// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

import { RELAY_CLOSE_REASON_NORMAL, RELAY_FRAME_MESSAGE_1, type HostTranscriptEntry } from '@nimbalyst/collab-protocol';

import { createMemoryHostClientStore } from '../../hostClient';
import { createRelayDevice } from '../device';
import { RelayKeyPair, encodeRelayPublicKey } from '../keys';
import { createFakeClock } from './fakeClock';
import { createForwarder } from './forwarder';
import { ACCESS, createDisk, startClient, startHost, type TestHostOptions } from './relayLab';

function lab(disk = createDisk({ s1: 3 })) {
  const clock = createFakeClock();
  const room = createForwarder(clock, { delay: 5 });
  const identity = RelayKeyPair.generate();
  const mine = RelayKeyPair.generate();
  const host = (extra: Partial<TestHostOptions> = {}) => startHost({ clock, room, disk, identity, allowed: [mine], bootId: 'boot-1', ...extra });
  const client = (extra: Partial<Parameters<typeof startClient>[0]> = {}) => startClient({ clock, room, identity: mine, hostKey: identity, ...extra });
  /** A socket listed as the host that never answers anything. */
  async function stale() {
    const dead = startHost({ clock, room, disk, identity, allowed: [], bootId: 'boot-dead' });
    await clock.run(50);
    const endpoint = dead.endpoint();
    room.sockets().find((socket) => socket.endpoint === endpoint)!.strand();
    return endpoint;
  }
  return { clock, room, identity, mine, disk, host, client, stale };
}

const messages1 = (l: ReturnType<typeof lab>, to?: string) => l.room.log.filter((frame) => frame.kind === RELAY_FRAME_MESSAGE_1 && (to === undefined || frame.to === to));

describe('choosing among candidates', () => {
  it('goes to an older candidate when the newer does not answer, within 6 seconds (T8.1)', async () => {
    const l = lab();
    const host = l.host();
    await l.clock.run(1_000);
    const dead = await l.stale();
    const c = l.client();
    await l.clock.run(50);
    c.client.start();
    await l.clock.run(6_000);
    expect(c.client.status()).toMatchObject({ state: 'ready', binding: { bootId: 'boot-1' } });
    expect(messages1(l).map((frame) => frame.to)).toEqual([dead, host.endpoint()]);
    // One stale socket beside a good one is no reason to doubt the host (T8.4).
    expect(c.failures()).toEqual([]);
  });

  it('greets both of two that answer before any prompt leaves, and closes the one not kept (T8.2)', async () => {
    const l = lab();
    const host = l.host();
    await l.clock.run(1_000);
    // The same process with a second socket: the same boot id.
    host.connect();
    const duplicated = vi.fn();
    const c = l.client({ extra: { onHostDuplicated: duplicated } });
    await l.clock.run(50);
    void c.client.submitPrompt({ sessionId: 's1', text: 'go', promptId: 'p1' });
    c.client.start();
    await l.clock.run(2_000);
    expect(c.client.status()).toMatchObject({ state: 'ready' });
    // The client's own hello was answered with what came, so each pipe carried one.
    expect(host.types().filter((type) => type === 'hello')).toHaveLength(2);
    expect(host.types().indexOf('submitPrompt')).toBeGreaterThan(host.types().lastIndexOf('hello'));
    expect(l.disk.executions).toEqual(['p1']);
    expect(host.pipes.map((pipe) => pipe.closed)).toHaveLength(2);
    expect(host.pipes.filter((pipe) => pipe.closed)).toHaveLength(1);
    expect(host.ended).toMatchObject([{ by: 'peer', reason: RELAY_CLOSE_REASON_NORMAL }]);
    // One process with two sockets is not two computers.
    expect(duplicated).not.toHaveBeenCalled();
    // Kept: the newest.
    expect(host.acceptor.counts().attached).toBe(0);
  });

  it.each([
    ['matches the first', 'boot-a', 'boot-a'],
    ['matches the second', 'boot-b', 'boot-b'],
    ['matches neither', 'boot-x', null],
    ['is empty', null, null],
  ])('of two live machines keeps the one the binding knows and says so: it %s (T8.3, T8.7)', async (_name, stored, kept) => {
    const l = lab();
    const hosts = [l.host({ bootId: 'boot-a' })];
    await l.clock.run(1_000);
    hosts.push(l.host({ bootId: 'boot-b', disk: createDisk({ s1: 3 }) }));
    const store = createMemoryHostClientStore(stored ? { binding: { hostId: l.disk.hostId, hostName: 'lab', epoch: 'm:lab', bootId: stored, protocol: 1 } } : {});
    const told: Array<{ candidates: number; kept: boolean }> = [];
    const c = l.client({ store, extra: { onHostDuplicated: (info) => told.push(info) } });
    await l.clock.run(50);
    void c.client.submitPrompt({ sessionId: 's1', text: 'go', promptId: 'p1' }).catch(() => {});
    c.client.start();
    await l.clock.run(20_000);
    const prompted = hosts.filter((host) => host.types().includes('submitPrompt')).map((host) => host.bootId);
    // The person is told in both cases (T8.7): the copy that was not kept is still running.
    expect(told[0]).toEqual({ candidates: 2, kept: kept !== null });
    if (kept) {
      expect(told).toHaveLength(1);
      expect(c.client.status()).toMatchObject({ state: 'ready', binding: { bootId: kept } });
      expect(prompted).toEqual([kept]);
    } else {
      expect(c.client.status()).toMatchObject({ state: 'unreachable', lastFailure: { code: 'hostDuplicated' } });
      expect(prompted).toEqual([]);
    }
    expect(hosts.flatMap((host) => host.pipes).filter((pipe) => !pipe.closed)).toHaveLength(kept ? 1 : 0);
  });

  it('says as a code why a host would not have it, and opens with the hello of a client that takes device changes', async () => {
    const l = lab();
    const host = l.host();
    await l.clock.run(1_000);
    const c = l.client({ extra: { accepts: ['devices.v1'] } });
    await l.clock.run(50);
    c.client.start();
    await l.clock.run(2_000);
    // One hello: the client's own was answered with what the transport's brought, which needs the two to be the same.
    expect(host.received.filter((frame) => frame.type === 'hello')).toEqual([expect.objectContaining({ accepts: ['devices.v1'] })]);
    expect(c.client.status().state).toBe('ready');

    const stranger = l.client({ identity: RelayKeyPair.generate(), device: 'desktop-2' });
    await l.clock.run(50);
    stranger.client.start();
    await l.clock.run(2_000);
    expect(stranger.client.status()).toMatchObject({ lastFailure: { code: 'hostRefused', refusal: 'notAllowed' } });
  });

  it('a second machine that opens and then says nothing does not hold up the one that answered', async () => {
    const l = lab();
    const host = l.host();
    await l.clock.run(1_000);
    l.host({ bootId: 'boot-mute', policy: (base) => ({ ...base, onOpen: () => new Promise(() => {}) }) });
    const c = l.client();
    await l.clock.run(50);
    c.client.start();
    await l.clock.run(25_000);
    expect(c.client.status()).toMatchObject({ state: 'ready', binding: { bootId: 'boot-1' } });
    expect(host.pipes.some((pipe) => !pipe.closed)).toBe(true);
  });

  it('finds a desktop by its device id and only while it states a key', async () => {
    const l = lab();
    const desktop = (device: string, noiseKey?: Uint8Array) => createRelayDevice({ access: async () => ACCESS, device, kind: 'desktop', name: () => '', clock: l.clock, random: () => 0, noiseKey: () => noiseKey, socket: l.room.socketFor({ auth: 'user' }) }).start();
    desktop('desktop-9');
    desktop('desktop-8', l.identity.publicKey);
    l.host();
    const c = l.client({ record: { find: { device: 'desktop-9' } } });
    await l.clock.run(50);
    c.client.start();
    await l.clock.run(1_000);
    expect(c.failures().at(-1)).toBe('hostOffline');
    expect(messages1(l)).toEqual([]);
    desktop('desktop-9', l.identity.publicKey);
    await l.clock.run(6_000);
    expect(new Set(messages1(l).map((frame) => l.room.sockets().find((socket) => socket.endpoint === frame.to)!.peer.device))).toEqual(new Set(['desktop-9']));
  });
});

describe('failing to connect', () => {
  it('says a host could not be verified after a minute of every candidate failing, and tries every 5 minutes (T8.4)', async () => {
    const l = lab();
    // Another key behind the same id is what a false host looks like.
    const other = RelayKeyPair.generate();
    startHost({ clock: l.clock, room: l.room, disk: l.disk, identity: l.identity, allowed: [l.mine], bootId: 'boot-1' });
    const c = l.client({ record: { noiseKey: encodeRelayPublicKey(other.publicKey) } });
    await l.clock.run(50);
    c.client.start();
    await l.clock.run(59_000);
    expect(c.failures()).not.toContain('hostNotVerified');
    await l.clock.run(70_000);
    expect(c.client.status()).toMatchObject({ state: 'unreachable', lastFailure: { code: 'hostNotVerified' } });
    const at = messages1(l).at(-1)!.at;
    const before = messages1(l).length;
    await l.clock.run(3 * 300_000 + 1_000);
    const times = messages1(l).slice(before).map((frame) => frame.at);
    expect(times).toHaveLength(3);
    [at, ...times].reduce((previous, time) => { expect(time - previous).toBeGreaterThanOrEqual(299_000); expect(time - previous).toBeLessThanOrEqual(301_000); return time; });
  });

  it('recovers by itself at the next of those attempts', async () => {
    const l = lab();
    let deaf = true;
    l.room.setFate((frame) => (deaf && frame.kind === RELAY_FRAME_MESSAGE_1 ? 'drop' : 'deliver'));
    l.host();
    const c = l.client();
    await l.clock.run(50);
    c.client.start();
    await l.clock.run(140_000);
    expect(c.client.status()).toMatchObject({ state: 'unreachable', lastFailure: { code: 'hostNotVerified' } });
    deaf = false;
    await l.clock.run(300_000);
    expect(c.client.status().state).toBe('ready');
  });

  it('starts at most two handshakes with one endpoint in any minute, whatever makes it try (T8.5)', async () => {
    const l = lab();
    const host = l.host({ allowed: [] });
    const c = l.client();
    await l.clock.run(50);
    c.client.start();
    for (let i = 0; i < 100; i++) { await l.clock.run(3_000); c.client.retry(); }
    const times = messages1(l, host.endpoint()).map((frame) => frame.at);
    expect(times.length).toBeGreaterThan(4);
    for (let i = 2; i < times.length; i++) expect(times[i] - times[i - 2]).toBeGreaterThanOrEqual(60_000);
    // So a client can never make a host ignore it.
    expect(host.acceptor.failures(c.relay.link()!.endpoint).ignored).toBe(false);
    expect(c.client.status()).toMatchObject({ lastFailure: { code: expect.stringMatching(/hostRefused|noResponse/) } });
  });

  it('refuses a host record that names another origin before any request is made (T8.6)', async () => {
    const l = lab();
    const access = vi.fn(async () => ACCESS);
    const socket = vi.fn(l.room.socketFor({ auth: 'user' }));
    const fetched = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'));
    const relay = createRelayDevice({ access, device: 'desktop-1', kind: 'desktop', name: () => '', clock: l.clock, socket });
    for (const origin of ['https://evil.example', 'http://relay.example.test', 'https://relay.example.test:8443', 'https://relay.example.test@evil.example', 'nonsense', '']) {
      const c = l.client({ record: { origin }, extra: { relay } });
      c.client.start();
      await l.clock.run(1_000);
      expect(c.client.status(), origin).toMatchObject({ state: 'unreachable', lastFailure: { code: 'invalidRoute' } });
      c.client.close();
      c.relay.stop();
    }
    expect([access.mock.calls.length, socket.mock.calls.length, fetched.mock.calls.length]).toEqual([0, 0, 0]);
    fetched.mockRestore();
  });

  it('a record whose key is not 32 bytes is refused before a handshake (T5.9)', async () => {
    const l = lab();
    l.host();
    for (const bytes of [31, 44]) {
      const c = l.client({ record: { noiseKey: Buffer.alloc(bytes, 1).toString('base64url') } });
      c.client.start();
      await l.clock.run(1_000);
      expect(c.client.status()).toMatchObject({ state: 'unreachable', lastFailure: { code: 'invalidRoute' } });
    }
    expect(messages1(l)).toEqual([]);
  });

  it('an unreachable relay is said as such, and the client connects when it returns', async () => {
    const l = lab();
    l.room.refuseConnects(() => ({ status: 503 }));
    l.host();
    const c = l.client();
    c.client.start();
    await l.clock.run(20_000);
    expect(c.failures().at(-1)).toBe('relayUnreachable');
    l.room.refuseConnects(null);
    await l.clock.run(60_000);
    expect(c.client.status().state).toBe('ready');
  });
});

describe('a connected client', () => {
  it('closes for a rekey only once nothing it asked is unanswered, and is back at once', async () => {
    const l = lab();
    let release!: () => void;
    const host = l.host({ backend: { listSessions: () => new Promise((resolve) => { release = () => resolve({ sessions: [] } as never); }) } });
    const c = l.client({ extra: { limits: { dueMs: 600_000 } } });
    await l.clock.run(50);
    c.client.openSession('s1');
    c.client.start();
    await l.clock.run(590_000);
    expect(c.client.status().state).toBe('ready');
    const asked = c.client.request({ type: 'listSessions' });
    await l.clock.run(15_000);
    // Due, and held off by the request that is out.
    expect(host.pipes).toHaveLength(1);
    expect(host.pipes[0].closed).toBe(false);
    release();
    await l.clock.run(20);
    await expect(asked).resolves.toEqual({ sessions: [] });
    await l.clock.run(200);
    expect(host.pipes).toHaveLength(2);
    expect(host.pipes[0].closed).toBe(true);
    expect(c.client.status().state).toBe('ready');
    expect(c.client.range('s1')?.rows).toHaveLength(3);
  });

  it('pings every 30 seconds while a session is open and every 5 minutes while none is', async () => {
    const l = lab();
    const host = l.host();
    const c = l.client();
    await l.clock.run(50);
    c.client.start();
    await l.clock.run(20_000);
    const records = () => l.room.log.filter((frame) => frame.kind === 3 && frame.to === host.endpoint()).length;
    let before = records();
    await l.clock.run(600_000);
    expect(records() - before).toBe(2);
    c.client.openSession('s1');
    await l.clock.run(20_000);
    before = records();
    await l.clock.run(600_000);
    expect(records() - before).toBe(20);
    c.client.closeSession('s1');
    await l.clock.run(20_000);
    before = records();
    await l.clock.run(600_000);
    expect(records() - before).toBe(2);
  });

  it('eight sessions catch up two requests at a time over a slow line, and an answer given meanwhile is not held up (T7.1)', async () => {
    const clock = createFakeClock();
    // Eight first pages of 480 KB are a minute of this line (a longer row would be shortened by the host); the client gives an answer's reply 30 seconds.
    const room = createForwarder(clock, { delay: 50, bytesPerSecond: 64 * 1024 });
    const identity = RelayKeyPair.generate();
    const mine = RelayKeyPair.generate();
    const sessions = Array.from({ length: 8 }, (_, i) => `s${i}`);
    const disk = createDisk(Object.fromEntries(sessions.map((id) => [id, 0])));
    for (const id of sessions) {
      const rows: HostTranscriptEntry[] = disk.rows.get(id)!;
      for (let i = 0; i < 32; i++) { disk.seq += 1; rows.push({ seq: disk.seq, createdAt: disk.seq, source: 'claude-code', direction: 'output', content: 'x'.repeat(15_000), hidden: false }); }
    }
    const answered: number[] = [];
    const host = startHost({ clock, room, disk, identity, allowed: [mine], bootId: 'boot-1', backend: {
      answerDecision: async (request) => { answered.push(clock.now()); return { outcome: 'applied', state: 'answered', decisionId: request.decisionId, answerId: request.answerId } as never; },
    } });
    const c = startClient({ clock, room, identity: mine, hostKey: identity });
    for (const id of sessions) c.client.openSession(id);
    let most = 0;
    let out = 0;
    // Counted at the host: a request arriving, and its page having been read by the client.
    c.client.onEvent((event) => { if (event.type === 'transcript') out -= 1; });
    await clock.run(500);
    const push = host.received.push.bind(host.received);
    host.received.push = (...frames) => { for (const frame of frames) if (frame.type === 'open' || frame.type === 'pull') { out += 1; most = Math.max(most, out); } return push(...frames); };
    c.client.start();
    await clock.run(3_000);
    expect(c.client.status().state).toBe('ready');
    const asked = clock.now();
    let applied = 0;
    let heldThen = 0;
    void c.client.answerDecision({ sessionId: 's0', decisionId: 'd1', answer: { type: 'answer', value: {} }, answerId: 'a1' }).then(() => {
      applied = clock.now();
      heldThen = sessions.filter((id) => c.client.range(id)?.rows.length === 32).length;
    });
    await clock.run(120_000);
    expect(answered).toHaveLength(1);
    expect(applied - asked).toBeLessThan(20_000);
    expect(applied).toBeGreaterThan(0);
    // Most of the catching up was still ahead of it.
    expect(heldThen).toBeLessThan(4);
    expect(most).toBe(2);
    expect(host.pipes).toHaveLength(1);
    for (const id of sessions) expect(c.client.range(id)?.rows).toHaveLength(32);
  });

  it('is told a new host is another host, and never sends it the old one\'s work', async () => {
    const l = lab();
    const first = l.host();
    const c = l.client();
    await l.clock.run(50);
    c.client.start();
    await l.clock.run(500);
    first.crash();
    // The same key, another database: what a restored or rebuilt machine is.
    const other = createDisk({ s1: 1 });
    other.hostId = 'host-other';
    const second = l.host({ disk: other, bootId: 'boot-2' });
    void c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' }).catch(() => {});
    await l.clock.run(10_000);
    expect(c.client.status()).toMatchObject({ state: 'replacedHost', hostId: 'host-other' });
    expect(second.types()).toEqual(['hello']);
  });
});
