import * as path from 'path';
import type { FileWatchHealth } from '../../shared/fileWatchHealth';
import { logger } from '../utils/logger';
import { isPathInWorkspace } from '../utils/workspaceDetection';
import { validateWorkspaceWatchPath } from './workspaceWatchSafety';
import { supportsRecursiveWatch } from './watchPlatform';
import { normalizeToForwardSlash, pathContainsExcludedDir } from './WorkspaceWatchCore';
import { publishWorkspaceEvent } from './WorkspaceEventDelivery';
import { createInProcessWatchTransport, type WatchEntrySink, type WatchTransport } from './watchTransport';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type WorkspaceEventType = 'change' | 'add' | 'unlink';

type GitignoreChangeHandler = (workspacePath: string) => void;

/** When a live event was seen, for listeners that set `receiveEventMeta`. */
export interface WorkspaceEventMeta {
  /** When the native watcher reported the event (the earliest report of a coalesced one). */
  observedAt: number;
  /** How long the watching process was held up before it could report; 0 in process. */
  hostLagMs: number;
}

export interface WorkspaceEventListener {
  /** Raw observation time is retained across bounded native delivery and rename probes. */
  onObserved?: (event: 'change' | 'add' | 'unlink', filePath: string, observedAt: number) => void;
  onHealthChanged?: (health: FileWatchHealth) => void;
  onChange: (filePath: string, gitignoreBypassed?: boolean, meta?: WorkspaceEventMeta) => void;
  onAdd: (filePath: string, gitignoreBypassed?: boolean, meta?: WorkspaceEventMeta) => void;
  onUnlink: (filePath: string, gitignoreBypassed?: boolean, meta?: WorkspaceEventMeta) => void;
  /** Opt in to a third `meta` argument on live events. Replayed events never carry it. */
  receiveEventMeta?: boolean;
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

/**
 * A watched root as the bus sees it. Every query is answered from here; the
 * core that watches the root is reached only through the transport (#2049).
 */
interface BusEntry {
  /** Names this entry's watch to the transport; never reused. */
  wid: number;
  /** Callbacks to invoke for each fs event, keyed by subscriber ID */
  listeners: Map<string, WorkspaceEventListener>;
  /** Absolute (resolved) workspace path. */
  workspaceAbs: string;
  /** The last health the core reported, updated before listeners hear it. */
  health: FileWatchHealth;
  /** The generation of the last start whose create settled. */
  settledGeneration: number;
  /** Folders expanded in the tree (Linux). */
  expandedPaths: Set<string>;
  /** Owners of each bypassed path. Its keys are the bypass set; a path leaves it with its last owner. */
  bypassOwners: Map<string, Set<string>>;
  /** Set once the entry is removed; the core's late reports are dropped. */
  retired: boolean;
}

let transport: WatchTransport = createInProcessWatchTransport();
let nextWid = 0;

/** Swap the transport. Only for tests; `null` restores the in-process one. */
export function setWatchTransportForTests(next: WatchTransport | null): void {
  transport = next ?? createInProcessWatchTransport();
}

/** Reports from the entry's core. A closure over the entry, so a removed entry hears nothing. */
function entrySink(entry: BusEntry): WatchEntrySink {
  return {
    event: item => {
      if (!entry.retired) publishWorkspaceEvent(entry.listeners, item);
    },
    health: health => {
      if (entry.retired) return;
      entry.health = health;
      for (const subscriber of entry.listeners.values()) {
        try { subscriber.onHealthChanged?.(health); }
        catch (error) { logger.main.error('[WorkspaceEventBus] Health listener failed:', error); }
      }
    },
    gitignoreChanged: () => {
      if (entry.retired) return;
      // A failed notification must not interrupt the subsequent recovery report.
      try { gitignoreChangeHandler?.(entry.workspaceAbs); }
      catch (error) { logger.main.error('[WorkspaceEventBus] Gitignore handler failed:', error); }
    },
    settled: generation => {
      if (!entry.retired) entry.settledGeneration = generation;
    },
    logFields: () => ({ subscriberCount: entry.listeners.size }),
  };
}

// ---------------------------------------------------------------------------
// WorkspaceEventBus
// ---------------------------------------------------------------------------

/** Drain accepted native work before changing attribution ownership boundaries. */
export async function drainWorkspaceEvents(workspace: string): Promise<void> {
  const entry = busEntries.get(path.resolve(workspace));
  if (entry) await transport.drain(entry.wid);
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
    listener.onHealthChanged?.(existing.health);
    // Only a create still running is worth waiting for; any other state has a handle or a retry timer.
    const { state, generation } = existing.health;
    if (state === 'starting' && existing.settledGeneration !== generation) await transport.start(existing.wid);
    return;
  }
  const validationError = validateWorkspaceWatchPath(key);
  if (validationError) throw new Error(validationError);

  const entry: BusEntry = {
    wid: ++nextWid,
    listeners: new Map([[subscriberId, listener]]),
    workspaceAbs: key,
    health: { state: 'starting', generation: 0 },
    settledGeneration: -1,
    expandedPaths: new Set(),
    bypassOwners: new Map(),
    retired: false,
  };
  // Register before the first await: concurrent subscriptions must share setup.
  busEntries.set(key, entry);
  await transport.watch(entry.wid, key, { generationBase: 0, expandedPaths: [], bypass: [] }, entrySink(entry));
}

export function unsubscribe(workspacePath: string, subscriberId: string): void {
  const key = path.resolve(workspacePath);
  const entry = busEntries.get(key);
  const listener = entry?.listeners.get(subscriberId);
  if (!entry || !listener) return;
  entry.listeners.delete(subscriberId);
  try { listener.onHealthChanged?.({ state: 'stopped', generation: entry.health.generation }); }
  catch (error) { logger.main.error('[WorkspaceEventBus] Health subscriber failed:', error); }
  if (entry.listeners.size === 0) {
    entry.retired = true;
    busEntries.delete(key);
    void transport.unwatch(entry.wid);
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
  const entries = [...busEntries.values()];
  busEntries.clear();
  // Listeners stay on the entries, so each hears its core's `stopped` before the entry retires.
  for (const entry of entries) void transport.unwatch(entry.wid);
  for (const entry of entries) entry.retired = true;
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

  entry.expandedPaths.add(folderPath);
  transport.addPath(entry.wid, folderPath);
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
  transport.bypassAdd(entry.wid, normalizedPath, absolutePath, 0);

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
    transport.bypassRemove(entry.wid, normalized);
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
  transport.replayClear(entry.wid);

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

  entry.expandedPaths.delete(folderPath);
  transport.removePath(entry.wid, folderPath);
}

export async function stopAll(): Promise<void> {
  const entries = [...busEntries.values()];
  busEntries.clear();
  const stopped = Promise.all(entries.map(entry => transport.unwatch(entry.wid)));
  for (const entry of entries) entry.retired = true;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    stopped,
    new Promise<void>(resolve => { timeout = setTimeout(resolve, 1000); }),
  ]);
  if (timeout) clearTimeout(timeout);
}

export function getStats() {
  return {
    type: supportsRecursiveWatch ? 'WorkspaceEventBus (fs.watch recursive)' : 'WorkspaceEventBus (chokidar)',
    activeWorkspaces: [...busEntries.values()].filter(entry => entry.health.state === 'watching').length,
    registeredWorkspaces: busEntries.size,
    workspaces: [...busEntries].map(([workspacePath, entry]) => ({
      workspacePath, subscriberCount: entry.listeners.size, subscriberIds: [...entry.listeners.keys()],
      ...entry.health,
    })),
  };
}
