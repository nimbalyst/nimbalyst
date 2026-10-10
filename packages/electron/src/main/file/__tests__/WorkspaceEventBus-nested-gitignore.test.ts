// @vitest-environment node
/**
 * Tests for nested-repo .gitignore handling in WorkspaceEventBus.
 *
 * Covers issue #207: a non-git workspace root containing nested git repos.
 * The watcher must honor each nested repo's .gitignore so that build-output
 * trees the nested repo already excludes do not flood the watcher.
 *
 * These tests mock fs.watch (so events can be fired synthetically) but use
 * the real filesystem and real `ignore` package, so on-disk .git and .gitignore
 * files drive the behavior end-to-end.
 *
 * A backlog overflow keeps the native handle but loses the events it dropped,
 * which can include a .gitignore change; the rules on disk apply once the
 * overflow episode ends.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { assertGitSandbox, FIXTURE_IDENTITY_ARGS, gitSandboxEnv } from '../../services/testSupport/gitTestSandbox';

// ---------------------------------------------------------------------------
// Hoisted mocks — must run before vi.mock() factories
// ---------------------------------------------------------------------------

const { ignoredPredicates, addedWatchPaths } = vi.hoisted(() => ({
  ignoredPredicates: [] as Array<(filePath: string) => boolean>,
  addedWatchPaths: [] as string[],
}));

const { mockFsWatch, mockWatcherCallbacks, originalPlatform } = vi.hoisted(() => {
  // Force fs.watch recursive path (macOS/Windows) even on Linux CI,
  // since this test mocks fs.watch, not chokidar.
  const originalPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin', writable: true });
  const mockWatcherCallbacks: Array<(eventType: string, filename: string | null) => void> = [];
  const mockFsWatch = vi.fn((_path: string, _opts: unknown, callback: (eventType: string, filename: string | null) => void) => {
    mockWatcherCallbacks.push(callback);
    return {
      close: vi.fn(),
      on: vi.fn().mockReturnThis(),
    };
  });
  return { mockFsWatch, mockWatcherCallbacks, originalPlatform };
});

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return { ...actual, watch: mockFsWatch };
});

// Stub chokidar — not used on darwin but the import path runs.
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

// Record the `ignored` predicate the bus hands the native watcher. chokidar
// consults it on Linux to decide which folders to walk at all.
vi.mock('../WorkspaceNativeWatcher', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../WorkspaceNativeWatcher')>();
  return {
    ...actual,
    createWorkspaceNativeWatcher: (...args: Parameters<typeof actual.createWorkspaceNativeWatcher>) => {
      ignoredPredicates.push(args[3]);
      return actual.createWorkspaceNativeWatcher(...args);
    },
    // Paths the bus asks chokidar to (re)visit on Linux.
    addNativeWatchPath: (...args: Parameters<typeof actual.addNativeWatchPath>) => {
      addedWatchPaths.push(args[1]);
      return actual.addNativeWatchPath(...args);
    },
  };
});

// The faked darwin platform makes the availability probe run xcode-select,
// which Linux lacks. Every machine that runs this file has git: it runs git init.
vi.mock('../../utils/gitUtils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/gitUtils')>()),
  isGitAvailable: () => true,
}));

vi.mock('../../utils/logger', () => ({
  logger: {
    main: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    workspaceWatcher: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  },
}));

vi.mock('../../utils/workspaceDetection', () => ({
  isPathInWorkspace: (filePath: string, workspacePath: string) => {
    if (!filePath || !workspacePath) return false;
    return filePath === workspacePath || filePath.startsWith(workspacePath + '/');
  },
}));

import {
  subscribe,
  unsubscribe,
  resetBus,
  drainWorkspaceEvents,
  setGitignoreChangeHandler,
} from '../WorkspaceEventBus';
import type { WorkspaceEventListener } from '../WorkspaceEventBus';
import type { FileWatchHealth } from '../../../shared/fileWatchHealth';

function createListener(): WorkspaceEventListener & {
  changes: Array<{ path: string; type: string; bypassed?: boolean }>;
} {
  const changes: Array<{ path: string; type: string; bypassed?: boolean }> = [];
  return {
    changes,
    receiveGitignoredStructureEvents: false,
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

function fireWatchEvent(eventType: string, filename: string) {
  const cb = mockWatcherCallbacks[mockWatcherCallbacks.length - 1];
  if (!cb) throw new Error('No watcher callback registered');
  cb(eventType, filename);
}

/**
 * Build the issue #207 layout on disk:
 *   <workspace>/                 (no .git, no .gitignore)
 *     nested/.git/               (nested repo)
 *     nested/.gitignore          (lists "/rootfs")
 *     nested/src/app.ts
 *     nested/rootfs/etc/foo.txt
 */
function buildIssue207Layout(): { workspace: string; cleanup: () => void } {
  // Nest under an extra parent so the workspace is never a bare container dir
  // like /tmp, which the bus refuses to watch.
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nimbalyst-test-'));
  const parent = path.join(baseDir, 'parent');
  fs.mkdirSync(parent, { recursive: true });
  const workspace = fs.mkdtempSync(path.join(parent, 'wsbus-nested-'));
  const nested = path.join(workspace, 'nested');
  fs.mkdirSync(path.join(nested, '.git'), { recursive: true });
  fs.writeFileSync(path.join(nested, '.gitignore'), '/rootfs\n');
  fs.mkdirSync(path.join(nested, 'src'), { recursive: true });
  fs.writeFileSync(path.join(nested, 'src', 'app.ts'), '');
  fs.mkdirSync(path.join(nested, 'rootfs', 'etc'), { recursive: true });
  fs.writeFileSync(path.join(nested, 'rootfs', 'etc', 'foo.txt'), '');
  return {
    workspace,
    cleanup: () => fs.rmSync(baseDir, { recursive: true, force: true }),
  };
}

// The bus runs git itself, so its own environment is sandboxed: no inherited
// GIT_* from a hook, and HOME, XDG_CONFIG_HOME and git's config files point at
// an empty temp dir so this machine's excludes file cannot leak in.
const originalEnv = { ...process.env };
let sandbox: string;

function replaceProcessEnv(next: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) if (!(key in next)) delete process.env[key];
  Object.assign(process.env, next);
}

beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nimbalyst-gitenv-')));
  replaceProcessEnv({ ...gitSandboxEnv(), HOME: path.join(sandbox, 'home'), XDG_CONFIG_HOME: path.join(sandbox, 'xdg') });
});

afterEach(() => {
  replaceProcessEnv(originalEnv);
  fs.rmSync(sandbox, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe', env: gitSandboxEnv() });
}

/** A fresh repository at `<sandbox>/<name>`. */
function initRepo(name: string): string {
  const repo = path.join(sandbox, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '--initial-branch=main');
  return repo;
}

describe('WorkspaceEventBus nested-repo .gitignore (issue #207)', () => {
  let layout: { workspace: string; cleanup: () => void };

  beforeEach(() => {
    mockWatcherCallbacks.length = 0;
    mockFsWatch.mockClear();
    ignoredPredicates.length = 0;
    addedWatchPaths.length = 0;
    resetBus();
    layout = buildIssue207Layout();
  });

  afterEach(() => {
    resetBus();
    layout.cleanup();
  });

  afterAll(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, writable: true });
  });

  it('drops content events for files inside a nested-repo gitignored dir', async () => {
    const listener = createListener();
    await subscribe(layout.workspace, 'sub-1', listener);

    fireWatchEvent('change', 'nested/rootfs/etc/foo.txt');
    await drainWorkspaceEvents(layout.workspace);

    expect(listener.onChange).not.toHaveBeenCalled();
    unsubscribe(layout.workspace, 'sub-1');
  });

  it('still dispatches files outside the nested ignore', async () => {
    const listener = createListener();
    await subscribe(layout.workspace, 'sub-1', listener);

    fireWatchEvent('change', 'nested/src/app.ts');
    await drainWorkspaceEvents(layout.workspace);

    expect(listener.onChange).toHaveBeenCalledWith(
      path.join(layout.workspace, 'nested/src/app.ts'),
      undefined,
    );
    unsubscribe(layout.workspace, 'sub-1');
  });

  it('reloads a nested repo .gitignore when it changes on disk', async () => {
    const listener = createListener();
    await subscribe(layout.workspace, 'sub-1', listener);

    fireWatchEvent('change', 'nested/rootfs/etc/foo.txt');
    await drainWorkspaceEvents(layout.workspace);
    expect(listener.onChange).not.toHaveBeenCalled();

    fs.writeFileSync(path.join(layout.workspace, 'nested', '.gitignore'), '/dist\n');
    fireWatchEvent('change', 'nested/.gitignore');
    fireWatchEvent('change', 'nested/rootfs/etc/foo.txt');
    // Events past the watcher's per-batch time budget are delivered on a later
    // turn, and reloading the .gitignore can use that budget up on a busy machine.
    await drainWorkspaceEvents(layout.workspace);

    expect(listener.onChange).toHaveBeenCalledWith(
      path.join(layout.workspace, 'nested/rootfs/etc/foo.txt'),
      undefined,
    );
    unsubscribe(layout.workspace, 'sub-1');
  });

  /** A recording listener whose `recovered` resolves at the first `watching` after a `recovering`. */
  function episodeListener() {
    const listener = createListener();
    const states: FileWatchHealth[] = [];
    let resolve!: () => void;
    const recovered = new Promise<void>(done => { resolve = done; });
    listener.onHealthChanged = (health) => {
      states.push(health);
      if (health.state === 'watching' && states.some(state => state.state === 'recovering')) resolve();
    };
    return { listener, states, recovered };
  }

  /**
   * A checkout-sized storm that overflows the event backlog, then the end of
   * its episode. What `dropped` writes and fires queues behind the first 200
   * events, so the overflow drops it; with `afterFirstDrop` the episode's
   * first overflow has already happened and a second one drops it.
   */
  async function overflowDropping(episode: ReturnType<typeof episodeListener>, dropped: () => void, afterFirstDrop = false) {
    for (let i = 0; i < 200; i++) fireWatchEvent('change', `src/a-${i}.ts`);
    if (afterFirstDrop) for (let i = 0; i < 16_600; i++) fireWatchEvent('change', `src/z-${i}.ts`);
    dropped();
    for (let i = 0; i < 16_600; i++) fireWatchEvent('change', `src/b-${i}.ts`);
    await episode.recovered;
    await drainWorkspaceEvents(layout.workspace);
    // The handle was kept, and the rule changes never reached the bus.
    expect(mockFsWatch).toHaveBeenCalledTimes(1);
    expect(episode.states).toContainEqual(expect.objectContaining({ state: 'recovering', reason: 'event_queue_overflow' }));
    expect(episode.listener.changes.filter(change => /\/\.git(ignore)?$/.test(change.path))).toEqual([]);
    episode.listener.changes.length = 0;
  }

  /** The workspace root ignores generated/, which holds a file. */
  function ignoreGeneratedAtRoot() {
    fs.writeFileSync(path.join(layout.workspace, '.gitignore'), 'generated/\n');
    fs.mkdirSync(path.join(layout.workspace, 'generated'));
    fs.writeFileSync(path.join(layout.workspace, 'generated', 'api.ts'), 'export {}\n');
  }

  it('N1: honours a root .gitignore change that an overflow dropped once the episode ends', async () => {
    ignoreGeneratedAtRoot();
    const gitViews = vi.fn();
    setGitignoreChangeHandler(gitViews);
    const episode = episodeListener();
    await subscribe(layout.workspace, 'sub-1', episode.listener);
    fireWatchEvent('change', 'generated/api.ts');
    await drainWorkspaceEvents(layout.workspace);
    expect(episode.listener.changes).toEqual([]);

    // The branch the checkout lands on ignores dist/ instead of generated/.
    await overflowDropping(episode, () => {
      fs.writeFileSync(path.join(layout.workspace, '.gitignore'), 'dist/\n');
      fireWatchEvent('change', '.gitignore');
    });

    fireWatchEvent('change', 'generated/api.ts');
    fireWatchEvent('change', 'dist/app.js');
    await drainWorkspaceEvents(layout.workspace);
    expect(episode.listener.changes.map(change => change.path)).toEqual([path.join(layout.workspace, 'generated/api.ts')]);
    // Git views refresh as after a .gitignore edit the bus saw.
    expect(gitViews).toHaveBeenCalledExactlyOnceWith(layout.workspace);
    setGitignoreChangeHandler(null);
  });

  it('N1: watches a folder again once the rules an overflow dropped stop ignoring it', async () => {
    ignoreGeneratedAtRoot();
    const episode = episodeListener();
    await subscribe(layout.workspace, 'sub-1', episode.listener);
    // chokidar's walk asks about generated/ and prunes it.
    const ignored = ignoredPredicates[ignoredPredicates.length - 1];
    expect(ignored(path.join(layout.workspace, 'generated'))).toBe(true);
    addedWatchPaths.length = 0;

    await overflowDropping(episode, () => {
      fs.writeFileSync(path.join(layout.workspace, '.gitignore'), 'dist/\n');
      fireWatchEvent('change', '.gitignore');
    });

    // chokidar never revisits a pruned folder on its own.
    expect(addedWatchPaths).toEqual([path.join(layout.workspace, 'generated')]);
  });

  it('N1: honours a .gitignore change that a later overflow of the same episode dropped', async () => {
    ignoreGeneratedAtRoot();
    const episode = episodeListener();
    await subscribe(layout.workspace, 'sub-1', episode.listener);

    await overflowDropping(episode, () => {
      fs.writeFileSync(path.join(layout.workspace, '.gitignore'), 'dist/\n');
      fireWatchEvent('change', '.gitignore');
    }, true);
    expect(episode.states.filter(state => state.state === 'recovering')).toHaveLength(1);

    fireWatchEvent('change', 'generated/api.ts');
    await drainWorkspaceEvents(layout.workspace);
    expect(episode.listener.changes.map(change => change.path)).toEqual([path.join(layout.workspace, 'generated/api.ts')]);
  });

  it('N1: honours a nested repo .gitignore change that an overflow dropped once the episode ends', async () => {
    const episode = episodeListener();
    await subscribe(layout.workspace, 'sub-1', episode.listener);
    fireWatchEvent('change', 'nested/rootfs/etc/foo.txt');
    await drainWorkspaceEvents(layout.workspace);
    expect(episode.listener.changes).toEqual([]);

    await overflowDropping(episode, () => {
      fs.writeFileSync(path.join(layout.workspace, 'nested', '.gitignore'), '/dist\n');
      fireWatchEvent('change', 'nested/.gitignore');
    });

    fireWatchEvent('change', 'nested/rootfs/etc/foo.txt');
    fireWatchEvent('change', 'nested/dist/out.js');
    await drainWorkspaceEvents(layout.workspace);
    expect(episode.listener.changes.map(change => change.path)).toEqual([path.join(layout.workspace, 'nested/rootfs/etc/foo.txt')]);
  });

  it('N1: applies the rules of a nested repo whose creation an overflow dropped', async () => {
    const other = path.join(layout.workspace, 'other');
    fs.mkdirSync(path.join(other, 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(other, 'artifacts', 'out.txt'), '');
    fs.writeFileSync(path.join(other, 'main.ts'), '');
    const episode = episodeListener();
    await subscribe(layout.workspace, 'sub-1', episode.listener);
    fireWatchEvent('change', 'other/artifacts/out.txt');
    await drainWorkspaceEvents(layout.workspace);
    expect(episode.listener.changes.map(change => change.path)).toEqual([path.join(other, 'artifacts/out.txt')]);

    // A clone into other/ makes it a repo that ignores artifacts/.
    await overflowDropping(episode, () => {
      fs.mkdirSync(path.join(other, '.git'));
      fs.writeFileSync(path.join(other, '.gitignore'), 'artifacts/\n');
      fireWatchEvent('rename', 'other/.git');
      fireWatchEvent('rename', 'other/.gitignore');
    });

    fireWatchEvent('change', 'other/artifacts/out.txt');
    fireWatchEvent('change', 'other/main.ts');
    await drainWorkspaceEvents(layout.workspace);
    expect(episode.listener.changes.map(change => change.path)).toEqual([path.join(other, 'main.ts')]);
  });

  it('does not deliver structure events for nested-ignored paths to listeners that did not opt in', async () => {
    const listener = createListener();
    listener.receiveGitignoredStructureEvents = false;
    await subscribe(layout.workspace, 'sub-1', listener);

    fireWatchEvent('rename', 'nested/rootfs/etc/foo.txt');

    // Wait for the async exists-check inside the rename branch
    await drainWorkspaceEvents(layout.workspace);

    expect(listener.onAdd).not.toHaveBeenCalled();
    expect(listener.onUnlink).not.toHaveBeenCalled();
    unsubscribe(layout.workspace, 'sub-1');
  });

  it('delivers structure events for nested-ignored paths to listeners that opt in', async () => {
    const listener = createListener();
    listener.receiveGitignoredStructureEvents = true;
    await subscribe(layout.workspace, 'sub-1', listener);

    fireWatchEvent('rename', 'nested/rootfs/etc/foo.txt');

    await drainWorkspaceEvents(layout.workspace);

    // Path exists on disk, so the rename resolves to an `add`.
    expect(listener.onAdd).toHaveBeenCalledWith(
      path.join(layout.workspace, 'nested/rootfs/etc/foo.txt'),
      true,
    );
    unsubscribe(layout.workspace, 'sub-1');
  });
});

describe('WorkspaceEventBus .git/info/exclude and core.excludesFile', () => {
  beforeEach(() => {
    mockWatcherCallbacks.length = 0;
    mockFsWatch.mockClear();
    ignoredPredicates.length = 0;
    resetBus();
  });

  afterEach(() => {
    resetBus();
  });

  /** Subscribe, fire a content change per relative path, drain, and report what arrived. */
  async function deliveredChanges(workspace: string, ...relativePaths: string[]) {
    const listener = createListener();
    await subscribe(workspace, 'sub-1', listener);
    for (const relativePath of relativePaths) fireWatchEvent('change', relativePath);
    await drainWorkspaceEvents(workspace);
    const ignored = ignoredPredicates[ignoredPredicates.length - 1];
    return {
      delivered: listener.changes.map((change) => path.relative(workspace, change.path)),
      ignored: (relativePath: string) => ignored(path.join(workspace, relativePath)),
    };
  }

  it('B1: drops a folder excluded only by .git/info/exclude', async () => {
    const workspace = initRepo('repo');
    fs.writeFileSync(path.join(workspace, '.gitignore'), 'node_modules/\n');
    fs.writeFileSync(path.join(workspace, '.git', 'info', 'exclude'), '/scratch/\n');

    const { delivered, ignored } = await deliveredChanges(workspace, 'scratch/a.txt', 'docs/b.md');

    expect(delivered).toEqual(['docs/b.md']);
    expect(ignored('scratch')).toBe(true);
    expect(ignored('docs')).toBe(false);
  });

  it("B2: a linked worktree honours the main repository's info/exclude", async () => {
    const main = initRepo('main');
    assertGitSandbox(main);
    git(main, ...FIXTURE_IDENTITY_ARGS, 'commit', '--allow-empty', '-m', 'init');
    const workspace = path.join(sandbox, 'linked');
    git(main, 'worktree', 'add', '-b', 'feature', workspace);
    fs.writeFileSync(path.join(main, '.git', 'info', 'exclude'), '/scratch/\n');

    const { delivered, ignored } = await deliveredChanges(workspace, 'scratch/a.txt', 'docs/b.md');

    expect(delivered).toEqual(['docs/b.md']);
    expect(ignored('scratch')).toBe(true);
  });

  it('B3: honours core.excludesFile set in the repository config', async () => {
    const workspace = initRepo('repo');
    const excludesFile = path.join(sandbox, 'globalignore');
    fs.writeFileSync(excludesFile, '/scratch/\n');
    git(workspace, 'config', 'core.excludesFile', excludesFile);

    const { delivered, ignored } = await deliveredChanges(workspace, 'scratch/a.txt', 'docs/b.md');

    expect(delivered).toEqual(['docs/b.md']);
    expect(ignored('scratch')).toBe(true);
  });

  it('B3: with core.excludesFile unset, honours $XDG_CONFIG_HOME/git/ignore', async () => {
    const workspace = initRepo('repo');
    fs.mkdirSync(path.join(sandbox, 'xdg', 'git'), { recursive: true });
    fs.writeFileSync(path.join(sandbox, 'xdg', 'git', 'ignore'), '/scratch/\n');

    const { delivered, ignored } = await deliveredChanges(workspace, 'scratch/a.txt', 'docs/b.md');

    expect(delivered).toEqual(['docs/b.md']);
    expect(ignored('scratch')).toBe(true);
  });

  it('B3: when git fails, no excludes file applies and info/exclude still does', async () => {
    const workspace = initRepo('repo');
    fs.appendFileSync(path.join(workspace, '.git', 'config'), '[core\nbroken\n');
    fs.mkdirSync(path.join(sandbox, 'xdg', 'git'), { recursive: true });
    fs.writeFileSync(path.join(sandbox, 'xdg', 'git', 'ignore'), '/fromglobal/\n');
    fs.writeFileSync(path.join(workspace, '.git', 'info', 'exclude'), '/scratch/\n');

    const { delivered } = await deliveredChanges(workspace, 'fromglobal/a.txt', 'scratch/a.txt', 'docs/b.md');

    expect(delivered).toEqual(['fromglobal/a.txt', 'docs/b.md']);
  });

  it('applies the global excludes file inside checkouts only, as git does', async () => {
    const workspace = path.join(sandbox, 'plain');
    const clone = path.join(workspace, 'clone');
    fs.mkdirSync(clone, { recursive: true });
    git(clone, 'init', '--initial-branch=main');
    fs.mkdirSync(path.join(sandbox, 'xdg', 'git'), { recursive: true });
    fs.writeFileSync(path.join(sandbox, 'xdg', 'git', 'ignore'), '/scratch/\n');

    const { delivered } = await deliveredChanges(workspace, 'scratch/a.txt', 'clone/scratch/b.txt', 'clone/src/c.txt');

    expect(delivered).toEqual(['scratch/a.txt', 'clone/src/c.txt']);
  });

  it('B4: a .gitignore negation re-includes a path info/exclude ignores', async () => {
    const workspace = initRepo('repo');
    fs.writeFileSync(path.join(workspace, '.git', 'info', 'exclude'), '*.log\n');
    fs.writeFileSync(path.join(workspace, '.gitignore'), '!keep.log\n');

    const { delivered } = await deliveredChanges(workspace, 'x.log', 'keep.log');

    expect(delivered).toEqual(['keep.log']);
  });

  it('B5: without a root .gitignore, the fallback patterns and info/exclude both apply', async () => {
    const workspace = initRepo('repo');
    fs.writeFileSync(path.join(workspace, '.git', 'info', 'exclude'), '/scratch/\n');

    const { delivered, ignored } = await deliveredChanges(
      workspace, '.turbo/cache.txt', 'scratch/a.txt', 'docs/b.md',
    );

    expect(delivered).toEqual(['docs/b.md']);
    expect(ignored('.turbo')).toBe(true);
    expect(ignored('scratch')).toBe(true);
  });

  it("B6: a nested checkout follows its own repository's info/exclude", async () => {
    const workspace = initRepo('repo');
    const clone = path.join(workspace, 'clone');
    fs.mkdirSync(clone);
    git(clone, 'init', '--initial-branch=main');
    fs.writeFileSync(path.join(clone, '.git', 'info', 'exclude'), '/cache/\n');

    const { delivered, ignored } = await deliveredChanges(workspace, 'clone/cache/x.txt', 'clone/src/y.txt');

    expect(delivered).toEqual(['clone/src/y.txt']);
    expect(ignored('clone/cache')).toBe(true);
    expect(ignored('clone/src')).toBe(false);
  });

  it.each([
    ['.git/info/exclude', (workspace: string) => fs.writeFileSync(path.join(workspace, '.git', 'info', 'exclude'), '/nimbalyst-local/\n/scratch/\n')],
    ['.gitignore', (workspace: string) => fs.writeFileSync(path.join(workspace, '.gitignore'), 'nimbalyst-local/\nscratch/\n')],
  ])('keeps walking nimbalyst-local/ when %s ignores it, so plans created later are seen on Linux', async (_source, ignoreIt) => {
    const workspace = initRepo('repo');
    fs.writeFileSync(path.join(workspace, '.gitignore'), 'node_modules/\n');
    ignoreIt(workspace);

    const { delivered, ignored } = await deliveredChanges(workspace, 'nimbalyst-local/plans/new.md', 'nimbalyst-local/plans/data.bin', 'scratch/a.md');

    expect(ignored('nimbalyst-local')).toBe(false);
    expect(ignored('nimbalyst-local/plans')).toBe(false);
    expect(ignored('nimbalyst-local/plans/new.md')).toBe(false);
    expect(ignored('nimbalyst-local/attachments')).toBe(true);
    // Other ignored folders are still pruned, and non-Markdown is still filtered.
    expect(ignored('scratch')).toBe(true);
    expect(delivered).toEqual(['nimbalyst-local/plans/new.md', 'scratch/a.md']);
  });

  it("a nested checkout's own .gitignore negation wins over the global excludes file", async () => {
    const workspace = initRepo('repo');
    fs.mkdirSync(path.join(sandbox, 'xdg', 'git'), { recursive: true });
    fs.writeFileSync(path.join(sandbox, 'xdg', 'git', 'ignore'), '*.log\n');
    const clone = path.join(workspace, 'clone');
    fs.mkdirSync(clone);
    git(clone, 'init', '--initial-branch=main');
    fs.writeFileSync(path.join(clone, '.gitignore'), '!keep.log\n');

    const { delivered } = await deliveredChanges(workspace, 'x.log', 'clone/x.log', 'clone/keep.log');

    expect(delivered).toEqual(['clone/keep.log']);
  });

  it("a nested checkout uses its own core.excludesFile, not the workspace's", async () => {
    const workspace = initRepo('repo');
    const workspaceExcludes = path.join(sandbox, 'workspace-ignore');
    fs.writeFileSync(workspaceExcludes, '/build-cache/\n');
    git(workspace, 'config', 'core.excludesFile', workspaceExcludes);
    const clone = path.join(workspace, 'clone');
    fs.mkdirSync(clone);
    git(clone, 'init', '--initial-branch=main');
    const cloneExcludes = path.join(sandbox, 'clone-ignore');
    fs.writeFileSync(cloneExcludes, '/cache/\n');
    git(clone, 'config', 'core.excludesFile', cloneExcludes);

    const { ignored } = await deliveredChanges(workspace, 'clone/src/y.txt');

    // The clone's excludes file is resolved with git in the background.
    await vi.waitFor(() => expect(ignored('clone/cache')).toBe(true));
    expect(ignored('clone/build-cache')).toBe(false);
    expect(ignored('build-cache')).toBe(true);
  });
});

/**
 * An umbrella repo that ignores the separate clones inside it. Its own rules
 * stop at each clone's boundary, as in git: a clone's files follow the clone's
 * `.gitignore`. The umbrella's own linked worktrees keep the umbrella's rules.
 *
 *   <workspace>/.git/                       (umbrella repo)
 *   <workspace>/.gitignore                  ("/clone/", "/member/", "/build/", "/.claude/")
 *   <workspace>/clone/.git/ + .gitignore    (separate clone, ignores "/dist")
 *   <workspace>/member/.git                 (linked worktree of another repo)
 *   <workspace>/build/out.js                (plain ignored output)
 *   <workspace>/.claude/worktrees/agent/    (linked worktree of the umbrella)
 */
function buildUmbrellaLayout(): { workspace: string; cleanup: () => void } {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nimbalyst-test-'));
  const parent = path.join(baseDir, 'parent');
  fs.mkdirSync(parent, { recursive: true });
  const workspace = fs.mkdtempSync(path.join(parent, 'wsbus-umbrella-'));
  const write = (rel: string, content = '') => {
    fs.mkdirSync(path.dirname(path.join(workspace, rel)), { recursive: true });
    fs.writeFileSync(path.join(workspace, rel), content);
  };
  const linkWorktree = (rel: string, gitDir: string) => {
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    write(`${rel}/.git`, `gitdir: ${gitDir}\n`);
  };
  fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
  write('.gitignore', '/clone/\n/member/\n/build/\n/.claude/\n');
  fs.mkdirSync(path.join(workspace, 'clone', '.git'), { recursive: true });
  write('clone/.gitignore', '/dist\n');
  write('clone/src/app.ts');
  write('clone/dist/bundle.js');
  write('build/out.js');
  linkWorktree('member', path.join(baseDir, 'other-repo', '.git', 'worktrees', 'member'));
  write('member/src/api.ts');
  linkWorktree('.claude/worktrees/agent', path.join(workspace, '.git', 'worktrees', 'agent'));
  write('.claude/worktrees/agent/src/agent.ts');
  return { workspace, cleanup: () => fs.rmSync(baseDir, { recursive: true, force: true }) };
}

describe('WorkspaceEventBus umbrella repo with ignored clones', () => {
  let layout: { workspace: string; cleanup: () => void };

  beforeEach(() => {
    mockWatcherCallbacks.length = 0;
    mockFsWatch.mockClear();
    resetBus();
    layout = buildUmbrellaLayout();
  });

  afterEach(() => {
    resetBus();
    layout.cleanup();
  });

  it("delivers a clone's files and another repo's worktree, by their own rules", async () => {
    const listener = createListener();
    await subscribe(layout.workspace, 'sub-1', listener);

    fireWatchEvent('change', 'clone/src/app.ts');
    fireWatchEvent('change', 'member/src/api.ts');
    fireWatchEvent('change', 'clone/dist/bundle.js');
    await drainWorkspaceEvents(layout.workspace);

    expect(listener.changes.map((change) => change.path)).toEqual([
      path.join(layout.workspace, 'clone/src/app.ts'),
      path.join(layout.workspace, 'member/src/api.ts'),
    ]);
    unsubscribe(layout.workspace, 'sub-1');
  });

  it("keeps dropping the umbrella's ignored output and its own linked worktrees", async () => {
    const listener = createListener();
    await subscribe(layout.workspace, 'sub-1', listener);

    fireWatchEvent('change', 'build/out.js');
    fireWatchEvent('change', '.claude/worktrees/agent/src/agent.ts');
    await drainWorkspaceEvents(layout.workspace);

    expect(listener.onChange).not.toHaveBeenCalled();
    unsubscribe(layout.workspace, 'sub-1');
  });
});
