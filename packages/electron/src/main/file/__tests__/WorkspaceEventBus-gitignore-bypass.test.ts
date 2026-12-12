// @vitest-environment node
/**
 * Tests for gitignore bypass and replay buffer in WorkspaceEventBus.
 *
 * These tests mock fs.watch to control event dispatch and verify:
 * - Bypass set add/remove
 * - .md files pass through gitignore
 * - gitignoreBypassed flag is set correctly on dispatched events
 * - Replay buffer stores dropped events and replays on bypass registration
 * - OptimizedWorkspaceWatcher ignores bypassed events
 */

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import { gitSandboxEnv } from '../../services/testSupport/gitTestSandbox';

// ---------------------------------------------------------------------------
// Hoisted mocks — must run before vi.mock() factories
// ---------------------------------------------------------------------------

const {
  mockFsWatch,
  mockWatcherCallbacks,
  mockFsAccess,
  mockGitignoreReadFile,
  mockGitignoreReadFileSync,
  originalPlatform,
} = vi.hoisted(() => {
  // Force fs.watch recursive path (macOS/Windows) even on Linux CI,
  // since this test mocks fs.watch, not chokidar.
  const originalPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin', writable: true });
  const mockWatcherCallbacks: Array<(eventType: string, filename: string | null) => void> = [];
  const mockFsWatch = vi.fn((_path: string, _opts: any, callback: any) => {
    mockWatcherCallbacks.push(callback);
    return {
      close: vi.fn(),
      on: vi.fn().mockReturnThis(),
    };
  });

  const mockFsAccess = vi.fn(() => Promise.resolve());
  const mockGitignoreReadFile = vi.fn().mockRejectedValue(new Error('no .gitignore'));
  const mockGitignoreReadFileSync = vi.fn<(...args: any[]) => string>(() => {
    throw new Error('no .gitignore');
  });

  return {
    mockFsWatch,
    mockWatcherCallbacks,
    mockFsAccess,
    mockGitignoreReadFile,
    mockGitignoreReadFileSync,
    originalPlatform,
  };
});

// Mock fs module
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    watch: mockFsWatch,
    readFileSync: mockGitignoreReadFileSync,
  };
});

vi.mock('fs/promises', async () => {
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  return {
    ...actual,
    readFile: mockGitignoreReadFile,
    access: mockFsAccess,
  };
});

// Mock chokidar (not used on macOS/Windows but needs to be present)
vi.mock('chokidar', () => ({
  default: {
    watch: vi.fn(() => ({
      on: vi.fn().mockReturnThis(),
      close: vi.fn(),
      add: vi.fn(),
      unwatch: vi.fn(),
    })),
  },
}));

// Mock logger
vi.mock('../../utils/logger', () => ({
  logger: {
    main: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    workspaceWatcher: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
  },
}));

// Mock workspaceDetection to avoid electron/store imports
vi.mock('../../utils/workspaceDetection', () => ({
  isPathInWorkspace: (filePath: string, workspacePath: string) => {
    if (!filePath || !workspacePath) return false;
    return filePath === workspacePath || filePath.startsWith(workspacePath + '/') || filePath.startsWith(workspacePath + path.sep);
  },
}));

// Mock the `ignore` package with enough behavior for our test patterns.
vi.mock('ignore', () => {
  const createMatcher = () => {
    const rules: string[] = [];
    const matcher = {
      add: vi.fn((input: string | string[]) => {
        const lines = Array.isArray(input) ? input : String(input).split('\n');
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          rules.push(trimmed.replace(/^\//, '').replace(/\/$/, ''));
        }
        return matcher;
      }),
      ignores: (p: string) => {
        return rules.some((rule) => p === rule || p.startsWith(`${rule}/`));
      },
    };
    return matcher;
  };
  return { default: createMatcher };
});

// ---------------------------------------------------------------------------
// Import after mocks are set up
// ---------------------------------------------------------------------------

import {
  subscribe,
  unsubscribe,
  addGitignoreBypass,
  removeGitignoreBypass,
  clearGitignoreBypasses,
  hasGitignoreBypass,
  resetBus,
  setGitignoreChangeHandler,
  drainWorkspaceEvents,
} from '../WorkspaceEventBus';
import type { WorkspaceEventListener } from '../WorkspaceEventBus';
import { logger } from '../../utils/logger';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const WORKSPACE = '/Users/test/project';

function createListener(): WorkspaceEventListener & {
  changes: Array<{ path: string; type: string; bypassed?: boolean }>;
} {
  const changes: Array<{ path: string; type: string; bypassed?: boolean }> = [];
  return {
    changes,
    onChange: vi.fn((filePath: string, gitignoreBypassed?: boolean) => {
      changes.push({ path: filePath, type: 'change', bypassed: gitignoreBypassed });
    }),
    onAdd: vi.fn((filePath: string, gitignoreBypassed?: boolean) => {
      changes.push({ path: filePath, type: 'add', bypassed: gitignoreBypassed });
    }),
    onUnlink: vi.fn((filePath: string, gitignoreBypassed?: boolean) => {
      changes.push({ path: filePath, type: 'unlink', bypassed: gitignoreBypassed });
    }),
  };
}

/** Simulate an fs.watch event for the most recently created watcher. */
function fireWatchEvent(eventType: string, filename: string) {
  const cb = mockWatcherCallbacks[mockWatcherCallbacks.length - 1];
  if (!cb) throw new Error('No watcher callback registered');
  cb(eventType, filename);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('WorkspaceEventBus gitignore bypass', () => {
  beforeEach(() => {
    mockWatcherCallbacks.length = 0;
    mockFsWatch.mockClear();
    mockFsAccess.mockReset();
    mockFsAccess.mockResolvedValue(undefined);
    mockGitignoreReadFile.mockReset();
    mockGitignoreReadFile.mockResolvedValue('temp/\n');
    mockGitignoreReadFileSync.mockReset();
    mockGitignoreReadFileSync.mockReturnValue('temp/\n');
    setGitignoreChangeHandler(null);
    resetBus();
  });

  afterAll(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, writable: true });
  });

  afterEach(() => {
    setGitignoreChangeHandler(null);
    resetBus();
  });

  describe('bypass set management', () => {
    it('keeps an open-file bypass when legacy/session ownership is cleared', async () => {
      await subscribe(WORKSPACE, 'window', createListener());
      const file = `${WORKSPACE}/temp/custom.mockup.html`;
      addGitignoreBypass(WORKSPACE, file);
      addGitignoreBypass(WORKSPACE, file, 'open:window:one');
      addGitignoreBypass(WORKSPACE, file, 'open:window:two');
      clearGitignoreBypasses(WORKSPACE);
      removeGitignoreBypass(WORKSPACE, file);
      expect(hasGitignoreBypass(WORKSPACE, file)).toBe(true);
      removeGitignoreBypass(WORKSPACE, file, 'open:window:one');
      expect(hasGitignoreBypass(WORKSPACE, file)).toBe(true);
      removeGitignoreBypass(WORKSPACE, file, 'open:window:two');
      expect(hasGitignoreBypass(WORKSPACE, file)).toBe(false);
    });

    it('adds and removes bypass paths', async () => {
      const listener = createListener();
      await subscribe(WORKSPACE, 'test-sub', listener);

      addGitignoreBypass(WORKSPACE, `${WORKSPACE}/temp/bundle.js`);
      expect(hasGitignoreBypass(WORKSPACE, `${WORKSPACE}/temp/bundle.js`)).toBe(true);

      removeGitignoreBypass(WORKSPACE, `${WORKSPACE}/temp/bundle.js`);
      expect(hasGitignoreBypass(WORKSPACE, `${WORKSPACE}/temp/bundle.js`)).toBe(false);

      unsubscribe(WORKSPACE, 'test-sub');
    });

    it('returns false for non-existent bypass', async () => {
      const listener = createListener();
      await subscribe(WORKSPACE, 'test-sub', listener);

      expect(hasGitignoreBypass(WORKSPACE, `${WORKSPACE}/temp/nope.js`)).toBe(false);

      unsubscribe(WORKSPACE, 'test-sub');
    });

    it('handles bypass for non-existent workspace gracefully', () => {
      addGitignoreBypass('/nonexistent', '/nonexistent/file.js');
      expect(hasGitignoreBypass('/nonexistent', '/nonexistent/file.js')).toBe(false);
    });
  });

  describe('event dispatch with bypass', () => {
    it('reloads the workspace .gitignore matcher when the file changes', async () => {
      const listener = createListener();
      const onGitignoreChange = vi.fn();
      setGitignoreChangeHandler(onGitignoreChange);

      mockGitignoreReadFile.mockResolvedValue('build/\n');
      mockGitignoreReadFileSync.mockReturnValue('temp/\n');

      await subscribe(WORKSPACE, 'test-sub', listener);

      fireWatchEvent('change', 'temp/bundle.js');
      await drainWorkspaceEvents(WORKSPACE);
      expect(listener.onChange).toHaveBeenLastCalledWith(
        `${WORKSPACE}/temp/bundle.js`,
        undefined,
      );

      fireWatchEvent('change', '.gitignore');
      // Native delivery can yield after its 4ms budget, including under suite load.
      await drainWorkspaceEvents(WORKSPACE);
      fireWatchEvent('change', 'temp/bundle.js');
      await drainWorkspaceEvents(WORKSPACE);

      expect(onGitignoreChange).toHaveBeenCalledWith(WORKSPACE);
      expect(listener.changes.filter((change) => change.path.endsWith('temp/bundle.js'))).toHaveLength(1);
      expect(listener.changes.some((change) => change.path.endsWith('/.gitignore'))).toBe(true);

      unsubscribe(WORKSPACE, 'test-sub');
    });

    it('dispatches non-gitignored events without bypass flag', async () => {
      const listener = createListener();
      await subscribe(WORKSPACE, 'test-sub', listener);

      // src/app.ts is not gitignored
      fireWatchEvent('change', 'src/app.ts');

      expect(listener.onChange).toHaveBeenCalledWith(
        `${WORKSPACE}/src/app.ts`,
        undefined,
      );
      expect(listener.changes[0]?.bypassed).toBeUndefined();

      unsubscribe(WORKSPACE, 'test-sub');
    });

    it('drops gitignored events not in bypass set', async () => {
      const listener = createListener();
      await subscribe(WORKSPACE, 'test-sub', listener);

      // temp/ is gitignored, not bypassed
      fireWatchEvent('change', 'temp/bundle.js');

      expect(listener.onChange).not.toHaveBeenCalled();

      unsubscribe(WORKSPACE, 'test-sub');
    });

    it('dispatches bypassed gitignored events with flag', async () => {
      const listener = createListener();
      await subscribe(WORKSPACE, 'test-sub', listener);

      // Add bypass then fire event
      addGitignoreBypass(WORKSPACE, `${WORKSPACE}/temp/bundle.js`);
      fireWatchEvent('change', 'temp/bundle.js');

      expect(listener.onChange).toHaveBeenCalledWith(
        `${WORKSPACE}/temp/bundle.js`,
        true,
      );
      expect(listener.changes[0]?.bypassed).toBe(true);

      unsubscribe(WORKSPACE, 'test-sub');
    });

    it('dispatches .md files in gitignored dirs with bypass flag', async () => {
      const listener = createListener();
      await subscribe(WORKSPACE, 'test-sub', listener);

      // .md files always bypass gitignore (Condition 2)
      fireWatchEvent('change', 'temp/README.md');

      expect(listener.onChange).toHaveBeenCalledWith(
        `${WORKSPACE}/temp/README.md`,
        true,
      );

      unsubscribe(WORKSPACE, 'test-sub');
    });

    it('handles rename events (add/unlink) with bypass', async () => {
      const listener = createListener();
      await subscribe(WORKSPACE, 'test-sub', listener);

      addGitignoreBypass(WORKSPACE, `${WORKSPACE}/temp/output.js`);

      // Simulate a rename event — fs.access resolves means it's an add
      mockFsAccess.mockResolvedValue(undefined);
      fireWatchEvent('rename', 'temp/output.js');

      // Wait for the async fs.access check
      await vi.waitFor(() => {
        expect(listener.onAdd).toHaveBeenCalledWith(
          `${WORKSPACE}/temp/output.js`,
          true,
        );
      });

      unsubscribe(WORKSPACE, 'test-sub');
    });

    it('retries rename events before treating a delayed file as unlink', async () => {
      vi.useFakeTimers();

      const listener = createListener();
      await subscribe(WORKSPACE, 'test-sub', listener);

      addGitignoreBypass(WORKSPACE, `${WORKSPACE}/temp/output.js`);

      mockFsAccess
        .mockRejectedValueOnce(Object.assign(new Error('not yet visible'), { code: 'ENOENT' }))
        .mockRejectedValueOnce(Object.assign(new Error('still not visible'), { code: 'ENOENT' }))
        .mockResolvedValueOnce(undefined);

      fireWatchEvent('rename', 'temp/output.js');

      await vi.advanceTimersByTimeAsync(125);

      expect(listener.onAdd).toHaveBeenCalledWith(
        `${WORKSPACE}/temp/output.js`,
        true,
      );
      expect(listener.onUnlink).not.toHaveBeenCalled();

      unsubscribe(WORKSPACE, 'test-sub');
      vi.useRealTimers();
    });
  });

  describe('replay buffer', () => {
    it('replays dropped events when bypass is registered', async () => {
      const listener = createListener();
      await subscribe(WORKSPACE, 'test-sub', listener);

      // Fire event BEFORE bypass is registered — should be dropped
      fireWatchEvent('change', 'temp/bundle.js');
      await drainWorkspaceEvents(WORKSPACE);
      expect(listener.onChange).not.toHaveBeenCalled();

      // Now register bypass — should replay the dropped event
      addGitignoreBypass(WORKSPACE, `${WORKSPACE}/temp/bundle.js`);

      expect(listener.onChange).toHaveBeenCalledWith(
        `${WORKSPACE}/temp/bundle.js`,
        true,
      );

      unsubscribe(WORKSPACE, 'test-sub');
    });

    it('does not replay expired events', async () => {
      // Use fake timers throughout so Date.now() is controlled
      vi.useFakeTimers({ now: 1000000 });

      const listener = createListener();
      await subscribe(WORKSPACE, 'test-sub', listener);

      // Fire event at t=1000000
      fireWatchEvent('change', 'temp/bundle.js');
      expect(listener.onChange).not.toHaveBeenCalled();

      // Advance past TTL (5s)
      vi.advanceTimersByTime(6000);

      // Register bypass at t=1006000 — expired events should NOT replay
      addGitignoreBypass(WORKSPACE, `${WORKSPACE}/temp/bundle.js`);
      expect(listener.onChange).not.toHaveBeenCalled();

      unsubscribe(WORKSPACE, 'test-sub');
      vi.useRealTimers();
    });

    it('does not replay events for unrelated paths', async () => {
      const listener = createListener();
      await subscribe(WORKSPACE, 'test-sub', listener);

      // Drop event for temp/a.js
      fireWatchEvent('change', 'temp/a.js');

      // Register bypass for temp/b.js — should NOT replay temp/a.js
      addGitignoreBypass(WORKSPACE, `${WORKSPACE}/temp/b.js`);

      expect(listener.onChange).not.toHaveBeenCalled();

      unsubscribe(WORKSPACE, 'test-sub');
    });
  });

  describe('gitignored structure events for tree refresh', () => {
    it('dispatches gitignored add events to opt-in listeners with bypassed=true', async () => {
      const treeListener = createListener();
      treeListener.receiveGitignoredStructureEvents = true;
      const aiListener = createListener();
      await subscribe(WORKSPACE, 'tree-sub', treeListener);
      await subscribe(WORKSPACE, 'ai-sub', aiListener);

      // temp/ is gitignored and not in the bypass set. The agent just ran
      // `mkdir temp` (or similar) and the file-tree sidebar needs to know.
      mockFsAccess.mockResolvedValue(undefined);
      fireWatchEvent('rename', 'temp');

      await vi.waitFor(() => {
        expect(treeListener.onAdd).toHaveBeenCalledWith(
          `${WORKSPACE}/temp`,
          true,
        );
      });
      // AI/editor listener still drops gitignored adds it isn't tracking.
      expect(aiListener.onAdd).not.toHaveBeenCalled();

      unsubscribe(WORKSPACE, 'tree-sub');
      unsubscribe(WORKSPACE, 'ai-sub');
    });

    it('dispatches gitignored unlink events to opt-in listeners with bypassed=true', async () => {
      const treeListener = createListener();
      treeListener.receiveGitignoredStructureEvents = true;
      const aiListener = createListener();
      await subscribe(WORKSPACE, 'tree-sub', treeListener);
      await subscribe(WORKSPACE, 'ai-sub', aiListener);

      // The path no longer exists on disk -> unlink.
      mockFsAccess.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      fireWatchEvent('rename', 'temp');

      await vi.waitFor(() => {
        expect(treeListener.onUnlink).toHaveBeenCalledWith(
          `${WORKSPACE}/temp`,
          true,
        );
      });
      expect(aiListener.onUnlink).not.toHaveBeenCalled();

      unsubscribe(WORKSPACE, 'tree-sub');
      unsubscribe(WORKSPACE, 'ai-sub');
    });

    it('still drops gitignored change events for opt-in listeners', async () => {
      const treeListener = createListener();
      treeListener.receiveGitignoredStructureEvents = true;
      await subscribe(WORKSPACE, 'tree-sub', treeListener);

      // Content edits to gitignored files don't shape the tree, so still drop.
      fireWatchEvent('change', 'temp/bundle.js');

      expect(treeListener.onChange).not.toHaveBeenCalled();

      unsubscribe(WORKSPACE, 'tree-sub');
    });
  });

  describe('hardcoded ignores are never bypassed', () => {
    it('rejects bypass registration for excluded build artifact directories', async () => {
      const listener = createListener();
      await subscribe(WORKSPACE, 'test-sub', listener);

      addGitignoreBypass(WORKSPACE, `${WORKSPACE}/.build/output.d`);
      expect(hasGitignoreBypass(WORKSPACE, `${WORKSPACE}/.build/output.d`)).toBe(false);

      fireWatchEvent('change', '.build/output.d');
      expect(listener.onChange).not.toHaveBeenCalled();

      unsubscribe(WORKSPACE, 'test-sub');
    });

    it('always filters .git paths regardless of bypass', async () => {
      const listener = createListener();
      await subscribe(WORKSPACE, 'test-sub', listener);

      addGitignoreBypass(WORKSPACE, `${WORKSPACE}/.git/HEAD`);
      fireWatchEvent('change', '.git/HEAD');

      expect(listener.onChange).not.toHaveBeenCalled();

      unsubscribe(WORKSPACE, 'test-sub');
    });

    it('always filters .DS_Store regardless of bypass', async () => {
      const listener = createListener();
      await subscribe(WORKSPACE, 'test-sub', listener);

      addGitignoreBypass(WORKSPACE, `${WORKSPACE}/.DS_Store`);
      fireWatchEvent('change', '.DS_Store');

      expect(listener.onChange).not.toHaveBeenCalled();

      unsubscribe(WORKSPACE, 'test-sub');
    });
  });

  describe('folders excluded by .git/info/exclude', () => {
    const originalEnv = { ...process.env };
    let sandbox: string;
    let workspace: string;

    function replaceProcessEnv(next: NodeJS.ProcessEnv): void {
      for (const key of Object.keys(process.env)) if (!(key in next)) delete process.env[key];
      Object.assign(process.env, next);
    }

    beforeEach(async () => {
      const actualFs = await vi.importActual<typeof import('fs')>('fs');
      const actualFsPromises = await vi.importActual<typeof import('fs/promises')>('fs/promises');
      // A real repository: its ignore rules come from the files on disk.
      mockGitignoreReadFile.mockImplementation(actualFsPromises.readFile as never);
      mockGitignoreReadFileSync.mockImplementation(actualFs.readFileSync as never);
      sandbox = actualFs.realpathSync(actualFs.mkdtempSync(path.join(os.tmpdir(), 'nimbalyst-test-')));
      // The bus runs git itself: keep hook GIT_* and this machine's excludes out.
      replaceProcessEnv({ ...gitSandboxEnv(), HOME: path.join(sandbox, 'home'), XDG_CONFIG_HOME: path.join(sandbox, 'xdg') });
      workspace = path.join(sandbox, 'repo');
      actualFs.mkdirSync(workspace);
      execFileSync('git', ['init', '--initial-branch=main'], { cwd: workspace, stdio: 'pipe', env: gitSandboxEnv() });
      actualFs.writeFileSync(path.join(workspace, '.git', 'info', 'exclude'), '/scratch/\n');
    });

    afterEach(async () => {
      replaceProcessEnv(originalEnv);
      const actualFs = await vi.importActual<typeof import('fs')>('fs');
      actualFs.rmSync(sandbox, { recursive: true, force: true });
    });

    it('B7: an open file under an excluded folder still gets add and unlink events', async () => {
      const listener = createListener();
      await subscribe(workspace, 'test-sub', listener);
      const openFile = `${workspace}/scratch/open.txt`;
      addGitignoreBypass(workspace, openFile, 'open:window:one');

      mockFsAccess.mockResolvedValue(undefined);
      fireWatchEvent('rename', 'scratch/open.txt');
      fireWatchEvent('rename', 'scratch/other.txt');
      await drainWorkspaceEvents(workspace);

      // The sibling is excluded and not open, so only the open file arrives.
      expect(listener.changes).toEqual([{ path: openFile, type: 'add', bypassed: true }]);

      mockFsAccess.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      fireWatchEvent('rename', 'scratch/open.txt');
      await drainWorkspaceEvents(workspace);

      expect(listener.changes).toEqual([
        { path: openFile, type: 'add', bypassed: true },
        { path: openFile, type: 'unlink', bypassed: true },
      ]);
      unsubscribe(workspace, 'test-sub');
    });
  });
});

// Characterization of delivery order and timing the watcher-host split must keep (#2049).
describe('WorkspaceEventBus delivery order and drains (#2049)', () => {
  const root = path.resolve(WORKSPACE);
  const replayPath = path.join(root, 'temp/bundle.js').split(path.sep).join('/');
  const enoent = () => Object.assign(new Error('not yet visible'), { code: 'ENOENT' });

  beforeEach(() => {
    mockWatcherCallbacks.length = 0;
    mockFsWatch.mockClear();
    mockFsAccess.mockReset();
    mockFsAccess.mockResolvedValue(undefined);
    mockGitignoreReadFile.mockReset();
    mockGitignoreReadFile.mockResolvedValue('temp/\n');
    mockGitignoreReadFileSync.mockReset();
    mockGitignoreReadFileSync.mockReturnValue('temp/\n');
    setGitignoreChangeHandler(null);
    resetBus();
  });

  afterEach(() => {
    vi.useRealTimers();
    setGitignoreChangeHandler(null);
    resetBus();
  });

  it('CH-3: onObserved carries the push time before onX, for a live event, a queued burst event and a delayed rename', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const log: Array<[string, string, number?]> = [];
    await subscribe(root, 'codex', {
      onObserved: (event, file, at) => { log.push([`observed ${event}`, file, at]); },
      onChange: (file) => { log.push(['change', file]); },
      onAdd: (file) => { log.push(['add', file]); },
      onUnlink: (file) => { log.push(['unlink', file]); },
    });

    vi.setSystemTime(1_000);
    fireWatchEvent('change', 'src/live.ts');
    await drainWorkspaceEvents(root);
    expect(log).toEqual([['observed change', path.join(root, 'src/live.ts'), 1_000], ['change', path.join(root, 'src/live.ts')]]);

    log.length = 0;
    vi.setSystemTime(2_000);
    for (let i = 0; i < 200; i++) fireWatchEvent('change', `src/burst-${i}.ts`);
    const deliveredInline = log.filter(([kind]) => kind === 'change').length;
    // A duplicate of a queued event keeps the earliest push time.
    vi.setSystemTime(2_500);
    fireWatchEvent('change', 'src/burst-199.ts');
    vi.setSystemTime(3_000);
    await drainWorkspaceEvents(root);
    expect(deliveredInline).toBeLessThan(200);
    const observed = log.filter(([kind]) => kind === 'observed change');
    expect(observed).toHaveLength(200);
    expect(observed.filter(([, , at]) => at !== 2_000)).toEqual([]);
    expect(log.at(-2)).toEqual(['observed change', path.join(root, 'src/burst-199.ts'), 2_000]);
    expect(log.at(-1)).toEqual(['change', path.join(root, 'src/burst-199.ts')]);

    log.length = 0;
    mockFsAccess.mockRejectedValueOnce(enoent()).mockResolvedValueOnce(undefined);
    vi.setSystemTime(4_000);
    fireWatchEvent('rename', 'src/renamed.ts');
    vi.setSystemTime(5_000);
    await drainWorkspaceEvents(root);
    expect(log).toEqual([['observed add', path.join(root, 'src/renamed.ts'), 4_000], ['add', path.join(root, 'src/renamed.ts')]]);
  });

  it('CH-4: a replay reaches every listener as onChange(path, true), structure flag or not, and calls no onObserved', async () => {
    const editor = { ...createListener(), onObserved: vi.fn() };
    const tree = { ...createListener(), receiveGitignoredStructureEvents: true, onObserved: vi.fn() };
    await subscribe(root, 'editor', editor);
    await subscribe(root, 'tree', tree);

    fireWatchEvent('change', 'temp/bundle.js');
    await drainWorkspaceEvents(root);
    expect(editor.changes).toEqual([]);
    expect(tree.changes).toEqual([]);

    addGitignoreBypass(root, path.join(root, 'temp/bundle.js'));
    expect(vi.mocked(editor.onChange).mock.calls).toEqual([[replayPath, true]]);
    expect(vi.mocked(tree.onChange).mock.calls).toEqual([[replayPath, true]]);
    expect(editor.onObserved).not.toHaveBeenCalled();
    expect(tree.onObserved).not.toHaveBeenCalled();
  });

  it('CH-5: the gitignore handler runs before listeners get the .gitignore change itself', async () => {
    const order: string[] = [];
    setGitignoreChangeHandler(root => order.push(`handler ${root}`));
    await subscribe(root, 'test-sub', { ...createListener(), onChange: file => order.push(`change ${file}`) });

    fireWatchEvent('change', '.gitignore');
    await drainWorkspaceEvents(root);
    expect(order).toEqual([`handler ${root}`, `change ${path.join(root, '.gitignore')}`]);
  });

  it('CH-7: a drain without an entry resolves, and a drain waits for a pending rename probe to deliver', async () => {
    await expect(drainWorkspaceEvents('/Users/test/not-watched')).resolves.toBeUndefined();
    const listener = createListener();
    await subscribe(root, 'test-sub', listener);

    mockFsAccess.mockRejectedValueOnce(enoent()).mockResolvedValueOnce(undefined);
    fireWatchEvent('rename', 'src/new.ts');
    expect(listener.changes).toEqual([]);
    await drainWorkspaceEvents(root);
    expect(listener.changes).toEqual([{ path: path.join(root, 'src/new.ts'), type: 'add', bypassed: undefined }]);
  });

  it('D3: a replay goes through the guarded fan-out, so a throwing listener stops neither the others nor addGitignoreBypass', async () => {
    vi.mocked(logger.main.error).mockClear();
    const failure = new Error('Object has been destroyed');
    const closedWindow = { ...createListener(), onChange: vi.fn(() => { throw failure; }) };
    const editor = createListener();
    await subscribe(root, 'closed-window', closedWindow);
    await subscribe(root, 'editor', editor);
    fireWatchEvent('change', 'temp/bundle.js');
    await drainWorkspaceEvents(root);

    expect(() => addGitignoreBypass(root, path.join(root, 'temp/bundle.js'))).not.toThrow();
    expect(editor.changes).toEqual([{ path: replayPath, type: 'change', bypassed: true }]);
    expect(logger.main.error).toHaveBeenCalledWith('[WorkspaceEventBus] File listener failed:', failure);
    expect(hasGitignoreBypass(root, replayPath)).toBe(true);
  });

  it('PM1-3: a drain right after a burst waits for a rename queued behind the burst', async () => {
    const listener = createListener();
    await subscribe(root, 'codex', listener);

    mockFsAccess.mockRejectedValueOnce(enoent()).mockResolvedValueOnce(undefined);
    for (let i = 0; i < 200; i++) fireWatchEvent('change', `src/burst-${i}.ts`);
    fireWatchEvent('rename', 'src/moved.ts');
    await drainWorkspaceEvents(root);
    expect(listener.onAdd).toHaveBeenCalledWith(path.join(root, 'src/moved.ts'), undefined);
  });
});
