/**
 * The workspace event bus subscription for project file sync.
 *
 * The bus delivers gitignored Markdown on its own, but the default Local wiki
 * lives in gitignored `nimbalyst-local/`, and for any other gitignored file it
 * delivers add/unlink only to subscribers that opt into structural events, and
 * change only for paths in its bypass set. So this subscription opts in, and
 * keeps a bypass (owned by this subscriber) on every synced non-Markdown file:
 * the wiki's `.csv` tables and its marker. Tables only count once the marker
 * exists, so when the marker appears (created here or written from another
 * desktop) the tables already on disk are registered and offered for sync.
 */
import type { FileWatchHealth } from '../../../shared/fileWatchHealth';
import { logger } from '../../utils/logger';
import type { ProjectFileSyncService } from '../ProjectFileSyncService';
import { isProjectSyncPath, isWikiMarkerPath, wikiTableFiles } from './projectSyncWikiRules';

export interface ProjectSyncWatchBus {
  addGitignoreBypass(workspacePath: string, absolutePath: string, owner: string): void;
  removeGitignoreBypass(workspacePath: string, absolutePath: string, owner: string): void;
}

export interface ProjectSyncWatchHandlers {
  saved(filePath: string, kind: 'change' | 'add'): void;
  deleted(filePath: string): void;
  /** Echo suppression: true for a path the sync service itself just wrote or removed. */
  isOwnWrite(filePath: string): boolean;
  /** The wiki's marker was created on this desktop; tables refused before it can now be received. */
  wikiCreated(): void;
  /**
   * The watcher recovered from an outage whose events were lost; re-announce
   * current disk. Called once the root has stayed `watching` for
   * PROJECT_SYNC_RESYNC_SETTLE_MS after `recovering`, one at a time: the
   * outages that settle while it runs get one follow-up after it finishes,
   * unless a new outage begins first.
   */
  resync?(): Promise<void> | void;
}

/**
 * How long a root must stay `watching` after an outage before doc sync
 * resyncs. Each resync builds a full manifest, O(sync files) on main, and a
 * storm (`pnpm install`, a build, a checkout) overflows the event queue again
 * as soon as it refills, so its episodes follow each other closely. Waiting
 * this long makes one resync per storm instead of one per episode, and delays
 * an edit missed during the storm by only this long after the storm ends.
 */
export const PROJECT_SYNC_RESYNC_SETTLE_MS = 5_000;

/** The handlers `startProjectFileSync` gives the watch for one project. */
export function createProjectFileSyncHandlers(
  service: Pick<ProjectFileSyncService, 'isRecentlyWrittenFromRemote' | 'handleFileSaved' | 'handleFileDeletedByPath' | 'resync' | 'getProjectStats'>,
  workspacePath: string,
  projectId: string,
): ProjectSyncWatchHandlers {
  return {
    isOwnWrite: filePath => service.isRecentlyWrittenFromRemote(filePath),
    saved: (filePath, kind) => {
      service.handleFileSaved(filePath, workspacePath, projectId).catch(err => {
        logger.main.error(`[ProjectFileSync] handleFileSaved (${kind}) failed:`, err);
      });
    },
    deleted: filePath => service.handleFileDeletedByPath(filePath, workspacePath, projectId),
    wikiCreated: () => service.resync(projectId),
    // A room that is not open builds and announces a fresh manifest when it
    // opens; building one now would be dropped unsent.
    resync: () => (service.getProjectStats(projectId).connected ? service.resync(projectId) : undefined),
  };
}

export function createProjectSyncWatch(workspacePath: string, owner: string, bus: ProjectSyncWatchBus, handlers: ProjectSyncWatchHandlers) {
  const bypassed = new Set<string>();
  let disposed = false;

  /** True when the file was newly registered. */
  function track(filePath: string): boolean {
    if (disposed || filePath.endsWith('.md') || bypassed.has(filePath) || !isProjectSyncPath(filePath, workspacePath)) return false;
    bypassed.add(filePath);
    bus.addGitignoreBypass(workspacePath, filePath, owner);
    return true;
  }

  /** Resolves once the wiki's existing tables are registered; exposed for tests. */
  let tablesSettled: Promise<void> = Promise.resolve();
  function trackWikiTables(): void {
    tablesSettled = tablesSettled.then(async () => {
      const tables = await wikiTableFiles(workspacePath);
      // The watch may have been disposed while the scan ran.
      for (const table of tables) {
        if (disposed) return;
        if (track(table) && !handlers.isOwnWrite(table)) handlers.saved(table, 'add');
      }
    }).catch(() => undefined);
  }

  function untrack(filePath: string): void {
    if (bypassed.delete(filePath)) bus.removeGitignoreBypass(workspacePath, filePath, owner);
  }

  // OptimizedWorkspaceWatcher's pattern: `recovering` marks the outage, and the
  // `watching` that ends it resyncs; `starting` and `stopped` change nothing.
  // The resync waits for the root to settle; a new outage restarts the wait.
  let recovering = false;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let resyncing = false;
  let resyncAgain = false;
  function resync(): void {
    if (resyncing) { resyncAgain = true; return; }
    resyncing = true;
    void (async () => {
      do {
        resyncAgain = false;
        try { await handlers.resync?.(); }
        catch (err) { logger.main.error('[ProjectFileSync] Resync after watcher recovery failed:', err); }
      } while (resyncAgain && !disposed);
      resyncing = false;
    })();
  }
  function healthChanged(health: FileWatchHealth): void {
    if (disposed) return;
    if (health.state === 'recovering') {
      recovering = true;
      clearTimeout(settleTimer);
      // A follow-up still owed would build inside this outage; its own settle
      // resyncs instead, and queues the follow-up again if a build still runs.
      resyncAgain = false;
    } else if (health.state === 'watching' && recovering) {
      recovering = false;
      settleTimer = setTimeout(resync, PROJECT_SYNC_RESYNC_SETTLE_MS);
    }
  }

  const save = (kind: 'change' | 'add') => (filePath: string) => {
    if (disposed || !isProjectSyncPath(filePath, workspacePath)) return;
    track(filePath);
    const isMarker = isWikiMarkerPath(filePath, workspacePath);
    if (isMarker) trackWikiTables();
    // A marker written from another desktop is the service's own write; it resyncs itself.
    if (handlers.isOwnWrite(filePath)) return;
    if (isMarker && kind === 'add') handlers.wikiCreated();
    handlers.saved(filePath, kind);
  };

  return {
    listener: {
      onHealthChanged: healthChanged,
      onChange: save('change'),
      onAdd: save('add'),
      onUnlink: (filePath: string) => {
        if (disposed) return;
        // A tracked table still counts once its wiki's marker is gone with it.
        if (!bypassed.has(filePath) && !isProjectSyncPath(filePath, workspacePath)) return;
        untrack(filePath);
        if (handlers.isOwnWrite(filePath)) return;
        handlers.deleted(filePath);
      },
      receiveGitignoredStructureEvents: true,
    },
    /** Registers files a sweep found, which produced no add event. */
    track,
    settled: () => tablesSettled,
    dispose(): void {
      disposed = true;
      clearTimeout(settleTimer);
      for (const filePath of bypassed) bus.removeGitignoreBypass(workspacePath, filePath, owner);
      bypassed.clear();
    },
  };
}
