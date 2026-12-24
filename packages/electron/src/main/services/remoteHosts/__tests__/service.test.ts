// @vitest-environment node
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The production wiring of connections and setup, with only Electron and the
 * logger replaced and the development stand-in for ssh: a machine whose setup
 * actions all succeed. Its bridge says no host is running, unless `up` exists:
 * then it holds the connection until that `up` goes, as a host that ends does.
 * A host is started only while `works` exists.
 */

const { windows } = vi.hoisted(() => ({ windows: [] as Array<{ channel: string; payload: any }> }));
vi.mock('electron', async () => ({
  app: Object.assign((await import('../../../../../test-stubs/privateUserData')).testApp, { isPackaged: false, getVersion: () => '0' }),
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => { windows.push({ channel, payload }); } } }] },
}));
vi.mock('../../../utils/logger', () => ({ logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));
vi.mock('../../NetworkAvailability', () => ({ onNetworkAvailable: () => () => {} }));

import { app } from 'electron';
import { setDevSetupPackage, setDevSshProgram } from '../devSshProgram';
import { getHostConnections, getHostSetup, shutdownHostConnections } from '../service';

const root = mkdtempSync(join(tmpdir(), 'e16s-service-'));
afterAll(async () => {
  await shutdownHostConnections();
  setDevSshProgram(null, false);
  setDevSetupPackage(null, false);
  rmSync(root, { recursive: true, force: true });
});

const calls = join(root, 'calls');
const up = join(root, 'up');
const works = join(root, 'works');
const launcher = '/home/me/.nimbalyst-node/install/nimbalyst-node';
const read = () => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []);
const ran = () => read().filter((line) => line.startsWith('ran'));
const bridges = () => read().filter((line) => line === `bridge ${launcher}`).length;

beforeAll(() => {
  const ssh = join(root, 'ssh');
  writeFileSync(ssh, `#!/bin/sh
for last; do :; done
eval "set -- $last"
if [ "$1" = sh ]; then
  echo "ran $4 $8 $9" >> '${calls}'
  p="nimbalyst-setup action=$4 run=$5"
  echo "$p begin=1"
  case "$4" in
    look) echo "$p node=/usr/bin/node"; echo "$p nodeVersion=22.20.0"; echo "$p nodeSupported=yes"; echo "$p npm=/usr/bin/npm" ;;
  esac
  if [ "$4" != look ]; then
    if [ "$4" != start ]; then echo "$p stage=install"; echo "$p launcher=${launcher}"; echo "$p installedVersion=0.1.0"; fi
    if [ "$4" = update ]; then echo "$p stage=stop"; rm -f '${up}'; fi
    echo "$p stage=start"
    if [ -e '${works}' ] && [ ! -e '${up}' ]; then echo $$ > '${up}.new'; mv '${up}.new' '${up}'; fi
  fi
  echo "$p outcome=ok"
  exit 0
fi
echo "bridge $1" >> '${calls}'
if [ "$1" != '${launcher}' ]; then echo "sh: $1: not found" >&2; exit 127; fi
echo "nimbalyst-bridge nonce=$4 bridge=1"
host=$(cat '${up}' 2>/dev/null)
while [ -n "$host" ] && [ "$(cat '${up}' 2>/dev/null)" = "$host" ]; do sleep 0.05; done
echo "nimbalyst-bridge nonce=$4 error={\\"code\\":\\"hostNotRunning\\",\\"message\\":\\"none\\"}"
exit 3
`);
  chmodSync(ssh, 0o755);
  setDevSshProgram(ssh, false);
  setDevSetupPackage('/srv/host.tgz', false);
});

describe('the service', () => {
  it('sets a host up through the app\'s own ssh, stores the launcher, and starts the host once when it is not running', async () => {
    const hosts = getHostConnections();
    const { routeId } = await hosts.add({ sshAlias: 'devbox', remoteFolder: '/srv' });
    await expect.poll(() => hosts.status(routeId).status, { timeout: 8_000 }).toMatchObject({ state: 'unreachable', lastFailure: { code: 'commandNotFound' } });
    expect(getHostSetup().act(routeId, 'setup')).toMatchObject({ ok: true });
    await expect.poll(() => getHostSetup().state(routeId).installed, { timeout: 8_000 }).toMatchObject({ version: '0.1.0' });
    expect(JSON.parse(readFileSync(join(app.getPath('userData'), 'remote-hosts-v2.json'), 'utf8')).hosts).toMatchObject([{ transports: { ssh: { command: [launcher], installed: { version: '0.1.0' } } } }]);
    // The rebuilt connection finds no host: one start asked for by itself, then the existing failure, while attempts go on.
    await expect.poll(() => bridges(), { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
    expect(ran()).toEqual(['ran look  person', 'ran setup /srv/host.tgz person', 'ran start  connect']);
    expect(getHostSetup().state(routeId).run).toMatchObject({ action: 'start', startedBy: 'connect', state: 'done' });
    expect(hosts.status(routeId).status).toMatchObject({ state: 'connecting', lastFailure: { code: 'hostNotRunning' } });
    expect(windows.some((sent) => sent.channel === 'remote-hosts:setup-changed' && sent.payload.routeId === routeId && sent.payload.run.startedBy === 'connect')).toBe(true);
    expect(windows.some((sent) => sent.channel === 'remote-hosts:status-changed' && sent.payload.installed?.version === '0.1.0')).toBe(true);
    await hosts.remove(routeId);
  }, 30_000);

  it('a setup or update is the only start of its outage, the next outage gets its own, and a second entry that was given the launcher as its command has it too', async () => {
    writeFileSync(works, '');
    rmSync(calls, { force: true });
    const hosts = getHostConnections();
    const setup = getHostSetup();
    const { routeId } = await hosts.add({ sshAlias: 'devbox', remoteFolder: '/srv' });
    for (const [action, expected] of [['setup', ['look', 'setup']], ['update', ['update']]] as const) {
      const before = { ran: ran().length, bridges: bridges() };
      expect(setup.act(routeId, action)).toMatchObject({ ok: true });
      await expect.poll(() => setup.state(routeId).run!.state !== 'running' && bridges() > before.bridges && existsSync(up), { timeout: 8_000 }).toBe(true);
      expect(setup.state(routeId).run, action).toMatchObject({ action, startedBy: 'person', state: 'done' });
      expect(ran().slice(before.ran).map((line) => line.split(' ')[1]), action).toEqual(expected);
    }

    // Another entry with that launcher, which never ran a setup. The host ends by itself: each asks for a start, once.
    const second = await hosts.add({ sshAlias: 'devbox', remoteFolder: '/srv/other', remoteCommandText: launcher });
    const before = bridges();
    await expect.poll(() => bridges(), { timeout: 8_000 }).toBeGreaterThan(before);
    const earlier = ran().length;
    rmSync(up);
    for (const id of [routeId, second.routeId]) await expect.poll(() => setup.state(id).run, { timeout: 8_000 }).toMatchObject({ action: 'start', startedBy: 'connect', state: 'done' });
    expect(ran().slice(earlier)).toEqual(['ran start  connect', 'ran start  connect']);
    for (const id of [routeId, second.routeId]) await hosts.remove(id);
  }, 30_000);
});
