/**
 * Shared hardening for tests that drive a REAL `git` binary.
 *
 * Two incidents motivate every line here:
 *   - 2026-07-22: a vitest git fixture escaped its sandbox during a release and
 *     pushed ten fixture commits to public main.
 *   - 2026-07-24: the pre-push hook ran the guard's own test suite, and the
 *     hook's inherited GIT_DIR redirected the fixture commits onto the
 *     developer's live branch. They landed on GitHub as unverified commits
 *     attributed to a maintainer who never wrote them (PR #973).
 *
 * The rules that fall out of those:
 *   1. Never inherit GIT_* from the parent. A git hook exports GIT_DIR /
 *      GIT_INDEX_FILE / GIT_WORK_TREE pointing at the real checkout, and those
 *      OVERRIDE the `cwd` passed to execFile.
 *   2. Never let the developer's global config supply an identity. Repo-local
 *      `git config user.email` is not enough — GIT_AUTHOR_* outranks it, and a
 *      commit that runs before the local config is written falls through to
 *      ~/.gitconfig, i.e. a real person's name.
 *   3. Always commit as an identity that `scripts/check-push-authors.mjs`
 *      rejects, so an escape is caught at push time instead of shipping.
 *   4. Assert the resolved toplevel before every mutation, not just at init.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Deliberately on the guard's denylist (`FORBIDDEN_NAMES` /
 * `FORBIDDEN_EMAIL_PATTERN`). If a fixture commit ever escapes again, the
 * pre-push hook blocks it instead of attributing it to a human.
 */
export const FIXTURE_AUTHOR = { name: 'Test User', email: 'test@example.com' } as const;

/** Args that pin identity + disable signing on a single `git commit`. */
export const FIXTURE_IDENTITY_ARGS: string[] = [
  '-c', `user.name=${FIXTURE_AUTHOR.name}`,
  '-c', `user.email=${FIXTURE_AUTHOR.email}`,
  '-c', 'commit.gpgsign=false',
];

/**
 * A process env with every GIT_* variable stripped and repo discovery pinned
 * below the temp dir. Pass this to every spawn of the git binary.
 */
export function gitSandboxEnv(
  ceilingDir: string = os.tmpdir(),
  /**
   * simple-git refuses to run when GIT_CONFIG_GLOBAL/SYSTEM are forwarded
   * (`allowUnsafeConfigPaths`), so its callers opt out. Stripping GIT_* and
   * asserting the toplevel are the load-bearing protections; the config-path
   * pins are defense in depth against a global identity leaking in.
   */
  { pinConfigPaths = true }: { pinConfigPaths?: boolean } = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  // A test must never launch an interactive editor (it would hang the suite),
  // pager, askpass helper, or visual tool. simple-git also rejects these
  // inherited variables unless callers enable unsafe flags, which sandboxed
  // fixtures should not. JetBrains IDEs export SSH_ASKPASS separately from the
  // GIT_* namespace when running hooks.
  delete env.EDITOR;
  delete env.PAGER;
  delete env.SSH_ASKPASS;
  delete env.VISUAL;
  if (pinConfigPaths) {
    // A path that does not exist reads as an empty config, so the developer's
    // global identity, signing key, and core.hooksPath cannot apply.
    const missingConfig = path.join(os.tmpdir(), 'nimbalyst-absent-gitconfig');
    env.GIT_CONFIG_GLOBAL = missingConfig;
    env.GIT_CONFIG_SYSTEM = missingConfig;
  }
  // Stop upward repo discovery from ever reaching the enclosing checkout.
  env.GIT_CEILING_DIRECTORIES = fs.realpathSync(ceilingDir);
  return env;
}

/**
 * Throw unless git resolves `repo` to itself. Call before any mutating command:
 * a hijacked resolution is only observable at the moment git actually runs.
 */
export function assertGitSandbox(repo: string, ceilingDir?: string): void {
  const toplevel = execFileSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: repo,
    encoding: 'utf8',
    env: gitSandboxEnv(ceilingDir),
  }).trim();
  if (fs.realpathSync(toplevel) !== fs.realpathSync(repo)) {
    throw new Error(
      `[gitTestSandbox] git resolved "${toplevel}" instead of the scratch repo "${repo}" — ` +
      'refusing to run a mutating git command outside the sandbox.',
    );
  }
}

/**
 * Build-once fixture support. Building a repo with real commits, pushes,
 * clones and worktrees costs dozens of git spawns; restoring a byte copy of the
 * finished tree costs one directory copy.
 *
 * The copy is always restored to the SAME absolute path it was taken from,
 * because git stores absolute paths in clone remotes (`remote.origin.url`) and
 * in worktree links (`.git/worktrees/<name>/gitdir`, `<wt>/.git`). A copy at a
 * different path would point back at the original. The snapshot lives in a
 * sibling directory, outside `dir`, so restoring `dir` never touches it.
 *
 * Restoring does not replace the per-mutation `assertGitSandbox` calls; callers
 * should re-assert the repos they mutate after `restore()`.
 */
export interface GitFixtureSnapshot {
  /** Replace `dir` with the snapshot taken at creation time. */
  restore(): void;
  /** Delete both `dir` and the snapshot. */
  dispose(): void;
}

export function snapshotGitFixture(dir: string): GitFixtureSnapshot {
  const snapshot = `${dir}.snapshot`;
  fs.rmSync(snapshot, { recursive: true, force: true });
  fs.cpSync(dir, snapshot, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  return {
    restore() {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.cpSync(snapshot, dir, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    },
    dispose() {
      for (const target of [dir, snapshot]) {
        try {
          fs.rmSync(target, { recursive: true, force: true });
        } catch {
          // ignore Windows file-lock noise during teardown
        }
      }
    },
  };
}

/**
 * Append `section.key = value` entries to `<repo>/.git/config` with one file
 * write instead of one `git config` spawn per key. The result is the same file
 * `git config --local` would write, and the write cannot land outside `repo`
 * because no repository discovery is involved. Keys with a subsection
 * (`remote.origin.url`) are not supported; use `git config` for those.
 */
export function writeLocalGitConfig(repo: string, entries: ReadonlyArray<readonly [string, string]>): void {
  const configPath = path.join(repo, '.git', 'config');
  if (!fs.statSync(configPath).isFile()) {
    throw new Error(`[gitTestSandbox] ${configPath} is not a repository config file`);
  }
  let text = '';
  for (const [key, value] of entries) {
    const parts = key.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new Error(`[gitTestSandbox] writeLocalGitConfig supports "section.key" only, got "${key}"`);
    }
    const quoted = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    text += `[${parts[0]}]\n\t${parts[1]} = "${quoted}"\n`;
  }
  fs.appendFileSync(configPath, text);
}

/** The only config a sandboxed process env carries through GIT_CONFIG_*. */
const SIGNING_OFF: ReadonlyArray<readonly [string, string]> = [
  ['commit.gpgsign', 'false'],
  ['tag.gpgsign', 'false'],
];

/**
 * Strip every inherited GIT_* from `process.env`, cap repo discovery at
 * `ceilingDir`, and turn commit/tag signing off, for tests whose code under
 * test spawns git with `process.env` (a hook's GIT_DIR would otherwise
 * redirect it at the real checkout). Returns a restore function; call it from
 * afterAll.
 */
export function sandboxProcessGitEnv(ceilingDir: string = os.tmpdir()): () => void {
  const saved = new Map<string, string | undefined>();
  const set = (key: string, value: string | undefined) => {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_')) set(key, undefined);
  }
  set('GIT_CEILING_DIRECTORIES', fs.realpathSync(ceilingDir));
  // Inherited GIT_CONFIG_COUNT/KEY_n/VALUE_n and GIT_CONFIG_PARAMETERS can inject
  // any config (core.fsmonitor runs a command on every `git status`), so they
  // were stripped above with the rest; only signing-off is added back.
  SIGNING_OFF.forEach(([key, value], i) => {
    set(`GIT_CONFIG_KEY_${i}`, key);
    set(`GIT_CONFIG_VALUE_${i}`, value);
  });
  set('GIT_CONFIG_COUNT', String(SIGNING_OFF.length));
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}
