import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  inferWorktreePathFromCommand,
  inferWorktreePathFromFilePath,
} from '../worktreeInference';

// Portable across OSes: build paths with the platform separator so the
// `<workspace>_worktrees/<name>` convention matches how AIService normalizes.
const workspace = path.join(path.sep === '\\' ? 'C:\\' : '/', 'projects', 'app');
const worktreesRoot = `${workspace}_worktrees`;
const taskWorktree = path.join(worktreesRoot, 'task');

describe('worktreeInference', () => {
  describe('inferWorktreePathFromFilePath', () => {
    it('adopts a file under the session worktree namespace', () => {
      const file = path.join(taskWorktree, 'src', 'index.ts');
      expect(inferWorktreePathFromFilePath(workspace, file)).toBe(taskWorktree);
    });

    it('ignores files inside the parent workspace itself', () => {
      const file = path.join(workspace, 'src', 'index.ts');
      expect(inferWorktreePathFromFilePath(workspace, file)).toBeNull();
    });

    it('rejects .. traversal in the worktree name', () => {
      const file = path.join(worktreesRoot, '..', 'escape', 'index.ts');
      expect(inferWorktreePathFromFilePath(workspace, file)).toBeNull();
    });

    it('does not adopt another project\'s worktree', () => {
      const otherWorktree = path.join(
        `${path.join(path.dirname(workspace), 'other')}_worktrees`,
        'task',
        'index.ts'
      );
      expect(inferWorktreePathFromFilePath(workspace, otherWorktree)).toBeNull();
    });

    it('returns null for empty inputs', () => {
      expect(inferWorktreePathFromFilePath('', 'x')).toBeNull();
      expect(inferWorktreePathFromFilePath(workspace, '')).toBeNull();
    });
  });

  describe('inferWorktreePathFromCommand', () => {
    it('adopts a worktree referenced by a shell command', () => {
      const command = `cd ${taskWorktree} && npm test`;
      expect(inferWorktreePathFromCommand(command, workspace)).toBe(taskWorktree);
    });

    it.each([
      ['a semicolon', `cd ${taskWorktree}; npm test`],
      ['&& without a space', `cd ${taskWorktree}&& npm test`],
      ['a pipe', `ls ${taskWorktree}|wc -l`],
      ['a subshell', `(cd ${taskWorktree}) && npm test`],
      ['a redirect', `ls ${taskWorktree}>files.txt`],
      ['backticks', `echo \`ls ${taskWorktree}\``],
    ])('ends the worktree name at %s', (_, command) => {
      expect(inferWorktreePathFromCommand(command, workspace)).toBe(taskWorktree);
    });

    it.each([
      ['a double-quoted semicolon', 'topic;notes', (p: string) => `cd "${p}"; npm test`],
      ['single-quoted parentheses', 'topic(1)', (p: string) => `cd '${p}' && npm test`],
      ['a quoted ampersand and pipe', 'a&b|c', (p: string) => `ls "${path.join(p, 'src')}"`],
      ['a quoted space', 'my topic', (p: string) => `cd "${p}" && npm test`],
      ['a quoted option value', 'topic;notes', (p: string) => `run "--cwd=${p}" now`],
      ['a quoted path inside a quoted script', 'topic;notes', (p: string) => `bash -lc 'cd "${p}" && ls'`],
      ['an escaped quote inside a quoted script', 'topic;notes', (p: string) => `bash -lc "cd \\"${p}\\" && ls"`],
      ['an ANSI-C quoted semicolon', 'topic;notes', (p: string) => `cd $'${p}'`],
      ['a quoted semicolon inside a quoted substitution', 'topic;notes', (p: string) => `echo "$(ls "${p}")"`],
      ['a quoted semicolon after a comment with an apostrophe', 'topic;notes', (p: string) => `# don't stop\ncd '${p}'; ls`],
    ])('keeps %s in the worktree name', (_, name, command) => {
      const worktree = path.join(worktreesRoot, name);
      expect(inferWorktreePathFromCommand(command(worktree), workspace)).toBe(worktree);
    });

    // On Windows a backslash is a path separator, not an escape.
    it.skipIf(path.sep === '\\')('reads backslash escapes as the shell does', () => {
      const command = `cd ${worktreesRoot}/my\\ topic\\;notes; npm test`;
      expect(inferWorktreePathFromCommand(command, workspace)).toBe(`${worktreesRoot}/my topic;notes`);
      const escapedQuote = `echo \\"${taskWorktree}; echo "done"`;
      expect(inferWorktreePathFromCommand(escapedQuote, workspace)).toBe(taskWorktree);
    });

    it.each([
      ['a quoted script', `bash -lc "cd ${taskWorktree}; npm test"`],
      ['a quoted script with spaces around the operator', `bash -lc 'cd ${taskWorktree} && npm test'`],
      ['an earlier quoted argument', `echo "x">${taskWorktree}; echo "y"`],
      ['an earlier quoted part of the same word', `P="$A":${taskWorktree}; echo "y"`],
      ['an unclosed quote', `cd "${taskWorktree}; npm test`],
      ['an empty quoted part before the path', `cd ""${taskWorktree}; echo "done"`],
      ['an empty single-quoted part before the path', `cd ''${taskWorktree}; echo 'done'`],
      ['an apostrophe in a comment', `# don't stop\ncd ${taskWorktree}; echo 'done'`],
      ['a newline escape in an ANSI-C quoted script', `bash -c $'cd ${taskWorktree}\\nls'`],
      ['quoted JSON', `run '{"cwd":"${taskWorktree}","args":";"}'`],
      ['a quoted script with an earlier empty quoted part', `bash -lc "cd ''${taskWorktree}; echo 'done'"`],
    ])('does not read past the operator because of %s', (_, command) => {
      expect(inferWorktreePathFromCommand(command, workspace)).toBe(taskWorktree);
    });

    it('rejects .. traversal embedded in a command path', () => {
      const command = `cat ${path.join(worktreesRoot, '..', 'secret')}`;
      expect(inferWorktreePathFromCommand(command, workspace)).toBeNull();
    });

    it('returns null when no worktree path is present', () => {
      expect(inferWorktreePathFromCommand('npm run build', workspace)).toBeNull();
    });
  });
});
