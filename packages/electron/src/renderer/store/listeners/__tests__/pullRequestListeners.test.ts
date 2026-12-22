// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';

const detectRemote = vi.fn();
vi.mock('../../../services/RendererGhCliService', () => ({
  getGhCliService: () => ({
    getStatus: async () => ({ installed: true, authed: true }),
    onStatusChanged: () => () => {},
  }),
}));
vi.mock('../../../services/RendererPullRequestService', () => ({
  getPullRequestService: () => ({
    detectRemote,
    onListUpdated: () => () => {},
  }),
}));

import { initPullRequestListeners } from '../pullRequestListeners';
import { prRemoteAtom } from '../../atoms/pullRequests';
import { activeWorkspacePathAtom } from '../../atoms/openProjects';
import { workspaceRepoPathsAtom } from '../../atoms/workspaceRepos';
import { activeFilePathAtom } from '../../atoms/fileTree';

const WORKBENCH = '/code/workbench';
const IC = '/code/ic';
const MB = '/code/mb';

describe('pull request remote detection across attached repos', () => {
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    detectRemote.mockReset();
    detectRemote.mockImplementation(async (repoPath: string) => ({
      remote: `org/${repoPath.split('/').pop()}`,
      host: 'github.com',
    }));
    store.set(activeWorkspacePathAtom, null);
    store.set(workspaceRepoPathsAtom, []);
    store.set(activeFilePathAtom, null);
    store.set(prRemoteAtom, null);
  });

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  it('reads the remote from an attached repo when the workspace root is not a repo', async () => {
    // A notes folder that orchestrates work in attached repos: its root has no
    // remote, so detection used to return null and the PR view never showed.
    store.set(workspaceRepoPathsAtom, [IC, MB]);
    store.set(activeWorkspacePathAtom, WORKBENCH);
    cleanup = initPullRequestListeners();

    await vi.waitFor(() => expect(store.get(prRemoteAtom)).toEqual({ workspacePath: WORKBENCH, remote: 'org/ic', host: 'github.com' }));
    expect(detectRemote).toHaveBeenCalledWith(IC);

    // Opening a file in the other repo switches the PR view to that repo.
    store.set(activeFilePathAtom, `${MB}/src/index.ts`);
    await vi.waitFor(() => expect(store.get(prRemoteAtom)?.remote).toBe('org/mb'));
  });

  it('keeps using the workspace root when the workspace spans no repos', async () => {
    store.set(activeWorkspacePathAtom, WORKBENCH);
    cleanup = initPullRequestListeners();

    await vi.waitFor(() => expect(detectRemote).toHaveBeenCalledWith(WORKBENCH));
  });
});
