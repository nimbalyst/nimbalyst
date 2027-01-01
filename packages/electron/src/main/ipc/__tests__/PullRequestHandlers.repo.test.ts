// @vitest-environment node
/**
 * The GitHub panel can point at any of the workspace's repositories (#908).
 * Remote detection and "open PR in a worktree" then act on that repository --
 * and only on one of the workspace's own, never on an arbitrary path a caller
 * passes in.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<any>>(),
  parseGitHubRemote: vi.fn(),
  createWorktree: vi.fn(),
  store: {
    findByPullRequest: vi.fn().mockResolvedValue(null),
    create: vi.fn().mockResolvedValue(undefined),
    linkPullRequest: vi.fn().mockResolvedValue(undefined),
    get: vi.fn(),
  },
  git: {
    branchLocal: vi.fn().mockResolvedValue({ all: [] }),
    fetch: vi.fn().mockResolvedValue(undefined),
  },
  /** Remote URLs of each repository, by its path */
  remotes: {} as Record<string, Record<string, string>>,
  simpleGit: vi.fn(),
  withLock: vi.fn((_repo: string, _operation: string, run: () => Promise<unknown>) => run()),
}));

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('electron-log/main', () => ({ default: { scope: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } }));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (name: string, fn: (...args: any[]) => Promise<any>) => mocks.handlers.set(name, fn),
  safeOn: vi.fn(),
}));
vi.mock('simple-git', () => ({
  simpleGit: (dir: string) => {
    mocks.simpleGit(dir);
    const getRemotes = async () => Object.entries(mocks.remotes[dir] ?? {}).map(([name, fetch]) => ({ name, refs: { fetch } }));
    return { ...mocks.git, getRemotes };
  },
}));
vi.mock('../../services/GhCliDetector', () => ({ ghCliDetector: {} }));
vi.mock('../../services/prPermissions', () => ({ computePrPermissions: vi.fn() }));
vi.mock('../../services/GitStatusService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/GitStatusService')>()),
  GitStatusService: class { parseGitHubRemote = mocks.parseGitHubRemote; },
}));
vi.mock('../../services/GitWorktreeService', () => ({
  GitWorktreeService: class { createWorktree = mocks.createWorktree; },
}));
vi.mock('../../services/WorktreeStore', () => ({ createWorktreeStore: () => mocks.store }));
vi.mock('../../services/GitOperationLock', () => ({
  gitOperationLock: { withLock: mocks.withLock },
}));
vi.mock('../../file/GitRefWatcher', () => ({ gitRefWatcher: { start: vi.fn().mockResolvedValue(undefined) } }));
vi.mock('../../database/initialize', () => ({ getDatabase: () => ({}) }));
vi.mock('../../services/workspaceRepos', () => ({
  listWorkspaceRepos: async () => ['/work', '/work/api'],
}));
vi.mock('../../utils/store', () => ({}));
vi.mock('../../services/GithubServices', () => ({
  getGithubApiService: vi.fn(),
  getGithubPollScheduler: vi.fn(),
  getGithubPullRequestsStore: () => ({ getByNumber: vi.fn().mockResolvedValue(null) }),
  stopGithubPollScheduler: vi.fn(),
}));
vi.mock('../../services/PrTrackerLifecycle', () => ({ applyPrMergeToTrackers: vi.fn() }));
vi.mock('../../services/GithubPrOverlayService', () => ({ getGithubPrOverlayService: vi.fn() }));

import { registerPullRequestHandlers } from '../PullRequestHandlers';

registerPullRequestHandlers();

beforeEach(() => {
  vi.clearAllMocks();
  mocks.parseGitHubRemote.mockResolvedValue({ remote: 'acme/api', host: 'github.com', remoteName: 'upstream' });
  mocks.remotes = {
    '/work': { origin: 'https://github.com/acme/api.git', upstream: 'https://github.com/acme/work.git' },
    '/work/api': { origin: 'https://github.com/me/api.git', upstream: 'https://github.com/acme/api.git' },
  };
  mocks.createWorktree.mockResolvedValue({
    id: 'wt', name: 'pr-7', path: '/work_worktrees/pr-7', branch: 'worktree/pr-7', baseBranch: 'pr-7', projectPath: '/work/api',
  });
  mocks.store.findByPullRequest.mockResolvedValue(null);
  mocks.git.branchLocal.mockResolvedValue({ all: [] });
});

describe('the GitHub panel on one of the workspace\'s repositories', () => {
  it('detects the chosen repository\'s remote, and the root\'s when none is chosen', async () => {
    await mocks.handlers.get('pr:detect-remote')!({}, '/work', '/work/api');
    await mocks.handlers.get('pr:detect-remote')!({}, '/work');

    expect(mocks.parseGitHubRemote.mock.calls.map(([repo]) => repo)).toEqual(['/work/api', '/work']);
  });

  it('refuses a path that is not one of the workspace\'s repositories', async () => {
    const result = await mocks.handlers.get('pr:detect-remote')!({}, '/work', '/etc');

    expect(result.success).toBe(false);
    expect(mocks.parseGitHubRemote).not.toHaveBeenCalled();

    const opened = await mocks.handlers.get('pr:open-worktree')!({}, '/work', 'acme/api', 7, 'upstream', '/etc');

    expect(opened.success).toBe(false);
    expect(opened.error).not.toContain('/etc');
    expect(mocks.simpleGit).not.toHaveBeenCalled();
    expect(mocks.createWorktree).not.toHaveBeenCalled();
  });

  it('opens a PR worktree from the chosen repository, recorded as the project\'s', async () => {
    const result = await mocks.handlers.get('pr:open-worktree')!({}, '/work', 'acme/api', 7, 'upstream', '/work/api');

    expect(result.success).toBe(true);
    expect(mocks.simpleGit).toHaveBeenCalledWith('/work/api');
    expect(mocks.git.fetch).toHaveBeenCalledExactlyOnceWith('upstream', 'pull/7/head:pr-7');
    // The fetch waits for git work in the repository it writes to, not in the project root
    expect(mocks.withLock).toHaveBeenCalledExactlyOnceWith('/work/api', 'pr-fetch', expect.any(Function));
    expect(mocks.createWorktree).toHaveBeenCalledWith('/work/api', expect.objectContaining({ baseBranch: 'pr-7' }));
    expect(mocks.store.create).toHaveBeenCalledWith(expect.objectContaining({
      projectPath: '/work',
      sourceFolderPath: '/work/api',
    }));
  });

  it('refuses when the remote is gone from the chosen repository, though the root still has it', async () => {
    mocks.remotes = {
      '/work': { upstream: 'https://github.com/acme/api.git' },
      '/work/api': { origin: 'https://github.com/me/api.git' },
    };

    const result = await mocks.handlers.get('pr:open-worktree')!({}, '/work', 'acme/api', 7, 'upstream', '/work/api');

    expect(result).toEqual({
      success: false,
      error: 'Git remote "upstream" no longer points at acme/api. Check your git remotes and try again.',
    });
    expect(mocks.git.fetch).not.toHaveBeenCalled();
    expect(mocks.createWorktree).not.toHaveBeenCalled();
  });
});
