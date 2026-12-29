import { createGit } from './gitClient';
import { remoteNameForRepo } from './GitStatusService';

/**
 * Fetch a pull request's head into a new local branch.
 *
 * The fetch goes to the remote whose URL points at the pull request's
 * repository, so a fork with an `upstream` remote fetches the right pull
 * request. Rejects without fetching when no single remote matches.
 *
 * Args:
 *     workspacePath::string: The repository to fetch into.
 *     repo::string: The pull request's `owner/repo` slug.
 *     number::number: The pull request number.
 *     host::string: The host of the remote selected in the pull request panel.
 *
 * Returns:
 *     Promise<string>: The new branch name, `pr-<number>` or `pr-<number>-<n>`.
 */
export async function fetchPullRequestHead(
  workspacePath: string,
  repo: string,
  number: number,
  host?: string,
): Promise<string> {
  const git = createGit(workspacePath);
  const local = await git.branchLocal();
  let candidate = `pr-${number}`;
  let suffix = 2;
  while (local.all.includes(candidate)) {
    candidate = `pr-${number}-${suffix}`;
    suffix += 1;
  }
  const remoteName = remoteNameForRepo(await git.getRemotes(true), repo, host);
  await git.fetch(remoteName, `pull/${number}/head:${candidate}`);
  return candidate;
}
