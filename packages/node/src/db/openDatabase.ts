/**
 * Open the Nimbalyst SQLite database from a plain Node process.
 *
 * The pragmas mirror `packages/electron`'s `SQLiteDatabase.doInitialize()`, so a
 * headless node and the desktop app make the same durability and locking
 * tradeoffs against the same file.
 */

import { mkdirSync } from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import { resolveSchemaDir, runMigrations, type MigrationResult } from './migrations.js';

export interface OpenDatabaseResult {
  db: SqliteDatabase;
  migrations: MigrationResult;
}

/**
 * better-sqlite3 13's prebuilds are Node-API 10. A Node-API 9 host (Node 18/20)
 * does not throw on load, it SIGSEGVs -- so the check has to happen before the
 * binding is opened, while there is still a process to report from. Same floor
 * as this package's `engines.node`.
 */
const REQUIRED_NAPI = 10;

function assertNapiFloor(): void {
  const napi = Number.parseInt(process.versions.napi ?? '0', 10);
  if (napi < REQUIRED_NAPI) {
    throw new Error(
      `[nimbalyst-node] needs Node-API ${REQUIRED_NAPI} or newer (Node 22+); `
      + `this is ${process.version} with Node-API ${process.versions.napi ?? 'unknown'}. `
      + 'Loading the better-sqlite3 binding here would crash the process outright.',
    );
  }
}

/** Another process (or another connection in this one) holds the database exclusively. */
export class DatabaseOwnedError extends Error {
  constructor(readonly databasePath: string) {
    super(`[nimbalyst-node] another host owns the database ${databasePath}; only one host may run against it`);
    this.name = 'DatabaseOwnedError';
  }
}

export interface OpenDatabaseOptions {
  /**
   * Take the database for this connection alone before anything reads or
   * writes it, migrations included, and keep it until close. SQLite's
   * exclusive locking mode holds an OS file lock, so a second opener in any
   * process gets `DatabaseOwnedError`, and a crashed owner's lock is released
   * by the OS with its process. Used by the local host, whose queue and
   * decision broker assume a single writer.
   */
  exclusive?: boolean;
}

export function openDatabase(databasePath: string, schemaDir?: string, options: OpenDatabaseOptions = {}): OpenDatabaseResult {
  assertNapiFloor();

  mkdirSync(path.dirname(databasePath), { recursive: true });

  const db = new Database(databasePath, options.exclusive ? { timeout: 0 } : undefined);
  // Any failure after construction closes the connection: the caller never
  // receives the handle, so an exclusive lock left open here would outlive the
  // failed open until garbage collection or process exit.
  try {
    if (options.exclusive) {
      try {
        db.pragma('locking_mode = EXCLUSIVE');
        // Acquire now, not on first write: nothing below may run unowned.
        db.exec('BEGIN EXCLUSIVE; COMMIT;');
      } catch (error) {
        if ((error as { code?: string }).code === 'SQLITE_BUSY') throw new DatabaseOwnedError(databasePath);
        throw error;
      }
      db.pragma('busy_timeout = 5000');
    }
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');
    db.pragma('wal_autocheckpoint = 2000');
    db.pragma('temp_store = MEMORY');
    db.pragma('cache_size = -64000');

    const migrations = runMigrations(db, resolveSchemaDir(schemaDir));
    return { db, migrations };
  } catch (error) {
    try { db.close(); } catch { /* the open error is the one to report */ }
    throw error;
  }
}
