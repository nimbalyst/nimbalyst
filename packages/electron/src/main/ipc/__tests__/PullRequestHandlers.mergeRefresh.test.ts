// @vitest-environment node
/**
 * Merging or approving a pull request on GitHub is the action. The re-fetch
 * that follows only refreshes the local cache, so its failure must not turn a
 * done merge or approval into an error the user sees.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { handlers, service, sent, applyPrMergeToTrackers, fetchPullRequestHead } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  service: {
    mergePullRequest: vi.fn(),
    approvePullRequest: vi.fn(),
    getPullRequest: vi.fn(),
  },
  sent: [] as Array<{ channel: string; payload: unknown }>,
  applyPrMergeToTrackers: vi.fn(async () => undefined),
  fetchPullRequestHead: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => sent.push({ channel, payload }) } }],
  },
  app: { getPath: () => '/tmp', on: vi.fn() },
}));
vi.mock('electron-log/main', () => {
  const scoped = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), log: vi.fn() });
  return {
    default: {
      ...scoped(),
      initialize: vi.fn(),
      scope: scoped,
      transports: { file: {}, console: {} },
      hooks: [],
    },
  };
});
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (name: string, fn: any) => handlers.set(name, fn),
  safeOn: vi.fn(),
}));
vi.mock('../../services/GithubServices', () => ({
  getGithubApiService: () => service,
  getGithubPollScheduler: vi.fn(),
  getGithubPullRequestsStore: vi.fn(),
  stopGithubPollScheduler: vi.fn(),
}));
vi.mock('../../services/PrTrackerLifecycle', () => ({ applyPrMergeToTrackers }));
vi.mock('../../services/GitStatusService', () => ({ GitStatusService: class {} }));
vi.mock('../../services/GitWorktreeService', () => ({ GitWorktreeService: class {} }));
vi.mock('../../database/initialize', () => ({ getDatabase: () => ({}) }));
vi.mock('../../file/GitRefWatcher', () => ({ gitRefWatcher: {} }));
vi.mock('../../services/GitOperationLock', () => ({
  gitOperationLock: { withLock: (_path: string, _name: string, run: () => unknown) => run() },
}));
vi.mock('../../services/pullRequestHeadFetch', () => ({ fetchPullRequestHead }));
vi.mock('../../services/GhCliDetector', () => ({ ghCliDetector: {} }));
vi.mock('../../services/GithubPrOverlayService', () => ({ getGithubPrOverlayService: vi.fn() }));
vi.mock('../../services/prReviewSessionRecovery', () => ({ findPrReviewSessionIds: vi.fn() }));
vi.mock('../../services/WorktreeStore', () => ({ createWorktreeStore: () => ({ findByPullRequest: async () => null }) }));
vi.mock('../../utils/store', () => ({
  getEffectiveGhAccount: vi.fn(),
  getPrReviewDefaultGhAccount: vi.fn(),
  setPrReviewDefaultGhAccount: vi.fn(),
  getPrReviewGhAccountOverride: vi.fn(),
  savePrReviewGhAccountOverride: vi.fn(),
}));

import { registerPullRequestHandlers } from '../PullRequestHandlers';

describe('pull request actions whose follow-up refresh fails', () => {
  beforeEach(() => {
    handlers.clear();
    sent.length = 0;
    vi.clearAllMocks();
    registerPullRequestHandlers();
    service.getPullRequest.mockRejectedValue(new Error('HTTP 502 from api.github.com'));
  });

  it('reports a done merge as merged, tells other windows, and still updates trackers', async () => {
    service.mergePullRequest.mockResolvedValue({ merged: true, sha: 'abc123' });

    const result = await handlers.get('pr:merge')!({}, '/ws', 'acme/app', 7, 'squash');

    expect(result).toEqual({ success: true, data: { merged: true, sha: 'abc123' } });
    expect(sent).toEqual([{ channel: 'pr:list-updated', payload: { workspacePath: '/ws', remote: 'acme/app' } }]);
    expect(applyPrMergeToTrackers).toHaveBeenCalledWith('/ws', 'acme/app', 7);
  });

  it('reports a done approval as done and tells other windows', async () => {
    service.approvePullRequest.mockResolvedValue(undefined);

    const result = await handlers.get('pr:approve')!({}, '/ws', 'acme/app', 7);

    expect(result).toEqual({ success: true, data: { ok: true } });
    expect(sent).toEqual([{ channel: 'pr:list-updated', payload: { workspacePath: '/ws', remote: 'acme/app' } }]);
  });

  it('still reports a merge that GitHub refused as failed', async () => {
    service.mergePullRequest.mockRejectedValue(new Error('Pull Request is not mergeable'));

    const result = await handlers.get('pr:merge')!({}, '/ws', 'acme/app', 7, 'squash');

    expect(result).toMatchObject({ success: false });
    expect(service.getPullRequest).not.toHaveBeenCalled();
  });
});

describe('pr:open-worktree', () => {
  it('fetches from the host the panel selected and returns the reason when that is refused', async () => {
    handlers.clear();
    registerPullRequestHandlers();
    fetchPullRequestHead.mockRejectedValue(new Error('No git remote points at o/r.'));

    const result = await handlers.get('pr:open-worktree')!({}, '/ws', 'o/r', 7, 'github.com');

    expect(fetchPullRequestHead).toHaveBeenCalledWith('/ws', 'o/r', 7, 'github.com');
    expect(result).toEqual({ success: false, error: 'No git remote points at o/r.' });
  });
});
