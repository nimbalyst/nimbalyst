// @vitest-environment node
/**
 * #1986: the commit result reports what git committed, read by hash.
 */
import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { afterEach, expect, it } from 'vitest';
import { assertGitSandbox, gitSandboxEnv, writeLocalGitConfig } from '../testSupport/gitTestSandbox';
import { listCommittedFiles } from '../gitCommittedFiles';

const execFileAsync = promisify(execFile);
const testTempRoot = process.env.NIMBALYST_TEST_TEMP_DIR ?? os.tmpdir();
const env = () => gitSandboxEnv(testTempRoot, { pinConfigPaths: false }) as Record<string, string>;
let repo: string;

async function git(args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd: repo, env: env() })).stdout.trim();
}
async function commit(files: Record<string, string>, message: string): Promise<string> {
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(repo, name), content);
  await git(['add', '--', ...Object.keys(files)]);
  await git(['commit', '-q', '-m', message]);
  return git(['rev-parse', 'HEAD']);
}

afterEach(async () => { if (repo) await fs.rm(repo, { recursive: true, force: true }); });

it('lists a root commit, then only the files a later commit changed, even after HEAD moved on', async () => {
  await fs.mkdir(testTempRoot, { recursive: true });
  repo = await fs.realpath(await fs.mkdtemp(path.join(testTempRoot, 'nim-committed-files-')));
  await git(['init', '-q']);
  writeLocalGitConfig(repo, [['user.email', 'test@example.com'], ['user.name', 'Test User'], ['commit.gpgsign', 'false']]);
  assertGitSandbox(repo, testTempRoot);
  await fs.writeFile(path.join(repo, '.gitignore'), 'ignored.log\n');

  const root = await commit({ 'a.ts': '1', 'b.ts': '1', '.gitignore': 'ignored.log\n' }, 'root');
  await fs.writeFile(path.join(repo, 'ignored.log'), 'x');
  const second = await commit({ 'a.ts': '2', 'c.ts': '1' }, 'second');
  // Another session commits after ours; the result must not pick up HEAD.
  await commit({ 'b.ts': '3' }, 'someone else');

  expect((await listCommittedFiles(repo, root, env())).sort()).toEqual(['.gitignore', 'a.ts', 'b.ts']);
  expect((await listCommittedFiles(repo, second, env())).sort()).toEqual(['a.ts', 'c.ts']);
});

it('counts a rename as one file, matching git show --stat', async () => {
  await fs.mkdir(testTempRoot, { recursive: true });
  repo = await fs.realpath(await fs.mkdtemp(path.join(testTempRoot, 'nim-committed-files-')));
  await git(['init', '-q']);
  writeLocalGitConfig(repo, [['user.email', 'test@example.com'], ['user.name', 'Test User'], ['commit.gpgsign', 'false']]);
  assertGitSandbox(repo, testTempRoot);
  await commit({ 'old.ts': 'export const value = 1;\n'.repeat(20), 'b.ts': '1' }, 'root');
  await git(['mv', 'old.ts', 'new.ts']);
  const renamed = await commit({ 'b.ts': '2' }, 'rename');

  const stat = await git(['show', '--stat', '--format=', renamed]);
  const statCount = Number(/(\d+) files? changed/.exec(stat)?.[1]);
  const files = await listCommittedFiles(repo, renamed, env());
  expect(statCount).toBe(2);
  expect(files.sort()).toEqual(['b.ts', 'new.ts']);
});
