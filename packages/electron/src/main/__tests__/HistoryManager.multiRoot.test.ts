// @vitest-environment node
/**
 * A project can span several folders, so "the files in this workspace" is no
 * longer "the files under one path prefix". Every pending-review query keyed on
 * `file_path LIKE workspacePath || '%'` silently skipped anything under an
 * attached folder: the review dots never appeared for those files, the pending
 * count under-reported, and "Clear all pending" left their rows pending
 * forever -- the same stale-badge failure #1403 set out to kill, reached
 * through a different door.
 *
 * These run against a REAL SQLite database rather than the fake-query harness
 * the sibling HistoryManager tests use. The change under test is the shape of
 * the SQL itself, and a regex-interpreting fake cannot tell a correct OR-of-
 * roots predicate from a broken one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import { lstat } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { gzipSync } from 'node:zlib';
import { PGlite } from '@electric-sql/pglite';
import { runTransactionStatements, type TransactionStatement } from '../database/transactionStatements';
import { reviewFromEditor, receiveReviewResponse } from '../history/bulkReview';
import type { PendingCleared, ReviewAttachment, ReviewRequest, ReviewResponse } from '../../shared/ipc/bulkReview';

vi.mock('fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, lstat: vi.fn(actual.lstat) };
});

vi.mock('electron', async () => ({
  app: {
    getPath: (await import('../../../test-stubs/privateUserData')).testApp.getPath,
    getName: vi.fn(() => 'test-app'),
    getVersion: vi.fn(() => '1.0.0'),
    on: vi.fn(),
  },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
}));

// The roots list is the whole point of the change; drive it per test.
const roots = vi.fn<(workspacePath: string) => string[]>((w) => [w]);
vi.mock('../utils/store', () => ({
  getWorkspaceRoots: (workspacePath: string) => roots(workspacePath),
  getAppSetting: vi.fn(() => undefined),
}));

// Point the database singleton at a real SQLite instance.
const db = { current: null as any, engine: 'sqlite' };
vi.mock('../database/PGLiteDatabaseWorker', () => ({
  database: {
    isInitialized: () => db.current !== null,
    initialize: async () => {},
    // `md()` builds its WHERE predicates from this; getting it wrong picks the
    // dialect whose expression indexes never match.
    getEngine: () => db.engine,
    query: (sql: string, params?: unknown[]) => db.current.query(sql, params),
    runTransaction: (statements: unknown[]) => db.current.runTransaction(statements),
  },
}));

import { SQLiteDatabase } from '../database/sqlite/SQLiteDatabase';
import { HistoryManager } from '../HistoryManager';
import { windows } from '../window/windowState';

const SCHEMA_DIR = path.resolve(__dirname, '..', 'database', 'sqlite', 'schemas');

const PRIMARY = '/proj/primary';
const ATTACHED = '/elsewhere/attached-repo';
const SESSION = 'session-1';

describe('HistoryManager across multiple workspace roots', () => {
  let tmp: string;
  let sqlite: SQLiteDatabase;
  let history: HistoryManager;

  async function seedPending(filePath: string): Promise<void> {
    await sqlite.query(
      `INSERT INTO document_history (workspace_id, file_path, timestamp, content, metadata)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        // Deliberately the file's own directory, not the workspace root: real
        // rows carry that shape, which is why workspace_id cannot be the key.
        path.dirname(filePath),
        filePath,
        Date.now(),
        gzipSync('baseline'),
        JSON.stringify({ type: 'pre-edit', status: 'pending-review', sessionId: SESSION, tagId: 'current' }),
      ],
    );
  }

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-history-multiroot-'));
    sqlite = new SQLiteDatabase({
      dbDir: path.join(tmp, 'sqlite-db'),
      schemaDir: SCHEMA_DIR,
      log: () => {
        /* quiet */
      },
    });
    await sqlite.initialize();
    db.current = sqlite;

    roots.mockImplementation((w) => (w === PRIMARY ? [PRIMARY, ATTACHED] : [w]));
    history = new HistoryManager();

    await seedPending(`${PRIMARY}/src/a.ts`);
    await seedPending(`${ATTACHED}/src/b.ts`);
    // A third root the workspace does NOT span, to prove the predicate is
    // scoped rather than simply matching everything.
    await seedPending('/unrelated/c.ts');
  });

  afterEach(async () => {
    windows.clear();
    db.current = null;
    await sqlite.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('counts pending files under an attached folder', async () => {
    expect(await history.getPendingCount(PRIMARY)).toBe(2);
  });

  it('leaves session reviews pending when an editor window cannot confirm its drafts', async () => {
    windows.set(1, {
      isDestroyed: () => false,
      webContents: { id: 1, send: () => { throw new Error('renderer unavailable'); } },
    } as unknown as Electron.BrowserWindow);
    const result = await history.clearPendingForSession(PRIMARY, SESSION);
    expect(result.count).toBe(0);
    expect(await history.getPendingCountForSession(PRIMARY, SESSION)).toBe(2);
  });

  const open = `${PRIMARY}/src/a.ts`;
  const closed = `${ATTACHED}/src/b.ts`;
  function addWindow(
    id: number,
    inspect: (filePath: string) => ReviewAttachment[] | null,
    save?: (request: Extract<ReviewRequest, { kind: 'keep' }>, sender: Electron.WebContents) => Promise<boolean>,
  ) {
    const cleared: PendingCleared[] = [];
    const sender = {
      id,
      send: (channel: string, data: ReviewRequest | PendingCleared) => {
        if (channel === 'history:pending-cleared') {
          cleared.push(data as PendingCleared);
          return;
        }
        const request = data as ReviewRequest;
        const answer = (result: ReviewResponse) => receiveReviewResponse(sender, request.requestId, result);
        if (request.kind === 'inspect') answer(request.files.map(inspect));
        else if (save) void save(request, sender).then(answer, () => answer(false));
        else answer(false);
      },
    } as unknown as Electron.WebContents;
    windows.set(id, { webContents: sender, isDestroyed: () => false } as Electron.BrowserWindow);
    return cleared;
  }
  const attachment = (id: string, dirty: boolean): ReviewAttachment =>
    ({ id, tagId: 'current', dirty, revision: 7, busy: false });

  it('saves through the sole dirty owner across windows and only notifies the clean peer', async () => {
    const clean = attachment('clean', false);
    const draft = attachment('draft', true);
    const events = addWindow(1, file => file === open ? [clean] : []);
    const save = vi.fn(async (request: Extract<ReviewRequest, { kind: 'keep' }>, sender: Electron.WebContents) => {
      draft.busy = true;
      draft.revision++; // concurrent owner typing is retained by the model
      await reviewFromEditor(sender, open, 'current', request.requestId, capture =>
        history.updateTagStatus(open, 'current', 'reviewed', PRIMARY, capture));
      return false; // A newer edit is still dirty, even though this tag committed.
    });
    addWindow(2, file => file === open ? [draft] : [], save);
    const result = await history.clearPendingForSession(PRIMARY, SESSION);
    expect(result.clearedFiles.sort()).toEqual([closed, open]);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].owner).toMatchObject({ id: 'draft', revision: 7 });
    expect(events[0].completed.find(c => c.filePath === open)).toEqual({
      filePath: open, tagId: 'current', sessionId: SESSION, recipients: [{ id: 'clean', revision: 7 }],
    });
    expect(await history.getPendingCountForSession(PRIMARY, SESSION)).toBe(0);
  });

  it.each(['conflict', 'busy', 'failed save', 'typed before dispatch', 'typed during save', 'maintenance'])(
    'leaves only the unsafe file pending after %s', async scenario => {
      const first = attachment('first', scenario === 'conflict');
      const second = attachment('second', true);
      first.busy = scenario === 'busy';
      let probes = 0;
      const events = addWindow(1, file => {
        if (file !== open) return [];
        if (++probes === 2 && scenario === 'typed before dispatch') first.revision++;
        return [first];
      });
      const save = vi.fn(async (request: Extract<ReviewRequest, { kind: 'keep' }>, sender: Electron.WebContents) => {
        if (scenario === 'failed save') return false;
        if (scenario === 'typed during save') first.dirty = true;
        await reviewFromEditor(sender, open, 'current', request.requestId, capture =>
          history.updateTagStatus(open, 'current', 'reviewed', PRIMARY, capture));
        return true;
      });
      addWindow(2, file => file === open ? [second] : [], save);
      expect(await history.getPendingFilesForSession(PRIMARY, SESSION)).toHaveLength(2);
      const result = scenario === 'maintenance'
        ? await history.clearAllPending(PRIMARY)
        : await history.clearPendingForSession(PRIMARY, SESSION);
      expect(result).toEqual({ count: 1, clearedFiles: [closed], skippedFiles: [open] });
      expect(events[0].clearedFiles).toEqual([closed]);
      expect(save).toHaveBeenCalledTimes(['failed save', 'typed during save'].includes(scenario) ? 1 : 0);
      expect(await history.getPendingFilesForSession(PRIMARY, SESSION)).toEqual([open]);
      expect(await history.getPendingCountForSession(PRIMARY, SESSION)).toBe(1);
    });

  it('never sweeps in a new tag between the scan and the closed-file update', async () => {
    let change: Promise<unknown> | undefined;
    addWindow(1, file => {
      if (file === open && !change) {
        change = sqlite.query(`UPDATE document_history SET metadata = json_set(metadata, '$.tagId', 'new') WHERE file_path = $1`, [file]);
      }
      return [];
    });
    const result = await history.clearPendingForSession(PRIMARY, SESSION);
    await change;
    expect(result).toEqual({ count: 1, clearedFiles: [closed], skippedFiles: [open] });
    expect((await history.getPendingTags(open)).map(tag => tag.id)).toEqual(['new']);
  });

  it('keeps an authoritative edit pending if approval committed during re-attribution', async () => {
    const query = sqlite.query.bind(sqlite);
    let race = true;
    vi.spyOn(sqlite, 'query').mockImplementation(async (sql, params) => {
      if (race && sql.includes("jsonb_set(metadata, '{tagId}'")) {
        race = false;
        await history.updateTagStatus(open, 'current', 'reviewed');
      }
      return query(sql, params);
    });
    await history.createTag(PRIMARY, open, 'next', 'new baseline', SESSION, 'tool', { replaceSpeculative: true });
    expect((await history.getPendingTags(open)).map(tag => [tag.id, tag.content])).toEqual([['next', 'new baseline']]);
    expect(await history.listSnapshots(open)).toHaveLength(2);
  });

  it('bounds a missing reply and rejects a late reviewed-tag request after timeout', async () => {
    vi.useFakeTimers();
    try {
      let late!: () => Promise<void>;
      addWindow(1, file => file === open ? [attachment('draft', true)] : [], (request, sender) => {
        late = () => reviewFromEditor(sender, open, 'current', request.requestId, async () => {});
        return new Promise(() => {});
      });
      const first = history.clearPendingForSession(PRIMARY, SESSION);
      await vi.advanceTimersByTimeAsync(10);
      expect((await history.clearPendingForSession(PRIMARY, SESSION)).count).toBe(0);
      await vi.advanceTimersByTimeAsync(16000);
      expect((await first).skippedFiles).toEqual([open]);
      await expect(late()).rejects.toThrow(/expired/);
      expect(await history.getPendingCountForSession(PRIMARY, SESSION)).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses to rotate a superseded tag after another edit', async () => {
    const file = `${ATTACHED}/src/b.ts`;
    const decision = { expectedTagId: 'older', operationId: 'partial-1' };
    await expect(history.createIncrementalApprovalTag(file, 'old decision', SESSION, decision)).rejects.toThrow();
    const { rows } = await sqlite.query(
      `SELECT metadata->>'tagId' AS tag FROM document_history WHERE file_path = $1 AND metadata->>'status' = 'pending-review'`,
      [file],
    );
    expect(rows).toEqual([{ tag: 'current' }]);
  });

  it('propagates failed history writes and reads without confirming or hiding pending files', async () => {
    await sqlite.exec(`CREATE TRIGGER refuse BEFORE UPDATE ON document_history BEGIN SELECT RAISE(ABORT, 'refused'); END;`);
    await expect(history.clearPendingForSession(PRIMARY, SESSION)).rejects.toThrow(/refused/);
    expect(await history.getPendingCountForSession(PRIMARY, SESSION)).toBe(2);
    vi.spyOn(sqlite, 'query').mockRejectedValueOnce(new Error('cannot read'));
    await expect(history.getDiffBaseline(open)).rejects.toThrow(/cannot read/);
  });

  it('keeps background reads best-effort while refusing to confirm failed review reads', async () => {
    const query = vi.spyOn(sqlite, 'query').mockRejectedValue(new Error('read failed'));
    try {
      await expect(history.listSnapshots(open)).resolves.toEqual([]);
      await expect(history.getPendingTags(open)).resolves.toEqual([]);
      await expect(history.getPendingCount(PRIMARY)).resolves.toBe(0);
      await expect(history.getPendingCountForSession(PRIMARY, SESSION)).resolves.toBe(0);
      await expect(history.getDiffBaseline(open)).rejects.toThrow(/read failed/);
      await expect(history.getPendingFilesForSession(PRIMARY, SESSION)).rejects.toThrow(/read failed/);
      await expect(history.clearPendingForSession(PRIMARY, SESSION)).rejects.toThrow(/read failed/);
    } finally {
      query.mockRestore();
    }
    expect(await history.getPendingFilesForSession(PRIMARY, SESSION)).toHaveLength(2);
  });

  it('retires only the removed worktree without asking or clearing any editor', async () => {
    const removed = path.join(tmp, 'gone_%');
    const file = path.join(removed, 'a.md');
    const sibling = path.join(tmp, 'gone_A', 'b.md');
    fs.mkdirSync(removed);
    await seedPending(file);
    await seedPending(sibling);
    roots.mockImplementation(w => w === removed ? [removed, ATTACHED] : [w]);
    const send = vi.fn(() => { throw new Error('unavailable'); });
    windows.set(1, { isDestroyed: () => false, webContents: { id: 1, send } } as unknown as Electron.BrowserWindow);
    expect((await history.clearAllPending(removed)).count).toBe(0);
    expect(await history.retireRemovedWorktree(removed)).toBe(0);
    send.mockClear();
    fs.rmdirSync(removed);
    vi.mocked(lstat).mockRejectedValueOnce(
      Object.assign(new Error('permission denied'), { code: 'EACCES' }),
    );
    await expect(history.retireRemovedWorktree(removed)).rejects.toThrow(/permission denied/);
    expect(await history.getPendingTags(file)).toHaveLength(1);
    expect(await history.retireRemovedWorktree(removed)).toBe(1);
    expect(await history.retireRemovedWorktree(removed)).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect(await history.getPendingTags(file)).toHaveLength(0);
    expect(await history.listSnapshots(file)).toHaveLength(1);
    expect(await history.getPendingTags(sibling)).toHaveLength(1);
    expect(await history.getPendingTags(closed)).toHaveLength(1);
  });

  it('lists a session pending file under an attached folder', async () => {
    const files = await history.getPendingFilesForSession(PRIMARY, SESSION);
    expect(files.sort()).toEqual([`${ATTACHED}/src/b.ts`, `${PRIMARY}/src/a.ts`]);
  });

  it('clears pending tags under an attached folder and leaves other roots alone', async () => {
    const { count, clearedFiles } = await history.clearAllPending(PRIMARY);
    expect(count).toBe(2);
    expect(clearedFiles.sort()).toEqual([`${ATTACHED}/src/b.ts`, `${PRIMARY}/src/a.ts`]);

    const { rows } = await sqlite.query<{ file_path: string }>(
      `SELECT file_path FROM document_history WHERE metadata->>'status' = 'pending-review'`,
    );
    expect(rows.map((r) => r.file_path)).toEqual(['/unrelated/c.ts']);
  });

  it('still scopes to a single path when the workspace has no attached folders', async () => {
    // A live worktree root need not have a workspace key.
    const { count, clearedFiles } = await history.clearAllPending(ATTACHED);
    expect(count).toBe(1);
    expect(clearedFiles).toEqual([`${ATTACHED}/src/b.ts`]);
  });
});

async function withHistory(engine: string, run: (history: HistoryManager, tmp: string) => Promise<void>) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-history-rotation-'));
  const raw = engine === 'sqlite' ? new SQLiteDatabase({ dbDir: tmp, schemaDir: SCHEMA_DIR }) : new PGlite();
  db.engine = engine;
  try {
    if (raw instanceof PGlite) {
      await raw.waitReady;
      await raw.exec(`CREATE TABLE document_history (
        id SERIAL PRIMARY KEY, workspace_id TEXT NOT NULL, file_path TEXT NOT NULL, content BYTEA NOT NULL,
        size_bytes INTEGER, timestamp BIGINT NOT NULL, version INTEGER DEFAULT 1, metadata JSONB DEFAULT '{}');
        CREATE UNIQUE INDEX idx_history_one_pending_per_file ON document_history(file_path)
          WHERE metadata->>'status' = 'pending-review';`);
      db.current = {
        query: (sql: string, params: unknown[]) => raw.query(sql, params),
        runTransaction: (statements: TransactionStatement[]) =>
          raw.transaction(tx => runTransactionStatements(tx, statements)),
      };
    } else {
      await raw.initialize();
      db.current = raw;
    }
    await run(new HistoryManager(), tmp);
  } finally {
    await raw.close();
    db.current = null;
    db.engine = 'sqlite';
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

it.each(['sqlite', 'pglite'])('%s accepts only verified case aliases and treats wildcard characters literally', engine =>
  withHistory(engine, async (history, tmp) => {
    const stored = path.join(tmp, 'Repo_%');
    const opened = path.join(tmp, 'repo_%');
    fs.mkdirSync(stored);
    // Model the same resolved root on case-sensitive CI volumes.
    if (!fs.existsSync(opened)) fs.symlinkSync(stored, opened, 'junction');
    const file = path.join(stored, 'note.md');
    await history.createTag(stored, file, 'current', 'base', SESSION, 'tool');
    await history.createTag(stored, stored + path.sep + '..' + path.sep + 'elsewhere.md', 'outside', 'base', SESSION, 'tool');
    for (const name of ['repoX%', 'repo_suffix', 'repo_%2']) {
      const sibling = path.join(tmp, name);
      await history.createTag(sibling, path.join(sibling, 'note.md'), name, 'base', SESSION, 'tool');
    }
    expect((await history.listWorkspaceFiles(opened)).map(row => row.path)).toEqual([file]);
    expect(await history.getTaggedFilesForSession(opened, SESSION)).toEqual([file]);
    expect(await history.getPendingCount(opened)).toBe(1);
    expect(await history.getPendingCountForSession(opened, SESSION)).toBe(1);
    expect(await history.getPendingFilesForSession(opened, SESSION)).toEqual([file]);
    expect(await history.getPendingFilesForSession(stored, SESSION)).toEqual([file]);
    expect((await history.clearPendingForSession(opened, SESSION)).clearedFiles).toEqual([file]);
    expect(await history.getPendingFilesForSession(stored, SESSION)).toEqual([]);
    expect(await history.getPendingFilesForSession(opened, SESSION)).toEqual([]);
    expect(await history.getPendingCount(tmp)).toBe(3);
    expect(await history.getPendingTags(stored + path.sep + '..' + path.sep + 'elsewhere.md')).toHaveLength(1);
  }));

it.each(['sqlite', 'pglite'])('%s keeps the winner when two authoritative edits re-attribute one tag', engine =>
  withHistory(engine, async history => {
    const file = '/work/file.md';
    await history.createTag('/work', file, 'initial', 'base', SESSION, 'tool');
    const query = db.current.query.bind(db.current);
    let raced = false;
    let inserts = 0;
    const edit = (tag: string) =>
      history.createTag('/work', file, tag, tag, SESSION, tag, { replaceSpeculative: true });
    db.current.query = async (sql: string, args: unknown[]) => {
      if (!raced && sql.includes("jsonb_set(metadata, '{tagId}'")) {
        raced = true;
        await edit('winner');
      }
      if (sql.includes('INSERT INTO document_history')) inserts++;
      return query(sql, args);
    };
    await edit('loser');
    expect(raced).toBe(true);
    expect(inserts).toBe(0);
    expect((await history.getPendingTags(file)).map(t => [t.id, t.content])).toEqual([['winner', 'base']]);

    // Approval wins instead, and then another new writer fills the slot
    // immediately before the replacement INSERT.
    let retired = false;
    let inserted = false;
    db.current.query = async (sql: string, args: unknown[]) => {
      if (!retired && sql.includes("jsonb_set(metadata, '{tagId}'")) {
        retired = true;
        await history.updateTagStatus(file, 'winner', 'reviewed');
      }
      if (!inserted && sql.includes('INSERT INTO document_history')) {
        inserted = true;
        await edit('newest');
      }
      return query(sql, args);
    };
    await edit('second-loser');
    expect((await history.getPendingTags(file)).map(t => t.id)).toEqual(['newest']);
  }));

it.each(['sqlite', 'pglite'])('%s rolls back failed inserts, retries once and rejects stale final approvals', engine =>
  withHistory(engine, async history => {
    const file = '/base_1/sub/test.md';
    const decision = { expectedTagId: 'start', operationId: 'one' };
    const rotate = () => history.createIncrementalApprovalTag(file, 'remaining', SESSION, decision);
    await history.createTag('/base_1', file, 'start', 'original', SESSION, 'tool');
    await history.createSnapshot(file, 'recoverable draft', 'manual');
    const draft = (await history.listSnapshots(file)).find(s => s.type === 'manual')!;
    expect(await history.loadSnapshot(file, draft.timestamp)).toBe('recoverable draft');

    // Force statement two to fail after statement one retired the original.
    await db.current.query(`CREATE UNIQUE INDEX fail_insert ON document_history (file_path) WHERE metadata->>'type' <> 'manual'`);
    await expect(rotate()).rejects.toThrow();
    expect((await history.getPendingTags(file)).map(tag => tag.id)).toEqual(['start']);
    await db.current.query('DROP INDEX fail_insert');

    const next = await rotate();
    expect(await rotate()).toBe(next);
    await expect(history.createIncrementalApprovalTag(file, 'different', SESSION, decision)).rejects.toThrow();
    await expect(history.updateTagStatus(file, 'start', 'reviewed')).rejects.toThrow(/superseded/);
    await expect(history.updateTagStatus(file, 'missing', 'reviewed')).rejects.toThrow(/superseded/);
    expect(await history.getDiffBaseline(file)).toEqual({ content: 'remaining', tagType: 'incremental-approval' });
    expect(await history.listSnapshots(file)).toHaveLength(3);
    await history.updateTagStatus(file, next, 'reviewed');
    await history.updateTagStatus(file, next, 'reviewed');
    expect(await history.getPendingCountForSession('/base_1', SESSION)).toBe(0);

    await history.createTag('/base_1', file, 'newer', 'new baseline', SESSION, 'tool-2');
    await expect(history.updateTagStatus(file, next, 'reviewed')).rejects.toThrow(/superseded/);
    await expect(rotate()).rejects.toThrow();
    await history.createTag('/baseX1', '/baseX1/sub/test.md', 'outside', '', SESSION, 'tool-3');
    await history.createTag('/Base_1', '/Base_1/sub/test.md', 'case', '', SESSION, 'tool-case');
    await history.createTag('/base_1', '/base_1/other.md', 'outside-session', '', 'other', 'tool-4');
    expect((await history.clearPendingForSession('/base_1', SESSION)).clearedFiles).toEqual([file]);
    expect(await history.getPendingCount('/base_1')).toBe(1);
    expect(await history.getPendingCount('/baseX1')).toBe(1);
    expect(await history.getPendingCount('/Base_1')).toBe(1);
    await history.createTag('/base_1', '/base_1/other.md', 'takeover', 'another edit', SESSION, 'tool-5');
    expect(await history.getPendingCountForSession('/base_1', 'other')).toBe(0);
    expect(await history.getPendingCountForSession('/base_1', SESSION)).toBe(1);
  }));
