// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi, type Mock } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../../utils/logger', () => ({
  logger: {
    main: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    ai: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  },
}));

vi.mock('../../../HistoryManager', () => ({
  historyManager: {
    listSnapshots: vi.fn().mockResolvedValue([]),
    getLastReviewedTimestamp: vi.fn().mockResolvedValue(null),
    getPendingTags: vi.fn().mockResolvedValue([]),
    getTaggedFilesForSession: vi.fn().mockResolvedValue([]),
    createTag: vi.fn(),
  },
}));

vi.mock('@nimbalyst/runtime/storage/repositories/SessionFilesRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nimbalyst/runtime/storage/repositories/SessionFilesRepository')>()),
  SessionFilesRepository: { addFileLink: vi.fn() },
}));

vi.mock('../../WorkspaceFileEditAttributionService', () => ({
  workspaceFileEditAttributionService: { ingestWatcherEvent: vi.fn() },
}));

type Health = { state: string; generation: number; reason?: string; nextRetryAt?: number };
const bus = vi.hoisted(() => {
  const listeners = new Map<string, { onHealthChanged?: (health: Health) => void }>();
  return {
    listeners,
    /** The root's current health, which the real bus hands a new listener inside subscribe. */
    atSubscribe: { state: 'watching', generation: 1 } as Health,
    publish(root: string, health: Health) {
      for (const [key, listener] of [...listeners]) if (key.startsWith(`${root}\0`)) listener.onHealthChanged?.(health);
    },
  };
});

vi.mock('../../../file/WorkspaceEventBus', () => ({
  addGitignoreBypass: vi.fn(),
  // As the real bus does: current health arrives inside subscribe, before it resolves.
  subscribe: vi.fn(async (root: string, id: string, listener: { onHealthChanged?: (health: Health) => void }) => {
    bus.listeners.set(`${root}\0${id}`, listener);
    listener.onHealthChanged?.(bus.atSubscribe);
  }),
  // As the real bus does: the listener is removed, then hears `stopped`.
  unsubscribe: vi.fn((root: string, id: string) => {
    const listener = bus.listeners.get(`${root}\0${id}`);
    bus.listeners.delete(`${root}\0${id}`);
    listener?.onHealthChanged?.({ state: 'stopped', generation: 1 });
  }),
}));

import { extractFilePathsFromCommand, HooklessAgentFileWatcher, setShellWindowLifecycle, setWatcherLossReporter } from '../HooklessAgentFileWatcher';
import { logger } from '../../../utils/logger';
import { FileSnapshotCache } from '../../../file/FileSnapshotCache';
import { workspaceFileAttributionPolicy } from '../../WorkspaceFileAttributionPolicy';

describe('HooklessAgentFileWatcher attribution modes', () => {
  it('does not create a filesystem watcher for listener-disabled sessions', async () => {
    const watcher = new HooklessAgentFileWatcher();

    await watcher.ensureForSession('app-server-session', '/workspace', {
      attributionMode: 'disabled',
    });

    expect(watcher.getEntry('app-server-session')).toBeUndefined();
    expect(workspaceFileAttributionPolicy.isDisabled('app-server-session', '/workspace')).toBe(true);
    await expect(
      watcher.trackBashEditsFromCommand(
        { id: 'app-server-session' } as never,
        '/workspace',
        'cat /workspace/file.ts',
        'command-1',
      ),
    ).resolves.toBe(false);

    await watcher.stopForSession('app-server-session');
    expect(workspaceFileAttributionPolicy.isDisabled('app-server-session', '/workspace')).toBe(false);
  });

  // Claude Code Bash edits come only from hook windows. The command scraper
  // linked files that `cat` merely named, and missed heredoc edits entirely.
  it('registers shell-window sessions with the hook tracker and never scrapes their commands', async () => {
    const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hookless-shell-')));
    const file = path.join(root, 'named.ts');
    await fs.promises.writeFile(file, 'content');
    const lifecycle = { register: vi.fn(async () => {}), release: vi.fn(async () => {}) };
    setShellWindowLifecycle(lifecycle);
    try {
      const watcher = new HooklessAgentFileWatcher();
      // Inject the entry so the test does not start chokidar.
      (watcher as any).watchers.set('claude-session', {
        cache: new FileSnapshotCache(), watcher: { stop: vi.fn() }, workspacePath: root, attributionMode: 'shell-window',
      });
      await watcher.ensureForSession('claude-session', root, { attributionMode: 'shell-window' });
      expect(lifecycle.register).toHaveBeenCalledWith('claude-session', root);

      await expect(
        watcher.trackBashEditsFromCommand({ id: 'claude-session' } as never, root, `sed -i '' 's/a/b/' ${file}`, 'bash-1'),
      ).resolves.toBe(false);

      await watcher.stopForSession('claude-session');
      expect(lifecycle.release).toHaveBeenCalledWith('claude-session');
      expect(workspaceFileAttributionPolicy.isShellWindow('claude-session')).toBe(false);

      // A turn that starts while a slow stop is still releasing keeps the
      // policy it set; the old stop must not clear it afterwards.
      let finishRelease!: () => void;
      lifecycle.release.mockImplementationOnce(() => new Promise<void>((resolve) => { finishRelease = resolve; }));
      (watcher as any).watchers.set('claude-session', {
        cache: new FileSnapshotCache(), watcher: { stop: vi.fn() }, workspacePath: root, attributionMode: 'shell-window',
      });
      const stop = watcher.stopForSession('claude-session');
      const restart = watcher.ensureForSession('claude-session', root, { attributionMode: 'disabled' });
      finishRelease();
      await Promise.all([stop, restart]);
      expect(workspaceFileAttributionPolicy.isDisabled('claude-session', root)).toBe(true);
      await watcher.stopForSession('claude-session');
    } finally {
      setShellWindowLifecycle(undefined);
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });
});

// Q-1 (owner, 2026-11-28): only fuzzy sessions are marked, since their edits
// come from this watcher alone. Shell-window sessions get ShellFileAttribution's
// marks for the command windows an outage overlapped.
describe('watcher loss reporting (D slice 0)', () => {
  const overflow: Health = { state: 'recovering', generation: 1, reason: 'event_queue_overflow' };
  const watching: Health = { state: 'watching', generation: 1 };
  let root: string;
  let reporter: Mock<(sessionId: string) => void>;
  const started: Array<[HooklessAgentFileWatcher, string]> = [];

  beforeEach(async () => {
    root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hookless-loss-')));
    reporter = vi.fn<(sessionId: string) => void>();
    setWatcherLossReporter(reporter);
    bus.atSubscribe = watching;
    vi.mocked(logger.main.error).mockClear();
  });
  afterEach(async () => {
    for (const [watcher, sessionId] of started.splice(0)) await watcher.stopForSession(sessionId);
    setWatcherLossReporter(undefined);
    bus.listeners.clear();
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  async function start(watcher: HooklessAgentFileWatcher, sessionId: string, attributionMode: 'fuzzy' | 'shell-window') {
    started.push([watcher, sessionId]);
    await watcher.ensureForSession(sessionId, root, { attributionMode });
  }
  const outage = () => { bus.publish(root, overflow); bus.publish(root, watching); };

  it('PM0-3 reports a fuzzy session that starts during an outage once, before ensureForSession stores it', async () => {
    const watcher = new HooklessAgentFileWatcher();
    const storedAtReport: unknown[] = [];
    reporter.mockImplementation((sessionId: string) => { storedAtReport.push(watcher.getEntry(sessionId)); });
    bus.atSubscribe = overflow;
    await start(watcher, 'fuzzy-s', 'fuzzy');
    await start(watcher, 'shell-s', 'shell-window');
    expect(reporter.mock.calls).toEqual([['fuzzy-s']]);
    expect(storedAtReport).toEqual([undefined]);
    bus.publish(root, watching);
    expect(reporter).toHaveBeenCalledTimes(1);
  });

  it('PM0-4 marks a fuzzy session once per outage and a shell-window session never', async () => {
    const watcher = new HooklessAgentFileWatcher();
    await start(watcher, 'fuzzy-s', 'fuzzy');
    await start(watcher, 'shell-s', 'shell-window');
    // An overflow, then a native failure in the same outage.
    bus.publish(root, overflow);
    bus.publish(root, { state: 'recovering', generation: 2, reason: 'ENOSPC', nextRetryAt: 60_000 });
    bus.publish(root, { state: 'starting', generation: 2 });
    bus.publish(root, { state: 'watching', generation: 2 });
    expect(reporter.mock.calls).toEqual([['fuzzy-s']]);
    outage();
    expect(reporter.mock.calls).toEqual([['fuzzy-s'], ['fuzzy-s']]);
  });

  it('PM0-4 reads the mode when the outage happens, not when the watcher started', async () => {
    const watcher = new HooklessAgentFileWatcher();
    await start(watcher, 's1', 'fuzzy');
    await watcher.ensureForSession('s1', root, { attributionMode: 'shell-window' });
    outage();
    expect(reporter).not.toHaveBeenCalled();
    await watcher.ensureForSession('s1', root, { attributionMode: 'fuzzy' });
    outage();
    expect(reporter.mock.calls).toEqual([['s1']]);
  });

  it('PM0-5 one module-level reporter serves every HooklessAgentFileWatcher instance', async () => {
    // AIService's instance and the Claude CLI launcher's own.
    const aiService = new HooklessAgentFileWatcher();
    const launcher = new HooklessAgentFileWatcher();
    await start(aiService, 'a', 'fuzzy');
    await start(launcher, 'b', 'fuzzy');
    outage();
    expect(reporter.mock.calls.flat().sort()).toEqual(['a', 'b']);
  });

  it('PM0-6 an unset, throwing or rejecting reporter is contained, and each next outage still reports', async () => {
    const watcher = new HooklessAgentFileWatcher();
    await start(watcher, 's1', 'fuzzy');
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      setWatcherLossReporter(undefined);
      expect(outage).not.toThrow();
      const throwing = vi.fn(() => { throw new Error('add failed'); });
      setWatcherLossReporter(throwing);
      expect(outage).not.toThrow();
      expect(outage).not.toThrow();
      const rejecting = vi.fn(async () => { throw new Error('add failed'); });
      setWatcherLossReporter(rejecting);
      outage();
      outage();
      for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => setImmediate(resolve));
      expect(throwing).toHaveBeenCalledTimes(2);
      expect(rejecting).toHaveBeenCalledTimes(2);
      expect(vi.mocked(logger.main.error)).toHaveBeenCalledTimes(4);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

// Review notes on #2089: a mode switch during an outage, read with the mode the
// session has when the outage happens (Q-1).
describe('watcher loss marks across a mode switch (#2089 follow-ups)', () => {
  const overflow: Health = { state: 'recovering', generation: 1, reason: 'event_queue_overflow' };
  const failure: Health = { state: 'recovering', generation: 2, reason: 'ENOSPC', nextRetryAt: 60_000 };
  const watching: Health = { state: 'watching', generation: 1 };
  let root: string;
  let reporter: Mock<(sessionId: string) => void>;
  let lifecycle: { register: Mock<() => Promise<void>>; release: Mock<() => Promise<void>> };
  const started: Array<[HooklessAgentFileWatcher, string]> = [];

  beforeEach(async () => {
    root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hookless-switch-')));
    reporter = vi.fn<(sessionId: string) => void>();
    setWatcherLossReporter(reporter);
    lifecycle = { register: vi.fn(async () => {}), release: vi.fn(async () => {}) };
    setShellWindowLifecycle(lifecycle);
    bus.atSubscribe = watching;
  });
  afterEach(async () => {
    for (const [watcher, sessionId] of started.splice(0)) await watcher.stopForSession(sessionId);
    setWatcherLossReporter(undefined);
    setShellWindowLifecycle(undefined);
    bus.listeners.clear();
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  async function start(sessionId: string, attributionMode: 'fuzzy' | 'shell-window') {
    const watcher = new HooklessAgentFileWatcher();
    started.push([watcher, sessionId]);
    await watcher.ensureForSession(sessionId, root, { attributionMode });
    return watcher;
  }

  it('C-N1/T-3 a shell-window session switched in place to fuzzy while the outage is open is marked once', async () => {
    const watcher = await start('s1', 'shell-window');
    bus.publish(root, overflow); // shell-window when the outage starts: not marked (Q-1)
    expect(reporter).not.toHaveBeenCalled();
    await watcher.ensureForSession('s1', root, { attributionMode: 'fuzzy' }); // same root, in place
    expect(reporter.mock.calls).toEqual([['s1']]);
    // The rest of the same outage adds nothing.
    bus.publish(root, failure);
    bus.publish(root, watching);
    expect(reporter).toHaveBeenCalledTimes(1);
  });

  it('C-N1/T-3 a session switched to fuzzy after the outage ended is not marked for it', async () => {
    const watcher = await start('s1', 'shell-window');
    bus.publish(root, overflow);
    bus.publish(root, failure);
    bus.publish(root, watching);
    await watcher.ensureForSession('s1', root, { attributionMode: 'fuzzy' });
    expect(reporter).not.toHaveBeenCalled();
    // Its next outage marks it as a fuzzy session.
    bus.publish(root, overflow);
    expect(reporter.mock.calls).toEqual([['s1']]);
  });

  it('C-N1/T-3 a session marked for an outage is not marked again by switching away and back inside it', async () => {
    const watcher = await start('s1', 'fuzzy');
    bus.publish(root, overflow);
    expect(reporter).toHaveBeenCalledTimes(1);
    await watcher.ensureForSession('s1', root, { attributionMode: 'shell-window' });
    await watcher.ensureForSession('s1', root, { attributionMode: 'fuzzy' });
    expect(reporter).toHaveBeenCalledTimes(1);
    bus.publish(root, watching);
    bus.publish(root, overflow);
    expect(reporter.mock.calls).toEqual([['s1'], ['s1']]);
  });

  it('C-N1/T-3 a fuzzy switch with no open outage, or a switch to shell-window during one, marks nothing', async () => {
    const watcher = await start('s1', 'shell-window');
    await watcher.ensureForSession('s1', root, { attributionMode: 'fuzzy' });
    await watcher.ensureForSession('s1', root, { attributionMode: 'shell-window' });
    bus.publish(root, overflow);
    await watcher.ensureForSession('s1', root, { attributionMode: 'shell-window' });
    bus.publish(root, watching);
    expect(reporter).not.toHaveBeenCalled();
  });

  it('T-2 a session switched fuzzy to shell-window, then stopped, is not marked for an outage during the shell release', async () => {
    let finishRelease!: () => void;
    const watcher = await start('s3', 'fuzzy');
    await watcher.ensureForSession('s3', root, { attributionMode: 'shell-window' });
    lifecycle.release.mockImplementationOnce(() => new Promise<void>((resolve) => { finishRelease = resolve; }));
    const stop = watcher.stopForSession('s3');
    await Promise.resolve();
    expect(lifecycle.release).toHaveBeenCalledWith('s3');
    bus.publish(root, overflow); // the entry is detached, the watcher still live
    finishRelease();
    await stop;
    // Q-1: shell-window when the outage happened, so this path marks nothing.
    expect(reporter).not.toHaveBeenCalled();
  });
});

describe('extractFilePathsFromCommand', () => {
  let workspaceRoot: string;
  let nestedDir: string;
  let realFile: string;
  let realFileRel: string;
  let excludedBuildFile: string;

  beforeAll(async () => {
    // Realpath the workspace root so the boundary check (which compares
    // against `workspaceRoot` after symlink resolution) doesn't reject
    // candidates resolved through /private/var on macOS.
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hookless-watcher-'));
    workspaceRoot = await fs.promises.realpath(tmp);
    nestedDir = path.join(workspaceRoot, 'packages', 'electron', 'src');
    await fs.promises.mkdir(nestedDir, { recursive: true });
    realFile = path.join(nestedDir, 'file.ts');
    await fs.promises.writeFile(realFile, 'export const a = 1;\n');
    realFileRel = path.relative(workspaceRoot, realFile);
    const excludedBuildDir = path.join(workspaceRoot, 'packages', 'ios', 'NimbalystNative', '.build');
    await fs.promises.mkdir(excludedBuildDir, { recursive: true });
    excludedBuildFile = path.join(excludedBuildDir, 'artifact.d');
    await fs.promises.writeFile(excludedBuildFile, 'deps: artifact\n');
  });

  afterAll(async () => {
    await fs.promises.rm(workspaceRoot, { recursive: true, force: true });
  });

  it('returns the file when a real file is referenced as an absolute path', async () => {
    const result = await extractFilePathsFromCommand(
      `cat ${realFile}`,
      workspaceRoot,
      workspaceRoot,
    );
    expect(result).toEqual([realFile]);
  });

  it('skips directory candidates so they do not later cause EISDIR reads', async () => {
    // Pre-fix behavior: nestedDir would be returned and downstream readFile
    // would fail with EISDIR, producing a noisy WARN log line.
    const result = await extractFilePathsFromCommand(
      `find ${nestedDir} -name '*.ts'`,
      workspaceRoot,
      workspaceRoot,
    );
    expect(result).toEqual([]);
  });

  it('also skips the workspace root itself when used as a positional arg', async () => {
    const result = await extractFilePathsFromCommand(
      `ls -la ${workspaceRoot}`,
      workspaceRoot,
      workspaceRoot,
    );
    expect(result).toEqual([]);
  });

  it('returns the file when both a directory and a file are referenced together', async () => {
    const result = await extractFilePathsFromCommand(
      `grep -l "x" ${nestedDir} ${realFile}`,
      workspaceRoot,
      workspaceRoot,
    );
    expect(result).toEqual([realFile]);
  });

  it('resolves relative-path tokens against cwd', async () => {
    const result = await extractFilePathsFromCommand(
      `cat ${realFileRel}`,
      workspaceRoot,
      workspaceRoot,
    );
    expect(result).toEqual([realFile]);
  });

  it('ignores tokens that do not contain a path separator', async () => {
    // `head` and `-2` should not be treated as relative paths.
    const result = await extractFilePathsFromCommand(
      `head -2 ${realFile}`,
      workspaceRoot,
      workspaceRoot,
    );
    expect(result).toEqual([realFile]);
  });

  it('rejects absolute paths outside the workspace', async () => {
    const outsideTmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hookless-outside-'));
    try {
      const outsideFile = path.join(await fs.promises.realpath(outsideTmp), 'leak.txt');
      await fs.promises.writeFile(outsideFile, 'nope');
      const result = await extractFilePathsFromCommand(
        `cat ${outsideFile}`,
        workspaceRoot,
        workspaceRoot,
      );
      expect(result).toEqual([]);
    } finally {
      await fs.promises.rm(outsideTmp, { recursive: true, force: true });
    }
  });

  it('returns nothing when the referenced path does not exist on disk', async () => {
    const ghost = path.join(workspaceRoot, 'does', 'not', 'exist.ts');
    const result = await extractFilePathsFromCommand(
      `cat ${ghost}`,
      workspaceRoot,
      workspaceRoot,
    );
    expect(result).toEqual([]);
  });

  it('skips files inside excluded build artifact directories', async () => {
    const result = await extractFilePathsFromCommand(
      `cat ${excludedBuildFile}`,
      workspaceRoot,
      workspaceRoot,
    );
    expect(result).toEqual([]);
  });

  it('strips trailing punctuation from absolute path matches', async () => {
    // The extractor strips trailing );:, so a command like
    // `(cat /path/file);` still resolves to /path/file.
    const result = await extractFilePathsFromCommand(
      `(cat ${realFile});`,
      workspaceRoot,
      workspaceRoot,
    );
    expect(result).toEqual([realFile]);
  });
});

describe('HooklessAgentFileWatcher.captureBashPreEditSnapshots', () => {
  let workspaceRoot: string;
  let modifiedFile: string;
  let modifiedFileRel: string;

  beforeAll(async () => {
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hookless-seed-'));
    workspaceRoot = await fs.promises.realpath(tmp);
    const dir = path.join(workspaceRoot, 'packages', 'runtime', 'src');
    await fs.promises.mkdir(dir, { recursive: true });
    modifiedFile = path.join(dir, 'sdkOptionsBuilder.ts');
    await fs.promises.writeFile(modifiedFile, 'working tree (modified) content\n');
    modifiedFileRel = path.relative(workspaceRoot, modifiedFile);
  });

  afterAll(async () => {
    await fs.promises.rm(workspaceRoot, { recursive: true, force: true });
  });

  // Repro: a read-only `sed -n` against a file whose working-tree content
  // differs from its baseline must NOT mark the file as edited. Before the
  // fix, the cache miss tier-2 git-`startSha` fallback would supply the
  // committed (pre-modification) content, currentContent would differ, and
  // a session_files row would be inserted — even though the bash command
  // never wrote anything.
  it('seeds current disk content into the cache for files referenced by a Bash command', async () => {
    const watcher = new HooklessAgentFileWatcher();
    const cache = new FileSnapshotCache();
    // Skip startSession (no need to scan a real git repo for this test);
    // captureBashPreEditSnapshots does not require it.

    // Inject a watcher entry directly so we don't have to spin up chokidar.
    (watcher as any).watchers.set('session-1', {
      cache,
      watcher: { stop: vi.fn() },
      workspacePath: workspaceRoot,
    });

    const command = `/bin/zsh -lc "sed -n '1,5p' ${modifiedFileRel}"`;
    expect(cache.hasSnapshot(modifiedFile)).toBe(false);

    await watcher.captureBashPreEditSnapshots('session-1', workspaceRoot, command);

    expect(cache.hasSnapshot(modifiedFile)).toBe(true);
    expect(await cache.getBeforeState(modifiedFile)).toBe('working tree (modified) content\n');
  });

  it('preserves an existing cache entry rather than overwriting (seed-if-missing)', async () => {
    const watcher = new HooklessAgentFileWatcher();
    const cache = new FileSnapshotCache();

    // Pre-populate the cache as if an earlier write in this turn had set a
    // pre-edit baseline. The seed must not clobber it — that would erase the
    // baseline an in-flight write needs for its own attribution.
    cache.updateSnapshot(modifiedFile, 'pre-edit-baseline-from-earlier-write');

    (watcher as any).watchers.set('session-2', {
      cache,
      watcher: { stop: vi.fn() },
      workspacePath: workspaceRoot,
    });

    const command = `/bin/zsh -lc "cat ${modifiedFileRel}"`;
    await watcher.captureBashPreEditSnapshots('session-2', workspaceRoot, command);

    expect(await cache.getBeforeState(modifiedFile)).toBe('pre-edit-baseline-from-earlier-write');
  });

  it('is a no-op when no watcher entry exists for the session', async () => {
    const watcher = new HooklessAgentFileWatcher();
    // Should not throw, even though `watchers` has no entry for the session.
    await expect(
      watcher.captureBashPreEditSnapshots('unknown-session', workspaceRoot, `cat ${modifiedFile}`),
    ).resolves.toBeUndefined();
  });
});
