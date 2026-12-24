// @vitest-environment node
/**
 * A real host process, the real room in a local workerd, and a real client:
 * enrolled from its own socket, invited to, approved for, linked from its
 * terminal, and removed from.
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { relayRoomPath, type HostCreateInviteResult, type HostCreateSessionResult, type HostListDevicesResult, type HostRelayIdentity } from '@nimbalyst/collab-protocol';
import { decodeRelayCode, type RelayTerminalCode } from '@nimbalyst/runtime/sync/hostSession/relay/code';
import { attemptRelayPipe } from '@nimbalyst/runtime/sync/hostSession/relay/connect';
import { askToJoin, joinCodeOf } from '@nimbalyst/runtime/sync/hostSession/relay/join';
import { RelayKeyPair, encodeRelayPublicKey, relayFingerprint } from '@nimbalyst/runtime/sync/hostSession/relay/keys';
import { Api, type Account } from '../../../personal-sync/src/__tests__/hostKeys';
import { Lab } from '../../../personal-sync/src/__tests__/lab';
import { connectLocalSocket } from '../serve/localSocket.js';
import { buildHostPrograms, createMachine, rawClient, startDesktop, until, type HostPrograms, type Machine, type Program, type RawClient } from './relayHostLab';

let lab: Lab;
let programs: HostPrograms;
const cleanups: Array<() => unknown> = [];
beforeAll(async () => { [lab, programs] = await Promise.all([Lab.start(), buildHostPrograms()]); }, 60_000);
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  await lab?.stop();
  programs?.dispose();
}, 30_000);

let people = 0;
const newAccount = (): Account => ({ orgId: `org-${++people}`, userId: `u-${people}` });

function machine(from: Pick<HostPrograms, 'command' | 'labHost'> = programs): Machine {
  const made = createMachine(from, lab.url);
  cleanups.push(() => made.dispose());
  return made;
}

let keys = 0x20;
function desktopOf(account: Account, name = 'Desk') {
  const desktop = startDesktop({ origin: lab.url, roomPath: relayRoomPath(account.orgId, account.userId), bearer: Api.bearer(account), identity: RelayKeyPair.fromPrivate(Buffer.alloc(32, ++keys)), name });
  cleanups.push(() => desktop.relay.stop());
  return desktop;
}

/** What the service's `enroll` is sent: the host's own answer, unchanged. */
const enrollBody = (host: HostRelayIdentity) => ({
  hostId: host.hostId, name: host.hostName, signingPublicKey: host.signingPublicKey, noisePublicKey: host.noisePublicKey, bindingSignature: host.bindingSignature,
});

/** What the desktop that set the host up does over ssh, with its own key. */
async function setUpOver(local: RawClient, account: Account, desktop: ReturnType<typeof desktopOf>) {
  const host = await local.request<HostRelayIdentity>({ type: 'getRelayIdentity' });
  const enrolled = await new Api(lab).call('enroll', { bearer: Api.bearer(account), body: enrollBody(host) });
  expect(enrolled).toMatchObject({ status: 200, body: { keyId: host.keyId } });
  await local.request({ type: 'addDevice', key: encodeRelayPublicKey(desktop.identity.publicKey), name: desktop.name, kind: 'desktop' });
  await local.request({ type: 'setRelay', on: true, origin: lab.url });
  return host;
}

it('a host set up from its own socket is reached through the relay, and runs a prompt there', async () => {
  const account = newAccount();
  const box = machine();
  const process = await box.startLabHost();
  const local = await box.local();
  const desktop = desktopOf(account);
  const host = await setUpOver(local, account, desktop);

  const client = desktop.clientOf(host);
  cleanups.push(() => client.close());
  client.start();
  await client.whenReady();
  expect(client.hostFeatures()?.capabilities).toEqual(expect.arrayContaining(['transcript.v1', 'relay.v1', 'devices.v1']));
  const { projectId } = await client.request<{ projectId: string }>({ type: 'registerProject', requestId: randomUUID(), path: box.projectDir });
  const { sessionId } = await client.createSession({ projectId, provider: 'claude-code', initialPrompt: { text: 'one' } }) as HostCreateSessionResult;
  client.openSession(sessionId);
  const rows = () => client.range(sessionId)?.rows.map((row) => row.content);
  await until(() => expect(rows()).toEqual(['one: working', 'one: done']));
  await client.submitPrompt({ sessionId, text: 'two' });
  await until(() => expect(rows()).toEqual(['one: working', 'one: done', 'two: working', 'two: done']));

  // A clean stop: nothing of the relay keeps the process.
  process.signal('SIGTERM');
  expect(await process.exit(5_000)).toBe(0);
});

type Desktop = ReturnType<typeof desktopOf>;

/** What a desktop has when it starts a handshake with this host, once the room lists it. */
async function facing(desktop: Desktop, keyId: string) {
  const link = await desktop.relay.ready();
  const peer = await until(() => {
    const found = link.peers().find((one) => one.keyId === keyId);
    if (!found) throw new Error('The host is not in the room.');
    return found;
  });
  return { link, peer, device: desktop.relay.device, clock: desktop.relay.clock, identity: desktop.identity, name: desktop.name, kind: 'desktop' as const };
}
const present = async (desktop: Desktop, host: { keyId: string; noiseKey: Uint8Array }, token: string) =>
  attemptRelayPipe({ ...await facing(desktop, host.keyId), hostKey: host.noiseKey, admit: { token } });

/** The code `link` printed, read and enrolled as the desktop it is pasted in does. */
async function pasteCode(link: Program, account: Account) {
  const [text] = await link.printed('stdout', /nimbalyst-host:1:\S+/);
  await link.printed('stdout', /Leave this running/);
  const code = decodeRelayCode(text, { allowedOrigin: lab.url }) as RelayTerminalCode;
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
  const body = { hostId: code.hostId, name: code.hostName, signingPublicKey: b64(code.signingKey), noisePublicKey: b64(code.noiseKey), bindingSignature: b64(code.bindingSignature) };
  expect(await new Api(lab).call('enroll', { bearer: Api.bearer(account), body })).toMatchObject({ status: 200, body: { keyId: code.keyId } });
  return { ...code, token: b64(code.token), fingerprint: relayFingerprint(code.noiseKey) };
}
const enrolledHosts = async (account: Account) => (await new Api(lab).call('list', { bearer: Api.bearer(account), method: 'GET' })).body.hosts as unknown[];

it.concurrent('is linked from its own terminal, and says there who has access', async () => {
  const account = newAccount();
  const box = machine();
  // The command a person starts, not the one with scripted turns.
  await box.startHost();
  const desktop = desktopOf(account, 'Laptop');
  const link = box.run('link', '--relay', lab.url, '--name', 'Build box');
  const code = await pasteCode(link, account);
  expect(code.hostName).toBe('Build box');
  expect(link.stdout).toContain(code.fingerprint);
  expect(link.stderr).toBe('');

  const asked = await present(desktop, code, code.token);
  if (asked.result !== 'pending') throw new Error(JSON.stringify(asked));
  await link.printed('stderr', /Type yes to allow: /);
  expect(link.stderr).toContain(relayFingerprint(desktop.identity.publicKey));
  link.type('yes\n');
  expect(await link.exit()).toBe(0);
  expect(await asked.waiting.outcome).toBe('approved');

  const client = desktop.clientOf({ noisePublicKey: encodeRelayPublicKey(code.noiseKey), keyId: code.keyId });
  cleanups.push(() => client.close());
  client.start();
  await client.whenReady();
  const again = box.run('link', '--relay', lab.url);
  expect(await again.exit()).toBe(1);
  expect(again.stderr).toContain('relay reset');
  const status = box.run('relay', 'status');
  expect(await status.exit()).toBe(0);
  for (const part of [lab.url, code.fingerprint, 'on, connected', 'Laptop', relayFingerprint(desktop.identity.publicKey), 'nimbalyst-node link']) expect(status.stdout).toContain(part);

  expect((await (await box.local()).request<HostRelayIdentity>({ type: 'getRelayIdentity' })).hostName).toBe('Build box');

  const reset = box.run('relay', 'reset');
  expect(await reset.exit()).toBe(0);
  expect(await enrolledHosts(account)).toEqual([]);
  expect((await (await box.local()).request<HostListDevicesResult>({ type: 'listDevices' })).devices).toEqual([]);
}, 40_000);

it.concurrent('leaves nothing behind when the person says no, or presses Ctrl-C', async () => {
  const account = newAccount();
  const box = machine();
  await box.startLabHost();
  const relayOf = async () => (await (await box.local()).request<HostRelayIdentity>({ type: 'getRelayIdentity' })).relay;

  const stopped = box.run('link', '--relay', lab.url);
  await pasteCode(stopped, account);
  expect(await enrolledHosts(account)).toHaveLength(1);
  stopped.signal('SIGINT');
  expect(await stopped.exit()).toBe(1);
  expect([await enrolledHosts(account), await relayOf()]).toEqual([[], { on: false, state: 'off' }]);

  const refused = box.run('link', '--relay', lab.url);
  const code = await pasteCode(refused, account);
  const asked = await present(desktopOf(account), code, code.token);
  if (asked.result !== 'pending') throw new Error(JSON.stringify(asked));
  await refused.printed('stderr', /Type yes to allow: /);
  // Anything but yes.
  refused.type('y\n');
  expect(await refused.exit()).toBe(1);
  expect(await asked.waiting.outcome).toBe('denied');
  expect([await enrolledHosts(account), await relayOf()]).toEqual([[], { on: false, state: 'off' }]);
}, 40_000);

it.concurrent('warns before it prints a code that lets anyone in, and lets one in', async () => {
  const account = newAccount();
  const box = machine();
  await box.startLabHost();
  const link = box.run('link', '--relay', lab.url, '--yes');
  const code = await pasteCode(link, account);
  expect(link.stderr).toMatch(/full access/);
  expect(link.stderr).toMatch(/log/);
  expect(await present(desktopOf(account), code, code.token)).toMatchObject({ result: 'ok' });
  expect(await link.exit()).toBe(0);
}, 40_000);

it.concurrent('refuses a command that makes no sense, and says when no host is running', async () => {
  const box = machine();
  const run = async (...args: string[]) => { const program = box.run(...args); return [await program.exit(), program.stdout, program.stderr] as const; };
  for (const args of [['link'], ['relay', 'status'], ['relay', 'reset']]) expect(await run(...args), args.join(' ')).toEqual([2, '', expect.stringContaining('No host is running')]);
  for (const args of [['link', '--timeout', '301'], ['link', '--timeout', 'soon'], ['link', '--what'], ['relay'], ['relay', 'on']]) expect((await run(...args))[0], args.join(' ')).toBe(2);
  await box.startLabHost();
  expect(await run('link', '--relay', 'http://relay.example.test')).toEqual([1, '', expect.stringContaining('https')]);
}, 40_000);

it.concurrent('is shared by a code and by approval, and keeps out a device that was removed', async () => {
  const account = newAccount();
  const box = machine();
  await box.startLabHost();
  const local = await box.local();
  const older = await box.local([]);
  const first = desktopOf(account, 'First');
  const host = await setUpOver(local, account, first);
  const record = { keyId: host.keyId, noiseKey: Buffer.from(host.noisePublicKey, 'base64url') };
  const client = first.clientOf(host);
  cleanups.push(() => client.close());
  client.start();
  await client.whenReady();

  // A code made on the first, used on the second.
  const { token } = await client.request<HostCreateInviteResult>({ type: 'createInvite', requestId: randomUUID() });
  const second = desktopOf(account, 'Second');
  expect((await present(second, record, token)).result).toBe('ok');
  await until(() => expect(local.ofType('devicesChanged').at(-1)).toMatchObject({ reason: 'added', device: { name: 'Second', how: 'code', addedBy: { name: 'First' } } }));

  // The third asks, and is allowed from the first.
  const third = desktopOf(account, 'Third');
  const asked = await askToJoin(await facing(third, host.keyId));
  if (asked.result !== 'waiting') throw new Error(JSON.stringify(asked));
  const { request } = await until(() => {
    const event = local.ofType('devicesChanged').find((one) => one.reason === 'joinRequested');
    if (!event) throw new Error('no request');
    return event;
  });
  expect(joinCodeOf(record.noiseKey, request)).toBe(asked.code);
  expect(await client.request({ type: 'resolveJoin', requestId: request.requestId, allow: true })).toEqual({ outcome: 'approved' });
  expect(await asked.outcome).toBe('approved');

  // Removed, the second is cut off and not answered again.
  const secondClient = second.clientOf(host);
  cleanups.push(() => secondClient.close());
  secondClient.start();
  await secondClient.whenReady();
  const { devices } = await client.request<HostListDevicesResult>({ type: 'listDevices' });
  const entry = devices.find((one) => one.name === 'Second')!;
  expect(devices.map((one) => [one.name, one.connected])).toEqual([['First', true], ['Second', true], ['Third', false]]);
  expect(await client.request({ type: 'removeDevice', key: entry.key, addedAt: entry.addedAt })).toEqual({ removed: true });
  await until(() => expect(secondClient.status().state).not.toBe('ready'));
  expect(await attemptRelayPipe({ ...await facing(second, host.keyId), hostKey: record.noiseKey })).toMatchObject({ result: 'refused', reason: 'notAllowed' });

  // A client that did not ask to be told is not.
  expect(older.ofType('devicesChanged')).toEqual([]);

  // Taken out of the account: off the relay, and still served on its own socket.
  expect((await new Api(lab).call('remove', { bearer: Api.bearer(account), body: { keyId: host.keyId } })).status).toBe(200);
  await until(async () => expect((await local.request<HostRelayIdentity>({ type: 'getRelayIdentity' })).relay).toMatchObject({ on: false, state: 'off' }));
  expect(await local.request({ type: 'listSessions' })).toBeDefined();
}, 40_000);

it.concurrent('is never sent a device request again after the connection was lost', async () => {
  const account = newAccount();
  const box = machine();
  const before = await box.startLabHost();
  const first = desktopOf(account, 'First');
  const local = await box.local();
  const host = await setUpOver(local, account, first);
  const { device } = await local.request({ type: 'addDevice', key: encodeRelayPublicKey(RelayKeyPair.fromPrivate(Buffer.alloc(32, 0x7f)).publicKey), name: 'Other', kind: 'desktop' });
  const client = first.clientOf(host);
  cleanups.push(() => client.close());
  client.start();
  await client.whenReady();
  before.signal('SIGKILL');
  await before.exit();
  await until(() => expect(client.status().state).not.toBe('ready'));
  await expect(client.request({ type: 'removeDevice', key: device.key, addedAt: device.addedAt })).rejects.toThrow();
  await box.startLabHost();
  await client.whenReady();
  // Whatever waited to be sent went out before the host answers this.
  const { devices } = await client.request<HostListDevicesResult>({ type: 'listDevices' });
  expect(devices.map((one) => one.name)).toEqual(['First', 'Other']);
}, 40_000);

/** What an ssh client gets from this host: its first answer, and a session with a prompt run. */
async function serveOverSocket(box: Machine) {
  const client = rawClient(await connectLocalSocket(path.join(box.stateDir, 'host.sock')));
  cleanups.push(() => client.pipe.close());
  const hello = await client.hello([]);
  const { projectId } = await client.request<{ projectId: string }>({ type: 'registerProject', requestId: randomUUID(), path: box.projectDir });
  const { sessionId } = await client.request<HostCreateSessionResult>({ type: 'createSession', requestId: randomUUID(), epoch: hello.epoch, projectId, provider: 'claude-code', initialPrompt: { text: 'one' } });
  const rows = await until(async () => {
    const page = await client.ask({ type: 'open', sessionId });
    const contents = page.messages.map((row: { content: string }) => row.content);
    expect(contents).toEqual(['one: working', 'one: done']);
    return contents;
  });
  return { client, hello, rows };
}

const RELAY_STRINGS = ['relay.v1', 'devices.v1'];
const write = (name: string, text: string) => (box: Machine) => writeFileSync(path.join(box.stateDir, name), text, { mode: 0o600 });
it.concurrent.each<[string, (box: Machine) => void, RegExp, string?]>([
  ['relay.json does not parse', write('relay.json', '{"format":1,"on":tr'), /relay\.json/],
  ['relay.json names a remote relay without TLS', write('relay.json', '{"format":1,"on":true,"origin":"http://relay.example.test"}'), /https/],
  ['relay-key.json can be read by others', (box) => chmodSync(path.join(box.stateDir, 'relay-key.json'), 0o644), /relay-key\.json.*chmod 600/],
  ['relay-key.json is gone', (box) => rmSync(path.join(box.stateDir, 'relay-key.json')), /relay-key\.json is missing/],
  ['relay-devices.json is a symbolic link', (box) => { const file = path.join(box.stateDir, 'relay-devices.json'); renameSync(file, `${file}.real`); symlinkSync(`${file}.real`, file); }, /relay-devices\.json/],
  ['the config names a developer relay elsewhere', () => {}, /relay\.developerOrigin/, 'http://relay.example.test'],
])('serves its own socket as ever when %s', async (_what, spoil, says, developerOrigin) => {
  const account = newAccount();
  const box = machine();
  const before = await box.startLabHost();
  const local = await box.local();
  await setUpOver(local, account, desktopOf(account));
  const sound = await rawClient(await connectLocalSocket(path.join(box.stateDir, 'host.sock'))).hello([]);
  before.signal('SIGTERM');
  expect(await before.exit()).toBe(0);
  spoil(box);

  const host = await box.startLabHost(developerOrigin);
  const { hello } = await serveOverSocket(box);
  // Nothing an ssh client is told differs, but for the two strings and what changes with every start.
  const plain = (one: typeof hello) => ({ ...one, capabilities: one.capabilities.filter((name: string) => !RELAY_STRINGS.includes(name)), host: { ...one.host, bootId: '' } });
  expect(plain(hello)).toEqual(plain(sound));
  const status = box.run('relay', 'status');
  await status.exit();
  expect(status.stdout + status.stderr).toMatch(says);
  expect(host.stderr).toMatch(/relay-(unusable|key-missing|origin-not-allowed)/);
  host.signal('SIGTERM');
  expect(await host.exit(5_000)).toBe(0);
}, 40_000);

it.concurrent('starts from a config whose relay section makes no sense', async () => {
  const box = machine();
  for (const relay of [{ developerOrigin: 'http://relay.example.test' }, { developerOrigin: 5 }, 'on', null, []]) {
    box.writeConfig(relay);
    const host = await box.startHost();
    expect((await box.local([])).pipe.closed).toBe(false);
    host.signal('SIGTERM');
    expect(await host.exit(10_000), JSON.stringify(relay)).toBe(0);
  }
}, 40_000);

it.concurrent.each<[string, Record<string, unknown> & { type: string }]>([
  ['relay.json', { type: 'setRelay', on: false }],
  ['relay-key.json', { type: 'resetRelay' }],
  ['relay-devices.json', { type: 'addDevice', key: encodeRelayPublicKey(RelayKeyPair.fromPrivate(Buffer.alloc(32, 0x1f)).publicKey), name: 'New', kind: 'desktop' }],
])('loses only its relay when others could read %s while it runs', async (name, request) => {
  const account = newAccount();
  const box = machine();
  const host = await box.startLabHost();
  const local = await box.local();
  const desktop = desktopOf(account);
  const client = desktop.clientOf(await setUpOver(local, account, desktop));
  cleanups.push(() => client.close());
  client.start();
  await client.whenReady();

  const file = path.join(box.stateDir, name);
  const before = readFileSync(file, 'utf8');
  chmodSync(file, 0o644);
  expect(await local.ask(request)).toMatchObject({ ok: false, error: { code: 'relayUnusable', message: expect.stringContaining(name) } });
  // The desktop's pipe ends, and the host leaves the room.
  await until(() => expect(client.status().state).not.toBe('ready'));
  await until(() => expect(desktop.relay.link()?.peers().filter((one) => one.kind === 'host')).toEqual([]));

  const { hello } = await serveOverSocket(box);
  expect(hello.capabilities.filter((one: string) => RELAY_STRINGS.includes(one))).toEqual([]);
  expect(await local.ask({ type: 'listDevices' })).toMatchObject({ ok: false, error: { code: 'relayUnusable' } });
  const status = box.run('relay', 'status');
  expect(await status.exit()).toBe(0);
  expect(status.stdout).toMatch(new RegExp(`Problem: .*${name.replace('.', '\\.')}.*chmod 600`));
  expect(status.stdout).toContain('Desk (desktop)');
  expect(readFileSync(file, 'utf8')).toBe(before);
  // Nothing was taken back at the service either: repaired and restarted, it is on the relay again.
  expect(await enrolledHosts(account)).toHaveLength(1);
  host.signal('SIGTERM');
  expect(await host.exit(5_000)).toBe(0);
  chmodSync(file, 0o600);
  await box.startLabHost();
  await client.whenReady();
}, 40_000);

it.concurrent('shows its relay and leaves everything as it is, also when nobody linked it or its keys are gone', async () => {
  const box = machine();
  const first = await box.startLabHost();
  const present = readdirSync(box.stateDir);
  const fresh = box.run('relay', 'status');
  expect(await fresh.exit()).toBe(0);
  expect(fresh.stdout).toContain('Nobody has linked this host');
  expect(readdirSync(box.stateDir)).toEqual(present);
  expect(present.filter((name) => name.startsWith('relay'))).toEqual([]);

  const account = newAccount();
  await setUpOver(await box.local(), account, desktopOf(account));
  first.signal('SIGTERM');
  expect(await first.exit()).toBe(0);
  rmSync(path.join(box.stateDir, 'relay-key.json'));
  await box.startLabHost();
  const lost = box.run('relay', 'status');
  expect(await lost.exit()).toBe(0);
  for (const shown of [/The setting is on/, /Problem: .*relay-key\.json is missing/, new RegExp(`Address: .*${lab.url}`), /Fingerprint: none/, /Desk \(desktop\)/]) expect(lost.stdout).toMatch(shown);
  expect(readdirSync(box.stateDir)).not.toContain('relay-key.json');
}, 40_000);

it.concurrent('runs prompts without the ws package, and says that its relay needs it', async () => {
  const account = newAccount();
  const box = machine(programs.withoutWs);
  const host = await box.startLabHost();
  const local = await box.local();
  // Nobody linked it yet, so nothing is missing.
  expect(host.stderr).not.toMatch(/relay-unusable/);
  await setUpOver(local, account, desktopOf(account));
  await until(() => expect(host.stderr).toMatch(/relay-unusable/));
  const { hello } = await serveOverSocket(box);
  expect(hello.capabilities.filter((one: string) => RELAY_STRINGS.includes(one))).toEqual([]);
  expect(await local.ask({ type: 'listDevices' })).toMatchObject({ ok: false, error: { code: 'relayUnusable' } });
  const status = box.run('relay', 'status');
  expect(await status.exit()).toBe(0);
  expect(status.stdout).toMatch(/Problem: .*the ws package/);
}, 40_000);
