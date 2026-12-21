// @vitest-environment node
import { readdirSync, writeFileSync } from 'node:fs';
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
    return { startAtLaunch, shutdown };
  },
}));

import { app } from 'electron';
import { shutdownRemoteHosts, startRemoteHostsAtLaunch } from '../lifecycle';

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
});
