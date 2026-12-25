/**
 * ProjectFileSyncService
 *
 * Background service that keeps .md files synced to ProjectSyncRoom.
 * Runs continuously in the main process, not tied to open tabs.
 *
 * Responsibilities:
 *   - Startup sync sweep: scan .md files, diff against server, push/pull changes
 *   - Ongoing sync: hook into file watcher for .md file events, push on save
 *   - Remote changes: write files received from mobile to disk
 *   - File watcher echo suppression: don't re-sync files we just wrote
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { createHash } from 'crypto';
import { logger } from '../utils/logger';
import { ProjectSyncProvider, type ProjectSyncManifestFile, type ProjectSyncResponse, type ProjectSyncFileUpdate, type ProjectFilePushOutcome } from '@nimbalyst/runtime/sync';
import { getPersonalDocSyncConfig } from './SyncManager';
import { timeStartupPhase } from '../utils/startupTiming';
import { database } from '../database/PGLiteDatabaseWorker';
import { dirtyEditorRegistry } from './DirtyEditorRegistry';
import { getPersonalSessionJwt } from './StytchAuthService';
import { hashProjectFiles, scanProjectSyncCandidates } from './ProjectManifestHasher';
import { exceedsProjectSyncLimit, OversizedFileWarnings, projectSyncTitle, storedSyncIds } from './projectFileSyncLimits';
import { keepDivergedRemoteCopy } from './projectFileSyncConflicts';
import { isInWiki, isProjectSyncPath, isWikiMarkerPath, PROJECT_SYNC_CANDIDATES, ProjectSyncWikiRules, wikiMarkerFirst } from './sync/projectSyncWikiRules';
import { parseDiskStamp, persistDiskStamps, stampMatches, type DiskStamp, type ScannedFile } from './projectFileSyncDiskCache';
import { LOCAL_COPY_PROBES_PER_WORKSPACE, LocalCopyReader, mapBounded, planRemoteWrite, UnknownLocalCopyWarnings } from './projectFileSyncLocalState';

interface SyncedFileState {
  syncId: string;
  contentHash: string;
  lastSyncedMtime: number;
}

/** What writeRemoteFileToDisk did with one offered file; logged per sync response. */
type RemoteWriteOutcome =
  | 'written' | 'in-sync' | 'not-sync-path' | 'deferred-dirty'
  | 'kept-local-newer' | 'kept-local-diverged' | 'moved-away' | 'deleted-locally' | 'failed'
  // On disk but unreadable, or the workspace root is missing: nothing done (projectFileSyncLocalState).
  | 'unknown-local'
  // A delete held for its re-check that a later remote offer or delete of the doc replaced: nothing done.
  | 'superseded'
  // A held delete whose doc is open with unsaved edits at the re-check: nothing done or deferred.
  | 'dirty-at-recheck'
  // A delete planned while a newer version of the doc, offered here, could not be written yet: nothing done.
  | 'newer-unwritten';

/** The workspace folder is not the one sync started with in this app run: no manifest is built from it. */
class ReplacedWorkspaceError extends Error {
  constructor(workspacePath: string) {
    super(`Workspace ${workspacePath} was replaced at its path since sync started; no manifest is built from it`);
  }
}

/**
 * A delete decided on a missing file, held for its re-check. A remote offer or
 * delete of the same doc that arrives meanwhile supersedes it: `fileDelete`
 * carries no version, so the held delete would remove whatever the server
 * holds by then, and the later message decides for itself. A watcher unlink
 * holds one too, with no offered file.
 */
interface DocHold {
  projectId: string;
  syncId: string;
  superseded: boolean;
  /** The project's lifecycle (`lifeOf`) when the operation began; a disconnect or shutdown ends it. */
  life: string;
}

/** A delete an offer decided on, held with the offer it re-checks. */
interface HeldDelete extends DocHold {
  file: ProjectSyncFileUpdate;
  /** The `messageSeq` the offer arrived at; see `lastUnreadableAbout`. */
  since: number;
}

/**
 * The wait before a delete decided on a missing file is checked once more. An
 * editor's safe save (the original renamed aside, then the new file written)
 * or a Windows replace leaves the path missing for a moment, and a sent
 * `fileDelete` cannot be called back: it has no ack and removes the doc from
 * every device. A sync response re-checks all of its deletes after one wait,
 * so removing a folder of many docs costs one wait, not one per file.
 */
const LOCAL_DELETE_RECHECK_MS = 250;

/**
 * Waits before an unknown local copy (a lock, a denied read, a missing root) is
 * looked at again, one per retry. A lock that clears with no file event and a
 * socket that stays connected would otherwise leave the doc stale until the
 * next reconnect. After the last one the doc waits for the next sync. A newer
 * message about the doc, its project's disconnect and shutdown cancel a retry.
 */
const UNKNOWN_LOCAL_RETRY_MS = [2_000, 10_000, 30_000, 60_000];

/**
 * How long the startup sweep's manifest may stand in for the first sync
 * request's. The socket normally opens within seconds of the sweep; past this
 * the request walks disk again even if no save or delete was seen.
 */
const STARTUP_MANIFEST_REUSE_MS = 60_000;

export class ProjectFileSyncService {
  private provider: ProjectSyncProvider | null = null;
  private projectStates = new Map<string, Map<string, SyncedFileState>>(); // projectId -> (syncId -> state)
  // projectId -> (syncId -> hash of the bytes on disk at a size + mtime). Lets a
  // manifest build skip files that have not moved; see projectFileSyncDiskCache.
  private diskStamps = new Map<string, Map<string, DiskStamp>>();
  private recentlyWrittenFiles = new Set<string>(); // absolute paths of files we just wrote from remote
  private writeSuppressionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Remote writes held back because the target is open in a dirty editor; keyed
  // by absolute path, latest update wins. Flushed when the editor becomes clean.
  // `since` is the `messageSeq` the offer arrived at (see lastUnreadableAbout).
  private deferredRemoteWrites = new Map<string, { projectId: string; workspacePath: string; file: ProjectSyncFileUpdate; since: number }>();
  private sweepListeners = new Set<(projectId: string, filePaths: string[]) => void>();
  // Remote deletes held back because the target is open in a dirty editor; keyed
  // by absolute path. Resolved when the editor becomes clean.
  private deferredRemoteDeletes = new Map<string, { projectId: string; workspacePath: string; syncId: string; filePath: string }>();
  private cleanUnsubscribe: (() => void) | null = null;
  private oversizedWarnings = new OversizedFileWarnings();
  /** Per project, a count of local saves and deletes seen; see syncProject. */
  private localDiskEvents = new Map<string, number>();
  private unknownLocalWarnings = new UnknownLocalCopyWarnings();
  /** Reads local copies and remembers each workspace's folder for the life of the process; never reset. */
  private localCopies = new LocalCopyReader();
  /**
   * Versions offered here that are not written yet, from the start of their first look (an unknown local copy, a
   * write that failed, or one deferred for a dirty editor keeps them), as content hash -> the `messageSeq` of the
   * latest look that noted it, by project and syncId. While one stands, a delete planned for any other version of
   * the doc is refused: `fileDelete` carries no version and would remove it. A write ends its own version and those
   * noted by looks that began no later than its own; a version found here, or a push the server says it holds, ends
   * only its own; a push the server just stored ends its own and those noted before it was sent; a baseline that
   * goes, a server delete or a disconnect end them all.
   */
  private unwritten = new Map<string, Map<string, number>>();
  /** Remote versions already kept as a conflict copy in this app run, by project, syncId and content hash. */
  private keptRemoteCopies = new Set<string>();
  /** Watcher unlinks whose path is being checked again, by path; a save of the path, or a later unlink of it, supersedes the check. */
  private localDeleteChecks = new Map<string, DocHold>();
  /** Deletes waiting for their re-check, by project and syncId (two projects can hold a doc at the same relative path). */
  private heldDeletes = new Map<string, DocHold>();
  /** Scheduled re-looks at a doc whose local copy was unknown, by project and syncId. */
  private unknownRetries = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * When a doc last had a message that supersedes what is held for it, as a number from `messageSeq`, by
   * project and syncId. A first look notes it at its start; a look that finds it changed before it would hold a
   * delete has been overtaken, and holds nothing. Cleared with the project.
   */
  private lastMessageAbout = new Map<string, number>();
  private messageSeq = 0;
  /**
   * When a doc last had a message that could not be decrypted, as a number from `messageSeq`, by project and
   * syncId. An offer that arrived before it (one deferred for a dirty editor and replayed later, or still being
   * looked at, retried or redone) was overtaken by a version this desktop cannot see: it may still write its
   * content here or keep it as a conflict copy, but it never re-pushes local content or sends a delete, since
   * either would replace that version on the server. Cleared with the project.
   */
  private lastUnreadableAbout = new Map<string, number>();
  /**
   * Lifecycle of each project's operations. A disconnect moves the project's, a shutdown every project's, so
   * a hold, unlink check, look or retry that began before cannot send a delete or write afterwards: a
   * `fileDelete` sent to a disconnected provider is queued and replayed on reconnect with no version.
   */
  private projectLife = new Map<string, number>();
  private serviceLife = 0;
  private lifeSeq = 0;
  /**
   * Local saves of a doc in progress, by project and syncId, set before the save's first await. While one is
   * in progress a remote look at the doc does not write, delete or settle anything: it stops and leaves a
   * `redo`. A save that changed the doc then counts as a newer message (the redos are dropped); a save that
   * proves unchanged runs them, so a retry or held delete it paused still finishes. A redo that replays a
   * remote offer carries it (`offer`), so a message that could not be decrypted keeps it as it keeps a deferred
   * write (handleUnreadableRemoteFile).
   */
  private pendingSaves = new Map<string, { count: number; redo: Array<{ run: () => Promise<unknown>; offer?: ProjectSyncFileUpdate }> }>();
  /** The pause before a delete's re-check; a field so tests can stand in for the clock. */
  private waitBeforeLocalDelete = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, LOCAL_DELETE_RECHECK_MS));
  private wikiRules = new ProjectSyncWikiRules({
    baselineHash: (projectId, syncId) => this.projectStates.get(projectId)?.get(syncId)?.contentHash,
    forget: async (projectId, syncId, filePath) => {
      this.suppressFileWatcherEcho(filePath);
      this.fileMapFor(projectId)?.fileMap.delete(syncId);
      await this.deleteBaseline(projectId, syncId);
    },
  });

  constructor() {
    // When an editor saves or closes, retry any remote write/delete we deferred
    // for it. A path has at most one pending op (they supersede each other).
    this.cleanUnsubscribe = dirtyEditorRegistry.onBecameClean((filePath) => {
      void this.flushDeferredWrite(filePath);
      void this.flushDeferredDelete(filePath);
    });
  }

  /**
   * Initialize the service. Creates the ProjectSyncProvider and sets up event handlers.
   */
  async initialize(): Promise<void> {
    const config = getPersonalDocSyncConfig();
    if (!config) {
      logger.main.info('[ProjectFileSync] Sync not configured, skipping initialization');
      return;
    }

    // A prior shutdown() (sync reinitialize) removed the dirty-editor clean
    // listener; without it, deferred remote writes/deletes would never flush.
    if (!this.cleanUnsubscribe) {
      this.cleanUnsubscribe = dirtyEditorRegistry.onBecameClean((filePath) => {
        void this.flushDeferredWrite(filePath);
        void this.flushDeferredDelete(filePath);
      });
    }

    this.provider = new ProjectSyncProvider({
      serverUrl: config.serverUrl,
      orgId: config.orgId,
      personalMemberId: config.personalMemberId,
      encryptionKey: config.encryptionKeyRaw,
      getJwt: async () => {
        // Re-fetch config each time to get fresh JWT
        const fresh = getPersonalDocSyncConfig();
        if (!fresh) throw new Error('Sync config unavailable');
        // The config doesn't directly expose a JWT getter, so we need
        // to get it from the SyncManager's auth flow
        const jwt = getPersonalSessionJwt();
        if (!jwt) throw new Error('Personal sync JWT unavailable');
        return jwt;
      },
    });

    // Handle sync response (initial diff)
    this.provider.onSyncResponse((projectId, response) => {
      this.handleSyncResponse(projectId, response);
    });

    // Handle realtime file updates from mobile
    this.provider.onFileUpdate((projectId, file) => {
      this.handleRemoteFileUpdate(projectId, file);
    });

    // Handle realtime file deletions from mobile
    this.provider.onFileDelete((projectId, syncId) => {
      this.handleRemoteFileDelete(projectId, syncId);
    });

    // A message about a doc that could not be decrypted (skipped by the provider)
    this.provider.onUnreadableFile((projectId, syncId) => {
      this.handleUnreadableRemoteFile(projectId, syncId);
    });

    logger.main.info('[ProjectFileSync] Initialized');
  }

  /**
   * Start syncing a project. Scans .md files, builds manifest, connects to ProjectSyncRoom.
   *
   * @param workspacePath - Absolute path to the project directory
   * @param encryptedProjectId - The encrypted project ID for room routing
   */
  async syncProject(workspacePath: string, encryptedProjectId: string): Promise<void> {
    if (!this.provider) return;

    const projectName = path.basename(workspacePath);
    logger.main.info(`[ProjectFileSync] Starting sync for ${projectName}`);

    try {
      // Restore the durable last-synced baseline so the conflict guard can tell
      // which files diverged locally before this restart (NIM-853, Layer 3).
      await this.loadBaseline(encryptedProjectId);

      // Initial sweep: scan current disk (hashing only files whose size or mtime
      // moved), refresh the file-map, and seed a baseline only for files with no
      // persisted one. buildManifest logs its rehashed/cached counts.
      const eventsBeforeSweep = this.localDiskEvents.get(encryptedProjectId) ?? 0;
      let startupManifest: ProjectSyncManifestFile[] | null = await timeStartupPhase(
        `ProjectFileSync.buildManifest(${projectName})`,
        () => this.buildManifest(workspacePath, encryptedProjectId, { seedBaseline: true }),
      ).catch((err) => {
        // Still connected, so the pause can lift when the folder is back; each request's build refuses meanwhile.
        if (err instanceof ReplacedWorkspaceError) return null;
        throw err;
      });
      const sweptAt = Date.now();

      // Connect with a manifest *builder* (not a static array): every reconnect
      // re-announces current disk state so the server never compares against a
      // stale startup snapshot (NIM-853, Layer 1). seedBaseline:false on
      // reconnect preserves an existing baseline that may reflect local edits.
      //
      // The first request follows the sweep within seconds, so it takes the
      // sweep's manifest instead of walking again (that second walk cost
      // HomeScanner 15.4s at startup, NIM-7868), unless a local save or
      // delete arrived since the sweep began, the sweep is over a minute old,
      // or a full rehash was asked for. Every later request walks disk.
      await timeStartupPhase(
        `ProjectFileSync.connect(${projectName})`,
        () => this.provider!.connect(
          encryptedProjectId,
          async ({ fullRehash }) => {
            const handoff = startupManifest;
            startupManifest = null;
            if (
              handoff
              && !fullRehash
              && (this.localDiskEvents.get(encryptedProjectId) ?? 0) === eventsBeforeSweep
              && Date.now() - sweptAt <= STARTUP_MANIFEST_REUSE_MS
              && !(await this.localCopies.rootReplaced(workspacePath))
            ) {
              return handoff;
            }
            return this.buildManifest(workspacePath, encryptedProjectId, { seedBaseline: false, fullRehash });
          },
        ),
      );
    } catch (err) {
      logger.main.error(`[ProjectFileSync] Failed to sync project:`, err);
    }
  }

  /**
   * Build the wire manifest (current on-disk content hash + mtime per .md file)
   * for a project, refreshing the file-map cache. Called on every (re)connect so
   * the server always diffs against current disk, never a stale snapshot.
   *
   * @param opts.seedBaseline when true (startup only), also seed the in-memory
   *   last-synced baseline from current disk. Reconnects pass false so an
   *   existing baseline (which may reflect locally-diverged content) is kept.
   * @param opts.fullRehash re-read every file instead of reusing the hash of a
   *   file whose size and mtime have not moved. Only an explicit resync asks.
   */
  private async buildManifest(
    workspacePath: string,
    encryptedProjectId: string,
    opts: { seedBaseline: boolean; fullRehash?: boolean },
  ): Promise<ProjectSyncManifestFile[]> {
    const startedAt = Date.now();
    // The first sweep remembers the folder; a stand-in found now, or after the walk, gives no manifest.
    if (await this.localCopies.rootReplaced(workspacePath)) throw new ReplacedWorkspaceError(workspacePath);
    const scanned = await this.scanSyncFiles(workspacePath);
    const mdFiles = scanned.map((f) => f.filePath);
    const manifest: ProjectSyncManifestFile[] = [];

    // Ensure the file-map cache exists for this project (syncId -> absolutePath).
    const fileMapCache = ((this as any)._fileMapCache ||= new Map<string, { fileMap: Map<string, string>; workspacePath: string }>());
    let cache = fileMapCache.get(encryptedProjectId) as { fileMap: Map<string, string>; workspacePath: string } | undefined;
    if (!cache) {
      cache = { fileMap: new Map<string, string>(), workspacePath };
      fileMapCache.set(encryptedProjectId, cache);
    }

    let baseline = this.projectStates.get(encryptedProjectId);
    if (opts.seedBaseline && !baseline) {
      baseline = new Map();
      this.projectStates.set(encryptedProjectId, baseline);
    }

    // A file whose size and mtime match its stamp reuses the stamped hash; only
    // the rest are read and hashed.
    const stamps = this.diskStampsFor(encryptedProjectId);
    const entries = scanned.map((file) => {
      const syncId = this.syncIdFromPath(path.relative(workspacePath, file.filePath));
      const stamp = stamps.get(syncId);
      return { file, syncId, cachedHash: !opts.fullRehash && stampMatches(stamp, file) ? stamp.hash : undefined };
    });
    const toHash = entries.filter((e) => e.cachedHash === undefined).map((e) => e.file.filePath);

    // Read + sha256 on a worker thread. Only digests come back, so file
    // contents never cross the thread boundary.
    const hashedByPath = new Map((await hashProjectFiles(toHash)).map((h) => [h.filePath, h]));
    if (await this.localCopies.rootReplaced(workspacePath)) throw new ReplacedWorkspaceError(workspacePath);
    const freshStamps: Array<{ syncId: string; stamp: DiskStamp }> = [];

    for (const { file, syncId, cachedHash } of entries) {
      const filePath = file.filePath;
      try {
        let contentHash: string;
        let lastModifiedAt: number;
        if (cachedHash !== undefined) {
          contentHash = cachedHash;
          lastModifiedAt = file.mtime;
        } else {
          const entry = hashedByPath.get(filePath);
          if (!entry || entry.error || !entry.contentHash || entry.lastModifiedAt == null) {
            // Log and skip, so a single unreadable file never truncates the manifest.
            logger.main.error(`[ProjectFileSync] Failed to process ${filePath}: ${entry?.error ?? 'no hash'}`);
            continue;
          }
          contentHash = entry.contentHash;
          lastModifiedAt = entry.lastModifiedAt;
          // The worker stats after reading. Only stamp when that mtime equals the
          // scan's, so the hash belongs to the size + mtime it is stored under.
          if (lastModifiedAt === file.mtime) {
            freshStamps.push({ syncId, stamp: { hash: contentHash, size: file.size, mtime: file.mtime } });
          }
        }

        manifest.push({ syncId, contentHash, lastModifiedAt, hasYjs: false, yjsSeq: 0 });
        cache.fileMap.set(syncId, filePath);

        // First sweep only: seed a baseline for files that have no persisted one
        // (brand-new / never synced). Files with a loaded baseline keep it, so a
        // pre-restart divergence remains detectable.
        if (opts.seedBaseline && baseline && !baseline.has(syncId)) {
          await this.setBaseline(encryptedProjectId, syncId, contentHash, lastModifiedAt);
        }
      } catch (err) {
        logger.main.error(`[ProjectFileSync] Failed to process ${filePath}:`, err);
      }
    }

    await this.recordDiskStamps(encryptedProjectId, freshStamps);
    logger.main.info(
      `[ProjectFileSync] buildManifest(${path.basename(workspacePath)}): ${manifest.length} files, ${toHash.length} rehashed, ${entries.length - toHash.length} cached${opts.fullRehash ? ' (full rehash)' : ''} in ${Date.now() - startedAt}ms`,
    );

    for (const listener of this.sweepListeners) listener(encryptedProjectId, mdFiles);
    return manifest;
  }

  /** Called with the files every sweep (startup and each reconnect) found. Returns the unsubscribe. */
  onSwept(listener: (encryptedProjectId: string, filePaths: string[]) => void): () => void {
    this.sweepListeners.add(listener);
    return () => this.sweepListeners.delete(listener);
  }

  /**
   * Re-announce current disk to a connected room, so the server re-offers what
   * this desktop lacks and asks for what it missed: after the wiki's marker
   * appears here (tables refused before it now arrive), and after a watcher
   * outage. Resolves once the request is sent or skipped.
   */
  resync(encryptedProjectId: string, opts: { fullRehash?: boolean } = {}): Promise<void> {
    return (opts.fullRehash
      ? this.provider?.resync(encryptedProjectId, { fullRehash: true })
      : this.provider?.resync(encryptedProjectId)) ?? Promise.resolve();
  }

  /**
   * Handle a local file save event (from file watcher). Pushes the file to the server.
   */
  async handleFileSaved(filePath: string, workspacePath: string, encryptedProjectId: string): Promise<void> {
    this.noteLocalDiskEvent(encryptedProjectId);
    if (!this.provider) return;

    // The path was written after the unlink being checked: that delete must
    // not follow this save's push to the server.
    const pendingDelete = this.localDeleteChecks.get(filePath);
    if (pendingDelete) pendingDelete.superseded = true;

    // Suppress echoes from files we just wrote from remote
    if (this.recentlyWrittenFiles.has(filePath)) return;

    if (!isProjectSyncPath(filePath, workspacePath)) return;

    const relativePath = path.relative(workspacePath, filePath);
    const syncId = this.syncIdFromPath(relativePath);
    // Before any await: a remote write already past its read must not land on
    // what this save is about to read and push.
    const key = this.beginSave(encryptedProjectId, syncId);
    // Any way out but the proven-unchanged one below counts as a change.
    let changed = true;
    try {
      // Pushed only when the workspace is verifiably the folder sync started
      // with both before and after the read: a stand-in at the path (paused) or
      // a root that cannot be checked sends nothing.
      if (!(await this.localCopies.rootVerified(workspacePath))) return;
      const stat = await fs.stat(filePath);
      if (exceedsProjectSyncLimit(stat.size, relativePath)) {
        this.oversizedWarnings.warn(filePath, stat.size);
        return;
      }
      // Stat came before the read, so if the file changes in between, the stamp
      // carries the older mtime and the next manifest build rehashes it.
      const content = await fs.readFile(filePath, 'utf-8');
      if (!(await this.localCopies.rootVerified(workspacePath))) return;
      const title = projectSyncTitle(filePath);
      const stamp: DiskStamp = { hash: this.sha256(content), size: stat.size, mtime: Math.floor(stat.mtimeMs) };

      // Register newly-created files in the file map so remote deletes/updates
      // from mobile can be applied to the right local path. The map is only
      // seeded at startup (buildManifest), so files created after the sweep
      // would otherwise be invisible to round-trip handling.
      this.fileMapFor(encryptedProjectId)?.fileMap.set(syncId, filePath);

      // A save that left the content at the agreed baseline (touch, format-on-
      // save with no change, a re-save) has nothing for the server.
      // It also supersedes nothing: a remote offer held or retried for the doc
      // was decided against this same content, and still applies.
      if (this.projectStates.get(encryptedProjectId)?.get(syncId)?.contentHash === stamp.hash) {
        changed = false;
        await this.recordDiskStamps(encryptedProjectId, [{ syncId, stamp }]);
        return;
      }

      // A save that changed the doc is newer than any remote offer still held,
      // retried or being looked at: those must not write over it or delete it,
      // and the push below is what the server gets.
      this.supersedeHeldDelete(encryptedProjectId, syncId);

      const sentAt = this.messageSeq;
      const outcome = await this.provider.pushFileContent(
        encryptedProjectId,
        syncId,
        content,
        relativePath,
        title,
        Math.floor(stat.mtimeMs)
      );

      // Content the server stored is the agreed baseline (durable so the
      // conflict guard survives a restart).
      await this.setBaselinesForStored(encryptedProjectId, outcome, [{ syncId, content, lastModifiedAt: Math.floor(stat.mtimeMs) }], sentAt);
      await this.recordDiskStamps(encryptedProjectId, [{ syncId, stamp }]);
    } catch (err) {
      logger.main.error(`[ProjectFileSync] Failed to push file save:`, err);
    } finally {
      this.endSave(encryptedProjectId, syncId, key, changed);
    }
  }

  private beginSave(projectId: string, syncId: string): string {
    const key = this.docKey(projectId, syncId);
    const save = this.pendingSaves.get(key);
    if (save) save.count++;
    else this.pendingSaves.set(key, { count: 1, redo: [] });
    return key;
  }

  private endSave(projectId: string, syncId: string, key: string, changed: boolean): void {
    // A change supersedes (and drops the redos); the push above already did unless the save failed first.
    if (changed) this.supersedeHeldDelete(projectId, syncId);
    const save = this.pendingSaves.get(key);
    if (!save || --save.count > 0) return;
    this.pendingSaves.delete(key);
    for (const redo of save.redo) void redo.run();
  }

  /**
   * A remote look stopped only because a save of the doc is in progress: it runs again when the save proves
   * unchanged. `offer` is the remote offer it replays, if it replays one.
   */
  private redoAfterSave(key: string, run: () => Promise<unknown>, offer?: ProjectSyncFileUpdate): void {
    this.pendingSaves.get(key)?.redo.push({ run, offer });
  }

  /**
   * Push a locally created/saved file to the server immediately, without
   * waiting for the OS file watcher. Used when the app itself creates a
   * document (e.g. the createDocument AI tool) so a newly created doc syncs
   * to mobile right away instead of depending on a best-effort watcher event.
   *
   * Suppresses the subsequent watcher echo so the file is not pushed twice.
   */
  async pushLocalFileNow(filePath: string, workspacePath: string, encryptedProjectId: string): Promise<void> {
    await this.handleFileSaved(filePath, workspacePath, encryptedProjectId);
    // handleFileSaved already ran the push; suppress the watcher's later
    // add/change echo for this path so we don't re-send identical content.
    this.suppressFileWatcherEcho(filePath);
  }

  /**
   * Handle a local file deletion event. Pushes the deletion to the server.
   */
  handleFileDeleted(syncId: string, encryptedProjectId: string): void {
    if (!this.provider) return;
    this.provider.deleteFile(encryptedProjectId, syncId);
    void this.deleteBaseline(encryptedProjectId, syncId);
    this.fileMapFor(encryptedProjectId)?.fileMap.delete(syncId);
  }

  /**
   * Handle a local file deletion by absolute path (from the file watcher).
   * The syncId is derived deterministically from the relative path.
   *
   * The watcher's unlink is not proof the file is gone: on Linux, chokidar
   * reports every file of a folder that just became unreadable as unlinked
   * while the files are still there. The path is checked again, and the delete
   * goes out only on a confirmed absence with the workspace root present. A
   * save of the same path while the check runs (an unlink then an add, as a
   * non-atomic save does) wins: its push is what the server keeps.
   *
   * The delete follows the same per-doc rules as one an offer decides on: a
   * remote message about the doc that arrives during the first look overtakes
   * it, the absence is held and checked again after LOCAL_DELETE_RECHECK_MS, a
   * message during the hold supersedes it, and a later unlink of the path
   * replaces an earlier check, so only the last one can send.
   */
  private noteLocalDiskEvent(projectId: string): void {
    this.localDiskEvents.set(projectId, (this.localDiskEvents.get(projectId) ?? 0) + 1);
  }

  async handleFileDeletedByPath(filePath: string, workspacePath: string, encryptedProjectId: string): Promise<void> {
    this.noteLocalDiskEvent(encryptedProjectId);
    const relativePath = path.relative(workspacePath, filePath);
    const syncId = this.syncIdFromPath(relativePath);
    const previous = this.localDeleteChecks.get(filePath);
    if (previous) previous.superseded = true;
    const check: DocHold = { projectId: encryptedProjectId, syncId, superseded: false, life: this.lifeOf(encryptedProjectId) };
    this.localDeleteChecks.set(filePath, check);
    const key = this.docKey(encryptedProjectId, syncId);
    const lookBegan = this.lastMessageAbout.get(key);
    const ended = () => check.superseded || this.lifeOf(encryptedProjectId) !== check.life;
    let held = false;
    try {
      const local = await this.localCopies.read(filePath, workspacePath);
      if (ended() || this.lastMessageAbout.get(key) !== lookBegan) return;
      if (local.kind === 'unknown') {
        this.unknownLocalWarnings.warn(workspacePath, filePath, local);
        return;
      }
      if (local.kind === 'present') {
        logger.main.info(`[ProjectFileSync] Unlink reported but the file is still there; no delete: ${relativePath}`);
        return;
      }
      // No await between the check above and the hold.
      this.holdDoc(check);
      held = true;
      await this.waitBeforeLocalDelete();
      if (ended()) return;
      const again = await this.localCopies.read(filePath, workspacePath);
      // Checked after the last read: a save, unlink, remote message or disconnect may have come during the wait or the read.
      if (ended()) return;
      if (again.kind === 'unknown') {
        this.unknownLocalWarnings.warn(workspacePath, filePath, again);
        return;
      }
      if (again.kind === 'present') {
        logger.main.info(`[ProjectFileSync] Unlinked file is back at the re-check; no delete: ${relativePath}`);
        return;
      }
      logger.main.info(`[ProjectFileSync] Local delete: ${relativePath}`);
      this.handleFileDeleted(syncId, encryptedProjectId);
    } catch (err) {
      logger.main.error(`[ProjectFileSync] Local delete failed: ${relativePath}`, err);
    } finally {
      if (held) this.releaseHeldDelete(check);
      if (this.localDeleteChecks.get(filePath) === check) this.localDeleteChecks.delete(filePath);
    }
  }

  /**
   * Disconnect from a project.
   */
  disconnectProject(encryptedProjectId: string): void {
    this.endOperations(encryptedProjectId);
    this.provider?.disconnect(encryptedProjectId);
    this.projectStates.delete(encryptedProjectId);
    this.diskStamps.delete(encryptedProjectId);
    for (const map of [this.lastMessageAbout, this.lastUnreadableAbout]) {
      for (const key of map.keys()) {
        if (key.startsWith(`${encryptedProjectId}\0`)) map.delete(key);
      }
    }
    for (const key of this.unwritten.keys()) {
      if (key.startsWith(`${encryptedProjectId}\0`)) this.unwritten.delete(key);
    }
  }

  /**
   * End every operation still running for a project (or, with null, for every project): holds and unlink
   * checks are superseded, scheduled retries cancelled, writes and deletes deferred for a dirty editor
   * dropped, and the lifecycle moved so looks and retries already running act on nothing. The next connect
   * diffs against disk again and the server offers what is still needed.
   */
  private endOperations(projectId: string | null): void {
    const mine = (p: string) => projectId === null || p === projectId;
    if (projectId === null) this.serviceLife = ++this.lifeSeq;
    else this.projectLife.set(projectId, ++this.lifeSeq);
    for (const held of this.heldDeletes.values()) if (mine(held.projectId)) held.superseded = true;
    for (const check of this.localDeleteChecks.values()) if (mine(check.projectId)) check.superseded = true;
    for (const key of [...this.unknownRetries.keys()]) {
      if (projectId === null || key.startsWith(`${projectId}\0`)) this.cancelUnknownRetry(key);
    }
    for (const [key, save] of this.pendingSaves) {
      if (projectId === null || key.startsWith(`${projectId}\0`)) save.redo = [];
    }
    for (const [p, w] of [...this.deferredRemoteWrites]) if (mine(w.projectId)) this.deferredRemoteWrites.delete(p);
    for (const [p, d] of [...this.deferredRemoteDeletes]) if (mine(d.projectId)) this.deferredRemoteDeletes.delete(p);
  }

  private lifeOf(projectId: string): string {
    return `${this.serviceLife}:${this.projectLife.get(projectId) ?? 0}`;
  }

  /**
   * Shutdown: disconnect all projects.
   */
  shutdown(): void {
    this.endOperations(null);
    this.provider?.disconnectAll();
    this.projectStates.clear();
    this.diskStamps.clear();
    this.lastMessageAbout.clear();
    this.lastUnreadableAbout.clear();
    this.unwritten.clear();
    for (const timer of this.writeSuppressionTimers.values()) {
      clearTimeout(timer);
    }
    this.writeSuppressionTimers.clear();
    this.recentlyWrittenFiles.clear();
    this.deferredRemoteWrites.clear();
    this.deferredRemoteDeletes.clear();
    this.cleanUnsubscribe?.();
    this.cleanUnsubscribe = null;
  }

  // MARK: - Sync Response Handling

  private async handleSyncResponse(projectId: string, response: ProjectSyncResponse): Promise<void> {
    // The whole response belongs to the connection it came on. A disconnect or
    // shutdown while it is applied stops the rest of it (writes, deletes,
    // pushes): the disconnect clears the baselines the conflict guard needs, and
    // the next connect asks the server again.
    const life = this.lifeOf(projectId);
    const live = () => this.lifeOf(projectId) === life;
    // Taken before the first await. A message that could not be decrypted and
    // arrives while this response is applied is newer than every entry in it:
    // an offer then neither deletes nor re-pushes (lastUnreadableAbout), the
    // response's delete of that doc is dropped, and the doc is not pushed for
    // needFromClient, since each would replace the unseen version on the server.
    const arrivedAt = this.messageSeq;
    const overtaken = (syncId: string) => (this.lastUnreadableAbout.get(this.docKey(projectId, syncId)) ?? -1) > arrivedAt;
    // Pushes whose ack was lost and which the server says it holds are agreed
    // content; settle them before the diff below consults the baseline.
    // A version handed over before this response may be newer than a push it
    // confirms (saved elsewhere after the server built the response), so a
    // confirmed push ends only its own recorded version (ADV-R2-1).
    for (const p of response.confirmedPushes ?? []) {
      if (!live()) return;
      await this.setBaseline(projectId, p.syncId, p.contentHash, p.lastModifiedAt, 'own');
    }
    const cache = this.fileMapFor(projectId);
    if (!cache || !live()) return;

    const startedAt = Date.now();
    const updatedCount = response.updatedFiles.length;
    const newCount = response.newFiles.length;
    const deleteCount = response.deletedSyncIds.length;
    const needFromClientCount = response.needFromClient.length;
    // logger.main.info(`[ProjectFileSync] handleSyncResponse start: updated=${updatedCount} new=${newCount} deleted=${deleteCount} needFromClient=${needFromClientCount}`);

    // Write updated/new files from server to disk
    const writePhaseStart = Date.now();
    const filesToWrite = wikiMarkerFirst([...response.updatedFiles, ...response.newFiles], cache.workspacePath);
    const outcomes = new Map<RemoteWriteOutcome, string[]>();
    const record = (outcome: RemoteWriteOutcome | 'recheck', syncId: string) => {
      if (outcome !== 'recheck') outcomes.set(outcome, [...(outcomes.get(outcome) ?? []), syncId]);
    };
    // Deletes the offers decided on, each decided again after one shared wait.
    const recheck: HeldDelete[] = [];
    for (const file of filesToWrite) {
      if (!live()) break;
      record(await this.writeRemoteFileToDisk(projectId, cache.workspacePath, file, recheck, 0, life, arrivedAt), file.syncId);
    }
    if (recheck.length > 0) {
      try {
        await this.waitBeforeLocalDelete();
        // Together, so their folder and root checks are shared; each still probes its own path. At most one probe
        // bound of them at a time, counting the re-push read and upload a restored or edited doc goes on to.
        const again = await mapBounded(recheck, LOCAL_COPY_PROBES_PER_WORKSPACE, (held) => this.writeRemoteFileToDisk(projectId, cache.workspacePath, held.file, held));
        recheck.forEach((held, i) => record(again[i], held.file.syncId));
      } finally {
        for (const held of recheck) this.releaseHeldDelete(held);
      }
    }
    if (filesToWrite.length > 0) {
      // Per outcome, with the syncIds of everything not written. A set of files
      // the server re-offers on every reconnect shows up here as the same ids.
      const summary = [...outcomes].map(([outcome, ids]) =>
        outcome === 'written' ? `written=${ids.length}` : `${outcome}=${ids.length} [${ids.slice(0, 50).join(',')}${ids.length > 50 ? ',...' : ''}]`,
      ).join(' ');
      logger.main.info(`[ProjectFileSync] handleSyncResponse offered ${filesToWrite.length} remote files in ${Date.now() - writePhaseStart}ms: ${summary}`);
    }

    // Delete files that were deleted on server
    for (const syncId of response.deletedSyncIds) {
      if (!live()) return;
      if (overtaken(syncId)) continue;
      this.supersedeHeldDelete(projectId, syncId);
      this.unwritten.delete(this.docKey(projectId, syncId));
      const filePath = cache.fileMap.get(syncId);
      if (filePath) {
        // Don't delete a file open with unsaved edits; defer until the editor is
        // clean, then resolve (NIM-853, Layer 4 — applies to deletes too).
        if (dirtyEditorRegistry.isDirty(filePath)) {
          this.deferRemoteDelete(projectId, cache.workspacePath, syncId, filePath);
          continue;
        }
        await this.applyRemoteDelete(projectId, syncId, filePath);
      }
    }

    // Push files the server needs from us
    if (response.needFromClient.length > 0 && live()) {
      const pushPhaseStart = Date.now();
      const filesToPush: Array<{
        syncId: string;
        content: string;
        relativePath: string;
        title: string;
        lastModifiedAt: number;
      }> = [];

      // Read and pushed only when the workspace is verifiably the folder sync
      // started with both before and after the reads.
      const verified = await this.localCopies.rootVerified(cache.workspacePath);
      for (const syncId of verified ? response.needFromClient : []) {
        if (!live()) return;
        if (overtaken(syncId)) continue;
        const filePath = cache.fileMap.get(syncId);
        if (!filePath) continue;

        try {
          const content = await fs.readFile(filePath, 'utf-8');
          const stat = await fs.stat(filePath);
          const relativePath = path.relative(cache.workspacePath, filePath);
          const title = projectSyncTitle(filePath);

          filesToPush.push({
            syncId,
            content,
            relativePath,
            title,
            lastModifiedAt: Math.floor(stat.mtimeMs),
          });
        } catch (err) {
          logger.main.error(`[ProjectFileSync] Failed to read file for push: ${filePath}`, err);
        }
      }

      const readPhaseMs = Date.now() - pushPhaseStart;
      logger.main.info(`[ProjectFileSync] handleSyncResponse read ${filesToPush.length}/${response.needFromClient.length} needFromClient files in ${readPhaseMs}ms`);

      if (filesToPush.length > 0 && (await this.localCopies.rootVerified(cache.workspacePath)) && live()) {
        const networkStart = Date.now();
        // Asked again per doc once encrypted, right before the send.
        const sentAt = this.messageSeq;
        const outcome = await this.provider!.pushFileBatch(projectId, filesToPush, { stillValid: (syncId) => !overtaken(syncId) });
        // The server requested these because the client's copy was newer; once
        // it stores them, both sides agree on the local content. Advance the
        // baseline so a later legitimate remote edit isn't wrongly rejected as
        // locally-diverged.
        await this.setBaselinesForStored(projectId, outcome, filesToPush, sentAt);
        logger.main.info(`[ProjectFileSync] Pushed ${filesToPush.length} files to server (${outcome.stored.length} stored, ${outcome.rejected.length} rejected, ${outcome.unconfirmed.length} unconfirmed, ${outcome.cancelled?.length ?? 0} overtaken) in ${Date.now() - networkStart}ms`);
      }
    }

    // logger.main.info(`[ProjectFileSync] Sync complete for project ${projectId} (total ${Date.now() - startedAt}ms)`);
  }

  // MARK: - Remote Updates

  private async handleRemoteFileUpdate(_projectId: string, file: ProjectSyncFileUpdate): Promise<void> {
    // Find the workspace path for this project
    const cache = this.fileMapFor(_projectId);
    if (!cache) return;

    await this.writeRemoteFileToDisk(_projectId, cache.workspacePath, file);
  }

  private async handleRemoteFileDelete(_projectId: string, syncId: string): Promise<void> {
    const cache = this.fileMapFor(_projectId);
    if (!cache) return;
    this.supersedeHeldDelete(_projectId, syncId);
    this.unwritten.delete(this.docKey(_projectId, syncId));

    const filePath = cache.fileMap.get(syncId);
    if (filePath) {
      // Don't delete a file open with unsaved edits; defer until the editor is
      // clean, then resolve (NIM-853, Layer 4 — applies to deletes too).
      if (dirtyEditorRegistry.isDirty(filePath)) {
        this.deferRemoteDelete(_projectId, cache.workspacePath, syncId, filePath);
        return;
      }
      await this.applyRemoteDelete(_projectId, syncId, filePath);
    }
  }

  /**
   * A remote message about a doc that could not be decrypted here. The provider
   * skipped it, so nothing is written, deleted or pushed for it, and the next
   * sync offers the doc again. It is still a newer message about the doc, and
   * supersedes what is held for it as a readable one does: `fileDelete` carries
   * no version, so a delete held from before would remove the newer copy from
   * every device.
   *
   * For the same reason it cancels a remote delete deferred for a dirty editor
   * (replayed on close, it would re-push diverged local content over the newer
   * version, or move a wiki page to the trash), and it drops a remote write
   * deferred at the version this desktop holds (its baseline), which carries
   * nothing new. A deferred write newer than the baseline is kept, so it is
   * still written when the editor closes, or kept as a conflict copy when the
   * user saves over it; `lastUnreadableAbout` stops its replay from re-pushing
   * or deleting.
   *
   * A remote offer paused by a local save in progress (a save's redo) is kept
   * or dropped by the same rule, and runs if the save proves unchanged. A
   * deferred delete paused by the save is cancelled like the others.
   */
  private handleUnreadableRemoteFile(projectId: string, syncId: string): void {
    if (!this.fileMapFor(projectId)) return;
    const key = this.docKey(projectId, syncId);
    const baselineHash = this.projectStates.get(projectId)?.get(syncId)?.contentHash;
    const carriesNew = (offer: ProjectSyncFileUpdate) => offer.contentHash !== baselineHash;
    const save = this.pendingSaves.get(key);
    const keptRedo = save?.redo.filter((r) => r.offer !== undefined && carriesNew(r.offer)) ?? [];
    this.supersedeHeldDelete(projectId, syncId);
    if (save) save.redo = keptRedo;
    this.lastUnreadableAbout.set(key, this.lastMessageAbout.get(key)!);
    for (const [p, w] of [...this.deferredRemoteWrites]) {
      if (w.projectId === projectId && w.file.syncId === syncId && !carriesNew(w.file)) this.deferredRemoteWrites.delete(p);
    }
    for (const [p, d] of [...this.deferredRemoteDeletes]) {
      if (d.projectId === projectId && d.syncId === syncId) this.deferredRemoteDeletes.delete(p);
    }
  }

  /**
   * Record a remote delete that can't be applied yet because the target is open
   * in a dirty editor. A delete supersedes any pending write for the same path.
   */
  private deferRemoteDelete(projectId: string, workspacePath: string, syncId: string, filePath: string): void {
    this.deferredRemoteWrites.delete(filePath);
    this.deferredRemoteDeletes.set(filePath, { projectId, workspacePath, syncId, filePath });
    logger.main.info(`[ProjectFileSync] Deferring remote delete of dirty file: ${path.basename(filePath)}`);
  }

  /**
   * Handle a remote delete. Project sync does NOT remove local files.
   *
   * This used to `fs.unlink(filePath)`. A workspace is a real directory on a
   * real disk -- frequently a git working tree -- and a tombstone in the room's
   * state is not consent to destroy the user's copy of a file. The only guard
   * was `dirtyEditorRegistry.isDirty()`, which protects an unsaved editor
   * buffer and nothing else: no git check, no confirmation, no backup, and
   * `unlink` does not go to the trash. A single stale tombstone therefore
   * deleted the same path on every client, on every sync, indefinitely --
   * observed as 91 extension `.md` files (including a command file added the
   * day before) being removed four times in two days, each time restored from
   * git and each time deleted again on the next sync burst.
   *
   * See `.claude/rules/destructive-data-paths.md`: a destructive path must
   * verify the damage is real, ask, and leave a recoverable artifact. None of
   * that was true here, so the delete does not happen at all.
   *
   * Consequence, deliberately chosen: a file genuinely deleted on another
   * device stays on disk here and is re-offered to the server on the next
   * manifest sweep. Resurrecting a file is recoverable; deleting one is not.
   */
  private async applyRemoteDelete(_projectId: string, _syncId: string, filePath: string): Promise<void> {
    // Inside the Local wiki, a delete whose page id now lives elsewhere was a move: the stale copy goes to the wiki trash.
    const workspacePath = this.workspacePathFor(_projectId);
    if (workspacePath && !(await this.localCopies.rootReplaced(workspacePath)) && await this.wikiRules.applyRemoteDelete(_projectId, workspacePath, _syncId, filePath)) return;
    // Keep the baseline and file-map entry: the file is still on disk, so the
    // conflict guard must keep working and the next sweep must still see it.
    logger.main.debug(
      `[ProjectFileSync] Ignoring remote delete for ${path.relative(this.workspacePathFor(_projectId) ?? '', filePath) || path.basename(filePath)} -- project sync does not remove local files`,
    );
  }

  /** Workspace root for a project, if the file-map cache knows it. */
  private workspacePathFor(projectId: string): string | undefined {
    return this.fileMapFor(projectId)?.workspacePath;
  }

  /** syncId -> absolute path for a project, seeded by its first manifest build. */
  private fileMapFor(projectId: string): { fileMap: Map<string, string>; workspacePath: string } | undefined {
    return (this as any)._fileMapCache?.get(projectId);
  }

  /**
   * Apply a remote file to disk, guarding against regressing newer/diverged
   * local content (NIM-853). Resolution is mtime last-writer-wins, made safe by
   * re-reading the *current* local file and consulting the last-synced baseline
   * so a stale `updatedFiles` (e.g. from a reconnect) can never silently clobber
   * a newer local copy.
   *
   * @param deletes how a delete this offer decides on is confirmed. A sync
   *   response passes a list, gets 'recheck' back, and offers the file again
   *   with its held delete after one wait for the whole list; any other caller
   *   waits for its own file. The delete goes out only when the second look
   *   decides it too and no later remote offer or delete of the doc has
   *   superseded it.
   * @param attempt how many scheduled retries of an unknown local copy came
   *   before this look (UNKNOWN_LOCAL_RETRY_MS).
   * @param responseLife the project's lifecycle when the sync response this
   *   offer came in began; a look that starts after a disconnect then acts on
   *   nothing. Other callers use the lifecycle at the look's start.
   * @param arrivedAt the `messageSeq` the offer arrived at, for a look that
   *   replays it (a deferred write, a retry, a redo after a save); a first
   *   look uses its own start. See `lastUnreadableAbout`.
   */
  private async writeRemoteFileToDisk(
    projectId: string,
    workspacePath: string,
    file: ProjectSyncFileUpdate,
    deletes: HeldDelete[] | 'wait' | HeldDelete = 'wait',
    attempt = 0,
    responseLife?: string,
    arrivedAt?: number,
  ): Promise<RemoteWriteOutcome | 'recheck'> {
    const filePath = path.join(workspacePath, file.relativePath);
    // An older client may have pushed wiki trash; it is not restored into the
    // trash here. Wiki tables are only written inside this desktop's wiki folder.
    if (!isProjectSyncPath(filePath, workspacePath)) return 'not-sync-path';

    // A re-check acts only for the version it held; a first look is a newer
    // message about the doc than any delete still held for it, and than any
    // first look of the doc that began before it.
    const held = typeof deletes === 'object' && !Array.isArray(deletes) ? deletes : null;
    if (!held) this.supersedeHeldDelete(projectId, file.syncId);
    const key = this.docKey(projectId, file.syncId);
    const lookBegan = this.lastMessageAbout.get(key);
    // The offered version counts as not written here from its first look until
    // it, or a version offered after it, is written, or it is found here (or the
    // server deletes the doc, or the project disconnects): a newer message may
    // overtake this look, and a delete planned for an older offer must not
    // remove this version.
    if (!held) this.noteUnwritten(projectId, file, lookBegan);
    const life = held ? held.life : responseLife ?? this.lifeOf(projectId);
    const since = held ? held.since : arrivedAt ?? lookBegan!;
    // A message that could not be decrypted came after this offer: see lastUnreadableAbout.
    const overtakenByUnreadable = () => (this.lastUnreadableAbout.get(key) ?? -1) > since;

    // Never overwrite an editor's unsaved buffer. Hold the remote write until the
    // editor saves or closes, then retry it through the normal guard below. A
    // newer write supersedes any pending delete for the same path.
    if (dirtyEditorRegistry.isDirty(filePath)) {
      // A re-check does not defer: whatever was deferred for the path since its
      // first look is newer, and the delete is not confirmed while the doc is
      // open with unsaved edits. The next sync offers the doc again.
      if (held) return 'dirty-at-recheck';
      this.deferredRemoteDeletes.delete(filePath);
      this.deferredRemoteWrites.set(filePath, { projectId, workspacePath, file, since });
      logger.main.info(`[ProjectFileSync] Deferring remote write to dirty editor: ${file.relativePath}`);
      return 'deferred-dirty';
    }

    try {
      // Only a confirmed absence reads as "not here"; a copy that exists but
      // cannot be read is unknown and is neither deleted nor overwritten.
      const local = await this.localCopies.read(filePath, workspacePath);
      const localHash = local.kind === 'present' ? this.sha256(local.content) : '';
      const baseline = this.projectStates.get(projectId)?.get(file.syncId);
      const plan = planRemoteWrite({
        local: local.kind === 'present' ? { kind: 'present', hash: localHash, mtimeMs: local.mtimeMs } : local,
        offered: file,
        baselineHash: baseline?.contentHash,
        inWiki: isInWiki(filePath, workspacePath),
        movedAway: local.kind === 'absent' && await this.wikiRules.isMovedAwayLocally(projectId, workspacePath, file),
      });
      // Checked after the last read: a newer message, or a disconnect, may have arrived during the wait or the read.
      if (held?.superseded || this.lifeOf(projectId) !== life) return 'superseded';
      // A local save of the doc is in progress: it decides first, and this
      // offer is looked at again if the save proves unchanged.
      if (this.pendingSaves.has(key)) {
        this.redoAfterSave(key, () => this.writeRemoteFileToDisk(projectId, workspacePath, file, 'wait', attempt, life, since), file);
        return 'superseded';
      }

      if (plan === 'leave-unknown') {
        // Nothing deleted, written or recorded. The offer is looked at again a
        // few times, in case the copy was only locked for a moment; the retry
        // runs this whole guard again. A newer message about the doc since this
        // look began decides for itself, so nothing is retried for it.
        if (local.kind === 'unknown') this.unknownLocalWarnings.warn(workspacePath, filePath, local);
        this.noteUnwritten(projectId, file, lookBegan);
        if (this.lastMessageAbout.get(key) === lookBegan) {
          this.retryUnknownLater(projectId, file.syncId, attempt, (next) => this.writeRemoteFileToDisk(projectId, workspacePath, file, 'wait', next, undefined, since));
        }
        return 'unknown-local';
      }

      if (local.kind === 'present') {
        // Already in sync: nothing to write (avoids disk IO + watcher noise).
        if (plan === 'in-sync') {
          this.diskStampsFor(projectId).set(file.syncId, { hash: localHash, size: local.size, mtime: local.mtimeMs });
          this.forgetUnwritten(projectId, file.syncId, file.contentHash);
          return 'in-sync';
        }

        // Guard 1 (mtime LWW): the local copy is at-least-as-fresh as the
        // incoming remote copy but the content differs. This is a stale/racing
        // `updatedFiles` (the NIM-853 clobber). Keep local and re-push it so the
        // server converges upward instead of dragging local backward.
        if (plan === 'keep-local-newer') {
          logger.main.warn(
            `[ProjectFileSync] Refusing stale remote overwrite (local mtime ${local.mtimeMs} >= remote ${file.lastModifiedAt}): ${file.relativePath}; re-pushing local`,
          );
          await this.keepRemoteCopyOnce(projectId, filePath, file, localHash, baseline?.contentHash);
          await this.repushUnlessOvertaken(projectId, workspacePath, file, filePath, overtakenByUnreadable);
          return 'kept-local-newer';
        }

        // Guard 2 (baseline): the local copy diverged from the last point both
        // sides agreed on, so it has unpushed edits. Prefer local even if mtime
        // ordering is unreliable (clock skew / git touching mtime).
        if (plan === 'keep-local-diverged') {
          logger.main.warn(
            `[ProjectFileSync] Refusing remote overwrite of locally-diverged file: ${file.relativePath}; re-pushing local`,
          );
          await this.keepRemoteCopyOnce(projectId, filePath, file, localHash, baseline?.contentHash);
          await this.repushUnlessOvertaken(projectId, workspacePath, file, filePath, overtakenByUnreadable);
          return 'kept-local-diverged';
        }
      } else if (plan === 'delete-moved-away' || plan === 'delete-deleted-locally') {
        // Moved away: the wiki move rules found the page's id at another path here.
        // Deleted locally: this desktop synced exactly this version and the file
        // is gone, so it was deleted here without a per-file unlink reaching
        // sync: a folder removal, or a delete while the app was closed.
        // Restoring it made deleted folders come back (NIM-7587). Send the
        // delete instead; a version edited elsewhere since has another hash and
        // is still written. Inside the wiki the move rules decide, and restore
        // unless the moved copy provably holds the content.
        //
        // A first look that a newer message about the doc overtook (it came
        // after this look began, so it had no hold to supersede) must not hold
        // or send anything: `fileDelete` carries no version and would remove
        // the newer one. No await between this check and the hold. An offer
        // that a message this desktop could not read came after never deletes.
        if (overtakenByUnreadable()) return 'superseded';
        // A newer version offered here that is not written stands for the same
        // reason, also one whose look this look overtook: the delete sent for
        // this one would remove it.
        if (this.hasOtherUnwritten(projectId, file)) {
          logger.main.info(`[ProjectFileSync] Not deleting ${file.relativePath}: a newer version offered here could not be written yet; the next sync offers it again`);
          return 'newer-unwritten';
        }
        if (!held && this.lastMessageAbout.get(key) !== lookBegan) return 'superseded';
        if (Array.isArray(deletes)) {
          deletes.push(this.holdDelete(projectId, file, life, since));
          return 'recheck';
        }
        if (deletes === 'wait') {
          const mine = this.holdDelete(projectId, file, life, since);
          try {
            await this.waitBeforeLocalDelete();
            return await this.writeRemoteFileToDisk(projectId, workspacePath, file, mine, attempt);
          } finally {
            this.releaseHeldDelete(mine);
          }
        }
        if (plan === 'delete-deleted-locally') logger.main.info(`[ProjectFileSync] Deleted locally since last sync: ${file.relativePath}`);
        this.handleFileDeleted(file.syncId, projectId);
        return plan === 'delete-moved-away' ? 'moved-away' : 'deleted-locally';
      }

      // Fast-forward: remote is strictly newer and local is unchanged since the
      // baseline (or the file is new locally). Apply the remote copy.
      await fs.mkdir(path.dirname(filePath), { recursive: true });

      // Checked again right before the write, with no await in between: a
      // local save (or a newer remote message, or a disconnect) during the
      // read or the mkdir is newer than this offer, which must not replace it.
      if (this.lastMessageAbout.get(key) !== lookBegan || this.lifeOf(projectId) !== life) return 'superseded';
      if (this.pendingSaves.has(key)) {
        this.redoAfterSave(key, () => this.writeRemoteFileToDisk(projectId, workspacePath, file, 'wait', attempt, life, since), file);
        return 'superseded';
      }

      // Suppress file watcher echo for this write
      this.suppressFileWatcherEcho(filePath);

      await fs.writeFile(filePath, file.content, 'utf-8');

      // Preserve the original filesystem mtime from the source device
      if (file.lastModifiedAt) {
        const mtime = new Date(file.lastModifiedAt);
        await fs.utimes(filePath, mtime, mtime);
      }

      // The two sides now agree on this content -- record it as the baseline.
      // Versions offered before this look began are older and end with it; one
      // whose look began later may be newer and stays recorded (ADV-R2-1).
      await this.setBaseline(projectId, file.syncId, file.contentHash, file.lastModifiedAt, { notedBy: lookBegan ?? -1 });
      // Stamp what was written so the next manifest build does not read it back.
      const written = await fs.stat(filePath);
      await this.recordDiskStamps(projectId, [{
        syncId: file.syncId,
        stamp: { hash: this.sha256(file.content), size: written.size, mtime: Math.floor(written.mtimeMs) },
      }]);

      // Register the path so a later remote delete/update for a file created on
      // another device can resolve it before the next full manifest rebuild.
      this.fileMapFor(projectId)?.fileMap.set(file.syncId, filePath);

      logger.main.info(`[ProjectFileSync] Wrote remote file: ${file.relativePath}`);
      await this.wikiRules.afterRemoteWrite(projectId, workspacePath, filePath, file.content);
      if (local.kind === 'absent' && isWikiMarkerPath(filePath, workspacePath)) void this.resync(projectId);
      return 'written';
    } catch (err) {
      logger.main.error(`[ProjectFileSync] Failed to write remote file: ${file.relativePath}`, err);
      this.noteUnwritten(projectId, file, lookBegan);
      return 'failed';
    }
  }

  /**
   * Records an offered version that was not written here by the look that began at `lookBegan` (the latest
   * message number when it has none), unless it is the agreed one.
   */
  private noteUnwritten(projectId: string, file: ProjectSyncFileUpdate, lookBegan: number | undefined): void {
    if (file.contentHash === this.projectStates.get(projectId)?.get(file.syncId)?.contentHash) return;
    const key = this.docKey(projectId, file.syncId);
    const versions = this.unwritten.get(key) ?? new Map<string, number>();
    const noted = lookBegan ?? this.messageSeq;
    versions.set(file.contentHash, Math.max(versions.get(file.contentHash) ?? noted, noted));
    this.unwritten.set(key, versions);
  }

  /**
   * Whether a version of the doc other than `file`'s was offered here and not written. Any other version counts,
   * whatever its timestamp: device clocks differ.
   */
  private hasOtherUnwritten(projectId: string, file: ProjectSyncFileUpdate): boolean {
    const versions = this.unwritten.get(this.docKey(projectId, file.syncId));
    return versions !== undefined && [...versions.keys()].some((hash) => hash !== file.contentHash);
  }

  /**
   * Ends recorded versions of the doc: every one when no hash is given, else `contentHash`'s own and those noted by
   * looks that began no later than `notedBy`.
   */
  private forgetUnwritten(projectId: string, syncId: string, contentHash?: string, notedBy = -1): void {
    const key = this.docKey(projectId, syncId);
    const versions = this.unwritten.get(key);
    if (!versions) return;
    for (const [hash, noted] of [...versions]) {
      if (contentHash === undefined || hash === contentHash || noted <= notedBy) versions.delete(hash);
    }
    if (versions.size === 0) this.unwritten.delete(key);
  }

  /** One conflict copy per remote version per app run: each resync offers the same version again. */
  private async keepRemoteCopyOnce(
    projectId: string, filePath: string, file: ProjectSyncFileUpdate, localHash: string, baselineHash: string | undefined,
  ): Promise<void> {
    const key = `${this.docKey(projectId, file.syncId)}\0${file.contentHash}`;
    if (this.keptRemoteCopies.has(key)) return;
    if (await keepDivergedRemoteCopy(filePath, file, localHash, baselineHash)) this.keptRemoteCopies.add(key);
  }

  private holdDelete(projectId: string, file: ProjectSyncFileUpdate, life: string, since: number): HeldDelete {
    const held: HeldDelete = { projectId, syncId: file.syncId, file, superseded: false, life, since };
    this.holdDoc(held);
    return held;
  }

  private holdDoc(held: DocHold): void {
    // Only the last hold of a doc may act. A first look that began before another message about the doc
    // never gets here (the checks in writeRemoteFileToDisk and handleFileDeletedByPath), so no live hold is
    // left to replace; this stays as the second guard for the map entry.
    this.supersedeHeldDelete(held.projectId, held.syncId);
    this.heldDeletes.set(this.docKey(held.projectId, held.syncId), held);
  }

  /**
   * A message about the doc arrived: the delete held for it is replaced, first looks already running are
   * overtaken, and a scheduled retry of an unknown local copy is dropped (the message decides for itself).
   */
  private supersedeHeldDelete(projectId: string, syncId: string): void {
    const key = this.docKey(projectId, syncId);
    this.lastMessageAbout.set(key, ++this.messageSeq);
    const held = this.heldDeletes.get(key);
    if (held) held.superseded = true;
    this.cancelUnknownRetry(key);
    const save = this.pendingSaves.get(key);
    if (save) save.redo = [];
  }

  private releaseHeldDelete(held: DocHold): void {
    const key = this.docKey(held.projectId, held.syncId);
    if (this.heldDeletes.get(key) === held) this.heldDeletes.delete(key);
  }

  /**
   * Look at a doc whose local copy was unknown again after the next backoff step, running `run` with the
   * attempt number it is. After the last step nothing more is scheduled; the next sync offers the doc again.
   */
  private retryUnknownLater(projectId: string, syncId: string, attempt: number, run: (attempt: number) => Promise<unknown>): void {
    const key = this.docKey(projectId, syncId);
    this.cancelUnknownRetry(key);
    if (attempt >= UNKNOWN_LOCAL_RETRY_MS.length) {
      logger.main.debug(`[ProjectFileSync] Local copy of ${syncId} still unknown after ${attempt} retries; leaving it for the next sync`);
      return;
    }
    const timer = setTimeout(() => {
      if (this.unknownRetries.get(key) !== timer) return;
      this.unknownRetries.delete(key);
      void run(attempt + 1);
    }, UNKNOWN_LOCAL_RETRY_MS[attempt]);
    timer.unref?.();
    this.unknownRetries.set(key, timer);
  }

  private cancelUnknownRetry(key: string): void {
    const timer = this.unknownRetries.get(key);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.unknownRetries.delete(key);
  }

  private docKey(projectId: string, syncId: string): string {
    return `${projectId}\0${syncId}`;
  }

  /**
   * Record the last-synced baseline (content hash + mtime) for a file, both
   * in the in-memory cache and the durable `project_file_sync_baseline` table so
   * it survives a restart.
   *
   * @param ends which recorded unwritten versions of the doc it ends (see
   *   `unwritten`): all of them (a first sweep), only its own (`'own'`), or its
   *   own and those noted by looks that began no later than `notedBy` (a write,
   *   or a push the server just stored, by when it was sent).
   */
  private async setBaseline(
    projectId: string, syncId: string, contentHash: string, mtime: number, ends: 'all' | 'own' | { notedBy: number } = 'all',
  ): Promise<void> {
    let state = this.projectStates.get(projectId);
    if (!state) {
      state = new Map();
      this.projectStates.set(projectId, state);
    }
    state.set(syncId, { syncId, contentHash, lastSyncedMtime: mtime });
    if (ends === 'all') this.forgetUnwritten(projectId, syncId);
    else this.forgetUnwritten(projectId, syncId, contentHash, ends === 'own' ? -1 : ends.notedBy);

    try {
      await database.query(
        `INSERT INTO project_file_sync_baseline (project_id, sync_id, content_hash, last_synced_mtime, updated_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (project_id, sync_id) DO UPDATE SET
           content_hash = EXCLUDED.content_hash,
           last_synced_mtime = EXCLUDED.last_synced_mtime,
           updated_at = EXCLUDED.updated_at`,
        [projectId, syncId, contentHash, mtime, new Date()],
      );
    } catch (err) {
      logger.main.error(`[ProjectFileSync] Failed to persist baseline for ${syncId}:`, err);
    }
  }

  /**
   * A push only moves the baseline for files the server confirmed it stored (NIM-7337).
   *
   * @param sentAt the `messageSeq` when the push was sent. The push replaced on the server only the versions offered
   *   before it, so it ends those records and its own; a version offered while it was in flight (a batch can wait on
   *   later frames) may be newer than it on the server and stays recorded.
   */
  private async setBaselinesForStored(
    projectId: string,
    outcome: ProjectFilePushOutcome,
    files: Array<{ syncId: string; content: string; lastModifiedAt: number }>,
    sentAt: number,
  ): Promise<void> {
    const stored = storedSyncIds(outcome);
    for (const f of files) {
      if (stored.has(f.syncId)) await this.setBaseline(projectId, f.syncId, this.sha256(f.content), f.lastModifiedAt, { notedBy: sentAt });
    }
  }

  /** Load the durable baseline for a project into the in-memory cache. */
  private async loadBaseline(projectId: string): Promise<void> {
    try {
      const result = await database.query<{
        sync_id: string; content_hash: string; last_synced_mtime: number | string;
        disk_hash?: string | null; disk_size?: number | string | null; disk_mtime?: number | string | null;
      }>(
        `SELECT sync_id, content_hash, last_synced_mtime, disk_hash, disk_size, disk_mtime
         FROM project_file_sync_baseline WHERE project_id = $1`,
        [projectId],
      );
      const stamps = this.diskStampsFor(projectId);
      let state = this.projectStates.get(projectId);
      if (!state) {
        state = new Map();
        this.projectStates.set(projectId, state);
      }
      for (const row of result.rows) {
        // BIGINT can come back as a string on PGLite; normalize to number.
        const mtime = typeof row.last_synced_mtime === 'string'
          ? parseInt(row.last_synced_mtime, 10)
          : row.last_synced_mtime;
        state.set(row.sync_id, { syncId: row.sync_id, contentHash: row.content_hash, lastSyncedMtime: mtime });
        const stamp = parseDiskStamp(row);
        if (stamp) stamps.set(row.sync_id, stamp);
      }
    } catch (err) {
      logger.main.error(`[ProjectFileSync] Failed to load baseline for ${projectId}:`, err);
    }
  }

  private diskStampsFor(projectId: string): Map<string, DiskStamp> {
    let stamps = this.diskStamps.get(projectId);
    if (!stamps) {
      stamps = new Map();
      this.diskStamps.set(projectId, stamps);
    }
    return stamps;
  }

  /**
   * Remember disk stamps in memory, and persist those whose file has a baseline
   * row (the stamp columns live on that row). One batched write per call.
   */
  private async recordDiskStamps(projectId: string, entries: Array<{ syncId: string; stamp: DiskStamp }>): Promise<void> {
    if (entries.length === 0) return;
    const stamps = this.diskStampsFor(projectId);
    const baseline = this.projectStates.get(projectId);
    const rows = [];
    for (const { syncId, stamp } of entries) {
      stamps.set(syncId, stamp);
      const b = baseline?.get(syncId);
      if (b) rows.push({ syncId, baselineHash: b.contentHash, baselineMtime: b.lastSyncedMtime, stamp });
    }
    await persistDiskStamps(projectId, rows);
  }

  /** Remove a file's baseline from the in-memory cache and the durable table. */
  private async deleteBaseline(projectId: string, syncId: string): Promise<void> {
    this.projectStates.get(projectId)?.delete(syncId);
    this.diskStamps.get(projectId)?.delete(syncId);
    this.forgetUnwritten(projectId, syncId);
    try {
      await database.query(
        `DELETE FROM project_file_sync_baseline WHERE project_id = $1 AND sync_id = $2`,
        [projectId, syncId],
      );
    } catch (err) {
      logger.main.error(`[ProjectFileSync] Failed to delete baseline for ${syncId}:`, err);
    }
  }

  /**
   * Re-push the current local copy of a file to the server. Used when a remote
   * update is refused because local is newer/diverged, so the server converges
   * to the local content rather than the client dragging local backward.
   */
  private async repushLocalFile(
    projectId: string, workspacePath: string, syncId: string, filePath: string, stillCurrent: () => boolean = () => true,
  ): Promise<void> {
    if (!this.provider) return;
    try {
      // As for a save: the workspace is verifiably the original before and after the read.
      if (!(await this.localCopies.rootVerified(workspacePath))) return;
      const stat = await fs.stat(filePath);
      const relativePath = path.relative(workspacePath, filePath);
      // The server refuses it, and every resync would read and send it again.
      if (exceedsProjectSyncLimit(stat.size, relativePath)) {
        this.oversizedWarnings.warn(filePath, stat.size);
        return;
      }
      const content = await fs.readFile(filePath, 'utf-8');
      if (!(await this.localCopies.rootVerified(workspacePath))) return;
      // Checked after the reads, and by the provider again once the push is
      // encrypted, right before it is sent: a newer message may come meanwhile.
      if (!stillCurrent()) return;
      const title = projectSyncTitle(filePath);
      const sentAt = this.messageSeq;
      const outcome = await this.provider.pushFileContent(
        projectId,
        syncId,
        content,
        relativePath,
        title,
        Math.floor(stat.mtimeMs),
        { stillValid: stillCurrent },
      );
      await this.setBaselinesForStored(projectId, outcome, [{ syncId, content, lastModifiedAt: Math.floor(stat.mtimeMs) }], sentAt);
    } catch (err) {
      logger.main.error(`[ProjectFileSync] Failed to re-push local file: ${filePath}`, err);
    }
  }

  /**
   * The conflict guard kept local over an offer: re-push local so the server
   * converges on it, unless a message this desktop could not read came after
   * the offer (checked again after the re-push reads local). Re-pushing then
   * would replace that unseen version on the server; a real local edit still
   * reaches it through its own save.
   */
  private async repushUnlessOvertaken(
    projectId: string, workspacePath: string, file: ProjectSyncFileUpdate, filePath: string, overtaken: () => boolean,
  ): Promise<void> {
    if (overtaken()) {
      logger.main.info(`[ProjectFileSync] Not re-pushing ${file.relativePath}: a message about it that could not be decrypted arrived after this offer`);
      return;
    }
    await this.repushLocalFile(projectId, workspacePath, file.syncId, filePath, () => !overtaken());
  }

  /**
   * Re-attempt a remote write that was deferred because its target was open in a
   * dirty editor. Runs the full conflict guard again, so a just-saved buffer is
   * still protected.
   */
  private async flushDeferredWrite(filePath: string): Promise<void> {
    const deferred = this.deferredRemoteWrites.get(filePath);
    if (!deferred) return;
    this.deferredRemoteWrites.delete(filePath);
    await this.writeRemoteFileToDisk(deferred.projectId, deferred.workspacePath, deferred.file, 'wait', 0, undefined, deferred.since);
  }

  /**
   * Resolve a remote delete that was deferred because its target was open in a
   * dirty editor. On clean: if the on-disk file still matches the last-synced
   * baseline (no persisted local edit -- the user discarded or never saved),
   * honor the delete; if a saved local edit diverged it, local wins and we
   * re-push to resurrect the file on the server.
   */
  private async flushDeferredDelete(filePath: string): Promise<void> {
    const deferred = this.deferredRemoteDeletes.get(filePath);
    if (!deferred) return;
    this.deferredRemoteDeletes.delete(filePath);
    await this.resolveDeferredDelete(deferred, 0);
  }

  private async resolveDeferredDelete(
    deferred: { projectId: string; workspacePath: string; syncId: string; filePath: string },
    attempt: number,
  ): Promise<void> {
    const { projectId, workspacePath, syncId, filePath } = deferred;
    // A retry that finds the editor dirty again waits for it like the original delete did.
    if (attempt > 0 && dirtyEditorRegistry.isDirty(filePath)) {
      this.deferRemoteDelete(projectId, workspacePath, syncId, filePath);
      return;
    }
    const key = this.docKey(projectId, syncId);
    const lookBegan = this.lastMessageAbout.get(key);
    const life = this.lifeOf(projectId);

    const local = await this.localCopies.read(filePath, workspacePath);
    // A newer message about the doc (a local save, a remote offer) or a
    // disconnect during the read decides instead of this delete.
    if (this.lastMessageAbout.get(key) !== lookBegan || this.lifeOf(projectId) !== life) return;
    if (this.pendingSaves.has(key)) {
      this.redoAfterSave(key, () => this.resolveDeferredDelete(deferred, attempt));
      return;
    }
    if (local.kind === 'absent') {
      // File already gone locally -- nothing to delete; just clear our state.
      await this.deleteBaseline(projectId, syncId);
      this.fileMapFor(projectId)?.fileMap.delete(syncId);
      return;
    }
    if (local.kind === 'unknown') {
      // Not "already gone": dropping the baseline here let a later remote copy
      // overwrite unpushed edits, since the baseline guard had nothing to compare.
      // Keep it all, and keep the pending delete: it is resolved again after a
      // backoff step, unless a newer message about the doc comes first. Once
      // the file can be read, the next sync also lists it and the server
      // answers with its tombstone again.
      this.unknownLocalWarnings.warn(workspacePath, filePath, local);
      this.retryUnknownLater(projectId, syncId, attempt, (next) => this.resolveDeferredDelete(deferred, next));
      return;
    }
    const diskHash = this.sha256(local.content);

    const baseline = this.projectStates.get(projectId)?.get(syncId);
    if (baseline && diskHash !== baseline.contentHash) {
      // A saved local edit diverged from the last sync -> local wins over the
      // remote delete; re-push to resurrect it on the server.
      logger.main.info(`[ProjectFileSync] Local edit overrides remote delete; re-pushing: ${path.basename(filePath)}`);
      await this.repushLocalFile(projectId, workspacePath, syncId, filePath, () => this.lastMessageAbout.get(key) === lookBegan && this.lifeOf(projectId) === life);
    } else {
      // No persisted divergence -> honor the remote delete.
      await this.applyRemoteDelete(projectId, syncId, filePath);
    }
  }

  // MARK: - File Watcher Echo Suppression

  private suppressFileWatcherEcho(filePath: string): void {
    this.recentlyWrittenFiles.add(filePath);

    // Clear existing timer if any
    const existing = this.writeSuppressionTimers.get(filePath);
    if (existing) clearTimeout(existing);

    // Remove from suppression set after 5s
    const timer = setTimeout(() => {
      this.recentlyWrittenFiles.delete(filePath);
      this.writeSuppressionTimers.delete(filePath);
    }, 5000);
    this.writeSuppressionTimers.set(filePath, timer);
  }

  /**
   * Check if a file path is in the suppression set (recently written from remote).
   * Exported for the file watcher integration to check.
   */
  isRecentlyWrittenFromRemote(filePath: string): boolean {
    return this.recentlyWrittenFiles.has(filePath);
  }

  // MARK: - File Scanning

  /** The walk and its stats run on the manifest worker; the sync rules apply here. */
  private async scanSyncFiles(root: string): Promise<ScannedFile[]> {
    const candidates = await scanProjectSyncCandidates({ root, ...PROJECT_SYNC_CANDIDATES });
    const results: ScannedFile[] = [];
    for (const file of candidates) {
      if (!isProjectSyncPath(file.filePath, root)) continue;
      if (exceedsProjectSyncLimit(file.size, path.relative(root, file.filePath))) {
        this.oversizedWarnings.warn(file.filePath, file.size);
        continue;
      }
      results.push(file);
    }
    return results;
  }

  // MARK: - Stats

  /**
   * Get stats about document sync for the sync status menu.
   */
  getStats(): { projectCount: number; fileCount: number; connected: boolean } {
    let fileCount = 0;
    for (const state of this.projectStates.values()) {
      fileCount += state.size;
    }
    const connected = this.provider
      ? [...this.projectStates.keys()].some(pid => this.provider!.isConnected(pid))
      : false;

    return {
      projectCount: this.projectStates.size,
      fileCount,
      connected,
    };
  }

  /**
   * Per-project sync status for the settings UI (Docs toggle feedback).
   */
  getProjectStats(encryptedProjectId: string): { connected: boolean; fileCount: number } {
    return {
      connected: this.provider?.isConnected(encryptedProjectId) ?? false,
      fileCount: this.projectStates.get(encryptedProjectId)?.size ?? 0,
    };
  }

  // MARK: - Utilities

  /** Deterministic sync ID from relative path -- no file modification needed. */
  private syncIdFromPath(relativePath: string): string {
    return createHash('sha256').update(relativePath).digest('hex');
  }

  private sha256(content: string): string {
    return createHash('sha256').update(content).digest('hex');
  }
}

// Singleton instance
let _instance: ProjectFileSyncService | null = null;

export function getProjectFileSyncService(): ProjectFileSyncService {
  if (!_instance) {
    _instance = new ProjectFileSyncService();
  }
  return _instance;
}
