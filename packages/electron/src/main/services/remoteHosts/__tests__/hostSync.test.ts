// @vitest-environment node
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RELAY_CODE_TOKEN_BYTES, type HostListDevicesResult, type HostRelayIdentity } from '@nimbalyst/collab-protocol';
import { asPersonalMemberId } from '@nimbalyst/runtime/auth/jwtScopes';
import { HostRouteError } from '@nimbalyst/runtime/sync/hostSession/pipe';
import { encodeRelayCode } from '@nimbalyst/runtime/sync/hostSession/relay/code';
import { hostClientHello } from '@nimbalyst/runtime/sync/hostSession/hostClient';
import { RelayKeyPair } from '@nimbalyst/runtime/sync/hostSession/relay/keys';
import type { HostDeviceConnection } from '@nimbalyst/runtime/sync/hostSession/hostResponder';
import { createFakeClock } from '../../../../../../runtime/src/sync/hostSession/relay/__tests__/fakeClock';
import type { AccountSyncView, HostDeviceNotice, HostDevicesView } from '../../../../shared/remoteHostSync';
import { createHostConnections, type HostConnections } from '../HostConnections';
import { createDeviceKeyFile, DEVICE_KEY_FILE } from '../deviceKeyFile';
import { createMemoryHostList, relayOf, type HostListStore } from '../hostList';
import { createHostListFile } from '../hostListFile';
import { HOST_APPEARS_MS } from '../hostJoin';
import { SSH_RETRY_MIN_MS } from '../hostRoutes';
import { createHostSync, SERVICE_ASK_AGAIN_MS, SOCKET_LINGER_MS, type HostSync, type SyncAccount } from '../hostSync';
import { startLocalHostLab, type LocalHostLab } from './localHostLab';
import { ACCOUNT, askRelay, createSyncLab, SYNC_ORIGIN, type SyncLab } from './syncLab';

/** While `version` is set, a host reads what a computer says of itself as another version's. */
const other = vi.hoisted(() => ({ version: false }));
vi.mock('@nimbalyst/runtime/sync/hostSession/relay/wire', async (load) => {
  const real = await load<typeof import('@nimbalyst/runtime/sync/hostSession/relay/wire')>();
  return { ...real, parseHelloPayload: (body: Record<string, unknown>) => (other.version ? null : real.parseHelloPayload(body)) };
});

/**
 * Desktops and hosts that meet through sync: the production connections, sync
 * and host, with the room and the service in this process (`syncLab.ts`).
 *
 * Every timer is one of a clock that moves only while a test waits, a little
 * at each look, so an hour is a line and a slow machine is not a timeout.
 */

const STEP_MS = 20;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  const failures: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch (error) { failures.push(error); }
  }
  if (failures.length > 0) throw new AggregateError(failures, `${failures.length} cleanup(s) failed`);
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nimbalyst-host-sync-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Desk {
  name: string;
  root: string;
  hosts: HostConnections;
  sync: HostSync;
  /** ssh reaches the host. */
  ssh: boolean;
  /** ssh reaches the machine, which refuses the login: a person has to mend that. */
  sshRefused: boolean;
  sshTries: number;
  account: SyncAccount | null | undefined;
  signedInAs(account: SyncAccount | null | undefined): void;
  published: { account: AccountSyncView[]; devices: HostDevicesView[]; notices: HostDeviceNotice[]; joins: Array<{ routeId: string; label: string; device: string; fingerprint: string }> };
  /** Times a token was asked for, and of those, a new one because the last was refused. */
  tokens: number;
  renewals: number;
  logs: string[];
  /** Timers of sync's own that are armed: the socket's, a code's, a wait's. */
  timers(): number;
  quit(): Promise<void>;
}

function setting() {
  const clock = createFakeClock(Date.now());
  const world = createSyncLab({ clock });
  const logs: string[][] = [];

  /** Looks again and again, moving the clock between looks. Bounded by the machine's own time. */
  async function until<T>(what: string, check: () => T | undefined | null | false, ms = 5_000): Promise<T> {
    const started = Date.now();
    for (;;) {
      const value = check();
      if (value) return value;
      if (Date.now() - started > ms) throw new Error(`timed out waiting for ${what}\n${logs.map((lines) => lines.slice(-25).join('\n')).join('\n--\n')}`);
      await new Promise((resolve) => setTimeout(resolve, 1));
      clock.advance(STEP_MS);
    }
  }
  /** The outcome of something that needs the clock to move. */
  async function settled<T>(promise: Promise<T>): Promise<T> {
    let done: { value: T } | { error: unknown } | null = null;
    promise.then((value) => { done = { value }; }, (error: unknown) => { done = { error }; });
    const outcome = await until('an answer', () => done as { value: T } | { error: unknown } | null);
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  }
  /** That long passes, with everything in it. */
  async function pass(ms: number): Promise<void> {
    const end = clock.now() + ms;
    while (clock.now() < end) { clock.advance(Math.min(STEP_MS * 10, end - clock.now())); await new Promise((resolve) => setImmediate(resolve)); }
  }

  /** `copyOf`: with that host's files as they are now, as after a disk was cloned. */
  async function host(copyOf?: LocalHostLab): Promise<LocalHostLab> {
    const directory = scratch();
    if (copyOf) cpSync(copyOf.directory, directory, { recursive: true });
    const holder: { lab: LocalHostLab | null } = { lab: null };
    cleanups.push(() => holder.lab ? settled(holder.lab.stop()) : undefined);
    holder.lab = await startLocalHostLab({ directory, relay: world.relayOf });
    return holder.lab;
  }

  function desk(name: string, lab: LocalHostLab | null, options: { root?: string; ssh?: boolean; account?: SyncAccount | null; hostList?: HostListStore } = {}): Desk {
    const root = options.root ?? scratch();
    const listeners = new Set<() => void>();
    const armed = new Set<unknown>();
    const syncClock = {
      now: clock.now,
      setTimer(cb: () => void, ms: number) { const handle = clock.setTimer(() => { armed.delete(handle); cb(); }, ms); armed.add(handle); return handle; },
      clearTimer(handle: unknown) { armed.delete(handle); clock.clearTimer(handle); },
    };
    const secret = (text: string) => Buffer.from(text).reverse();
    const self: Desk = {
      name, root, ssh: options.ssh ?? true, sshRefused: false, sshTries: 0, account: options.account === undefined ? ACCOUNT : options.account, tokens: 0, renewals: 0, logs: [],
      published: { account: [], devices: [], notices: [], joins: [] },
      signedInAs(account) { self.account = account; for (const listener of listeners) listener(); },
      timers: () => armed.size, hosts: null!, sync: null!, quit: null!,
    };
    logs.push(self.logs);
    const log = (event: string, data?: Record<string, unknown>) => { self.logs.push(`${event} ${data ? JSON.stringify(data) : ''}`); };
    self.sync = createHostSync({
      account: () => self.account, onAccountChange(cb) { listeners.add(cb); cb(); return () => listeners.delete(cb); },
      token: async (renew) => { self.tokens += 1; if (renew) self.renewals += 1; return `person-${self.renewals}`; }, origin: () => SYNC_ORIGIN,
      key: createDeviceKeyFile(root, { secure: () => true, encrypt: secret, decrypt: (data) => Buffer.from(data).reverse().toString() }),
      deviceId: () => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-$/, 'nameless'), deviceName: () => name, fetch: world.fetch, socket: world.socket, clock: syncClock, random: () => 0, now: () => clock.now(),
      publishAccount: (view) => self.published.account.push(view), publishDevices: (view) => self.published.devices.push(view), publishNotice: (notice) => self.published.notices.push(notice),
      notifyJoin: (request) => self.published.joins.push(request), log,
    });
    self.hosts = createHostConnections({
      root: join(root, 'hosts'), hostList: options.hostList ?? createHostListFile({ dir: root, report: log }),
      connectFor: () => (signal) => (self.sshTries += 1, self.ssh && lab ? lab.connect(signal) : Promise.reject(new HostRouteError(self.sshRefused ? { code: 'authRefused', message: 'devbox refused the login.', action: 'Check the key.', transient: false } : { code: 'cannotConnect', message: 'devbox refused.', action: 'Check it.', transient: true }))),
      client: { name: 'desktop-test', version: '0', instanceId: name }, log, broadcastStatus: () => {}, snapshotDelayMs: 0, readyTimeoutMs: 60_000,
      now: () => clock.now(), setTimer: (cb, ms) => clock.setTimer(cb, ms), clearTimer: (handle) => clock.clearTimer(handle), clientTimers: { setTimer: clock.setTimer, clearTimer: clock.clearTimer }, sync: self.sync.port,
    });
    self.sync.attach(self.hosts);
    let over = false;
    self.quit = async () => { if (over) return; over = true; self.sync.close(); await settled(self.hosts.shutdown()); };
    cleanups.push(self.quit);
    return self;
  }

  /** A desk with the host added over ssh, connected, and what the page asks when it opens. */
  async function added(name: string, lab: LocalHostLab, options: Parameters<typeof desk>[2] & { throughSync?: boolean } = {}) {
    const d = desk(name, lab, options);
    await settled(d.sync.look());
    const { routeId } = await settled(d.hosts.add({ label: 'devbox', sshAlias: 'devbox', remoteFolder: lab.projectDir, ...(options.throughSync ? { throughSync: true } : {}) }));
    await until('the host over ssh', () => d.hosts.status(routeId).folders[0]?.projectId);
    return { ...route(d, routeId), d };
  }
  function route(d: Desk, routeId: string) {
    const view = () => d.hosts.status(routeId);
    return {
      routeId, view, line: () => view().sync, record: () => d.hosts.configured().find((one) => one.hostKey === routeId)!,
      on: () => until('sync to be ready', () => view().sync?.state === 'ready' && view().sync!.devices),
      async loseSsh(lab: LocalHostLab) { d.ssh = false; lab.dropConnection(); await until('the host through sync', () => view().status.state === 'ready' && view().ways?.inUse === 'sync'); },
      devices: async () => { const reply = await settled(d.sync.devices(routeId)); if (!reply.ok) throw new Error(reply.why); return reply.devices; },
    };
  }
  /** `nimbalyst-node link` on the host: its code, and what its terminal shows. */
  async function terminal(lab: LocalHostLab) {
    const shown: Array<Record<string, unknown> & { type: string }> = [];
    let close = () => {};
    const connection: HostDeviceConnection = { origin: { route: 'local' }, send: (frame) => { shown.push(frame as never); }, onClose: (cb) => { close = cb; } };
    const run = (request: Record<string, unknown> & { type: string }) => lab.host.relay!.run({ reqId: 'terminal', ...request } as never, connection);
    const { result } = await settled(run({ type: 'startLink', origin: SYNC_ORIGIN, admitWithoutAsking: false, timeoutMs: 300_000 }));
    return { code: (result as { code: string }).code, shown, stop: () => close(), answer: (allow: boolean) => settled(run({ type: 'answerLink', requestId: shown.findLast((frame) => frame.type === 'linkRequest')!.requestId, allow })) };
  }
  /** A second desktop with no ssh, let in with a code made on the first. */
  async function linked(name: string, first: Awaited<ReturnType<typeof added>>, options: Parameters<typeof desk>[2] = {}) {
    const made = await settled(first.d.sync.createCode(first.routeId));
    if (!made.ok || made.devices.code?.state !== 'shown') throw new Error('no code');
    const d = desk(name, null, { ssh: false, ...options });
    expect(await settled(d.sync.join.link(made.devices.code.code))).toEqual({ ok: true });
    const { link } = await until(`${name} to be linked`, () => { const view = d.sync.account(); return view.link?.state === 'linked' ? { link: view.link } : null; });
    const one = route(d, (link as { routeId: string }).routeId);
    await until(`${name} to use the host`, () => one.view().status.state === 'ready' && one.line()?.devices);
    return { ...one, d };
  }
  /** What a desktop asked of the service or the room. */
  const contacts = () => ({ service: world.service.asked(), sockets: world.room.all().filter((one) => one.peer.auth === 'user').length });
  return { clock, world, until, settled, pass, host, desk, added, route, terminal, linked, contacts };
}

const list = (lab: LocalHostLab) => askRelay<HostListDevicesResult>(lab.host.relay!, { type: 'listDevices' });

describe('the switch', () => {
  it('sets a host up over ssh in its order, and the host is then used through sync only while ssh fails', async () => {
    const s = setting();
    const lab = await s.host();
    const { d, routeId, on, view, loseSsh, record, devices } = await s.added('Office PC', lab, { throughSync: true });
    await on();
    expect(s.contacts()).toEqual({ service: ['list', 'enroll'], sockets: 0 });
    expect(s.world.service.requests.find((one) => one.name === 'enroll')).toMatchObject({ bearer: 'Bearer person-0', body: { enrolledByDevice: 'office-pc' } });
    expect(await devices()).toMatchObject({ devices: [{ name: 'Office PC', how: 'ssh', thisComputer: true }], requests: [], code: null, changes: [{ what: 'added', device: 'Office PC', how: 'ssh' }] });
    expect(view()).toMatchObject({ ways: { inUse: 'ssh' }, sync: { state: 'ready', on: true, asksBeforeOff: false } });

    await loseSsh(lab);
    expect(view()).toMatchObject({ ways: { inUse: 'sync', ssh: { state: 'failed', failure: { code: 'cannotConnect' } } }, sync: { state: 'inUse', on: true, asksBeforeOff: true } });
    // ssh is back: the client goes over by itself, and the socket is closed a little later.
    d.ssh = true;
    await s.pass(SSH_RETRY_MIN_MS);
    await s.until('ssh again', () => view().ways?.inUse === 'ssh');
    await s.until('the socket to close', () => s.world.room.sockets().every((one) => one.peer.auth === 'host'));
    expect(view().status.state).toBe('ready');
    expect(relayOf(record())).toMatchObject({ wanted: true, link: { linkedBy: 'ssh', url: SYNC_ORIGIN } });
    expect(d.logs.join('\n')).not.toMatch(/person-|nimbalyst-host:/);
    expect(s.world.service.enrolled.size).toBe(1);
    expect(routeId).toBe(record().hostKey);
  });

  it('that is off means the service, the room and the host are asked nothing, however often ssh fails', async () => {
    const s = setting();
    const lab = await s.host();
    // As after a restart with the page closed: nobody looked.
    const d = s.desk('Office PC', lab);
    const { routeId } = await s.settled(d.hosts.add({ label: 'devbox', sshAlias: 'devbox', remoteFolder: lab.projectDir }));
    await s.until('the host over ssh', () => d.hosts.status(routeId).folders[0]?.projectId);
    d.ssh = false;
    lab.dropConnection();
    await s.pass(20 * 60_000);
    expect(d.sshTries).toBeGreaterThan(10);
    expect(d.hosts.status(routeId)).toMatchObject({ status: { lastFailure: { code: 'cannotConnect' } }, ways: { inUse: null } });
    expect(s.contacts()).toEqual({ service: [], sockets: 0 });
    expect(d.tokens).toBe(0);
    expect(existsSync(join(d.root, DEVICE_KEY_FILE))).toBe(false);
    expect(s.world.service.requests).toEqual([]);
    expect(lab.received.flat().map((frame) => frame.type)).not.toContain('getRelayIdentity');
  });

  it('is offered for a host that has sync and to somebody signed in, and is not on the card otherwise', async () => {
    const s = setting();
    const lab = await s.host();
    const { d, line, routeId } = await s.added('Office PC', lab);
    await s.until('the switch', () => line()?.state === 'off');
    expect(line()).toMatchObject({ on: false });
    expect(d.sync.offered()).toBe(true);
    d.signedInAs(null);
    expect(line()).toBeNull();
    expect(d.sync.offered()).toBe(false);
    expect(d.sync.account()).toMatchObject({ available: false, thisComputer: null, hosts: [] });
    expect(await d.sync.setSwitch(routeId, true, false)).toEqual({ ok: false, why: 'notSignedIn' });
    // A host whose program has none of it.
    const old = await startLocalHostLab({ directory: scratch() });
    cleanups.push(() => old.stop());
    const second = await s.added('Laptop', old);
    await s.settled(second.d.sync.look());
    expect(second.d.sync.offered()).toBe(true);
    expect(second.line()).toBeNull();
  });

  it('on for a host that is too old for it is asked once on a connection, however often the page is opened, and again after an update', async () => {
    const s = setting();
    const old = await startLocalHostLab({ directory: scratch() });
    cleanups.push(() => old.stop());
    const { d, line } = await s.added('Office PC', old, { throughSync: true });
    await s.until('the line', () => line()?.state === 'tooOld');
    const asked = () => old.received.flat().filter((frame) => frame.type === 'getRelayIdentity').length;
    const once = asked();
    for (let i = 0; i < 3; i += 1) { await s.settled(d.sync.look()); await s.pass(1_000); }
    expect(asked()).toBe(once);
    expect(line()).toMatchObject({ state: 'tooOld', on: true });
    old.dropConnection();
    await s.until('another connection to be asked', () => asked() > once);
  });

  it('turned off while sync is the only way that works asks first, and then ends it here, on the host and at the service', async () => {
    const s = setting();
    const lab = await s.host();
    const { d, routeId, on, loseSsh, line, record, view } = await s.added('Office PC', lab, { throughSync: true });
    await on();
    await loseSsh(lab);
    expect(await d.sync.setSwitch(routeId, false, false)).toEqual({ ok: false, why: 'confirm' });
    expect(view().ways?.inUse).toBe('sync');
    expect(await s.settled(d.sync.setSwitch(routeId, false, true))).toEqual({ ok: true, hostTold: true, serviceTold: true });
    expect(line()).toMatchObject({ state: 'off', on: false });
    expect(relayOf(record())).toEqual({ wanted: false });
    expect(s.world.service.enrolled.size).toBe(0);
    await s.until('the host to leave', () => s.world.room.sockets().every((one) => one.peer.auth !== 'host'));
    // And it stays that way.
    const before = s.contacts();
    await s.pass(20 * 60_000);
    expect(s.contacts()).toEqual(before);
  });

  it('says why it could not be turned on, leaves ssh as it is, and tries again when asked', async () => {
    const s = setting();
    const lab = await s.host();
    const { d, routeId, line, view, on } = await s.added('Office PC', lab);
    s.world.service.instead.push({ name: 'enroll', status: 409, body: { code: 'enrolledElsewhere' } });
    expect(await s.settled(d.sync.setSwitch(routeId, true, false))).toEqual({ ok: true });
    await s.until('the reason', () => line()?.state === 'turnOnFailed');
    expect(line()).toMatchObject({ on: true, reason: 'otherAccount' });
    expect(view()).toMatchObject({ status: { state: 'ready' }, ways: { inUse: 'ssh' } });
    expect(await list(lab)).toMatchObject({ devices: [] });
    await s.settled(d.sync.setSwitch(routeId, true, false));
    await on();
  });
});

describe('contacting nobody', () => {
  it('a desktop that is not signed in asks nothing of anybody, with a host that was linked too', async () => {
    const s = setting();
    const lab = await s.host();
    const first = await s.added('Office PC', lab, { throughSync: true });
    await first.on();
    await first.d.quit();
    const before = s.contacts();
    const tokens = first.d.tokens;

    const d = s.desk('Office PC', lab, { root: first.d.root, ssh: false, account: null });
    const { routeId, line, view } = s.route(d, first.routeId);
    d.hosts.retry(routeId);
    await s.settled(d.sync.look());
    await s.pass(20 * 60_000);
    expect(view()).toMatchObject({ status: { lastFailure: { code: 'cannotConnect' } }, ways: { inUse: null } });
    expect(line()).toMatchObject({ state: 'signedOut', on: null, devices: false });
    expect(await d.sync.join.askToJoin('0'.repeat(32))).toEqual({ ok: false, why: 'notSignedIn' });
    expect(await d.sync.setSwitch(routeId, true, false)).toEqual({ ok: false, why: 'notSignedIn' });
    expect(s.contacts()).toEqual(before);
    expect(d.tokens).toBe(0);
    expect(tokens).toBeGreaterThan(0);

    // Signed in again: used again, with nothing to press.
    d.signedInAs(ACCOUNT);
    await s.until('the host through sync', () => view().ways?.inUse === 'sync');
  });

  it('a service that answers a plain 404 is treated as not having it, and is asked again only when the page is opened much later', async () => {
    const s = setting();
    s.world.service.mode = 'absent';
    const lab = await s.host();
    const { d, line, routeId } = await s.added('Office PC', lab);
    expect(s.contacts()).toEqual({ service: ['list'], sockets: 0 });
    expect(d.sync.offered()).toBe(false);
    expect(d.sync.account()).toEqual({ available: false, thisComputer: null, hosts: [], join: null, link: null });
    expect(line()).toBeNull();
    expect(await s.settled(d.sync.setSwitch(routeId, true, false))).toEqual({ ok: false, why: 'notServed' });
    await s.settled(d.sync.look());
    expect(s.contacts().service).toEqual(['list']);
    s.world.service.mode = 'serves';
    await s.pass(SERVICE_ASK_AGAIN_MS);
    expect(s.contacts().service).toEqual(['list']);
    await s.settled(d.sync.look());
    expect(d.sync.offered()).toBe(true);
    expect(line()).toMatchObject({ state: 'off' });
  });

  it('a room that is not there ends the use of a host that was linked, and says so', async () => {
    const s = setting();
    const lab = await s.host();
    const { d, on, line, view } = await s.added('Office PC', lab, { throughSync: true });
    await on();
    s.world.service.mode = 'absent';
    s.world.room.refuseConnects(() => ({ status: 404 }));
    d.ssh = false;
    lab.dropConnection();
    await s.until('the service to be known', () => line()?.state === 'notServed');
    const before = s.contacts();
    await s.pass(10 * 60_000);
    expect(s.contacts()).toEqual(before);
    expect(view().status).toMatchObject({ lastFailure: { code: 'cannotConnect' } });
  });

  it('a room that is not there, found before the service was asked anything, is remembered like any plain 404', async () => {
    const s = setting();
    const lab = await s.host();
    const first = await s.added('Office PC', lab, { throughSync: true });
    await first.on();
    await first.d.quit();
    s.world.service.mode = 'absent';
    s.world.room.refuseConnects(() => ({ status: 404 }));
    // As after a restart with the page closed.
    const d = s.desk('Office PC', lab, { root: first.d.root, ssh: false });
    const { routeId, line } = s.route(d, first.routeId);
    d.hosts.retry(routeId);
    await s.until('the service to be known', () => line()?.state === 'notServed');
    const before = s.contacts();
    await s.settled(d.sync.look());
    expect(await s.settled(d.sync.setSwitch(routeId, true, false))).toEqual({ ok: false, why: 'notServed' });
    await s.pass(SERVICE_ASK_AGAIN_MS - 60_000);
    await s.settled(d.sync.look());
    expect(s.contacts()).toEqual(before);
    await s.pass(60_000);
    await s.settled(d.sync.look());
    expect(s.contacts()).toEqual({ ...before, service: [...before.service, 'list'] });
  });
});

describe('another computer', () => {
  it('is let in with a code made on one that has access, works with no ssh, and has the first one\'s sessions', async () => {
    const s = setting();
    const lab = await s.host();
    const first = await s.added('Office PC', lab, { throughSync: true });
    await first.on();
    const { sessionId } = await s.settled(first.d.hosts.createSession(first.routeId, { provider: 'claude-code' }));
    const second = await s.linked('Laptop', first);
    expect(second.view()).toMatchObject({ sshAlias: null, ways: { inUse: 'sync', ssh: null }, sync: { state: 'inUse' } });
    expect(relayOf(second.record())).toMatchObject({ wanted: true, link: { linkedBy: 'code', hostName: 'devbox' } });
    // The code is not kept anywhere once it was used.
    expect(readFileSync(join(second.d.root, 'remote-hosts-v2.json'), 'utf8')).not.toContain('nimbalyst-host:');
    await s.until('the first one to say who used the code', () => first.d.published.devices.at(-1)?.code?.state === 'used');
    expect(first.d.published.devices.at(-1)).toMatchObject({ code: { state: 'used', device: 'Laptop' }, devices: [{ name: 'Office PC' }, { name: 'Laptop', how: 'code', connected: true, thisComputer: false }] });

    // No folder yet: one is added, and then it is a host like any other.
    await s.settled(second.d.hosts.addFolder(second.routeId, { path: lab.projectDir }));
    await s.until('the folder', () => second.view().folders[0]?.projectId);
    expect((await s.settled(second.d.hosts.listSessions(second.routeId, second.view().folders[0].folderId))).sessions.map((one) => one.sessionKey)).toEqual([`host:${second.routeId}:${sessionId}`]);
    expect(await s.settled(second.d.hosts.submitPrompt(`host:${second.routeId}:${sessionId}`, { text: 'from the laptop' }))).toMatchObject({ ok: true });
    await s.until('the turn', () => lab.turns[0]?.outcome === 'completed');
    expect(second.d.logs.join('\n')).not.toMatch(/person-\d|nimbalyst-host:/);
  });

  it('asks to be let in, is allowed on the other one, and keeps the host only after a person compared the codes', async () => {
    const s = setting();
    const lab = await s.host();
    const first = await s.added('Office PC', lab, { throughSync: true });
    await first.on();
    const d = s.desk('Laptop', null, { ssh: false });
    const { hosts } = await s.settled(d.sync.look());
    expect(hosts).toMatchObject([{ name: expect.any(String), fingerprint: expect.any(String) }]);
    expect(await s.settled(d.sync.join.askToJoin(hosts[0].keyId))).toEqual({ ok: true });
    const waiting = await s.until('the code to compare', () => { const { join: view } = d.sync.account(); return view?.state === 'waiting' ? view : null; });
    await s.until('the request on the first one', () => first.d.published.joins.length > 0);
    const [request] = (await first.devices()).requests;
    expect(request).toMatchObject({ name: 'Laptop', kind: 'desktop', code: waiting.code });
    // Told once, however often the list is read.
    await first.devices();
    expect(first.d.published.joins).toEqual([{ routeId: first.routeId, label: 'devbox', device: 'Laptop', fingerprint: request.fingerprint }]);

    expect(await s.settled(first.d.sync.answerJoin(first.routeId, request.requestId, true))).toEqual({ ok: true, outcome: 'approved' });
    await s.until('the answer', () => d.sync.account().join?.state === 'allowed');
    expect(d.hosts.configured()).toEqual([]);
    const kept = d.sync.join.confirmJoin(true);
    expect(kept).toMatchObject({ ok: true, routeId: expect.any(String) });
    const second = s.route(d, (kept as { routeId: string }).routeId);
    await s.until('the host', () => second.view().ways?.inUse === 'sync');
    expect(relayOf(second.record())?.link?.linkedBy).toBe('approval');
    expect(d.sync.account()).toMatchObject({ join: null, hosts: [] });
    expect(await s.settled(first.d.sync.answerJoin(first.routeId, 'another', true))).toEqual({ ok: false, why: 'requestGone' });
  });

  it('that is told no hears it, and one whose person says the codes differ keeps nothing', async () => {
    const s = setting();
    const lab = await s.host();
    const first = await s.added('Office PC', lab, { throughSync: true });
    await first.on();
    const ask = async (name: string, allow: boolean) => {
      const d = s.desk(name, null, { ssh: false });
      const { hosts } = await s.settled(d.sync.look());
      await s.settled(d.sync.join.askToJoin(hosts[0].keyId));
      await s.until('the code to compare', () => d.sync.account().join?.state === 'waiting');
      const request = await s.until('the request', () => first.d.published.devices.at(-1)?.requests[0]);
      await s.settled(first.d.sync.answerJoin(first.routeId, request.requestId, allow));
      return d;
    };
    const denied = await ask('Laptop', false);
    await s.until('the no', () => denied.sync.account().join?.state === 'ended');
    expect(denied.sync.account().join).toMatchObject({ state: 'ended', why: 'denied' });
    expect(denied.hosts.configured()).toEqual([]);

    const differs = await ask('Tablet', true);
    await s.until('the yes', () => differs.sync.account().join?.state === 'allowed');
    expect(differs.sync.join.confirmJoin(false)).toEqual({ ok: true });
    expect(differs.hosts.configured()).toEqual([]);
    expect(differs.sync.account().join).toBeNull();
  });

  it('is let in with a code from the host\'s terminal once somebody there says yes', async () => {
    const s = setting();
    const lab = await s.host();
    const { code, shown, answer } = await s.terminal(lab);
    const d = s.desk('Laptop', null, { ssh: false });
    expect(d.sync.join.readCode(code)).toMatchObject({ ok: true, kind: 'terminal', fingerprint: expect.any(String) });
    expect(s.contacts().service).toEqual([]);
    expect(await s.settled(d.sync.join.link(code))).toEqual({ ok: true });
    const view = await s.until('the question in the terminal', () => { const { link } = d.sync.account(); return link?.state === 'answerInTerminal' && shown.length > 0 ? link : null; });
    // Both ends name the same computer.
    expect(shown.at(-1)).toMatchObject({ type: 'linkRequest', name: view.thisComputer.name, fingerprint: view.thisComputer.fingerprint });
    await answer(true);
    await s.until('the host', () => d.sync.account().link?.state === 'linked');
    const one = s.route(d, d.hosts.configured()[0].hostKey);
    await s.until('the connection', () => one.view().ways?.inUse === 'sync');
    expect(relayOf(one.record())?.link?.linkedBy).toBe('terminal');
    expect(s.world.service.requests.find((request) => request.name === 'enroll')?.body).toMatchObject({ enrolledByDevice: 'laptop' });
  });

  it('waits up to 20 seconds for the host of a terminal code to appear, and stops at once when a person cancels', async () => {
    const s = setting();
    const lab = await s.host();
    const { code, stop } = await s.terminal(lab);
    stop();
    await s.pass(5_000);
    const d = s.desk('Laptop', null, { ssh: false });
    await s.settled(d.sync.join.link(code));
    const from = s.clock.now();
    expect(d.sync.account().link).toMatchObject({ state: 'waitingForHost', endsAt: expect.any(Number) });
    await s.until('the end of the wait', () => d.sync.account().link?.state === 'ended');
    expect(d.sync.account().link).toMatchObject({ why: 'notConnected' });
    expect(HOST_APPEARS_MS).toBe(20_000);
    expect(s.clock.now() - from).toBeLessThan(HOST_APPEARS_MS + 2_000);

    await s.settled(d.sync.join.link(code));
    d.sync.join.cancelLink();
    expect(d.sync.account().link).toBeNull();
    await s.pass(60_000);
    expect(d.hosts.configured()).toEqual([]);
    expect(s.world.room.sockets()).toEqual([]);
  });

  it('pastes a code that names another server, or half of one: refused with no request made', async () => {
    const s = setting();
    const d = s.desk('Laptop', null, { ssh: false });
    const code = encodeRelayCode({
      kind: 'invite', origin: 'https://sync.example.com', roomPath: '/sync/org:o:user:u:relay', hostId: 'h', hostName: 'lab-mini', noiseKey: RelayKeyPair.generate().publicKey, keyId: '0'.repeat(32), token: Buffer.alloc(RELAY_CODE_TOKEN_BYTES, 1),
    });
    expect(d.sync.join.readCode(code)).toEqual({ ok: false, why: 'otherServer', server: 'sync.example.com' });
    expect(d.sync.join.readCode(code.slice(0, -8))).toEqual({ ok: false, why: 'incomplete' });
    expect(await s.settled(d.sync.join.link(code))).toMatchObject({ ok: false });
    await s.pass(60_000);
    expect(s.world.service.requests).toEqual([]);
    expect(s.contacts().sockets).toBe(0);
    expect(d.tokens).toBe(0);
    expect(d.sync.account().link).toBeNull();
  });
});

describe('the list of devices', () => {
  it('a computer another device removed stays removed across a restart with ssh working, says who did it, and comes back only by the switch', async () => {
    const s = setting();
    const lab = await s.host();
    const first = await s.added('Office PC', lab, { throughSync: true });
    await first.on();
    const second = await s.linked('Laptop', first);
    const own = (await second.devices()).devices.find((device) => device.name === 'Office PC')!;
    expect(await s.settled(second.d.sync.removeDevice(second.routeId, own, false))).toEqual({ ok: true, removed: true, device: 'Office PC', fingerprint: expect.any(String) });
    await s.until('the first one to know', () => first.line()?.state === 'removed');
    const who = { by: 'Laptop', byFingerprint: (await second.devices()).devices.find((device) => device.name === 'Laptop')!.fingerprint };
    expect(first.line()).toMatchObject({ on: false, devices: false, removed: who });
    expect(first.view()).toMatchObject({ status: { state: 'ready' }, ways: { inUse: 'ssh' } });

    await first.d.quit();
    const d = s.desk('Office PC', lab, { root: first.d.root });
    const again = s.route(d, first.routeId);
    await s.settled(d.sync.look());
    d.hosts.retry(first.routeId);
    await s.until('the host over ssh', () => again.view().status.state === 'ready');
    d.signedInAs(null);
    d.signedInAs(ACCOUNT);
    await s.settled(d.sync.look());
    await s.pass(10 * 60_000);
    expect(again.line()).toMatchObject({ state: 'removed', on: false, removed: who });
    expect((await list(lab)).devices.map((device) => device.name)).toEqual(['Laptop']);

    // Nor does it try sync when ssh fails: no socket, and nothing said to the host.
    const before = s.contacts();
    d.ssh = false;
    lab.dropConnection();
    await s.until('ssh to be gone', () => again.view().status.state !== 'ready');
    await s.pass(10 * 60_000);
    expect(s.contacts()).toEqual(before);
    expect(again.line()).toMatchObject({ state: 'removed', on: false });
    d.ssh = true;
    d.hosts.retry(first.routeId);
    await s.until('the host over ssh again', () => again.view().status.state === 'ready');

    expect(await s.settled(d.sync.setSwitch(first.routeId, true, false))).toEqual({ ok: true });
    await again.on();
    expect((await list(lab)).devices.map((device) => [device.name, device.how])).toEqual([['Laptop', 'code'], ['Office PC', 'ssh']]);
    expect(relayOf(again.record())).not.toHaveProperty('removed');
  });

  it('a computer that was away when it was removed learns it when it connects over sync, and may ask to join', async () => {
    const s = setting();
    const lab = await s.host();
    const first = await s.added('Office PC', lab, { throughSync: true });
    await first.on();
    const second = await s.linked('Laptop', first);
    await second.d.quit();
    const gone = (await first.devices()).devices.find((device) => device.name === 'Laptop')!;
    await s.settled(first.d.sync.removeDevice(first.routeId, gone, false));

    const d = s.desk('Laptop', null, { root: second.d.root, ssh: false });
    const again = s.route(d, second.routeId);
    await s.settled(d.sync.look());
    d.hosts.retry(second.routeId);
    await s.until('the reason', () => again.line()?.state === 'removed');
    expect(again.line()).toMatchObject({ on: null, canAskToJoin: true, keyId: expect.any(String) });
    expect(again.view().status).toMatchObject({ lastFailure: { message: 'devbox no longer allows this computer.' } });
    const before = s.world.room.log.length;
    await s.pass(20 * 60_000);
    expect(s.world.room.log.length).toBe(before);
  });

  it('asks before a removal that would leave nobody on a host ssh does not reach, and before no other', async () => {
    const s = setting();
    const lab = await s.host();
    const first = await s.added('Office PC', lab, { throughSync: true });
    await first.on();
    const [only] = (await first.devices()).devices;
    // ssh works: the host can always be turned on again.
    expect((await first.devices()).asksBeforeRemoving).toBe(false);
    const second = await s.linked('Laptop', first);
    await first.loseSsh(lab);
    await s.until('the list', () => first.line()?.devices);
    const [, laptop] = (await first.devices()).devices;
    expect((await first.devices()).asksBeforeRemoving).toBe(false);
    expect(await s.settled(first.d.sync.removeDevice(first.routeId, laptop, false))).toEqual({ ok: true, removed: true, device: 'Laptop', fingerprint: laptop.fingerprint });
    await s.until('the second one to know', () => second.line()?.state === 'removed');
    expect((await first.devices()).asksBeforeRemoving).toBe(true);
    expect(await s.settled(first.d.sync.removeDevice(first.routeId, only, false))).toEqual({ ok: false, why: 'confirm' });
    expect((await list(lab)).devices).toHaveLength(1);
    expect(await s.settled(first.d.sync.removeDevice(first.routeId, only, true))).toEqual({ ok: true, removed: true, device: 'Office PC', fingerprint: expect.any(String) });
    expect((await list(lab)).devices).toEqual([]);
    // From here, with ssh configured: off, and not "removed by another device".
    expect(first.line()).toMatchObject({ state: 'off', on: false });
  });

  it('tells a computer who added or removed another one, and not what it did itself', async () => {
    const s = setting();
    const lab = await s.host();
    const first = await s.added('Office PC', lab, { throughSync: true });
    await first.on();
    const second = await s.linked('Laptop', first);
    const third = await s.linked('Tablet', first);
    await s.until('the second one to be told', () => second.d.published.notices.length > 0);
    const { devices } = await second.devices();
    const [laptop, tablet] = ['Laptop', 'Tablet'].map((name) => devices.find((device) => device.name === name)!);
    expect(laptop.fingerprint).not.toBe(tablet.fingerprint);
    // A code made over ssh was made by nobody on the list.
    expect(second.d.published.notices).toEqual([{ routeId: second.routeId, label: 'devbox', what: 'added', device: 'Tablet', fingerprint: tablet.fingerprint }]);
    await s.settled(second.d.sync.removeDevice(second.routeId, tablet, false));
    await s.until('the first one to be told', () => first.d.published.notices.length > 0);
    expect(first.d.published.notices).toEqual([{ routeId: first.routeId, label: 'devbox', what: 'removed', device: 'Tablet', fingerprint: tablet.fingerprint, by: 'Laptop', byFingerprint: laptop.fingerprint }]);
    expect(second.d.published.notices).toHaveLength(1);
    await s.until('the removed one to know', () => third.line()?.state === 'removed');
    expect((await first.devices()).changes?.[0]).toMatchObject({ what: 'removed', device: 'Tablet', fingerprint: tablet.fingerprint, by: 'Laptop', byFingerprint: laptop.fingerprint });
  });
});

describe('a one-time code', () => {
  it('that is cancelled is good for nothing, and cancelling one that a device just used says which', async () => {
    const s = setting();
    const lab = await s.host();
    const first = await s.added('Office PC', lab, { throughSync: true });
    await first.on();
    const make = async () => {
      const made = await s.settled(first.d.sync.createCode(first.routeId));
      if (!made.ok || made.devices.code?.state !== 'shown') throw new Error('no code');
      return made.devices.code.code;
    };
    const code = await make();
    expect(await s.settled(first.d.sync.cancelCode(first.routeId))).toEqual({ ok: true, outcome: 'cancelled' });
    expect(first.d.published.devices.at(-1)?.code).toBeNull();
    const d = s.desk('Laptop', null, { ssh: false });
    await s.settled(d.sync.join.link(code));
    await s.until('the refusal', () => d.sync.account().link?.state === 'ended');
    expect(d.sync.account().link).toMatchObject({ why: 'codeRefused' });

    // Used while the first one hears nothing of it: `cancelled: false`, and the list says by whom.
    const used = await make();
    lab.pairs.at(-1)!.faults.dropNext('toClient', (frame) => (frame as { type: string }).type === 'devicesChanged');
    await s.settled(d.sync.join.link(used));
    await s.until('the second one', () => d.sync.account().link?.state === 'linked');
    expect(first.d.published.devices.at(-1)?.code?.state).toBe('shown');
    const from = lab.received.at(-1)!.length;
    expect(await s.settled(first.d.sync.cancelCode(first.routeId))).toEqual({ ok: true, outcome: 'used', device: 'Laptop', fingerprint: expect.any(String) });
    expect(lab.received.at(-1)!.slice(from).map((frame) => frame.type)).toEqual(['cancelInvite', 'getRelayIdentity', 'listDevices']);
  });

  it('that was used by a computer whose name has nothing to show was used, and says by which', async () => {
    const s = setting();
    const lab = await s.host();
    const first = await s.added('Office PC', lab, { throughSync: true });
    await first.on();
    const second = await s.linked('\u0007\u200b', first);
    const [, joined] = (await list(lab)).devices;
    expect(joined).toMatchObject({ name: '', fingerprint: expect.any(String) });
    await s.until('the first one to say who used the code', () => first.d.published.devices.at(-1)?.code?.state === 'used');
    expect(first.d.published.devices.at(-1)?.code).toEqual({ state: 'used', device: '', fingerprint: joined.fingerprint });
    expect(second.line()?.state).toBe('inUse');
  });

  it('ends after five minutes, and one made over ssh cannot be cancelled through sync, which is said', async () => {
    const s = setting();
    const lab = await s.host();
    const first = await s.added('Office PC', lab, { throughSync: true });
    await first.on();
    await s.settled(first.d.sync.createCode(first.routeId));
    await first.loseSsh(lab);
    await s.until('the list', () => first.line()?.devices);
    expect(await s.settled(first.d.sync.cancelCode(first.routeId))).toEqual({ ok: true, outcome: 'stillGood', endsAt: expect.any(Number) });
    await s.pass(5 * 60_000);
    expect((await first.devices()).code).toEqual({ state: 'expired' });
    expect(await s.settled(first.d.sync.cancelCode(first.routeId))).toEqual({ ok: true, outcome: 'none' });
  });
});

describe('more than one computer answering as the host', () => {
  it('a newer socket that does not answer is passed over for the one that does', async () => {
    const s = setting();
    const lab = await s.host();
    const first = await s.added('Office PC', lab, { throughSync: true });
    await first.on();
    const [real] = s.world.room.sockets();
    s.world.room.socketFor({ auth: 'host', hostId: real.peer.device, keyId: real.peer.keyId!, noiseKey: real.peer.noiseKey! })(
      { url: real.url.replace(/endpoint=[0-9a-f]+/, `endpoint=${'ab'.repeat(16)}`), headers: real.headers }, { open() {}, text() {}, binary() {}, pong() {}, close() {} } as never);
    const stale = await s.until('the second socket', () => s.world.room.sockets().find((one) => one.endpoint === 'ab'.repeat(16)));
    stale.strand();
    await first.loseSsh(lab);
    expect(s.world.room.log.filter((frame) => frame.kind === 1).map((frame) => frame.to)).toEqual([stale.endpoint, real.endpoint]);
    await s.until('the line', () => first.line()?.devices);
    expect(first.line()?.state).toBe('inUse');
  });

  it('two machines with one host\'s files: the one this computer knew is used, and the card says there are two', async () => {
    const s = setting();
    const lab = await s.host();
    const first = await s.added('Office PC', lab, { throughSync: true });
    await first.on();
    const { sessionKey } = await s.settled(first.d.hosts.createSession(first.routeId, { provider: 'claude-code' }));
    const copy = await s.host(lab);
    await s.until('both in the room', () => s.world.room.sockets().length === 2);
    await first.loseSsh(lab);
    expect(first.line()).toMatchObject({ state: 'duplicated', kept: true });
    await s.settled(first.d.hosts.submitPrompt(sessionKey, { text: 'which one' }));
    await s.until('the turn', () => lab.turns.length === 1);
    expect(copy.turns).toEqual([]);

    // Neither is the one it knew: nothing is sent to either, and the card says so.
    await first.d.quit();
    await s.settled(Promise.all([lab.stop(false), copy.stop(false)]));
    const both = [await s.host(lab), await s.host(copy)];
    await s.until('both in the room', () => s.world.room.sockets().filter((one) => one.peer.auth === 'host').length === 2);
    const d = s.desk('Office PC', null, { root: first.d.root, ssh: false });
    d.sshRefused = true;
    const again = s.route(d, first.routeId);
    d.hosts.retry(first.routeId);
    await s.until('the refusal', () => again.line()?.state === 'duplicated');
    expect(again.line()).toMatchObject({ kept: false, devices: false });
    // It stopped trying, so its socket does not stay.
    await s.pass(SOCKET_LINGER_MS);
    expect(again.view().status.state).toBe('unreachable');
    expect(s.world.room.sockets().filter((one) => one.peer.auth === 'user')).toEqual([]);
    void d.hosts.submitPrompt(sessionKey, { text: 'to neither' }).catch(() => {});
    await s.pass(60_000);
    expect(both.flatMap((one) => one.turns)).toEqual([]);
  });
});

describe('a host that is removed from this computer', () => {
  it('while it is used through sync: its connection ends, nothing typed for it is sent, and the host and the account are left as they are', async () => {
    const s = setting();
    const lab = await s.host();
    const first = await s.added('Office PC', lab, { throughSync: true });
    await first.on();
    const { sessionKey } = await s.settled(first.d.hosts.createSession(first.routeId, { provider: 'claude-code' }));
    await first.loseSsh(lab);
    // The host is gone from the room, and a prompt waits.
    s.world.room.sockets().find((one) => one.peer.auth === 'host')!.strand();
    void first.d.hosts.submitPrompt(sessionKey, { text: 'never', promptId: 'p-never' }).catch(() => {});
    await s.pass(1_000);
    expect(first.d.hosts.outbox(first.routeId)).toHaveLength(1);
    const { service } = s.contacts();
    await s.settled(first.d.hosts.remove(first.routeId));
    await s.pass(20 * 60_000);
    expect(first.d.hosts.configured()).toEqual([]);
    expect(s.world.room.sockets().every((one) => one.peer.auth === 'host')).toBe(true);
    expect(s.contacts().service).toEqual(service);
    expect((await list(lab)).devices).toHaveLength(1);

    // The next start, with the account signed in and the page open.
    await first.d.quit();
    const d = s.desk('Office PC', lab, { root: first.d.root });
    d.hosts.startAtLaunch();
    await s.settled(d.sync.look());
    await s.pass(60_000);
    expect(lab.turns).toEqual([]);
    const [listed] = d.sync.account().hosts;
    // Back without ssh is the same as for any computer: somebody with access says yes.
    await s.settled(d.sync.join.askToJoin(listed.keyId));
    await s.until('the wait for a yes', () => d.sync.account().join?.state === 'waiting');
  });
});

describe('what the card says when something is in the way', () => {
  /** Office PC with ssh and Laptop without, both on one host. */
  async function two() {
    const s = setting();
    const lab = await s.host();
    const first = await s.added('Office PC', lab, { throughSync: true });
    await first.on();
    const second = await s.linked('Laptop', first);
    return { s, lab, first, second };
  }
  const users = (s: ReturnType<typeof setting>) => s.world.room.sockets().filter((one) => one.peer.auth === 'user').length;

  it('signed out while it was in use: the connection and the socket end, and nothing is asked until somebody signs in', async () => {
    const { s, second } = await two();
    second.d.signedInAs(null);
    expect(second.d.timers()).toBe(0);
    // Long before a socket nobody uses is closed.
    await s.pass(1_000);
    expect(users(s)).toBe(0);
    expect(second.line()).toMatchObject({ state: 'signedOut', on: null });
    const before = s.contacts();
    await s.settled(second.d.sync.look());
    second.d.hosts.retry(second.routeId);
    await s.pass(20 * 60_000);
    expect(s.contacts()).toEqual(before);
    expect(second.view().status).toMatchObject({ lastFailure: { message: 'Sign in to reach devbox.' } });

    // Another account is not the one it was linked with.
    second.d.signedInAs({ orgId: 'o2', userId: asPersonalMemberId('u2') });
    expect(second.line()).toMatchObject({ state: 'otherAccount', on: null });
    await s.pass(60_000);
    expect(users(s)).toBe(0);
    second.d.signedInAs(ACCOUNT);
    await s.until('the host again', () => second.view().ways?.inUse === 'sync');
  });

  it('closed while it was in use with a code on screen: the socket ends at once and no timer is left', async () => {
    const { s, second } = await two();
    await s.settled(second.d.sync.createCode(second.routeId));
    expect(second.d.timers()).toBeGreaterThan(0);
    second.d.sync.close();
    expect(second.d.timers()).toBe(0);
    await s.pass(1_000);
    expect(users(s)).toBe(0);
  });

  /** Office PC after a restart, with ssh not working and the host switched off. What it asked for since. */
  async function away(more: { sshRefused?: boolean } = {}) {
    const s = setting();
    const lab = await s.host();
    const first = await s.added('Office PC', lab, { throughSync: true });
    await first.on();
    await first.d.quit();
    await s.settled(lab.stop(false));
    const from = s.contacts();
    const d = s.desk('Office PC', null, { root: first.d.root, ssh: false });
    d.sshRefused = more.sshRefused ?? false;
    const one = s.route(d, first.routeId);
    d.hosts.retry(first.routeId);
    const asked = () => ({ service: s.contacts().service.slice(from.service.length), sockets: s.contacts().sockets - from.sockets, tokens: d.tokens, open: users(s) });
    /** It is switched on again: how long until it is used, by the test's clock. */
    const back = async () => {
      const host = await s.host(lab);
      await s.until('it to be in the room', () => s.world.room.sockets().some((socket) => socket.peer.auth === 'host'));
      const at = s.clock.now();
      await s.until('it to be used', () => one.view().status.state === 'ready');
      expect(one.view().ways?.inUse).toBe('sync');
      return { after: s.clock.now() - at, host };
    };
    return { ...one, s, d, lab, asked, back };
  }
  /** One token to open the socket and one to ask for the list; an open socket needs no other. */
  const ONCE = { service: ['list'], sockets: 1, tokens: 2, open: 1 };

  it('a host that is away costs one socket and one look at the account however often it is tried, and is used as soon as it is back', async () => {
    const { s, d, asked, back } = await away();
    await s.pass(10 * 60_000);
    expect(d.sshTries).toBeGreaterThan(10);
    expect(asked()).toEqual(ONCE);
    // The next try by itself is up to a minute off.
    const { after, host } = await back();
    expect(after).toBeLessThan(2_000);
    expect(asked()).toEqual(ONCE);
    // Another absence is asked about once more.
    await s.settled(host.stop(false));
    await s.pass(10 * 60_000);
    expect(asked()).toEqual({ ...ONCE, service: ['list', 'list'], tokens: 3 });
  });

  it('the same while ssh waits for a person: an hour of tries through sync asks for nothing more', async () => {
    const { s, d, asked, back } = await away({ sshRefused: true });
    await s.pass(60 * 60_000);
    expect(d.sshTries).toBe(1);
    expect(asked()).toEqual(ONCE);
    expect((await back()).after).toBeLessThan(2_000);
  });

  it('a host the client gave up on is used when it appears, with nobody pressing Retry', async () => {
    const { s, view, asked, back } = await away();
    await s.pass(45 * 60_000);
    expect(view().status.state).toBe('unreachable');
    expect(asked()).toEqual(ONCE);
    expect((await back()).after).toBeLessThan(2_000);
  });

  it('while a host is away, signing out, turning sync off or closing ends the socket and leaves no timer', async () => {
    for (const end of ['signOut', 'close', 'switchOff'] as const) {
      const { s, d, routeId } = await away();
      await s.pass(2 * 60_000);
      expect(users(s)).toBe(1);
      if (end === 'signOut') d.signedInAs(null); else if (end === 'close') d.sync.close(); else await s.settled(d.sync.setSwitch(routeId, false, true));
      if (end !== 'switchOff') expect([end, d.timers()]).toEqual([end, 0]);
      await s.pass(end === 'switchOff' ? SOCKET_LINGER_MS + 1_000 : 1_000);
      expect([end, users(s), d.timers()]).toEqual([end, 0, 0]);
    }
  });

  it('a host that says this version does not fit is not waited for on an open socket', async () => {
    const { s, view, line, lab } = await away({ sshRefused: true });
    other.version = true;
    cleanups.push(() => { other.version = false; });
    await s.host(lab);
    await s.until('the refusal', () => view().ways?.sync.failure?.refusal === 'unsupported');
    expect(line()?.state).toBe('notAnswering');
    expect(users(s)).toBe(1);
    await s.pass(SOCKET_LINGER_MS + 1_000);
    expect(view().status.state).toBe('unreachable');
    expect(users(s)).toBe(0);
  });

  it('the socket is kept by an attempt that is out and by a pipe that is open, not by one given up or a pipe closed here', async () => {
    const s = setting();
    const lab = await s.host();
    const { d, on, record } = await s.added('Office PC', lab, { throughSync: true });
    await on();
    const route = d.sync.port.routeFor(record(), { hello: hostClientHello({ client: { name: 'desktop-test', version: '0', instanceId: 'other' }, accepts: ['devices.v1'] }) as never, storedBootId: () => null, onWake: () => {} })!;
    const user = () => users(s);
    // The first ends after the second began, and takes nothing from it.
    const abort = new AbortController();
    const given = route.connect(abort.signal).then(() => 'open', () => 'ended');
    abort.abort();
    const next = route.connect();
    expect(await s.settled(given)).toBe('ended');
    const pipe = await s.settled(next);
    await s.pass(SOCKET_LINGER_MS * 2);
    expect([pipe.closed, user()]).toEqual([false, 1]);
    pipe.close();
    await s.pass(SOCKET_LINGER_MS - 5_000);
    expect(user()).toBe(1);
    await s.pass(6_000);
    expect(user()).toBe(0);

    const last = new AbortController();
    const alone = route.connect(last.signal).then(() => 'open', () => 'ended');
    await s.until('its socket', () => user() === 1);
    last.abort();
    expect(await s.settled(alone)).toBe('ended');
    await s.pass(SOCKET_LINGER_MS + 1_000);
    expect(user()).toBe(0);

    // The host left: it can come back, so this one stays.
    const dropped = await s.settled(route.connect());
    s.world.room.sockets().find((one) => one.peer.auth === 'host')!.close(1001);
    await s.pass(SOCKET_LINGER_MS * 2);
    expect([dropped.closed, user()]).toEqual([true, 1]);
    route.idle!();
    await s.pass(SOCKET_LINGER_MS + 1_000);
    expect(user()).toBe(0);
  });

  it('turned off from one computer: both say so, neither goes on trying, and the one with no ssh still has its folders', async () => {
    const { s, lab, first, second } = await two();
    await s.settled(second.d.hosts.addFolder(second.routeId, { path: lab.projectDir }));
    expect(await s.settled(second.d.sync.setSwitch(second.routeId, false, true))).toMatchObject({ ok: true, hostTold: true, serviceTold: true });
    expect(second.line()).toMatchObject({ state: 'offOnHost', on: null, asksBeforeOff: false });
    expect(relayOf(second.record())).toMatchObject({ wanted: false, link: { hostName: 'devbox' } });
    expect(second.view().folders).toHaveLength(1);
    // The other one learns it from the host when it next asks.
    await s.settled(first.d.sync.look());
    await s.until('the line', () => first.line()?.state === 'offOnHost');
    expect(first.line()).toMatchObject({ on: false });
    const before = s.contacts();
    second.d.hosts.retry(second.routeId);
    await s.pass(20 * 60_000);
    expect(s.contacts()).toEqual(before);
    expect(users(s)).toBe(0);
    // It has no ssh, so the switch cannot bring it back.
    expect(await s.settled(second.d.sync.setSwitch(second.routeId, true, false))).toEqual({ ok: false, why: 'needsSsh' });
    expect(await s.settled(first.d.sync.setSwitch(first.routeId, true, false))).toEqual({ ok: true });
    await first.on();
  });

  it('taken out of the account while a computer without ssh uses it: that is told from a host that is only away', async () => {
    const { s, lab, second } = await two();
    const host = s.world.room.sockets().find((one) => one.peer.auth === 'host')!;
    host.close(1001);
    await s.until('the drop', () => second.view().status.state !== 'ready');
    await s.until('it to be back', () => second.view().status.state === 'ready');
    await askRelay(lab.host.relay!, { type: 'setRelay', on: false });
    // Off on the host alone looks like a host that is away: the account still has it.
    await s.pass(3 * 60_000);
    expect(second.line()?.state).toBe('notAnswering');
    s.world.service.enrolled.clear();
    // It was asked about once when it went away, and is again when the page is opened.
    const { service } = s.contacts();
    await s.pass(20 * 60_000);
    expect(s.contacts().service).toEqual(service);
    expect(second.line()?.state).toBe('notAnswering');
    await s.settled(second.d.sync.look());
    expect(second.line()?.state).toBe('offOnHost');
    expect(second.line()).toMatchObject({ on: null });
  });

  it('another copy took the host\'s place, or its files cannot be used: over ssh the card gives the reason, and ssh is not affected', async () => {
    const { s, lab, first, second } = await two();
    await second.d.quit();
    s.world.room.sockets().find((one) => one.peer.auth === 'host')!.close(4001);
    await s.pass(1_000);
    await s.settled(first.d.sync.look());
    await s.until('the line', () => first.line()?.state === 'replacedByCopy');
    expect(first.view()).toMatchObject({ status: { state: 'ready' }, ways: { inUse: 'ssh' } });

    await first.d.quit();
    await s.settled(lab.stop(false));
    chmodSync(join(lab.directory, 'state', 'relay-devices.json'), 0o644);
    const broken = await s.host(lab);
    const d = s.desk('Office PC', broken, { root: first.d.root });
    const again = s.route(d, first.routeId);
    d.hosts.retry(first.routeId);
    await s.until('the line', () => again.line()?.state === 'cannotBeUsed');
    // The switch stays on it, so that it can be turned off.
    expect(again.line()?.on).toBe(true);
    expect(again.line()?.quote).toMatch(/relay-devices\.json/);
    expect(again.line()?.quote).not.toMatch(/^The relay is not used/);
    expect(again.view()).toMatchObject({ status: { state: 'ready' }, ways: { inUse: 'ssh' } });
    // Not taken for a removal: it is on again once the file is mended.
    expect(relayOf(again.record())).toMatchObject({ wanted: true });
  });

  it('this computer\'s own key cannot be read: it says so, uses ssh, and leaves the file', async () => {
    const { s, lab, first } = await two();
    await first.d.quit();
    const file = join(first.d.root, DEVICE_KEY_FILE);
    writeFileSync(file, 'broken');
    const d = s.desk('Office PC', lab, { root: first.d.root, ssh: false });
    const again = s.route(d, first.routeId);
    d.hosts.retry(first.routeId);
    await s.pass(60_000);
    expect(again.line()).toMatchObject({ state: 'keyProblem', on: false });
    d.ssh = true;
    await s.until('ssh', () => again.view().status.state === 'ready');
    expect(readFileSync(file, 'utf8')).toBe('broken');
    expect((await list(lab)).devices).toHaveLength(2);
  });
});
