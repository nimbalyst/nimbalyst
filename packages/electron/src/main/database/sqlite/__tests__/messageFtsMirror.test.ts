// @vitest-environment node
/**
 * Behavior of the ai_agent_messages_fts mirror (#2110) on real FTS5 tables,
 * checked against an independent oracle index (see messageFtsOracle.ts).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import { runMigrations } from '../MigrationRunner';
import { measureMessageFtsCoverage } from '../messageFtsMirror';
import {
  CLEAN_DIFF,
  SCHEMA_DIR,
  baseSnapshot,
  insertMessage,
  installLegacyTriggers,
  mirrorDiff,
  mirrorTriggerNames,
  openMigratedDb,
  registerAppFunctions,
} from './messageFtsOracle';

const open: SqliteDatabase[] = [];
function db(): SqliteDatabase {
  const d = openMigratedDb();
  open.push(d);
  return d;
}
const tmpDirs: string[] = [];
afterEach(() => {
  while (open.length) {
    const d = open.pop()!;
    if (d.open) d.close();
  }
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const MAINTENANCE: Array<[string, string, unknown[]]> = [
  // The reported production statement shapes (messageKindBackfill.ts, toolOutputRetentionPass.ts).
  ['relabel', `UPDATE ai_agent_messages SET message_kind = ? WHERE id IN (?) AND message_kind = 'meta'`, ['tool']],
  ['relabel-and-text', `UPDATE ai_agent_messages SET message_kind = ?, searchable_text = ? WHERE id = ? AND message_kind = 'meta'`, ['system', 'delta shared']],
  ['retention', 'UPDATE ai_agent_messages SET content = ? WHERE id = ?', ['tombstone']],
];

function attempt(fn: () => unknown): string {
  try {
    fn();
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
}

/** A small store with indexed, NULL and empty-string rows, damaged by maintenance under legacy triggers. */
function damagedLegacyDb(mode: 'split' | 'mixed', file = ':memory:'): { d: SqliteDatabase; ids: number[] } {
  const d = openMigratedDb(file);
  open.push(d);
  installLegacyTriggers(d, mode);
  const ids = [
    insertMessage(d, 'alpha shared'),
    insertMessage(d, 'beta shared'),
    insertMessage(d, null),
    insertMessage(d, ''),
    insertMessage(d, 'gamma'),
  ];
  // Content-only and same-text writes: both legacy sets drop these documents.
  d.prepare('UPDATE ai_agent_messages SET content = ? WHERE id = ?').run('tombstone', ids[0]);
  d.prepare('UPDATE ai_agent_messages SET searchable_text = searchable_text WHERE id = ?').run(ids[1]);
  return { d, ids };
}

describe('message FTS mirror on a freshly migrated database', () => {
  it('keeps the index exact across every searchable_text transition, then delete', () => {
    const transitions: Array<[string | null, string | null]> = [
      [null, null],
      [null, 'beta'],
      ['alpha', null],
      ['alpha', 'beta'],
      ['alpha', 'alpha'],
      ['', null],
      [null, ''],
      ['', 'beta'],
      ['alpha', ''],
    ];
    for (const [before, after] of transitions) {
      const d = db();
      // Neighbours keep the index non-trivial: an indexed row and a NULL row.
      insertMessage(d, 'gamma shared');
      insertMessage(d, null);
      const id = insertMessage(d, before);
      d.prepare('UPDATE ai_agent_messages SET searchable_text = ? WHERE id = ?').run(after, id);
      expect({ before, after, diff: mirrorDiff(d) }).toEqual({ before, after, diff: CLEAN_DIFF });
      d.prepare('DELETE FROM ai_agent_messages WHERE id = ?').run(id);
      expect({ before, after, diff: mirrorDiff(d) }).toEqual({ before, after, diff: CLEAN_DIFF });
    }
  });

  it('installs exactly the canonical trigger set; no split variants', () => {
    expect(mirrorTriggerNames(db())).toEqual(['ai_agent_messages_ad', 'ai_agent_messages_ai', 'ai_agent_messages_au']);
  });

  it('keeps the index exact through every maintenance statement on NULL, empty and indexed rows', () => {
    for (const before of [null, '', 'alpha shared']) {
      for (const [name, sql, args] of MAINTENANCE) {
        const d = db();
        insertMessage(d, 'gamma shared');
        const id = insertMessage(d, before);
        expect({ name, before, result: attempt(() => d.prepare(sql).run(...args, id)) }).toEqual({ name, before, result: 'ok' });
        expect({ name, before, diff: mirrorDiff(d) }).toEqual({ name, before, diff: CLEAN_DIFF });
      }
    }
  });

  it('moves the index entry when a row id changes', () => {
    const d = db();
    const id = insertMessage(d, 'alpha shared');
    insertMessage(d, null);
    d.prepare('UPDATE ai_agent_messages SET id = ? WHERE id = ?').run(1000, id);
    expect(mirrorDiff(d)).toEqual(CLEAN_DIFF);
  });

  it('rolls the index back with the rows when a multi-row UPDATE fails part-way', () => {
    const d = db();
    const ids = [insertMessage(d, 'alpha'), insertMessage(d, null), insertMessage(d, 'beta')];
    const before = baseSnapshot(d);
    // The third row violates NOT NULL after the first two were rewritten.
    expect(() =>
      d
        .prepare(
          `UPDATE ai_agent_messages SET searchable_text = 'delta shared',
             session_id = CASE WHEN id = ? THEN NULL ELSE session_id END`,
        )
        .run(ids[2]),
    ).toThrow(/NOT NULL/);
    expect(baseSnapshot(d)).toEqual(before);
    expect(mirrorDiff(d)).toEqual(CLEAN_DIFF);
  });
});

describe('legacy trigger sets (the #2110 defect)', () => {
  it('lose documents on content-only and same-text updates, and integrity checks do not notice', () => {
    for (const mode of ['split', 'mixed'] as const) {
      const { d, ids } = damagedLegacyDb(mode);
      const diff = mirrorDiff(d);
      expect({ mode, missing: diff.missingDocs }).toEqual({ mode, missing: [ids[0], ids[1]] });
      // The traps the repair gate must not rely on.
      expect(d.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(attempt(() => d.exec(`INSERT INTO ai_agent_messages_fts(ai_agent_messages_fts) VALUES ('integrity-check')`))).toBe('ok');
      // The production coverage gate does see it.
      expect(measureMessageFtsCoverage(d).missing).toEqual([ids[0], ids[1]]);
    }
  });

  it('mixed set raises SQLITE_CORRUPT_VTAB on maintenance of a NULL-text row', () => {
    const d = openMigratedDb();
    open.push(d);
    installLegacyTriggers(d, 'mixed');
    const id = insertMessage(d, null);
    expect(attempt(() => d.prepare(MAINTENANCE[0][1]).run('tool', id))).toBe('SQLITE_CORRUPT_VTAB');
  });
});

describe('migration 57 repairs pre-fix databases', () => {
  for (const mode of ['split', 'mixed'] as const) {
    it(`${mode}: replaces the triggers, rebuilds lost coverage, leaves base rows untouched`, () => {
      const { d, ids } = damagedLegacyDb(mode);
      const before = baseSnapshot(d);
      expect(mirrorDiff(d)).not.toEqual(CLEAN_DIFF);

      expect(runMigrations(d, SCHEMA_DIR).applied).toContain(57); // the ledger is rewound to before 57, so later migrations reapply too

      expect(baseSnapshot(d)).toEqual(before);
      expect(mirrorTriggerNames(d)).toEqual(['ai_agent_messages_ad', 'ai_agent_messages_ai', 'ai_agent_messages_au']);
      expect(mirrorDiff(d)).toEqual(CLEAN_DIFF);
      // Maintenance on every row kind now succeeds and keeps the index exact.
      for (const id of ids) {
        for (const [, sql, args] of MAINTENANCE) {
          expect(attempt(() => d.prepare(sql).run(...args, id))).toBe('ok');
        }
      }
      expect(mirrorDiff(d)).toEqual(CLEAN_DIFF);
    });
  }

  it('is a no-op on reopen', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-fts-reopen-'));
    tmpDirs.push(dir);
    const file = path.join(dir, 'db.sqlite');
    const { d } = damagedLegacyDb('mixed', file);
    expect(runMigrations(d, SCHEMA_DIR).applied).toContain(57); // the ledger is rewound to before 57, so later migrations reapply too
    const rows = baseSnapshot(d);
    d.close();

    const reopened = new Database(file);
    open.push(reopened);
    registerAppFunctions(reopened);
    expect(runMigrations(reopened, SCHEMA_DIR).applied).toEqual([]);
    expect(baseSnapshot(reopened)).toEqual(rows);
    expect(mirrorDiff(reopened)).toEqual(CLEAN_DIFF);
  });

  it('a failure before the completion marker rolls everything back; the next launch retries', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-fts-retry-'));
    tmpDirs.push(dir);
    const file = path.join(dir, 'db.sqlite');
    const { d } = damagedLegacyDb('mixed', file);
    const rows = baseSnapshot(d);
    const damage = mirrorDiff(d);
    const triggers = mirrorTriggerNames(d);
    // Fail at the last step of migration 57, after the whole rebuild ran.
    d.exec(`CREATE TRIGGER inject_fail BEFORE INSERT ON _migrations WHEN new.version = 57
            BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    expect(() => runMigrations(d, SCHEMA_DIR)).toThrow(/injected failure/);
    d.close();

    // Second launch: nothing from the failed attempt survived.
    const relaunch = new Database(file);
    open.push(relaunch);
    registerAppFunctions(relaunch);
    expect(relaunch.prepare('SELECT version FROM _migrations WHERE version = 57').get()).toBeUndefined();
    expect(mirrorTriggerNames(relaunch)).toEqual(triggers);
    expect(mirrorDiff(relaunch)).toEqual(damage);
    expect(baseSnapshot(relaunch)).toEqual(rows);

    relaunch.exec('DROP TRIGGER inject_fail');
    expect(runMigrations(relaunch, SCHEMA_DIR).applied).toContain(57); // the ledger is rewound to before 57, so later migrations reapply too
    expect(mirrorDiff(relaunch)).toEqual(CLEAN_DIFF);
    expect(baseSnapshot(relaunch)).toEqual(rows);
  });

  it('the 0057 coverage gate aborts and rolls back when the rebuilt index disagrees with the base table', () => {
    // A schema dir whose 0057 plants a stray index entry just before the gate.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-fts-gate-'));
    tmpDirs.push(dir);
    for (const file of fs.readdirSync(SCHEMA_DIR)) fs.copyFileSync(path.join(SCHEMA_DIR, file), path.join(dir, file));
    const gateFile = path.join(dir, '0057_repair_message_fts_mirror.sql');
    const gateStart = "INSERT INTO ai_agent_messages_fts(ai_agent_messages_fts) VALUES ('integrity-check');";
    const original = fs.readFileSync(gateFile, 'utf8');
    expect(original).toContain(gateStart);
    fs.writeFileSync(
      gateFile,
      original.replace(gateStart, `INSERT INTO ai_agent_messages_fts(rowid, searchable_text) VALUES (999999, 'stray');\n${gateStart}`),
    );

    const { d } = damagedLegacyDb('split');
    const rows = baseSnapshot(d);
    const damage = mirrorDiff(d);
    const triggers = mirrorTriggerNames(d);
    expect(() => runMigrations(d, dir)).toThrow(/CHECK constraint failed: ai_agent_messages_fts_coverage/);
    expect(d.prepare('SELECT version FROM _migrations WHERE version = 57').get()).toBeUndefined();
    expect(mirrorTriggerNames(d)).toEqual(triggers);
    expect(mirrorDiff(d)).toEqual(damage);
    expect(baseSnapshot(d)).toEqual(rows);
  });
});
