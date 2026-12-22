/**
 * App start and quit for remote hosts. The host modules are imported
 * statically (the main process allows no dynamic imports; see
 * MAIN_PROCESS_INIT.md); nothing in them does work when it is imported. The
 * service singleton, its settings store, clients, files and processes are
 * created on first use. With no host list file, launch reads one directory
 * entry and creates nothing; quit does nothing when the singleton was never
 * created.
 */

import { app } from 'electron';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { getHostConnections, shutdownHostConnections } from './service';

/** One directory entry: whether any host was ever added. Creates nothing. */
export function hostListExists(): boolean {
  return existsSync(path.join(app.getPath('userData'), 'remote-hosts.json'));
}

/** Connect to any host with unsent requests, so they are reconciled. */
export async function startRemoteHostsAtLaunch(): Promise<void> {
  if (!hostListExists()) return;
  getHostConnections().startAtLaunch();
}

/**
 * Does nothing if the service was never created. Otherwise synchronous work
 * (close clients, flush and close stores), not time-bounded.
 */
export async function shutdownRemoteHosts(): Promise<void> {
  await shutdownHostConnections();
}
