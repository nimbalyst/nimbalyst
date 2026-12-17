// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const { execFileMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
}));

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return { ...actual, execFile: execFileMock };
});

vi.mock('../../utils/gitUtils', async () => {
  const actual = await vi.importActual<typeof import('../../utils/gitUtils')>('../../utils/gitUtils');
  return { ...actual, isGitAvailable: () => true };
});

import { GitStatusService } from '../GitStatusService';

type GitStatusServiceInternals = {
  executeGitStatus(workspacePath: string): Promise<string>;
};

function executeGitStatus(service: GitStatusService, workspacePath: string): Promise<string> {
  return (service as unknown as GitStatusServiceInternals).executeGitStatus(workspacePath);
}

let workspacePath: string;

beforeEach(async () => {
  execFileMock.mockReset();
  workspacePath = await fs.mkdtemp(path.join(os.tmpdir(), 'nim-git-status-cache-'));
  await fs.mkdir(path.join(workspacePath, '.git'));
});

afterEach(async () => {
  await fs.rm(workspacePath, { recursive: true, force: true });
});

describe('GitStatusService executeGitStatus', () => {
  it('coalesces concurrent status requests for one repository into one asynchronous child process', async () => {
    execFileMock.mockImplementation((_file, _args, _options, callback) => {
      queueMicrotask(() => callback(null, ' M changed.ts\n', ''));
    });
    const service = new GitStatusService();

    await expect(Promise.all([
      executeGitStatus(service, '/workspace'),
      executeGitStatus(service, '/workspace'),
    ])).resolves.toEqual([' M changed.ts\n', ' M changed.ts\n']);

    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock).toHaveBeenCalledWith(
      'git',
      // `--no-optional-locks` keeps this read-only call off `.git/index` (NIM-2285).
      ['-c', 'core.quotePath=false', '--no-optional-locks', 'status', '--porcelain'],
      expect.objectContaining({ cwd: '/workspace', encoding: 'utf8', timeout: 5000 }),
      expect.any(Function),
    );
  });

  it('clears a failed in-flight request so a later request preserves retry behavior', async () => {
    execFileMock
      .mockImplementationOnce((_file, _args, _options, callback) => {
        queueMicrotask(() => callback(new Error('git status failed'), '', 'fatal'));
      })
      .mockImplementationOnce((_file, _args, _options, callback) => {
        queueMicrotask(() => callback(null, '', ''));
      });
    const service = new GitStatusService();

    await expect(executeGitStatus(service, '/workspace')).rejects.toThrow('git status failed');
    await expect(executeGitStatus(service, '/workspace')).resolves.toBe('');
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it('does not repopulate a cleared status cache when a pending command completes', async () => {
    let completeStatus: ((error: Error | null, stdout: string, stderr: string) => void) | undefined;
    execFileMock.mockImplementationOnce((_file, _args, _options, callback) => {
      completeStatus = callback;
    });
    const service = new GitStatusService();

    const staleRequest = service.getAllFileStatuses(workspacePath);
    expect(execFileMock).toHaveBeenCalledTimes(1);

    service.clearCache(workspacePath);
    completeStatus!(null, ' M stale.ts\n', '');
    await expect(staleRequest).resolves.toEqual({
      [path.join(workspacePath, 'stale.ts')]: expect.objectContaining({ status: 'modified' }),
    });

    execFileMock.mockImplementationOnce((_file, _args, _options, callback) => {
      callback(null, ' M fresh.ts\n', '');
    });
    await expect(service.getAllFileStatuses(workspacePath)).resolves.toEqual({
      [path.join(workspacePath, 'fresh.ts')]: expect.objectContaining({ status: 'modified' }),
    });
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });
});

/**
 * #1729: every `git:status-changed` refreshes each session in the workspace
 * with its own file list, in parallel, and then prunes each session's staged
 * files one after another. Each list used to miss a cache keyed by the exact
 * file list, so one change event cost a `git status` per session.
 */
describe('GitStatusService shared per-repository status (#1729)', () => {
  const SESSION_COUNT = 8;

  function countStatusSpawns(): number {
    return execFileMock.mock.calls.filter(([, args]) => (args as string[]).includes('status')).length;
  }

  function mockPorcelain(output: () => string): void {
    execFileMock.mockImplementation((_file, args: string[], _options, callback) => {
      const stdout = args.includes('status') ? output() : '';
      queueMicrotask(() => callback(null, stdout, ''));
    });
  }

  function sessionFiles(index: number): string[] {
    return [`session-${index}.ts`, `shared.ts`];
  }

  /** What one window's `git:status-changed` listener asks main for. */
  async function statusChangedFanOut(service: GitStatusService, root: string): Promise<void> {
    await Promise.all(
      Array.from({ length: SESSION_COUNT }, (_, i) => service.getFileStatus(root, sessionFiles(i))),
    );
    for (let i = 0; i < SESSION_COUNT; i++) {
      await service.getFileStatus(root, [`staged-${i}.ts`]);
    }
  }

  it('runs one git status per repository for every session asking after one change event', async () => {
    mockPorcelain(() => ' M session-3.ts\n?? staged-5.ts\n');
    const service = new GitStatusService();

    service.clearCache(workspacePath);
    await statusChangedFanOut(service, workspacePath);

    expect(countStatusSpawns()).toBe(1);
  });

  it('runs exactly one more git status for a second change event', async () => {
    mockPorcelain(() => ' M session-3.ts\n');
    const service = new GitStatusService();

    service.clearCache(workspacePath);
    await statusChangedFanOut(service, workspacePath);
    service.clearCache(workspacePath);
    await statusChangedFanOut(service, workspacePath);

    expect(countStatusSpawns()).toBe(2);
  });

  it('shares the snapshot across windows repeating the same fan-out', async () => {
    mockPorcelain(() => ' M session-3.ts\n');
    const service = new GitStatusService();

    service.clearCache(workspacePath);
    // git:status-changed is sent to every window; each repeats the fan-out.
    await Promise.all([
      statusChangedFanOut(service, workspacePath),
      statusChangedFanOut(service, workspacePath),
    ]);

    expect(countStatusSpawns()).toBe(1);
  });

  it('never hands a request that arrives after a change the result of a spawn started before it', async () => {
    const callbacks: Array<(error: Error | null, stdout: string, stderr: string) => void> = [];
    execFileMock.mockImplementation((_file, _args, _options, callback) => {
      callbacks.push(callback);
    });
    const service = new GitStatusService();

    const before = service.getFileStatus(workspacePath, ['a.ts']);
    await vi.waitFor(() => expect(callbacks).toHaveLength(1));

    service.clearCache(workspacePath);
    const afterA = service.getFileStatus(workspacePath, ['a.ts']);
    const afterB = service.getFileStatus(workspacePath, ['b.ts']);

    callbacks[0](null, ' M a.ts\n', '');
    await expect(before).resolves.toEqual({ 'a.ts': expect.objectContaining({ status: 'modified' }) });

    // Both post-change callers wait for ONE new spawn queued behind the old one.
    await vi.waitFor(() => expect(callbacks).toHaveLength(2));
    callbacks[1](null, 'M  a.ts\n?? b.ts\n', '');
    await expect(afterA).resolves.toEqual({ 'a.ts': expect.objectContaining({ status: 'staged' }) });
    await expect(afterB).resolves.toEqual({ 'b.ts': expect.objectContaining({ status: 'untracked' }) });
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it('runs one git status per repository when a workspace holds two repositories', async () => {
    const container = await fs.mkdtemp(path.join(os.tmpdir(), 'nim-git-status-two-repos-'));
    try {
      await fs.mkdir(path.join(container, 'alpha', '.git'), { recursive: true });
      await fs.mkdir(path.join(container, 'beta', '.git'), { recursive: true });
      execFileMock.mockImplementation((_file, _args, options: { cwd: string }, callback) => {
        const stdout = options.cwd.endsWith('alpha') ? ' M one.ts\n' : '?? two.ts\n';
        queueMicrotask(() => callback(null, stdout, ''));
      });
      const service = new GitStatusService();

      service.clearCache(container);
      const results = await Promise.all(Array.from({ length: SESSION_COUNT }, (_, i) =>
        service.getFileStatus(container, [`alpha/one.ts`, `beta/two.ts`, `alpha/s${i}.ts`]),
      ));

      const cwds = execFileMock.mock.calls.map(([, , options]) => (options as { cwd: string }).cwd).sort();
      expect(cwds).toEqual([path.join(container, 'alpha'), path.join(container, 'beta')]);
      expect(results[7]).toEqual({
        'alpha/one.ts': expect.objectContaining({ status: 'modified' }),
        'beta/two.ts': expect.objectContaining({ status: 'untracked' }),
        'alpha/s7.ts': { filePath: 'alpha/s7.ts', status: 'unchanged' },
      });
    } finally {
      await fs.rm(container, { recursive: true, force: true });
    }
  });

  it('answers files outside any repository without spawning git', async () => {
    const container = await fs.mkdtemp(path.join(os.tmpdir(), 'nim-git-status-no-repo-'));
    try {
      const service = new GitStatusService();

      await expect(service.getFileStatus(container, ['notes.md', 'sub/x.md'])).resolves.toEqual({
        'notes.md': { filePath: 'notes.md', status: 'untracked' },
        'sub/x.md': { filePath: 'sub/x.md', status: 'untracked' },
      });
      expect(execFileMock).not.toHaveBeenCalled();
    } finally {
      await fs.rm(container, { recursive: true, force: true });
    }
  });

  it('does not serve a snapshot older than a fresh request, and queues at most one spawn behind a running one', async () => {
    let porcelain = '';
    mockPorcelain(() => porcelain);
    const service = new GitStatusService();

    await service.getFileStatus(workspacePath, ['new.ts']);
    expect(countStatusSpawns()).toBe(1);

    // An agent creates new.ts: no ref or index moved, so no change event.
    porcelain = '?? new.ts\n';
    // The first fresh request starts a spawn. The others arrive after it
    // started, so an edit may postdate it: they share ONE spawn queued behind it.
    const [first, second, third] = await Promise.all([
      service.getFileStatus(workspacePath, ['new.ts'], { fresh: true }),
      service.getFileStatus(workspacePath, ['other.ts'], { fresh: true }),
      service.getFileStatus(workspacePath, ['new.ts'], { fresh: true }),
    ]);
    expect(first['new.ts'].status).toBe('untracked');
    expect(second['other.ts'].status).toBe('unchanged');
    expect(third['new.ts'].status).toBe('untracked');
    expect(countStatusSpawns()).toBe(3);

    // A plain request after that is served from the snapshot.
    await service.getFileStatus(workspacePath, ['new.ts']);
    expect(countStatusSpawns()).toBe(3);
  });

  it('expands untracked directories once per snapshot for every caller', async () => {
    execFileMock.mockImplementation((_file, args: string[], _options, callback) => {
      const stdout = args.includes('status')
        ? '?? plans/\n'
        : ['plans/a.md', 'plans/b.md'].join('\0') + '\0';
      queueMicrotask(() => callback(null, stdout, ''));
    });
    const service = new GitStatusService();

    const [a, b] = await Promise.all([
      service.getFileStatus(workspacePath, ['plans/a.md']),
      service.getFileStatus(workspacePath, ['plans/b.md', 'plans/ignored.md']),
    ]);
    await service.getFileStatus(workspacePath, ['plans/a.md', 'src/x.ts']);

    expect(a['plans/a.md'].status).toBe('untracked');
    expect(b['plans/b.md'].status).toBe('untracked');
    expect(b['plans/ignored.md'].status).toBe('unchanged');
    const lsFiles = execFileMock.mock.calls.filter(([, args]) => (args as string[]).includes('ls-files'));
    expect(lsFiles).toHaveLength(1);
    expect(countStatusSpawns()).toBe(1);
  });

  it('does not hand a fresh request an untracked-folder listing that started before it', async () => {
    const lsFilesCallbacks: Array<(error: Error | null, stdout: string, stderr: string) => void> = [];
    execFileMock.mockImplementation((_file, args: string[], _options, callback) => {
      if (args.includes('status')) {
        queueMicrotask(() => callback(null, '?? drafts/\n', ''));
      } else {
        lsFilesCallbacks.push(callback);
      }
    });
    const service = new GitStatusService();

    const before = service.getFileStatus(workspacePath, ['drafts/a.md']);
    await vi.waitFor(() => expect(lsFilesCallbacks).toHaveLength(1));

    // drafts/new.md is created while that listing is pending, then a fresh
    // request asks about it.
    const after = service.getFileStatus(workspacePath, ['drafts/new.md'], { fresh: true });
    await new Promise(resolve => setImmediate(resolve));
    lsFilesCallbacks[0](null, 'drafts/a.md\0', '');
    await expect(before).resolves.toEqual({ 'drafts/a.md': expect.objectContaining({ status: 'untracked' }) });

    await vi.waitFor(() => expect(lsFilesCallbacks).toHaveLength(2));
    lsFilesCallbacks[1](null, 'drafts/a.md\0drafts/new.md\0', '');
    await expect(after).resolves.toEqual({ 'drafts/new.md': expect.objectContaining({ status: 'untracked' }) });
  });

  it('does not hand getUncommittedFiles an untracked-folder listing from before a change', async () => {
    await fs.mkdir(path.join(workspacePath, 'drafts'));
    const lsFilesCallbacks: Array<(error: Error | null, stdout: string, stderr: string) => void> = [];
    execFileMock.mockImplementation((_file, args: string[], _options, callback) => {
      if (args.includes('status')) {
        queueMicrotask(() => callback(null, '?? drafts/\n', ''));
      } else {
        lsFilesCallbacks.push(callback);
      }
    });
    const service = new GitStatusService();

    const before = service.getUncommittedFiles(workspacePath);
    await vi.waitFor(() => expect(lsFilesCallbacks).toHaveLength(1));

    service.clearCache(workspacePath);
    const after = service.getUncommittedFiles(workspacePath);
    await new Promise(resolve => setImmediate(resolve));
    lsFilesCallbacks[0](null, 'drafts/a.md\0', '');
    await expect(before).resolves.toEqual([path.join(workspacePath, 'drafts/a.md')]);

    await vi.waitFor(() => expect(lsFilesCallbacks).toHaveLength(2));
    lsFilesCallbacks[1](null, 'drafts/a.md\0drafts/new.md\0', '');
    await expect(after).resolves.toEqual([
      path.join(workspacePath, 'drafts/a.md'),
      path.join(workspacePath, 'drafts/new.md'),
    ]);
  });

  it('spawn count: 8 sessions x 5 change events x 2 windows', async () => {
    mockPorcelain(() => ' M session-3.ts\n?? staged-5.ts\n');
    const service = new GitStatusService();

    for (let event = 0; event < 5; event++) {
      service.clearCache(workspacePath);
      await Promise.all([
        statusChangedFanOut(service, workspacePath),
        statusChangedFanOut(service, workspacePath),
      ]);
    }

    // console.log('[#1729] status spawns for 8 sessions x 5 events x 2 windows:', countStatusSpawns());
    expect(countStatusSpawns()).toBe(5);
  });
});
