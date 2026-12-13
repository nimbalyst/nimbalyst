import { resolveProjectSyncMode } from '../../../shared/sync/projectSyncMode';
import { store } from '../../utils/store';
import { resolveProjectPath } from '../../utils/workspaceDetection';
import { listOpenWorkspacePaths, onWorkspaceBoundToWindow } from '../../window/windowState';
import { onWorkspaceUsageChanged } from '../../file/GitWatcherLifecycle';
import { onSessionInProject } from './otherDeviceGate';

/**
 * Under All-projects mode the project-config set is bounded to open projects
 * and projects with a recent session (projectSyncConfig.projectConfigPaths).
 * A project that joins that set during a connection is published here instead
 * of waiting for the next full refresh (startup, reconnect, a phone join).
 *
 * Coalesced: every signal in `delayMs` becomes one refresh per distinct
 * project. `refresh(path)` publishes and watches that one project if sync
 * covers it; the full refresh keeps pruning what leaves the set.
 */
export function createProjectConfigEligibility(deps: {
  refresh(workspacePath: string): Promise<void>;
  isAllMode(): boolean;
  resolve(workspacePath: string): string;
  warn(message: string, error?: unknown): void;
  delayMs?: number;
}) {
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flush(): void {
    timer = undefined;
    const paths = [...pending];
    pending.clear();
    for (const path of paths) {
      void deps.refresh(path).catch(error => deps.warn(`[SyncManager] Failed to publish config for newly eligible project ${path}`, error));
    }
  }

  return {
    notice(workspacePath: string): void {
      if (!workspacePath || !deps.isAllMode()) return;
      pending.add(deps.resolve(workspacePath));
      timer ??= setTimeout(flush, deps.delayMs ?? 2000);
    },
    dispose(): void {
      if (timer) clearTimeout(timer);
      timer = undefined;
      pending.clear();
    },
  };
}

/**
 * Wire eligibility signals: a session created in a project (seen on the
 * publish path, so it fires whether or not uploads are held), an empty
 * window bound to a project, and a project added to a window's rail.
 */
let running: ReturnType<typeof createProjectConfigEligibility> | null = null;

/**
 * A project was bound to a window (window/workspaceBackgroundInit.ts). This
 * is the one hook a window opened directly on a project passes, so it covers
 * what the signals below miss. A no-op while sync is not running.
 */
export function noticeProjectConfigEligibility(workspacePath: string): void {
  running?.notice(workspacePath);
}

export function startProjectConfigEligibility(refresh: (workspacePath: string) => Promise<void>, warn: (message: string, error?: unknown) => void) {
  const eligibility = createProjectConfigEligibility({
    refresh,
    isAllMode: () => resolveProjectSyncMode(store.get('sessionSync')) === 'all',
    resolve: resolveProjectPath,
    warn,
  });
  let open = new Set(listOpenWorkspacePaths());
  const unsubscribers = [
    onSessionInProject(path => eligibility.notice(path)),
    onWorkspaceBoundToWindow((_window, path) => eligibility.notice(path)),
    onWorkspaceUsageChanged(() => {
      const now = listOpenWorkspacePaths();
      for (const path of now) if (!open.has(path)) eligibility.notice(path);
      open = new Set(now);
    }),
  ];
  running = eligibility;
  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
    eligibility.dispose();
    if (running === eligibility) running = null;
  };
}
