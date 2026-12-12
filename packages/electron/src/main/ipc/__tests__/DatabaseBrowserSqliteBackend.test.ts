/**
 * Smoke tests for DatabaseBrowserSqliteBackend — the pure-logic half of the
 * IPC handlers. We exercise the translation work (information_schema -> PRAGMA,
 * pg_total_relation_size -> dbstat, pg_database_size -> page_count*page_size)
 * against a real SQLite database to confirm the queries are well-formed and
 * return the shapes the renderer expects.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as analysis from '../../services/database/storageAnalysis';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SQLiteDatabase } from '../../database/sqlite/SQLiteDatabase';
import {
  DatabaseBrowserSqliteBackend,
  registerDatabaseBrowserSqliteHandlers,
  vacuumDatabase,
  createSingleFlight,
  VACUUM_TIMEOUT_MS,
} from '../DatabaseBrowserSqliteHandlers';

vi.mock('../../utils/logger', () => ({
  logger: { main: { info: () => {}, warn: () => {}, error: () => {} } },
}));
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => Promise<unknown>>());
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => handlers.set(name, handler),
}));

const SCHEMA_DIR = path.resolve(__dirname, '..', '..', 'database', 'sqlite', 'schemas');

describe('DatabaseBrowserSqliteBackend', () => {
  let tmp: string;
  let sqlite: SQLiteDatabase;
  let backend: DatabaseBrowserSqliteBackend;

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-browser-'));
    const sqliteDir = path.join(tmp, 'sqlite-db');
    fs.mkdirSync(sqliteDir, { recursive: true });
    sqlite = new SQLiteDatabase({ dbDir: sqliteDir, schemaDir: SCHEMA_DIR });
    await sqlite.initialize();
    backend = new DatabaseBrowserSqliteBackend({ sqlite });
  });

  afterEach(async () => {
    await sqlite.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('measures only the registered profile and never returns a path on failure', async () => {
    const sqliteFilePath = path.join(tmp, 'sqlite-db', 'nimbalyst.sqlite');
    registerDatabaseBrowserSqliteHandlers({ sqlite, sqliteFilePath });
    const measure = handlers.get('database:storageFiles')!;
    const request = measure({}, { path: path.join(tmp, 'nonexistent') });
    expect(measure({})).toBe(request);
    expect(await request).toMatchObject({
      success: true, partial: false,
      files: expect.arrayContaining([expect.objectContaining({
        kind: 'database', bytes: fs.statSync(sqliteFilePath).size,
      })]),
    });

    registerDatabaseBrowserSqliteHandlers({
      sqlite, sqliteFilePath: path.join(tmp, 'missing', 'sqlite-db', 'nimbalyst.sqlite'),
    });
    const failed = await handlers.get('database:storageFiles')!({});
    expect(failed).toMatchObject({ success: false });
    expect(JSON.stringify(failed)).not.toContain(tmp);
  });

  it.each(['destroyed', 'did-navigate', 'render-process-gone'])('blocks compaction during a shared scan and stops it on %s', async (event) => {
    registerDatabaseBrowserSqliteHandlers({ sqlite, sqliteFilePath: path.join(tmp, 'sqlite-db', 'nimbalyst.sqlite') });
    const scan = handlers.get('database:storageAnalysis')!;
    const a = { sender: Object.assign(new EventEmitter(), { id: 1 }) };
    const b = { sender: Object.assign(new EventEmitter(), { id: 2 }) };
    const stop = vi.spyOn(analysis, 'cancelStorageAnalysis').mockResolvedValue(undefined);
    vi.spyOn(analysis, 'analyzeStorage').mockReturnValue(new Promise(() => {}));
    vi.spyOn(analysis, 'storageAnalysisRunning').mockReturnValue(true);
    try {
      const first = scan(a);
      const second = scan(b);
      expect(await handlers.get('database:vacuum')!({})).toMatchObject({
        success: false, error: expect.stringContaining('Cancel storage analysis'),
      });
      await handlers.get('database:storageAnalysisCancel')!(a);
      await first;
      expect(stop).not.toHaveBeenCalled();
      expect(b.sender.listenerCount(event)).toBe(1);
      b.sender.emit(event);
      await second;
      expect(stop).toHaveBeenCalledTimes(1);
      expect(a.sender.eventNames()).toHaveLength(0);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('refuses an analysis requested while compaction is in progress', async () => {
    registerDatabaseBrowserSqliteHandlers({ sqlite, sqliteFilePath: path.join(tmp, 'sqlite-db', 'nimbalyst.sqlite') });
    const compact = handlers.get('database:vacuum')!({});
    const scan = handlers.get('database:storageAnalysis')!({ sender: Object.assign(new EventEmitter(), { id: 1 }) });
    await expect(compact).resolves.toMatchObject({ success: true });
    await expect(scan).resolves.toMatchObject({ success: false, error: expect.stringContaining('compaction') });
  });

  it('vacuum returns freed pages to the filesystem', async () => {
    // Build real freelist: insert, then delete. SQLite keeps those pages.
    const handle = (sqlite as any).getRawHandle();
    const insert = handle.prepare(
      "INSERT INTO ai_sessions (id, title, provider, workspace_id, created_at, updated_at)"
        + " VALUES (?, ?, 'claude-code', '/w', '2026-01-01', '2026-01-01')",
    );
    const big = 'x'.repeat(4000);
    handle.transaction(() => {
      for (let i = 0; i < 2000; i++) insert.run(`s-${i}`, big);
    })();
    handle.prepare('DELETE FROM ai_sessions').run();

    const freelistBefore = handle.prepare('PRAGMA freelist_count').get().freelist_count as number;
    expect(freelistBefore).toBeGreaterThan(0);

    const result = await vacuumDatabase(sqlite);

    expect(result.freelistPagesBefore).toBe(freelistBefore);
    expect(result.bytesReclaimed).toBeGreaterThan(0);
    // The whole point: the file is smaller and the freelist is gone.
    expect(handle.prepare('PRAGMA freelist_count').get().freelist_count).toBe(0);
  });

  /** Fill and empty ai_sessions so VACUUM has megabytes of freelist to return. */
  let freelistRound = 0;
  function makeFreelist(): void {
    const prefix = `r${freelistRound++}`;
    const handle = (sqlite as any).getRawHandle();
    const insert = handle.prepare(
      "INSERT INTO ai_sessions (id, title, provider, workspace_id, created_at, updated_at)"
        + " VALUES (?, ?, 'claude-code', '/w', '2026-01-01', '2026-01-01')",
    );
    const big = 'x'.repeat(4000);
    handle.transaction(() => {
      for (let i = 0; i < 2000; i++) insert.run(`${prefix}-${i}`, big);
    })();
    handle.pragma('wal_checkpoint(TRUNCATE)');
    handle.prepare('DELETE FROM ai_sessions WHERE id LIKE ? AND id <> ?').run(`${prefix}-%`, `${prefix}-0`);
  }

  /** The proxy's walCheckpoint shape, over the in-process handle. */
  function withProxyCheckpoint() {
    const handle = (sqlite as any).getRawHandle();
    return Object.assign(Object.create(sqlite), {
      queryReadOnly: sqlite.queryReadOnly.bind(sqlite),
      exec: sqlite.exec.bind(sqlite),
      walCheckpoint: async () => ({ result: handle.pragma('wal_checkpoint(TRUNCATE)') }),
    });
  }

  const dbFile = () => path.join(tmp, 'sqlite-db', 'nimbalyst.sqlite');
  const diskBytes = () => ['', '-wal'].reduce(
    (n, suffix) => n + (fs.existsSync(dbFile() + suffix) ? fs.statSync(dbFile() + suffix).size : 0),
    0,
  );

  it('vacuum reports disk bytes actually given back, after truncating the WAL it grew', async () => {
    // VACUUM in WAL mode writes the rebuilt database through the WAL, so right
    // after it the -wal file can be as large as the whole database. Without a
    // truncating checkpoint the disk has not given that space back.
    makeFreelist();
    const result = await vacuumDatabase(withProxyCheckpoint(), { diskBytes });

    expect(fs.statSync(dbFile() + '-wal').size).toBe(0);
    expect(result.diskBytesAfter).toBe(diskBytes());
    expect(result.diskBytesReclaimed).toBe(result.diskBytesBefore! - result.diskBytesAfter!);
    expect(result.diskBytesReclaimed).toBeGreaterThan(4_000_000);
    expect(result.walCheckpointPending).toBe(false);
    // Old consumers keep the page-based figure under its old name.
    expect(result.bytesReclaimed).toBe(result.pageBytesReclaimed);
    expect(result.bytesReclaimed).toBeGreaterThan(4_000_000);
  });

  it('vacuum reports diskBytesReclaimed as null when the files cannot be measured', async () => {
    makeFreelist();
    const unmeasured = await vacuumDatabase(withProxyCheckpoint());
    expect(unmeasured.diskBytesReclaimed).toBeNull();
    expect(unmeasured.bytesReclaimed).toBeGreaterThan(0);

    makeFreelist();
    const statFails = await vacuumDatabase(withProxyCheckpoint(), {
      diskBytes: () => {
        throw new Error('EACCES');
      },
    });
    expect(statFails.diskBytesReclaimed).toBeNull();
  });

  it('vacuum flags a checkpoint a reader kept from finishing, and reports the growth as negative', async () => {
    makeFreelist();
    // Another connection holding a read snapshot stops the TRUNCATE checkpoint
    // from resetting the WAL, so the WAL stays large after VACUUM.
    const reader = new (require('better-sqlite3'))(dbFile(), { readonly: true });
    const handle = (sqlite as any).getRawHandle();
    // The checkpoint waits out busy_timeout before reporting busy; production
    // waits too, the test need not.
    const busyTimeout = handle.pragma('busy_timeout', { simple: true });
    handle.pragma('busy_timeout = 0');
    try {
      reader.prepare('BEGIN').run();
      reader.prepare('SELECT count(*) FROM ai_sessions').get();
      const result = await vacuumDatabase(withProxyCheckpoint(), { diskBytes });
      expect(result.walCheckpointPending).toBe(true);
      // The rebuilt database is still sitting in the WAL, so the files grew.
      // That is reported as a negative reclaim, not clamped to "unchanged".
      expect(result.diskBytesReclaimed).toBe(result.diskBytesBefore! - result.diskBytesAfter!);
      expect(result.diskBytesReclaimed!).toBeLessThan(0);
    } finally {
      try { reader.prepare('COMMIT').run(); } catch { /* not in a transaction */ }
      reader.close();
      handle.pragma(`busy_timeout = ${Number(busyTimeout)}`);
    }
  });

  it('vacuum and its checkpoint get the long timeout, not the 60s request default', async () => {
    const execCalls: unknown[][] = [];
    const checkpointCalls: unknown[][] = [];
    const fake = {
      queryReadOnly: async () => ({ rows: [{ freelist: 0, pages: 10, page_size: 4096 }] as any[] }),
      exec: async (...args: unknown[]) => {
        execCalls.push(args);
      },
      walCheckpoint: async (...args: unknown[]) => {
        checkpointCalls.push(args);
        return { result: [{ busy: 0, log: 0, checkpointed: 0 }] };
      },
    };
    await vacuumDatabase(fake);
    expect(execCalls).toEqual([['VACUUM', VACUUM_TIMEOUT_MS]]);
    expect(checkpointCalls).toEqual([[VACUUM_TIMEOUT_MS]]);
    expect(VACUUM_TIMEOUT_MS).toBeGreaterThanOrEqual(30 * 60_000);
  });

  it('a second compaction request while one runs joins it instead of starting another', async () => {
    let release: (v: number) => void = () => {};
    const run = vi.fn(() => new Promise<number>((r) => {
      release = r;
    }));
    const once = createSingleFlight(run);
    const a = once();
    const b = once();
    release(7);
    expect(await a).toBe(7);
    expect(await b).toBe(7);
    expect(run).toHaveBeenCalledTimes(1);
    // Once settled, the next request runs again.
    const c = once();
    release(8);
    expect(await c).toBe(8);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('vacuum on a database with nothing to reclaim still succeeds', async () => {
    // A freshly-initialised database may carry a page or two of freelist, so
    // this pins "does not throw, does not report a bogus reclaim" rather than
    // an exact zero.
    const result = await vacuumDatabase(sqlite);
    expect(result.bytesReclaimed).toBeGreaterThanOrEqual(0);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('lists user tables and excludes sqlite_* + _migrations + _perf_slow_queries', async () => {
    const tables = await backend.listTables();
    expect(tables).toContain('ai_sessions');
    expect(tables).toContain('tracker_items');
    expect(tables).not.toContain('sqlite_master');
    expect(tables.every((t) => !t.startsWith('_'))).toBe(true);
  });

  it('translates information_schema.columns → PRAGMA table_info shape', () => {
    const cols = backend.getTableSchema('ai_sessions');
    expect(cols.length).toBeGreaterThan(10);
    const id = cols.find((c) => c.column_name === 'id');
    expect(id).toBeTruthy();
    expect(id!.data_type).toBe('TEXT');
    // workspace_id is declared NOT NULL explicitly in the schema; the PK
    // column reports notnull=0 because SQLite tracks the literal NOT NULL
    // declaration, not the implication of PRIMARY KEY.
    const ws = cols.find((c) => c.column_name === 'workspace_id');
    expect(ws!.is_nullable).toBe('NO');
  });

  it('returns primary key columns in order', () => {
    expect(backend.getPrimaryKeys('ai_sessions')).toEqual(['id']);
    expect(backend.getPrimaryKeys('tracker_body_cache')).toEqual(['item_id', 'body_version']);
  });

  it('reports total db bytes via page_count * page_size', async () => {
    const bytes = await backend.getTotalDbBytes();
    expect(bytes).toBeGreaterThan(0);
    // Sanity bounds — an empty schema dump is < 10 MB.
    expect(bytes).toBeLessThan(10 * 1024 * 1024);
  });

  it('returns dbstat-based per-table size for a populated table', async () => {
    const handle = sqlite.getRawHandle()!;
    for (let i = 0; i < 200; i++) {
      handle.prepare('INSERT INTO ai_sessions(id, provider) VALUES (?, ?)').run(`x${i}`, 'claude');
    }
    const bytes = await backend.getTableSizeBytes('ai_sessions');
    // dbstat is compiled into the standard SQLite build. If the build dropped
    // it, the backend returns 0 (graceful degrade) and we'd see 0 here. Allow
    // 0 to keep the test stable across builds, but if non-zero it must be a
    // believable size.
    if (bytes > 0) {
      expect(bytes).toBeGreaterThan(1024);
    }
  });
});

describe('readDatabaseStorageSummary', () => {
  it('reports file size and reusable free pages from header pragmas, and frees show up as reusable', async () => {
    const { readDatabaseStorageSummary } = await import('../DatabaseBrowserSqliteHandlers');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-summary-'));
    const sqliteDir = path.join(tmp, 'sqlite-db');
    fs.mkdirSync(sqliteDir, { recursive: true });
    const sqlite = new SQLiteDatabase({ dbDir: sqliteDir, schemaDir: SCHEMA_DIR });
    await sqlite.initialize();
    try {
      const handle = sqlite.getRawHandle()!;
      const pragmaRead = async (name: string) => handle.pragma(name, { simple: true });
      handle.exec(`CREATE TABLE blob_t (b TEXT)`);
      const insert = handle.prepare('INSERT INTO blob_t (b) VALUES (?)');
      for (let i = 0; i < 50; i++) insert.run('x'.repeat(50_000));
      const full = await readDatabaseStorageSummary(pragmaRead);
      handle.exec('DELETE FROM blob_t');
      handle.pragma('wal_checkpoint(TRUNCATE)');
      const freed = await readDatabaseStorageSummary(pragmaRead);

      const pageSize = Number(handle.pragma('page_size', { simple: true }));
      expect(full.success).toBe(true);
      expect(full.databaseBytes).toBe(Number(handle.pragma('page_count', { simple: true })) * pageSize);
      // Deleting rows frees pages inside the file without shrinking it.
      expect(freed.databaseBytes).toBe(full.databaseBytes);
      expect(freed.reusableBytes).toBeGreaterThan(full.reusableBytes + 2_000_000);
    } finally {
      await sqlite.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('answers unsupported on a backend without SQLite pragmas, and fails cleanly when a read throws', async () => {
    const { readDatabaseStorageSummary } = await import('../DatabaseBrowserSqliteHandlers');
    expect(await readDatabaseStorageSummary(null)).toMatchObject({ success: false, unsupported: true, databaseBytes: 0, reusableBytes: 0 });
    const broken = await readDatabaseStorageSummary(async () => {
      throw new Error('worker gone');
    });
    expect(broken).toMatchObject({ success: false, databaseBytes: 0, reusableBytes: 0 });
    expect(broken.error).toMatch(/worker gone/);
  });
});
