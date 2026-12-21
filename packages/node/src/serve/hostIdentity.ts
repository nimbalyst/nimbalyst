/**
 * Who this host is (`hostId`) and which database it serves (`epoch`).
 *
 * `hostId` is the node's configured `sync.deviceId` when it has one, so the
 * same installation reached over the socket, SSH and later the relay is one
 * host. Without sync it is minted once into `<stateDir>/host-identity.json`.
 * There is no machine-id check and no automatic reminting: a rebuilt
 * container that keeps its state directory is the same host.
 *
 * The epoch is derived, not stored: the `applied_at` of the lowest migration
 * row, which is written once when a database is created. A new database gets
 * a new epoch with no new table or write; a restored copy keeps the epoch of
 * the history it contains. It is a hint that the database changed, not a
 * unique identity, which is why `open` runs the anchor check every time.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { Database as SqliteDatabase } from 'better-sqlite3';

const IDENTITY_FILE = 'host-identity.json';

export function resolveHostId(stateDir: string, configuredDeviceId?: string): string {
  if (configuredDeviceId) return configuredDeviceId;
  const file = path.join(stateDir, IDENTITY_FILE);
  if (existsSync(file)) {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { hostId?: unknown };
    if (typeof parsed.hostId !== 'string' || parsed.hostId.length === 0) {
      // Never re-minted over an unreadable file: a new id would make every
      // client treat this as a replaced host. The operator decides.
      throw new Error(`[nimbalyst-node] ${file} has no hostId; fix or remove it deliberately`);
    }
    return parsed.hostId;
  }
  const hostId = `host_${randomUUID()}`;
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ hostId, createdAt: Date.now() }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
  return hostId;
}

export function deriveEpoch(db: SqliteDatabase): string {
  const row = db.prepare('SELECT applied_at FROM _migrations ORDER BY version ASC LIMIT 1').get() as { applied_at?: string } | undefined;
  if (!row?.applied_at) throw new Error('[nimbalyst-node] the database has no migration history; cannot derive its epoch');
  return `m:${row.applied_at}`;
}
