/**
 * Where enrollments are kept. One class, two kinds of instance:
 *
 * - `key:<keyId>` holds one host's record. It is the authority: a host is
 *   enrolled exactly while this row exists.
 * - `account:<orgId>:<userId>` lists an account's key ids, for showing them and
 *   for deleting the account. An entry whose record is missing means nothing.
 *
 * No single write covers both, so `hostDirectory.ts` orders them. The stamp on
 * a list entry is what makes that safe: an entry is dropped only if nobody has
 * written it since the dropper looked.
 *
 * Reading an object that holds nothing writes nothing, because anyone can ask
 * about any key id and each one would otherwise leave a stored object behind.
 */
import { DurableObject } from 'cloudflare:workers';
import { RELAY_MAX_ENROLLED_HOSTS } from '@nimbalyst/collab-protocol';
import type { RelayHostRecord } from './hostDirectory';
import type { RelayAccount } from './principals';

export interface RelayListEntry {
  keyId: string;
  stamp: string;
}

export class RelayHostEnrollment extends DurableObject {
  // -- key:<keyId> ----------------------------------------------------------

  readHost(): RelayHostRecord | null {
    if (!this.#has('host')) return null;
    const [row] = this.ctx.storage.sql.exec<{ record: string }>('SELECT record FROM host').toArray();
    return row ? (JSON.parse(row.record) as RelayHostRecord) : null;
  }

  /** Writes unless another enrollment holds the key. An identical repeat keeps the first record, with the newer name. */
  writeHost(record: RelayHostRecord): 'written' | 'conflict' | 'enrolledElsewhere' {
    const existing = this.readHost();
    const clash = enrollmentClash(existing, record);
    if (clash) return clash;
    const next = existing ? { ...existing, name: record.name } : record;
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS host (id INTEGER PRIMARY KEY CHECK (id = 1), record TEXT NOT NULL)');
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO host (id, record) VALUES (1, ?)', JSON.stringify(next));
    return 'written';
  }

  /** Deletes the record if it is this account's, and leaves the object with nothing stored. */
  async deleteHost(account: RelayAccount): Promise<void> {
    const existing = this.readHost();
    if (existing && sameAccount(existing, account)) await this.ctx.storage.deleteAll();
  }

  // -- account:<orgId>:<userId> ---------------------------------------------

  /**
   * Adds the key id, or gives its entry a new stamp. False when the list is
   * full; `confirm` is for an entry that was let in before, and is never refused.
   */
  addKey(keyId: string, confirm = false): boolean {
    const keys = this.listKeys();
    if (!confirm && keys.length >= RELAY_MAX_ENROLLED_HOSTS && !keys.some(entry => entry.keyId === keyId)) return false;
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS keys (key_id TEXT PRIMARY KEY, stamp TEXT NOT NULL)');
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO keys (key_id, stamp) VALUES (?, ?)', keyId, crypto.randomUUID());
    return true;
  }

  listKeys(): RelayListEntry[] {
    if (!this.#has('keys')) return [];
    return this.ctx.storage.sql.exec<{ key_id: string; stamp: string }>('SELECT key_id, stamp FROM keys').toArray()
      .map(row => ({ keyId: row.key_id, stamp: row.stamp }));
  }

  dropKey({ keyId, stamp }: RelayListEntry): void {
    if (this.#has('keys')) this.ctx.storage.sql.exec('DELETE FROM keys WHERE key_id = ? AND stamp = ?', keyId, stamp);
  }

  // -------------------------------------------------------------------------

  #has(table: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table).toArray().length > 0;
  }
}

export const sameAccount = (a: RelayAccount, b: RelayAccount) => a.orgId === b.orgId && a.userId === b.userId;

/** Why this key id cannot be enrolled as asked, or null. */
export function enrollmentClash(existing: RelayHostRecord | null, wanted: RelayHostRecord): 'conflict' | 'enrolledElsewhere' | null {
  if (!existing) return null;
  if (!sameAccount(existing, wanted)) return 'enrolledElsewhere';
  return existing.hostId === wanted.hostId && existing.noisePublicKey === wanted.noisePublicKey ? null : 'conflict';
}
