/**
 * Runtime helpers for the `ai_agent_messages_fts` mirror (GitHub #2110).
 *
 * The mirror's table and triggers are defined in exactly one place:
 * `schemas/0057_repair_message_fts_mirror.sql`. Both migration runners (this
 * package's MigrationRunner and the headless node's filename-derived runner)
 * execute that file, so this module deliberately restates no DDL. The
 * PGLite-to-SQLite bulk copy drops the triggers for speed and then re-installs
 * the exact SQL the schema migration left in the target database, read back
 * from `sqlite_master`.
 *
 * The index is SPARSE: only rows with `searchable_text IS NOT NULL` are
 * indexed; an empty string is indexed with zero tokens.
 */

import type { Database as SqliteDatabase } from 'better-sqlite3';

/** The migration that installs the canonical mirror (v2). */
export const MESSAGE_FTS_MIRROR_MIGRATION = 57;

/** The canonical trigger names, sorted. */
export const MESSAGE_FTS_TRIGGER_NAMES = [
  'ai_agent_messages_ad',
  'ai_agent_messages_ai',
  'ai_agent_messages_au',
] as const;

/** Every trigger name any schema version installed on ai_agent_messages for the mirror. */
export const HISTORICAL_MESSAGE_FTS_TRIGGER_NAMES = [
  ...MESSAGE_FTS_TRIGGER_NAMES,
  'ai_agent_messages_au_delete',
  'ai_agent_messages_au_insert',
] as const;

export interface TriggerDefinition {
  name: string;
  sql: string;
}

function readMirrorTriggers(db: SqliteDatabase): TriggerDefinition[] {
  const historical = new Set<string>(HISTORICAL_MESSAGE_FTS_TRIGGER_NAMES);
  return (
    db
      .prepare(
        `SELECT name, sql FROM sqlite_master
          WHERE type = 'trigger' AND tbl_name = 'ai_agent_messages'
          ORDER BY name`,
      )
      .all() as TriggerDefinition[]
  ).filter((t) => historical.has(t.name));
}

/**
 * The mirror triggers as the schema migrations installed them. Throws unless
 * migration 57 is recorded and the installed set is exactly the canonical
 * names, so a caller can never snapshot (and later re-install) a legacy set.
 */
export function readCanonicalMessageFtsTriggers(db: SqliteDatabase): TriggerDefinition[] {
  const recorded = db
    .prepare('SELECT 1 AS present FROM _migrations WHERE version = ?')
    .get(MESSAGE_FTS_MIRROR_MIGRATION);
  if (!recorded) {
    throw new Error(
      `ai_agent_messages_fts mirror is not canonical: migration ${MESSAGE_FTS_MIRROR_MIGRATION} has not been applied`,
    );
  }
  const triggers = readMirrorTriggers(db);
  const names = triggers.map((t) => t.name);
  if (names.join(',') !== MESSAGE_FTS_TRIGGER_NAMES.join(',')) {
    throw new Error(
      `ai_agent_messages_fts triggers are not canonical: expected [${MESSAGE_FTS_TRIGGER_NAMES.join(', ')}], ` +
        `found [${names.join(', ')}]`,
    );
  }
  return triggers;
}

export function dropMessageFtsTriggers(db: SqliteDatabase): void {
  for (const name of HISTORICAL_MESSAGE_FTS_TRIGGER_NAMES) {
    db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  }
}

/**
 * Drop every historical mirror trigger, re-install `triggers` (a snapshot from
 * `readCanonicalMessageFtsTriggers`), and verify the result is that snapshot.
 */
export function restoreMessageFtsTriggers(db: SqliteDatabase, triggers: readonly TriggerDefinition[]): void {
  dropMessageFtsTriggers(db);
  for (const trigger of triggers) db.exec(trigger.sql);
  const installed = readMirrorTriggers(db);
  if (JSON.stringify(installed) !== JSON.stringify(triggers)) {
    throw new Error('ai_agent_messages_fts triggers differ from the schema snapshot after restore');
  }
}

/** Remove every index entry. Only valid while no mirror triggers are installed. */
export function clearMessageFtsIndex(db: SqliteDatabase): void {
  db.exec(`INSERT INTO ai_agent_messages_fts(ai_agent_messages_fts) VALUES ('delete-all')`);
}

/** Reseed rows with lo < id <= hi. Only valid while no mirror triggers are installed. */
export function prepareMessageFtsReseedChunk(db: SqliteDatabase) {
  return db.prepare(
    `INSERT INTO ai_agent_messages_fts(rowid, searchable_text)
       SELECT id, searchable_text FROM ai_agent_messages
       WHERE searchable_text IS NOT NULL AND id > ? AND id <= ?`,
  );
}

export interface MessageFtsCoverage {
  /** Base rows with non-NULL searchable_text (what the index must contain). */
  expected: number;
  /** Rows the index has a docsize record for. */
  indexed: number;
  /** Up to 20 base ids with searchable text but no index entry. */
  missing: number[];
  /** Up to 20 index rowids with no searchable base row. */
  unexpected: number[];
}

/**
 * Compare the index's document set with the base table's sparse contract.
 * The same comparison gates migration 57; this version reports the ids.
 *
 * Neither `PRAGMA integrity_check` nor FTS5 'integrity-check' detects lost
 * documents, `rank=1` rejects a valid sparse index, and
 * `SELECT count(*) FROM <fts>` reads the content table, not the index. The
 * docsize shadow table has exactly one row per indexed document.
 */
export function measureMessageFtsCoverage(db: SqliteDatabase): MessageFtsCoverage {
  const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  const ids = (sql: string) => (db.prepare(sql).all() as Array<{ id: number }>).map((r) => r.id);
  return {
    expected: count('SELECT count(*) AS n FROM ai_agent_messages WHERE searchable_text IS NOT NULL'),
    indexed: count('SELECT count(*) AS n FROM ai_agent_messages_fts_docsize'),
    missing: ids(
      `SELECT id FROM ai_agent_messages WHERE searchable_text IS NOT NULL
       EXCEPT SELECT id FROM ai_agent_messages_fts_docsize
       ORDER BY id LIMIT 20`,
    ),
    unexpected: ids(
      `SELECT id FROM ai_agent_messages_fts_docsize
       EXCEPT SELECT id FROM ai_agent_messages WHERE searchable_text IS NOT NULL
       ORDER BY id LIMIT 20`,
    ),
  };
}

export function assertMessageFtsCoverage(db: SqliteDatabase): MessageFtsCoverage {
  const coverage = measureMessageFtsCoverage(db);
  if (
    coverage.expected !== coverage.indexed ||
    coverage.missing.length > 0 ||
    coverage.unexpected.length > 0
  ) {
    throw new Error(
      `ai_agent_messages_fts coverage mismatch: expected ${coverage.expected} documents, ` +
        `indexed ${coverage.indexed}; missing ids [${coverage.missing.join(', ')}], ` +
        `unexpected ids [${coverage.unexpected.join(', ')}]`,
    );
  }
  // Internal consistency (postings vs docsize and structure records). Without
  // rank=1 this does not consult the content table, so it is valid here.
  db.exec(`INSERT INTO ai_agent_messages_fts(ai_agent_messages_fts) VALUES ('integrity-check')`);
  return coverage;
}
