// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { gitSandboxEnv } from '../../services/testSupport/gitTestSandbox';
import { resolveGlobalExcludesFile } from '../gitExcludes';

// resolveGlobalExcludesFile runs git with this process's environment, so HOME,
// XDG_CONFIG_HOME and git's config files point into a temp dir.
const originalEnv = { ...process.env };
let sandbox: string;

function replaceProcessEnv(next: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) if (!(key in next)) delete process.env[key];
  Object.assign(process.env, next);
}

function initRepo(): string {
  const repo = path.join(sandbox, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '--initial-branch=main'], { cwd: repo, stdio: 'pipe', env: gitSandboxEnv() });
  return repo;
}

beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nimbalyst-gitexcludes-')));
  replaceProcessEnv({ ...gitSandboxEnv(), HOME: path.join(sandbox, 'home'), XDG_CONFIG_HOME: path.join(sandbox, 'xdg') });
});

afterEach(() => {
  replaceProcessEnv(originalEnv);
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('resolveGlobalExcludesFile', () => {
  it('falls back to $XDG_CONFIG_HOME/git/ignore when core.excludesFile is unset', async () => {
    const repo = initRepo();
    expect(await resolveGlobalExcludesFile(repo)).toBe(path.join(sandbox, 'xdg', 'git', 'ignore'));
  });

  it('applies no global excludes file when core.excludesFile is set to an empty value', async () => {
    const repo = initRepo();
    execFileSync('git', ['config', 'core.excludesFile', ''], { cwd: repo, stdio: 'pipe', env: gitSandboxEnv() });
    expect(await resolveGlobalExcludesFile(repo)).toBeNull();
  });
});
