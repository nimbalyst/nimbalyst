import { app, BrowserWindow } from 'electron';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as crypto from 'crypto';
import * as zlib from 'zlib';
import { promisify } from 'util';
import { database } from './database/PGLiteDatabaseWorker';
import { logger } from './utils/logger';
import { parseJsonObjectColumn } from './utils/jsonColumn';
import { jsonKeyExpr } from './database/jsonKeyExpr';
import { fromDbBoolean } from './services/tracker/trackerDbValue';
import { getWorkspaceRoots } from './utils/store';
import type { IncrementalApproval, BulkReviewResult } from '../shared/ipc/bulkReview';
import { coordinateBulkReview, type CapturedReview } from './history/bulkReview';

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

export type SnapshotType = 'auto-save' | 'manual' | 'ai-diff' | 'pre-apply' | 'external-change' | 'ai-edit' | 'incremental-approval';

export interface Snapshot {
  timestamp: string;
  type: SnapshotType;
  size: number;
  baseMarkdownHash: string;
  metadata?: any;
}

export type TagStatus = 'pending-review' | 'reviewed' | 'archived';

export interface HistoryTag {
  id: string;                    // "pre-ai-edit-${sessionId}-${toolUseId}"
  filePath: string;
  content: string;               // The tagged content
  type: 'pre-edit' | 'incremental-approval';  // Tag type
  status: TagStatus;
  sessionId: string;
  toolUseId: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Manages document history snapshots and tags for version control and AI diff tracking.
 *
 * Features:
 * - Snapshot creation with compression and deduplication
 * - Tag-based tracking for AI editing sessions (pre-edit and incremental-approval tags)
 * - Automatic cleanup of old snapshots based on age and count limits
 * - Baseline content retrieval for diff comparison during AI sessions
 *
 * Storage: All data is stored in the PGLite database (document_history table) with
 * compressed content to minimize disk usage.
 */
/**
 * How long a tag may sit in `pending-review` before it is retired unreviewed.
 *
 * Two weeks: no real AI review waits that long, and reconciliation on the read
 * path has had every chance to reach the file first. Deliberately independent
 * of `maxAgeDays`, which governs when a snapshot row is DELETED — this only
 * flips a status.
 */
const PENDING_REVIEW_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * File types that are never snapshotted. gzip cannot shrink them, so a few
 * images edited by an agent cost tens of megabytes of history, and nothing
 * reads a binary snapshot back as a document.
 */
const NON_TEXT_SNAPSHOT_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tif', '.tiff', '.heic', '.avif',
  '.pdf', '.zip', '.gz', '.tgz', '.7z', '.rar', '.dmg', '.iso',
  '.mp3', '.mp4', '.mov', '.wav', '.m4a', '.webm', '.ogg',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.exe', '.dll', '.so', '.dylib', '.wasm', '.bin', '.class', '.jar',
  '.sqlite', '.db', '.psd',
]);

export function isNonTextSnapshotPath(filePath: string): boolean {
  return NON_TEXT_SNAPSHOT_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

// A textual prefix alone cannot establish scope across a parent traversal.
function hasParentTraversal(filePath: string): boolean {
  return /[/\\]\.\.(?:[/\\]|$)/.test(filePath);
}

export class HistoryManager {
  private maxSnapshots = 250;
  private maxAgeDays = 30;
  private pendingSnapshots = new Map<string, { promise: Promise<void>; timestamp: number }>(); // Track in-flight snapshot creations
  private readonly DEDUP_WINDOW_MS = 1500; // Only deduplicate within 1500ms window

  // Short-TTL cache + in-flight dedup for getPendingFilesForSession.
  // The underlying query (LIKE workspacePath% + two metadata->>? JSON extracts)
  // is 50-127ms on SQLite, and was being fanned out hundreds of times per
  // second from the renderer. Cache invalidates on createTag/markTagReviewed.
  private pendingFilesCache = new Map<string, { value: string[]; expiresAt: number }>();
  private pendingFilesInFlight = new Map<string, Promise<string[]>>();
  private readonly PENDING_FILES_TTL_MS = 2000;

  private invalidatePendingFilesForWorkspace(workspacePath: string): void {
    // Evict potential aliases too. Never share values between spellings:
    // on a case-sensitive volume those can be distinct workspaces.
    const prefix = `${workspacePath.toLowerCase()}|`;
    for (const cache of [this.pendingFilesCache, this.pendingFilesInFlight]) {
      for (const key of cache.keys()) {
        if (key.toLowerCase().startsWith(prefix)) cache.delete(key);
      }
    }
  }

  // Trailing-debounce for the pending-count broadcast. getPendingCount is a
  // 100ms-ish full scan (no index serves file_path LIKE + status without a
  // sessionId), and a single git commit auto-approves N tags back-to-back --
  // each tag update used to fire its own count query, producing an N+1 burst
  // of identical scans. Coalesce them: invalidate the files cache immediately
  // (correctness), but run the count+emit once after the burst settles.
  private pendingCountEmitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly PENDING_COUNT_EMIT_DEBOUNCE_MS = 50;

  constructor() {}

  /**
   * SQL for a `metadata` JSON key, in the form the live backend indexes.
   *
   * Every partial index on `document_history` is declared over
   * `json_extract(metadata,'$.key')`, and SQLite will not match a `->>`
   * predicate against one — the query still returns the right rows, off a full
   * scan of the whole table. Use this for WHERE predicates; projections don't
   * affect planning and can stay as they are.
   */
  private md(key: string): string {
    return jsonKeyExpr(database.getEngine(), 'metadata', key);
  }

  /**
   * Predicate matching every file under a workspace, across all of its roots.
   *
   * A project can span several folders, so "in this workspace" stopped being
   * "under one path prefix". Every pending query used to be a bare
   * `file_path LIKE workspacePath || '%'`, which skipped anything under an
   * attached folder: no review dot, an under-reported count, and rows that
   * "Clear all pending" could never reach (#1403 by another route).
   *
   * `workspace_id` is not usable as the key here despite being on the row and
   * indexed — real rows carry a *directory* there, not the workspace root
   * (16k rows on one machine, many set to the file's own parent), so matching
   * on it would lose more than it found.
   *
   * `firstParam` is the 1-based index this predicate's first bind takes, since
   * callers place it at different positions in their parameter list.
   *
   * The trailing separator matters: without it `/proj/app` also swept
   * `/proj/app-legacy`. That was survivable with one root and is not with
   * several, so it is fixed here rather than left as a known nit.
   */
  private workspaceScope(
    workspacePath: string,
    firstParam: number,
  ) {
    // An unknown key (a worktree root, say) yields just itself, so callers
    // outside the workspace-settings world keep their plain prefix behavior.
    const roots = getWorkspaceRoots(workspacePath);
    const params = roots.map(root => root.endsWith(path.sep) ? root : root + path.sep);
    // Roots and stored paths retain their original spelling. SQL only finds
    // candidates: '_' and '%' are literal, and case variants must resolve to
    // the same directory on this volume before we count or act on them.
    const resolved = new Map<string, Promise<string | null>>();
    function resolve(prefix: string) {
      if (!resolved.has(prefix)) resolved.set(prefix, fs.realpath(prefix).catch(() => null));
      return resolved.get(prefix)!;
    }
    return {
      params,
      sql: `(${params.map((_, i) =>
        `lower(substr(file_path, 1, length($${firstParam + i}))) = lower($${firstParam + i})`).join(' OR ')})`,
      async filter<T>(rows: T[], pathOf: (row: T) => string): Promise<T[]> {
        const accepted: T[] = [];
        for (const row of rows) {
          const file = pathOf(row);
          if (hasParentTraversal(file)) continue;
          if (params.some(root => file.startsWith(root))) {
            accepted.push(row);
            continue;
          }
          for (const root of params) {
            const prefix = file.slice(0, root.length);
            if (prefix.toLowerCase() !== root.toLowerCase()) continue;
            const actual = await resolve(prefix);
            if (actual && actual === await resolve(root)) {
              accepted.push(row);
              break;
            }
          }
        }
        return accepted;
      },
    };
  }

  /**
   * Configure the history retention limits.
   * Called during initialization with values from app settings.
   */
  configure(options: { maxAgeDays?: number; maxSnapshots?: number }): void {
    if (options.maxAgeDays !== undefined && options.maxAgeDays > 0) {
      this.maxAgeDays = options.maxAgeDays;
    }
    if (options.maxSnapshots !== undefined && options.maxSnapshots > 0) {
      this.maxSnapshots = options.maxSnapshots;
    }
    logger.main.info('[HistoryManager] Configured:', { maxAgeDays: this.maxAgeDays, maxSnapshots: this.maxSnapshots });
  }

  /**
   * Schedule a pending-count-changed broadcast for a workspace.
   *
   * Cache invalidation is immediate (so getPendingFilesForSession never serves
   * stale data), but the expensive count query + IPC emit are trailing-debounced
   * so a burst of tag mutations (e.g. commit auto-approval over N files)
   * collapses into a single count query instead of N.
   */
  private emitPendingCountChanged(workspacePath: string): void {
    // Any code path that mutates pending state ends up here, so this is the
    // single invalidation point for the getPendingFilesForSession cache.
    this.invalidatePendingFilesForWorkspace(workspacePath);

    const existing = this.pendingCountEmitTimers.get(workspacePath);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.pendingCountEmitTimers.delete(workspacePath);
      void this.flushPendingCountChanged(workspacePath);
    }, this.PENDING_COUNT_EMIT_DEBOUNCE_MS);
    // Don't keep the process alive just for a pending count broadcast.
    timer.unref?.();
    this.pendingCountEmitTimers.set(workspacePath, timer);
  }

  /** Run the actual count query and broadcast it to all windows. */
  private async flushPendingCountChanged(workspacePath: string): Promise<void> {
    try {
      const count = await this.getPendingCount(workspacePath, { strict: true });
      const windows = BrowserWindow.getAllWindows();
      for (const window of windows) {
        if (!window.isDestroyed()) {
          window.webContents.send('history:pending-count-changed', {
            workspacePath,
            count
          });
        }
      }
    } catch (error) {
      logger.main.error('[HistoryManager] Failed to emit pending count changed:', error);
    }
  }

  /**
   * Retention (`cleanup`) is not run here: this is awaited during startup, and
   * the history handlers schedule it daily after first-usable instead.
   */
  async initialize(): Promise<void> {
    // Ensure database is initialized
    if (!database.isInitialized()) {
      await database.initialize();
    }
  }


  async createSnapshot(
    filePath: string,
    state: string,
    type: SnapshotType,
    description?: string,
    extraMetadata?: Record<string, unknown>
  ): Promise<void> {
    if (isNonTextSnapshotPath(filePath)) {
      logger.main.debug('[HistoryManager] Skipping snapshot of non-text file:', filePath);
      return;
    }

    // Calculate markdown hash first
    const baseMarkdownHash = crypto
      .createHash('sha256')
      .update(state)
      .digest('hex');

    // Create a unique key for this snapshot (file + hash)
    const snapshotKey = `${filePath}:${baseMarkdownHash}`;
    const now = Date.now();

    // If there's already a pending snapshot with the same content within dedup window, wait for it and skip
    const isGroupedProjectWrite = typeof extraMetadata?.projectWriteId === 'string';
    const existing = this.pendingSnapshots.get(snapshotKey);
    if (existing && !isGroupedProjectWrite) {
      const timeSinceStart = now - existing.timestamp;
      if (timeSinceStart < this.DEDUP_WINDOW_MS) {
        logger.main.debug('[HistoryManager] Skipping duplicate snapshot (already in progress, within dedup window):', snapshotKey);
        await existing.promise; // Wait for the existing one to complete
        return;
      } else {
        // Outside dedup window - this is a legitimate re-save of same content
        logger.main.debug('[HistoryManager] Allowing snapshot (outside dedup window):', snapshotKey);
      }
    }

    // Create a promise for this snapshot operation
    const snapshotPromise = this._createSnapshotImpl(filePath, state, type, description, baseMarkdownHash, extraMetadata);
    this.pendingSnapshots.set(snapshotKey, { promise: snapshotPromise, timestamp: now });

    try {
      await snapshotPromise;
    } finally {
      // Clean up the pending snapshot entry
      this.pendingSnapshots.delete(snapshotKey);
    }
  }

  private async _createSnapshotImpl(
    filePath: string,
    state: string,
    type: SnapshotType,
    description: string | undefined,
    baseMarkdownHash: string,
    extraMetadata?: Record<string, unknown>
  ): Promise<void> {
    // Snapshots are loaded by (file_path, timestamp), so two in the same
    // millisecond would be indistinguishable; a new one always goes after the latest.
    let timestamp = Date.now();
    // Check for duplicate: if the most recent snapshot has the same content hash, skip
    try {
      // Ensure database is initialized
      if (!database.isInitialized()) {
        await database.initialize();
      }

      // Get the most recent snapshot for this file
      const recentResult = await database.query<{ metadata: any; timestamp: number | string }>(`
        SELECT metadata, timestamp
        FROM document_history
        WHERE file_path = $1
        ORDER BY timestamp DESC
        LIMIT 1
      `, [filePath]);

      if (recentResult.rows.length > 0 && typeof extraMetadata?.projectWriteId !== 'string') {
        const recentMetadata = recentResult.rows[0].metadata;
        if (recentMetadata?.baseMarkdownHash === baseMarkdownHash) {
          logger.main.debug('[HistoryManager] Skipping duplicate snapshot (same content hash in DB):', filePath);
          return; // Skip creating duplicate
        }
      }
      const latest = Number(recentResult.rows[0]?.timestamp);
      if (Number.isFinite(latest) && latest >= timestamp) timestamp = latest + 1;
    } catch (error) {
      // If deduplication check fails, continue with snapshot creation
      logger.main.warn('[HistoryManager] Deduplication check failed, creating snapshot anyway:', error);
    }

    // Compress the state
    const compressed = await gzip(Buffer.from(state, 'utf-8'));

    // Save to database
    try {
      // Ensure database is initialized
      if (!database.isInitialized()) {
        await database.initialize();
      }

      // Determine workspace ID
      let workspaceId: string | null = null;
      const dirPath = path.dirname(filePath);
      if (dirPath !== '/' && dirPath !== path.parse(dirPath).root) {
        workspaceId = dirPath;
      }

      await database.query(`
        INSERT INTO document_history (
          workspace_id,
          file_path,
          content,
          size_bytes,
          timestamp,
          version,
          metadata
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      `, [
        workspaceId,
        filePath,
        compressed, // Store compressed content directly in database
        compressed.length,
        timestamp,
        1,
        { type, description, baseMarkdownHash, ...extraMetadata }
      ]);

      logger.main.debug('[HistoryManager] Saved history to database for:', filePath);
    } catch (error) {
      logger.main.error('[HistoryManager] Failed to save history to database:', error);
      throw error; // Actually fail if we can't save
    }
  }


  async listSnapshots(filePath: string): Promise<Snapshot[]> {
    try {
      // Ensure database is initialized
      if (!database.isInitialized()) {
        await database.initialize();
      }

      const result = await database.query<{
        timestamp: number;
        size_bytes: number;
        metadata: any;
      }>(`
        SELECT timestamp, size_bytes, metadata
        FROM document_history
        WHERE file_path = $1
        ORDER BY timestamp DESC
      `, [filePath]);

      return result.rows.map(row => {
        const metadata = parseJsonObjectColumn(row.metadata);
        return {
          timestamp: new Date(Number(row.timestamp)).toISOString(),
          type: metadata.type || 'manual',
          size: row.size_bytes,
          baseMarkdownHash: metadata.baseMarkdownHash || '',
          metadata,
        };
      });
    } catch (error) {
      logger.main.error('[HistoryManager] Failed to list snapshots:', error);
      // Draft verification requires a matching hash and loaded bytes, so an
      // empty list still fails verification while the history UI can recover.
      return [];
    }
  }

  async loadSnapshot(filePath: string, timestamp: string): Promise<string> {
    try {
      // Ensure database is initialized
      if (!database.isInitialized()) {
        await database.initialize();
      }

      const result = await database.query<{ content: Buffer }>(`
        SELECT content
        FROM document_history
        WHERE file_path = $1 AND timestamp = $2
        LIMIT 1
      `, [filePath, Date.parse(timestamp)]);

      if (result.rows.length === 0) {
        throw new Error('Snapshot not found');
      }

      const compressed = result.rows[0].content;
      const decompressed = await gunzip(compressed);
      return decompressed.toString('utf-8');
    } catch (error) {
      logger.main.error('[HistoryManager] Failed to load snapshot from database:', error);
      throw error;
    }
  }

  async deleteSnapshot(filePath: string, timestamp: string): Promise<void> {
    try {
      await database.query(`
        DELETE FROM document_history
        WHERE file_path = $1 AND timestamp = $2
      `, [filePath, Date.parse(timestamp)]);
    } catch (error) {
      logger.main.error('[HistoryManager] Failed to delete snapshot:', error);
      throw error;
    }
  }


  async cleanup(): Promise<void> {
    try {
      const now = Date.now();
      const maxAge = this.maxAgeDays * 24 * 60 * 60 * 1000;

      // Isolated: cleanup()'s single catch would otherwise let a failure here
      // silently skip snapshot retention entirely, which is how this very step
      // first went in.
      try {
        await this.retireStalePendingTags(now);
      } catch (error) {
        logger.main.error('[HistoryManager] Pending-review retention failed:', error);
      }

      // Delete old snapshots
      await database.query(`
        DELETE FROM document_history
        WHERE timestamp < $1
      `, [now - maxAge]);

      // Keep only maxSnapshots per file.
      //
      // Find the handful of files actually over the limit first, then delete
      // within each. The previous shape ran ROW_NUMBER() over the entire table
      // to derive the same set; because document_history holds full file
      // content, that scan pulled every blob off disk -- 5,965ms in one call on
      // the single-lane worker, at startup, to delete 487 rows across 5 files.
      // Almost every file is under the limit, so this usually does no work.
      const overLimit = await database.query(`
        SELECT file_path
        FROM document_history
        GROUP BY file_path
        HAVING count(*) > $1
      `, [this.maxSnapshots]);

      for (const row of overLimit?.rows ?? []) {
        const filePath = (row as { file_path: string }).file_path;
        await database.query(`
          DELETE FROM document_history
          WHERE file_path = $1
            AND id NOT IN (
              SELECT id FROM document_history
              WHERE file_path = $1
              ORDER BY timestamp DESC
              LIMIT $2
            )
        `, [filePath, this.maxSnapshots]);
      }
    } catch (error: any) {
      logger.main.error('[HistoryManager] Cleanup failed:', error);
    }
  }

  /**
   * Retire pending-review tags that have sat unreviewed past the bound.
   *
   * Before #1403 a tag could stay `pending-review` forever — 3,284 rows on one
   * dev machine, the oldest three months old. Reconciliation on the read path
   * heals a file the moment it is opened, but a file nobody opens again is
   * never reached, and every one of those rows still inflates the pending
   * counts the UI shows.
   *
   * This flips status only. The row and its compressed baseline stay put, so
   * nothing here loses data — unlike the snapshot pass below, which deletes.
   */
  private async retireStalePendingTags(now: number): Promise<void> {
    const cutoff = now - PENDING_REVIEW_RETENTION_MS;

    const stale = await database.query<{ file_path: string }>(`
      SELECT DISTINCT file_path
      FROM document_history
      WHERE timestamp < $1
        AND ${this.md('status')} = 'pending-review'
    `, [cutoff]);

    if (stale.rows.length === 0) return;

    await database.query(`
      UPDATE document_history
      SET metadata = jsonb_set(
            jsonb_set(metadata, '{status}', '"reviewed"'),
            '{updatedAt}', to_jsonb($1::bigint)
          )
      WHERE timestamp < $2
        AND ${this.md('status')} = 'pending-review'
    `, [now, cutoff]);

    logger.main.info('[HistoryManager] Retired pending tags past the retention bound:', {
      count: stale.rows.length,
      retentionDays: PENDING_REVIEW_RETENTION_MS / (24 * 60 * 60 * 1000),
    });
  }

  /**
   * List all files with history in a workspace
   * Returns file paths with their latest snapshot timestamp and count
   */
  async listWorkspaceFiles(workspacePath: string): Promise<{
    path: string;
    latestTimestamp: number;
    snapshotCount: number;
  }[]> {
    try {
      if (!database.isInitialized()) {
        await database.initialize();
      }

      // Query files that are in this workspace or in subdirectories of it
      const scope = this.workspaceScope(workspacePath, 1);
      const result = await database.query<{
        file_path: string;
        latest: number;
        count: string;
      }>(`
        SELECT file_path, MAX(timestamp) as latest, COUNT(*) as count
        FROM document_history
        WHERE ${scope.sql}
        GROUP BY file_path
        ORDER BY latest DESC
      `, scope.params);

      const files = await scope.filter(result.rows, row => row.file_path);
      return files.map(row => ({
        path: row.file_path,
        latestTimestamp: Number(row.latest),
        snapshotCount: Number(row.count)
      }));
    } catch (error) {
      logger.main.error('[HistoryManager] Failed to list workspace files:', error);
      return [];
    }
  }

  /**
   * Delete all history for a workspace
   */
  async deleteWorkspaceHistory(workspacePath: string): Promise<void> {
    try {
      logger.main.info('[HistoryManager] Deleting history for workspace:', workspacePath);

      await database.query(`
        DELETE FROM document_history
        WHERE workspace_id = $1
      `, [workspacePath]);

      logger.main.info('[HistoryManager] Deleted history for workspace:', workspacePath);
    } catch (error) {
      logger.main.error('[HistoryManager] Failed to delete workspace history:', error);
    }
  }

  /**
   * Create a tag for a document version (Phase 1 of file-watcher diff approval)
   * Tags are permanent records that mark specific document states
   *
   * `options.speculative` marks a baseline written by a guessing attribution
   * path (the workspace watcher, the bash-command scanner) rather than by a
   * writer that observed the real pre-edit moment. Only speculative baselines
   * may have their content replaced -- see `replaceSpeculative` below.
   */
  async createTag(
    workspacePath: string,
    filePath: string,
    tagId: string,
    content: string,
    sessionId: string,
    toolUseId: string,
    options?: { replaceSpeculative?: boolean; speculative?: boolean }
  ): Promise<void> {
    try {
      // Ensure database is initialized
      if (!database.isInitialized()) {
        await database.initialize();
      }

      const now = Date.now();
      const compressed = await gzip(Buffer.from(content, 'utf-8'));

      const workspaceId = workspacePath;

      // If the SAME session already has a pending tag for this file, keep it.
      // The original pre-edit baseline is the correct one for cumulative diffs.
      //
      // EXCEPTION: If the existing tag has empty content but the new content is
      // non-empty, update the existing tag. This fixes a race condition where
      // the watcher-based WorkspaceFileEditAttributionService creates a tag with
      // empty beforeContent (cache miss / null fallback) before the proactive
      // file_change handler can supply the correct baseline from the snapshot cache.
      const existing = await database.query<{ session_id: string; content: Buffer; tag_id: string; speculative: string | number | boolean | null }>(`
        SELECT metadata->>'sessionId' as session_id, content, metadata->>'tagId' as tag_id,
               metadata->>'speculative' as speculative
        FROM document_history
        WHERE file_path = $1
          AND ${this.md('status')} = 'pending-review'
        LIMIT 1
      `, [filePath]);

      if (existing.rows.length > 0 && existing.rows[0].session_id === sessionId) {
        // Check if the existing tag has empty content and we have better content
        const existingContent = existing.rows[0].content;
        let existingIsEmpty = !existingContent || existingContent.length === 0;
        if (!existingIsEmpty) {
          try {
            existingIsEmpty = (await gunzip(existingContent)).toString('utf-8').length === 0;
          } catch {
            // Decompression failed — treat as non-empty to avoid overwriting
            existingIsEmpty = false;
          }
        }

        const existingTagId = existing.rows[0].tag_id;
        const replaceSpeculative = options?.replaceSpeculative === true;
        // `->>` reads a stored JSON true back as the text 'true' on PGLite
        // and as the integer 1 on SQLite.
        const speculativeFlag = existing.rows[0].speculative;
        const existingIsSpeculative =
          speculativeFlag === 'true' || speculativeFlag === '1' || fromDbBoolean(speculativeFlag);

        // Authoritative attribution override: when an explicitly
        // authoritative caller (file_change `pre_edit_snapshot`, OpenCode
        // / Codex-ACP edit tool handlers) calls with a different tagId
        // than the existing tag, replace tagId, toolUseId, AND content in
        // place. The flag is required -- a heuristic on the toolUseId
        // string is not sufficient, because watcher-attribution callers
        // (HooklessAgentFileWatcher's trackBashEditsFromCommand, the
        // workspace-edit watcher) ALSO mint `nimtc|`-prefixed IDs by
        // attributing to a recent Bash tool call's editGroupId, and a
        // stale `sed` command can outscore a still-being-stored file_change
        // in the same chokidar tick. Without an explicit caller signal we
        // can't tell speculative `nimtc|` IDs from authoritative ones.
        // Run BEFORE the upgrade-empty branch so an authoritative caller
        // always wins -- otherwise an existing-empty + authoritative-new
        // combo would only update content (not toolUseId) and the diff
        // would still mis-attribute via ToolCallMatcher.computeHistoryDiff.
        if (replaceSpeculative && existingTagId !== tagId) {
          // The baseline itself only moves when the existing one is
          // speculative (or empty). An authoritative baseline is immutable
          // for the life of the pending tag: a session's second and third
          // edits to the same file must still diff against the state before
          // its FIRST edit, or the user sees only the last sub-edit
          // (NIM-804). Codex mints a fresh synthetic tool-use id per
          // sub-edit, so `existingTagId !== tagId` is true on every one of
          // them -- the tagId difference alone says nothing about whether
          // the stored content is a guess.
          const replaceContent = existingIsSpeculative || existingIsEmpty;
          logger.main.info('[HistoryManager] Re-attributing pre-edit tag to authoritative tool call:', {
            filePath,
            sessionId,
            previousTagId: existingTagId,
            newTagId: tagId,
            newToolUseId: toolUseId,
            existingWasEmpty: existingIsEmpty,
            existingWasSpeculative: existingIsSpeculative,
            replacedBaselineContent: replaceContent,
          });
          let updated;
          if (replaceContent) {
            updated = await database.query(`
              UPDATE document_history
              SET content = $1,
                  size_bytes = $2,
                  timestamp = $3,
                  metadata = jsonb_set(
                    jsonb_set(
                      jsonb_set(
                        jsonb_set(metadata, '{tagId}', to_jsonb($4::text)),
                        '{toolUseId}', to_jsonb($5::text)
                      ),
                      '{updatedAt}', to_jsonb($6::bigint)
                    ),
                    '{speculative}', to_jsonb($7::boolean)
                  )
              WHERE file_path = $8
                AND ${this.md('tagId')} = $9 AND ${this.md('status')} = 'pending-review'
              RETURNING id
            `, [compressed, compressed.length, now, tagId, toolUseId, now, false, filePath, existingTagId]);
          } else {
            // Attribution only -- content, size and timestamp stay put so the
            // baseline keeps describing the pre-first-edit state.
            updated = await database.query(`
              UPDATE document_history
              SET metadata = jsonb_set(
                    jsonb_set(
                      jsonb_set(metadata, '{tagId}', to_jsonb($1::text)),
                      '{toolUseId}', to_jsonb($2::text)
                    ),
                    '{updatedAt}', to_jsonb($3::bigint)
                  )
              WHERE file_path = $4
                AND ${this.md('tagId')} = $5 AND ${this.md('status')} = 'pending-review'
              RETURNING id
            `, [tagId, toolUseId, now, filePath, existingTagId]);
          }

          // Keep All can retire the baseline while gunzip runs. Never retag a
          // reviewed row: insert a new pending review unless one already won.
          if (updated.rows.length > 0) {
            for (const window of BrowserWindow.getAllWindows()) {
              if (!window.isDestroyed()) {
                window.webContents.send('history:pending-tag-created', { path: filePath });
                window.webContents.send('file-changed-on-disk', { path: filePath });
              }
            }
            return;
          }
          // Another authoritative edit may have won the same comparison.
          // Preserve its attribution (or a newer session's) without inserting.
          const winner = await database.query(`
            SELECT 1 FROM document_history
            WHERE file_path = $1 AND ${this.md('status')} = 'pending-review'
            LIMIT 1
          `, [filePath]);
          if (winner.rows.length) return;
        } else if (existingIsEmpty && content.length > 0) {
          // Upgrade the empty tag with real baseline content
          logger.main.info('[HistoryManager] Upgrading empty pre-edit tag with real baseline:', {
            filePath,
            sessionId,
            existingTagId,
            newContentLength: content.length,
          });
          await this.updateTagContent(filePath, existingTagId, content);

          // Re-notify renderer so it re-reads the now-correct baseline
          const windows = BrowserWindow.getAllWindows();
          for (const window of windows) {
            if (!window.isDestroyed()) {
              window.webContents.send('file-changed-on-disk', { path: filePath });
            }
          }
          return;
        } else {
          return;
        }
      }

      // Store tag as a special history entry with tag metadata
      const insert = {
        sql: `INSERT INTO document_history (workspace_id, file_path, content, size_bytes, timestamp, version, metadata)
              VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        params: [workspaceId, filePath, compressed, compressed.length, now, 1, {
          type: 'pre-edit', tagId, status: 'pending-review', sessionId, toolUseId,
          createdAt: now, updatedAt: now,
          ...(options?.speculative === true ? { speculative: true } : {}),
        }],
      };

      const prior = existing.rows[0];
      if (prior && prior.session_id !== sessionId) {
        // A failed session takeover must not retire the previous baseline.
        await database.runTransaction([{
          sql: `UPDATE document_history SET metadata = jsonb_set(metadata, '{status}', '"reviewed"')
                WHERE file_path = $1 AND ${this.md('status')} = 'pending-review'
                  AND ${this.md('sessionId')} = $2 AND ${this.md('tagId')} = $3`,
          params: [filePath, prior.session_id, prior.tag_id],
        }, insert]);
      } else if (prior) {
        // Approval won the race. Recreate pending state unless a writer
        // installed another baseline between the re-read and this insert.
        const inserted = await database.query(`${insert.sql}
          ON CONFLICT (file_path) WHERE ${this.md('status')} = 'pending-review'
          DO NOTHING RETURNING id`, insert.params);
        if (!inserted.rows.length) return;
      } else {
        await database.query(insert.sql, insert.params);
      }

      // logger.main.info('[HistoryManager] Created tag:', { filePath, tagId, sessionId, toolUseId });

      // Notify open editors that a pending tag was created for this file.
      // This is a separate event from file-changed-on-disk so editors can
      // bypass echo suppression and check for the newly created tag.
      const windows = BrowserWindow.getAllWindows();
      for (const window of windows) {
        if (!window.isDestroyed()) {
          window.webContents.send('history:pending-tag-created', { path: filePath });
        }
      }

      // Emit pending count changed event
      this.emitPendingCountChanged(workspaceId);
    } catch (error: any) {
      logger.main.warn('[HistoryManager] createTag encountered error:', {
        filePath,
        tagId,
        sessionId,
        toolUseId,
        errorCode: error?.code,
        errorMessage: error?.message,
      });

      // Check if this is a unique constraint violation (duplicate pending pre-edit tag)
      if (
        error.code === '23505' ||
        error.message?.includes('idx_history_pending_pre_edit_per_file') ||
        error.message?.includes('idx_history_one_pending_per_file')
      ) {
        logger.main.info('[HistoryManager] Skipping tag creation - file already has pending pre-edit tag:', { filePath });
        // This is expected when AI makes multiple rapid edits - silently ignore
        return;
      }

      logger.main.error('[HistoryManager] Failed to create tag:', error);
      throw error;
    }
  }

  /**
   * Get a specific tag by ID
   */
  async getTag(filePath: string, tagId: string): Promise<HistoryTag | null> {
    try {
      // Ensure database is initialized
      if (!database.isInitialized()) {
        await database.initialize();
      }

      const result = await database.query<{
        content: Buffer;
        metadata: any;
      }>(`
        SELECT content, metadata
        FROM document_history
        WHERE file_path = $1
          AND metadata->>'tagId' = $2
          AND ${this.md('type')} = 'pre-edit'
        ORDER BY timestamp DESC
        LIMIT 1
      `, [filePath, tagId]);

      if (result.rows.length === 0) {
        return null;
      }

      const row = result.rows[0];
      const compressed = row.content;
      const decompressed = await gunzip(compressed);
      const content = decompressed.toString('utf-8');

      const metadata = parseJsonObjectColumn(row.metadata);
      return {
        id: tagId,
        filePath,
        content,
        type: metadata.type || 'pre-edit',
        status: metadata.status,
        sessionId: metadata.sessionId,
        toolUseId: metadata.toolUseId,
        createdAt: new Date(metadata.createdAt),
        updatedAt: new Date(metadata.updatedAt)
      };
    } catch (error) {
      logger.main.error('[HistoryManager] Failed to get tag:', error);
      return null;
    }
  }

  /**
   * Update tag content (used during incremental accept/reject)
   */
  async updateTagContent(filePath: string, tagId: string, newContent: string): Promise<void> {
    try {
      // Ensure database is initialized
      if (!database.isInitialized()) {
        await database.initialize();
      }

      const compressed = await gzip(Buffer.from(newContent, 'utf-8'));
      const now = Date.now();

      await database.query(`
        UPDATE document_history
        SET content = $1,
            size_bytes = $2,
            metadata = jsonb_set(metadata, '{updatedAt}', to_jsonb($3::bigint))
        WHERE file_path = $4
          AND metadata->>'tagId' = $5
          AND ${this.md('type')} = 'pre-edit'
      `, [compressed, compressed.length, now, filePath, tagId]);

      logger.main.debug('[HistoryManager] Updated tag content:', { filePath, tagId });
    } catch (error) {
      logger.main.error('[HistoryManager] Failed to update tag content:', error);
      throw error;
    }
  }

  /**
   * Update tag status (pending-review -> reviewed -> archived)
   * Works for both pre-edit and incremental-approval tags
   * @param filePath - Full path to the file
   * @param tagId - The tag ID to update
   * @param status - New status value
   * @param workspacePath - Optional workspace path for event emission (uses file directory if not provided)
   */
  async updateTagStatus(
    filePath: string, tagId: string, status: TagStatus, workspacePath?: string, capture?: CapturedReview,
  ): Promise<void> {
    try {
      // Ensure database is initialized
      if (!database.isInitialized()) {
        await database.initialize();
      }

      const now = Date.now();

      if (!filePath || !tagId) throw new Error('Missing review identity');
      const result = await database.query<{ id: number; workspace_id: string }>(`
        UPDATE document_history
        SET metadata = jsonb_set(
              jsonb_set(metadata, '{status}', to_jsonb($1::text)),
              '{updatedAt}', to_jsonb($2::bigint)
            )
        WHERE file_path = $3
          AND ${this.md('tagId')} = $4
          ${status === 'reviewed' ? `AND ${this.md('status')} = 'pending-review'` : ''}
          ${capture ? `AND id = $5 AND ${this.md('sessionId')} = $6` : ''}
        RETURNING id, workspace_id
      `, [status, now, filePath, tagId, ...(capture ? [capture.id, capture.sessionId] : [])]);

      if (status === 'reviewed' && !result.rows.length) {
        // An acknowledgement can be lost after commit. Retry is successful
        // only while this is still the last review and no newer tag is live.
        const latest = await database.query<{ id: number; tag_id: string; status: string }>(`
          SELECT id, ${this.md('tagId')} AS tag_id, ${this.md('status')} AS status
          FROM document_history
          WHERE file_path = $1 AND ${this.md('type')} IN ('pre-edit', 'incremental-approval')
          ORDER BY (${this.md('status')} = 'pending-review') DESC, id DESC LIMIT 1
        `, [filePath]);
        if (latest.rows[0]?.tag_id !== tagId || latest.rows[0].status !== 'reviewed'
          || (capture && latest.rows[0].id !== capture.id)) {
          throw new Error('Review tag is missing or superseded');
        }
      }

      // Emit pending count changed event when status changes away from pending-review
      // A bulk action invalidates the project once, after all its files settle.
      if (!capture && (status === 'reviewed' || status === 'archived')) {
        // Use provided workspace path, or fall back to file's directory
        const eventPath = workspacePath || result.rows[0]?.workspace_id || path.dirname(filePath);
        if (eventPath !== '/' && eventPath !== path.parse(eventPath).root) {
          this.emitPendingCountChanged(eventPath);
        }
      }
    } catch (error) {
      logger.main.error('[HistoryManager] Failed to update tag status:', error);
      throw error;
    }
  }

  /**
   * Get all pending tags (status='pending-review') for a file or all files
   */
  async getPendingTags(filePath?: string, options?: { strict: boolean }): Promise<HistoryTag[]> {
    try {
      // Ensure database is initialized
      if (!database.isInitialized()) {
        await database.initialize();
      }

      const query = filePath
        ? `
          SELECT file_path, content, metadata
          FROM document_history
          WHERE file_path = $1
            AND ${this.md('status')} = 'pending-review'
          ORDER BY timestamp DESC
        `
        : `
          SELECT file_path, content, metadata
          FROM document_history
          WHERE ${this.md('status')} = 'pending-review'
          ORDER BY timestamp DESC
        `;

      const params = filePath ? [filePath] : [];
      const result = await database.query<{
        file_path: string;
        content: Buffer;
        metadata: any;
      }>(query, params);

      const tags: HistoryTag[] = [];
      for (const row of result.rows) {
        const compressed = row.content;
        const decompressed = await gunzip(compressed);
        const content = decompressed.toString('utf-8');

        const metadata = parseJsonObjectColumn(row.metadata);
        tags.push({
          id: metadata.tagId,
          filePath: row.file_path,
          content,
          type: metadata.type,
          status: metadata.status,
          sessionId: metadata.sessionId,
          toolUseId: metadata.toolUseId,
          createdAt: new Date(metadata.createdAt),
          updatedAt: new Date(metadata.updatedAt)
        });
      }

      // PRODUCTION LOG: Track pending tag queries to diagnose missing diff display
      if (filePath && tags.length === 0) {
        // console.log('[TAG CHECK] No pending tags found for file:', filePath);
      } else if (filePath && tags.length > 0) {
        // console.log('[TAG CHECK] Found pending tag:', JSON.stringify({
        //   file: path.basename(filePath),
        //   tagId: tags[0].id,
        //   status: tags[0].status,
        //   age: Date.now() - tags[0].createdAt.getTime() + 'ms',
        // }));
      }

      return tags;
    } catch (error) {
      logger.main.error('[HistoryManager] Failed to get pending tags:', error);
      // Background attribution has always been best effort. Review reads
      // must distinguish unavailable history from a confirmed empty result.
      if (options?.strict) throw error;
      return [];
    }
  }

  /**
   * Check if a tag exists
   */
  async hasTag(filePath: string, tagId: string): Promise<boolean> {
    try {
      // Ensure database is initialized
      if (!database.isInitialized()) {
        await database.initialize();
      }

      const result = await database.query<{ count: number }>(`
        SELECT COUNT(*) as count
        FROM document_history
        WHERE file_path = $1
          AND metadata->>'tagId' = $2
          AND ${this.md('type')} = 'pre-edit'
      `, [filePath, tagId]);

      return result.rows[0]?.count > 0;
    } catch (error) {
      logger.main.error('[HistoryManager] Failed to check tag existence:', error);
      return false;
    }
  }

  /**
   * Create an incremental-approval tag marking a partial accept/reject during AI session
   * These tags form a chain of user decisions, updating the baseline for remaining diffs
   */
  async createIncrementalApprovalTag(
    filePath: string,
    content: string,
    sessionId: string,
    metadata: IncrementalApproval,
  ): Promise<string> {
    if (!filePath || !sessionId || !metadata?.expectedTagId || !metadata.operationId) {
      throw new Error('Missing incremental review identity');
    }
    await this.initialize();
    const { expectedTagId, operationId } = metadata;
    // Retrying the same operation after a lost IPC response must find exactly
    // its own baseline. A new decision or different content cannot reuse it.
    const digest = crypto.createHash('sha256')
      .update(JSON.stringify([filePath, sessionId, expectedTagId, operationId])).update(content).digest('hex');
    const tagId = `incremental-${sessionId}-${digest}`;
    const compressed = await gzip(Buffer.from(content, 'utf-8'));
    const now = Date.now();
    try {
      await database.runTransaction([{
        sql: `UPDATE document_history
              SET metadata = jsonb_set(jsonb_set(metadata, '{status}', '"reviewed"'), '{updatedAt}', to_jsonb($1::bigint))
              WHERE file_path = $2 AND ${this.md('sessionId')} = $3
                AND ${this.md('tagId')} = $4 AND ${this.md('status')} = 'pending-review'
              RETURNING id`,
        params: [now, filePath, sessionId, expectedTagId],
        expectedRows: 1,
      }, {
        sql: `INSERT INTO document_history (workspace_id, file_path, content, size_bytes, timestamp, version, metadata)
              VALUES ($1, $2, $3, $4, $5, 1, $6) RETURNING id`,
        params: [path.dirname(filePath), filePath, compressed, compressed.length, now, {
          ...metadata, type: 'incremental-approval', tagId, status: 'pending-review', sessionId,
          createdAt: now, updatedAt: now,
        }],
        expectedRows: 1,
      }]);
    } catch (error) {
      const current = await database.query(`
        SELECT id FROM document_history
        WHERE file_path = $1 AND ${this.md('sessionId')} = $2 AND ${this.md('tagId')} = $3
          AND ${this.md('status')} = 'pending-review' AND ${this.md('type')} = 'incremental-approval'
      `, [filePath, sessionId, tagId]);
      if (!current.rows.length) throw error;
    }
    return tagId;
  }

  /**
   * Convenience method to mark a tag as reviewed
   * This is a wrapper around updateTagStatus for clarity
   */
  async markTagAsReviewed(filePath: string, tagId: string): Promise<void> {
    await this.updateTagStatus(filePath, tagId, 'reviewed');
  }

  /**
   * Get count of files with pending-review tags in a workspace
   */
  async getPendingCount(workspacePath: string, options?: { strict: boolean }): Promise<number> {
    try {
      return (await this.pendingFiles(workspacePath)).length;
    } catch (error) {
      logger.main.error('[HistoryManager] Failed to get pending count:', error);
      if (options?.strict) throw error;
      return 0;
    }
  }

  private async pendingFiles(workspacePath: string, sessionId?: string): Promise<string[]> {
    await this.initialize();
    const scoped = sessionId !== undefined;
    const scope = this.workspaceScope(workspacePath, scoped ? 2 : 1);
    // Preserve the predicates used by idx_history_one_pending_per_file and
    // idx_history_pending_session_file for both counts and file lists.
    const result = await database.query<{ file_path: string }>(`
      SELECT DISTINCT file_path FROM document_history
      WHERE ${this.md('status')} = 'pending-review'
        ${scoped ? `AND ${this.md('sessionId')} = $1` : ''}
        AND ${scope.sql}
    `, scoped ? [sessionId, ...scope.params] : scope.params);
    return scope.filter(result.rows.map(row => row.file_path), file => file);
  }

  /** A rejected read must leave the renderer's last known pending list intact. */
  async getPendingFilesForSession(workspacePath: string, sessionId: string): Promise<string[]> {
    const cacheKey = `${workspacePath}|${sessionId}`;
    const now = Date.now();
    const cached = this.pendingFilesCache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.value;
    const inFlight = this.pendingFilesInFlight.get(cacheKey);
    if (inFlight) return inFlight;

    const promise = this.pendingFiles(workspacePath, sessionId);

    this.pendingFilesInFlight.set(cacheKey, promise);
    try {
      const value = await promise;
      if (this.pendingFilesInFlight.get(cacheKey) === promise) {
        this.pendingFilesCache.set(cacheKey, { value, expiresAt: Date.now() + this.PENDING_FILES_TTL_MS });
      }
      return value;
    } finally {
      if (this.pendingFilesInFlight.get(cacheKey) === promise) this.pendingFilesInFlight.delete(cacheKey);
    }
  }

  /**
   * Get all files that have any tags (pending-review or reviewed) for a session.
   * Used to seed the FileSnapshotCache with gitignored files that have prior history.
   */
  async getTaggedFilesForSession(workspacePath: string, sessionId: string): Promise<string[]> {
    try {
      if (!database.isInitialized()) {
        await database.initialize();
      }

      const scope = this.workspaceScope(workspacePath, 2);
      const result = await database.query<{ file_path: string }>(`
        SELECT DISTINCT file_path
        FROM document_history
        WHERE ${scope.sql}
          AND ${this.md('sessionId')} = $1
          AND ${this.md('type')} IN ('pre-edit', 'incremental-approval')
      `, [sessionId, ...scope.params]);

      return await scope.filter(result.rows.map(row => row.file_path), file => file);
    } catch (error) {
      logger.main.error('[HistoryManager] Failed to get tagged files for session:', error);
      return [];
    }
  }

  /**
   * Get the timestamp of the most recently reviewed tag for a file.
   * Returns null if no reviewed tags exist.
   */
  async getLastReviewedTimestamp(filePath: string): Promise<number | null> {
    try {
      if (!database.isInitialized()) {
        await database.initialize();
      }

      const result = await database.query<{ last_reviewed_at: string }>(`
        SELECT MAX(CAST(metadata->>'updatedAt' AS bigint)) as last_reviewed_at
        FROM document_history
        WHERE file_path = $1
          AND ${this.md('status')} = 'reviewed'
          AND ${this.md('type')} = 'pre-edit'
      `, [filePath]);

      const val = result.rows[0]?.last_reviewed_at;
      return val ? parseInt(val, 10) : null;
    } catch (error) {
      logger.main.error('[HistoryManager] Failed to get last reviewed timestamp:', error);
      return null;
    }
  }

  /**
   * Get count of files with pending-review tags for a specific session
   */
  async getPendingCountForSession(workspacePath: string, sessionId: string): Promise<number> {
    try {
      return (await this.pendingFiles(workspacePath, sessionId)).length;
    } catch (error) {
      logger.main.error('[HistoryManager] Failed to get pending count for session:', error);
      return 0;
    }
  }

  /**
   * Called only after GitWorktreeService removes this root. Retire obsolete
   * metadata without saving, clearing or reloading any attached editor.
   * Never expand attached workspace folders or guess at missing file paths.
   */
  async retireRemovedWorktree(worktreePath: string): Promise<number> {
    const root = path.resolve(worktreePath);
    if (!path.isAbsolute(worktreePath) || root === path.parse(root).root) return 0;
    await this.initialize();
    const result = await database.query<CapturedReview>(`
      SELECT id, file_path AS "filePath", ${this.md('tagId')} AS "tagId", ${this.md('sessionId')} AS "sessionId"
      FROM document_history WHERE ${this.md('status')} = 'pending-review'
        AND substr(file_path, 1, length($1)) = $1
    `, [root + path.sep]);
    const rows = result.rows.filter(row => !hasParentTraversal(row.filePath));
    let count = 0;
    try {
      for (let i = 0; i < rows.length; i += 100) {
        // Stop if the root was recreated, its parent disappeared, or the
        // filesystem cannot confirm absence. lstat also sees dangling links.
        if (!(await fs.stat(path.dirname(root))).isDirectory()) break;
        try {
          await fs.lstat(root);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        count += (await this.reviewCaptured(rows.slice(i, i + 100))).size;
      }
    } finally {
      if (count) this.emitPendingCountChanged(worktreePath);
    }
    return count;
  }

  async clearAllPending(workspacePath: string): Promise<BulkReviewResult> {
    return this.clearPending(workspacePath);
  }

  async clearPendingForSession(workspacePath: string, sessionId: string): Promise<BulkReviewResult> {
    if (!sessionId) throw new Error('Missing review session');
    return this.clearPending(workspacePath, sessionId);
  }

  private async clearPending(workspacePath: string, sessionId?: string): Promise<BulkReviewResult> {
    if (!workspacePath) throw new Error('Missing review workspace');
    await this.initialize();
    const scope = this.workspaceScope(workspacePath, sessionId ? 2 : 1);
    const resultSet = await database.query<CapturedReview>(`
      SELECT id, file_path AS "filePath", ${this.md('tagId')} AS "tagId", ${this.md('sessionId')} AS "sessionId"
      FROM document_history
      WHERE ${this.md('status')} = 'pending-review' AND ${scope.sql}
        ${sessionId ? `AND ${this.md('sessionId')} = $1` : ''}
    `, sessionId ? [sessionId, ...scope.params] : scope.params);

    const rows = await scope.filter(resultSet.rows, row => row.filePath);
    const result = await coordinateBulkReview(workspacePath, sessionId, rows, files => this.reviewCaptured(files));
    if (rows.length) this.emitPendingCountChanged(workspacePath);
    return result;
  }

  // Files can be re-attributed or acquire new tags during editor or disk checks.
  private async reviewCaptured(files: CapturedReview[]): Promise<Set<number>> {
    const params: (string | number)[] = [Date.now()];
    const predicates = files.map(({ id, filePath, tagId, sessionId }) => {
      const n = params.push(id, filePath, tagId, sessionId);
      return `(id = $${n - 3} AND file_path = $${n - 2} AND ${this.md('tagId')} = $${n - 1} AND ${this.md('sessionId')} = $${n})`;
    });
    const updated = await database.query<{ id: number }>(`
      UPDATE document_history
      SET metadata = jsonb_set(jsonb_set(metadata, '{status}', '"reviewed"'), '{updatedAt}', to_jsonb($1::bigint))
      WHERE ${this.md('status')} = 'pending-review' AND (${predicates.join(' OR ')})
      RETURNING id
    `, params);
    return new Set(updated.rows.map(row => row.id));
  }

  /**
   * Fetch the most recent snapshot content for (filePath, sessionId,
   * snapshotType). Used by session-aware diff IPC to retrieve the pre-edit
   * baseline (snapshotType='pre-edit') or the AI's post-edit output
   * (snapshotType='ai-edit') for the active session.
   */
  async getLatestSnapshotContent(
    filePath: string,
    sessionId: string,
    snapshotType: SnapshotType | 'pre-edit',
  ): Promise<string | null> {
    try {
      if (!database.isInitialized()) {
        await database.initialize();
      }
      const result = await database.query<{ content: Buffer }>(
        `
          SELECT content
          FROM document_history
          WHERE file_path = $1
            AND ${this.md('sessionId')} = $2
            AND ${this.md('type')} = $3
          ORDER BY timestamp DESC
          LIMIT 1
        `,
        [filePath, sessionId, snapshotType],
      );
      if (result.rows.length === 0) return null;
      const decompressed = await gunzip(result.rows[0].content);
      return decompressed.toString('utf-8');
    } catch (error) {
      logger.main.error('[HistoryManager] getLatestSnapshotContent failed:', error);
      return null;
    }
  }

  async getDiffBaseline(filePath: string): Promise<{ content: string; tagType: 'pre-edit' | 'incremental-approval' } | null> {
    try {
      // SIMPLIFIED: With the unique constraint, there's only ONE pending tag per file
      // It will be either:
      // - A pre-edit tag (if no acceptances have happened yet)
      // - An incremental-approval tag (if user has accepted some changes)
      // Just return whichever one is pending
      const pendingTags = await this.getPendingTags(filePath, { strict: true });
      if (pendingTags.length === 0) {
        return null; // No AI session in progress
      }

      const pendingTag = pendingTags[0];
      const contentLength = pendingTag.content?.length ?? 0;
      if (contentLength === 0) {
        logger.main.warn('[HistoryManager] getDiffBaseline returning empty content:', {
          filePath,
          tagId: pendingTag.id,
          tagType: pendingTag.type,
          sessionId: pendingTag.sessionId,
        });
      }
      return {
        content: pendingTag.content,
        tagType: pendingTag.type as 'pre-edit' | 'incremental-approval'
      };
    } catch (error) {
      logger.main.error('[HistoryManager] Failed to get diff baseline:', error);
      throw error;
    }
  }
}

// Export singleton instance
export const historyManager = new HistoryManager();
