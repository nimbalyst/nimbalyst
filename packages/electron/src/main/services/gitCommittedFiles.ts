import { createGit, type GitEnv } from './gitClient';
import { sanitizeGitRepositoryEnv } from './gitRepositoryEnv';

/**
 * The repository-relative paths a commit changed, read from git rather than
 * from the file list the caller proposed (#1986). The proposal list can carry
 * duplicates, ignored files, or files that had no changes, so its length is
 * not the number of files committed.
 *
 * Compares the commit's tree with its parent's by hash. HEAD is never read:
 * another session in the same checkout may have committed after this one.
 * `--root` makes a repository's first commit list every file it added.
 * `-M` counts a rename as one file under its new name, as `git show --stat`
 * does, rather than as a deletion plus an addition.
 * Commits made by the commit proposal path are never merges, so a merge's
 * combined diff is not handled here.
 */
export async function listCommittedFiles(repoPath: string, commitHash: string, env?: GitEnv): Promise<string[]> {
  if (!repoPath) throw new Error('repoPath is required');
  if (!/^[0-9a-f]{4,64}$/i.test(commitHash)) throw new Error(`Not a commit hash: ${commitHash}`);
  const git = createGit(repoPath, {}, sanitizeGitRepositoryEnv(env ?? process.env) as GitEnv);
  const output = await git.raw(['diff-tree', '--root', '--no-commit-id', '-r', '--name-only', '-M', '-z', commitHash]);
  return output.split('\0').filter(Boolean);
}
