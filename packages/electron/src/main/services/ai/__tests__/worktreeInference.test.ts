// @vitest-environment node

import fs from 'node:fs';
import os from 'node:os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
    const W = worktreesRoot;
    const inferName = (command: string, existing: string[]): string | null => {
      const result = inferWorktreePathFromCommand(command, workspace, existing);
      return result === null ? null : path.relative(W, result);
    };

    it.each([
      ['&&', `cd ${W}/task && npm test`],
      ['a semicolon', `cd ${W}/task; npm test`],
      ['&& without a space', `cd ${W}/task&& npm test`],
      ['a pipe', `ls ${W}/task|wc -l`],
      ['a subshell', `(cd ${W}/task) && npm test`],
      ['a redirect', `ls ${W}/task>files.txt`],
      ['backticks', `echo \`ls ${W}/task\``],
      ['a quoted script', `bash -lc "cd ${W}/task; npm test"`],
      ['a quoted script with spaces around the operator', `bash -lc 'cd ${W}/task && npm test'`],
      ['an earlier quoted argument', `echo "x">${W}/task; echo "y"`],
      ['an earlier quoted part of the same word', `P="$A":${W}/task; echo "y"`],
      ['an unclosed quote', `cd "${W}/task; npm test`],
      ['an empty quoted part before the path', `cd ""${W}/task; echo "done"`],
      ['an empty single-quoted part before the path', `cd ''${W}/task; echo 'done'`],
      ['an apostrophe in a comment', `# don't stop\ncd ${W}/task; echo 'done'`],
      ['a newline escape in an ANSI-C quoted script', `bash -c $'cd ${W}/task\\nls'`],
      ['quoted JSON', `run '{"cwd":"${W}/task","args":";"}'`],
      ['a quoted script with an earlier empty quoted part', `bash -lc "cd ''${W}/task; echo 'done'"`],
      ['an apostrophe in a heredoc', `cat <<'EOF'\ndon't stop\nEOF\ncd ''${W}/task; echo 'done'`],
      ['a repeated reference', `cd ${W}/task && git -C ${W}/task status`],
      ['a mention of a directory that does not exist', `echo ${W}/typo && cd ${W}/task`],
    ])('finds an existing worktree next to %s', (_, command) => {
      expect(inferName(command, ['task'])).toBe('task');
    });

    it.each([
      ['a double-quoted semicolon', 'topic;notes', `cd "${W}/topic;notes"; npm test`],
      ['single-quoted parentheses', 'topic(1)', `cd '${W}/topic(1)' && npm test`],
      ['a quoted ampersand and pipe', 'a&b|c', `ls "${W}/a&b|c/src"`],
      ['a quoted space', 'my topic', `cd "${W}/my topic" && npm test`],
      ['a quoted option value', 'topic;notes', `run "--cwd=${W}/topic;notes" now`],
      ['a quoted path inside a quoted script', 'topic;notes', `bash -lc 'cd "${W}/topic;notes" && ls'`],
      ['an escaped quote inside a quoted script', 'topic;notes', `bash -lc "cd \\"${W}/topic;notes\\" && ls"`],
      ['an ANSI-C quoted semicolon', 'topic;notes', `cd $'${W}/topic;notes'`],
      ['a quoted semicolon inside a quoted substitution', 'topic;notes', `echo "$(ls "${W}/topic;notes")"`],
      ['a quoted semicolon after a comment with an apostrophe', 'topic;notes', `# don't stop\ncd '${W}/topic;notes'; ls`],
      ['a quoted semicolon after a heredoc with an apostrophe', 'task;notes', `cat <<'EOF'\ndon't stop\nEOF\ncd '${W}/task;notes'; ls`],
    ])('keeps %s in the worktree name', (_, name, command) => {
      expect(inferName(command, [name])).toBe(name);
    });

    // On Windows a backslash is a path separator, not an escape.
    it.skipIf(path.sep === '\\')('accepts backslash escapes in the name and before the path', () => {
      expect(inferName(`cd ${W}/my\\ topic\\;notes; npm test`, ['my topic;notes'])).toBe('my topic;notes');
      expect(inferName(`echo \\"${W}/task; echo "done"`, ['task'])).toBe('task');
    });

    it.each([
      ['two existing names both fit', ['task', 'task;notes'], `cat <<'EOF'\ndon't stop\nEOF\ncd '${W}/task;notes'; ls`],
      ['two worktrees are named', ['wt-a', 'wt-b'], `diff ${W}/wt-a/f ${W}/wt-b/f`],
      ['the worktree does not exist', ['task'], `cd ${W}/nonexistent; ls`],
      ['an existing name is only a prefix', ['task'], `cd ${W}/task-2; ls`],
      ['quotes are concatenated inside the name', ['topic;notes'], `cd ${W}/"topic;""notes"`],
      ['the name has an ANSI-C hex escape', ['topic;notes'], `cd $'${W}/topic\\x3bnotes'`],
      ['the path traverses out of the namespace', ['task'], `cat ${W}/../secret`],
      ['no worktree path is present', ['task'], 'npm run build'],
    ])('declines when %s', (_, existing, command) => {
      expect(inferName(command, existing)).toBeNull();
    });

    describe('with Windows paths', () => {
      afterEach(() => {
        vi.doUnmock('path');
        vi.resetModules();
      });

      it.each([
        ['forward slashes', 'cd C:/projects/app_worktrees/task; ls', 'task'],
        ['backslashes and a subfolder', 'type C:\\projects\\app_worktrees\\task\\a.txt', 'task'],
        ['a quoted operator', 'cd "C:\\projects\\app_worktrees\\topic;notes"; ls', 'topic;notes'],
      ])('finds the worktree with %s', async (_, command, name) => {
        vi.resetModules();
        vi.doMock('path', () => ({ ...path.win32, default: path.win32 }));
        const windows = await import('../worktreeInference');
        expect(windows.inferWorktreePathFromCommand(command, 'C:\\projects\\app', [name]))
          .toBe(`C:\\projects\\app_worktrees\\${name}`);
      });
    });

    describe('reading the worktrees folder', () => {
      const roots: string[] = [];
      afterEach(() => {
        vi.restoreAllMocks();
        for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
      });

      /** A workspace path, and a function that adds entries to its worktrees folder. */
      function realWorkspace() {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-worktree-inference-'));
        roots.push(root);
        const app = path.join(root, 'app');
        return { app, worktrees: `${app}_worktrees` };
      }

      it('finds a directory only once it exists', () => {
        const { app, worktrees } = realWorkspace();
        const command = `cd ${worktrees}/task && ls`;
        expect(inferWorktreePathFromCommand(command, app)).toBeNull();

        fs.mkdirSync(worktrees);
        expect(inferWorktreePathFromCommand(command, app)).toBeNull();

        fs.mkdirSync(path.join(worktrees, 'task'));
        expect(inferWorktreePathFromCommand(command, app)).toBe(path.join(worktrees, 'task'));

        fs.mkdirSync(path.join(worktrees, 'task;notes'));
        expect(inferWorktreePathFromCommand(`cd '${worktrees}/task;notes'`, app)).toBeNull();
      });

      it('ignores files and accepts a linked directory', () => {
        const { app, worktrees } = realWorkspace();
        fs.mkdirSync(worktrees);
        fs.writeFileSync(path.join(worktrees, 'notes'), '');
        const target = path.join(path.dirname(app), 'elsewhere');
        fs.mkdirSync(target);
        fs.symlinkSync(target, path.join(worktrees, 'linked'), 'junction');
        expect(inferWorktreePathFromCommand(`cat ${worktrees}/notes`, app)).toBeNull();
        expect(inferWorktreePathFromCommand(`cd ${worktrees}/linked`, app)).toBe(path.join(worktrees, 'linked'));
      });

      it('reads no folder for a command without the worktrees path', () => {
        const readdir = vi.spyOn(fs, 'readdirSync');
        inferWorktreePathFromCommand('npm run build', realWorkspace().app);
        expect(readdir).not.toHaveBeenCalled();
      });
    });
  });
});
