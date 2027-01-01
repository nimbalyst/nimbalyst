// @vitest-environment node
/**
 * The GitHub panel remembers which of a workspace's repositories it points
 * at. Detection must use that repository, and fall back to the workspace root
 * when the remembered one is no longer among the workspace's repositories --
 * otherwise the panel would say "no remote" with no way to recover.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  detectRemote: vi.fn(),
  invoke: vi.fn(),
}));

vi.mock('../../../services/RendererGhCliService', () => ({
  getGhCliService: () => ({
    getStatus: () => Promise.resolve({ installed: true, authed: true }),
    onStatusChanged: () => () => {},
  }),
}));
vi.mock('../../../services/RendererPullRequestService', () => ({
  getPullRequestService: () => ({ detectRemote: mocks.detectRemote, onListUpdated: () => () => {} }),
}));

import { store } from '@nimbalyst/runtime/store';
import { activeWorkspacePathAtom } from '../../atoms/openProjects';
import { prRemoteAtom, prSelectedRepoAtom } from '../../atoms/pullRequests';
import { workspaceRepoPathsAtom } from '../../atoms/workspaceRepos';
import { initPullRequestListeners } from '../pullRequestListeners';

describe('the GitHub panel\'s remembered repository', () => {
  let dispose: () => void;

  beforeEach(() => {
    (globalThis as any).window = { electronAPI: { invoke: mocks.invoke } };
    mocks.invoke.mockImplementation(async (channel: string) =>
      channel === 'workspace:get-state' ? { prRepoPath: '/work/api' } : undefined);
    store.set(prSelectedRepoAtom, null);
    store.set(prRemoteAtom, null);
    store.set(workspaceRepoPathsAtom, []);
    store.set(activeWorkspacePathAtom, '/work');
  });

  afterEach(() => {
    dispose?.();
    vi.clearAllMocks();
  });

  it('detects the remote of the repository remembered for the workspace', async () => {
    mocks.detectRemote.mockResolvedValue({ remote: 'acme/api', host: 'github.com', remoteName: 'upstream' });

    dispose = initPullRequestListeners();

    await vi.waitFor(() => expect(store.get(prRemoteAtom)).toEqual({
      workspacePath: '/work', repoPath: '/work/api', remote: 'acme/api', host: 'github.com', remoteName: 'upstream',
    }));
    expect(mocks.detectRemote).toHaveBeenCalledWith('/work', '/work/api');
  });

  it('falls back to the workspace root when the remembered repository is gone', async () => {
    mocks.detectRemote.mockImplementation(async (_workspace: string, repoPath?: string) => {
      if (repoPath) throw new Error(`${repoPath} is not a repository of this project`);
      return { remote: 'acme/work', host: 'github.com' };
    });

    dispose = initPullRequestListeners();

    await vi.waitFor(() => expect(store.get(prRemoteAtom)).toMatchObject({ repoPath: '/work', remote: 'acme/work' }));
    expect(store.get(prSelectedRepoAtom)).toBeNull();
  });

  it('still falls back when the project\'s repositories are listed while the remembered one is being checked', async () => {
    const refusals: Array<() => void> = [];
    mocks.detectRemote.mockImplementation((_workspace: string, repoPath?: string) => repoPath
      ? new Promise((_resolve, reject) => { refusals.push(() => reject(new Error(`${repoPath} is not a repository of this project`))); })
      : Promise.resolve({ remote: 'acme/work', host: 'github.com' }));

    dispose = initPullRequestListeners();
    await vi.waitFor(() => expect(refusals).toHaveLength(1));
    store.set(workspaceRepoPathsAtom, ['/work']);
    await vi.waitFor(() => expect(refusals).toHaveLength(2));
    for (const refuse of refusals) {
      refuse();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(store.get(prRemoteAtom)).toMatchObject({ repoPath: '/work', remote: 'acme/work' });
  });

  /** The remembered repository, and the GitHub remotes of /work and /work/api by path. */
  function workspaceWith(prRepoPath: string, remotes: Record<string, string>): void {
    mocks.invoke.mockImplementation(async (channel: string) => channel === 'workspace:get-state' ? { prRepoPath } : undefined);
    mocks.detectRemote.mockImplementation(async (workspacePath: string, repoPath = workspacePath) =>
      remotes[repoPath] ? { remote: remotes[repoPath], host: 'github.com', remoteName: 'origin' } : null);
  }

  it.each([
    ['a clone', '/work/api', { '/work': 'acme/work' }],
    ['the root', '/work', { '/work/api': 'acme/api' }],
  ])('keeps the panel reachable when the remembered repository (%s) has no GitHub remote but another one has', async (_label, chosen, remotes) => {
    workspaceWith(chosen, remotes);

    dispose = initPullRequestListeners();
    await vi.waitFor(() => expect(mocks.detectRemote).toHaveBeenCalled());
    // At startup the project's repositories are listed after the panel's remote is read
    store.set(workspaceRepoPathsAtom, ['/work', '/work/api']);

    await vi.waitFor(() => expect(store.get(prRemoteAtom)).toMatchObject({ workspacePath: '/work', repoPath: chosen, remote: null }));
  });

  it('keeps the panel reachable when an older look at the project\'s repositories ends after a newer one', async () => {
    workspaceWith('/work/api', { '/lib': 'acme/lib' });
    store.set(workspaceRepoPathsAtom, ['/work', '/work/api']);
    const older: Array<() => void> = [];
    const answer = mocks.detectRemote.getMockImplementation()!;
    mocks.detectRemote.mockImplementation((workspacePath: string, repoPath: string) => {
      if (repoPath !== '/work' || older.length > 0) return answer(workspacePath, repoPath);
      return new Promise((resolve) => { older.push(() => resolve(null)); });
    });

    dispose = initPullRequestListeners();
    await vi.waitFor(() => expect(older).toHaveLength(1));
    // A folder that has a GitHub remote is attached meanwhile
    store.set(workspaceRepoPathsAtom, ['/work', '/work/api', '/lib']);
    await vi.waitFor(() => expect(store.get(prRemoteAtom)).toMatchObject({ repoPath: '/work/api', remote: null }));
    older[0]();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(store.get(prRemoteAtom)).not.toBeNull();
  });

  it('stays hidden when no repository of the project has a GitHub remote', async () => {
    workspaceWith('/work/api', {});
    store.set(workspaceRepoPathsAtom, ['/work', '/work/api']);

    dispose = initPullRequestListeners();

    await vi.waitFor(() => expect(mocks.detectRemote).toHaveBeenCalledWith('/work', '/work/api'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.get(prRemoteAtom)).toBeNull();
  });
});
