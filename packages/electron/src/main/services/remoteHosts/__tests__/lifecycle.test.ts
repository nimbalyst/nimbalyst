// @vitest-environment node
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

/**
 * Launch and quit with the real lifecycle and the real service module, both
 * imported statically as in the app. Only the HostConnections factory is a
 * spy, so "created" means the singleton was built.
 */

const { created, startAtLaunch, shutdown } = vi.hoisted(() => ({ created: { count: 0 }, startAtLaunch: vi.fn(), shutdown: vi.fn(async () => {}) }));
vi.mock('electron', async () => ({ app: (await import('../../../../../test-stubs/privateUserData')).testApp, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../../utils/logger', () => ({ logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));
vi.mock('../HostConnections', () => ({
  createHostConnections: () => {
    created.count += 1;
    return { startAtLaunch, shutdown, configured: () => [] };
  },
}));

import { app } from 'electron';
import { hostListExists, shutdownRemoteHosts, startRemoteHostsAtLaunch } from '../lifecycle';
import { hostOfRecord } from '../hostList';
import { createSettingsHostList } from '../hostListSettings';

describe('remote hosts at launch and quit', () => {
  it('with no host list, creates no service, no file and nothing at quit; with one, creates the service once and shuts it down', async () => {
    const userData = app.getPath('userData');
    const before = readdirSync(userData);
    // The modules are loaded (imported above); nothing is created.
    await startRemoteHostsAtLaunch();
    await shutdownRemoteHosts();
    expect(created.count).toBe(0);
    expect(startAtLaunch).not.toHaveBeenCalled();
    expect(shutdown).not.toHaveBeenCalled();
    expect(readdirSync(userData)).toEqual(before);

    writeFileSync(join(userData, 'remote-hosts.json'), JSON.stringify({ hosts: [] }));
    await startRemoteHostsAtLaunch();
    expect(created.count).toBe(1);
    expect(startAtLaunch).toHaveBeenCalledTimes(1);
    await shutdownRemoteHosts();
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(created.count).toBe(1);
  });

  it('the host list file goes with its last host, so the next launch creates nothing, and comes back with the next add', async () => {
    const userData = app.getPath('userData');
    const file = join(userData, 'remote-hosts-v2.json');
    rmSync(join(userData, 'remote-hosts.json'), { force: true });
    const list = createSettingsHostList();
    const record = (n: number) => hostOfRecord({ routeId: `rh_00000000-0000-4000-8000-00000000000${n}`, label: `h${n}`, sshAlias: 'devbox', remoteFolder: '/srv', createdAt: n });
    list.put(record(1));
    list.put(record(2));
    expect(hostListExists()).toBe(true);
    list.remove(record(1).hostKey);
    // Not empty: the file stays.
    list.removeFile?.();
    expect(existsSync(file)).toBe(true);
    list.remove(record(2).hostKey);
    list.removeFile?.();
    expect(existsSync(file)).toBe(false);
    const before = created.count;
    await startRemoteHostsAtLaunch();
    expect(created.count).toBe(before);
    // A later add writes it again.
    list.put(record(3));
    expect(existsSync(file)).toBe(true);
    expect(createSettingsHostList().list().map((r) => r.hostKey)).toEqual([record(3).hostKey]);
    for (const name of readdirSync(userData).filter((n) => n.startsWith('remote-hosts'))) rmSync(join(userData, name), { force: true });
  });
});
