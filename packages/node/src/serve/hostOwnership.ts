/**
 * One process owns a local host's state directory.
 *
 * The database is owned separately, by opening it exclusively (see
 * `openDatabase`'s `exclusive` option), because the two paths are configured
 * independently: two hosts on one database with different state directories,
 * or one state directory over two databases, must each be refused.
 *
 * The state directory's owner holds an exclusive SQLite lock on
 * `<stateDir>/host.lock`. It is an OS file lock: two starts at the same moment
 * get one owner, and a crashed owner's lock goes with its process, so a stale
 * file never blocks the next start. The directory is validated before the lock
 * file is created, and nothing else in it is written before the lock is held.
 */

import * as path from 'node:path';
import Database from 'better-sqlite3';
import { checkStateDir } from './localSocket.js';

export const STATE_LOCK_NAME = 'host.lock';

export class StateDirectoryOwnedError extends Error {
  constructor(readonly stateDir: string) {
    super(`[nimbalyst-node] another host owns the state directory ${stateDir}; only one host may run from it`);
    this.name = 'StateDirectoryOwnedError';
  }
}

/**
 * Held locks, strongly referenced. better-sqlite3 closes a connection that is
 * garbage collected, which would silently release the lock if a caller let
 * its ownership handle go.
 */
const held = new Set<Database.Database>();

export interface StateDirectoryOwnership {
  readonly stateDir: string;
  /** Idempotent. */
  release(): void;
}

export function acquireStateDirectory(stateDir: string): StateDirectoryOwnership {
  checkStateDir(stateDir);
  const lock = new Database(path.join(stateDir, STATE_LOCK_NAME), { timeout: 0 });
  try {
    lock.pragma('locking_mode = EXCLUSIVE');
    lock.exec('BEGIN EXCLUSIVE; COMMIT;');
  } catch (error) {
    lock.close();
    if ((error as { code?: string }).code === 'SQLITE_BUSY') throw new StateDirectoryOwnedError(stateDir);
    throw error;
  }
  held.add(lock);
  let released = false;
  return {
    stateDir,
    release() {
      if (released) return;
      released = true;
      held.delete(lock);
      lock.close();
    },
  };
}
