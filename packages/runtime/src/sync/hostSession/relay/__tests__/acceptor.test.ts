// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  RELAY_CLOSE_REASON_NORMAL,
  RELAY_CLOSE_REASON_PROTOCOL_ERROR,
  RELAY_CLOSE_REASON_REMOVED,
  RELAY_CLOSE_REASON_SHUTTING_DOWN,
  RELAY_FRAME_MESSAGE_1,
  RELAY_FRAME_MESSAGE_2,
  RELAY_FRAME_RECORD,
  RELAY_FRAME_RESET,
  RELAY_HOST_IDLE_WAITING_MS,
  RELAY_MAX_SEEN_PAIRS,
  RELAY_RECORD_DATA,
  RELAY_RECORD_OPEN,
  RELAY_RESULT_APPROVED,
  type HostFrame,
  type RelayHelloPayload,
} from '@nimbalyst/collab-protocol';

import { openClientLinePipe, type HostPipe } from '../../pipe';
import { createFixedKeyPolicy, createRelayAcceptor, type AdmissionOutcome, type AdmissionPolicy, type RelayClientPeer } from '../acceptor';
import { attemptRelayPipe, type RelayAttemptOptions, type RelayAttemptResult } from '../connect';
import { createRelayDevice } from '../device';
import { RelayKeyPair, encodeRelayPublicKey, newRelayId, relayKeyId } from '../keys';
import type { RelayLink } from '../link';
import { RelayHandshake, type RelayCipher } from '../noise';
import { encodeHandshakePayload, encodeRelayFrame, parseReplyPayload, relayPrologue } from '../wire';
import { createFakeClock } from './fakeClock';
import { createForwarder } from './forwarder';

const ACCESS = { origin: 'https://relay.example.test', roomPath: '/sync/org:o:user:u:relay', token: 't' };
const HOST_DEVICE = 'host_1';

/** A host behind the forwarder, with a policy that records every call, and as many clients as a test wants. */
async function lab(options: { policy?: (base: AdmissionPolicy) => Partial<AdmissionPolicy>; allowed?: RelayKeyPair[]; maxSeenPairs?: number } = {}) {
  const clock = createFakeClock();
  const room = createForwarder(clock);
  const identity = RelayKeyPair.generate();
  const allowed = options.allowed ?? [RelayKeyPair.generate()];
  const base = createFixedKeyPolicy(allowed.map((key) => key.publicKey));
  const chosen = { ...base, ...options.policy?.(base) };
  const calls: string[] = [];
  const policy: AdmissionPolicy = {
    ...chosen,
    onHello(peer, payload) { calls.push('onHello'); return chosen.onHello(peer, payload); },
    onOpen(peer, payload, body, state) { calls.push('onOpen'); return chosen.onOpen(peer, payload, body, state); },
  };
  const pipes: Array<{ pipe: HostPipe; peer: RelayClientPeer }> = [];
  const relay = createRelayDevice({ access: async () => ACCESS, device: HOST_DEVICE, kind: 'host', name: () => 'devbox', clock, random: () => 0, socket: room.socketFor({ auth: 'host', hostId: HOST_DEVICE, keyId: relayKeyId(identity.publicKey), noiseKey: encodeRelayPublicKey(identity.publicKey) }) });
  const acceptor = createRelayAcceptor({ relay, identity, hostName: () => 'devbox', policy, onPipe: (pipe, peer) => pipes.push({ pipe, peer }), ...(options.maxSeenPairs ? { maxSeenPairs: options.maxSeenPairs } : {}) });
  relay.start();
  await clock.run(0);

  async function client(key = allowed[0], device = 'desktop-1') {
    const own = createRelayDevice({ access: async () => ACCESS, device, kind: 'desktop', name: () => 'Desk', clock, random: () => 0, socket: room.socketFor({ auth: 'user' }) });
    own.start();
    await clock.run(0);
    const link = own.link()!;
    const hostPeer = () => link.peers().find((peer) => peer.device === HOST_DEVICE)!;
    return {
      link, own, key, device, hostPeer,
      attempt: (extra: Partial<RelayAttemptOptions> = {}) => attemptRelayPipe({ link, device, clock, identity: key, peer: hostPeer(), hostKey: identity.publicKey, name: 'Desk', kind: 'desktop', ...extra }),
      raw: (raw: RawOptions = {}) => rawAttempt({ link, device, key, hostKey: identity.publicKey, hostEndpoint: hostPeer().endpoint, ...raw }),
    };
  }
  return { clock, room, identity, allowed, calls, pipes, acceptor, relay, client, reply: (kind: number, from = relay.link()!.endpoint) => room.log.filter((frame) => frame.kind === kind && frame.from === from).length };
}
type Lab = Awaited<ReturnType<typeof lab>>;

interface RawOptions { pipe?: string; payload?: object | Buffer; message1?: Buffer; responderDevice?: string }

/** A client made of a handshake and nothing else: it sends what a test tells it to. */
function rawAttempt(options: { link: RelayLink; device: string; key: RelayKeyPair; hostKey: Uint8Array; hostEndpoint: string } & RawOptions) {
  const pipe = options.pipe ?? newRelayId();
  const handshake = RelayHandshake.initiator({
    local: options.key, remotePublic: options.hostKey,
    prologue: relayPrologue({ initiatorEndpoint: options.link.endpoint, responderEndpoint: options.hostEndpoint, pipe, initiatorDevice: options.device, responderDevice: options.responderDevice ?? HOST_DEVICE }),
  });
  const payload = options.payload ?? { v: 1, name: 'Raw', kind: 'desktop' };
  const message1 = options.message1 ?? handshake.writeMessage1(Buffer.isBuffer(payload) ? payload : encodeHandshakePayload(payload));
  const got: Array<{ kind: number; payload: Buffer }> = [];
  const channel = options.link.open(options.hostEndpoint, pipe, { frame: (kind, bytes) => got.push({ kind, payload: Buffer.from(bytes) }), gone: () => {} });
  channel.send(RELAY_FRAME_MESSAGE_1, message1);
  let ciphers: { send: RelayCipher; receive: RelayCipher } | null = null;
  return {
    pipe, message1, got, channel,
    /** What the host answered: a parsed message 2, a reset reason, or nothing. */
    answer() {
      const first = got[0];
      if (!first) return 'none';
      if (first.kind === RELAY_FRAME_RESET) return `reset ${first.payload[0]}`;
      const read = handshake.readMessage2(first.payload);
      ciphers = read.keys.take();
      const reply = parseReplyPayload(read.payload, false)!;
      return reply.result === 'refused' ? `refused ${reply.reason}` : reply.result;
    },
    record(type: number, received = 0, body: Uint8Array = Buffer.alloc(0)) {
      const plaintext = Buffer.alloc(9 + body.length);
      plaintext[0] = type;
      plaintext.writeBigUInt64BE(BigInt(received), 1);
      plaintext.set(body, 9);
      channel.send(RELAY_FRAME_RECORD, ciphers!.send.encrypt(plaintext));
    },
    read: () => got.slice(1).map(({ kind, payload: bytes }) => (kind === RELAY_FRAME_RESET ? `reset ${bytes[0]}` : (([type, body]) => `${type}${body ? `:${body}` : ''}`)((() => { const p = ciphers!.receive.decrypt(bytes); return [p[0], p.subarray(9).toString('hex')]; })()))),
  };
}

const failuresOf = (l: Lab, link: RelayLink) => l.acceptor.failures(link.endpoint);

async function settled(l: Lab, attempt: Promise<RelayAttemptResult>, ms = 0): Promise<RelayAttemptResult> {
  let result: RelayAttemptResult | null = null;
  void attempt.then((value) => { result = value; });
  await l.clock.run(ms);
  if (!result) throw new Error('The attempt has not settled.');
  return result;
}

describe('what happens before the client\'s first record (T5.10)', () => {
  it('a replayed message 1 asks nothing again; one with no open attaches nothing; a bad first record is never an open', async () => {
    const l = await lab();
    const c = await l.client();
    const first = c.raw();
    await l.clock.run(0);
    expect(first.answer()).toBe('ok');
    expect(l.calls).toEqual(['onHello']);
    // The same bytes again, from the same socket.
    c.link.sendUnclaimed(RELAY_FRAME_MESSAGE_1, c.hostPeer().endpoint, first.pipe, first.message1);
    await l.clock.run(0);
    expect(l.calls).toEqual(['onHello']);
    await l.clock.run(5_000);
    expect(l.calls).toEqual(['onHello']);
    expect(l.pipes).toHaveLength(0);
    // And after its entry lapsed.
    c.link.sendUnclaimed(RELAY_FRAME_MESSAGE_1, c.hostPeer().endpoint, first.pipe, first.message1);
    await l.clock.run(0);
    expect(l.calls).toEqual(['onHello']);

    const data = c.raw();
    await l.clock.run(0);
    data.answer();
    data.record(RELAY_RECORD_DATA, 0, Buffer.of(1));
    await l.clock.run(0);
    expect(data.read()).toEqual(['5:03']);
    const other = await l.client();
    const garbage = other.raw();
    await l.clock.run(0);
    garbage.channel.send(RELAY_FRAME_RECORD, Buffer.alloc(30));
    await l.clock.run(0);
    expect(garbage.read()).toEqual(['reset 2']);
    expect(l.calls).toEqual(['onHello', 'onHello', 'onHello']);
    expect(l.pipes).toHaveLength(0);
    expect(l.acceptor.counts()).toMatchObject({ halfOpen: 0, attached: 0 });
  });

  it('a replay of the whole exchange, message 1 and open, reaches no policy either', async () => {
    const l = await lab();
    const c = await l.client();
    const result = await settled(l, c.attempt());
    expect(result.result).toBe('ok');
    const sent = l.room.log.filter((frame) => frame.from === c.link.endpoint);
    if (result.result === 'ok') result.pipe.close(RELAY_CLOSE_REASON_NORMAL);
    await l.clock.run(0);
    l.calls.length = 0;
    // From another socket the service controls: another endpoint, so another prologue.
    const other = await l.client();
    for (const frame of sent) other.link.sendUnclaimed(frame.kind as never, frame.to, frame.pipe, frame.bytes.subarray(36));
    // And from the same one.
    for (const frame of sent) c.link.sendUnclaimed(frame.kind as never, frame.to, frame.pipe, frame.bytes.subarray(36));
    await l.clock.run(0);
    expect(l.calls).toEqual([]);
    expect(l.acceptor.counts()).toMatchObject({ halfOpen: 0, attached: 0 });
  });
});

describe('each row for a message 1 (T5.12)', () => {
  it('1: the 11th in a second from one endpoint, and the 21st in all, get no reply', async () => {
    const l = await lab();
    const c = await l.client();
    const attempts = Array.from({ length: 11 }, () => c.raw({ payload: { v: 2 } }));
    await l.clock.run(0);
    expect(attempts.map((a) => a.answer())).toEqual([...Array(10).fill('refused unsupported'), 'none']);
    expect(failuresOf(l, c.link).count).toBe(0);
    const others = await Promise.all([l.client(), l.client()]);
    const more = others.flatMap((other) => Array.from({ length: 6 }, () => other.raw({ payload: { v: 2 } })));
    await l.clock.run(0);
    expect(more.filter((a) => a.answer() === 'none')).toHaveLength(2);
    await l.clock.run(1_000);
    const later = c.raw({ payload: { v: 2 } });
    await l.clock.run(0);
    expect(later.answer()).toBe('refused unsupported');
  });

  it('2: a source that is not in the roster gets no reply, and it counts', async () => {
    const l = await lab();
    const c = await l.client();
    const host = l.relay.link()!;
    (host as { peer: unknown }).peer = () => undefined;
    const attempt = c.raw();
    await l.clock.run(0);
    expect(attempt.answer()).toBe('none');
    expect(failuresOf(l, c.link).count).toBe(1);
  });

  it('3: a duplicate of a half-open, an attached, a waiting and a closed pair gets no reply', async () => {
    const waitingKey = RelayKeyPair.generate();
    const l = await lab({ policy: (base) => ({
      onHello: (peer, payload) => (peer.key.equals(waitingKey.publicKey) ? { reply: { result: 'pending', requestId: 'r', expiresInMs: 1_000 } } : base.onHello(peer, payload)),
      onOpen: (peer) => (peer.key.equals(waitingKey.publicKey) ? 'wait' : 'attach'),
    }) });
    const c = await l.client();
    const w = await l.client(waitingKey, 'desktop-2');
    const again = async (from: typeof c, attempt: ReturnType<typeof c.raw>) => {
      const before = l.room.log.length;
      from.link.sendUnclaimed(RELAY_FRAME_MESSAGE_1, from.hostPeer().endpoint, attempt.pipe, attempt.message1);
      await l.clock.run(0);
      return l.room.log.length - before;
    };
    const attached = c.raw();
    const waiting = w.raw();
    await l.clock.run(0);
    expect(await again(c, attached)).toBe(1); // only the duplicate itself
    expect([attached.answer(), waiting.answer()]).toEqual(['ok', 'pending']);
    attached.record(RELAY_RECORD_OPEN);
    waiting.record(RELAY_RECORD_OPEN);
    await l.clock.run(0);
    expect(l.acceptor.counts()).toMatchObject({ attached: 1, waiting: 1, halfOpen: 0 });
    expect(await again(c, attached)).toBe(1);
    expect(await again(w, waiting)).toBe(1);
    attached.record(5, 1, Buffer.of(RELAY_CLOSE_REASON_NORMAL));
    await l.clock.run(0);
    expect(l.acceptor.counts()).toMatchObject({ attached: 0, waiting: 1 });
    expect(await again(c, attached)).toBe(1);
    expect(failuresOf(l, c.link).count).toBe(0);
  });

  it('4 and 5: an impossible length, a wrong key, another prologue, and a payload that is no object get reset 2 and count', async () => {
    const l = await lab();
    const wrong = RelayKeyPair.generate();
    for (const make of [
      (c: Awaited<ReturnType<typeof l.client>>) => c.raw({ message1: Buffer.alloc(95) }),
      (c: Awaited<ReturnType<typeof l.client>>) => c.raw({ message1: Buffer.alloc(1_121) }),
      // All zeros: the first key exchange gives no secret.
      (c: Awaited<ReturnType<typeof l.client>>) => c.raw({ message1: Buffer.alloc(200) }),
      (c: Awaited<ReturnType<typeof l.client>>) => rawAttempt({ link: c.link, device: c.device, key: c.key, hostKey: wrong.publicKey, hostEndpoint: c.hostPeer().endpoint }),
      (c: Awaited<ReturnType<typeof l.client>>) => c.raw({ responderDevice: 'host_2' }),
      (c: Awaited<ReturnType<typeof l.client>>) => c.raw({ payload: Buffer.from('[1]') }),
      (c: Awaited<ReturnType<typeof l.client>>) => c.raw({ payload: Buffer.from('{"v":1') }),
      (c: Awaited<ReturnType<typeof l.client>>) => c.raw({ payload: Buffer.alloc(0) }),
    ]) {
      const c = await l.client();
      const attempt = make(c);
      await l.clock.run(1_000);
      expect(attempt.answer()).toBe('reset 2');
      expect(failuresOf(l, c.link).count).toBe(1);
    }
    expect(l.calls).toEqual([]);
  });

  it('6: another version, or members this version cannot have, is unsupported and does not count', async () => {
    const l = await lab();
    const c = await l.client();
    const attempts = [{ v: 2 }, {}, { v: '1', kind: 'desktop' }, { v: 1, kind: 'tablet' }, { v: 1, kind: 'desktop', admit: { token: 'x' }, join: { commit: 'y' } }].map((payload) => c.raw({ payload }));
    await l.clock.run(0);
    expect(attempts.map((a) => a.answer())).toEqual(Array(5).fill('refused unsupported'));
    expect(failuresOf(l, c.link).count).toBe(0);
    expect(l.calls).toEqual([]);
  });

  it('7: a third half-open from one endpoint is busy; nine from keys not let in keep out no key that is', async () => {
    const open: Partial<AdmissionPolicy> = { onHello: () => ({ reply: { result: 'ok' } }) };
    const l = await lab({ policy: () => open });
    const c = await l.client();
    const three = [c.raw(), c.raw(), c.raw()];
    await l.clock.run(0);
    expect(three.map((a) => a.answer())).toEqual(['ok', 'ok', 'refused busy']);
    expect(failuresOf(l, c.link).count).toBe(0);
    await l.clock.run(1_000);
    const strangers = await Promise.all(Array.from({ length: 5 }, (_, i) => l.client(RelayKeyPair.generate(), `stranger-${i}`)));
    const nine = strangers.flatMap((s) => [s.raw(), s.raw()]).slice(0, 9);
    await l.clock.run(0);
    expect(nine.map((a) => a.answer())).toEqual([...Array(8).fill('ok'), 'refused busy']);
    const known = await l.client();
    const admitted = known.raw();
    await l.clock.run(0);
    expect(admitted.answer()).toBe('ok');
  });

  it('8: a refusal counts for a key, a code or a person\'s no, and not for a host that is busy or stopping', async () => {
    for (const [reason, counts] of [['notAllowed', 1], ['inviteInvalid', 1], ['denied', 1], ['busy', 0], ['shuttingDown', 0], ['unsupported', 0]] as const) {
      const l = await lab({ policy: () => ({ onHello: () => ({ reply: { result: 'refused', reason } }) }) });
      const c = await l.client();
      expect(await settled(l, c.attempt())).toEqual({ result: 'refused', hostName: 'devbox', reason });
      expect(failuresOf(l, c.link).count).toBe(counts);
      expect(l.acceptor.counts()).toMatchObject({ halfOpen: 0, seen: 0 });
    }
  });

  it('9: a key that is let in is answered and attached, with the peer the handshake proved', async () => {
    const l = await lab();
    const c = await l.client();
    const result = await settled(l, c.attempt());
    expect(result).toMatchObject({ result: 'ok', hostName: 'devbox' });
    expect(l.pipes).toHaveLength(1);
    expect(l.pipes[0].peer).toMatchObject({ endpoint: c.link.endpoint, device: 'desktop-1', name: 'Desk', kind: 'desktop' });
    expect(l.pipes[0].peer.key.equals(c.key.publicKey)).toBe(true);
  });
});

describe('failed handshakes (T5.13)', () => {
  it('the third in a minute makes the next go unanswered for a minute; an attached pipe goes on', async () => {
    const l = await lab();
    const c = await l.client();
    const good = await settled(l, c.attempt());
    if (good.result !== 'ok') throw new Error('not attached');
    const received: HostFrame[] = [];
    l.pipes[0].pipe.onFrame((frame) => received.push(frame));
    const line = openClientLinePipe(good.pipe.duplex, { setTimer: l.clock.setTimer, clearTimer: l.clock.clearTimer });
    await l.clock.run(0);
    const pipe = await line;
    for (let i = 0; i < 3; i++) {
      const bad = c.raw({ message1: Buffer.alloc(95) });
      await l.clock.run(1_000);
      expect(bad.answer()).toBe('reset 2');
    }
    expect(failuresOf(l, c.link).ignored).toBe(true);
    const fourth = c.raw();
    await l.clock.run(1_000);
    expect(fourth.answer()).toBe('none');
    pipe.send({ type: 'still-here' } as unknown as HostFrame);
    await l.clock.run(0);
    expect(received).toEqual([{ type: 'still-here' }]);
    // Ignored from the third, which was 2 seconds before now.
    await l.clock.run(57_999);
    const early = c.raw();
    await l.clock.run(0);
    expect(early.answer()).toBe('none');
    await l.clock.run(1);
    const later = c.raw();
    await l.clock.run(0);
    expect(later.answer()).toBe('ok');
    expect(good.pipe.state).toBe('attached');
  });

  it('counts an entry that lapses, one that is reset and one whose first record is bad, but not a peer that left', async () => {
    const l = await lab();
    const c = await l.client();
    c.raw();
    await l.clock.run(4_999);
    expect(failuresOf(l, c.link).count).toBe(0);
    await l.clock.run(1);
    expect(failuresOf(l, c.link).count).toBe(1);
    const reset = c.raw();
    await l.clock.run(0);
    reset.channel.send(RELAY_FRAME_RESET, Buffer.of(5));
    await l.clock.run(0);
    expect(failuresOf(l, c.link).count).toBe(2);
    const bad = c.raw();
    await l.clock.run(0);
    bad.answer();
    bad.record(RELAY_RECORD_DATA, 0, Buffer.of(1));
    await l.clock.run(0);
    expect(failuresOf(l, c.link).ignored).toBe(true);
    const leaver = await l.client();
    const { endpoint } = leaver.link;
    leaver.raw();
    await l.clock.run(0);
    expect(l.acceptor.counts().halfOpen).toBe(1);
    leaver.link.close();
    await l.clock.run(0);
    expect(l.acceptor.counts().halfOpen).toBe(0);
    expect(l.acceptor.failures(endpoint).count).toBe(0);
  });

  it('failures a minute apart never add up', async () => {
    const l = await lab();
    const c = await l.client();
    for (let i = 0; i < 6; i++) {
      const bad = c.raw({ message1: Buffer.alloc(95) });
      await l.clock.run(30_001);
      expect(bad.answer()).toBe('reset 2');
    }
    expect(failuresOf(l, c.link).ignored).toBe(false);
  });

  it('remembers 256 endpoints and forgets the one used longest ago', async () => {
    const l = await lab();
    const host = l.relay.link()!.endpoint;
    const endpoints = Array.from({ length: 257 }, () => newRelayId());
    const frame = encodeRelayFrame({ kind: RELAY_FRAME_MESSAGE_1, endpoint: host, pipe: newRelayId(), payload: Buffer.alloc(200) });
    // None is in the roster, which is a failure each. Twenty a second is what the host reads.
    const fail = async (from: string[]) => {
      for (let i = 0; i < from.length; i += 20) {
        for (const endpoint of from.slice(i, i + 20)) l.room.inject(host, endpoint, frame);
        await l.clock.run(1_000);
      }
    };
    await fail(endpoints.slice(0, 256));
    expect(l.acceptor.failures(endpoints[255]).count).toBe(1);
    await fail(endpoints.slice(256));
    expect(l.acceptor.failures(endpoints[0]).count).toBe(0);
    expect(l.acceptor.failures(endpoints[1]).count).toBe(1);
  });
});

describe('pipe ids and the seen set (T5.14)', () => {
  it('every attempt carries its own pipe id', async () => {
    const l = await lab({ allowed: [RelayKeyPair.generate()] });
    const c = await l.client(RelayKeyPair.generate());
    await settled(l, c.attempt());
    await settled(l, c.attempt());
    const ids = l.room.log.filter((frame) => frame.kind === RELAY_FRAME_MESSAGE_1).map((frame) => frame.pipe);
    expect(new Set(ids).size).toBe(2);
  });

  it('refusals are not remembered; when the set of answered pairs is full the host opens another socket and then closes the old one', async () => {
    let refuse = true;
    // The number is the protocol's; the behavior at it is what is tested, with 40 in place of 4,096.
    expect(RELAY_MAX_SEEN_PAIRS).toBe(4_096);
    const l = await lab({ maxSeenPairs: 40, policy: (base) => ({ onHello: (peer, payload) => (refuse ? { reply: { result: 'refused', reason: 'busy' } } : base.onHello(peer, payload)) }) });
    const before = l.relay.link()!;
    const clients = await Promise.all(Array.from({ length: 5 }, (_, i) => l.client(l.allowed[0], `c-${i}`)));
    const burst = async (count: number) => {
      for (let done = 0; done < count; done += 10) {
        const batch = [...clients, ...clients].slice(0, count - done).map((c) => c.raw());
        await l.clock.run(0);
        if (!refuse) for (const one of batch) { one.answer(); one.record(RELAY_RECORD_OPEN); one.record(5, 0, Buffer.of(RELAY_CLOSE_REASON_NORMAL)); }
        await l.clock.run(1_000);
      }
    };
    await burst(60);
    expect(l.reply(RELAY_FRAME_MESSAGE_2)).toBe(60);
    expect(l.relay.link()).toBe(before);
    expect(l.acceptor.counts().seen).toBe(0);
    refuse = false;
    await burst(39);
    expect(l.acceptor.counts().seen).toBe(39);
    expect(l.relay.link()).toBe(before);
    clients[0].raw();
    await l.clock.run(0);
    const after = l.relay.link()!;
    expect(after.endpoint).not.toBe(before.endpoint);
    expect(before.closed).toBe(true);
    expect(l.acceptor.counts().seen).toBe(0);
    // It opened the new one first and closed the old one itself.
    expect(new URL(l.room.all().find((socket) => socket.endpoint === after.endpoint)!.url).searchParams.has('supersedes')).toBe(false);
    expect(await settled(l, clients[0].attempt())).toMatchObject({ result: 'ok' });
  });
});

describe('attached pipes (T5.15)', () => {
  const ok = (result: RelayAttemptResult) => { if (result.result !== 'ok') throw new Error(`not ok: ${JSON.stringify(result)}`); return result.pipe; };

  it('a fifth pipe for one key ends that key\'s quietest and no other key\'s', async () => {
    const [mine, theirs] = [RelayKeyPair.generate(), RelayKeyPair.generate()];
    const l = await lab({ allowed: [mine, theirs] });
    const c = await l.client(mine);
    const other = ok(await settled(l, (await l.client(theirs, 'desktop-2')).attempt()));
    const pipes = [];
    for (let i = 0; i < 4; i++) { pipes.push(ok(await settled(l, c.attempt()))); await l.clock.run(1_000); }
    // The first speaks again, so the second is the quietest.
    pipes[0].duplex.write(Buffer.from('{"type":"n"}\n'));
    await l.clock.run(1_000);
    const ends: unknown[] = [];
    const fifth = ok(await settled(l, c.attempt()));
    ends.push(...pipes.map((pipe) => pipe.state));
    expect(ends).toEqual(['attached', 'ended', 'attached', 'attached']);
    expect([other.state, fifth.state]).toEqual(['attached', 'attached']);
    expect(l.acceptor.counts().attached).toBe(5);
  });

  it('a 17th in all is refused as busy, and one that raced past that is closed as busy', async () => {
    const keys = Array.from({ length: 6 }, () => RelayKeyPair.generate());
    const l = await lab({ allowed: keys });
    const attach = async (index: number) => settled(l, (await l.client(keys[index], `d-${index}-${l.room.connects()}`)).attempt());
    for (let i = 0; i < 15; i++) { ok(await attach(Math.floor(i / 4))); await l.clock.run(1_000); }
    // Two half-open at once with one place left.
    const a = (await l.client(keys[4], 'd-a')).raw();
    const b = (await l.client(keys[5], 'd-b')).raw();
    await l.clock.run(0);
    expect([a.answer(), b.answer()]).toEqual(['ok', 'ok']);
    a.record(RELAY_RECORD_OPEN);
    b.record(RELAY_RECORD_OPEN);
    await l.clock.run(0);
    expect(l.acceptor.counts().attached).toBe(16);
    expect(a.read()[0]).toBe('1');
    expect(b.read()).toEqual(['5:07']);
    expect(await attach(5)).toMatchObject({ result: 'refused', reason: 'busy' });
  });

  it('a decision that takes 11 seconds, or that fails, closes the pipe as busy', async () => {
    for (const decide of [() => new Promise<never>(() => {}), () => Promise.reject(new Error('disk')), () => { throw new Error('disk'); }]) {
      const l = await lab({ policy: () => ({ onOpen: decide }) });
      const c = await l.client();
      const attempt = c.raw();
      await l.clock.run(0);
      attempt.answer();
      attempt.record(RELAY_RECORD_OPEN);
      await l.clock.run(11_000);
      expect(attempt.read()).toEqual(['5:07']);
      expect(l.pipes).toHaveLength(0);
      expect(l.acceptor.counts()).toMatchObject({ halfOpen: 0, attached: 0 });
      // The open was good, so this is not the client's failure.
      expect(failuresOf(l, c.link).count).toBe(0);
    }
  });

  it('data sent straight after open waits for the decision and arrives in order', async () => {
    let decide!: (outcome: 'attach') => void;
    const l = await lab({ policy: () => ({ onOpen: () => new Promise((resolve) => { decide = resolve; }) }) });
    const c = await l.client();
    const pipe = ok(await settled(l, c.attempt()));
    for (let i = 0; i < 20; i++) pipe.duplex.write(Buffer.from(`{"type":"n","n":${i}}\n`));
    await l.clock.run(9_000);
    expect(l.pipes).toHaveLength(0);
    expect(l.reply(RELAY_FRAME_RECORD)).toBe(0);
    decide('attach');
    await l.clock.run(0);
    const received: unknown[] = [];
    l.pipes[0].pipe.onFrame((frame) => received.push((frame as unknown as { n: number }).n));
    expect(received).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  it('a decision that comes after the client left, or after the key was removed, attaches nothing', async () => {
    let decide!: (outcome: 'attach') => void;
    const l = await lab({ policy: () => ({ onOpen: () => new Promise((resolve) => { decide = resolve; }) }) });
    const c = await l.client();
    const left = ok(await settled(l, c.attempt()));
    left.close(RELAY_CLOSE_REASON_NORMAL);
    await l.clock.run(0);
    decide('attach');
    await l.clock.run(0);
    const removed = ok(await settled(l, c.attempt()));
    l.acceptor.closeKey(c.key.publicKey, RELAY_CLOSE_REASON_REMOVED);
    decide('attach');
    await l.clock.run(0);
    expect(removed.state).toBe('ended');
    expect(l.pipes).toHaveLength(0);
  });
});

describe('every way a pipe ends (T6.13)', () => {
  async function attached() {
    const l = await lab();
    const c = await l.client();
    const result = await settled(l, c.attempt());
    if (result.result !== 'ok') throw new Error('not attached');
    const closed: string[] = [];
    l.pipes[0].pipe.onClose((reason) => closed.push(reason.code));
    return { l, c, pipe: result.pipe, host: l.pipes[0].pipe, closed };
  }

  it('a close from either side ends both', async () => {
    const one = await attached();
    one.pipe.close(RELAY_CLOSE_REASON_NORMAL);
    await one.l.clock.run(0);
    expect(one.closed).toEqual(['peerClosed']);
    const two = await attached();
    two.host.close({ code: 'shutdown' });
    await two.l.clock.run(0);
    expect(two.pipe.state).toBe('ended');
    expect(two.l.acceptor.counts().attached).toBe(0);
  });

  it('a reset for it, its own socket closing, its peer leaving, and a refusal that names it', async () => {
    const reset = await attached();
    reset.l.relay.link()!.sendUnclaimed(RELAY_FRAME_RESET, reset.c.link.endpoint, reset.l.room.log[0].pipe, Buffer.of(4));
    await reset.l.clock.run(0);
    expect(reset.pipe.state).toBe('ended');

    const cut = await attached();
    cut.l.room.sockets().find((socket) => socket.endpoint === cut.c.link.endpoint)!.close(1011);
    await cut.l.clock.run(0);
    expect(cut.pipe.state).toBe('ended');
    expect(cut.closed).toEqual(['peerClosed']);

    const refused = await attached();
    refused.l.room.setFate((frame) => (frame.kind === RELAY_FRAME_RECORD ? 'refuse' : 'deliver'));
    refused.pipe.duplex.write(Buffer.from('x'));
    await refused.l.clock.run(0);
    expect(refused.pipe.state).toBe('ended');
  });

  it('a refusal that names another pipe of the same peer ends nothing here', async () => {
    const two = await attached();
    const second = await settled(two.l, two.c.attempt());
    if (second.result !== 'ok') throw new Error('not attached');
    const secondId = two.l.room.log.filter((frame) => frame.kind === RELAY_FRAME_MESSAGE_1)[1].pipe;
    two.l.room.setFate((frame) => (frame.pipe === secondId ? 'refuse' : 'deliver'));
    second.pipe.duplex.write(Buffer.from('x'));
    await two.l.clock.run(0);
    expect([two.pipe.state, second.pipe.state]).toEqual(['attached', 'ended']);
  });

  it('closing a key\'s pipes says why, and a host that stops says so', async () => {
    const removed = await attached();
    removed.l.acceptor.closeKey(removed.c.key.publicKey, RELAY_CLOSE_REASON_REMOVED);
    await removed.l.clock.run(0);
    expect(removed.pipe.state).toBe('ended');
    const stopped = await attached();
    const raw = stopped.c.raw();
    await stopped.l.clock.run(0);
    raw.answer();
    raw.record(RELAY_RECORD_OPEN);
    await stopped.l.clock.run(0);
    stopped.l.acceptor.close();
    await stopped.l.clock.run(0);
    expect(raw.read().at(-1)).toBe(`5:0${RELAY_CLOSE_REASON_SHUTTING_DOWN}`);
    const after = stopped.c.raw();
    await stopped.l.clock.run(0);
    expect(after.answer()).toBe('none');
  });
});

describe('room for a request to join (T11.1)', () => {
  const NONCE = Buffer.alloc(16, 0xb0);
  const OPENING = Buffer.alloc(16, 0xa0);

  function joinLab(outcome: 'wait' | 'attach' = 'wait') {
    const seen: Array<{ payload: RelayHelloPayload; body: string; state: unknown }> = [];
    return { seen, lab: lab({ policy: () => ({
      isAdmitted: () => false,
      onHello: () => ({ reply: { result: 'pending', requestId: 'req-1', expiresInMs: 300_000, nonce: NONCE.toString('base64url') }, state: { secret: 7 } }),
      onOpen: (_peer, payload, body, state) => { seen.push({ payload, body: Buffer.from(body).toString('hex'), state }); return outcome; },
    }) }) };
  }

  it('the open carries the 16 bytes, the pipe waits 4 minutes and is never handed up, and its result reaches the caller', async () => {
    const joining = joinLab();
    const l = await joining.lab;
    const c = await l.client(RelayKeyPair.generate());
    const result = await settled(l, c.attempt({ join: { commit: 'commitment', opening: OPENING } }));
    if (result.result !== 'pending') throw new Error(result.result);
    expect(result).toMatchObject({ requestId: 'req-1', expiresInMs: 300_000, hostName: 'devbox' });
    expect(result.nonce!.equals(NONCE)).toBe(true);
    expect(joining.seen).toEqual([{ payload: { v: 1, name: 'Desk', kind: 'desktop', join: { commit: 'commitment' } }, body: OPENING.toString('hex'), state: { secret: 7 } }]);
    let outcome = 'none yet';
    void result.waiting.outcome.then((value) => { outcome = value; });
    await l.clock.run(240_000);
    expect(outcome).toBe('none yet');
    expect(l.acceptor.counts()).toMatchObject({ waiting: 1, attached: 0 });
    // open and eight pings; ack and eight pongs.
    expect(l.room.log.filter((frame) => frame.kind === RELAY_FRAME_RECORD)).toHaveLength(18);
    const where = { endpoint: c.link.endpoint, pipe: l.room.log[0].pipe };
    expect(l.acceptor.resolve(where, RELAY_RESULT_APPROVED)).toBe(true);
    expect(l.acceptor.resolve(where, RELAY_RESULT_APPROVED)).toBe(false);
    await l.clock.run(0);
    expect(outcome).toBe('approved');
    expect(l.acceptor.counts()).toMatchObject({ waiting: 0 });
    expect(l.pipes).toHaveLength(0);
  });

  it('waiting pipes: four in all, one per key and one per endpoint, and none asks the policy when there is no place', async () => {
    const joining = joinLab();
    const l = await joining.lab;
    const ask = async (key = RelayKeyPair.generate(), from?: Awaited<ReturnType<typeof l.client>>) => {
      const c = from ?? await l.client(key, `d-${l.room.connects()}`);
      await l.clock.run(1_000);
      const result = await settled(l, c.attempt({ identity: key, join: { commit: 'c', opening: OPENING } }));
      let outcome = 'waiting';
      if (result.result === 'pending') void result.waiting.outcome.then((value) => { outcome = value; });
      await l.clock.run(0);
      return { c, key, outcome };
    };
    const first = await ask();
    expect(first.outcome).toBe('waiting');
    expect((await ask(first.key)).outcome).toBe('closed');
    expect((await ask(RelayKeyPair.generate(), first.c)).outcome).toBe('closed');
    for (let i = 0; i < 3; i++) expect((await ask()).outcome).toBe('waiting');
    expect((await ask()).outcome).toBe('closed');
    expect(joining.seen).toHaveLength(4);
  });

  it('a policy that answers one way and then the other closes the pipe rather than surprise the client', async () => {
    const joining = joinLab('attach');
    const l = await joining.lab;
    const c = await l.client(RelayKeyPair.generate());
    const result = await settled(l, c.attempt({ join: { commit: 'c', opening: OPENING } }));
    if (result.result !== 'pending') throw new Error(result.result);
    await l.clock.run(0);
    expect(await result.waiting.outcome).toBe('closed');
    expect(l.pipes).toHaveLength(0);
  });

  it('an open whose body does not fit what message 1 asked is a protocol error', async () => {
    const joining = joinLab();
    const l = await joining.lab;
    const c = await l.client(RelayKeyPair.generate());
    const attempt = c.raw({ payload: { v: 1, name: '', kind: 'desktop', join: { commit: 'c' } } });
    await l.clock.run(0);
    expect(attempt.answer()).toBe('pending');
    attempt.record(RELAY_RECORD_OPEN);
    await l.clock.run(0);
    expect(attempt.read()).toEqual([`5:0${RELAY_CLOSE_REASON_PROTOCOL_ERROR}`]);
    expect(joining.seen).toEqual([]);
  });
});

describe('a waiting pipe that ends unanswered (T5.16)', () => {
  /** Every request is asked about; `decide` is what `onOpen` gives, at once unless a test holds it. */
  async function waitingLab(decide: () => AdmissionOutcome | Promise<AdmissionOutcome> = () => 'wait', reply: 'pending' | 'ok' = 'pending') {
    let asked = 0;
    const opened: RelayClientPeer[] = [];
    const ended: Array<{ peer: RelayClientPeer; state: unknown }> = [];
    const l = await lab({ policy: () => ({
      isAdmitted: () => false,
      onHello: () => { const requestId = `req-${++asked}`; return { reply: reply === 'ok' ? { result: 'ok' } : { result: 'pending', requestId, expiresInMs: 300_000 }, state: { requestId } }; },
      onOpen: (peer) => { opened.push(peer); return decide(); },
      onWaitingEnd: (peer, state) => { ended.push({ peer, state }); },
    }) });
    const ask = async (key = RelayKeyPair.generate(), from?: Awaited<ReturnType<typeof l.client>>) => {
      const c = from ?? await l.client(key, `d-${l.room.connects()}`);
      const result = await settled(l, c.attempt({ identity: key }));
      await l.clock.run(0);
      return { c, key, result };
    };
    return { l, opened, ended, ask };
  }
  type Waiting = Awaited<ReturnType<typeof waitingLab>>;
  type Asked = Awaited<ReturnType<Waiting['ask']>>;

  it.each<[string, (w: Waiting, asked: Asked) => void | Promise<void>]>([
    ['the client closes it', (_w, { result }) => { if (result.result === 'pending') result.waiting.close(RELAY_CLOSE_REASON_NORMAL); }],
    ['the client goes silent', async (w, { c }) => {
      // Its network is gone and the room has not noticed.
      w.l.room.sockets().find((socket) => socket.endpoint === c.link.endpoint)!.strand();
      await w.l.clock.run(RELAY_HOST_IDLE_WAITING_MS - 1);
      expect(w.ended).toEqual([]);
      await w.l.clock.run(1);
    }],
    ['its key is closed', (w, { key }) => w.l.acceptor.closeKey(key.publicKey, RELAY_CLOSE_REASON_REMOVED)],
    ['the client\'s socket goes', (_w, { c }) => c.own.stop()],
    ['the host\'s socket goes', (w) => w.l.room.sockets().find((socket) => socket.endpoint === w.l.relay.link()!.endpoint)!.close(1012)],
    ['the host stops', (w) => w.l.acceptor.close()],
  ])('is told once, with the peer and state of that request, when %s', async (_name, end) => {
    const w = await waitingLab();
    const asked = await w.ask();
    expect(w.l.acceptor.counts()).toMatchObject({ waiting: 1 });
    await end(w, asked);
    await w.l.clock.run(200_000);
    expect(w.ended).toHaveLength(1);
    expect(w.ended[0].peer).toBe(w.opened[0]);
    expect(w.ended[0].state).toEqual({ requestId: 'req-1' });
    expect(w.l.acceptor.resolve(w.opened[0], RELAY_RESULT_APPROVED)).toBe(false);
  });

  it('is told of a wait that found no place, though the one that has it goes on', async () => {
    const decide: Array<(outcome: AdmissionOutcome) => void> = [];
    const w = await waitingLab(() => new Promise((resolve) => decide.push(resolve)));
    const key = RelayKeyPair.generate();
    await w.ask(key);
    // The same key again, while the first is still being decided on: both are asked about.
    await w.ask(key);
    expect(w.opened).toHaveLength(2);
    decide[0]('wait');
    await w.l.clock.run(0);
    expect(w.ended).toEqual([]);
    decide[1]('wait');
    await w.l.clock.run(0);
    // The key is the same: only the pair, or the state, says which of the two it was.
    expect(w.ended.map((one) => one.state)).toEqual([{ requestId: 'req-2' }]);
    expect(w.ended[0].peer).toBe(w.opened[1]);
    expect(w.l.acceptor.counts()).toMatchObject({ waiting: 1 });
    w.l.acceptor.closeKey(key.publicKey, RELAY_CLOSE_REASON_REMOVED);
    expect(w.ended.map((one) => one.state)).toEqual([{ requestId: 'req-2' }, { requestId: 'req-1' }]);
  });

  it('is told of a wait that was answered after the client had left, or too late', async () => {
    for (const how of ['left', 'late'] as const) {
      let decide!: (outcome: AdmissionOutcome) => void;
      const w = await waitingLab(() => new Promise((resolve) => { decide = resolve; }));
      const { c } = await w.ask();
      if (how === 'left') c.own.stop();
      await w.l.clock.run(how === 'left' ? 0 : 11_000);
      // Not yet: whoever decides has not said that it is waiting for anyone.
      expect(w.ended).toEqual([]);
      decide('wait');
      await w.l.clock.run(200_000);
      expect(w.ended, how).toHaveLength(1);
    }
  });

  it('is told nothing of a pipe that got its result, was refused, or was attached', async () => {
    const resolved = await waitingLab();
    const { result } = await resolved.ask();
    expect(resolved.l.acceptor.resolve(resolved.opened[0], RELAY_RESULT_APPROVED)).toBe(true);
    await resolved.l.clock.run(0);
    expect(result.result === 'pending' && await result.waiting.outcome).toBe('approved');
    const refused = await waitingLab(() => ({ close: RELAY_CLOSE_REASON_REMOVED }));
    await refused.ask();
    const attached = await waitingLab(() => 'attach', 'ok');
    const { c } = await attached.ask();
    expect(attached.l.pipes).toHaveLength(1);
    c.own.stop();
    for (const w of [resolved, refused, attached]) {
      await w.l.clock.run(200_000);
      w.l.acceptor.close();
      expect(w.ended).toEqual([]);
      expect(w.opened).toHaveLength(1);
    }
  });

  it('a policy that throws there, or has no such method, harms nothing', async () => {
    const l = await lab({ policy: () => ({
      isAdmitted: () => false,
      onHello: () => ({ reply: { result: 'pending', requestId: 'r', expiresInMs: 300_000 } }),
      onOpen: () => 'wait',
      onWaitingEnd: () => { throw new Error('no'); },
    }) });
    const c = await l.client(RelayKeyPair.generate());
    await settled(l, c.attempt());
    await l.clock.run(0);
    c.own.stop();
    await l.clock.run(0);
    expect(l.acceptor.counts()).toMatchObject({ waiting: 0 });
  });
});
