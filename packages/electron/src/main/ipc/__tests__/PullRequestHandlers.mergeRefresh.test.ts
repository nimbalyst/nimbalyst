// @vitest-environment node
/**
 * Merging or approving a pull request on GitHub is the action. The re-fetch
 * that follows only refreshes the local cache, so its failure must not turn a
 * done merge or approval into an error the user sees.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { handlers, service, sent, applyPrMergeToTrackers, fetchPullRequestHead, createWorktree, logError } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  service: {
    mergePullRequest: vi.fn(),
    approvePullRequest: vi.fn(),
    getPullRequest: vi.fn(),
  },
  sent: [] as Array<{ channel: string; payload: unknown }>,
  applyPrMergeToTrackers: vi.fn(async () => undefined),
  fetchPullRequestHead: vi.fn(),
  createWorktree: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => sent.push({ channel, payload }) } }],
  },
  app: { getPath: () => '/tmp', on: vi.fn() },
}));
vi.mock('electron-log/main', () => {
  const scoped = () => ({ info: vi.fn(), warn: vi.fn(), error: logError, debug: vi.fn(), log: vi.fn() });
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
vi.mock('../../services/GitWorktreeService', () => ({ GitWorktreeService: class { createWorktree = createWorktree; } }));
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
import { PullRequestRemoteError } from '../../services/GitStatusService';
import { RendererPullRequestService } from '../../../renderer/services/RendererPullRequestService';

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
  const SAFE_SUMMARY = 'Could not open this pull request in a worktree. Check your git remote connection and logs for details.';
  const open = () => handlers.get('pr:open-worktree')!({}, '/ws', 'o/r', 7, 'upstream');

  beforeEach(() => {
    vi.clearAllMocks();
    handlers.clear();
    registerPullRequestHandlers();
    fetchPullRequestHead.mockResolvedValue('pr-7');
  });
  afterEach(() => vi.unstubAllGlobals());

  it('fetches from the remote the panel selected and returns the reason when that is refused', async () => {
    const refusal = 'Git remote "upstream" no longer points at o/r. Check your git remotes and try again.';
    fetchPullRequestHead.mockRejectedValue(new PullRequestRemoteError(refusal));

    expect(await open()).toEqual({ success: false, error: refusal });
    expect(fetchPullRequestHead).toHaveBeenCalledWith('/ws', 'o/r', 7, 'upstream');
  });

  it.each([
    ['a token in the query', 'https://example.invalid/o/r.git?access_token=SYNTHETIC_CREDENTIAL_MARKER'],
    ['a password', 'https://user:SYNTHETIC_CREDENTIAL_MARKER@example.invalid/o/r.git'],
  ])('keeps a remote address with %s out of the response and the log', async (_, url) => {
    fetchPullRequestHead.mockRejectedValue(new Error(`fatal: unable to access '${url}': 403`));

    expect(await open()).toEqual({ success: false, error: SAFE_SUMMARY });
    // The panel's toast shows the message this service throws.
    vi.stubGlobal('window', { electronAPI: {
      prOpenWorktree: (...args: unknown[]) => handlers.get('pr:open-worktree')!({}, ...args),
    } });
    await expect(new RendererPullRequestService().openWorktree('/ws', 'o/r', 7, 'upstream')).rejects.toThrow(new Error(SAFE_SUMMARY));
    expect(fetchPullRequestHead).toHaveBeenLastCalledWith('/ws', 'o/r', 7, 'upstream');
    const logged = JSON.stringify(logError.mock.calls);
    expect(logged).toContain('fatal: unable to access');
    expect(logged).not.toMatch(/SYNTHETIC_CREDENTIAL_MARKER|example\.invalid/);
  });

  it('does not return the message of a failure after the fetch', async () => {
    createWorktree.mockRejectedValue(new Error('internal detail'));

    expect(await open()).toEqual({ success: false, error: SAFE_SUMMARY });
    expect(createWorktree).toHaveBeenCalledOnce();
  });
});
