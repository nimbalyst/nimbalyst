/**
 * Pull request review panel listeners.
 *
 * Centralized IPC subscriber that populates the PR atoms. Follows
 * IPC_LISTENERS.md — components never subscribe to IPC directly; this runs
 * once at startup and updates atoms.
 *
 * Responsibilities:
 *   * initial `gh` status probe + `pr:gh-status-changed` -> ghCliStatusAtom
 *   * detect the GitHub remote for the active workspace -> prRemoteAtom,
 *     re-running when the multi-project rail switches the active workspace
 *     and when the active file moves to another repo of the workspace
 *   * `pr:list-updated` broadcast -> prListUpdatedAtom (request bump the list
 *     view reacts to)
 *
 * Call initPullRequestListeners() once in App.tsx on mount.
 */

import { store } from '@nimbalyst/runtime/store';
import {
  ghCliStatusAtom,
  prRemoteAtom,
  prListUpdatedAtom,
} from '../atoms/pullRequests';
import { activeWorkspacePathAtom } from '../atoms/openProjects';
import { activeFileRepoPathAtom } from '../atoms/workspaceRepos';
import { getGhCliService } from '../../services/RendererGhCliService';
import { getPullRequestService } from '../../services/RendererPullRequestService';

export function initPullRequestListeners(): () => void {
  const cleanups: Array<() => void> = [];
  let disposed = false;
  let listUpdatedVersion = 0;

  const ghService = getGhCliService();
  const prService = getPullRequestService();

  // Initial gh status probe so the onboarding banner reflects reality on
  // first paint instead of waiting for a change event that may never come.
  ghService
    .getStatus()
    .then((status) => {
      if (!disposed) store.set(ghCliStatusAtom, status);
    })
    .catch(() => {
      if (!disposed) store.set(ghCliStatusAtom, { installed: false, authed: false });
    });

  // gh status changes (install / login transitions detected by the main
  // process cache eviction).
  cleanups.push(ghService.onStatusChanged((status) => {
    if (!disposed) store.set(ghCliStatusAtom, status);
  }));

  // pr:list-updated -> bump the request atom; the list view re-reads cache.
  cleanups.push(
    prService.onListUpdated((payload) => {
      if (disposed) return;
      listUpdatedVersion += 1;
      store.set(prListUpdatedAtom, { version: listUpdatedVersion, payload });
    }),
  );

  // Detect the GitHub remote for a workspace and publish it to prRemoteAtom.
  //
  // The remote is read from the repo the active file belongs to, falling back
  // to the workspace root. A workspace whose root is not a repo (a notes folder
  // that drives work in attached repos) used to get no remote at all, so the
  // Pull Requests view never appeared. In a single-repo workspace the active
  // repo is the root, so nothing changes there.
  const currentSource = (): { workspacePath: string | null; repoPath: string | null } => {
    const workspacePath = store.get(activeWorkspacePathAtom);
    return { workspacePath, repoPath: resolvePrRemoteRepoPath(workspacePath, store.get(activeFileRepoPathAtom)) };
  };

  let lastDetected: string | null = null;
  const detectRemote = async (): Promise<void> => {
    const { workspacePath, repoPath } = currentSource();
    const key = workspacePath && repoPath ? `${workspacePath}\0${repoPath}` : null;
    if (key === lastDetected) return;
    lastDetected = key;
    if (!workspacePath || !repoPath) {
      store.set(prRemoteAtom, null);
      return;
    }
    try {
      const result = await prService.detectRemote(repoPath);
      if (disposed) return;
      // Guard against a stale resolve after the user switched projects or repos.
      const now = currentSource();
      if (now.workspacePath !== workspacePath || now.repoPath !== repoPath) return;
      store.set(prRemoteAtom, result ? { workspacePath, ...result } : null);
    } catch {
      if (!disposed) store.set(prRemoteAtom, null);
    }
  };

  // Initial detection + re-detect on project switch or active-repo change.
  void detectRemote();
  const redetect = () => {
    if (disposed) return;
    void detectRemote();
  };
  cleanups.push(store.sub(activeWorkspacePathAtom, redetect));
  cleanups.push(store.sub(activeFileRepoPathAtom, redetect));

  return () => {
    disposed = true;
    cleanups.forEach((cleanup) => cleanup());
  };
}

/**
 * The repo whose remote the Pull Requests view should show: the active file's
 * repo when the workspace spans one, otherwise the workspace root.
 */
export function resolvePrRemoteRepoPath(
  workspacePath: string | null,
  activeFileRepoPath: string | null,
): string | null {
  if (!workspacePath) return null;
  return activeFileRepoPath ?? workspacePath;
}
