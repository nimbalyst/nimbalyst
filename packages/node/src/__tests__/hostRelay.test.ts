// @vitest-environment node
/**
 * Who the host lets in, and when it talks to the service, on a clock the test
 * moves: the host's own relay over a real state directory, a service that
 * answers as the real one does, and the room as an in-process forwarder.
 *
 * `relayHost.test.ts` has the real process, service and room.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  RELAY_CLOSE_HOST_REMOVED,
  RELAY_CLOSE_REASON_INVITE_INVALID,
  RELAY_CLOSE_REASON_PROTOCOL_ERROR,
  RELAY_CLOSE_REASON_REMOVED,
  RELAY_CLOSE_SUPERSEDED,
  RELAY_CLOSE_TOKEN_EXPIRED,
  RELAY_FRAME_RECORD,
  RELAY_HANDSHAKE_WAIT_MS,
  RELAY_TOKEN_LIFETIME_MS,
  type HostCreateInviteResult,
  type HostDevice,
  type HostDeviceRequest,
  type HostDevicesChangedFrame,
  type HostListDevicesResult,
  type HostRelayIdentity,
} from '@nimbalyst/collab-protocol';
import { HostOperationError, type HostPipeOrigin } from '@nimbalyst/runtime/sync/hostSession/hostResponder';
import type { HostPipe } from '@nimbalyst/runtime/sync/hostSession/pipe';
import { createFixedKeyPolicy, createRelayAcceptor } from '@nimbalyst/runtime/sync/hostSession/relay/acceptor';
import { decodeRelayCode, type RelayTerminalCode } from '@nimbalyst/runtime/sync/hostSession/relay/code';
import { attemptRelayPipe, type RelayAttemptOptions, type RelayAttemptResult } from '@nimbalyst/runtime/sync/hostSession/relay/connect';
import { createRelayDevice } from '@nimbalyst/runtime/sync/hostSession/relay/device';
import { askToJoin, joinCodeOf, joinCommitment } from '@nimbalyst/runtime/sync/hostSession/relay/join';
import { RelayKeyPair, encodeRelayPublicKey, relayFingerprint } from '@nimbalyst/runtime/sync/hostSession/relay/keys';
import type { RelaySocketEvents, RelaySocketFactory } from '@nimbalyst/runtime/sync/hostSession/relay/link';
import { createFakeClock } from '../../../runtime/src/sync/hostSession/relay/__tests__/fakeClock';
import { createForwarder } from '../../../runtime/src/sync/hostSession/relay/__tests__/forwarder';
import { createHostRelay, type HostRelay } from '../serve/relay/hostRelay.js';
import { createChangeGuard } from '../serve/relay/change.js';
import { createHostEnrollment } from '../serve/relay/enrollment.js';
import { HostKeys, newHostKeyFile } from '../serve/relay/hostKeys.js';
import type { RelayStatusReport, TerminalRequest } from '../serve/relay/terminal.js';

/** What syncing a directory fails with, as some file systems do. */
const directorySync = vi.hoisted(() => ({ error: null as string | null }));
/** A file there is no more room to write. */
const noRoomFor = vi.hoisted(() => ({ name: null as string | null }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    fsyncSync(handle: number) {
      if (directorySync.error && fs.fstatSync(handle).isDirectory()) throw Object.assign(new Error(directorySync.error), { code: directorySync.error });
      fs.fsyncSync(handle);
    },
    openSync(file: string, ...how: [number, number?]) {
      if (noRoomFor.name && file.includes(`.${noRoomFor.name}.`) && file.endsWith('.tmp')) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      return fs.openSync(file, ...how);
    },
  };
});

const ORIGIN = 'https://relay.example.test';
const ROOM = '/sync/org:o:user:u:relay';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const LOCAL: HostPipeOrigin = { route: 'local' };

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const stateDirectory = () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'nimbalyst-host-relay-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};

/** One host process with everything outside it. */
function createHost(options: { stateDir?: string; hostId?: string; developerOrigin?: string; loadSockets?: () => Promise<void> } = {}) {
  const stateDir = options.stateDir ?? stateDirectory();
  const hostId = options.hostId ?? 'host-1';
  const clock = createFakeClock();
  const room = createForwarder(clock);
  /** The service: whether this host is enrolled, under which id, and what it was asked. */
  const service = {
    enrolled: false, hostId, requests: [] as string[], at: [] as number[], bodies: [] as Array<Record<string, unknown>>, reachable: true,
    /** Said to the next requests of that name in place of the usual answer. */
    instead: [] as Array<{ name: string; status: number; body?: object; retryAfter?: string }>,
  };
  const answer = (status: number, body: object, retryAfter?: string) => ({ status, headers: new Headers(retryAfter ? { 'Retry-After': retryAfter } : {}), json: async () => body }) as unknown as Response;
  const fetch = (async (url: string, init: RequestInit) => {
    const name = url.slice(`${ORIGIN}/auth/relay-host/`.length);
    service.requests.push(name);
    service.at.push(clock.now());
    service.bodies.push(JSON.parse(init.body as string));
    if (!service.reachable) throw new TypeError('fetch failed');
    if (service.instead[0]?.name === name) {
      const { status, body, retryAfter } = service.instead.shift()!;
      return answer(status, body ?? {}, retryAfter);
    }
    if (name === 'challenge') return answer(200, { challenge: `c${service.requests.length}`, expiresInMs: 2 * MINUTE });
    if (!service.enrolled) return answer(404, { code: 'notEnrolled' });
    if (name === 'unenroll') { service.enrolled = false; return answer(200, {}); }
    return answer(200, { token: `token-${service.requests.length}`, expiresInMs: RELAY_TOKEN_LIFETIME_MS, roomPath: ROOM, hostId: service.hostId });
  }) as typeof globalThis.fetch;

  const logged: Array<{ event: string; fields: Record<string, unknown> | undefined }> = [];
  const pipes: Array<{ pipe: HostPipe; key: string }> = [];
  const events: HostDevicesChangedFrame[] = [];
  /** What each of the host's sockets reports to, oldest first. */
  const socketEvents: RelaySocketEvents[] = [];
  let identity: HostRelayIdentity;
  const socket: RelaySocketFactory = (open, handlers) => {
    socketEvents.push(handlers);
    return room.socketFor({ auth: 'host', hostId: service.hostId, keyId: identity.keyId, noiseKey: identity.noisePublicKey })(open, handlers);
  };
  /** How often the socket library was asked for. */
  const loads = { count: 0 };
  const relay: HostRelay = createHostRelay({
    stateDir, hostId, hostName: 'devbox', clock, fetch, developerOrigin: options.developerOrigin, random: () => 0, log: (event, fields) => { logged.push({ event, fields }); },
    async loadSockets() {
      loads.count += 1;
      await options.loadSockets?.();
      return { factory: socket, close: async () => {} };
    },
  });
  relay.onChanged((frame) => { events.push(frame); });
  cleanups.push(async () => { const done = relay.close(); await clock.run(20_000); await done; });

  /** A request on a pipe that came this way. */
  async function ask<T = any>(request: Record<string, unknown> & { type: string }, origin: HostPipeOrigin = LOCAL): Promise<T> {
    const { result, afterReply } = await relay.run({ reqId: 'r', ...request } as unknown as HostDeviceRequest, { origin, send: () => {}, onClose: () => {} });
    afterReply?.();
    return result as T;
  }
  const refusal = (asked: Promise<unknown>) => asked.then(() => 'accepted', (error: unknown) => (error instanceof HostOperationError ? error.code : String(error)));
  const start = () => relay.start((pipe, origin) => { pipes.push({ pipe, key: encodeRelayPublicKey((origin as { key: Uint8Array }).key) }); });
  const file = (name: string) => path.join(stateDir, name);
  return {
    stateDir, clock, room, service, relay, pipes, events, logged, socketEvents, loads, ask, refusal, start, file,
    read: (name: string) => JSON.parse(readFileSync(file(name), 'utf8')),
    async know() { identity = await ask<HostRelayIdentity>({ type: 'getRelayIdentity' }); return identity; },
    status: async () => (await ask<HostRelayIdentity>({ type: 'getRelayIdentity' })).relay,
    list: () => ask<HostListDevicesResult>({ type: 'listDevices' }),
    /** What `nimbalyst-node relay status` is told. */
    report: () => ask<RelayStatusReport>({ type: 'relayStatus' }),
    names: async () => (await ask<HostListDevicesResult>({ type: 'listDevices' })).devices.map((one) => one.name),
    /** Enrolled, on and connected, with whoever is given on the list. */
    async turnOn(...listed: RelayKeyPair[]) {
      start();
      await this.know();
      service.enrolled = true;
      for (const [index, key] of listed.entries()) await ask({ type: 'addDevice', key: encodeRelayPublicKey(key.publicKey), name: `Listed ${index + 1}`, kind: 'desktop' });
      await ask({ type: 'setRelay', on: true, origin: ORIGIN });
      await clock.run(0);
      expect(await this.status()).toEqual({ on: true, origin: ORIGIN, state: 'connected' });
    },
    hostSocket: () => room.sockets().find((one) => one.peer.kind === 'host')!,
    /** A local command that hears what the host pushes to it. */
    terminal() {
      const frames: Array<Record<string, any>> = [];
      const closed: Array<() => void> = [];
      const connection = { origin: LOCAL, send: (frame: unknown) => { frames.push(frame as Record<string, any>); }, onClose: (cb: () => void) => { closed.push(cb); } };
      const request = async <T = any>(frame: TerminalRequest) => (await relay.run(frame as unknown as HostDeviceRequest, connection)).result as T;
      return { frames, request, hangUp: () => { for (const cb of closed) cb(); } };
    },
  };
}
type Host = ReturnType<typeof createHost>;

const keyOf = (byte: number) => RelayKeyPair.fromPrivate(Buffer.alloc(32, byte));
const from = (key: RelayKeyPair): HostPipeOrigin => ({ route: 'relay', key: key.publicKey });

/** A signed-in device in the host's room. */
async function deviceBeside(host: Host, key: RelayKeyPair, name = 'Desk') {
  const { clock, room } = host;
  const device = createRelayDevice({ access: async () => ({ origin: ORIGIN, roomPath: ROOM, token: 't' }), device: `desktop-${randomUUID()}`, kind: 'desktop', name: () => name, clock, random: () => 0, socket: room.socketFor({ auth: 'user' }) });
  device.start();
  cleanups.push(() => device.stop());
  await clock.run(0);
  const common = () => {
    const link = device.link()!;
    return { link, device: device.device, clock, identity: key, peer: link.peers().find((one) => one.kind === 'host')!, name, kind: 'desktop' as const };
  };
  /** Finished once the handshake is, or its five seconds are over. */
  async function settled<T>(asked: Promise<T>): Promise<T> {
    let done = false;
    void asked.finally(() => { done = true; });
    await clock.settle();
    for (let step = 0; !done && step < 6; step += 1) await clock.run(1_000);
    return asked;
  }
  const attempt = (extra: Partial<RelayAttemptOptions> = {}): Promise<RelayAttemptResult> => {
    const base = common();
    return settled(attemptRelayPipe({ ...base, hostKey: Buffer.from(base.peer.noiseKey!, 'base64url'), ...extra }));
  };
  return {
    key, endpoint: () => device.link()!.endpoint, attempt,
    present: (token: string) => attempt({ admit: { token } }),
    join: () => settled(askToJoin(common())),
    stop: () => device.stop(),
  };
}
type Beside = Awaited<ReturnType<typeof deviceBeside>>;

async function invite(host: Host, origin: HostPipeOrigin = LOCAL): Promise<string> {
  return (await host.ask<HostCreateInviteResult>({ type: 'createInvite', requestId: randomUUID() }, origin)).token;
}
/** Close reasons of pipes that ended at the host. */
const endings = (host: Host) => host.logged.filter((one) => one.event === 'relay-pipe-ended').map((one) => one.fields!.reason);

// ---------------------------------------------------------------------------
// The service (T17.1)
// ---------------------------------------------------------------------------

it('asks nothing of the service and opens no socket until it is turned on', async () => {
  const host = createHost();
  host.start();
  await host.clock.run(24 * HOUR);
  expect(readdirSync(host.stateDir)).toEqual([]);
  await host.know();
  await host.list();
  await host.ask({ type: 'addDevice', key: encodeRelayPublicKey(keyOf(1).publicKey), name: 'Desk', kind: 'desktop' });
  await invite(host);
  await host.ask({ type: 'setRelay', on: false });
  await host.clock.run(24 * HOUR);
  expect([host.service.requests, host.room.connects(), host.clock.pending]).toEqual([[], 0, 0]);
});

it.each([
  ['the room says the host was removed', (host: Host) => host.hostSocket().close(RELAY_CLOSE_HOST_REMOVED)],
  ['the service has no enrollment to give a token for', (host: Host) => { host.service.enrolled = false; host.hostSocket().close(RELAY_CLOSE_TOKEN_EXPIRED); }],
  ['a token is refused because the enrollment is gone', (host: Host) => { host.room.refuseConnects(() => ({ status: 401, refusal: 'notEnrolled' })); host.hostSocket().close(1006); }],
])('turns its relay off and asks for nothing more when %s', async (_what, happen) => {
  const host = createHost();
  await host.turnOn(keyOf(1));
  happen(host);
  await host.clock.run(MINUTE);
  expect(await host.status()).toMatchObject({ on: false, origin: ORIGIN, state: 'off', detail: expect.stringContaining('removed') });
  expect(host.read('relay.json')).toMatchObject({ on: false });
  const asked = [host.service.requests.length, host.room.connects()];
  await host.clock.run(24 * HOUR);
  expect([host.service.requests.length, host.room.connects()]).toEqual(asked);
  // Its list is left alone, and a person can turn it on again.
  host.room.refuseConnects(null);
  host.service.enrolled = true;
  await host.ask({ type: 'setRelay', on: true });
  await host.clock.run(MINUTE);
  expect(await host.status()).toEqual({ on: true, origin: ORIGIN, state: 'connected' });
  expect(await host.names()).toEqual(['Listed 1']);
});

it('gets another token when one ends, and stays out when another copy of it took its place', async () => {
  const host = createHost();
  await host.turnOn();
  const tokens = () => host.service.requests.filter((one) => one === 'token').length;
  host.hostSocket().close(RELAY_CLOSE_TOKEN_EXPIRED);
  await host.clock.run(MINUTE);
  expect([await host.status(), tokens()]).toEqual([{ on: true, origin: ORIGIN, state: 'connected' }, 2]);

  host.hostSocket().close(RELAY_CLOSE_SUPERSEDED);
  await host.clock.run(24 * HOUR);
  // The setting is the person's, so it stays on for the next start.
  expect([await host.status(), tokens(), host.room.sockets()]).toEqual([{ on: true, origin: ORIGIN, state: 'stopped', code: 'replacedByCopy', detail: expect.any(String) }, 2, []]);
  expect(host.read('relay.json')).toMatchObject({ on: true });
});

it('is not stopped by the 4001 of its own old socket, however late that comes', async () => {
  const host = createHost();
  await host.turnOn(keyOf(1));
  const old = host.hostSocket();
  // Its network drops. The room has noticed nothing and still lists the socket.
  old.strand();
  await host.clock.run(2 * MINUTE);
  const now = host.hostSocket();
  expect(new URL(now.url).searchParams.get('supersedes')).toBe(old.endpoint);
  expect(host.room.sockets().map((one) => one.endpoint)).toEqual([now.endpoint]);
  expect((await (await deviceBeside(host, keyOf(1))).attempt()).result).toBe('ok');
  await host.clock.run(0);
  // The new one is up and in use, and only now does the room's word about the old one arrive.
  expect(host.socketEvents).toHaveLength(2);
  host.socketEvents[0]!.close({ code: RELAY_CLOSE_SUPERSEDED });
  await host.clock.run(HOUR);
  expect(await host.status()).toEqual({ on: true, origin: ORIGIN, state: 'connected' });
  expect([host.hostSocket().endpoint, host.room.connects() - 1, host.pipes[0]!.pipe.closed]).toEqual([now.endpoint, 2, false]);
  // Told of the socket it has now, it does stop: the difference is which socket, not when.
  host.socketEvents[1]!.close({ code: RELAY_CLOSE_SUPERSEDED });
  expect(await host.status()).toMatchObject({ state: 'stopped' });
});

it('renews its token on the open socket, and finds out there that it was removed', async () => {
  const host = createHost();
  await host.turnOn();
  const { endpoint } = host.hostSocket();
  await host.clock.run(5 * HOUR);
  expect(host.service.requests.filter((one) => one === 'token')).toHaveLength(2);
  expect(host.service.bodies.at(-1)).toMatchObject({ extendEndpoint: endpoint });
  expect(host.room.connects()).toBe(1);
  host.service.enrolled = false;
  await host.clock.run(5 * HOUR);
  expect(await host.status()).toMatchObject({ on: false, state: 'off' });
  expect(host.room.sockets()).toEqual([]);
});

it('goes on trying, more and more rarely, when the relay cannot be reached', async () => {
  const host = createHost();
  await host.turnOn();
  host.service.reachable = false;
  host.hostSocket().close(RELAY_CLOSE_TOKEN_EXPIRED);
  await host.clock.run(HOUR);
  const { length } = host.service.requests;
  await host.clock.run(HOUR);
  expect(host.service.requests.length).toBeGreaterThan(length);
  expect(host.service.requests.length - length).toBeLessThan(200);
  expect(await host.status()).toMatchObject({ on: true, state: 'connecting', detail: 'The relay cannot be reached.' });
  host.service.reachable = true;
  await host.clock.run(10 * MINUTE);
  expect(await host.status()).toMatchObject({ state: 'connected' });
});

it('ends as the last of two requests says when it is turned off and on at once', async () => {
  const host = createHost();
  await host.turnOn();
  const change = (on: boolean) => host.relay.run({ type: 'setRelay', reqId: 'r', on }, { origin: LOCAL, send() {}, onClose() {} });
  const replies = await Promise.all([change(false), change(true)]);
  for (const { afterReply } of replies) afterReply?.();
  await host.clock.run(MINUTE);
  expect([await host.status(), host.room.sockets()]).toMatchObject([{ on: true, state: 'connected' }, [{}]]);
});

it('cannot be reached under an id other than the one it is enrolled with', async () => {
  // As the host sees it: it says so and stops.
  const host = createHost();
  host.start();
  await host.know();
  Object.assign(host.service, { enrolled: true, hostId: 'host-2' });
  await host.ask({ type: 'setRelay', on: true, origin: ORIGIN });
  await host.clock.run(HOUR);
  expect(await host.status()).toMatchObject({ on: true, state: 'stopped', detail: expect.stringContaining('another id') });
  expect(host.room.connects()).toBe(0);

  // Why it has to: the room lists the enrolled id, and the handshake holds both.
  const identity = keyOf(9);
  const other = createHost();
  const acceptorDevice = createRelayDevice({
    access: async () => ({ origin: ORIGIN, roomPath: ROOM, token: 't' }), device: 'host-2', kind: 'host', name: () => 'devbox', clock: other.clock, random: () => 0,
    socket: other.room.socketFor({ auth: 'host', hostId: 'host-1', keyId: '09'.repeat(16), noiseKey: encodeRelayPublicKey(identity.publicKey) }),
  });
  createRelayAcceptor({ relay: acceptorDevice, identity, hostName: () => 'devbox', policy: createFixedKeyPolicy([keyOf(1).publicKey]), onPipe() {} });
  acceptorDevice.start();
  cleanups.push(() => acceptorDevice.stop());
  await other.clock.run(0);
  expect(await (await deviceBeside(other, keyOf(1))).attempt()).toEqual({ result: 'failed', why: 'notVerified' });
});

// ---------------------------------------------------------------------------
// Files (12.1)
// ---------------------------------------------------------------------------

const FILES = ['relay.json', 'relay-key.json', 'relay-devices.json'];

it.each(FILES.flatMap((name) => [
  [name, 'open to other users', (file: string) => chmodSync(file, 0o644)],
  [name, 'a symbolic link', (file: string) => { renameSync(file, `${file}.real`); symlinkSync(`${file}.real`, file); }],
  [name, 'not what it should be', (file: string) => writeFileSync(file, '{"format":1')],
  [name, 'open to its group', (file: string) => chmodSync(file, 0o640)],
  [name, 'a directory', (file: string) => { rmSync(file); mkdirSync(file, { mode: 0o700 }); }],
  // Opened without care, it would hold the host for as long as nobody writes to it.
  [name, 'a pipe', (file: string) => { rmSync(file); execFileSync('mkfifo', ['-m', '600', file]); }],
] as const))('does not use the relay when %s is %s, and leaves it so', async (name, _what, spoil) => {
  const before = createHost();
  await before.turnOn(keyOf(1));
  for (const one of FILES) expect(statSync(before.file(one)).mode & 0o777).toBe(0o600);
  expect(readdirSync(before.stateDir).sort()).toEqual([...FILES].sort());
  const closing = before.relay.close();
  await before.clock.run(MINUTE);
  await closing;

  spoil(before.file(name));
  const seen = () => { const stat = lstatSync(before.file(name)); return [stat.ino, stat.mode, stat.mtimeMs, statSync(before.file(name)).isFile() ? readFileSync(before.file(name), 'utf8') : null]; };
  const as = seen();
  const host = createHost({ stateDir: before.stateDir });
  host.start();
  await host.clock.run(HOUR);
  const requests = [{ type: 'getRelayIdentity' }, { type: 'setRelay', on: true, origin: ORIGIN }, { type: 'setRelay', on: false }, { type: 'listDevices' }, { type: 'createInvite', requestId: 'i' }, { type: 'resetRelay' }];
  for (const request of requests) expect(await host.refusal(host.ask(request)), request.type).toBe('relayUnusable');
  expect([host.service.requests, host.room.connects(), seen(), host.relay.capabilities]).toEqual([[], 0, as, []]);
  await expect(host.ask({ type: 'listDevices' })).rejects.toThrow(name);
});

it('writes over no file that changed while it ran, and makes no new keys for a host others know', async () => {
  const host = createHost();
  await host.turnOn(keyOf(1));
  const edited = readFileSync(host.file('relay-devices.json'), 'utf8').replace('Listed 1', 'Edited');
  writeFileSync(host.file('relay-devices.json'), edited);
  expect(await host.refusal(host.ask({ type: 'addDevice', key: encodeRelayPublicKey(keyOf(2).publicKey), name: 'New', kind: 'desktop' }))).toBe('relayUnusable');
  expect(readFileSync(host.file('relay-devices.json'), 'utf8')).toBe(edited);
  expect(await host.refusal(host.list())).toBe('relayUnusable');

  rmSync(host.file('relay-key.json'));
  const next = createHost({ stateDir: host.stateDir });
  next.start();
  await next.clock.run(HOUR);
  expect(await next.refusal(next.ask({ type: 'getRelayIdentity' }))).toBe('relayUnusable');
  expect([existsSync(next.file('relay-key.json')), next.service.requests]).toEqual([false, []]);
});

// ---------------------------------------------------------------------------
// Tokens (12.5, 13.2)
// ---------------------------------------------------------------------------

it('adds one of two devices that present the same token at once', async () => {
  const host = createHost();
  await host.turnOn(keyOf(1));
  const token = await invite(host, from(keyOf(1)));
  const [one, two] = [await deviceBeside(host, keyOf(2), 'Two'), await deviceBeside(host, keyOf(3), 'Three')];
  // Both are answered before either has shown it is there.
  const answers = await Promise.all([one.present(token), two.present(token)]);
  expect(answers.map((answer) => answer.result)).toEqual(['ok', 'ok']);
  await host.clock.run(1_000);
  const { devices, invites } = await host.list();
  expect(devices).toMatchObject([{ name: 'Listed 1' }, { how: 'code', addedBy: { name: 'Listed 1', fingerprint: devices[0]!.fingerprint } }]);
  expect([devices.length, invites, host.pipes.length, endings(host)]).toEqual([2, 0, 1, [RELAY_CLOSE_REASON_INVITE_INVALID]]);
});

it('takes a token for five minutes, and lets a listed device in without touching one', async () => {
  const host = createHost();
  await host.turnOn();
  const desk = await deviceBeside(host, keyOf(2));
  const late = await invite(host);
  await host.clock.run(5 * MINUTE);
  expect(await desk.present(late)).toMatchObject({ result: 'refused', reason: 'inviteInvalid' });

  const token = await invite(host);
  expect((await desk.present(token)).result).toBe('ok');
  await host.clock.run(0);
  // Its reply was lost, so it comes back with the same one. Then with one that is still good.
  const second = await invite(host);
  for (const presented of [token, second]) {
    expect((await desk.present(presented)).result).toBe('ok');
    await host.clock.run(0);
  }
  expect([host.pipes.length, (await host.list()).invites, (await host.names()).length]).toEqual([3, 1, 1]);
  const other = await deviceBeside(host, keyOf(3));
  expect((await other.present(second)).result).toBe('ok');
});

it('is not kept from a good token by someone who sends bad ones', async () => {
  const host = createHost();
  await host.turnOn();
  const guesser = await deviceBeside(host, keyOf(2));
  const results: string[] = [];
  for (let n = 0; n < 5; n += 1) {
    const answer = await guesser.present(Buffer.alloc(16, n).toString('base64url'));
    results.push(answer.result === 'refused' ? answer.reason : answer.result);
  }
  // Three, and then that endpoint is not answered at all.
  expect(results).toEqual(['inviteInvalid', 'inviteInvalid', 'inviteInvalid', 'failed', 'failed']);
  const token = await invite(host);
  // The same key on a new socket has had its three as well.
  expect(await (await deviceBeside(host, keyOf(2))).present(token)).toMatchObject({ result: 'refused', reason: 'busy' });
  expect((await (await deviceBeside(host, keyOf(3))).present(token)).result).toBe('ok');
  // For a minute.
  const another = await invite(host);
  await host.clock.run(MINUTE);
  expect((await (await deviceBeside(host, keyOf(2))).present(another)).result).toBe('ok');
});

// ---------------------------------------------------------------------------
// Approval (13.3)
// ---------------------------------------------------------------------------

/** Handshakes that are answered and never opened. */
async function abandonJoins(host: Host, count: number, firstKey: number): Promise<Beside[]> {
  const dropped = new Set<string>();
  host.room.setFate((frame) => (frame.kind === RELAY_FRAME_RECORD && dropped.has(frame.from) ? 'drop' : 'deliver'));
  const devices: Beside[] = [];
  for (let n = 0; n < count; n += 1) {
    // Two for each endpoint, which is what it may have under way and one short of being ignored.
    if (n % 2 === 0) { devices.push(await deviceBeside(host, keyOf(firstKey + n))); dropped.add(devices.at(-1)!.endpoint()); }
    expect((await devices.at(-1)!.join()).result).toBe('waiting');
  }
  return devices;
}

it('lets a device in when a person on a listed one allows it, after both show the same code', async () => {
  const host = createHost();
  await host.turnOn(keyOf(1));
  const asker = await deviceBeside(host, keyOf(2), 'New');
  const asked = await asker.join();
  if (asked.result !== 'waiting') throw new Error(JSON.stringify(asked));
  await host.clock.run(0);
  expect(host.events.at(-1)).toMatchObject({ reason: 'joinRequested', request: { name: 'New', key: encodeRelayPublicKey(keyOf(2).publicKey) } });
  const request = host.events.at(-1)!.request!;
  // From the key in its own record, whatever else an event says.
  const known = Buffer.from((await host.know()).noisePublicKey, 'base64url');
  expect(joinCodeOf(known, { ...request, hostKey: encodeRelayPublicKey(keyOf(66).publicKey) } as typeof request)).toBe(asked.code);

  let outcome: string | null = null;
  void asked.outcome.then((ended) => { outcome = ended; });
  await host.clock.run(4 * MINUTE);
  expect([outcome, (await host.list()).requests.map((one) => one.requestId)]).toEqual([null, [request.requestId]]);
  expect(await host.ask({ type: 'resolveJoin', requestId: request.requestId, allow: true }, from(keyOf(1)))).toEqual({ outcome: 'approved' });
  await host.clock.run(0);
  expect(outcome).toBe('approved');
  expect(host.pipes).toEqual([]);
  expect((await host.list())).toMatchObject({ requests: [], devices: [{}, { name: 'New', how: 'approval', addedBy: { name: 'Listed 1' } }] });
  expect(host.events.slice(-2)).toMatchObject([{ reason: 'added' }, { reason: 'joinResolved', outcome: 'approved' }]);
  // The first answer counts.
  expect(await host.ask({ type: 'resolveJoin', requestId: request.requestId, allow: false })).toEqual({ outcome: 'approved' });
  expect((await asker.attempt()).result).toBe('ok');
  await host.clock.run(0);
  expect(host.pipes).toHaveLength(1);
});

it('refuses a device for an hour after a person said no, and says when nobody answered or it left', async () => {
  const host = createHost();
  await host.turnOn();
  const asker = await deviceBeside(host, keyOf(2));
  const ask = async () => {
    const asked = await asker.join();
    await host.clock.run(0);
    return asked.result === 'waiting' ? { outcome: asked.outcome, cancel: asked.cancel, requestId: host.events.at(-1)!.request!.requestId } : asked;
  };
  const first = await ask() as { outcome: Promise<string>; requestId: string };
  await host.ask({ type: 'resolveJoin', requestId: first.requestId, allow: false });
  await host.clock.run(0);
  expect(await first.outcome).toBe('denied');
  expect(await ask()).toMatchObject({ result: 'refused', reason: 'denied' });
  await host.clock.run(HOUR);

  const second = await ask() as { outcome: Promise<string>; requestId: string };
  await host.clock.run(5 * MINUTE);
  expect(await second.outcome).toBe('expired');
  const third = await ask() as { cancel(): void; requestId: string };
  third.cancel();
  await host.clock.run(0);
  expect(host.events.filter((one) => one.reason === 'joinResolved').map((one) => one.outcome)).toEqual(['denied', 'expired', 'gone']);
  // Allowing one that left lets nobody in.
  expect(await host.ask({ type: 'resolveJoin', requestId: third.requestId, allow: true })).toEqual({ outcome: 'gone' });
  expect(await host.refusal(host.ask({ type: 'resolveJoin', requestId: 'never', allow: true }))).toBe('unknownJoinRequest');
  expect(await host.names()).toEqual([]);
});

it('shows nobody a second request that was under way when the same device was refused', async () => {
  const host = createHost();
  await host.turnOn();
  const [one, two] = [await deviceBeside(host, keyOf(2)), await deviceBeside(host, keyOf(2))];
  // Both are answered. What the second opens with is still on its way when a person says no to the first.
  host.room.setFate((frame) => (frame.kind === RELAY_FRAME_RECORD && frame.from === two.endpoint() ? { delay: 3_000 } : 'deliver'));
  const asked = [await one.join(), await two.join()];
  if (asked[0]!.result !== 'waiting' || asked[1]!.result !== 'waiting') throw new Error(JSON.stringify(asked));
  await host.clock.run(0);
  await host.ask({ type: 'resolveJoin', requestId: host.events.at(-1)!.request!.requestId, allow: false });
  await host.clock.run(4_000);
  expect(await Promise.all([asked[0]!.outcome, asked[1]!.outcome])).toEqual(['denied', 'closed']);
  expect([host.events.map((one) => one.reason), (await host.list()).requests]).toEqual([['joinRequested', 'joinResolved'], []]);
});

it('lets a refused device in with a good code, which also ends the refusal', async () => {
  const host = createHost();
  await host.turnOn();
  const asker = await deviceBeside(host, keyOf(2));
  await asker.join();
  await host.clock.run(0);
  await host.ask({ type: 'resolveJoin', requestId: host.events.at(-1)!.request!.requestId, allow: false });
  await host.clock.run(0);
  expect(await asker.join()).toMatchObject({ result: 'refused', reason: 'denied' });
  expect((await asker.present(await invite(host))).result).toBe('ok');
  await host.clock.run(0);
  expect((await host.list()).devices).toMatchObject([{ how: 'code' }]);
  expect((await asker.join()).result).toBe('waiting');
});

it('shows nobody a request whose opening is not the one it was committed to', async () => {
  const host = createHost();
  await host.turnOn();
  const asker = await deviceBeside(host, keyOf(2));
  const hostKey = Buffer.from((await host.know()).noisePublicKey, 'base64url');
  const commit = joinCommitment(hostKey, keyOf(2).publicKey, Buffer.alloc(16, 1)).toString('base64url');
  const asked = await asker.attempt({ join: { commit, opening: Buffer.alloc(16, 2) } });
  if (asked.result !== 'pending') throw new Error(JSON.stringify(asked));
  await host.clock.run(0);
  expect(await asked.waiting.outcome).toBe('closed');
  expect([endings(host), host.events, (await host.list()).requests]).toEqual([[RELAY_CLOSE_REASON_PROTOCOL_ERROR], [], []]);
});

it('answers eight requests to join in ten minutes, however they end, and codes all the while', async () => {
  const host = createHost();
  await host.turnOn();
  const [first] = await abandonJoins(host, 8, 0x40);
  // Answered, and still nothing to see: the device has not shown that it is there.
  expect([host.events, (await host.list()).requests]).toEqual([[], []]);
  await host.clock.run(RELAY_HANDSHAKE_WAIT_MS);
  // Both of that endpoint's counted against it: one more and it is ignored.
  expect(await first!.present('AAAAAAAAAAAAAAAAAAAAAA')).toMatchObject({ result: 'refused', reason: 'inviteInvalid' });
  expect(await first!.present('AAAAAAAAAAAAAAAAAAAAAA')).toEqual({ result: 'failed', why: 'noAnswer' });

  const another = await deviceBeside(host, keyOf(0x60));
  expect(await another.join()).toMatchObject({ result: 'refused', reason: 'busy' });
  expect((await (await deviceBeside(host, keyOf(0x61))).present(await invite(host))).result).toBe('ok');
  await host.clock.run(10 * MINUTE);
  expect((await another.join()).result).toBe('waiting');
});

it('asks a person also about a device on the list that wants to compare codes', async () => {
  const host = createHost();
  await host.turnOn(keyOf(1));
  const asked = await (await deviceBeside(host, keyOf(1))).join();
  await host.clock.run(0);
  expect([asked.result, (await host.list()).requests.length]).toEqual(['waiting', 1]);
  expect(await host.ask({ type: 'resolveJoin', requestId: host.events.at(-1)!.request!.requestId, allow: true })).toEqual({ outcome: 'approved' });
  expect(await host.names()).toEqual(['Listed 1']);
});

// ---------------------------------------------------------------------------
// Device operations (15)
// ---------------------------------------------------------------------------

it('leaves one of two devices that remove each other at once, and hears no more from the other', async () => {
  const host = createHost();
  const [one, two] = [keyOf(1), keyOf(2)];
  await host.turnOn(one, two);
  for (const key of [one, two]) expect((await (await deviceBeside(host, key)).attempt()).result).toBe('ok');
  await host.clock.run(0);
  const [first, second] = (await host.list()).devices as HostDevice[] as [HostDevice, HostDevice];
  const remove = (target: HostDevice, by: RelayKeyPair) => host.refusal(host.ask({ type: 'removeDevice', key: target.key, addedAt: target.addedAt }, from(by)));
  expect(await Promise.all([remove(second, one), remove(first, two)])).toEqual(['accepted', 'notPermitted']);
  expect(await host.names()).toEqual(['Listed 1']);
  await host.clock.run(0);
  expect([host.pipes.map(({ pipe }) => pipe.closed), endings(host)]).toEqual([[false, true], [RELAY_CLOSE_REASON_REMOVED]]);
  const left = [
    { type: 'createInvite', requestId: 'i' }, { type: 'setRelay', on: false }, { type: 'resolveJoin', requestId: 'x', allow: true },
    { type: 'addDevice', key: second.key, name: 'Back', kind: 'desktop' },
  ];
  for (const request of left) expect(await host.refusal(host.ask(request, from(two))), request.type).toBe('notPermitted');
  expect([await host.names(), (await host.status()).on]).toEqual([['Listed 1'], true]);
  expect(await (await deviceBeside(host, two)).attempt()).toMatchObject({ result: 'refused', reason: 'notAllowed' });
});

it('removes only the entry it was shown', async () => {
  const host = createHost();
  await host.turnOn(keyOf(1), keyOf(2));
  const [adder, old] = (await host.list()).devices as HostDevice[] as [HostDevice, HostDevice];
  const add = (key: string, name: string) => host.ask({ type: 'addDevice', key, name, kind: 'desktop' });
  const remove = (device: HostDevice) => host.ask({ type: 'removeDevice', key: device.key, addedAt: device.addedAt });
  await remove(old);
  await add(old.key, 'Again');
  // Sent before the device was added again, and only now here.
  expect(await remove(old)).toEqual({ removed: false });
  expect(await host.names()).toEqual(['Listed 1', 'Again']);

  // One let in by a device that is then removed keeps the record of who it was, and an unused code of that device is worth nothing.
  const [used, unused] = [await invite(host, from(keyOf(1))), await invite(host, from(keyOf(1)))];
  const desk = await deviceBeside(host, keyOf(3), 'Third');
  expect((await desk.present(used)).result).toBe('ok');
  await host.clock.run(0);
  await remove(adder);
  const { devices, invites } = await host.list();
  expect([devices.find((one) => one.name === 'Third')?.addedBy, invites]).toEqual([{ key: adder.key, fingerprint: adder.fingerprint, name: 'Listed 1' }, 0]);
  expect(host.read('relay-devices.json').devices).toHaveLength(2);
  expect(await (await deviceBeside(host, keyOf(4))).present(unused)).toMatchObject({ result: 'refused', reason: 'inviteInvalid' });
});

it('keeps who removed which device beside who added whom', async () => {
  const host = createHost();
  await host.turnOn(keyOf(1));
  const nameOf = ({ key, fingerprint, name }: HostDevice) => ({ key, fingerprint, name });
  const remove = (device: HostDevice, origin?: HostPipeOrigin) => host.ask({ type: 'removeDevice', key: device.key, addedAt: device.addedAt }, origin);
  const desk = await deviceBeside(host, keyOf(2), 'Second');
  await desk.present(await invite(host, from(keyOf(1))));
  await host.clock.run(0);
  const [first, second] = (await host.list()).devices.map(({ connected: _, ...entry }) => entry) as [HostDevice, HostDevice];
  expect((await host.list()).removed).toEqual([]);

  const since = Date.now();
  await remove(second, from(keyOf(1)));
  const [entry] = (await host.list()).removed!;
  expect(entry).toEqual({ ...second, removedAt: expect.any(Number), removedBy: nameOf(first) });
  expect(second.addedBy).toEqual(nameOf(first));
  expect(entry!.removedAt).toBeGreaterThanOrEqual(since);
  expect(entry!.removedAt).toBeLessThanOrEqual(Date.now());
  expect(host.events.at(-1)).toEqual({ type: 'devicesChanged', reason: 'removed', device: second, by: nameOf(first) });

  // Late: nothing is written, and nobody is told.
  const [text, told] = [readFileSync(host.file('relay-devices.json'), 'utf8'), host.events.length];
  const inode = statSync(host.file('relay-devices.json')).ino;
  expect(await remove(second, from(keyOf(1)))).toEqual({ removed: false });
  expect([readFileSync(host.file('relay-devices.json'), 'utf8'), statSync(host.file('relay-devices.json')).ino, host.events.length]).toEqual([text, inode, told]);

  // Neither the list nor the record, when that cannot be written.
  cleanups.push(() => { noRoomFor.name = null; });
  noRoomFor.name = 'relay-devices.json';
  expect(await host.refusal(remove(first))).toContain('ENOSPC');
  noRoomFor.name = null;
  expect([await host.names(), (await host.list()).removed, host.events.length]).toEqual([['Listed 1'], [entry], told]);

  // On the host itself. What the first one did stays as it was.
  await remove(first);
  expect((await host.list()).removed).toEqual([entry, { ...first, removedAt: expect.any(Number) }]);
  expect(host.events.at(-1)).toEqual({ type: 'devicesChanged', reason: 'removed', device: first });

  // Added again, the old entry stays, also after a restart.
  await host.ask({ type: 'addDevice', key: second.key, name: 'Back', kind: 'desktop' });
  const next = createHost({ stateDir: host.stateDir });
  expect([await next.names(), (await next.list()).removed!.map((one) => one.name)]).toEqual([['Back'], ['Second', 'Listed 1']]);
});

it('keeps the last hundred removals, and starts from a list that has none', async () => {
  const host = createHost();
  await host.know();
  const { device } = await host.ask({ type: 'addDevice', key: encodeRelayPublicKey(keyOf(1).publicKey), name: 'Desk', kind: 'desktop' });
  const { removed: _, ...older } = host.read('relay-devices.json');
  writeFileSync(host.file('relay-devices.json'), JSON.stringify(older), { mode: 0o600 });
  const second = createHost({ stateDir: host.stateDir });
  expect(await second.list()).toMatchObject({ devices: [{ name: 'Desk' }], removed: [] });
  await second.ask({ type: 'removeDevice', key: device.key, addedAt: device.addedAt });
  const [entry] = second.read('relay-devices.json').removed;
  expect(entry).toMatchObject({ name: 'Desk' });

  // A hundred before this one.
  const before = Array.from({ length: 100 }, (_unused, index) => ({ ...entry, name: `Desk ${index}` }));
  writeFileSync(host.file('relay-devices.json'), JSON.stringify({ ...older, removed: before }), { mode: 0o600 });
  const next = createHost({ stateDir: host.stateDir });
  await next.ask({ type: 'removeDevice', key: device.key, addedAt: device.addedAt });
  const kept = [...before.slice(1), { name: 'Desk' }].map(({ name }) => ({ name }));
  const { removed } = await next.list();
  expect([removed!.length, removed]).toMatchObject([100, kept]);
  expect(next.read('relay-devices.json')).toMatchObject({ format: 1, devices: [], removed: kept });

  // A record that names somebody by a fingerprint that is not theirs is no more to be shown than such a list.
  const forged = next.read('relay-devices.json');
  forged.removed[0].removedBy = { ...forged.removed[1], fingerprint: relayFingerprint(keyOf(2).publicKey) };
  writeFileSync(next.file('relay-devices.json'), JSON.stringify(forged), { mode: 0o600 });
  const last = createHost({ stateDir: host.stateDir });
  expect(await last.refusal(last.list())).toBe('relayUnusable');
});

it('gives one invite for one request, four at a time, and to each device its own', async () => {
  const host = createHost();
  await host.turnOn(keyOf(1));
  const create = (requestId: string, origin?: HostPipeOrigin) => host.ask<HostCreateInviteResult>({ type: 'createInvite', requestId }, origin);
  const first = await create('a');
  await host.clock.run(MINUTE);
  expect(await create('a')).toEqual({ token: first.token, expiresInMs: 4 * MINUTE });
  expect((await create('a', from(keyOf(1)))).token).not.toBe(first.token);
  await create('b');
  await create('c');
  expect(await host.refusal(create('d'))).toBe('tooManyInvites');
  await host.clock.run(4 * MINUTE);
  expect(await host.refusal(create('d'))).toBe('accepted');
  // Nothing that could be used is ever on disk or in the log.
  const kept = [...readdirSync(host.stateDir).map((name) => readFileSync(host.file(name), 'utf8')), JSON.stringify(host.logged)].join();
  expect(kept).not.toContain(first.token);
});

it('ends an invite for the device that made it and nobody else, also for one that is on its way in with it', async () => {
  const host = createHost();
  await host.turnOn(keyOf(1), keyOf(2));
  const maker = from(keyOf(1));
  const create = (requestId: string) => host.ask<HostCreateInviteResult>({ type: 'createInvite', requestId }, maker);
  const cancel = (requestId: unknown, origin?: HostPipeOrigin) => host.ask({ type: 'cancelInvite', requestId }, origin);
  const { token } = await create('a');
  for (const other of ['b', 'c', 'd']) await create(other);
  // The request id is only the maker's, on the host itself too.
  for (const origin of [from(keyOf(2)), LOCAL]) expect(await cancel('a', origin)).toEqual({ cancelled: false });
  expect((await host.list()).invites).toBe(4);

  // One device has been told its code is good, and its next message is still under way.
  const [early, late] = [await deviceBeside(host, keyOf(3)), await deviceBeside(host, keyOf(4))];
  host.room.setFate((frame) => (frame.kind === RELAY_FRAME_RECORD && frame.from === early.endpoint() ? { delay: 3_000 } : 'deliver'));
  expect((await early.present(token)).result).toBe('ok');
  expect(await cancel('a', maker)).toEqual({ cancelled: true });
  await host.clock.run(4_000);
  expect(endings(host)).toEqual([RELAY_CLOSE_REASON_INVITE_INVALID]);
  expect(await late.present(token)).toMatchObject({ result: 'refused', reason: 'inviteInvalid' });
  expect([await host.names(), host.pipes, host.events.filter((one) => one.device?.name === 'Desk')]).toEqual([['Listed 1', 'Listed 2'], [], []]);

  // Its place is free, and there is nothing left to cancel.
  expect(await cancel('a', maker)).toEqual({ cancelled: false });
  const fifth = await create('e');
  expect(await host.refusal(create('f'))).toBe('tooManyInvites');
  // Neither is there once it was used, or ran out.
  expect((await late.present(fifth.token)).result).toBe('ok');
  await host.clock.run(0);
  expect(await cancel('e', maker)).toEqual({ cancelled: false });
  await host.clock.run(5 * MINUTE);
  expect(await cancel('b', maker)).toEqual({ cancelled: false });

  expect(await host.refusal(cancel(5, maker))).toBe('invalidRequest');
  const [entry] = (await host.list()).devices;
  await host.ask({ type: 'removeDevice', key: entry!.key, addedAt: entry!.addedAt });
  expect(await host.refusal(cancel('a', maker))).toBe('notPermitted');
});

it('stores a name without what could disguise it', async () => {
  const host = createHost();
  await host.know();
  const { device } = await host.ask({ type: 'addDevice', key: encodeRelayPublicKey(keyOf(1).publicKey), name: 'Desk\u202e\u0007\u200bmoc', kind: 'desktop' });
  expect(device.name).toBe('Deskmoc');
  expect(host.read('relay-devices.json').devices[0].name).toBe('Deskmoc');
});

// ---------------------------------------------------------------------------
// From the terminal (14)
// ---------------------------------------------------------------------------

/** `nimbalyst-node link` running, and the code it printed. */
async function linking(host: Host, extra: { admitWithoutAsking?: boolean; timeoutMs?: number; name?: string } = {}) {
  host.start();
  const terminal = host.terminal();
  await host.know();
  const { code } = await terminal.request<{ code: string }>({ type: 'startLink', origin: ORIGIN, admitWithoutAsking: false, timeoutMs: 5 * MINUTE, ...extra });
  const read = decodeRelayCode(code, { allowedOrigin: ORIGIN }) as RelayTerminalCode;
  return { ...terminal, code: read, token: Buffer.from(read.token).toString('base64url') };
}
/** The code's owner enrolled the host and has it in their room. */
async function enrolledWhileLinking(host: Host) {
  host.service.enrolled = true;
  await host.clock.run(5_000);
  expect(host.hostSocket()).toBeDefined();
}

it('waits to be enrolled for as long as the command runs, asks who is there, and stays linked on yes', async () => {
  const host = createHost();
  const link = await linking(host);
  await host.clock.run(MINUTE);
  const tokens = host.service.requests.filter((one) => one === 'token').length;
  expect(tokens).toBeGreaterThanOrEqual(12);
  expect(tokens).toBeLessThanOrEqual(13);
  // One challenge answered all of them.
  expect(host.service.requests.filter((one) => one === 'challenge')).toHaveLength(1);
  expect(await host.status()).toMatchObject({ on: false, state: 'linking' });
  await enrolledWhileLinking(host);

  const desk = await deviceBeside(host, keyOf(2), 'Desk');
  const asked = await desk.present(link.token);
  if (asked.result !== 'pending') throw new Error(JSON.stringify(asked));
  await host.clock.run(0);
  expect(link.frames).toMatchObject([{ type: 'linkRequest', name: 'Desk' }]);
  expect(await host.names()).toEqual([]);
  expect(await link.request({ type: 'answerLink', requestId: link.frames[0]!.requestId, allow: true })).toEqual({ accepted: true });
  await host.clock.run(0);
  expect(await asked.waiting.outcome).toBe('approved');
  expect(link.frames.at(-1)).toMatchObject({ type: 'linkEnded', outcome: 'linked', device: { name: 'Desk' } });
  link.hangUp();
  await host.clock.run(HOUR);
  expect([await host.status(), await host.names()]).toMatchObject([{ on: true, state: 'connected' }, ['Desk']]);
  expect((await desk.attempt()).result).toBe('ok');
  // The code was good once, and a linked host is not linked again.
  expect(await (await deviceBeside(host, keyOf(3))).present(link.token)).toMatchObject({ result: 'refused', reason: 'inviteInvalid' });
  const before = host.service.requests.length;
  expect(await host.refusal(host.terminal().request({ type: 'startLink', origin: ORIGIN, admitWithoutAsking: false, timeoutMs: MINUTE }))).toBe('alreadyLinked');
  // The enrollment that works is not touched: the service was not even asked.
  expect([host.service.enrolled, host.service.requests.length, await host.status()]).toMatchObject([true, before, { state: 'connected' }]);
});

it.each([
  ['denied', async (_host: Host, link: Awaited<ReturnType<typeof linking>>) => { await link.request({ type: 'answerLink', requestId: link.frames[0]!.requestId, allow: false }); }],
  ['cancelled', async (_host: Host, link: Awaited<ReturnType<typeof linking>>) => { await link.request({ type: 'cancelLink' }); }],
  // The command was killed.
  ['cancelled', async (_host: Host, link: Awaited<ReturnType<typeof linking>>) => { link.hangUp(); }],
  ['expired', async (host: Host) => { await host.clock.run(5 * MINUTE); }],
] as const)('leaves no enrollment, no device and no token when a link ends as %s', async (outcome, end) => {
  const host = createHost();
  const link = await linking(host);
  await enrolledWhileLinking(host);
  const desk = await deviceBeside(host, keyOf(2));
  const asked = await desk.present(link.token);
  if (asked.result !== 'pending') throw new Error(JSON.stringify(asked));
  await host.clock.run(0);
  await end(host, link);
  await host.clock.run(MINUTE);
  expect(link.frames.at(-1)).toEqual({ type: 'linkEnded', outcome, unenrolled: true });
  expect(await asked.waiting.outcome).not.toBe('approved');
  expect([host.service.enrolled, host.room.sockets().filter((one) => one.peer.kind === 'host'), await host.status(), await host.names()]).toEqual([false, [], { on: false, state: 'off' }, []]);
  const { length } = host.service.requests;
  await host.clock.run(24 * HOUR);
  expect(host.service.requests).toHaveLength(length);
  // Turned on again by a person, it does not know the code.
  host.service.enrolled = true;
  await host.ask({ type: 'setRelay', on: true, origin: ORIGIN });
  await host.clock.run(0);
  expect(await (await deviceBeside(host, keyOf(3))).present(link.token)).toMatchObject({ result: 'refused', reason: 'inviteInvalid' });
});

it('keeps the code good when the device that used it left before the answer', async () => {
  const host = createHost();
  const link = await linking(host);
  await enrolledWhileLinking(host);
  const first = await deviceBeside(host, keyOf(2), 'First');
  await first.present(link.token);
  await host.clock.run(0);
  // Whoever comes second is not shown, and cannot take the first one's answer.
  expect(await (await deviceBeside(host, keyOf(3), 'Second')).present(link.token)).toMatchObject({ result: 'refused', reason: 'busy' });
  first.stop();
  await host.clock.run(0);
  const { requestId } = link.frames[0]!;
  expect(link.frames).toMatchObject([{ type: 'linkRequest', name: 'First' }, { type: 'linkRequestGone', requestId }]);
  await (await deviceBeside(host, keyOf(4), 'Third')).present(link.token);
  await host.clock.run(0);
  expect(await link.request({ type: 'answerLink', requestId, allow: true })).toEqual({ accepted: false });
  expect([link.frames.at(-1), await host.names()]).toMatchObject([{ type: 'linkRequest', name: 'Third' }, []]);
});

it('lets whoever has the code in at once with --yes, and nobody after', async () => {
  const host = createHost();
  const link = await linking(host, { admitWithoutAsking: true });
  await enrolledWhileLinking(host);
  const [one, two] = [await deviceBeside(host, keyOf(2), 'One'), await deviceBeside(host, keyOf(3), 'Two')];
  await Promise.all([one.present(link.token), two.present(link.token)]);
  await host.clock.run(1_000);
  expect(link.frames).toMatchObject([{ type: 'linkEnded', outcome: 'linked' }]);
  expect([(await host.names()).length, host.pipes.length]).toEqual([1, 1]);
  expect((await host.list()).devices).toMatchObject([{ how: 'terminal' }]);
});

it('takes back an enrollment somebody made with an earlier code before it prints another', async () => {
  const host = createHost();
  host.service.enrolled = true;
  const link = await linking(host, { name: 'Other' });
  expect(host.service.enrolled).toBe(false);
  expect(host.service.requests.slice(0, 2)).toEqual(['challenge', 'unenroll']);
  // Nor does a name given to a link that came to nothing stay.
  expect([link.code.hostName, (await host.know()).hostName]).toEqual(['Other', 'Other']);
  await link.request({ type: 'cancelLink' });
  expect((await host.know()).hostName).toBe('devbox');
});

it('prints no code when the relay cannot be reached or is not one it may use, or the command is not on this host', async () => {
  const host = createHost();
  const start = (extra: object = {}) => ({ type: 'startLink', origin: ORIGIN, admitWithoutAsking: false, timeoutMs: MINUTE, ...extra });
  for (const origin of ['http://relay.example.test', 'http://127.0.0.1:8787', `${ORIGIN}/path`, 'relay.example.test']) expect(await host.refusal(host.ask(start({ origin }))), origin).toBe('invalidRequest');
  expect(await host.refusal(host.ask(start({ timeoutMs: 5 * MINUTE + 1 })))).toBe('invalidRequest');
  await host.ask({ type: 'addDevice', key: encodeRelayPublicKey(keyOf(1).publicKey), name: 'Desk', kind: 'desktop' });
  for (const type of ['startLink', 'answerLink', 'cancelLink', 'resetRelay']) expect(await host.refusal(host.ask({ ...start(), type }, from(keyOf(1)))), type).toBe('notPermitted');
  expect(host.service.requests).toEqual([]);
  host.service.reachable = false;
  expect(await host.refusal(host.ask(start()))).toBe('relayUnreachable');
  expect(await host.status()).toEqual({ on: false, state: 'off' });
});

it('uses a relay without TLS only on this machine, whatever its config file or relay.json says', async () => {
  const remote = 'http://relay.example.test';
  const local = 'http://127.0.0.1:8787';
  const turnOn = (host: Host, origin: string) => host.refusal(host.ask({ type: 'setRelay', on: true, origin }));
  // A value that is not allowed turns nothing else into something it may use, and says what is wrong.
  const schemes = ['ws', 'wss', 'ftp'].map((scheme) => `${scheme}://127.0.0.1:8787`);
  for (const wrong of [remote, `${local}/path`, 'nonsense', 5 as unknown as string, ...schemes]) {
    const host = createHost({ developerOrigin: wrong });
    host.start();
    for (const origin of [remote, local, ORIGIN]) expect(await turnOn(host, origin)).toBe('relayUnusable');
    await expect(host.ask({ type: 'getRelayIdentity' })).rejects.toThrow('relay.developerOrigin');
    expect([host.relay.capabilities, host.service.requests, readdirSync(host.stateDir)]).toEqual([[], [], []]);
    expect(host.logged).toMatchObject([{ event: 'relay-unusable' }]);
  }
  expect(await turnOn(createHost({ developerOrigin: local }), remote)).toBe('invalidRequest');
  for (const origin of schemes) {
    expect(await turnOn(createHost({ developerOrigin: local }), origin)).toBe('invalidRequest');
    expect(await createHost().refusal(createHost().ask({ type: 'startLink', origin, admitWithoutAsking: false, timeoutMs: MINUTE }))).toBe('invalidRequest');
  }
  expect(await turnOn(createHost(), local)).toBe('invalidRequest');
  expect(await turnOn(createHost({ developerOrigin: local }), local)).toBe('accepted');
  expect(await turnOn(createHost({ developerOrigin: local }), ORIGIN)).toBe('accepted');

  // Written into the setting by hand, with and without the config value that would name it.
  const first = createHost();
  await first.turnOn(keyOf(1));
  const closing = first.relay.close();
  await first.clock.run(MINUTE);
  await closing;
  writeFileSync(first.file('relay.json'), JSON.stringify({ format: 1, on: true, origin: remote }));
  for (const developerOrigin of [undefined, remote]) {
    const host = createHost({ stateDir: first.stateDir, developerOrigin });
    host.start();
    await host.clock.run(HOUR);
    expect([host.service.requests, host.room.connects()]).toEqual([[], 0]);
    if (developerOrigin === undefined) expect(await host.status()).toMatchObject({ on: true, state: 'stopped', detail: expect.stringContaining('https') });
  }
  // Nor is it told of a reset, which signs for whatever it talks to.
  const host = createHost({ stateDir: first.stateDir });
  expect(await host.ask({ type: 'resetRelay' })).toMatchObject({ unenrolled: 'failed' });
  expect([host.service.requests, await host.status()]).toEqual([[], { on: false, state: 'off' }]);
});

it('forgets every device and its own keys on reset', async () => {
  const host = createHost();
  await host.turnOn(keyOf(1), keyOf(2), keyOf(3));
  const desk = await deviceBeside(host, keyOf(1));
  await desk.attempt();
  await host.clock.run(0);
  const before = await host.know();
  const entries = (await host.list()).devices.map(({ connected: _, ...entry }) => entry);
  await host.ask({ type: 'removeDevice', key: entries[2]!.key, addedAt: entries[2]!.addedAt }, from(keyOf(1)));
  const [earlier] = (await host.list()).removed!;
  const { fingerprint, unenrolled } = await host.ask({ type: 'resetRelay' });
  await host.clock.run(0);
  const after = await host.know();
  expect([unenrolled, host.service.enrolled, after.fingerprint, host.pipes[0]!.pipe.closed]).toEqual(['done', false, fingerprint, true]);
  expect([after.keyId, after.noisePublicKey]).not.toEqual([before.keyId, before.noisePublicKey]);
  expect([await host.status(), await host.names()]).toEqual([{ on: false, state: 'off' }, []]);
  // Who had access is still on record, and who was removed before.
  expect((await host.list()).removed).toEqual([earlier, ...entries.slice(0, 2).map((one) => ({ ...one, removedAt: expect.any(Number) }))]);
  expect(host.events.slice(-2)).toEqual(entries.slice(0, 2).map((device) => ({ type: 'devicesChanged', reason: 'removed', device })));
});

// ---------------------------------------------------------------------------
// One change at a time (15.2)
// ---------------------------------------------------------------------------

it('tells of a new device only when everything about letting it in is done', async () => {
  /** What a listener finds when it looks at once. */
  const watch = (host: Host) => {
    const seen: Array<Promise<unknown[]>> = [];
    host.relay.onChanged(({ reason }) => {
      const [list, report] = [host.list(), host.report()];
      seen.push(Promise.all([list, report]).then(([{ devices, invites, requests }, { relay }]) => [reason, devices.length, invites, requests.length, relay?.state]));
    });
    return () => Promise.all(seen);
  };

  const byCode = createHost();
  await byCode.turnOn();
  const token = await invite(byCode);
  const codeSeen = watch(byCode);
  await (await deviceBeside(byCode, keyOf(2))).present(token);
  await byCode.clock.run(0);
  expect(await codeSeen()).toEqual([['added', 1, 0, 0, 'connected']]);

  const byApproval = createHost();
  await byApproval.turnOn();
  await (await deviceBeside(byApproval, keyOf(2))).join();
  await byApproval.clock.run(0);
  const approvalSeen = watch(byApproval);
  await byApproval.ask({ type: 'resolveJoin', requestId: byApproval.events.at(-1)!.request!.requestId, allow: true });
  expect(await approvalSeen()).toEqual([['added', 1, 0, 0, 'connected'], ['joinResolved', 1, 0, 0, 'connected']]);

  for (const admitWithoutAsking of [true, false]) {
    const byLink = createHost();
    const link = await linking(byLink, { admitWithoutAsking });
    await enrolledWhileLinking(byLink);
    const linkSeen = watch(byLink);
    await (await deviceBeside(byLink, keyOf(2))).present(link.token);
    await byLink.clock.run(0);
    if (!admitWithoutAsking) await link.request({ type: 'answerLink', requestId: link.frames[0]!.requestId, allow: true });
    expect(await linkSeen()).toEqual([['added', 1, 0, 0, 'connected']]);
    expect(link.frames.at(-1)).toMatchObject({ type: 'linkEnded', outcome: 'linked' });
  }
});

it('begins no change inside another, waits for nothing in one, and tells of them in their order', () => {
  const failed: unknown[] = [];
  const change = createChangeGuard((error) => { failed.push(error); });
  const told: string[] = [];
  const tell = (what: string) => change.later(() => { told.push(what); });
  expect(() => change.run(() => { tell('before it threw'); change.run(() => {}); })).toThrow('inside another');
  expect(() => change.run(() => Promise.resolve())).toThrow('cannot wait');
  expect(() => change.require()).toThrow('outside');
  expect(told).toEqual(['before it threw']);
  // It is free again after either, and a listener may make a change, which is told of after the one it heard of.
  change.run(() => {
    change.require();
    change.later(() => { told.push('one'); change.run(() => tell('three')); });
    change.later(() => { throw new Error('a listener'); });
    tell('two');
    told.push('done');
  });
  expect(told).toEqual(['before it threw', 'done', 'one', 'two', 'three']);
  expect(failed).toMatchObject([{ message: 'a listener' }]);
});

it.each<[string, (host: Host) => void, string, number]>([
  ['the list was changed by somebody', (host) => writeFileSync(host.file('relay-devices.json'), '{}', { mode: 0o600 }), 'relay-devices.json', 0],
  ['the disk is full', () => { noRoomFor.name = 'relay-devices.json'; }, 'ENOSPC', 2],
])('turns the relay off again when the device let in by --yes cannot be written down because %s', async (_why, spoil, says, capabilities) => {
  cleanups.push(() => { noRoomFor.name = null; });
  const host = createHost();
  const link = await linking(host, { admitWithoutAsking: true });
  await enrolledWhileLinking(host);
  spoil(host);
  await (await deviceBeside(host, keyOf(2))).present(link.token);
  await host.clock.run(MINUTE);
  expect(link.frames).toMatchObject([{ type: 'linkEnded', outcome: 'failed', unenrolled: true, detail: expect.stringContaining(says) }]);
  expect([host.read('relay.json').on, host.service.enrolled, host.pipes, host.events]).toEqual([false, false, [], []]);
  // Only a file nobody can trust ends the relay for good.
  expect(host.relay.capabilities).toHaveLength(capabilities);
});

// ---------------------------------------------------------------------------
// A file that goes bad under a running host (12a.19), and after the rename (12a.23)
// ---------------------------------------------------------------------------

it.each<[string, Record<string, unknown> & { type: string }]>([
  ['relay.json', { type: 'setRelay', on: false }],
  ['relay-devices.json', { type: 'addDevice', key: encodeRelayPublicKey(keyOf(3).publicKey), name: 'New', kind: 'desktop' }],
  ['relay-key.json', { type: 'resetRelay' }],
])('stops using the relay when %s fails its check before it is written', async (name, request) => {
  const host = createHost();
  await host.turnOn(keyOf(1));
  expect((await (await deviceBeside(host, keyOf(1))).attempt()).result).toBe('ok');
  await host.clock.run(0);
  const contents = () => FILES.map((one) => readFileSync(host.file(one), 'utf8'));
  const before = contents();
  chmodSync(host.file(name), 0o644);
  expect(await host.refusal(host.ask(request))).toBe('relayUnusable');
  await host.clock.run(0);
  expect([host.hostSocket(), host.pipes[0]!.pipe.closed, host.relay.capabilities]).toEqual([undefined, true, []]);
  for (const type of ['getRelayIdentity', 'listDevices', 'setRelay', 'resetRelay']) await expect(host.ask({ type, on: true }), type).rejects.toThrow(name);
  expect([contents(), statSync(host.file(name)).mode & 0o777]).toEqual([before, 0o644]);
  // Told to the person who looks, with who was on the list. The account still has the host: a reset that was refused did nothing.
  expect(await host.report()).toMatchObject({ problem: expect.stringContaining(name), devices: [{ name: 'Listed 1' }] });
  expect(host.service.enrolled).toBe(true);
  const asked = [host.service.requests.length, host.room.connects()];
  await host.clock.run(24 * HOUR);
  expect([host.service.requests.length, host.room.connects()]).toEqual(asked);

  // Repaired, and started again.
  chmodSync(host.file(name), 0o600);
  const next = createHost({ stateDir: host.stateDir });
  await next.know();
  next.service.enrolled = true;
  next.start();
  await next.clock.run(0);
  expect(await next.status()).toMatchObject({ state: 'connected' });
});

it('takes a file that was renamed into place as written on a disk that cannot sync a directory', async () => {
  cleanups.push(() => { directorySync.error = null; });
  const host = createHost();
  const add = (byte: number) => host.refusal(host.ask({ type: 'addDevice', key: encodeRelayPublicKey(keyOf(byte).publicKey), name: `Desk ${byte}`, kind: 'desktop' }));
  for (const [index, code] of ['EINVAL', 'ENOTSUP', 'EROFS'].entries()) {
    directorySync.error = code;
    expect(await add(index + 1), code).toBe('accepted');
  }
  expect(host.events.map((one) => one.reason)).toEqual(['added', 'added', 'added']);
  // Anything else is still a failure somebody hears of.
  directorySync.error = 'EIO';
  expect(await add(4)).toContain('EIO');
});

// ---------------------------------------------------------------------------
// `relay status` (12a.20)
// ---------------------------------------------------------------------------

it('looks at its relay without writing anything', async () => {
  const host = createHost();
  host.start();
  expect(await host.report()).toEqual({ untouched: true, relay: { on: false, state: 'off' }, devices: [], requests: [] });
  expect(readdirSync(host.stateDir)).toEqual([]);
  await expect(host.ask({ type: 'relayStatus' }, from(keyOf(1)))).rejects.toMatchObject({ code: 'notPermitted' });

  const { fingerprint } = await host.know();
  await host.turnOn(keyOf(1));
  expect(await host.report()).toMatchObject({ untouched: false, fingerprint, relay: { on: true, state: 'connected' }, devices: [{ name: 'Listed 1' }] });
});

it.each<[string, (file: (name: string) => string) => void, object]>([
  ['the key file is gone', (file) => rmSync(file('relay-key.json')), { relay: { on: true, origin: ORIGIN }, devices: [{ name: 'Listed 1' }], problem: expect.stringContaining('relay-key.json is missing') }],
  ['the key file fails its check', (file) => chmodSync(file('relay-key.json'), 0o644), { relay: { on: true, origin: ORIGIN }, devices: [{ name: 'Listed 1' }], problem: expect.stringContaining('relay-key.json') }],
  ['the list cannot be read', (file) => writeFileSync(file('relay-devices.json'), '{'), { relay: { on: true, origin: ORIGIN }, problem: expect.stringContaining('relay-devices.json') }],
  ['the setting cannot be read', (file) => writeFileSync(file('relay.json'), '{'), { devices: [{ name: 'Listed 1' }], problem: expect.stringContaining('relay.json') }],
])('says what it can read and what is wrong when %s', async (_what, spoil, expected) => {
  const before = createHost();
  await before.turnOn(keyOf(1));
  const closing = before.relay.close();
  await before.clock.run(MINUTE);
  await closing;
  spoil(before.file);
  const files = readdirSync(before.stateDir);
  const host = createHost({ stateDir: before.stateDir });
  host.start();
  await host.clock.run(0);
  const report = await host.report();
  expect(report).toMatchObject({ untouched: false, ...expected });
  expect(['relay' in report, 'devices' in report]).toEqual(['relay' in expected, 'devices' in expected]);
  expect(readdirSync(before.stateDir)).toEqual(files);
});

// ---------------------------------------------------------------------------
// The socket library (12a.22)
// ---------------------------------------------------------------------------

it('asks for the socket library when it first opens a socket, once, and never on a host nobody linked', async () => {
  const host = createHost();
  host.start();
  await host.know();
  await host.list();
  await host.report();
  await host.ask({ type: 'addDevice', key: encodeRelayPublicKey(keyOf(1).publicKey), name: 'Desk', kind: 'desktop' });
  await host.ask({ type: 'setRelay', on: false });
  await host.clock.run(24 * HOUR);
  expect(host.loads.count).toBe(0);
  await host.turnOn();
  host.hostSocket().close(1006);
  await host.clock.run(MINUTE);
  expect([host.loads.count, host.room.connects()]).toEqual([1, 2]);
});

it('is without a relay and otherwise unaffected when the socket library cannot be loaded', async () => {
  const loadSockets = async () => { throw Object.assign(new Error('Cannot find package'), { code: 'ERR_MODULE_NOT_FOUND' }); };
  const host = createHost({ loadSockets });
  host.start();
  await host.know();
  host.service.enrolled = true;
  await host.ask({ type: 'setRelay', on: true, origin: ORIGIN });
  await host.clock.run(HOUR);
  expect([host.service.requests, host.loads.count, host.relay.capabilities]).toEqual([[], 1, []]);
  expect(await host.refusal(host.list())).toBe('relayUnusable');
  expect(await host.report()).toMatchObject({ relay: { on: true }, problem: expect.stringContaining('ws') });
  expect(host.read('relay.json')).toMatchObject({ on: true });

  // `link` prints no code for a relay it cannot reach.
  const linked = createHost({ loadSockets });
  expect(await linked.refusal(linked.ask({ type: 'startLink', origin: ORIGIN, admitWithoutAsking: false, timeoutMs: MINUTE }))).toBe('relayUnusable');
  expect(linked.service.requests).toEqual([]);
});

it('opens nothing when it was turned off, or stopped, while the socket library was loading', async () => {
  for (const end of ['off', 'close'] as const) {
    let loaded!: () => void;
    const host = createHost({ loadSockets: () => new Promise<void>((resolve) => { loaded = resolve; }) });
    host.start();
    await host.know();
    host.service.enrolled = true;
    await host.ask({ type: 'setRelay', on: true, origin: ORIGIN });
    await host.clock.run(0);
    if (end === 'off') await host.ask({ type: 'setRelay', on: false }); else await host.relay.close();
    loaded();
    await host.clock.run(HOUR);
    expect([host.service.requests, host.room.connects()], end).toEqual([[], 0]);
  }

  // Nor when `link` was stopped then: it asks the service for nothing, and the next one can run.
  let loaded!: () => void;
  const host = createHost({ loadSockets: () => new Promise<void>((resolve) => { loaded = resolve; }) });
  const terminal = host.terminal();
  const started = host.refusal(terminal.request({ type: 'startLink', origin: ORIGIN, admitWithoutAsking: true, timeoutMs: MINUTE } as TerminalRequest));
  terminal.hangUp();
  loaded();
  await host.clock.run(0);
  expect([await started, host.service.requests, host.relay.capabilities.length]).toEqual(['cancelled', [], 2]);
  expect(await host.status()).toEqual({ on: false, state: 'off' });
});

// ---------------------------------------------------------------------------
// The host's requests to the service (9.6, 10)
// ---------------------------------------------------------------------------

it('waits as long as the service asks, and answers a new challenge once when one is refused', async () => {
  const host = createHost();
  host.start();
  await host.know();
  host.service.enrolled = true;
  host.service.instead.push({ name: 'token', status: 429, retryAfter: '7' });
  await host.ask({ type: 'setRelay', on: true, origin: ORIGIN });
  await host.clock.run(6_999);
  expect(host.service.requests).toEqual(['challenge', 'token']);
  await host.clock.run(1);
  // The same challenge still serves.
  expect(host.service.requests).toEqual(['challenge', 'token', 'token']);
  expect(await host.status()).toMatchObject({ state: 'connected' });

  host.service.requests.length = 0;
  const refused = { name: 'token', status: 401, body: { code: 'badChallenge' } };
  host.service.instead.push(refused);
  host.hostSocket().close(RELAY_CLOSE_TOKEN_EXPIRED);
  await host.clock.run(MINUTE);
  expect(host.service.requests).toEqual(['token', 'challenge', 'token']);
  expect(await host.status()).toMatchObject({ state: 'connected' });

  // Refused twice, it is a failed attempt like any other and not a loop.
  host.service.requests.length = 0;
  host.service.instead.push(refused, refused);
  host.hostSocket().close(RELAY_CLOSE_TOKEN_EXPIRED);
  await host.clock.run(1_000);
  expect(host.service.requests).toEqual(['token', 'challenge', 'token']);
});

it('keeps a token until its last minute, and asks for the next one more and more rarely when it gets none', async () => {
  const host = createHost();
  await host.turnOn();
  const bearer = () => host.hostSocket().headers.Authorization;
  const first = bearer();
  await host.clock.run(5 * HOUR - 1);
  host.service.reachable = false;
  const { length } = host.service.at;
  await host.clock.run(HOUR - 2 * MINUTE);
  const gaps = host.service.at.slice(length).map((at, index, all) => (index === 0 ? 0 : at - all[index - 1]!)).slice(1);
  expect(gaps.slice(0, 6)).toEqual([15_000, 30_000, 60_000, 120_000, 240_000, 300_000]);
  expect(new Set(gaps.slice(5))).toEqual(new Set([300_000]));

  // Two minutes are left: the socket drops, and the token is good for another.
  host.hostSocket().close(1006);
  await host.clock.run(5_000);
  expect(bearer()).toBe(first);
  await host.clock.run(MINUTE);
  host.service.reachable = true;
  host.hostSocket().close(1006);
  await host.clock.run(5_000);
  expect(bearer()).not.toBe(first);
});

it('follows no redirect with what it signed', async () => {
  const reached = { first: 0, target: 0 };
  const listen = async (handler: Parameters<typeof createServer>[1]) => {
    const server = createServer(handler);
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    cleanups.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const target = await listen((_request, response) => { reached.target += 1; response.end('{}'); });
  const origin = await listen((request, response) => { reached.first += 1; response.writeHead(307, { Location: `${target}${request.url}` }).end(); });
  const enrollment = createHostEnrollment({ origin, keys: new HostKeys(newHostKeyFile()), clock: createFakeClock(), signal: new AbortController().signal });
  await expect(enrollment.token()).rejects.toThrow();
  await expect(enrollment.unenroll()).rejects.toThrow();
  expect(reached).toEqual({ first: 2, target: 0 });
});
