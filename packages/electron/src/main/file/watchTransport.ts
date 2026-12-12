import type { FileWatchHealth } from '../../shared/fileWatchHealth';
import { logger } from '../utils/logger';
import { WorkspaceWatchCore, type WatchCoreItem, type WatchCoreLog } from './WorkspaceWatchCore';

/*
 * How the bus reaches the cores that watch its roots (#2049). Each bus entry
 * has its own `wid`, never reused; a command for a `wid` that is no longer
 * watched does nothing. The in-process transport runs the cores in this
 * process and relays what they report synchronously.
 */

/** What a watched root reports to its bus entry. */
export interface WatchEntrySink {
  event(item: WatchCoreItem & { hostLagMs?: number }): void;
  health(health: FileWatchHealth): void;
  gitignoreChanged(): void;
  settled(generation: number): void;
  logFields?(): Record<string, unknown>;
}

/** State a new watch starts from. */
export interface WatchInit {
  generationBase: number;
  expandedPaths: string[];
  bypass: Array<{ key: string; nativePath: string }>;
}

export interface WatchTransport {
  /** Resolves when the first start settles. */
  watch(wid: number, root: string, init: WatchInit, sink: WatchEntrySink): Promise<void>;
  start(wid: number): Promise<void>;
  unwatch(wid: number): Promise<void>;
  addPath(wid: number, folder: string): void;
  removePath(wid: number, folder: string): void;
  bypassAdd(wid: number, key: string, nativePath: string, mainStallMs: number): void;
  bypassRemove(wid: number, key: string): void;
  replayClear(wid: number): void;
  drain(wid: number): Promise<void>;
}

/** Resolved at call time, so tests that mock the logger see every line. */
const coreLog: WatchCoreLog = {
  debug: (message, ...args) => logger.main.debug(message, ...args),
  info: (message, ...args) => logger.main.info(message, ...args),
  warn: (message, ...args) => logger.main.warn(message, ...args),
  error: (message, ...args) => logger.main.error(message, ...args),
};

export function createInProcessWatchTransport(): WatchTransport {
  const cores = new Map<number, WorkspaceWatchCore>();
  return {
    watch(wid, root, init, sink) {
      const core = new WorkspaceWatchCore(root, {
        log: coreLog,
        logFields: () => sink.logFields?.() ?? {},
        event: item => sink.event(item),
        health: health => sink.health(health),
        gitignoreChanged: () => sink.gitignoreChanged(),
        settled: generation => sink.settled(generation),
      }, { initialGeneration: init.generationBase });
      for (const folder of init.expandedPaths) core.addPath(folder);
      for (const { key, nativePath } of init.bypass) core.bypassAdd(key, nativePath);
      cores.set(wid, core);
      // Start before returning: commands sent before the caller resumes must find the core.
      return core.start();
    },
    start: wid => cores.get(wid)?.start() ?? Promise.resolve(),
    unwatch(wid) {
      const core = cores.get(wid);
      cores.delete(wid);
      return core?.stop() ?? Promise.resolve();
    },
    addPath: (wid, folder) => cores.get(wid)?.addPath(folder),
    removePath: (wid, folder) => cores.get(wid)?.removePath(folder),
    bypassAdd: (wid, key, nativePath) => cores.get(wid)?.bypassAdd(key, nativePath),
    bypassRemove: (wid, key) => cores.get(wid)?.bypassRemove(key),
    replayClear: wid => cores.get(wid)?.replayClear(),
    drain: wid => cores.get(wid)?.drain() ?? Promise.resolve(),
  };
}
