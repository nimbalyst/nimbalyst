import { createGit } from './gitClient';
import { remoteNameForRepo } from './GitStatusService';

/**
 * Fetch a pull request's head into a new local branch.
 *
 * The fetch goes to the remote the pull request panel selected, or without a
 * selection to the one whose URL points at the pull request's repository, so a
 * fork with an `upstream` remote fetches the right pull request. Rejects with
 * PullRequestRemoteError, without fetching, when `remoteNameForRepo` does.
 *
 * Args:
 *     workspacePath::string: The repository to fetch into.
 *     repo::string: The pull request's `owner/repo` slug.
 *     number::number: The pull request number.
 *     selectedRemoteName::string: The git remote selected in the pull request panel.
 *
 * Returns:
 *     Promise<string>: The new branch name, `pr-<number>` or `pr-<number>-<n>`.
 */
export async function fetchPullRequestHead(
  workspacePath: string,
  repo: string,
  number: number,
  selectedRemoteName?: string,
): Promise<string> {
  const git = createGit(workspacePath);
  const local = await git.branchLocal();
  let candidate = `pr-${number}`;
  let suffix = 2;
  while (local.all.includes(candidate)) {
    candidate = `pr-${number}-${suffix}`;
    suffix += 1;
  }
  const remoteName = remoteNameForRepo(await git.getRemotes(true), repo, selectedRemoteName);
  await git.fetch(remoteName, `pull/${number}/head:${candidate}`);
  return candidate;
}
