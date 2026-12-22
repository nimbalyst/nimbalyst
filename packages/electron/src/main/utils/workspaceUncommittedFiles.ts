import path from 'path';
import { getCachedUncommittedFiles } from './gitUncommittedFiles';
import { listRepoScanPaths } from '../services/workspaceRepos';

/**
 * Uncommitted files across every repository a workspace spans.
 *
 * The session list counts each session's uncommitted edits, and the kanban
 * moves a session to review while that count is above zero. The count used to
 * read `git status` at the primary root only. A workspace whose root is not a
 * repo, but which has repos attached, therefore showed every session as
 * committed no matter what was waiting in the attached repos.
 *
 * Paths from the primary root's own repo stay relative to it, exactly as
 * before, so a single-repo workspace sees no change. Paths from any other repo
 * are returned absolute, because a relative path cannot say which repo it
 * belongs to. Session file rows are stored absolute, so the session lookup
 * matches those directly.
 *
 * A repo whose `git status` fails or times out is logged and skipped, so one
 * hung checkout does not zero the counts for the others. When every read
 * fails, the first error is thrown so callers keep their existing fallback.
 */
export async function collectUncommittedFilesAcrossRepos(
    workspacePath: string,
    scanPaths: string[],
    readRepo: (repoPath: string) => Promise<Set<string>> = getCachedUncommittedFiles,
    warn: (message: string, error: unknown) => void = console.warn,
): Promise<Set<string>> {
    const otherRepos = scanPaths.filter(repoPath => repoPath !== workspacePath);
    const targets = [workspacePath, ...otherRepos];

    const results = await Promise.allSettled(targets.map(repoPath => readRepo(repoPath)));

    const files = new Set<string>();
    let firstError: unknown;
    let anySucceeded = false;
    results.forEach((result, index) => {
        const repoPath = targets[index];
        if (result.status === 'rejected') {
            firstError ??= result.reason;
            warn(`[workspaceUncommittedFiles] git status failed for ${repoPath}`, result.reason);
            return;
        }
        anySucceeded = true;
        for (const file of result.value) {
            files.add(index === 0 ? file : path.join(repoPath, file));
        }
    });

    if (!anySucceeded && firstError !== undefined) {
        throw firstError;
    }
    return files;
}

/** {@link collectUncommittedFilesAcrossRepos} over the workspace's roots and attached repos. */
export function getWorkspaceUncommittedFiles(workspacePath: string): Promise<Set<string>> {
    return collectUncommittedFilesAcrossRepos(workspacePath, listRepoScanPaths(workspacePath));
}
