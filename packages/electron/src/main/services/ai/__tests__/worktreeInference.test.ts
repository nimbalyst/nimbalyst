// @vitest-environment node

import fs from 'node:fs';
import os from 'node:os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../utils/logger', () => ({ logger: { main: { warn: vi.fn() } } }));

import { logger } from '../../../utils/logger';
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
    /**
     * REFERENCE, not under test: the body of inferWorktreePathFromCommand at
     * 78943bc81, before #2315. It reads a name without checking that the folder
     * exists. No command may get a worse answer than this one gives.
     */
    function inferBefore2315(command: string, workspacePath: string, p: path.PlatformPath = path): string | null {
      if (!command || !workspacePath) return null;
      const normalizedWorkspace = p.normalize(workspacePath);
      const worktreePrefix = `${normalizedWorkspace}_worktrees${p.sep}`;
      const normalizedCommand = command.replace(/\\/g, p.sep);
      const idx = normalizedCommand.indexOf(worktreePrefix);
      if (idx === -1) return null;

      const after = normalizedCommand.slice(idx + worktreePrefix.length);
      const worktreeName = after.split(/[\s'"\r\n\\/]/)[0];
      if (!worktreeName || worktreeName.includes('..')) return null;

      const result = p.resolve(p.join(`${normalizedWorkspace}_worktrees`, worktreeName));
      if (!result.startsWith(worktreePrefix.slice(0, -1))) return null;
      return result;
    }

    function lookupError(code: string): Error {
      return Object.assign(new Error(`${code}: lookup failed`), { code });
    }

    /** A directory check that knows only `names`, and fails like fs.statSync for anything else. */
    function onlyExists(worktreesDir: string, names: string[], p: path.PlatformPath = path) {
      return vi.fn((candidate: string): boolean => {
        if (candidate === worktreesDir || names.some((name) => candidate === p.join(worktreesDir, name))) return true;
        throw lookupError('ENOENT');
      });
    }

    /** Runs one command and checks what must hold for all of them, then returns the folder's name. */
    function inferName(
      command: string,
      existing: string[],
      { infer = inferWorktreePathFromCommand, p = path, ws = workspace } = {},
    ): string | null {
      const dir = `${ws}_worktrees`;
      const isDirectory = onlyExists(dir, existing, p);
      const result = infer(command, ws, isDirectory);

      const before = inferBefore2315(command, ws, p);
      if (before && existing.some((name) => before === p.join(dir, name))) expect(result).toBe(before);

      const lookups = isDirectory.mock.calls.map(([candidate]) => candidate);
      expect(lookups.length).toBeLessThanOrEqual(2);
      expect(new Set(lookups).size).toBe(lookups.length);
      return result === null ? null : p.relative(dir, result);
    }

    const W = worktreesRoot;
    const at = (...parts: string[]) => [W, ...parts].join(path.sep);
    const heredoc = `cat <<'EOF'\ndon't stop\nEOF\n`;

    it.each([
      ['a semicolon', `cd ${at('task')}; npm test`],
      ['&& without a space', `cd ${at('task')}&& npm test`],
      ['a pipe', `ls ${at('task')}|wc -l`],
      ['a subshell', `(cd ${at('task')}) && npm test`],
      ['a redirect', `ls ${at('task')}>files.txt`],
      ['backticks', `echo \`ls ${at('task')}\``],
      ['a semicolon and the next command', `cd ${at('task')};ls`],
      ['a semicolon in a quoted script', `bash -lc "cd ${at('task')}; ls"`],
    ])('ends the worktree name at %s', (_, command) => {
      expect(inferBefore2315(command, workspace)).not.toBe(at('task'));
      expect(inferName(command, ['task'])).toBe('task');
    });

    it.each<[string, string, string[], string]>([
      ['an operator after a space', `cd ${at('task')} && npm test`, ['task'], 'task'],
      ['a command that then fails', `cd ${at('task')} && false`, ['task'], 'task'],
      ['a double-quoted path', `cd "${at('task')}"`, ['task'], 'task'],
      ['a single-quoted path to a file', `cat '${at('task', 'src', 'a.ts')}'`, ['task'], 'task'],
      ['escaped quotes in a script', `bash -lc "cd \\"${at('task')}\\" && pwd"`, ['task'], 'task'],
      ['a quoted operator', `cd '${at('task;notes')}'`, ['task', 'task;notes'], 'task;notes'],
      ['an ANSI-C quoted operator', `cd $'${at('topic;notes')}'`, ['topic;notes'], 'topic;notes'],
      ['a quoted operator after a heredoc', `${heredoc}cd '${at('task;notes')}'; ls`, ['task', 'task;notes'], 'task;notes'],
      ['a quoted option', `git "--git-dir=${at('a;b', '.git')}" status`, ['a;b'], 'a;b'],
      ['a quoted option, then a failure', `git "--git-dir=${at('a;b', '.git')}" status; false`, ['a;b'], 'a;b'],
      ['a quoted option next to a shorter sibling', `git "--git-dir=${at('a;b', '.git')}" status`, ['a', 'a;b'], 'a;b'],
      ['a name that starts with an operator', `git "--git-dir=${at('(topic)', '.git')}" status`, ['(topic)'], '(topic)'],
      ['a name that ends in )', `git "--git-dir=${at('task)', '.git')}" status`, ['task)'], 'task)'],
      ['a name that ends in >', `git "--git-dir=${at('task>', '.git')}" status`, ['task>'], 'task>'],
      ['a name with a pipe', `git "--git-dir=${at('task|x', '.git')}" status`, ['task|x'], 'task|x'],
      ['an operator that is part of an existing folder', `bash -lc "cd ${at('task;ls')}"`, ['task', 'task;ls'], 'task;ls'],
      // Wrong for the shell, and the same as before #2315.
      ['a name containing a space', `cd "${at('my task')}"`, ['my', 'my task'], 'my'],
      ['the first of two mentions', `echo "see ${at('other')}" && cd ${at('task')}`, ['other', 'task'], 'other'],
      ['a mention in a heredoc', `cat <<EOF\n${at('other')}\nEOF\ncd ${at('task')}`, ['other', 'task'], 'other'],
      ['a mention in a comment', `# ${at('other')}\ncd ${at('task')}`, ['other', 'task'], 'other'],
      ['a path that leaves the worktree', `cd ${at('task', '..', 'other')}`, ['task', 'other'], 'task'],
      ['a prefix inside a longer path', `ls /backup${at('task')}`, ['task'], 'task'],
      ['a command substitution in the name', `cd ${at('task$(printf')} x)`, ['task$', 'task$(printf'], 'task$(printf'],
    ])('keeps the answer from before #2315 for %s', (_, command, existing, name) => {
      expect(inferBefore2315(command, workspace)).toBe(at(name));
      expect(inferName(command, existing)).toBe(name);
    });

    // On Windows a backslash is a separator in the path itself.
    it.skipIf(path.sep === '\\')('keeps the answer from before #2315 for a backslash-escaped name', () => {
      for (const [command, name] of [[`cd ${W}/task\\;notes`, 'task'], [`cd ${W}/my\\ task`, 'my']]) {
        expect(inferBefore2315(command, workspace)).toBe(at(name));
        expect(inferName(command, [name, 'task;notes', 'my task'])).toBe(name);
      }
    });

    it.each<[string, string, string[]]>([
      ['only a shorter folder exists for a quoted name', `cd '${at('task;notes')}' || true`, ['task']],
      ['a quoted name is only about to be created', `git worktree add '${at('task;notes')}' -b notes`, ['task']],
      ['the worktree is only about to be created', `git worktree add ${at('new')} -b x`, []],
      ['the worktrees folder itself is named', `ls ${at('.')}`, ['task']],
      ['the worktrees folder itself comes before an operator', `ls ${at('.;ls')}`, ['task']],
      ['the path leaves the worktrees folder', `cd ${at('..', 'other')}`, ['other']],
      ['no name follows', `ls ${at('')}`, ['task']],
      ['an operator follows the worktrees folder', `ls ${at('')}; ls`, ['task']],
      ['an existing folder is only the start of the name', `cd ${at('task-2')}; ls`, ['task']],
      // Stated limits: a quote touches the path, so its operator is not cut off.
      ['a script\'s closing quote ends the name', `bash -lc "cd ${at('task;ls')}"`, ['task']],
      ['an empty double quote comes before the path', `cd ""${at('task')}; echo "done"`, ['task']],
      ['an empty single quote comes before the path', `cd ''${at('task')}; echo 'done'`, ['task']],
    ])('answers nothing when %s', (_, command, existing) => {
      expect(inferName(command, existing)).toBeNull();
    });

    it('finds a created worktree once its folder exists', () => {
      expect(inferName(`git worktree add '${at('task;notes')}' -b notes`, ['task', 'task;notes'])).toBe('task;notes');
      expect(inferName(`git worktree add ${at('new')} -b x`, ['new'])).toBe('new');
    });

    // The one kind of new wrong answer: before #2315 this named a folder that does not exist.
    it('can name a shorter sibling when a quoted name has an operator and then a space', () => {
      const command = `git "--work-tree=${at('a;b c')}" status`;
      expect(inferBefore2315(command, workspace)).toBe(at('a;b'));
      expect(inferName(command, ['a', 'a;b c'])).toBe('a');
    });

    it('answers nothing, without a lookup, for a command that names no worktree', () => {
      const isDirectory = vi.fn(() => true);
      expect(inferWorktreePathFromCommand('npm run build', workspace, isDirectory)).toBeNull();
      expect(isDirectory).not.toHaveBeenCalled();
    });

    it('never changes an existing folder found before #2315, however the path is written', () => {
      const names = ['task', 'a;b', 'task)', '(topic)', 'x|y', 'a&b', 'a<b', 'a>b', 'a`b', 'a^&b', 'my task', '.', 'task;'];
      const befores = ['cd ', 'cd "', "cd '", "cd $'", 'cd ""', '(cd ', 'x `ls ', 'git "--git-dir=', 'git --git-dir=', '# ', heredoc];
      const afters = ['', '; ls', ';ls', '&& ls', '|wc', ')', '>f', '`', '"', "'", '\\"', `${path.sep}.git" status`, `${path.sep}.git; false`, ' c"'];
      const existing = [[], ['task'], ['a'], ['a', 'a;b'], names.filter((name) => name !== '.')];
      let preserved = 0;
      for (const name of names) for (const before of befores) for (const after of afters) for (const folders of existing) {
        const command = `${before}${at(name)}${after}`;
        // inferName asserts the equality; this only shows that the cases reach it.
        const result = inferName(command, folders);
        if (result !== null) expect(folders).toContain(result);
        const main = inferBefore2315(command, workspace);
        if (main && folders.some((folder) => main === at(folder))) preserved++;
      }
      expect(preserved).toBeGreaterThan(1000);
    });

    describe('with Windows paths', () => {
      afterEach(() => {
        vi.doUnmock('path');
        vi.resetModules();
      });

      it.each<[string, string[], string]>([
        ['cd C:\\p\\app_worktrees\\task & dir', ['task'], 'task'],
        ['cd C:\\p\\app_worktrees\\task& dir', ['task'], 'task'],
        ['git "--git-dir=C:\\p\\app_worktrees\\topic(1)\\.git" status', ['topic(1)'], 'topic(1)'],
        ['git "--git-dir=C:\\p\\app_worktrees\\a&b\\.git" status', ['a&b'], 'a&b'],
        ['git "--git-dir=C:\\p\\app_worktrees\\a^&b\\.git" status', ['a^&b'], 'a^&b'],
      ])('reads %s', async (command, existing, name) => {
        vi.resetModules();
        vi.doMock('path', () => ({ ...path.win32, default: path.win32 }));
        const { inferWorktreePathFromCommand: infer } = await import('../worktreeInference');
        expect(inferName(command, existing, { infer, p: path.win32, ws: 'C:\\p\\app' })).toBe(name);
      });
    });

    describe('when the lookup itself fails', () => {
      beforeEach(() => vi.mocked(logger.main.warn).mockClear());

      it('gives the answer from before #2315 and logs once', () => {
        const isDirectory = vi.fn((): boolean => { throw lookupError('EACCES'); });
        const command = `cd ${at('task')}; ls`;
        expect(inferWorktreePathFromCommand(command, workspace, isDirectory)).toBe(inferBefore2315(command, workspace));
        expect(isDirectory).toHaveBeenCalledOnce();
        expect(logger.main.warn).toHaveBeenCalledOnce();
      });

      it('treats the shortened name as not there', () => {
        const isDirectory = vi.fn((candidate: string): boolean => {
          throw lookupError(candidate === at('task') ? 'EACCES' : 'ENOENT');
        });
        expect(inferWorktreePathFromCommand(`cd ${at('task')}; ls`, workspace, isDirectory)).toBeNull();
        expect(isDirectory).toHaveBeenCalledTimes(2);
      });
    });

    describe('with real folders', () => {
      let root: string;
      let app: string;
      let worktrees: string;
      beforeEach(() => {
        vi.mocked(logger.main.warn).mockClear();
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-worktree-inference-'));
        app = path.join(root, 'app');
        worktrees = `${app}_worktrees`;
      });
      afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

      it('finds a worktree only once its folder exists', () => {
        const task = path.join(worktrees, 'task');
        const command = `cd ${task}; ls`;
        expect(inferWorktreePathFromCommand(command, app)).toBeNull();
        fs.mkdirSync(task, { recursive: true });
        expect(inferWorktreePathFromCommand(command, app)).toBe(task);

        const operator = path.join(worktrees, 'a;b');
        fs.mkdirSync(operator);
        expect(inferWorktreePathFromCommand(`git "--git-dir=${path.join(operator, '.git')}" status`, app)).toBe(operator);
      });

      it('ignores a file and follows a link to a folder by its own path', () => {
        fs.mkdirSync(worktrees);
        fs.writeFileSync(path.join(worktrees, 'notes'), '');
        fs.mkdirSync(path.join(root, 'elsewhere'));
        const linked = path.join(worktrees, 'linked');
        fs.symlinkSync(path.join(root, 'elsewhere'), linked, 'junction');
        expect(inferWorktreePathFromCommand(`cat ${path.join(worktrees, 'notes')}`, app)).toBeNull();
        expect(inferWorktreePathFromCommand(`cd ${linked}; ls`, app)).toBe(linked);
      });

      it('answers nothing when the worktrees folder is a file', () => {
        fs.writeFileSync(worktrees, '');
        expect(inferWorktreePathFromCommand(`cd ${path.join(worktrees, 'task')}; ls`, app)).toBeNull();
        expect(logger.main.warn).not.toHaveBeenCalled();
      });
    });
  });
});
