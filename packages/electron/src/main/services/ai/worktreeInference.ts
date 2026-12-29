import fs from 'node:fs';
import path from 'path';

/**
 * Infer a session worktree path from a file path an agent touched.
 *
 * This is the safety gate that lets a session ADOPT a worktree it created
 * mid-run (so diffs, local-history baselines, and file watchers follow it).
 * A path observed in model output is only trusted when it lives under the
 * session's own `<workspace>_worktrees/<name>` namespace: absolute escapes,
 * `..` traversal, and other projects' worktrees are all rejected, and the
 * resolved worktree can never leave that namespace. Adoption therefore cannot
 * be steered outside the current project, and the parent-project permission
 * boundary (via resolveProjectPath) is preserved.
 *
 * Returns the worktree root, or null when the path is not a trusted worktree.
 */
export function inferWorktreePathFromFilePath(
  workspacePath: string,
  filePath: string
): string | null {
  if (!workspacePath || !filePath) return null;
  const normalizedWorkspace = path.normalize(workspacePath);
  const normalizedFile = path.normalize(filePath);
  const worktreePrefix = `${normalizedWorkspace}_worktrees${path.sep}`;
  if (!normalizedFile.startsWith(worktreePrefix)) return null;

  const remainder = normalizedFile.slice(worktreePrefix.length);
  const worktreeName = remainder.split(path.sep)[0];
  if (!worktreeName || worktreeName.includes('..')) return null;

  const worktreePath = path.resolve(path.join(`${normalizedWorkspace}_worktrees`, worktreeName));
  if (!worktreePath.startsWith(worktreePrefix.slice(0, -1))) return null;
  return worktreePath;
}

/** What can follow a worktree name: whitespace, a quote, a shell operator or a slash. */
const NAME_BOUNDARY = /[\s'"`;&|()<>\\/]/;
/** Characters a POSIX shell command may write with a backslash before them. */
const POSIX_ESCAPABLE = /[\s'"`;&|()<>\\$#*?[\]{}!~]/;

function isDirectoryLink(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** Names of the directories, and links to directories, in the worktrees folder. */
function listExistingWorktreeNames(worktreesDir: string): string[] {
  try {
    return fs
      .readdirSync(worktreesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory()
        || (entry.isSymbolicLink() && isDirectoryLink(path.join(worktreesDir, entry.name))))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * How much of `after` spells `name` from its start, or -1 when it does not.
 *
 * A POSIX backslash escape (`my\ topic\;notes`) counts as the character it
 * escapes, but never before a letter: `\n` in `$'...'` is not an `n`.
 */
function matchNamePrefix(after: string, name: string, allowPosixEscape: boolean): number {
  let end = 0;
  for (const char of name.split('')) {
    if (allowPosixEscape && after[end] === '\\' && after[end + 1] === char && POSIX_ESCAPABLE.test(char)) {
      end += 2;
    } else if (after[end] === char) {
      end += 1;
    } else {
      return -1;
    }
  }
  return end;
}

/**
 * Infer a session worktree path from a shell command an agent ran (e.g. a
 * `cd .../<workspace>_worktrees/<name>` or a path argument). Same trust gate
 * as {@link inferWorktreePathFromFilePath}: only the session's own worktree
 * namespace is honored and the result can never escape it.
 *
 * The command is not parsed. Where a name ends depends on shell quoting,
 * escapes, heredocs and nested scripts, so the text after the worktrees folder
 * is compared with the directories that exist there (#2309). The answer is null
 * unless exactly one of them fits, because the caller stores it as the
 * session's root. A command that creates a worktree is therefore inferred only
 * after it has run.
 *
 * `existingWorktreeNames` replaces reading the folder.
 */
export function inferWorktreePathFromCommand(
  command: string | undefined,
  workspacePath: string,
  existingWorktreeNames?: Iterable<string>,
): string | null {
  if (!command || !workspacePath) return null;
  const worktreesDir = `${path.normalize(workspacePath)}_worktrees`;
  const worktreePrefix = `${worktreesDir}${path.sep}`;

  // Windows accepts either slash. On POSIX a backslash is an escape, not a separator.
  const text = path.sep === '\\' ? command.replace(/\//g, '\\') : command;
  let idx = text.indexOf(worktreePrefix);
  if (idx === -1) return null;

  const names = [...(existingWorktreeNames ?? listExistingWorktreeNames(worktreesDir))]
    .filter((name) => name && !name.includes('..') && !/[\\/]/.test(name));
  const matched = new Set<string>();
  while (idx !== -1 && names.length > 0) {
    const after = text.slice(idx + worktreePrefix.length);
    for (const name of names) {
      const end = matchNamePrefix(after, name, path.sep === '/');
      if (end !== -1 && (end === after.length || NAME_BOUNDARY.test(after[end]))) matched.add(name);
    }
    idx = text.indexOf(worktreePrefix, idx + worktreePrefix.length);
  }
  if (matched.size !== 1) return null;

  const [worktreeName] = matched;
  const result = path.resolve(path.join(worktreesDir, worktreeName));
  return result.startsWith(worktreePrefix) ? result : null;
}
