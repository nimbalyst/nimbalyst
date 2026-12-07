import * as path from 'path';
import type { FileWatchHealth } from '../../shared/fileWatchHealth';
import { logger } from '../utils/logger';
import { isPathInWorkspace } from '../utils/workspaceDetection';
import { validateWorkspaceWatchPath } from './workspaceWatchSafety';
import { supportsRecursiveWatch } from './watchPlatform';
import { normalizeToForwardSlash, pathContainsExcludedDir, WorkspaceWatchCore, type WatchCoreLog } from './WorkspaceWatchCore';
import { publishWorkspaceEvent } from './WorkspaceEventDelivery';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type WorkspaceEventType = 'change' | 'add' | 'unlink';

type GitignoreChangeHandler = (workspacePath: string) => void;

export interface WorkspaceEventListener {
  /** Raw observation time is retained across bounded native delivery and rename probes. */
  onObserved?: (event: 'change' | 'add' | 'unlink', filePath: string, observedAt: number) => void;
  onHealthChanged?: (health: FileWatchHealth) => void;
  onChange: (filePath: string, gitignoreBypassed?: boolean) => void;
  onAdd: (filePath: string, gitignoreBypassed?: boolean) => void;
  onUnlink: (filePath: string, gitignoreBypassed?: boolean) => void;
  /**
   * Opt in to receive `add` and `unlink` events for gitignored paths
   * (dispatched with `gitignoreBypassed=true`). `change` events for
   * gitignored paths are still dropped — only structural events come through.
   *
   * Used by the file-tree watcher: the tree builder filters by a hardcoded
   * EXCLUDED_DIRS set, not by .gitignore, so gitignored folders like `temp/`
   * or `test-results/` DO show up in the sidebar and need refresh events
   * when they appear or disappear. Listeners that perform AI change tracking
   * or editor notifications should leave this off so they don't pick up
   * unrelated gitignored writes.
   */
  receiveGitignoredStructureEvents?: boolean;
}

let gitignoreChangeHandler: GitignoreChangeHandler | null = null;

interface BusEntry {
  /** The native watch, git's ignore rules and the replay buffer for this root. */
  core: WorkspaceWatchCore;
  /** Callbacks to invoke for each fs event, keyed by subscriber ID */
  listeners: Map<string, WorkspaceEventListener>;
  /** Absolute (resolved) workspace path. */
  workspaceAbs: string;
  /** Owners of each bypassed path; a path leaves the core's bypass set with its last owner. */
  bypassOwners: Map<string, Set<string>>;
}

/** Resolved at call time, so tests that mock the logger see every line. */
const coreLog: WatchCoreLog = {
  debug: (message, ...args) => logger.main.debug(message, ...args),
  info: (message, ...args) => logger.main.info(message, ...args),
  warn: (message, ...args) => logger.main.warn(message, ...args),
  error: (message, ...args) => logger.main.error(message, ...args),
};

// ---------------------------------------------------------------------------
// WorkspaceEventBus
// ---------------------------------------------------------------------------

/** Drain accepted native work before changing attribution ownership boundaries. */
export async function drainWorkspaceEvents(workspace: string): Promise<void> {
  await busEntries.get(path.resolve(workspace))?.core.drain();
}

/** Global registry of shared watchers, keyed by normalized workspace path. */
const busEntries = new Map<string, BusEntry>();

export function setGitignoreChangeHandler(handler: GitignoreChangeHandler | null): void {
  gitignoreChangeHandler = handler;
}

/**
 * WorkspaceEventBus owns a single fs.watch/chokidar watcher per workspace,
 * loads git's ignore rules (global excludes file, info/exclude, .gitignore),
 * and emits filtered events to all subscribers.
 *
 * Both OptimizedWorkspaceWatcher and SessionFileWatcher subscribe to this bus
 * rather than creating their own watchers.
 */

export async function subscribe(
  workspacePath: string,
  subscriberId: string,
  listener: WorkspaceEventListener,
): Promise<void> {
  const key = path.resolve(workspacePath);
  const existing = busEntries.get(key);
  if (existing) {
    existing.listeners.set(subscriberId, listener);
    listener.onHealthChanged?.(existing.core.health);
    await existing.core.start();
    return;
  }
  const validationError = validateWorkspaceWatchPath(key);
  if (validationError) throw new Error(validationError);

  const entry: BusEntry = {
    core: null!, listeners: new Map([[subscriberId, listener]]), workspaceAbs: key, bypassOwners: new Map(),
  };
  entry.core = new WorkspaceWatchCore(key, {
    log: coreLog,
    logFields: () => ({ subscriberCount: entry.listeners.size }),
    event: item => publishWorkspaceEvent(entry.listeners, item),
    health: health => {
      for (const subscriber of entry.listeners.values()) {
        try { subscriber.onHealthChanged?.(health); }
        catch (error) { logger.main.error('[WorkspaceEventBus] Health listener failed:', error); }
      }
    },
    gitignoreChanged: () => gitignoreChangeHandler?.(entry.workspaceAbs),
  });
  // Register before the first await: concurrent subscriptions must share setup.
  busEntries.set(key, entry);
  await entry.core.start();
}

export function unsubscribe(workspacePath: string, subscriberId: string): void {
  const key = path.resolve(workspacePath);
  const entry = busEntries.get(key);
  const listener = entry?.listeners.get(subscriberId);
  if (!entry || !listener) return;
  entry.listeners.delete(subscriberId);
  try { listener.onHealthChanged?.({ state: 'stopped', generation: entry.core.health.generation }); }
  catch (error) { logger.main.error('[WorkspaceEventBus] Health subscriber failed:', error); }
  if (entry.listeners.size === 0) {
    busEntries.delete(key);
    void entry.core.stop();
    entry.bypassOwners.clear();
  }
}

/** Active subscriber IDs for a workspace. Used by WorkspaceFileEditAttributionService. */
export function getSubscriberIds(workspacePath: string): string[] {
  const entry = busEntries.get(path.resolve(workspacePath));
  if (!entry) return [];
  return [...entry.listeners.keys()];
}

/**
 * Whether a session is subscribed to any workspace, i.e. an AI turn could still
 * be in flight for it.
 *
 * Used as a liveness guard before retiring that session's pending-review
 * baselines (#1403): `AgentToolHooks.tagFileBeforeEdit` records a baseline
 * equal to current disk content BEFORE the tool writes, so a tag belonging to a
 * live session can look already-landed for as long as a permission prompt sits
 * unanswered.
 */
export function isSessionSubscribedAnywhere(sessionId: string): boolean {
  for (const entry of busEntries.values()) {
    if (entry.listeners.has(sessionId)) return true;
  }
  return false;
}

/** Number of active bus entries. Visible for testing/diagnostics. */
export function getBusEntryCount(): number {
  return busEntries.size;
}

/** Ref count for a workspace. Visible for testing. */
export function getRefCount(workspacePath: string): number {
  return busEntries.get(path.resolve(workspacePath))?.listeners.size ?? 0;
}

/** Reset all bus state. Only for tests. */
export function resetBus(): void {
  for (const entry of busEntries.values()) void entry.core.stop();
  busEntries.clear();
}

/**
 * On Linux, forward folder expansion to chokidar.
 * No-op on macOS/Windows (recursive fs.watch covers the entire tree).
 */
export function addWatchedPath(workspacePath: string, folderPath: string): void {
  if (supportsRecursiveWatch) return;

  const key = path.resolve(workspacePath);
  const entry = busEntries.get(key);
  if (!entry) return;

  entry.core.addPath(folderPath);
}

/**
 * Register a file path to bypass gitignore filtering.
 * Events for this path will be dispatched with `gitignoreBypassed=true`.
 * On Linux (chokidar), also adds the path to the watcher so events fire
 * for files inside already-ignored directories.
 */
export function addGitignoreBypass(workspacePath: string, absolutePath: string, owner = 'legacy'): void {
  const key = path.resolve(workspacePath);
  const entry = busEntries.get(key);
  if (!entry) return;

  // Validate that the path is inside the workspace
  if (!isPathInWorkspace(absolutePath, key)) {
    logger.main.debug('[WorkspaceEventBus] Rejected gitignore bypass for path outside workspace:', {
      workspacePath: key,
      absolutePath,
    });
    return;
  }

  const relativePath = path.relative(key, absolutePath);
  if (relativePath && !relativePath.startsWith('..') && pathContainsExcludedDir(relativePath)) {
    logger.main.debug('[WorkspaceEventBus] Rejected gitignore bypass for excluded path:', {
      workspacePath: key,
      absolutePath,
    });
    return;
  }

  const normalizedPath = normalizeToForwardSlash(absolutePath);
  const owners = entry.bypassOwners.get(normalizedPath) ?? new Set<string>();
  owners.add(owner);
  entry.bypassOwners.set(normalizedPath, owners);

  // Every accepted call reaches the core: a repeated add is what makes chokidar
  // watch a file that was missing or recreated since the last one.
  entry.core.bypassAdd(normalizedPath, absolutePath);

  logger.main.debug('[WorkspaceEventBus] Added gitignore bypass:', {
    workspacePath: key,
    absolutePath: normalizedPath,
    bypassCount: entry.bypassOwners.size,
  });
}

/**
 * Remove a file path from the gitignore bypass set.
 */
export function removeGitignoreBypass(workspacePath: string, absolutePath: string, owner = 'legacy'): void {
  const key = path.resolve(workspacePath);
  const entry = busEntries.get(key);
  if (!entry) return;

  const normalized = normalizeToForwardSlash(absolutePath);
  const owners = entry.bypassOwners.get(normalized);
  owners?.delete(owner);
  if (!owners?.size) {
    entry.bypassOwners.delete(normalized);
    entry.core.bypassRemove(normalized);
  }
}

/** Check if absolute path is in the bypass set for a workspace. Visible for testing. */
export function hasGitignoreBypass(workspacePath: string, absolutePath: string): boolean {
  const entry = busEntries.get(path.resolve(workspacePath));
  return entry?.bypassOwners.has(normalizeToForwardSlash(absolutePath)) ?? false;
}

/**
 * Clear all gitignore bypass paths for a workspace.
 * Called during session cleanup or when bypass state should be reset.
 */
export function clearGitignoreBypasses(workspacePath: string): void {
  const key = path.resolve(workspacePath);
  const entry = busEntries.get(key);
  if (!entry) return;

  const count = entry.bypassOwners.size;
  // Session cleanup must not remove a bypass owned by an open editor.
  for (const file of [...entry.bypassOwners.keys()]) removeGitignoreBypass(key, file);
  entry.core.replayClear();

  if (count > 0) {
    logger.main.debug('[WorkspaceEventBus] Cleared all gitignore bypasses:', {
      workspacePath: key,
      clearedCount: count,
    });
  }
}

/**
 * On Linux, forward folder collapse to chokidar.
 * No-op on macOS/Windows.
 */
export function removeWatchedPath(workspacePath: string, folderPath: string): void {
  if (supportsRecursiveWatch) return;

  const key = path.resolve(workspacePath);
  const entry = busEntries.get(key);
  if (!entry) return;

  entry.core.removePath(folderPath);
}

export async function stopAll(): Promise<void> {
  const entries = [...busEntries.values()];
  busEntries.clear();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(entries.map(entry => entry.core.stop())),
    new Promise<void>(resolve => { timeout = setTimeout(resolve, 1000); }),
  ]);
  if (timeout) clearTimeout(timeout);
}

export function getStats() {
  return {
    type: supportsRecursiveWatch ? 'WorkspaceEventBus (fs.watch recursive)' : 'WorkspaceEventBus (chokidar)',
    activeWorkspaces: [...busEntries.values()].filter(entry => entry.core.health.state === 'watching').length,
    registeredWorkspaces: busEntries.size,
    workspaces: [...busEntries].map(([workspacePath, entry]) => ({
      workspacePath, subscriberCount: entry.listeners.size, subscriberIds: [...entry.listeners.keys()],
      ...entry.core.health,
    })),
  };
}
