import fs from 'node:fs';
import path from 'path';
import { logger } from '../../utils/logger';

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

/** Shell operators that end a word without a space before them. */
const SHELL_OPERATOR = /[;&|()<>`]/;

function isExistingDirectory(target: string): boolean {
  return fs.statSync(target).isDirectory();
}

/** Whether a failed lookup shows that nothing is there, rather than that it could not be checked. */
function isNotThere(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Infer a session worktree path from a shell command an agent ran (e.g. a
 * `cd .../<workspace>_worktrees/<name>` or a path argument). Same trust gate
 * as {@link inferWorktreePathFromFilePath}: only the session's own worktree
 * namespace is honored, `..` is rejected, and the result can never escape it.
 *
 * The caller stores the answer as the session's root, so a folder that does
 * not exist is not returned; one the command creates is found after it has run.
 *
 * Shell syntax is deliberately not parsed. The name ends at whitespace, a
 * quote or a slash. If no such folder exists, the name is cut at its first
 * shell operator, since `cd <worktree>; ls` has no space before the semicolon
 * (#2309). It is not cut when a quote touches either end of it, because the
 * operator may then belong to the name.
 *
 * `isDirectory` answers or throws like `fs.statSync(path).isDirectory()`.
 */
export function inferWorktreePathFromCommand(
  command: string | undefined,
  workspacePath: string,
  isDirectory: (target: string) => boolean = isExistingDirectory,
): string | null {
  if (!command || !workspacePath) return null;
  const normalizedWorkspace = path.normalize(workspacePath);
  const worktreePrefix = `${normalizedWorkspace}_worktrees${path.sep}`;
  const normalizedCommand = command.replace(/\\/g, path.sep);
  const idx = normalizedCommand.indexOf(worktreePrefix);
  if (idx === -1) return null;

  const after = normalizedCommand.slice(idx + worktreePrefix.length);
  const worktreeName = after.split(/[\s'"\r\n\\/]/)[0];
  if (!worktreeName || worktreeName === '.' || worktreeName.includes('..')) return null;

  const result = path.resolve(path.join(`${normalizedWorkspace}_worktrees`, worktreeName));
  if (!result.startsWith(worktreePrefix.slice(0, -1))) return null;
  try {
    if (isDirectory(result)) return result;
  } catch (error) {
    if (!isNotThere(error)) {
      logger.main.warn('[worktreeInference] Could not check a worktree folder named in a command; using it unchecked', error);
      return result;
    }
  }

  const operatorAt = worktreeName.search(SHELL_OPERATOR);
  if (operatorAt === -1) return null;
  const touchesQuote = [normalizedCommand[idx - 1], after[worktreeName.length]]
    .some((char) => char === '"' || char === "'");
  const shortName = worktreeName.slice(0, operatorAt);
  if (touchesQuote || !shortName || shortName === '.') return null;

  const shortResult = path.resolve(path.join(`${normalizedWorkspace}_worktrees`, shortName));
  try {
    return isDirectory(shortResult) ? shortResult : null;
  } catch {
    return null;
  }
}
