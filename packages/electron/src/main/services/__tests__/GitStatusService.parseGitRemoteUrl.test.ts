// @vitest-environment node

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, expect, vi } from 'vitest';

// Local test remotes have file:// URLs, which carry no owner/repo slug. When
// set, `getRemotes` reports these GitHub-style URLs instead; the fetch itself
// still runs against the real local repositories.
const remoteListing = vi.hoisted(() => ({ value: null as null | Array<{ name: string; refs: { fetch: string; push: string } }> }));
vi.mock('../gitClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../gitClient')>();
  return {
    ...actual,
    createGit: (...args: Parameters<typeof actual.createGit>) => {
      const git = actual.createGit(...args);
      const listing = remoteListing.value;
      if (listing) git.getRemotes = (async () => listing) as unknown as typeof git.getRemotes;
      return git;
    },
  };
});
import { GitStatusService, parseGitRemoteUrl, remoteNameForRepo } from '../GitStatusService';
import { fetchPullRequestHead } from '../pullRequestHeadFetch';

const temporaryRepos: string[] = [];

function createRepository(): string {
  const repo = mkdtempSync(join(tmpdir(), 'nim-github-remote-'));
  temporaryRepos.push(repo);
  execFileSync('git', ['init', '--quiet', repo]);
  return repo;
}

function git(repo: string, ...args: string[]): void {
  execFileSync('git', ['-C', repo, ...args]);
}

afterEach(() => {
  remoteListing.value = null;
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

  it('falls back to origin when no remote points at the repository', () => {
    expect(remoteNameForRepo(remotes, 'someone/else')).toBe('origin');
    expect(remoteNameForRepo([], 'maintainer/project')).toBe('origin');
  });
});

describe('fetchPullRequestHead', () => {
  /** A new bare repository. */
  function bareRepo(): string {
    const dir = join(createRepository(), 'remote.git');
    execFileSync('git', ['init', '--quiet', '--bare', dir]);
    return dir;
  }

  it('fetches the pull request from the remote of its repository, not origin', async () => {
    const fork = bareRepo();
    const upstream = bareRepo();
    const seed = createRepository();
    git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'pr head');
    git(seed, 'push', '-q', upstream, 'HEAD:refs/pull/7/head');
    const workspace = createRepository();
    git(workspace, 'remote', 'add', 'origin', `file://${fork}`);
    git(workspace, 'remote', 'add', 'upstream', `file://${upstream}`);
    remoteListing.value = [
      { name: 'origin', refs: { fetch: 'git@github.com:contributor/project.git', push: '' } },
      { name: 'upstream', refs: { fetch: 'https://github.com/maintainer/project.git', push: '' } },
    ];

    const branch = await fetchPullRequestHead(workspace, 'maintainer/project', 7);

    expect(branch).toBe('pr-7');
    expect(execFileSync('git', ['-C', workspace, 'log', '-1', '--format=%s', 'pr-7'], { encoding: 'utf8' }).trim()).toBe('pr head');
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
