/**
 * Hardening for CLI tests that drive a REAL `git` binary. The CLI's twin of
 * packages/electron/src/main/services/testSupport/gitTestSandbox.ts (the CLI
 * must not import from the app), and the same incidents motivate it: a git
 * hook exports GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE pointing at the real
 * checkout, and those OVERRIDE the `cwd` a test passes, so fixture commits once
 * landed on a developer's live branch.
 *
 * Lives outside `src/` so tsc never emits it into the published package.
 *
 * Rules:
 *   1. Fixture spawns use `gitSandboxEnv()`: every inherited GIT_* stripped,
 *      global and system config pinned to an empty file, repo discovery capped
 *      at the temp dir, and a fixture identity the push guard rejects.
 *   2. The code under test spawns git with `process.env`, so a file that drives
 *      it calls `useSandboxedProcessGitEnv()` to strip repo-selection GIT_*
 *      from `process.env` for the file's duration.
 *   3. Assert the resolved toplevel before every mutating fixture command.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll } from 'vitest';

/** On `scripts/check-push-authors.mjs`'s denylist, so an escaped commit is blocked at push. */
export const FIXTURE_AUTHOR = { name: 'Test User', email: 'test@example.com' } as const;

/** A process env safe for fixture git spawns. `extra` (e.g. GIT_AUTHOR_DATE) is applied last. */
export function gitSandboxEnv(ceilingDir: string = os.tmpdir(), extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  delete env.EDITOR;
  delete env.PAGER;
  delete env.SSH_ASKPASS;
  delete env.VISUAL;
  // A missing file reads as empty config: no developer identity, signing key or hooksPath.
  const missingConfig = path.join(os.tmpdir(), 'nimbalyst-absent-gitconfig');
  env.GIT_CONFIG_GLOBAL = missingConfig;
  env.GIT_CONFIG_SYSTEM = missingConfig;
  env.GIT_CEILING_DIRECTORIES = fs.realpathSync(ceilingDir);
  // Env identity outranks every config file, so no commit can fall through to a real person.
  env.GIT_AUTHOR_NAME = FIXTURE_AUTHOR.name;
  env.GIT_AUTHOR_EMAIL = FIXTURE_AUTHOR.email;
  env.GIT_COMMITTER_NAME = FIXTURE_AUTHOR.name;
  env.GIT_COMMITTER_EMAIL = FIXTURE_AUTHOR.email;
  return { ...env, ...extra };
}

/** Run a fixture git command in the sandbox env and return trimmed stdout. */
export function sandboxGit(cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}): string {
  return execFileSync('git', args, {
    cwd,
    env: gitSandboxEnv(os.tmpdir(), extra),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

/** Throw unless git resolves `repo` to itself. Call before any mutating fixture command. */
export function assertGitSandbox(repo: string, ceilingDir?: string): void {
  const toplevel = execFileSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: repo,
    encoding: 'utf8',
    env: gitSandboxEnv(ceilingDir),
  }).trim();
  if (fs.realpathSync(toplevel) !== fs.realpathSync(repo)) {
    throw new Error(
      `[gitTestSandbox] git resolved "${toplevel}" instead of the scratch repo "${repo}"; ` +
      'refusing to run a mutating git command outside the sandbox.',
    );
  }
}

/** `git init` a scratch repo and prove git resolves it to itself. */
export function initSandboxRepo(dir: string, initArgs: string[] = []): string {
  fs.mkdirSync(dir, { recursive: true });
  sandboxGit(dir, ['init', '-q', ...initArgs]);
  assertGitSandbox(dir);
  return dir;
}

/** The only config a sandboxed process env carries through GIT_CONFIG_*. */
const SIGNING_OFF: ReadonlyArray<readonly [string, string]> = [
  ['commit.gpgsign', 'false'],
  ['tag.gpgsign', 'false'],
];

/**
 * Strip every inherited GIT_* from `process.env`, cap repo discovery at the
 * temp dir, and turn commit/tag signing off, so the code under test (which
 * spawns git with `process.env`) cannot be redirected at the enclosing
 * checkout or handed injected config. Returns a function that restores the
 * previous values.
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

/**
 * `sandboxProcessGitEnv()` for the whole test file. Call at module top level,
 * BEFORE anything snapshots `process.env` for later restoring: it applies
 * immediately (not in a beforeAll), so such a snapshot is already clean.
 */
export function useSandboxedProcessGitEnv(ceilingDir?: string): void {
  const restore = sandboxProcessGitEnv(ceilingDir);
  afterAll(restore);
}

/** Subcommands that only read, or that create the repo they run in, so there is nothing to assert first. */
const NO_ASSERT = new Set(['init', 'clone', 'rev-parse', 'rev-list', 'log', 'status', 'show', 'ls-files', 'diff']);

/**
 * `sandboxGit`, asserting the toplevel first for every subcommand that can
 * mutate an existing repository (add, commit, config, mv, remote, ...).
 */
export function fixtureGit(cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}): string {
  if (!NO_ASSERT.has(args[0])) assertGitSandbox(cwd);
  return sandboxGit(cwd, args, extra);
}
