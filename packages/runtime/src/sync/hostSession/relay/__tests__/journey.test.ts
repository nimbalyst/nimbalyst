// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  HOST_LIVE_TICK_MS,
  RELAY_CLOSE_REASON_SLOW_CONSUMER,
  RELAY_CLOSE_TOKEN_EXPIRED,
  RELAY_FRAME_MESSAGE_1,
  RELAY_FRAME_MESSAGE_2,
  RELAY_FRAME_RECORD,
} from '@nimbalyst/collab-protocol';

import { HostOperationError } from '../../hostResponder';
import { RelayKeyPair } from '../keys';
import { createFakeClock } from './fakeClock';
import { createForwarder, type Fate, type ForwardedFrame } from './forwarder';
import { createDisk, startClient, startHost, type TestClient, type TestHost, type TestHostOptions } from './relayLab';

/**
 * The real client and the real responder over the relay, through everything the
 * room and the network can do to them: first each case by name, then a seeded
 * walk over all of them at once.
 */

const DELAY = 5;

function lab(disk = createDisk({ s1: 3 })) {
  const clock = createFakeClock();
  const room = createForwarder(clock, { delay: DELAY });
  const identity = RelayKeyPair.generate();
  const keys = [RelayKeyPair.generate(), RelayKeyPair.generate()];
  const hosts: TestHost[] = [];
  const host = (extra: Partial<TestHostOptions> = {}) => {
    const started = startHost({ clock, room, disk, identity, allowed: keys, bootId: `boot-${hosts.length + 1}`, ...extra });
    hosts.push(started);
    return started;
  };
  const client = (index = 0, extra: Partial<Parameters<typeof startClient>[0]> = {}) =>
    startClient({ clock, room, identity: keys[index], hostKey: identity, device: `desktop-${index}`, ...extra });
  return { clock, room, disk, hosts, host, client };
}
type Lab = ReturnType<typeof lab>;

/** A host, a client with `s1` open, both settled. */
async function connected(extra: Partial<TestHostOptions> = {}) {
  const l = lab();
  const host = l.host(extra);
  const c = l.client();
  c.client.openSession('s1');
  c.client.start();
  await l.clock.run(1_000);
  expect(c.client.status().state).toBe('ready');
  return { ...l, first: host, c };
}

const rowsOf = (c: TestClient, sessionId = 's1') => c.client.range(sessionId)?.rows;

/**
 * What must hold of every pipe there ever was, read from what the room carried
 * and not from what either end says of itself.
 */
function checkPipes(l: Lab): void {
  const inOrder = new Map<string, { sent: ForwardedFrame[]; next: number; verified: number[]; broken: number | null }>();
  const way = (frame: ForwardedFrame) => `${frame.from} ${frame.to} ${frame.pipe}`;
  for (const frame of l.room.log) {
    if (frame.kind !== RELAY_FRAME_RECORD) continue;
    if (!inOrder.has(way(frame))) inOrder.set(way(frame), { sent: [], next: 0, verified: [], broken: null });
    inOrder.get(way(frame))!.sent.push(frame);
  }
  for (const { frame, altered, at } of l.room.arrivals) {
    if (frame.kind !== RELAY_FRAME_RECORD) continue;
    const one = inOrder.get(way(frame))!;
    if (one.broken !== null) continue;
    if (altered || one.sent[one.next] !== frame) one.broken = at;
    else { one.next += 1; one.verified.push(at); }
  }
  for (const [key, one] of inOrder) {
    if (one.broken === null) continue;
    // Whoever got a record out of its place says nothing more on that pipe:
    // its `close` is on its way to the room for `DELAY`.
    const [from, to, pipe] = key.split(' ');
    const after = inOrder.get(`${to} ${from} ${pipe}`)?.sent.filter((frame) => frame.at > one.broken! + DELAY).map((frame) => frame.at - one.broken!) ?? [];
    expect(after, `pipe ${pipe} went on after a record was lost`).toEqual([]);
  }
  for (const host of l.hosts) {
    for (const pipe of host.attached) {
      const opened = [...inOrder].filter(([key]) => key.startsWith(`${pipe.endpoint} `) && key.endsWith(` ${pipe.pipe}`)).map(([, one]) => one.verified[0]);
      expect(opened, 'a pipe was attached with no verified open').toHaveLength(1);
      expect(opened[0]).toBeLessThanOrEqual(pipe.at);
    }
  }
}

describe('the reconnect journey over the relay', () => {
  it('resends only within one host boot', async () => {
    const l = await connected({ turnMs: 60_000 });
    // Stored by the host, and everything it says from then on is lost; it dies before the client is back.
    let lose = false;
    l.room.setFate((frame) => (lose && frame.from === l.first.endpoint() ? 'drop' : 'deliver'));
    lose = true;
    const recorded = l.c.client.submitPrompt({ sessionId: 's1', text: 'recorded', promptId: 'p-recorded' });
    await l.clock.run(100);
    expect(l.disk.executions).toEqual(['p-recorded']);
    expect(l.c.store.read().outbox).toEqual([expect.objectContaining({ id: 'p-recorded', sentOnBootId: 'boot-1' })]);
    // One the same boot was sent and never got, as the client's file records it.
    l.c.store.update((state) => ({ next: { ...state, outbox: [...state.outbox, { id: 'p-lost', op: 'submitPrompt', request: { type: 'submitPrompt', sessionId: 's1', promptId: 'p-lost', text: 'lost' }, sentOnBootId: 'boot-1', sends: 1, state: 'pending', createdAt: 1 }] }, result: undefined }));
    l.first.crash();
    lose = false;
    const second = l.host();
    await l.clock.run(90_000);

    await expect(recorded).resolves.toEqual({ promptId: 'p-recorded', status: 'interrupted', duplicate: true });
    expect(l.c.events).toContainEqual(expect.objectContaining({ type: 'outboxNeedsUser', entry: expect.objectContaining({ id: 'p-lost' }) }));
    expect(second.types()).toContain('getOperationStatus');
    expect(second.types()).not.toContain('submitPrompt');
    expect(l.disk.executions).toEqual(['p-recorded']);

    const again = l.c.client.sendAgain('p-lost');
    await l.clock.run(5_000);
    await expect(again).resolves.toMatchObject({ promptId: 'p-lost', duplicate: false });
    expect(l.disk.executions).toEqual(['p-recorded', 'p-lost']);
    expect(rowsOf(l.c)).toEqual(l.disk.rows.get('s1'));
    checkPipes(l);
  });

  it('a prompt whose reply is lost is sent again to the same boot and runs once', async () => {
    const l = await connected();
    // The room cannot read a frame: what the host sends once it has been asked is the answer.
    let left = 1;
    l.room.setFate((frame) => (frame.from === l.first.endpoint() && l.first.types().includes('submitPrompt') && left-- > 0 ? 'drop' : 'deliver'));
    const sent = l.c.client.submitPrompt({ sessionId: 's1', text: 'go', promptId: 'p1' });
    await l.clock.run(60_000);
    await expect(sent).resolves.toMatchObject({ promptId: 'p1', duplicate: true });
    expect(l.first.types().filter((type) => type === 'submitPrompt')).toHaveLength(2);
    expect(l.disk.executions).toEqual(['p1']);
    expect(rowsOf(l.c)).toEqual(l.disk.rows.get('s1'));
    checkPipes(l);
  });
});

describe('each failure case of the specification (T10.1)', () => {
  it('host offline: no frame is sent and the prompt waits in the outbox until it is there', async () => {
    const l = lab();
    const c = l.client();
    c.client.start();
    const sent = c.client.submitPrompt({ sessionId: 's1', text: 'go', promptId: 'p1' });
    await l.clock.run(40_000);
    expect(c.failures().at(-1)).toBe('hostOffline');
    expect(l.room.log).toEqual([]);
    expect(c.store.read().outbox).toMatchObject([{ id: 'p1', sentOnBootId: null }]);
    l.host();
    // The host's arrival is what makes the client try, not its schedule.
    await l.clock.run(6_000);
    await expect(sent).resolves.toMatchObject({ promptId: 'p1', duplicate: false });
    expect(l.disk.executions).toEqual(['p1']);
  });

  it('the host\'s socket drops and returns in the same process: the prompt in flight is sent again, and what was written meanwhile arrives', async () => {
    const l = await connected();
    const sent = l.c.client.submitPrompt({ sessionId: 's1', text: 'go', promptId: 'p1' });
    const before = l.first.endpoint();
    l.room.sockets().find((socket) => socket.endpoint === before)!.close(1006);
    l.first.write('s1', 'written while away');
    await l.clock.run(20_000);
    expect(l.first.endpoint()).not.toBe(before);
    await expect(sent).resolves.toMatchObject({ promptId: 'p1' });
    expect(l.disk.executions).toEqual(['p1']);
    expect(l.c.events.some((event) => event.type === 'hostRestarted')).toBe(false);
    expect(rowsOf(l.c)).toEqual(l.disk.rows.get('s1'));
    checkPipes(l);
  });

  it('the host restarts: a new boot, the turn it ran is interrupted, and nothing runs again', async () => {
    const l = await connected({ turnMs: 60_000 });
    const sent = l.c.client.submitPrompt({ sessionId: 's1', text: 'go', promptId: 'p1' });
    await l.clock.run(100);
    await expect(sent).resolves.toMatchObject({ status: 'running' });
    l.first.crash();
    const second = l.host();
    second.write('s1', 'after the restart');
    await l.clock.run(20_000);
    expect(l.c.client.status()).toMatchObject({ state: 'ready', binding: { bootId: 'boot-2' } });
    expect(l.c.events.some((event) => event.type === 'hostRestarted')).toBe(true);
    expect(l.disk.executions).toEqual(['p1']);
    expect(rowsOf(l.c)).toEqual(l.disk.rows.get('s1'));
  });

  it('a socket that is dead but still listed: a client on it notices, and finds the host\'s next one', async () => {
    const l = await connected();
    const dead = l.first.endpoint();
    l.room.sockets().find((socket) => socket.endpoint === dead)!.strand();
    l.first.write('s1', 'said into nothing');
    await l.clock.run(50_000);
    // Its ping went unanswered; the host has not noticed anything yet or is on its way back.
    expect(l.first.attached[0]).toBeDefined();
    expect(l.c.events.some((event) => event.type === 'status' && event.status.state === 'connecting' && event.status.lastFailure)).toBe(true);
    await l.clock.run(200_000);
    expect(l.first.endpoint()).not.toBe(dead);
    expect(l.c.client.status().state).toBe('ready');
    expect(rowsOf(l.c)).toEqual(l.disk.rows.get('s1'));
    expect(l.first.pipes.filter((pipe) => !pipe.closed)).toHaveLength(1);
  });

  it('the host\'s token ends: the room closes it with 4004, and it and its client are back with what was written meanwhile', async () => {
    const l = await connected();
    const before = l.first.endpoint();
    l.room.sockets().find((socket) => socket.endpoint === before)!.expire();
    // Nothing happens until the room handles something; a frame to the host is then refused, and the host closed.
    await l.clock.run(5_000);
    expect(l.first.endpoint()).toBe(before);
    const sent = l.c.client.submitPrompt({ sessionId: 's1', text: 'go', promptId: 'p1' });
    await l.clock.run(20);
    expect(l.first.downs).toMatchObject([{ code: RELAY_CLOSE_TOKEN_EXPIRED }]);
    l.first.write('s1', 'written while away');
    await l.clock.run(20_000);
    await expect(sent).resolves.toMatchObject({ promptId: 'p1' });
    expect(l.first.endpoint()).not.toBe(before);
    expect(l.disk.executions).toEqual(['p1']);
    expect(rowsOf(l.c)).toEqual(l.disk.rows.get('s1'));
    checkPipes(l);
  });

  it('message 2 is lost: the client tries once more after 5 seconds, and the host keeps nothing of the first', async () => {
    const l = lab();
    const host = l.host();
    let lost = 0;
    l.room.setFate((frame) => (frame.kind === RELAY_FRAME_MESSAGE_2 && lost++ === 0 ? 'drop' : 'deliver'));
    const c = l.client();
    await l.clock.run(50);
    c.client.start();
    await l.clock.run(4_900);
    expect(host.pipes).toHaveLength(0);
    await l.clock.run(1_000);
    expect(c.client.status().state).toBe('ready');
    expect(l.room.count(RELAY_FRAME_MESSAGE_1)).toBe(2);
    await l.clock.run(5_000);
    expect(host.acceptor.counts()).toMatchObject({ halfOpen: 0, attached: 1 });
    checkPipes(l);
  });

  it.each<[string, Fate]>([['lost', 'drop'], ['repeated', 'repeat'], ['overtaken', 'swap'], ['altered', 'alter']])(
    'a record is %s: that pipe ends, and the client catches up on another', async (_name, fate) => {
      const l = await connected();
      let left = 1;
      l.room.setFate((frame) => (frame.kind === RELAY_FRAME_RECORD && frame.from === l.first.endpoint() && left-- > 0 ? fate : 'deliver'));
      l.first.write('s1', 'one');
      // Far enough apart to be two live frames, near enough for the second to overtake.
      await l.clock.run(HOST_LIVE_TICK_MS + 50);
      l.first.write('s1', 'two');
      await l.clock.run(60_000);
      expect(l.first.pipes).toHaveLength(2);
      expect(l.first.pipes.map((pipe) => pipe.closed)).toEqual([true, false]);
      expect(rowsOf(l.c)).toEqual(l.disk.rows.get('s1'));
      checkPipes(l);
    });

  it('the room refuses a frame: its sender ends that pipe at once', async () => {
    const l = await connected();
    let left = 1;
    l.room.setFate((frame) => (frame.kind === RELAY_FRAME_RECORD && frame.from === l.first.endpoint() && left-- > 0 ? 'refuse' : 'deliver'));
    l.first.write('s1', 'one');
    await l.clock.run(HOST_LIVE_TICK_MS + 50);
    expect(l.first.pipes[0].closed).toBe(true);
    // The client was told nothing. Its next ping finds the pipe unknown.
    await l.clock.run(60_000);
    expect(rowsOf(l.c)).toEqual(l.disk.rows.get('s1'));
    checkPipes(l);
  });

  it('the service deploys: every socket drops, and every client is back with what it missed', async () => {
    const l = await connected();
    const other = l.client(1);
    other.client.openSession('s1');
    other.client.start();
    await l.clock.run(1_000);
    l.room.refuseConnects(() => ({ status: 503 }));
    for (const socket of l.room.sockets()) socket.close(1012);
    l.first.write('s1', 'during the deploy');
    await l.clock.run(3_000);
    l.room.refuseConnects(null);
    await l.clock.run(60_000);
    for (const c of [l.c, other]) {
      expect(c.client.status().state).toBe('ready');
      expect(rowsOf(c)).toEqual(l.disk.rows.get('s1'));
    }
    expect(l.first.pipes.filter((pipe) => !pipe.closed)).toHaveLength(2);
  });

  it('a slow viewer is cut off when too much waits for it, catches up by itself, and holds up nobody else', async () => {
    const busy = Array.from({ length: 8 }, (_, i) => `busy${i}`);
    const l = lab(createDisk(Object.fromEntries(['quiet', ...busy].map((id) => [id, 1]))));
    const host = l.host();
    const viewer = l.client(0);
    const other = l.client(1);
    for (const id of busy) viewer.client.openSession(id);
    other.client.openSession('quiet');
    viewer.client.start();
    other.client.start();
    await l.clock.run(1_000);
    const slow = viewer.relay.link()!.endpoint;
    l.room.setFate((frame) => (frame.to === slow ? { delay: 10_000 } : 'deliver'));
    // About 12 MB in pages of half a megabyte. A longer row than this would be shortened by the host.
    for (let tick = 0; tick < 24; tick++) {
      for (let i = 0; i < 34; i++) host.write(busy[tick % busy.length], `${tick}.${i} ${'x'.repeat(15_000)}`);
      host.write('quiet', `${tick}`);
      await l.clock.run(HOST_LIVE_TICK_MS);
      expect(rowsOf(other, 'quiet')!.length).toBeGreaterThanOrEqual(tick);
    }
    await l.clock.run(100);
    expect(rowsOf(other, 'quiet')).toEqual(l.disk.rows.get('quiet'));
    expect(host.ended).toMatchObject([{ reason: RELAY_CLOSE_REASON_SLOW_CONSUMER }]);
    expect(rowsOf(viewer, 'busy7')!.length).toBeLessThan(l.disk.rows.get('busy7')!.length);
    l.room.setFate(() => 'deliver');
    await l.clock.run(60_000);
    for (const id of busy) expect(rowsOf(viewer, id)).toEqual(l.disk.rows.get(id));
    expect(other.client.status().state).toBe('ready');
    expect(host.pipes).toHaveLength(3);
    checkPipes(l);
  }, 60_000);

  it('two clients at once: two pipes, both see everything, and a decision goes to the first answer', async () => {
    const answers: string[] = [];
    const l = await connected({ backend: {
      answerDecision: async (request) => {
        answers.push(request.answerId);
        if (answers[0] !== request.answerId) throw new HostOperationError('decisionClosed', 'Already answered.', 'never', { state: 'answered' });
        return { outcome: 'applied', state: 'answered', decisionId: request.decisionId, answerId: request.answerId };
      },
    } });
    const other = l.client(1);
    other.client.openSession('s1');
    other.client.start();
    await l.clock.run(1_000);
    expect(l.first.pipes.filter((pipe) => !pipe.closed)).toHaveLength(2);
    const answer = (c: TestClient, answerId: string) => c.client.answerDecision({ sessionId: 's1', decisionId: 'd1', answerId, answer: { type: 'answer', value: {} } });
    const both = [answer(l.c, 'a-first'), answer(other, 'a-second')];
    const sent = other.client.submitPrompt({ sessionId: 's1', text: 'go', promptId: 'p1' });
    await l.clock.run(2_000);
    await expect(Promise.all(both)).resolves.toMatchObject([{ outcome: 'applied' }, { outcome: 'decisionClosed' }]);
    await sent;
    expect(l.disk.executions).toEqual(['p1']);
    for (const c of [l.c, other]) expect(rowsOf(c)).toEqual(l.disk.rows.get('s1'));
  });
});

// ---------------------------------------------------------------------------
// The explorer (T6.12)
// ---------------------------------------------------------------------------

/** A small seeded generator, so a failure is a number that brings it back. */
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return { next, below: (n: number) => Math.floor(next() * n), pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] };
}

const FATES: Fate[] = ['drop', 'repeat', 'swap', 'refuse', 'alter', { delay: 50 }, { delay: 2_000 }, { delay: 20_000 }];
const SESSIONS = ['s1', 's2', 's3'];

async function explore(seed: number, seen: Map<string, number>): Promise<void> {
  const r = random(seed);
  const l = lab(createDisk({ s1: 3, s2: 0, s3: 5 }));
  const count = (what: string) => seen.set(what, (seen.get(what) ?? 0) + 1);
  let host = l.host({ turnMs: 200 + r.below(5_000) });
  const clients = [l.client(0), l.client(1)];
  const prompts: string[] = [];
  let big = 3;
  for (const c of clients) { c.client.openSession(r.pick(SESSIONS)); c.client.start(); }
  await l.clock.run(r.below(500));

  const often = r.pick([0.02, 0.05, 0.2]);
  l.room.setFate(() => {
    if (r.next() >= often) return 'deliver';
    const fate = r.pick(FATES);
    count(typeof fate === 'string' ? fate : 'delay');
    return fate;
  });

  const socketOf = (device: { link(): { endpoint: string } | null }) => {
    const endpoint = device.link()?.endpoint;
    return l.room.sockets().find((socket) => socket.endpoint === endpoint);
  };
  const steps = 12 + r.below(20);
  for (let step = 0; step < steps; step++) {
    const which = r.below(2);
    const { client } = clients[which];
    const action = r.below(21);
    if (action < 5) {
      const promptId = `p${prompts.length}`;
      prompts.push(promptId);
      client.submitPrompt({ sessionId: r.pick(SESSIONS), text: promptId, promptId }).catch(() => {});
    } else if (action < 10) {
      // Some of it long enough that one frame takes several records. Not more in all than one page holds.
      const long = big > 0 && r.below(4) === 0;
      const sessionId = r.pick(SESSIONS);
      if (long) big -= 1;
      for (let i = long ? 9 : r.below(4); i >= 0; i--) host.write(sessionId, `row ${step}.${i} ${long ? 'x'.repeat(14_000) : ''}`);
    } else if (action === 10) client.openSession(r.pick(SESSIONS));
    else if (action === 11) client.closeSession(r.pick(SESSIONS));
    else if (action === 12) { count('hostSocketDropped'); socketOf(host.relay)?.close(1006); }
    else if (action === 13) { count('clientSocketDropped'); socketOf(clients[which].relay)?.close(1006); }
    else if (action === 14) { count('stranded'); socketOf(r.pick([host.relay, clients[which].relay]))?.strand(); }
    else if (action === 15) { count('halfClosed'); socketOf(r.pick([host.relay, clients[which].relay]))?.cutDeviceSide(); }
    else if (action === 16) {
      count('deploy');
      l.room.refuseConnects(() => ({ status: 503 }));
      for (const socket of l.room.sockets()) socket.close(1012);
      await l.clock.run(r.below(4_000));
      l.room.refuseConnects(null);
    } else if (action === 17) {
      count('hostRestarted');
      host.crash();
      await l.clock.run(r.below(3_000));
      host = l.host({ turnMs: 200 + r.below(5_000) });
    } else if (action === 18) {
      // The program quits and starts again over what it had saved.
      count('clientRestarted');
      const { store, relay } = clients[which];
      client.close();
      relay.stop();
      clients[which] = l.client(which, { store });
      clients[which].client.start();
    } else if (action === 19) { count('tokenEnded'); socketOf(host.relay)?.expire(); }
    else client.nudge();
    await l.clock.run(r.pick([1, 20, 300, 3_000, 40_000]));
  }

  // The faults stop. Both ends find each other without help.
  l.room.setFate(() => 'deliver');
  for (const c of clients) for (const id of SESSIONS) c.client.openSession(id);
  await l.clock.run(12 * 60_000);
  for (const c of clients) {
    expect(c.client.status()).toMatchObject({ state: 'ready', binding: { bootId: host.bootId } });
    for (const entry of c.store.read().outbox) c.client.sendAgain(entry.id).catch(() => {});
  }
  await l.clock.run(60_000);

  for (const c of clients) {
    expect(c.store.read().outbox).toEqual([]);
    for (const id of SESSIONS) expect(rowsOf(c, id) ?? []).toEqual(l.disk.rows.get(id));
  }
  // Each prompt ran, and ran once.
  expect([...l.disk.executions].sort()).toEqual([...prompts].sort());
  checkPipes(l);
  // Of everything that was ever attached, one pipe for each client is left.
  expect(l.hosts.flatMap((one) => one.attached).filter((pipe) => !pipe.closed())).toHaveLength(2);
  expect(host.acceptor.counts()).toMatchObject({ halfOpen: 0, attached: 2, waiting: 0 });
}

describe('over every fault at once (T6.12)', () => {
  // Few enough seeds to be quick on every run; widen the range by hand after a change to the pipe or the client.
  it('the ranges end equal to the host\'s rows, each prompt ran once, and no pipe outlived a lost record', async () => {
    const seen = new Map<string, number>();
    for (let seed = 1; seed <= 25; seed++) {
      try {
        await explore(seed, seen);
      } catch (error) {
        throw new Error(`seed ${seed}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
    // Every kind of fault was met, or the walk proved less than it says.
    for (const what of ['drop', 'repeat', 'swap', 'refuse', 'alter', 'delay', 'hostSocketDropped', 'clientSocketDropped', 'stranded', 'halfClosed', 'deploy', 'tokenEnded', 'hostRestarted', 'clientRestarted']) {
      expect(seen.get(what) ?? 0, what).toBeGreaterThan(2);
    }
  }, 120_000);
});
