/**
 * Database Browser handlers, SQLite edition.
 *
 * Mirrors the channel surface of `DatabaseBrowserHandlers.ts` (PGLite) so the
 * renderer doesn't have to know which backend is live. The cutover wiring in
 * `initialize.ts` registers exactly one of the two sets based on the resolved
 * backend.
 *
 * NOTE: now backed by `SQLiteDatabaseProxy` — every SQLite call goes through
 * the worker_threads worker, so the main process never blocks. Methods that
 * used to reach for the raw better-sqlite3 handle (`PRAGMA table_info`, the
 * dbstat scan, the instrumentation snapshot) now use explicit proxy methods
 * (`pragmaRead`, `dashboardTableStats`, `getPerformance`). The pure-logic
 * `DatabaseBrowserSqliteBackend` class is kept for unit tests that pass a
 * plain in-process `SQLiteDatabase`; the IPC layer below uses the proxy
 * exclusively.
 */
import * as fs from 'fs';
import { safeHandle } from '../utils/ipcRegistry';
import type { SQLiteDatabase } from '../database/sqlite/SQLiteDatabase';
import type { SQLiteDatabaseProxy } from '../database/sqlite/SQLiteDatabaseProxy';
import type { SQLiteBackupService } from '../services/database/SQLiteBackupService';
import { readStorageFiles } from '../services/database/storageFiles';
import {
  analyzeStorage, cancelStorageAnalysis, storageAnalysisProgress, storageAnalysisRunning,
} from '../services/database/storageAnalysis';
import {
  getDatabaseMaintenanceSettings,
  setDatabaseMaintenanceSettings,
  type DatabaseMaintenanceSettings,
} from '../utils/store';
import {
  previewPromptImageRetention,
  runPromptImageRetention,
} from '../services/promptImageRetention';
import type { StorageCleanupCategory } from '../services/promptImageRetentionController';

/**
 * Backend deps for the IPC layer. Production passes a `SQLiteDatabaseProxy`;
 * unit tests pass an in-process `SQLiteDatabase`. The proxy is a structural
 * superset of the methods the IPC handlers actually need.
 */
export interface SqliteBrowserHandlerDeps {
  /** Live SQLite database handle (in tests) or proxy (in production). */
  sqlite: SQLiteDatabase | SQLiteDatabaseProxy;
  /** Optional backup service reference (deprecated — backup state lives in the worker now). */
  backupService?: SQLiteBackupService | null;
  /** Absolute path of `nimbalyst.sqlite` for file accounting and compaction measurements. */
  sqliteFilePath: string;
}

/**
 * Test-only deps. The backend class is exercised exclusively by unit tests
 * that build a real `SQLiteDatabase`; the production IPC handlers don't
 * route through this class for raw-handle dependent ops anymore. Keeping a
 * separate type avoids dragging proxy-incompatible methods into the
 * production path.
 */
export interface SqliteBrowserBackendDeps {
  sqlite: SQLiteDatabase;
}

type Sanitizer = (s: string) => string;
const sanitize: Sanitizer = (name) => name.replace(/[^a-zA-Z0-9_]/g, '');

type DashboardBackupInfo = {
  timestamp: string;
  size?: number;
  sizeBytes?: number;
  verified: boolean;
} | null;

type DashboardBackupStatus = {
  currentBackup: DashboardBackupInfo;
  previousBackup: DashboardBackupInfo;
  oldestBackup: DashboardBackupInfo;
  lastBackupAttempt: string | null;
  lastSuccessfulBackup: string | null;
} | null;

function normalizeDashboardBackupInfo(info: unknown): DashboardBackupInfo {
  if (!info || typeof info !== 'object') {
    return null;
  }

  const candidate = info as Record<string, unknown>;
  const size = typeof candidate.size === 'number'
    ? candidate.size
    : typeof candidate.sizeBytes === 'number'
      ? candidate.sizeBytes
      : undefined;

  return {
    timestamp: typeof candidate.timestamp === 'string' ? candidate.timestamp : '',
    size,
    verified: candidate.verified === true,
  };
}

function normalizeDashboardBackupStatus(status: unknown): DashboardBackupStatus {
  if (!status || typeof status !== 'object') {
    return null;
  }

  const candidate = status as Record<string, unknown>;
  return {
    currentBackup: normalizeDashboardBackupInfo(candidate.currentBackup),
    previousBackup: normalizeDashboardBackupInfo(candidate.previousBackup),
    oldestBackup: normalizeDashboardBackupInfo(candidate.oldestBackup),
    lastBackupAttempt: typeof candidate.lastBackupAttempt === 'string' ? candidate.lastBackupAttempt : null,
    lastSuccessfulBackup: typeof candidate.lastSuccessfulBackup === 'string' ? candidate.lastSuccessfulBackup : null,
  };
}

/**
 * The slice of the database a vacuum needs. Deliberately narrow: the handler is
 * given `SQLiteDatabase | SQLiteDatabaseProxy`, and the proxy has no
 * `getRawHandle`, so it cannot satisfy the full backend's dependency. Typing
 * against what this actually uses lets both shapes through without a cast that
 * would hide the difference.
 */
export interface VacuumableDatabase {
  queryReadOnly<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /** `timeoutMs` is the proxy's request timeout; an in-process database ignores it. */
  exec(sql: string, timeoutMs?: number): Promise<void>;
  /**
   * The proxy's explicit `wal_checkpoint(TRUNCATE)`, which reports whether it
   * completed. Without it the checkpoint runs through `exec` and its outcome
   * is unknown.
   */
  walCheckpoint?(timeoutMs?: number): Promise<unknown>;
}

/**
 * Request timeout for VACUUM and the checkpoint after it. The proxy's 60s
 * default is shorter than a VACUUM of a large file (35s measured on 9.8GB), and
 * a timed-out request does not stop the worker: the handler reported failure
 * while the rewrite carried on under its exclusive lock.
 */
export const VACUUM_TIMEOUT_MS = 60 * 60_000;

export interface StorageSummaryResponse {
  success: boolean;
  unsupported?: boolean;
  /** Size of the main database file: `page_count * page_size`. Excludes the WAL. */
  databaseBytes: number;
  /** Free pages inside the file (`freelist_count * page_size`), reusable without growing it. */
  reusableBytes: number;
  error?: string;
}

/**
 * The cheap storage summary behind `database:storageSummary`: three header
 * pragmas, no table or page scan, so it is safe to call on every Storage
 * settings render even on a multi-gigabyte database.
 */
export async function readDatabaseStorageSummary(
  pragmaRead: ((name: string) => Promise<unknown>) | null,
): Promise<StorageSummaryResponse> {
  if (!pragmaRead) {
    return {
      success: false,
      unsupported: true,
      databaseBytes: 0,
      reusableBytes: 0,
      error: 'Storage details need the SQLite database backend, which this install is not using.',
    };
  }
  try {
    const [pageCount, freelistCount, pageSize] = await Promise.all(
      ['page_count', 'freelist_count', 'page_size'].map(async (name) => Number(await pragmaRead(name))),
    );
    if (![pageCount, freelistCount, pageSize].every((n) => Number.isFinite(n) && n >= 0)) {
      throw new Error(`unexpected pragma values: ${pageCount}, ${freelistCount}, ${pageSize}`);
    }
    return { success: true, databaseBytes: pageCount * pageSize, reusableBytes: freelistCount * pageSize };
  } catch (error) {
    return { success: false, databaseBytes: 0, reusableBytes: 0, error: String(error) };
  }
}

/**
 * Share one in-flight run among concurrent callers; the next call after it
 * settles starts a new run. Two compaction clicks must not queue two
 * whole-file rewrites.
 */
export function createSingleFlight<T>(run: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | null = null;
  return () => {
    if (!inFlight) {
      inFlight = run().finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  };
}

export interface VacuumResult {
  durationMs: number;
  freelistPagesBefore: number;
  /**
   * Page-count difference times page size: what VACUUM removed from the
   * database logically. Kept under this name for existing consumers; it can
   * differ from what the disk gave back.
   */
  bytesReclaimed: number;
  /** Same figure as `bytesReclaimed`, under an unambiguous name. */
  pageBytesReclaimed: number;
  /**
   * Bytes the disk actually gave back: database plus WAL file sizes before
   * minus after. Signed: negative when the files grew (a reader kept the
   * checkpoint from truncating the WAL VACUUM wrote into). Null when the files
   * could not be measured.
   */
  diskBytesReclaimed: number | null;
  diskBytesBefore?: number;
  diskBytesAfter?: number;
  /**
   * True when the truncating checkpoint could not finish (a reader held an
   * older snapshot), so the WAL still holds pages the disk will get back at a
   * later checkpoint. Null when the outcome is unknown.
   */
  walCheckpointPending: boolean | null;
}

export interface VacuumOptions {
  /** Current on-disk bytes of the database file plus its WAL. */
  diskBytes?: () => number;
}

/** `PRAGMA wal_checkpoint` rows are `{ busy, log, checkpointed }`; busy=1 means it could not finish. */
function checkpointPending(outcome: unknown): boolean | null {
  const rows = (outcome as { result?: unknown } | null)?.result;
  const row = Array.isArray(rows) ? rows[0] : undefined;
  if (!row || typeof row !== 'object') return null;
  const busy = (row as { busy?: unknown }).busy;
  return typeof busy === 'number' ? busy !== 0 : null;
}

/**
 * Return free pages to the filesystem.
 *
 * Retention and slimming passes only mark pages free inside the file -- SQLite
 * never shrinks it on its own, and `auto_vacuum` is NONE here so there is no
 * incremental option. After a pass that leaves gigabytes of freelist, this is
 * the only way to get the disk space back.
 *
 * In WAL mode VACUUM writes the rebuilt database through the WAL, so right
 * after it the -wal file can be as large as the database itself, and
 * autocheckpoint copies pages back without truncating the WAL. The page-count
 * difference then reports space the disk has not given back. An explicit
 * TRUNCATE checkpoint follows the VACUUM, and `diskBytesReclaimed` is measured
 * from the files.
 *
 * VACUUM rewrites the whole database under an exclusive lock, so on a
 * multi-gigabyte file every other query blocks for the duration (35s on a 9.8GB
 * database). Strictly user-triggered; never run it as background maintenance.
 */
export async function vacuumDatabase(db: VacuumableDatabase, opts: VacuumOptions = {}): Promise<VacuumResult> {
  const measure = (): number | undefined => {
    if (!opts.diskBytes) return undefined;
    try {
      const n = opts.diskBytes();
      return Number.isFinite(n) ? n : undefined;
    } catch {
      return undefined;
    }
  };
  const before = await db.queryReadOnly<{ freelist: number; pages: number; page_size: number }>(
    `SELECT (SELECT freelist_count FROM pragma_freelist_count) AS freelist,
            (SELECT page_count FROM pragma_page_count) AS pages,
            (SELECT page_size FROM pragma_page_size) AS page_size`,
  );
  const diskBytesBefore = measure();

  const startedAt = Date.now();
  await db.exec('VACUUM', VACUUM_TIMEOUT_MS);
  let walCheckpointPending: boolean | null = null;
  if (db.walCheckpoint) {
    walCheckpointPending = checkpointPending(await db.walCheckpoint(VACUUM_TIMEOUT_MS));
  } else {
    await db.exec('PRAGMA wal_checkpoint(TRUNCATE)', VACUUM_TIMEOUT_MS);
  }
  const durationMs = Date.now() - startedAt;

  const after = await db.queryReadOnly<{ pages: number }>(
    'SELECT (SELECT page_count FROM pragma_page_count) AS pages',
  );
  const diskBytesAfter = measure();

  const b = before.rows[0];
  const a = after.rows[0];
  const pageBytesReclaimed = b && a ? Math.max(0, (b.pages - a.pages) * b.page_size) : 0;
  const measured = diskBytesBefore !== undefined && diskBytesAfter !== undefined;
  return {
    durationMs,
    freelistPagesBefore: b?.freelist ?? 0,
    bytesReclaimed: pageBytesReclaimed,
    pageBytesReclaimed,
    diskBytesReclaimed: measured ? diskBytesBefore - diskBytesAfter : null,
    ...(measured ? { diskBytesBefore, diskBytesAfter } : {}),
    walCheckpointPending,
  };
}

/**
 * Pure-logic backend exposed for unit testing. Tests construct it with a
 * real `SQLiteDatabase`, so this class can still reach for getRawHandle
 * when it makes the SQL simpler (e.g. PRAGMA table_info).
 */
export class DatabaseBrowserSqliteBackend {
  constructor(private deps: SqliteBrowserBackendDeps) {}

  async listTables(): Promise<string[]> {
    const result = await this.deps.sqlite.queryReadOnly<{ name: string }>(
      `SELECT name FROM sqlite_master
       WHERE type = 'table'
         AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
         AND name NOT LIKE '\\_%' ESCAPE '\\'
       ORDER BY name`,
    );
    return result.rows.map((r) => r.name);
  }

  getTableSchema(tableName: string) {
    const handle = this.deps.sqlite.getRawHandle();
    if (!handle) throw new Error('SQLite handle unavailable');
    const safeName = sanitize(tableName);
    const rows = handle.prepare(`PRAGMA table_info(${safeName})`).all() as {
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }[];
    return rows.map((r) => ({
      column_name: r.name,
      data_type: r.type,
      is_nullable: r.notnull ? 'NO' : 'YES',
      column_default: r.dflt_value,
    }));
  }

  getPrimaryKeys(tableName: string): string[] {
    const handle = this.deps.sqlite.getRawHandle();
    if (!handle) throw new Error('SQLite handle unavailable');
    const safeName = sanitize(tableName);
    const rows = handle.prepare(`PRAGMA table_info(${safeName})`).all() as {
      name: string;
      pk: number;
    }[];
    return rows.filter((r) => r.pk > 0).sort((a, b) => a.pk - b.pk).map((r) => r.name);
  }

  async getTotalDbBytes(): Promise<number> {
    const handle = this.deps.sqlite.getRawHandle();
    if (!handle) throw new Error('SQLite handle unavailable');
    const pageCount = Number(handle.pragma('page_count', { simple: true }) ?? 0);
    const pageSize = Number(handle.pragma('page_size', { simple: true }) ?? 0);
    return pageCount * pageSize;
  }

  async getTableSizeBytes(tableName: string): Promise<number> {
    const handle = this.deps.sqlite.getRawHandle();
    if (!handle) throw new Error('SQLite handle unavailable');
    try {
      const r = handle
        .prepare(`SELECT sum(pgsize) AS s FROM dbstat WHERE name = ?`)
        .get(tableName) as { s: number | null } | undefined;
      return Number(r?.s ?? 0);
    } catch {
      return 0;
    }
  }
}

/**
 * Register IPC handlers. The `sqlite` dep must be a proxy in production.
 * Casts to proxy where proxy-only methods are needed; the dashboard and
 * performance handlers depend on the worker for non-blocking execution.
 */
export function registerDatabaseBrowserSqliteHandlers(deps: SqliteBrowserHandlerDeps): void {
  const { sqlite } = deps;
  const proxy = sqlite as SQLiteDatabaseProxy;

  // Backup retention + cadence, and the tool-output retention window. Each
  // backup generation is a full copy of the database, so copiesKept is a
  // direct multiplier on disk usage (#1248).
  safeHandle('database:maintenance:get', async () => {
    try {
      return { success: true, settings: getDatabaseMaintenanceSettings() };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });

  safeHandle('database:maintenance:set', async (_event, patch: Partial<DatabaseMaintenanceSettings>) => {
    if (!patch || typeof patch !== 'object') {
      throw new Error('database:maintenance:set requires a settings patch');
    }
    try {
      const settings = setDatabaseMaintenanceSettings(patch);
      // Applies on the next rotation; push it to the live service so the user
      // does not have to restart for it to take hold.
      await proxy.setBackupCopiesKept?.(settings.backupCopiesKept);
      return { success: true, settings };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });

  // Estimate what tombstoning aged tool output would reclaim. Bounded sample --
  // the full-table version of this query hangs the app.
  safeHandle('database:toolRetention:estimate', async (_event, opts?: { retentionDays?: number }) => {
    try {
      const estimate = await proxy.toolRetentionEstimate(opts?.retentionDays ?? 30);
      return { success: true, estimate };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });

  // Run the retention pass. Destructive and irreversible, so user-triggered
  // only. Executes on the worker's background lane.
  safeHandle('database:toolRetention:run', async (_event, opts?: { retentionDays?: number; maxRows?: number }) => {
    try {
      const result = await proxy.toolRetentionRun(opts?.retentionDays ?? 30, opts?.maxRows);
      return { success: true, result };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });

  // Delete rows the transcript has no branch for, then collapse duplicate
  // session/init frames. Destructive and irreversible, so user-triggered only,
  // same as the retention pass. Runs on the worker's background lane.
  safeHandle('database:rawMessagePrune:run', async (
    _event,
    opts?: { retentionDays?: number; maxRows?: number; ignoreAge?: boolean },
  ) => {
    try {
      const result = await proxy.rawMessagePruneRun(
        opts?.retentionDays ?? 30,
        opts?.maxRows,
        opts?.ignoreAge,
      );
      return { success: true, result };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });

  // Prompt image retention: a read-only preview fixes the scope (cutoff and
  // highest row id) and returns a single-use previewId; run applies exactly
  // that scope after a verified backup. Counts: imageCount is distinct
  // pictures, payloadCopies every inline copy, payloadBytes the bytes those
  // copies occupied. See services/promptImageRetentionController.ts.
  // `category` selects what one preview counts (omitted = promptImages, so
  // existing callers are unchanged). Each preview computes its own category
  // only; `overlapsWith` names the categories whose counts it shares bytes
  // with, so previews are never summed. Run takes the previewId alone, and
  // removes exactly that preview's category, rows and cutoff.
  safeHandle('database:promptImageRetention:preview', async (
    _event,
    opts?: { retentionDays?: number; category?: StorageCleanupCategory },
  ) => {
    return previewPromptImageRetention({
      retentionDays: Number(opts?.retentionDays),
      ...(opts?.category !== undefined ? { category: opts.category } : {}),
    });
  });

  safeHandle('database:promptImageRetention:run', async (_event, opts?: { previewId?: string }) => {
    return runPromptImageRetention({ previewId: String(opts?.previewId ?? '') });
  });

  // Database file size and the free space inside it, from header pragmas only.
  safeHandle('database:storageSummary', async () => readDatabaseStorageSummary((name) => proxy.pragmaRead(name)));

  // Opening Settings reads file metadata only. A full scan is a separate,
  // explicit request, and no path comes from the renderer.
  const measureFiles = createSingleFlight(async () => {
    try {
      return await readStorageFiles(deps.sqliteFilePath);
    } catch {
      return { success: false, error: 'Could not read the database folder.' };
    }
  });
  safeHandle('database:storageFiles', measureFiles);
  // Several windows can share a scan. Leaving one view detaches only that
  // caller. Release the read snapshot when the final caller leaves.
  let compacting = false;
  const viewers = new Map<number, () => void>();
  safeHandle('database:storageAnalysis', async ({ sender }) => {
    if (compacting) return { success: false, error: 'Wait for database compaction to finish.' };
    const id = sender.id;
    if (viewers.has(id)) return analyzeStorage(proxy);
    let detach!: () => void;
    let detached = false;
    const cancelled = new Promise<void>(resolve => {
      detach = () => { detached = true; resolve(); };
    });
    viewers.set(id, detach);
    sender.once('destroyed', detach);
    // Reload and renderer crashes can keep the WebContents alive while
    // discarding the React tree without running its cleanup.
    sender.once('did-navigate', detach);
    sender.once('render-process-gone', detach);
    try {
      const result = await Promise.race([analyzeStorage(proxy), cancelled]);
      return result ?? { success: false, error: 'Storage analysis was cancelled.' };
    } finally {
      sender.removeListener('destroyed', detach);
      sender.removeListener('did-navigate', detach);
      sender.removeListener('render-process-gone', detach);
      viewers.delete(id);
      if (detached && !viewers.size) await cancelStorageAnalysis();
    }
  });
  safeHandle('database:storageAnalysisCancel', async ({ sender }) => {
    viewers.get(sender.id)?.();
    return { success: true };
  });
  safeHandle('database:storageAnalysisProgress', async () => storageAnalysisProgress(proxy));

  /**
   * Return free pages to the filesystem.
   *
   * Retention and slimming passes only mark pages free inside the file --
   * SQLite never shrinks it on its own, and `auto_vacuum` is NONE here so
   * there is no incremental option. After a large pass that leaves gigabytes
   * of freelist, this is the only way to get the disk back.
   *
   * Deliberately user-triggered: VACUUM rewrites the entire database and holds
   * an exclusive lock for the duration, so on a multi-gigabyte file every other
   * query blocks behind it.
   */
  // Concurrent requests (a double click, two windows) share one VACUUM.
  const vacuumOnce = createSingleFlight(async () => {
    // A missing database file throws, which vacuumDatabase reports as
    // diskBytesReclaimed: null. A missing WAL is zero bytes of WAL.
    const diskBytes = () => {
      const main = fs.statSync(deps.sqliteFilePath).size;
      let wal = 0;
      try {
        wal = fs.statSync(`${deps.sqliteFilePath}-wal`).size;
      } catch {
        wal = 0;
      }
      return main + wal;
    };
    // A long-lived reader can pin a database-sized WAL after VACUUM.
    if (storageAnalysisRunning()) throw new Error('Cancel storage analysis or wait for it to finish before compacting.');
    compacting = true;
    try {
      return await vacuumDatabase(proxy, { diskBytes });
    } finally {
      compacting = false;
    }
  });
  safeHandle('database:vacuum', async () => {
    try {
      return { success: true, result: await vacuumOnce() };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  safeHandle('database:getTables', async () => {
    try {
      const result = await sqlite.queryReadOnly<{ name: string }>(
        `SELECT name FROM sqlite_master
         WHERE type = 'table'
           AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
           AND name NOT LIKE '\\_%' ESCAPE '\\'
         ORDER BY name`,
      );
      return { success: true, tables: result.rows.map((r) => r.name) };
    } catch (error) {
      console.error('[DatabaseBrowserSqliteHandlers] getTables error:', error);
      return { success: false, error: String(error) };
    }
  });

  safeHandle('database:getTableSchema', async (_event, tableName: string) => {
    try {
      const safeName = tableName.replace(/[^a-zA-Z0-9_]/g, '');
      const r = await sqlite.queryReadOnly<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
        pk: number;
      }>(`PRAGMA table_info("${safeName}")`);
      const columns = r.rows.map((row) => ({
        column_name: row.name,
        data_type: row.type,
        is_nullable: row.notnull ? 'NO' : 'YES',
        column_default: row.dflt_value,
      }));
      return { success: true, columns };
    } catch (error) {
      console.error('[DatabaseBrowserSqliteHandlers] getTableSchema error:', error);
      return { success: false, error: String(error) };
    }
  });

  safeHandle(
    'database:getTableData',
    async (
      _event,
      tableName: string,
      limit = 100,
      offset = 0,
      sortColumn?: string,
      sortDirection?: 'asc' | 'desc',
    ) => {
      try {
        const safeName = sanitize(tableName);
        const countRes = await sqlite.queryReadOnly<{ c: number }>(
          `SELECT COUNT(*) AS c FROM "${safeName}"`,
        );
        const totalCount = Number(countRes.rows[0]?.c ?? 0);

        let orderByClause = '';
        if (sortColumn) {
          const safeCol = sanitize(sortColumn);
          const direction = sortDirection === 'desc' ? 'DESC' : 'ASC';
          orderByClause = ` ORDER BY "${safeCol}" IS NULL, "${safeCol}" ${direction}`;
        }

        const dataRes = await sqlite.queryReadOnly(
          `SELECT * FROM "${safeName}"${orderByClause} LIMIT ? OFFSET ?`,
          [limit, offset],
        );
        return {
          success: true,
          rows: dataRes.rows,
          totalCount,
          limit,
          offset,
        };
      } catch (error) {
        console.error('[DatabaseBrowserSqliteHandlers] getTableData error:', error);
        return { success: false, error: String(error) };
      }
    },
  );

  safeHandle('database:executeQuery', async (_event, sql: string) => {
    try {
      const trimmed = sql.trim().toLowerCase();
      if (!trimmed.startsWith('select') && !trimmed.startsWith('with')) {
        return {
          success: false,
          error: 'Only SELECT (or WITH ... SELECT) queries are allowed.',
        };
      }
      const result = await sqlite.queryReadOnly(sql);
      return { success: true, rows: result.rows, rowCount: result.rows.length };
    } catch (error) {
      console.error('[DatabaseBrowserSqliteHandlers] executeQuery error:', error);
      return { success: false, error: String(error) };
    }
  });

  safeHandle('database:getStats', async () => {
    try {
      const stats = await sqlite.getStats();
      return { success: true, stats };
    } catch (error) {
      console.error('[DatabaseBrowserSqliteHandlers] getStats error:', error);
      return { success: false, error: String(error) };
    }
  });

  // The heavy lifting lives in the worker: one dbstat aggregate pass groups
  // by btree name, sizes from SUM(pgsize), rows from SUM(ncell). Backup
  // status is included by the worker via its in-worker SQLiteBackupService.
  safeHandle('database:getDashboardStats', async () => {
    try {
      const result = (await proxy.dashboardTableStats()) as {
        tableStats: Array<{ name: string; rowCount: number; size: string; sizeBytes: number }>;
        totalSize: string;
        totalSizeBytes: number;
        walStats: unknown;
        basicStats: { ai_sessions_count?: string; history_count?: string } & Record<string, unknown>;
      };
      // Backup status is owned by the worker now; fan-in here so the renderer
      // payload shape stays identical to the PGLite-side handler.
      let backupStatus: unknown = null;
      try {
        backupStatus = normalizeDashboardBackupStatus(await proxy.getBackupStatusAsync());
      } catch {
        backupStatus = null;
      }
      return {
        success: true,
        ...result,
        backupStatus,
      };
    } catch (error) {
      console.error('[DatabaseBrowserSqliteHandlers] getDashboardStats error:', error);
      return { success: false, error: String(error) };
    }
  });

  safeHandle('database:getPrimaryKeys', async (_event, tableName: string) => {
    try {
      const safeName = tableName.replace(/[^a-zA-Z0-9_]/g, '');
      const r = await sqlite.queryReadOnly<{ name: string; pk: number }>(
        `PRAGMA table_info("${safeName}")`,
      );
      const primaryKeys = r.rows
        .filter((row) => row.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((row) => row.name);
      return { success: true, primaryKeys };
    } catch (error) {
      console.error('[DatabaseBrowserSqliteHandlers] getPrimaryKeys error:', error);
      return { success: false, error: String(error) };
    }
  });

  safeHandle(
    'database:updateCell',
    async (
      _event,
      tableName: string,
      primaryKeys: { column: string; value: unknown }[],
      columnName: string,
      newValue: unknown,
    ) => {
      try {
        if (!primaryKeys || primaryKeys.length === 0) {
          return { success: false, error: 'Cannot update: table has no primary key' };
        }
        const safeTable = sanitize(tableName);
        const safeColumn = sanitize(columnName);
        const whereParts: string[] = [];
        const params: unknown[] = [newValue];
        for (const pk of primaryKeys) {
          whereParts.push(`"${sanitize(pk.column)}" = ?`);
          params.push(pk.value);
        }
        const sql = `UPDATE "${safeTable}" SET "${safeColumn}" = ? WHERE ${whereParts.join(' AND ')}`;
        const result = await sqlite.query(sql, params);
        return {
          success: true,
          rowsAffected: (result as { rowsAffected?: number }).rowsAffected ?? 1,
        };
      } catch (error) {
        console.error('[DatabaseBrowserSqliteHandlers] updateCell error:', error);
        return { success: false, error: String(error) };
      }
    },
  );

  // Performance snapshot now comes from the worker so we don't reach for
  // `sqlite.getInstrumentation()` (which doesn't exist on the proxy).
  safeHandle('database:getPerformance', async (_event, opts?: { slowLimit?: number }) => {
    try {
      const slowLimit = opts?.slowLimit ?? 50;
      const result = await proxy.getPerformance(slowLimit);
      return { success: true, snapshot: result.snapshot, slowQueries: result.slowQueries };
    } catch (error) {
      console.error('[DatabaseBrowserSqliteHandlers] getPerformance error:', error);
      return { success: false, error: String(error) };
    }
  });
}
