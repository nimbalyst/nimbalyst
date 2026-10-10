/**
 * RendererPullRequestService - Renderer-side facade for the PR review panel
 * IPC channels registered in `PullRequestHandlers`.
 *
 * Thin wrappers over `window.electronAPI.pr*` that unwrap the `IPCResponse`
 * envelope and throw on failure, so React components can `await` and
 * `try/catch` without inspecting the boolean `success` flag everywhere.
 */

import type {
  PullRequestRow as MainPullRequestRow,
  PullRequestFileRow as MainPullRequestFileRow,
  PullRequestCommitRow as MainPullRequestCommitRow,
  PullRequestCheckRow as MainPullRequestCheckRow,
  Reviewer as MainPullRequestReviewer,
} from '../../main/services/PullRequestsStore';
import type {
  TimelineEntry as MainPullRequestTimelineEntry,
  ListFilters as MainPullRequestListFilters,
  MergeMethod as MainMergeMethod,
  ReviewThread as MainReviewThread,
  ReviewThreadsResult as MainReviewThreadsResult,
} from '../../main/services/GhApiService';
import type { PrPermissions as MainPrPermissions } from '../../main/services/prPermissions';

export type PullRequestRow = MainPullRequestRow;
export type PullRequestFileRow = MainPullRequestFileRow;
export type PullRequestCommitRow = MainPullRequestCommitRow;
export type PullRequestCheckRow = MainPullRequestCheckRow;
export type PullRequestReviewer = MainPullRequestReviewer;
export type PullRequestTimelineEntry = MainPullRequestTimelineEntry;
export type PullRequestListFilters = MainPullRequestListFilters;
export type MergeMethod = MainMergeMethod;
export type ReviewThread = MainReviewThread;
export type ReviewThreadsResult = MainReviewThreadsResult;

/** What the user may do on a PR, per `gh` access control. */
export type PullRequestPermissions = MainPrPermissions;

type PrRemote = { remote: string; host: string; remoteName: string };

function requireApi(): NonNullable<typeof window.electronAPI> {
  if (!window.electronAPI) {
    throw new Error('electronAPI not available');
  }
  return window.electronAPI;
}

function unwrap<T>(res: { success: boolean; error?: string; data?: T }, label: string): T {
  if (!res.success || res.data === undefined) {
    throw new Error(res.error || `${label} failed`);
  }
  return res.data;
}

export class RendererPullRequestService {
  /** The GitHub remote of `repoPath`, one of the workspace's repositories; the workspace root's when omitted */
  async detectRemote(workspacePath: string, repoPath?: string): Promise<PrRemote | null> {
    const res = await requireApi().prDetectRemote(workspacePath, repoPath);
    if (!res.success) {
      throw new Error(res.error || 'detectRemote failed');
    }
    return res.data ?? null;
  }

  async list(
    workspaceId: string,
    remote: string,
    filters?: PullRequestListFilters,
  ): Promise<PullRequestRow[]> {
    const res = await requireApi().prList(workspaceId, remote, filters);
    return unwrap(res, 'pr:list');
  }

  async get(workspaceId: string, remote: string, number: number): Promise<PullRequestRow> {
    const res = await requireApi().prGet(workspaceId, remote, number);
    return unwrap(res, 'pr:get');
  }

  async files(workspaceId: string, remote: string, number: number): Promise<PullRequestFileRow[]> {
    const res = await requireApi().prFiles(workspaceId, remote, number);
    return unwrap(res, 'pr:files');
  }

  async fileContents(
    workspaceId: string,
    remote: string,
    ref: string,
    path: string,
  ): Promise<string> {
    const res = await requireApi().prFileContents(workspaceId, remote, ref, path);
    const data = unwrap(res, 'pr:file-contents');
    return data.content;
  }

  async commits(
    workspaceId: string,
    remote: string,
    number: number,
  ): Promise<PullRequestCommitRow[]> {
    const res = await requireApi().prCommits(workspaceId, remote, number);
    return unwrap(res, 'pr:commits');
  }

  async checks(
    workspaceId: string,
    remote: string,
    number: number,
  ): Promise<PullRequestCheckRow[]> {
    const res = await requireApi().prChecks(workspaceId, remote, number);
    return unwrap(res, 'pr:checks');
  }

  async conversation(
    workspaceId: string,
    remote: string,
    number: number,
  ): Promise<PullRequestTimelineEntry[]> {
    const res = await requireApi().prConversation(workspaceId, remote, number);
    return unwrap(res, 'pr:conversation');
  }

  async refreshConversation(
    workspaceId: string,
    remote: string,
    number: number,
  ): Promise<PullRequestTimelineEntry[]> {
    const res = await requireApi().prConversationRefresh(workspaceId, remote, number);
    return unwrap(res, 'pr:conversation-refresh');
  }

  async refresh(workspaceId: string, remote: string, number?: number): Promise<number> {
    const res = await requireApi().prRefresh(workspaceId, remote, number);
    const data = unwrap(res, 'pr:refresh');
    return data.fetchedAt;
  }

  async reviewThreads(
    workspaceId: string,
    remote: string,
    number: number,
  ): Promise<ReviewThreadsResult> {
    const res = await requireApi().prReviewThreads(workspaceId, remote, number);
    return unwrap(res, 'pr:review-threads');
  }

  // ----- Review / merge actions + access control ------------

  async permissions(
    workspaceId: string,
    remote: string,
    number: number,
  ): Promise<PullRequestPermissions> {
    const res = await requireApi().prPermissions(workspaceId, remote, number);
    return unwrap(res, 'pr:permissions');
  }

  async approve(workspaceId: string, remote: string, number: number, body?: string): Promise<void> {
    const res = await requireApi().prApprove(workspaceId, remote, number, body);
    unwrap(res, 'pr:approve');
  }

  async comment(workspaceId: string, remote: string, number: number, body: string): Promise<void> {
    const res = await requireApi().prComment(workspaceId, remote, number, body);
    unwrap(res, 'pr:comment');
  }

  async merge(
    workspaceId: string,
    remote: string,
    number: number,
    method: MergeMethod,
    commitTitle?: string,
    commitMessage?: string,
  ): Promise<{ merged: boolean; sha: string | null }> {
    const res = await requireApi().prMerge(
      workspaceId,
      remote,
      number,
      method,
      commitTitle,
      commitMessage,
    );
    return unwrap(res, 'pr:merge');
  }

  // ----- Polling scheduler -----------------------

  async startPolling(workspacePath: string, workspaceId: string, remote: string): Promise<void> {
    const res = await requireApi().prStartPolling(workspacePath, workspaceId, remote);
    unwrap(res, 'pr:start-polling');
  }

  async stopPolling(workspacePath: string): Promise<void> {
    const res = await requireApi().prStopPolling(workspacePath);
    unwrap(res, 'pr:stop-polling');
  }

  async pollNow(workspacePath: string): Promise<void> {
    const res = await requireApi().prPollNow(workspacePath);
    unwrap(res, 'pr:poll-now');
  }

  /**
   * Fire-and-forget. The scheduler updates its foreground set when this is
   * sent and re-plans the cadence (60s foreground / 300s background).
   */
  setFocus(workspacePath: string, focused: boolean): void {
    requireApi().prFocus(workspacePath, focused);
  }

  onListUpdated(
    callback: (payload: { workspacePath: string; remote: string }) => void,
  ): () => void {
    return requireApi().onPrListUpdated(callback);
  }

  /**
   * Create (or reuse) a worktree bound to a PR and return it. A failure's
   * message is written for the user by the main process and safe to show.
   */
  async openWorktree(
    workspaceId: string,
    remote: string,
    number: number,
    remoteName?: string,
    repoPath?: string,
  ): Promise<{ id: string; name: string; path: string; branch: string }> {
    const res = await requireApi().prOpenWorktree(workspaceId, remote, number, remoteName, repoPath);
    return unwrap(res, 'pr:open-worktree');
  }

  /**
   * Get or create the PR's local overlay item, so a session started from the
   * panel has an item to link to. Resolves to the overlay's id.
   */
  async getOrCreateOverlay(
    workspacePath: string,
    input: { prUrl: string; title: string; status?: string; updates?: Record<string, unknown> },
  ): Promise<{ id: string; prUrl: string; created: boolean }> {
    const res = await requireApi().invoke('pr:overlay-get-or-create', workspacePath, input);
    return unwrap(res, 'pr:overlay-get-or-create');
  }

  /** Sessions the panel started for this PR before it kept overlays (NIM-7657). */
  async findReviewSessions(workspacePath: string, remote: string, number: number): Promise<string[]> {
    const res = await requireApi().invoke('pr:find-review-sessions', workspacePath, remote, number);
    return unwrap(res, 'pr:find-review-sessions');
  }

  // ----- Per-project gh account selection -------------------

  async listAccounts(): Promise<Array<{ login: string; host: string; active: boolean }>> {
    const res = await requireApi().prGhAccounts();
    return unwrap(res, 'pr:gh-accounts');
  }

  async getAccountConfig(
    workspacePath?: string,
  ): Promise<{ defaultAccount: string | null; override: string | null; effective: string | null }> {
    const res = await requireApi().prGetAccountConfig(workspacePath);
    return unwrap(res, 'pr:get-account-config');
  }

  async setDefaultAccount(login: string | null): Promise<void> {
    const res = await requireApi().prSetDefaultAccount(login);
    unwrap(res, 'pr:set-default-account');
  }

  async setAccountOverride(workspacePath: string, login: string | null): Promise<void> {
    const res = await requireApi().prSetAccountOverride(workspacePath, login);
    unwrap(res, 'pr:set-account-override');
  }
}

let instance: RendererPullRequestService | null = null;

export function getPullRequestService(): RendererPullRequestService {
  if (!instance) {
    instance = new RendererPullRequestService();
  }
  return instance;
}
