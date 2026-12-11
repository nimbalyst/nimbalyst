/**
 * Test support for the ai_agent_messages_fts mirror (#2110).
 *
 * `mirrorDiff` compares the live external-content index against an
 * independent oracle: a plain FTS5 table with the same tokenizer, filled from
 * `ai_agent_messages WHERE searchable_text IS NOT NULL`. It compares exact
 * postings (fts5vocab 'instance': term, doc, column, offset), per-document
 * sizes (docsize), and bm25 ranking for sample terms. Neither
 * `PRAGMA integrity_check` nor FTS5 'integrity-check' can stand in for this:
 * both pass on an index that has lost documents.
 */
import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import { runMigrations } from '../MigrationRunner';

export const SCHEMA_DIR = path.resolve(__dirname, '..', 'schemas');

/** The functions SQLiteDatabase registers; some migrations reference them. */
export function registerAppFunctions(db: SqliteDatabase): void {
  db.function('unicode_lower', { deterministic: true }, (value: unknown) =>
    typeof value === 'string' ? value.toLowerCase() : value,
  );
  db.function('to_timestamp', (seconds: number) => new Date(Number(seconds) * 1000).toISOString());
  db.function('jsonb_strip_nulls', (value: unknown) => value);
}

/** Fresh database at the current schema, with one session for message rows. */
export function openMigratedDb(file = ':memory:'): SqliteDatabase {
  const db = new Database(file);
  if (file !== ':memory:') db.pragma('journal_mode = WAL');
  registerAppFunctions(db);
  runMigrations(db, SCHEMA_DIR);
  db.prepare(`INSERT OR IGNORE INTO ai_sessions (id, provider, title) VALUES ('s', 'claude-code', 't')`).run();
  return db;
}

/**
 * The AFTER UPDATE trigger the bulk-copy migrator re-created before #2110
 * (identical to migration 0007's). Historical fixture, not a definition.
 */
export const LEGACY_MIGRATOR_AU_TRIGGER = `CREATE TRIGGER IF NOT EXISTS ai_agent_messages_au AFTER UPDATE ON ai_agent_messages
BEGIN
  INSERT INTO ai_agent_messages_fts(ai_agent_messages_fts, rowid, searchable_text)
    VALUES('delete', old.id, old.searchable_text);
  INSERT INTO ai_agent_messages_fts(rowid, searchable_text)
    SELECT new.id, new.searchable_text WHERE new.searchable_text IS NOT NULL;
END;`;

/**
 * Put a migrated database back into a pre-#2110 state: migration 57 not
 * recorded, and the trigger set an upgraded install actually has.
 *   split: 0008's au_delete/au_insert pair (every SQLite install since 0008)
 *   mixed: split pair plus the legacy AU trigger (PGLite-converted installs)
 */
export function installLegacyTriggers(db: SqliteDatabase, mode: 'split' | 'mixed'): void {
  db.exec('DELETE FROM _migrations WHERE version >= 57');
  for (const name of ['ai_agent_messages_au', 'ai_agent_messages_au_delete', 'ai_agent_messages_au_insert']) {
    db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  }
  db.exec(fs.readFileSync(path.join(SCHEMA_DIR, '0008_guard_fts_triggers.sql'), 'utf8'));
  if (mode === 'mixed') db.exec(LEGACY_MIGRATOR_AU_TRIGGER);
}

export function insertMessage(db: SqliteDatabase, searchableText: string | null, id?: number): number {
  const info = db
    .prepare(
      `INSERT INTO ai_agent_messages (id, session_id, source, direction, content, searchable_text, message_kind)
       VALUES (?, 's', 'claude-code', 'output', 'raw', ?, 'meta')`,
    )
    .run(id ?? null, searchableText);
  return Number(info.lastInsertRowid);
}

export function mirrorTriggerNames(db: SqliteDatabase): string[] {
  return (
    db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'ai_agent_messages' ORDER BY name`,
      )
      .all() as Array<{ name: string }>
  ).map((r) => r.name);
}

export function baseSnapshot(db: SqliteDatabase): unknown[] {
  return db.prepare('SELECT * FROM ai_agent_messages ORDER BY id').all();
}

const RANK_TERMS = ['alpha', 'beta', 'gamma', 'delta', 'shared'];

export interface MirrorDiff {
  missingDocs: number[];
  unexpectedDocs: number[];
  docsizeMismatch: number[];
  postingsOnlyInMirror: number;
  postingsOnlyInOracle: number;
  rankingMismatch: string[];
}

export function mirrorDiff(db: SqliteDatabase): MirrorDiff {
  db.exec(`
    DROP TABLE IF EXISTS temp.fts_oracle;
    DROP TABLE IF EXISTS temp.fts_oracle_vocab;
    DROP TABLE IF EXISTS temp.fts_mirror_vocab;
    CREATE VIRTUAL TABLE temp.fts_oracle USING fts5(searchable_text, tokenize='porter unicode61');
    INSERT INTO temp.fts_oracle(rowid, searchable_text)
      SELECT id, searchable_text FROM main.ai_agent_messages WHERE searchable_text IS NOT NULL;
    CREATE VIRTUAL TABLE temp.fts_oracle_vocab USING fts5vocab(temp, fts_oracle, 'instance');
    CREATE VIRTUAL TABLE temp.fts_mirror_vocab USING fts5vocab(main, ai_agent_messages_fts, 'instance');
  `);
  const ids = (sql: string) => (db.prepare(sql).all() as Array<{ id: number }>).map((r) => r.id);
  const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  const diff: MirrorDiff = {
    missingDocs: ids(`SELECT id FROM temp.fts_oracle_docsize EXCEPT SELECT id FROM main.ai_agent_messages_fts_docsize`),
    unexpectedDocs: ids(`SELECT id FROM main.ai_agent_messages_fts_docsize EXCEPT SELECT id FROM temp.fts_oracle_docsize`),
    docsizeMismatch: ids(
      `SELECT o.id FROM temp.fts_oracle_docsize o JOIN main.ai_agent_messages_fts_docsize m ON m.id = o.id WHERE m.sz IS NOT o.sz`,
    ),
    postingsOnlyInMirror: count(
      `SELECT count(*) AS n FROM (SELECT term, doc, col, offset FROM temp.fts_mirror_vocab
        EXCEPT SELECT term, doc, col, offset FROM temp.fts_oracle_vocab)`,
    ),
    postingsOnlyInOracle: count(
      `SELECT count(*) AS n FROM (SELECT term, doc, col, offset FROM temp.fts_oracle_vocab
        EXCEPT SELECT term, doc, col, offset FROM temp.fts_mirror_vocab)`,
    ),
    rankingMismatch: [],
  };
  for (const term of RANK_TERMS) {
    let mirror: unknown;
    try {
      mirror = db
        .prepare(
          `SELECT rowid AS id, round(bm25(ai_agent_messages_fts), 9) AS score FROM main.ai_agent_messages_fts
            WHERE ai_agent_messages_fts MATCH ? ORDER BY score, id`,
        )
        .all(term);
    } catch (error) {
      mirror = `error: ${(error as { code?: string }).code ?? String(error)}`;
    }
    const oracle = db
      .prepare(
        `SELECT rowid AS id, round(bm25(fts_oracle), 9) AS score FROM temp.fts_oracle
          WHERE fts_oracle MATCH ? ORDER BY score, id`,
      )
      .all(term);
    if (JSON.stringify(mirror) !== JSON.stringify(oracle)) diff.rankingMismatch.push(term);
  }
  db.exec(`
    DROP TABLE temp.fts_mirror_vocab;
    DROP TABLE temp.fts_oracle_vocab;
    DROP TABLE temp.fts_oracle;
  `);
  return diff;
}

export const CLEAN_DIFF: MirrorDiff = {
  missingDocs: [],
  unexpectedDocs: [],
  docsizeMismatch: [],
  postingsOnlyInMirror: 0,
  postingsOnlyInOracle: 0,
  rankingMismatch: [],
};
