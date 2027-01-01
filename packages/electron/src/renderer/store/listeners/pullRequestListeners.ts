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
  prSelectedRepoAtom,
} from '../atoms/pullRequests';
import { activeWorkspacePathAtom } from '../atoms/openProjects';
import { workspaceRepoPathsAtom } from '../atoms/workspaceRepos';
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

  // The repository the panel points at in this workspace, when one was chosen
  const selectedRepoFor = (workspacePath: string): string | undefined => {
    const selected = store.get(prSelectedRepoAtom);
    return selected?.workspacePath === workspacePath ? selected.repoPath : undefined;
  };

  // Whether the panel's picker offers a repository with a GitHub remote besides `repoPath`
  const anotherRepoHasRemote = async (workspacePath: string, repoPath: string): Promise<boolean> => {
    for (const other of store.get(workspaceRepoPathsAtom)) {
      if (other !== repoPath && await prService.detectRemote(workspacePath, other).catch(() => null)) return true;
    }
    return false;
  };

  // Detect the GitHub remote for a workspace and publish it to prRemoteAtom.
  let latestDetection = 0;
  const detectRemoteFor = async (workspacePath: string | null): Promise<void> => {
    const detection = ++latestDetection;
    if (!workspacePath) {
      store.set(prRemoteAtom, null);
      return;
    }
    const repoPath = selectedRepoFor(workspacePath);
    try {
      const result = await prService.detectRemote(workspacePath, repoPath);
      // A chosen repository without a GitHub remote must not close the way back to one that has it
      const reachable = result !== null || (repoPath !== undefined && await anotherRepoHasRemote(workspacePath, repoPath));
      if (disposed || detection !== latestDetection) return;
      // Guard against a stale resolve after the user switched projects or repos.
      if (store.get(activeWorkspacePathAtom) !== workspacePath || selectedRepoFor(workspacePath) !== repoPath) return;
      store.set(prRemoteAtom, reachable
        ? { workspacePath, repoPath: repoPath ?? workspacePath, remote: null, host: null, ...result }
        : null);
    } catch {
      if (disposed || detection !== latestDetection) return;
      if (repoPath && selectedRepoFor(workspacePath) === repoPath) {
        // A remembered repository that is no longer one of the workspace's:
        // fall back to the root, which re-detects through the subscription
        store.set(prSelectedRepoAtom, null);
        return;
      }
      store.set(prRemoteAtom, null);
    }
  };

  // The remembered repository, then detection. Detection runs either way, so
  // a workspace without one detects its root at once.
  const activate = async (workspacePath: string | null): Promise<void> => {
    if (workspacePath && !selectedRepoFor(workspacePath)) {
      try {
        const state = await window.electronAPI?.invoke?.('workspace:get-state', workspacePath);
        if (disposed || store.get(activeWorkspacePathAtom) !== workspacePath) return;
        if (typeof state?.prRepoPath === 'string') {
          store.set(prSelectedRepoAtom, { workspacePath, repoPath: state.prRepoPath });
          return;
        }
      } catch {
        // No remembered choice to read; detect the root
      }
    }
    await detectRemoteFor(workspacePath);
  };

  // Initial detection + re-detect on project switch or a repository choice.
  void activate(store.get(activeWorkspacePathAtom));
  const unsubscribeActivePath = store.sub(activeWorkspacePathAtom, () => {
    if (disposed) return;
    void activate(store.get(activeWorkspacePathAtom));
  });
  cleanups.push(unsubscribeActivePath);
  cleanups.push(store.sub(prSelectedRepoAtom, () => {
    if (disposed) return;
    void detectRemoteFor(store.get(activeWorkspacePathAtom));
  }));
  // The picker's repositories are listed after startup, and change with attached folders
  cleanups.push(store.sub(workspaceRepoPathsAtom, () => {
    const workspacePath = store.get(activeWorkspacePathAtom);
    if (disposed || !workspacePath || !selectedRepoFor(workspacePath)) return;
    void detectRemoteFor(workspacePath);
  }));

  return () => {
    disposed = true;
    cleanups.forEach((cleanup) => cleanup());
  };
}
