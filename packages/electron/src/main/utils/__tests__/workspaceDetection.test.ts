import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Only the attached-folder lookup is faked; everything else in the store stays
 * real. Writing attachments through the real store would need a writable
 * electron-store on disk, which this file otherwise avoids.
 */
const attachedFoldersByWorkspace = new Map<string, string[]>();
vi.mock('../store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store')>()),
  getAttachedFolders: (workspacePath: string) => attachedFoldersByWorkspace.get(workspacePath) ?? [],
}));

import {
  resolveProjectPath,
  resolveProjectPathCandidates,
  resolveProjectIdentity,
  isWorktreePath,
  clearWorktreeIdentityCache,
  findNearestAncestor,
  findProjectRoot,
  getAdditionalDirectoriesForWorkspace,
} from '../workspaceDetection';

/**
 * Hand-construct the real on-disk structure git creates for a linked
 * worktree, without shelling out to `git worktree add` (keeps tests fast
 * and independent of a git binary on PATH). Mirrors the exact format
 * findProjectRoot's own tests already rely on (`.git` file with a
 * `gitdir: <path>` line) plus the worktree-registration side git also
 * writes: `<main>/.git/worktrees/<name>/gitdir` pointing back at the
 * worktree's `.git` file.
 */
function createLinkedWorktree(
  mainRepoPath: string,
  worktreePath: string,
  worktreeName: string,
): void {
  fs.mkdirSync(mainRepoPath, { recursive: true });
  fs.mkdirSync(path.join(mainRepoPath, '.git'), { recursive: true });
  const registrationDir = path.join(mainRepoPath, '.git', 'worktrees', worktreeName);
  fs.mkdirSync(registrationDir, { recursive: true });

  fs.mkdirSync(worktreePath, { recursive: true });
  fs.writeFileSync(path.join(worktreePath, '.git'), `gitdir: ${registrationDir}\n`);
  fs.writeFileSync(path.join(registrationDir, 'gitdir'), `${path.join(worktreePath, '.git')}\n`);
}

describe('resolveProjectPath', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-worktree-identity-'));
    clearWorktreeIdentityCache();
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    clearWorktreeIdentityCache();
  });

  it('returns the normalized path unchanged for a regular (non-worktree) project', () => {
    const projectPath = path.join(tmpRoot, 'project');
    fs.mkdirSync(path.join(projectPath, '.git'), { recursive: true });
    expect(resolveProjectPath(projectPath)).toBe(projectPath);
  });

  it('resolves a real linked worktree to its main repository root', () => {
    const mainRepo = path.join(tmpRoot, 'project');
    const worktree = path.join(tmpRoot, 'project_worktrees', 'swift-falcon');
    createLinkedWorktree(mainRepo, worktree, 'swift-falcon');

    expect(resolveProjectPath(worktree)).toBe(fs.realpathSync.native(mainRepo));
  });

  it('resolves a nested branch-style worktree name to the main repository root', () => {
    // Regression for branch names containing a slash (e.g. `feature/foo`),
    // which create nested worktree directories on disk.
    const mainRepo = path.join(tmpRoot, 'project');
    const worktree = path.join(tmpRoot, 'project_worktrees', 'feature', 'my-branch');
    createLinkedWorktree(mainRepo, worktree, 'feature-my-branch');

    expect(resolveProjectPath(worktree)).toBe(fs.realpathSync.native(mainRepo));
  });

  it('does NOT resolve a project that is literally named "..._worktrees" (has its own .git directory)', () => {
    // The old lexical matcher misidentified this; a real .git DIRECTORY
    // (not a linked-worktree .git FILE) means this is its own project.
    const literalProject = path.join(tmpRoot, 'my_app_worktrees', 'folder');
    fs.mkdirSync(path.join(literalProject, '.git'), { recursive: true });
    expect(resolveProjectPath(literalProject)).toBe(literalProject);
  });

  it('does not treat a git submodule as a worktree', () => {
    // Submodules also use a `.git` FILE, but pointing at `.git/modules/<name>`
    // -- a distinct trust boundary from a linked worktree, must not inherit
    // the superproject's trust.
    const superProject = path.join(tmpRoot, 'super');
    fs.mkdirSync(superProject, { recursive: true });
    const moduleDir = path.join(superProject, '.git', 'modules', 'lib');
    fs.mkdirSync(moduleDir, { recursive: true });
    const submodulePath = path.join(superProject, 'vendor', 'lib');
    fs.mkdirSync(submodulePath, { recursive: true });
    fs.writeFileSync(path.join(submodulePath, '.git'), `gitdir: ${moduleDir}\n`);

    expect(resolveProjectPath(submodulePath)).toBe(submodulePath);
  });

  it('fails closed (returns the input unchanged) for a forged .git file pointing at another project\'s worktree registration', () => {
    // SECURITY: an attacker-controlled directory claims to be a worktree of
    // a real, trusted project by pointing its .git file at that project's
    // real worktrees/<name> registration -- but that registration's own
    // back-pointer does not point back at the attacker's directory, so this
    // must NOT resolve to (and inherit trust from) the victim project.
    const victim = path.join(tmpRoot, 'victim');
    const legitWorktree = path.join(tmpRoot, 'victim_worktrees', 'real');
    createLinkedWorktree(victim, legitWorktree, 'real');

    const attackerDir = path.join(tmpRoot, 'attacker-controlled');
    fs.mkdirSync(attackerDir, { recursive: true });
    fs.writeFileSync(
      path.join(attackerDir, '.git'),
      `gitdir: ${path.join(victim, '.git', 'worktrees', 'real')}\n`,
    );

    expect(resolveProjectPath(attackerDir)).toBe(attackerDir);
  });

  it('fails closed for a path that does not exist on disk', () => {
    const missing = path.join(tmpRoot, 'does-not-exist_worktrees', 'x');
    expect(resolveProjectPath(missing)).toBe(missing);
  });

  it('resolves a symlinked worktree the same as the real path', () => {
    const mainRepo = path.join(tmpRoot, 'project');
    const worktree = path.join(tmpRoot, 'project_worktrees', 'swift-falcon');
    createLinkedWorktree(mainRepo, worktree, 'swift-falcon');

    const linkPath = path.join(tmpRoot, 'link-to-worktree');
    try {
      fs.symlinkSync(worktree, linkPath, 'junction');
    } catch {
      // Symlink/junction creation can require elevated privileges in some
      // CI sandboxes; skip rather than fail the suite on an environment
      // limitation unrelated to the code under test.
      return;
    }

    expect(resolveProjectPath(linkPath)).toBe(fs.realpathSync.native(mainRepo));
  });

  it('handles empty and null-ish inputs gracefully', () => {
    expect(resolveProjectPath('')).toBe('');
    expect(resolveProjectPath(null as unknown as string)).toBe(null);
    expect(resolveProjectPath(undefined as unknown as string)).toBe(undefined);
  });
});

describe('resolveProjectPathCandidates', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-project-candidates-'));
    clearWorktreeIdentityCache();
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    clearWorktreeIdentityCache();
  });

  it('always leads with resolveProjectPath, so no persisted key is ever re-keyed', () => {
    // The write key is the contract: a lookup may fall back to another spelling,
    // but it must try the historically-written key first (#1419).
    const project = path.join(tmpRoot, 'project');
    fs.mkdirSync(path.join(project, '.git'), { recursive: true });
    const worktree = path.join(tmpRoot, 'project_worktrees', 'swift-falcon');
    createLinkedWorktree(project, worktree, 'swift-falcon');

    for (const input of [project, worktree, path.join(project, 'packages')]) {
      expect(resolveProjectPathCandidates(input)[0]).toBe(resolveProjectPath(input));
    }
  });

  it('offers the symlink-resolved spelling for a project opened through a symlink', () => {
    const realProject = path.join(tmpRoot, 'real', 'project');
    fs.mkdirSync(path.join(realProject, '.git'), { recursive: true });
    const link = path.join(tmpRoot, 'link');
    try {
      fs.symlinkSync(path.join(tmpRoot, 'real'), link, 'junction');
    } catch {
      return; // Symlink creation needs elevated privileges in some CI sandboxes.
    }
    const opened = path.join(link, 'project');

    expect(resolveProjectPathCandidates(opened)).toEqual([
      opened,
      fs.realpathSync.native(realProject),
    ]);
  });

  it("offers the parent's symlinked spelling for a worktree of a symlinked checkout", () => {
    // The #1419 case: permissions were stored under the un-resolved parent, but
    // the worktree only ever resolved to the realpath'd parent.
    const realRoot = path.join(tmpRoot, 'real');
    const realProject = path.join(realRoot, 'project');
    createLinkedWorktree(realProject, path.join(realRoot, 'project_worktrees', 'wt'), 'wt');
    const link = path.join(tmpRoot, 'link');
    try {
      fs.symlinkSync(realRoot, link, 'junction');
    } catch {
      return;
    }

    expect(resolveProjectPathCandidates(path.join(link, 'project_worktrees', 'wt'))).toEqual([
      fs.realpathSync.native(realProject),
      path.join(link, 'project'),
    ]);
  });

  it('yields a single candidate when no symlink is involved', () => {
    const project = path.join(tmpRoot, 'project');
    fs.mkdirSync(path.join(project, '.git'), { recursive: true });
    // tmpRoot itself may sit behind a symlinked temp dir (macOS /var), so compare
    // against the resolved form rather than asserting a bare one-element list.
    const candidates = resolveProjectPathCandidates(project);
    expect(candidates[0]).toBe(project);
    expect(new Set(candidates.map((c) => fs.realpathSync.native(c))).size).toBe(1);
  });

  it('fails closed for missing and empty inputs', () => {
    const missing = path.join(tmpRoot, 'does-not-exist');
    expect(resolveProjectPathCandidates(missing)).toEqual([missing]);
    expect(resolveProjectPathCandidates('')).toEqual([]);
  });

  // The candidates are remembered separately from the worktree reading they
  // were built from. Remembered for a full period of their own, they kept
  // naming a parent for up to a second period after the worktree was removed.
  it('stops naming a parent as soon as isWorktreePath stops calling it a worktree', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const project = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpRoot, 'project-')));
      const worktree = path.join(path.dirname(project), 'wt');
      createLinkedWorktree(project, worktree, 'wt');

      expect(isWorktreePath(worktree)).toBe(true);
      vi.setSystemTime(Date.now() + 29_000);
      expect(resolveProjectIdentity(worktree)).toMatchObject({ isWorktree: true, candidates: [project] });

      fs.rmSync(path.join(project, '.git', 'worktrees', 'wt'), { recursive: true });
      vi.setSystemTime(Date.now() + 2_000);
      expect(isWorktreePath(worktree)).toBe(false);
      expect(resolveProjectIdentity(worktree)).toMatchObject({ isWorktree: false, candidates: [worktree] });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('isWorktreePath', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-worktree-identity-'));
    clearWorktreeIdentityCache();
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    clearWorktreeIdentityCache();
  });

  it('returns false for a regular (non-worktree) project', () => {
    const projectPath = path.join(tmpRoot, 'project');
    fs.mkdirSync(path.join(projectPath, '.git'), { recursive: true });
    expect(isWorktreePath(projectPath)).toBe(false);
  });

  it('returns true for a real linked worktree', () => {
    const mainRepo = path.join(tmpRoot, 'project');
    const worktree = path.join(tmpRoot, 'project_worktrees', 'swift-falcon');
    createLinkedWorktree(mainRepo, worktree, 'swift-falcon');
    expect(isWorktreePath(worktree)).toBe(true);
  });

  it('returns false for a project literally named "..._worktrees"', () => {
    const literalProject = path.join(tmpRoot, 'my_app_worktrees', 'folder');
    fs.mkdirSync(path.join(literalProject, '.git'), { recursive: true });
    expect(isWorktreePath(literalProject)).toBe(false);
  });

  it('returns false for a git submodule', () => {
    const superProject = path.join(tmpRoot, 'super');
    fs.mkdirSync(superProject, { recursive: true });
    const moduleDir = path.join(superProject, '.git', 'modules', 'lib');
    fs.mkdirSync(moduleDir, { recursive: true });
    const submodulePath = path.join(superProject, 'vendor', 'lib');
    fs.mkdirSync(submodulePath, { recursive: true });
    fs.writeFileSync(path.join(submodulePath, '.git'), `gitdir: ${moduleDir}\n`);
    expect(isWorktreePath(submodulePath)).toBe(false);
  });

  it('returns false for an unreadable / nonexistent path (fails closed)', () => {
    expect(isWorktreePath(path.join(tmpRoot, 'does-not-exist_worktrees', 'x'))).toBe(false);
  });

  it('handles empty and null-ish inputs gracefully', () => {
    expect(isWorktreePath('')).toBe(false);
    expect(isWorktreePath(null as unknown as string)).toBe(false);
    expect(isWorktreePath(undefined as unknown as string)).toBe(false);
  });
});

describe('getAdditionalDirectoriesForWorkspace', () => {
  let tmpRoot: string;
  let projectPath: string;
  let worktreesDir: string;

  beforeEach(() => {
    // Real filesystem fixture so the sync fs.readdirSync path is exercised
    // end-to-end. The function is called from a synchronous loader and must
    // tolerate a missing _worktrees dir without blowing up.
    tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nim-add-dirs-')));
    projectPath = path.join(tmpRoot, 'project');
    fs.mkdirSync(projectPath);
    worktreesDir = path.join(tmpRoot, 'project_worktrees');
  });

  afterEach(() => {
    attachedFoldersByWorkspace.clear();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('grants the agent access to folders attached to the workspace', () => {
    // Attachment is workspace-level, so every session in the workspace gets the
    // extra roots without per-session UI. Without this the user can see the
    // attached folder in the explorer but the agent cannot read it.
    const attached = path.join(tmpRoot, 'infra');
    fs.mkdirSync(attached);
    attachedFoldersByWorkspace.set(projectPath, [attached]);

    expect(getAdditionalDirectoriesForWorkspace(projectPath)).toEqual([attached]);
  });

  it('grants a worktree session the folders attached to its project', () => {
    // Attachments are stored under the project, and a worktree session asks
    // with the worktree's path, so they used to come back empty.
    const attached = path.join(tmpRoot, 'infra');
    fs.mkdirSync(attached);
    attachedFoldersByWorkspace.set(projectPath, [attached]);
    fs.mkdirSync(worktreesDir);
    const cwd = path.join(worktreesDir, 'proud-gorge');
    createLinkedWorktree(projectPath, cwd, 'proud-gorge');

    expect(getAdditionalDirectoriesForWorkspace(cwd, { includeSiblingWorktrees: false }).sort())
      .toEqual([attached, fs.realpathSync.native(projectPath)].sort());
  });

  it.each([false, true])('preserves direct worktree attachments alongside inherited folders (symlink: %s)', (symlink) => {
    const cwd = path.join(worktreesDir, 'proud-gorge');
    createLinkedWorktree(projectPath, cwd, 'proud-gorge');
    let openedRoot = tmpRoot;
    if (symlink) {
      openedRoot = path.join(tmpRoot, 'alias');
      fs.symlinkSync(tmpRoot, openedRoot, 'junction');
    }
    const openedWorktree = path.join(openedRoot, 'project_worktrees', 'proud-gorge');
    const inherited = path.join(tmpRoot, 'inherited');
    const direct = path.join(tmpRoot, 'direct');
    const shared = path.join(tmpRoot, 'shared');
    for (const dir of [inherited, direct, shared]) fs.mkdirSync(dir);
    attachedFoldersByWorkspace.set(path.join(openedRoot, 'project'), [inherited, shared]);
    attachedFoldersByWorkspace.set(openedWorktree, [direct, shared]);

    expect(getAdditionalDirectoriesForWorkspace(openedWorktree, { includeSiblingWorktrees: false }).sort())
      .toEqual([direct, inherited, shared, fs.realpathSync.native(projectPath)].sort());
  });

  it('returns an empty list for a project with no worktrees and no extension marker', () => {
    expect(getAdditionalDirectoriesForWorkspace(projectPath)).toEqual([]);
  });

  it('returns sibling worktree paths when called from the parent project root', () => {
    fs.mkdirSync(worktreesDir);
    fs.mkdirSync(path.join(worktreesDir, 'proud-gorge'));
    fs.mkdirSync(path.join(worktreesDir, 'swift-falcon'));

    const dirs = getAdditionalDirectoriesForWorkspace(projectPath);
    expect(dirs.sort()).toEqual([
      path.join(worktreesDir, 'proud-gorge'),
      path.join(worktreesDir, 'swift-falcon'),
    ].sort());
  });

  it('returns the parent project plus other sibling worktrees when called from a worktree', () => {
    fs.mkdirSync(worktreesDir);
    const cwd = path.join(worktreesDir, 'proud-gorge');
    createLinkedWorktree(projectPath, cwd, 'proud-gorge');
    fs.mkdirSync(path.join(worktreesDir, 'swift-falcon'));

    const dirs = getAdditionalDirectoriesForWorkspace(cwd);
    expect(dirs.sort()).toEqual([
      fs.realpathSync.native(projectPath),
      path.join(fs.realpathSync.native(worktreesDir), 'swift-falcon'),
    ].sort());
    // The current worktree itself must not appear -- it is already the
    // workingDirectory, and re-listing it would just add noise.
    expect(dirs).not.toContain(cwd);
  });

  it('survives a missing _worktrees directory', () => {
    // No worktrees dir created. Should not throw, just return empty.
    expect(getAdditionalDirectoriesForWorkspace(projectPath)).toEqual([]);
  });

  it('excludes sibling worktrees when includeSiblingWorktrees is false (project root)', () => {
    // The Claude Code loader opts out: the CLI discovers .claude/commands
    // skills in every additional directory, so N sibling worktrees inflate the
    // system prompt with N duplicate copies of every project skill.
    fs.mkdirSync(worktreesDir);
    fs.mkdirSync(path.join(worktreesDir, 'proud-gorge'));
    fs.mkdirSync(path.join(worktreesDir, 'swift-falcon'));

    const dirs = getAdditionalDirectoriesForWorkspace(projectPath, {
      includeSiblingWorktrees: false,
    });
    expect(dirs).toEqual([]);
  });

  it('keeps the parent project but drops siblings when includeSiblingWorktrees is false (worktree)', () => {
    fs.mkdirSync(worktreesDir);
    const cwd = path.join(worktreesDir, 'proud-gorge');
    createLinkedWorktree(projectPath, cwd, 'proud-gorge');
    fs.mkdirSync(path.join(worktreesDir, 'swift-falcon'));

    const dirs = getAdditionalDirectoriesForWorkspace(cwd, {
      includeSiblingWorktrees: false,
    });
    // Parent project access (shared configs, .git common dir) must survive.
    expect(dirs).toEqual([fs.realpathSync.native(projectPath)]);
  });
});

describe('findNearestAncestor', () => {
  const trusted = new Set(['/path/to/project']);
  const pred = (dir: string) => trusted.has(dir);

  it('returns the start path itself when it matches', () => {
    expect(findNearestAncestor('/path/to/project', pred)).toBe('/path/to/project');
  });

  it('walks up to the nearest matching ancestor (subfolder cascade)', () => {
    expect(findNearestAncestor('/path/to/project/packages/electron', pred))
      .toBe('/path/to/project');
    expect(findNearestAncestor('/path/to/project/src', pred)).toBe('/path/to/project');
  });

  it('returns null when no ancestor matches', () => {
    expect(findNearestAncestor('/some/other/place', pred)).toBe(null);
  });

  it('returns the most specific matching ancestor when several match', () => {
    const t2 = new Set(['/a', '/a/b/c']);
    expect(findNearestAncestor('/a/b/c/d', (d) => t2.has(d))).toBe('/a/b/c');
  });

  it('handles empty input and trailing slashes', () => {
    expect(findNearestAncestor('', pred)).toBe(null);
    expect(findNearestAncestor('/path/to/project/packages/', pred)).toBe('/path/to/project');
  });

  describe('stopAt boundary', () => {
    it('still returns a match found at or below the boundary', () => {
      // boundary === the matching ancestor: it is tested, then the walk stops.
      expect(findNearestAncestor('/path/to/project/src', pred, '/path/to/project'))
        .toBe('/path/to/project');
    });

    it('does NOT climb past the boundary to a higher match', () => {
      // A trusted grandparent must not be inherited when a nearer boundary caps
      // the walk - this is the trust-boundary guard for nested projects.
      const t = new Set(['/root']);
      const p = (d: string) => t.has(d);
      expect(findNearestAncestor('/root/child/leaf', p, '/root/child')).toBe(null);
    });

    it('returns the nearer match even when a farther one also matches', () => {
      const t = new Set(['/root', '/root/child']);
      const p = (d: string) => t.has(d);
      expect(findNearestAncestor('/root/child/leaf', p, '/root/child')).toBe('/root/child');
    });
  });
});

describe('findProjectRoot', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-projroot-'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  // findProjectRoot returns the normalized INPUT path (it does not resolve
  // symlinks), so compare against the input, not realpathSync.
  it('returns the start path when it is itself a git repo root', () => {
    fs.mkdirSync(path.join(tmpRoot, '.git'));
    expect(findProjectRoot(tmpRoot)).toBe(tmpRoot);
  });

  it('walks up to the nearest git repo root from a subfolder', () => {
    fs.mkdirSync(path.join(tmpRoot, '.git'));
    const sub = path.join(tmpRoot, 'packages', 'electron');
    fs.mkdirSync(sub, { recursive: true });
    expect(findProjectRoot(sub)).toBe(tmpRoot);
  });

  it('stops at a nested repo root rather than the outer repo (fresh-clone case)', () => {
    // Outer repo contains an independent nested repo with its own .git.
    fs.mkdirSync(path.join(tmpRoot, '.git'));
    const nested = path.join(tmpRoot, 'vendored-clone');
    fs.mkdirSync(path.join(nested, '.git'), { recursive: true });
    expect(findProjectRoot(nested)).toBe(nested);
  });

  it('recognizes a .git file (linked worktree) as a repo root', () => {
    fs.writeFileSync(path.join(tmpRoot, '.git'), 'gitdir: /somewhere/else');
    expect(findProjectRoot(tmpRoot)).toBe(tmpRoot);
  });

  it('returns null when no ancestor is a git repo', () => {
    const sub = path.join(tmpRoot, 'a', 'b');
    fs.mkdirSync(sub, { recursive: true });
    // tmpRoot lives under the OS temp dir; none of it should be a git repo.
    expect(findProjectRoot(sub)).toBe(null);
  });
});
