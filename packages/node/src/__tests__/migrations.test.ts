// @vitest-environment node
/**
 * The headless node derives its migration list from the schema directory's
 * filenames instead of importing `packages/electron`'s `getMigrations()` (which
 * would re-create the cross-package source edge slice 2a removed). That is only
 * safe while every entry in `getMigrations()` is a plain `sqlFile` whose name
 * matches its filename.
 *
 * Nothing about a new `run:` or inline `sql:` migration looks wrong at the
 * callsite, and the node would simply skip it -- producing a database that is
 * silently a schema version behind while both sides report success. This is the
 * assertion that turns that into a failure here.
 */
import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import { getMigrations } from '../../../electron/src/main/database/sqlite/MigrationRunner';
import {
  CLEAN_DIFF,
  baseSnapshot,
  insertMessage,
  installLegacyTriggers,
  mirrorDiff,
  openMigratedDb,
} from '../../../electron/src/main/database/sqlite/__tests__/messageFtsOracle';
import { deriveMigrations, resolveSchemaDir, runMigrations } from '../db/migrations.js';

describe('derived migration list', () => {
  it('matches the Electron package\'s getMigrations() exactly', () => {
    const schemaDir = resolveSchemaDir();

    const derived = deriveMigrations(schemaDir).map((m) => ({
      version: m.version,
      name: m.name,
      file: path.basename(m.sqlFile),
    }));

    const authoritative = getMigrations(schemaDir).map((m) => {
      // A migration that is not a plain SQL file cannot be derived from a
      // filename, so record it in a shape that can never match.
      if (!m.sqlFile) {
        return { version: m.version, name: m.name, file: '<not a sqlFile migration>' };
      }
      return { version: m.version, name: m.name, file: path.basename(m.sqlFile) };
    });

    expect(derived).toEqual(authoritative);
  });

  it('resolves the schema directory the desktop app actually ships', () => {
    expect(resolveSchemaDir()).toMatch(
      /packages[/\\]electron[/\\]src[/\\]main[/\\]database[/\\]sqlite[/\\]schemas$/,
    );
  });

  it('prefers the published package\'s own copy, even inside a checkout', () => {
    // packages/node/package-dist/dist/chunks: the last in-repo candidate also exists from there.
    const packages = mkdtempSync(path.join(os.tmpdir(), 'nimbalyst-schemas-'));
    try {
      const chunks = path.join(packages, 'package-dist/dist/chunks');
      const own = path.join(packages, 'package-dist/schemas');
      const inRepo = path.join(packages, 'electron/src/main/database/sqlite/schemas');
      for (const dir of [chunks, own, inRepo]) mkdirSync(dir, { recursive: true });
      expect(resolveSchemaDir(undefined, chunks)).toBe(own);
      rmSync(own, { recursive: true });
      expect(resolveSchemaDir(undefined, chunks)).toBe(inRepo);
    } finally {
      rmSync(packages, { recursive: true, force: true });
    }
  });
});

/** Trigger and FTS table definitions as stored in the schema. */
function mirrorSchema(db: SqliteDatabase): unknown[] {
  return db
    .prepare(
      `SELECT type, name, sql FROM sqlite_master
        WHERE tbl_name IN ('ai_agent_messages', 'ai_agent_messages_fts') AND type IN ('trigger', 'table')
        ORDER BY type, name`,
    )
    .all();
}

describe('headless runner repairs the message FTS mirror (#2110)', () => {
  for (const mode of ['split', 'mixed'] as const) {
    it(`${mode}: applies 0057 to a damaged legacy index with the same result as the Electron runner`, () => {
      const schemaDir = resolveSchemaDir();
      const db = new Database(':memory:');
      runMigrations(db, schemaDir);
      db.prepare(`INSERT INTO ai_sessions (id, provider, title) VALUES ('s', 'claude-code', 't')`).run();
      installLegacyTriggers(db, mode);
      const ids = [insertMessage(db, 'alpha shared'), insertMessage(db, null), insertMessage(db, ''), insertMessage(db, 'beta')];
      db.prepare('UPDATE ai_agent_messages SET content = ? WHERE id = ?').run('tombstone', ids[0]);
      expect(mirrorDiff(db).missingDocs).toEqual([ids[0]]);
      const rows = baseSnapshot(db);

      expect(runMigrations(db, schemaDir).applied).toContain(57); // the ledger is rewound to before 57, so later migrations reapply too

      expect(baseSnapshot(db)).toEqual(rows);
      expect(mirrorDiff(db)).toEqual(CLEAN_DIFF);
      const electron = openMigratedDb();
      expect(mirrorSchema(db)).toEqual(mirrorSchema(electron));
      electron.close();
      // Maintenance that raised SQLITE_CORRUPT_VTAB (mixed) or dropped documents (split).
      for (const id of ids) {
        db.prepare(`UPDATE ai_agent_messages SET message_kind = 'tool' WHERE id IN (?) AND message_kind = 'meta'`).run(id);
      }
      expect(mirrorDiff(db)).toEqual(CLEAN_DIFF);
      expect(runMigrations(db, schemaDir).applied).toEqual([]);
      db.close();
    });
  }

  it('rolls 0057 back on failure and applies it on the next run', () => {
    const schemaDir = resolveSchemaDir();
    const db = new Database(':memory:');
    runMigrations(db, schemaDir);
    db.prepare(`INSERT INTO ai_sessions (id, provider, title) VALUES ('s', 'claude-code', 't')`).run();
    installLegacyTriggers(db, 'split');
    const id = insertMessage(db, 'alpha shared');
    db.prepare('UPDATE ai_agent_messages SET content = ? WHERE id = ?').run('tombstone', id);
    const damage = mirrorDiff(db);
    db.exec(`CREATE TRIGGER inject_fail BEFORE INSERT ON _migrations WHEN new.version = 57
             BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);

    expect(() => runMigrations(db, schemaDir)).toThrow(/injected failure/);
    expect(db.prepare('SELECT version FROM _migrations WHERE version = 57').get()).toBeUndefined();
    expect(mirrorDiff(db)).toEqual(damage);

    db.exec('DROP TRIGGER inject_fail');
    expect(runMigrations(db, schemaDir).applied).toContain(57); // the ledger is rewound to before 57, so later migrations reapply too
    expect(mirrorDiff(db)).toEqual(CLEAN_DIFF);
    db.close();
  });
});
