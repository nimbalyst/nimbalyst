// @vitest-environment node

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, it, expect, vi } from 'vitest';
import { assertGitSandbox, FIXTURE_IDENTITY_ARGS, gitSandboxEnv, sandboxProcessGitEnv } from '../testSupport/gitTestSandbox';

// Local test remotes have file:// URLs, which carry no owner/repo slug. When
// set, `getRemotes` reports these GitHub-style URLs instead; the fetch itself
// still runs against the real local repositories.
const remoteListing = vi.hoisted(() => ({ value: null as null | Array<{ name: string; refs: { fetch: string; push: string } }> }));
vi.mock('../gitClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../gitClient')>();
  return {
    ...actual,
    // The same isolated environment as the fixture commands: no inherited
    // GIT_* and no global or system configuration.
    createGit: (baseDir?: string) => {
      const git = actual.createGit(baseDir, {}, gitSandboxEnv());
      const listing = remoteListing.value;
      if (listing) git.getRemotes = (async () => listing) as unknown as typeof git.getRemotes;
      return git;
    },
  };
});
import { GitStatusService, parseGitRemoteUrl, remoteNameForRepo } from '../GitStatusService';
import { createGit } from '../gitClient';
import { fetchPullRequestHead } from '../pullRequestHeadFetch';

const temporaryRepos: string[] = [];

function createRepository(): string {
  const repo = mkdtempSync(join(tmpdir(), 'nim-github-remote-'));
  temporaryRepos.push(repo);
  execFileSync('git', ['init', '--quiet', repo], { env: gitSandboxEnv() });
  return repo;
}

/** Runs git in a scratch repository, refusing if git resolves to any other one. */
function git(repo: string, ...args: string[]): string {
  assertGitSandbox(repo);
  return execFileSync('git', ['-C', repo, ...args], { env: gitSandboxEnv(), encoding: 'utf8' }).trim();
}

// The code under test spawns git with process.env.
let restoreGitEnv: () => void;
beforeAll(() => { restoreGitEnv = sandboxProcessGitEnv(); });
afterAll(() => restoreGitEnv());

afterEach(() => {
  remoteListing.value = null;
  vi.unstubAllEnvs();
  for (const repo of temporaryRepos.splice(0)) {
    rmSync(repo, { recursive: true, force: true });
  }
});

describe('parseGitRemoteUrl', () => {
  it('parses SSH shorthand', () => {
    expect(parseGitRemoteUrl('git@github.com:nimbalyst/nimbalyst.git')).toEqual({
      host: 'github.com',
      remote: 'nimbalyst/nimbalyst',
    });
  });

  it('parses SSH shorthand without the .git suffix', () => {
    expect(parseGitRemoteUrl('git@github.com:owner/repo')).toEqual({
      host: 'github.com',
      remote: 'owner/repo',
    });
  });

  it('parses ssh:// URLs', () => {
    expect(parseGitRemoteUrl('ssh://git@github.com/owner/repo.git')).toEqual({
      host: 'github.com',
      remote: 'owner/repo',
    });
  });

  it('parses https URLs with and without .git', () => {
    expect(parseGitRemoteUrl('https://github.com/owner/repo.git')).toEqual({
      host: 'github.com',
      remote: 'owner/repo',
    });
    expect(parseGitRemoteUrl('https://github.com/owner/repo')).toEqual({
      host: 'github.com',
      remote: 'owner/repo',
    });
  });

  it('parses GitHub Enterprise hosts (SSH + HTTPS)', () => {
    expect(parseGitRemoteUrl('git@ghe.example.com:team/app.git')).toEqual({
      host: 'ghe.example.com',
      remote: 'team/app',
    });
    expect(parseGitRemoteUrl('https://ghe.example.com/team/app.git')).toEqual({
      host: 'ghe.example.com',
      remote: 'team/app',
    });
  });

  it('returns null for empty or non-repo URLs', () => {
    expect(parseGitRemoteUrl('')).toBeNull();
    expect(parseGitRemoteUrl('https://github.com/owner')).toBeNull();
  });
});

describe('remoteNameForRepo', () => {
  const remotes = [
    { name: 'origin', refs: { fetch: 'git@github.com:contributor/project.git', push: '' } },
    { name: 'upstream', refs: { fetch: 'https://github.com/Maintainer/project.git', push: '' } },
  ];

  it('names the remote whose URL points at the repository, ignoring case', () => {
    expect(remoteNameForRepo(remotes, 'maintainer/project')).toBe('upstream');
    expect(remoteNameForRepo(remotes, 'contributor/project')).toBe('origin');
  });

  it('rejects a repository that no remote points at, even with an origin', () => {
    expect(() => remoteNameForRepo(remotes, 'someone/else')).toThrow('No git remote points at someone/else');
    expect(() => remoteNameForRepo([], 'maintainer/project')).toThrow('No git remote points at maintainer/project');
  });

  it('rejects the same owner/repo on two hosts, naming the remotes', () => {
    const mirrored = [
      { name: 'origin', refs: { fetch: 'git@ghe.example.com:maintainer/project.git' } },
      ...remotes.slice(1),
    ];
    expect(() => remoteNameForRepo(mirrored, 'maintainer/project')).toThrow(/different hosts.*origin.*upstream/);
  });

  it('uses the selected host to choose between an SSH alias and the canonical remote', () => {
    const aliased = [
      { name: 'origin', refs: { fetch: 'git@github-work:o/r.git' } },
      { name: 'upstream', refs: { fetch: 'https://github.com/o/r.git' } },
    ];
    expect(remoteNameForRepo(aliased, 'o/r', 'github.com')).toBe('upstream');
    expect(remoteNameForRepo(aliased, 'o/r', 'github-work')).toBe('origin');
    expect(() => remoteNameForRepo(aliased, 'o/r', 'ghe.example.com')).toThrow(/different hosts/);
    expect(() => remoteNameForRepo(aliased, 'someone/else', 'github.com')).toThrow('No git remote points at someone/else');
  });

  it('accepts two remotes for the same repository on one host', () => {
    const duplicated = [
      { name: 'ssh', refs: { fetch: 'git@GitHub.com:maintainer/project.git' } },
      ...remotes,
    ];
    expect(remoteNameForRepo(duplicated, 'maintainer/project')).toBe('ssh');
  });
});

describe('fetchPullRequestHead', () => {
  it('uses a git client that cannot see the user\'s global configuration', async () => {
    const home = mkdtempSync(join(tmpdir(), 'nim-git-home-'));
    temporaryRepos.push(home);
    writeFileSync(join(home, '.gitconfig'), '[nimbalysttest]\n\tsentinel = visible\n');
    vi.stubEnv('HOME', home);
    vi.stubEnv('XDG_CONFIG_HOME', home);

    const config = await createGit(createRepository()).getConfig('nimbalysttest.sentinel');
    expect(config.value).toBeNull();
  });

  /** A new bare repository holding `subject` as the head commit of pull request 7. */
  function remoteWithPullRequest(subject: string): string {
    const bare = join(createRepository(), 'remote.git');
    execFileSync('git', ['init', '--quiet', '--bare', bare], { env: gitSandboxEnv() });
    const seed = createRepository();
    git(seed, ...FIXTURE_IDENTITY_ARGS, 'commit', '-q', '--allow-empty', '-m', subject);
    git(seed, 'push', '-q', bare, 'HEAD:refs/pull/7/head');
    return pathToFileURL(bare).href;
  }

  /** A workspace whose origin (a fork) and upstream both have a pull request 7. */
  function forkWorkspace(): string {
    const workspace = createRepository();
    git(workspace, 'remote', 'add', 'origin', remoteWithPullRequest('fork pr'));
    git(workspace, 'remote', 'add', 'upstream', remoteWithPullRequest('upstream pr'));
    remoteListing.value = [
      { name: 'origin', refs: { fetch: 'git@github.com:contributor/project.git', push: '' } },
      { name: 'upstream', refs: { fetch: 'https://github.com/maintainer/project.git', push: '' } },
    ];
    return workspace;
  }

  it('fetches from the remote of the pull request, under a branch name that is free', async () => {
    const workspace = forkWorkspace();

    expect(await fetchPullRequestHead(workspace, 'maintainer/project', 7)).toBe('pr-7');
    expect(git(workspace, 'log', '-1', '--format=%s', 'pr-7')).toBe('upstream pr');

    expect(await fetchPullRequestHead(workspace, 'contributor/project', 7)).toBe('pr-7-2');
    expect(git(workspace, 'log', '-1', '--format=%s', 'pr-7-2')).toBe('fork pr');
    expect(git(workspace, 'log', '-1', '--format=%s', 'pr-7')).toBe('upstream pr');
  });

  it('fetches from the selected remote when an SSH alias has the same owner/repo', async () => {
    const workspace = forkWorkspace();
    remoteListing.value = [
      { name: 'origin', refs: { fetch: 'git@github-work:maintainer/project.git', push: '' } },
      { name: 'upstream', refs: { fetch: 'https://github.com/maintainer/project.git', push: '' } },
    ];

    expect(await fetchPullRequestHead(workspace, 'maintainer/project', 7, 'github.com')).toBe('pr-7');
    expect(git(workspace, 'log', '-1', '--format=%s', 'pr-7')).toBe('upstream pr');
  });

  it('fetches nothing when no remote matches, though origin has a pull request with that number', async () => {
    const workspace = forkWorkspace();

    await expect(fetchPullRequestHead(workspace, 'someone/else', 7)).rejects.toThrow('No git remote points at someone/else');
    expect(git(workspace, 'branch', '--list')).toBe('');
  });
});

describe('GitStatusService.parseGitHubRemote', () => {
  it('prefers the remote selected by gh over the tracking remote and origin', async () => {
    const repo = createRepository();
    git(repo, 'remote', 'add', 'origin', 'https://github.com/contributor/project.git');
    git(repo, 'remote', 'add', 'upstream', 'https://github.com/maintainer/project.git');
    git(repo, 'remote', 'add', 'review', 'https://github.com/reviewer/project.git');
    git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(repo, 'config', 'branch.main.remote', 'review');
    git(repo, 'config', 'remote.upstream.gh-resolved', 'base');

    await expect(new GitStatusService().parseGitHubRemote(repo)).resolves.toEqual({
      host: 'github.com',
      remote: 'maintainer/project',
    });
  });

  it('falls back to the current branch tracking remote', async () => {
    const repo = createRepository();
    git(repo, 'remote', 'add', 'origin', 'https://github.com/contributor/project.git');
    git(repo, 'remote', 'add', 'upstream', 'https://github.com/maintainer/project.git');
    git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/feature');
    git(repo, 'config', 'branch.feature.remote', 'upstream');

    await expect(new GitStatusService().parseGitHubRemote(repo)).resolves.toEqual({
      host: 'github.com',
      remote: 'maintainer/project',
    });
  });

  it('falls back to origin when no preferred remote is configured', async () => {
    const repo = createRepository();
    git(repo, 'remote', 'add', 'origin', 'git@github.com:contributor/project.git');

    await expect(new GitStatusService().parseGitHubRemote(repo)).resolves.toEqual({
      host: 'github.com',
      remote: 'contributor/project',
    });
  });
});
