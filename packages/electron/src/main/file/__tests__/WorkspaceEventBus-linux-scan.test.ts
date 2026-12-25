// @vitest-environment node
// Real chokidar on a real tree: the other bus tests mock chokidar, which hides
// its `ready` counting. On Linux the bus adds expanded and bypassed paths to a
// handle whose initial scan may still be running, and `watching` must still
// mean the scan covered the tree (#2014).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const recorded = vi.hoisted(() => ({ handles: [] as any[] }));

vi.mock('chokidar', async (importOriginal) => {
  const actual: any = await importOriginal();
  const real = actual.default ?? actual;
  return {
    ...actual,
    default: {
      ...real,
      watch: (...args: any[]) => {
        const watcher = real.watch(...args);
        recorded.handles.push(watcher);
        return watcher;
      },
    },
  };
});
const nested = vi.hoisted(() => ({ list: undefined as undefined | ((root: string) => Promise<string[]>) }));
vi.mock('../../utils/gitUtils', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    listIgnoredNestedRepositories: (root: string) => nested.list ? nested.list(root) : actual.listIgnoredNestedRepositories(root),
  };
});
vi.mock('../../utils/logger', () => ({
  logger: {
    main: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    workspaceWatcher: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  },
}));
vi.mock('../../utils/workspaceDetection', () => ({
  isPathInWorkspace: (filePath: string, workspacePath: string) =>
    !!filePath && !!workspacePath && (filePath === workspacePath || filePath.startsWith(workspacePath + '/')),
}));

import { subscribe, unsubscribe, addGitignoreBypass, removeGitignoreBypass, hasGitignoreBypass, addWatchedPath, resetBus } from '../WorkspaceEventBus';
import type { WorkspaceEventListener } from '../WorkspaceEventBus';
import { logger } from '../../utils/logger';
import type { FileWatchHealth } from '../../../shared/fileWatchHealth';
import { createProjectSyncWatch } from '../../services/sync/projectSyncWatch';
import { gitSandboxEnv } from '../../services/testSupport/gitTestSandbox';

const DIRS = 400;
// The root plus d<i> and d<i>/inner.
const FULL = 1 + DIRS * 2;
let root: string;

const enospc = () => Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
const noEvents = { onAdd() {}, onChange() {}, onUnlink() {} };

function watchedDirs(handle: any): number {
  return Object.keys(handle.getWatched()).filter((dir) => dir === root || dir.startsWith(root + '/')).length;
}

describe.skipIf(process.platform !== 'linux')('WorkspaceEventBus on Linux: watching means the scan finished', () => {
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/var/tmp', 'bus-linux-scan-'));
    for (let d = 0; d < DIRS; d++) {
      const dir = path.join(root, `d${d}`, 'inner');
      fs.mkdirSync(dir, { recursive: true });
      for (let f = 0; f < 10; f++) fs.writeFileSync(path.join(dir, `f${f}.md`), 'x');
    }
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  afterEach(async () => {
    resetBus();
    vi.useRealTimers();
    recorded.handles.length = 0;
    nested.list = undefined;
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  it.each([
    ['a file an agent is about to create', (p: string) => addGitignoreBypass(root, p), 'agent-will-create.md'],
    ['an expanded folder that no longer exists', (p: string) => addWatchedPath(root, p), 'removed-folder'],
  ])('stays starting when %s is registered during the first scan', async (_label, register, name) => {
    let dirsAtWatching: number | undefined;
    await subscribe(root, 'scan', {
      ...noEvents,
      onHealthChanged: (health) => {
        if (health.state === 'watching' && dirsAtWatching === undefined) dirsAtWatching = watchedDirs(recorded.handles.at(-1));
      },
    });
    // subscribe() has returned, so the handle is installed and its scan is running.
    register(path.join(root, name));
    await vi.waitFor(() => expect(dirsAtWatching).toBeDefined(), { timeout: 10_000, interval: 20 });
    expect(dirsAtWatching).toBe(FULL);
  });

  it('C5: keeps an overflowed first scan until it finishes when a path it cannot stat is registered during the episode', async () => {
    const states: FileWatchHealth[] = [];
    let dirsAtWatching: number | undefined;
    await subscribe(root, 'scan', {
      ...noEvents,
      onHealthChanged: (health) => {
        states.push(health);
        if (health.state === 'watching' && dirsAtWatching === undefined) dirsAtWatching = watchedDirs(recorded.handles.at(-1));
      },
    });
    // The scan is running; a storm overflows the event backlog before it finishes.
    for (let i = 0; i < 16_600; i++) recorded.handles[0].emit('change', path.join(root, `storm-${i}.md`));
    expect(states.at(-1)).toMatchObject({ state: 'recovering', reason: 'event_queue_overflow' });
    addGitignoreBypass(root, path.join(root, 'agent-will-create.md'));
    await vi.waitFor(() => expect(dirsAtWatching).toBeDefined(), { timeout: 10_000, interval: 20 });
    expect(dirsAtWatching).toBe(FULL);
    expect(recorded.handles).toHaveLength(1);
  });

  it('keeps a retry with a stale bypass path starting until its scan finishes, so ENOSPC keeps escalating', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const states: FileWatchHealth[] = [];
    const capacityDelays: number[] = [];
    await subscribe(root, 'scan', {
      ...noEvents,
      onHealthChanged: (health) => {
        states.push(health);
        if (health.state === 'recovering' && health.reason === 'ENOSPC') capacityDelays.push(health.nextRetryAt! - Date.now());
      },
    });
    await vi.waitFor(() => expect(states.at(-1)?.state).toBe('watching'), { timeout: 10_000, interval: 20 });
    expect(watchedDirs(recorded.handles[0])).toBe(FULL);

    // An agent edited a file that was later deleted; its bypass stays registered.
    addGitignoreBypass(root, path.join(root, 'deleted-by-agent.md'));
    vi.mocked(logger.main.warn).mockClear();
    recorded.handles[0].emit('error', enospc());
    await new Promise((resolve) => setImmediate(resolve));
    vi.advanceTimersByTime(60_000);

    // Fail the retry 75 s into its scan, while the scan is still running.
    await new Promise<void>((resolve, reject) => {
      const probe = () => {
        const retry = recorded.handles[1];
        const dirs = retry ? watchedDirs(retry) : 0;
        if (dirs >= FULL) return reject(new Error('the retry scan finished before the probe saw it running'));
        if (dirs > 1) {
          vi.setSystemTime(Date.now() + 75_000);
          retry.emit('error', enospc());
          return resolve();
        }
        setImmediate(probe);
      };
      probe();
    });

    expect(states.filter((health) => health.state === 'watching' && health.generation > 1)).toEqual([]);
    expect(capacityDelays).toEqual([60_000, 300_000]);
    const limitWarnings = vi.mocked(logger.main.warn).mock.calls.filter(([message]) => String(message).includes('watch limit'));
    expect(limitWarnings).toHaveLength(1);
  });
  it('covers an ignored clone with its own depth budget by the time it publishes watching', async () => {
    const workspace = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/var/tmp', 'bus-linux-clone-'));
    try {
      fs.mkdirSync(path.join(workspace, '.git'));
      fs.writeFileSync(path.join(workspace, '.gitignore'), '/clone/\n');
      const clone = path.join(workspace, 'clone');
      fs.mkdirSync(path.join(clone, '.git'), { recursive: true });
      // Ten levels below the clone: past the root scan's depth budget, within the clone's own.
      let deep = path.join(clone, 'src');
      for (let level = 0; level < 9; level++) deep = path.join(deep, `l${level}`);
      fs.mkdirSync(deep, { recursive: true });
      // git takes a while to list ignored clones; the root scan is quick.
      nested.list = async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return [clone];
      };
      const watchedUnder = () => Object.keys(recorded.handles.at(-1).getWatched()).filter((dir) => dir.startsWith(clone + '/')).length;
      const added: string[] = [];
      let dirsAtWatching: number | undefined;
      await subscribe(workspace, 'clone-scan', {
        ...noEvents,
        onAdd: (filePath: string) => added.push(filePath),
        onHealthChanged: (health) => {
          if (health.state === 'watching' && dirsAtWatching === undefined) dirsAtWatching = watchedUnder();
        },
      });
      await vi.waitFor(() => expect(dirsAtWatching).toBeDefined(), { timeout: 10_000, interval: 20 });
      expect(dirsAtWatching).toBe(watchedUnder());
      const created = path.join(deep, 'generated.ts');
      fs.writeFileSync(created, 'x');
      await vi.waitFor(() => expect(added).toContain(created), { timeout: 5_000, interval: 20 });
    } finally {
      resetBus();
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});

// chokidar never walks a folder its `ignored` callback rejects, so a bypassed
// file inside one is watched only through the bus's explicit adds (#2049).
describe.skipIf(process.platform !== 'linux')('WorkspaceEventBus on Linux: paths under pruned folders (#2049)', () => {
  const originalEnv = { ...process.env };
  let rowRoot: string;
  let envSandbox: string;

  type Recorded = [type: string, file: string, bypassed: boolean | undefined];
  function recorder(): { events: Recorded[]; listener: WorkspaceEventListener } {
    const events: Recorded[] = [];
    return {
      events,
      listener: {
        onAdd: (file, bypassed) => { events.push(['add', file, bypassed]); },
        onChange: (file, bypassed) => { events.push(['change', file, bypassed]); },
        onUnlink: (file, bypassed) => { events.push(['unlink', file, bypassed]); },
      },
    };
  }

  function replaceProcessEnv(next: NodeJS.ProcessEnv): void {
    for (const key of Object.keys(process.env)) if (!(key in next)) delete process.env[key];
    Object.assign(process.env, next);
  }

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitOpts = { timeout: 8_000, interval: 20 };

  async function subscribeWatching(id: string, listener: WorkspaceEventListener): Promise<FileWatchHealth[]> {
    const states: FileWatchHealth[] = [];
    await subscribe(rowRoot, id, { ...listener, onHealthChanged: (health) => { states.push(health); } });
    await vi.waitFor(() => expect(states.at(-1)?.state).toBe('watching'), waitOpts);
    return states;
  }

  /** chokidar has set up a watch for `file` on `handle`. */
  async function untilWatched(handle: any, file: string): Promise<void> {
    await vi.waitFor(() => expect(handle.getWatched()[path.dirname(file)] ?? []).toContain(path.basename(file)), waitOpts);
    // chokidar arms the file's watcher just after it lists it.
    await sleep(100);
  }

  beforeEach(() => {
    envSandbox = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/var/tmp', 'bus-linux-env-')));
    // The bus runs git itself: keep hook GIT_* and this machine's excludes out.
    replaceProcessEnv({ ...gitSandboxEnv(), HOME: path.join(envSandbox, 'home'), XDG_CONFIG_HOME: path.join(envSandbox, 'xdg') });
    rowRoot = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/var/tmp', 'bus-linux-rows-')));
    fs.writeFileSync(path.join(rowRoot, '.gitignore'), 'tmp/\nnimbalyst-local/\n');
    for (const dir of ['tmp', 'nimbalyst-local', 'src']) fs.mkdirSync(path.join(rowRoot, dir));
  });

  afterEach(async () => {
    resetBus();
    recorded.handles.length = 0;
    replaceProcessEnv(originalEnv);
    await sleep(50);
    fs.rmSync(rowRoot, { recursive: true, force: true });
    fs.rmSync(envSandbox, { recursive: true, force: true });
  });

  it('PM1-1: a dropped add under a walked ignored folder reaches every listener when a listener adds its bypass inside the fan-out', async () => {
    const saved = vi.fn();
    const watch = createProjectSyncWatch(rowRoot, 'project-sync', { addGitignoreBypass, removeGitignoreBypass }, {
      saved, deleted: vi.fn(), isOwnWrite: () => false, wikiCreated: vi.fn(),
    });
    await subscribe(rowRoot, 'project-sync', watch.listener);
    const session = recorder();
    await subscribeWatching('session', session.listener);

    // An agent writes a wiki page into the gitignored but walked nimbalyst-local/.
    const page = path.join(rowRoot, 'nimbalyst-local', 'page.html');
    fs.writeFileSync(page, '<p>agent</p>');
    await vi.waitFor(() => expect(session.events).toContainEqual(['add', page, true]), waitOpts);
    expect(session.events.filter(([type]) => type === 'add')).toEqual([['add', page, true]]);
    expect(hasGitignoreBypass(rowRoot, page)).toBe(true);
    expect(saved).toHaveBeenCalledWith(page, 'add');

    unsubscribe(rowRoot, 'project-sync');
    watch.dispose();
  }, 20_000);

  it('PM1-2: an open file inside a pruned folder reports an agent write once its bypass is added', async () => {
    const file = path.join(rowRoot, 'tmp', 'out.log');
    fs.writeFileSync(file, 'build output\n');
    const editor = recorder();
    await subscribeWatching('editor', editor.listener);

    addGitignoreBypass(rowRoot, file, 'open:window:one');
    await untilWatched(recorded.handles[0], file);
    fs.appendFileSync(file, 'agent\n');
    await vi.waitFor(() => expect(editor.events).toContainEqual(['change', file, true]), waitOpts);
  }, 20_000);

  it('PM1-8: paths registered before the handle exists are watched by it and by its replacement', async () => {
    const file = path.join(rowRoot, 'tmp', 'out.log');
    fs.writeFileSync(file, 'build output\n');
    // Deeper than the scan's depth limit: only the expanded folder's own add watches it.
    const deepDir = path.join(rowRoot, 'src', ...Array.from({ length: 12 }, (_, i) => `level${i}`));
    fs.mkdirSync(deepDir, { recursive: true });
    const deepFile = path.join(deepDir, 'deep.ts');
    fs.writeFileSync(deepFile, 'x\n');
    const editor = recorder();
    const states: FileWatchHealth[] = [];

    const subscribing = subscribe(rowRoot, 'editor', { ...editor.listener, onHealthChanged: (health) => { states.push(health); } });
    // A restored expanded folder and a restored tab register while git still runs for the create.
    addWatchedPath(rowRoot, deepDir);
    addGitignoreBypass(rowRoot, file, 'open:window:one');
    expect(recorded.handles).toHaveLength(0);
    await subscribing;
    await vi.waitFor(() => expect(states.at(-1)?.state).toBe('watching'), waitOpts);

    await untilWatched(recorded.handles[0], file);
    await untilWatched(recorded.handles[0], deepFile);
    fs.appendFileSync(file, 'first\n');
    fs.appendFileSync(deepFile, 'first\n');
    await vi.waitFor(() => {
      expect(editor.events).toContainEqual(['change', file, true]);
      expect(editor.events).toContainEqual(['change', deepFile, undefined]);
    }, waitOpts);

    editor.events.length = 0;
    recorded.handles[0].emit('error', Object.assign(new Error('EMFILE'), { code: 'EMFILE' }));
    await vi.waitFor(() => expect(states.at(-1)).toMatchObject({ state: 'watching', generation: 3 }), waitOpts);
    expect(recorded.handles).toHaveLength(2);
    await untilWatched(recorded.handles[1], file);
    await untilWatched(recorded.handles[1], deepFile);
    fs.appendFileSync(file, 'second\n');
    fs.appendFileSync(deepFile, 'second\n');
    await vi.waitFor(() => {
      expect(editor.events).toContainEqual(['change', file, true]);
      expect(editor.events).toContainEqual(['change', deepFile, undefined]);
    }, waitOpts);
  }, 30_000);

  it('PM2-3a: a bypass registered before its file exists watches the file once it is registered again', async () => {
    const editor = recorder();
    await subscribeWatching('editor', editor.listener);
    const file = path.join(rowRoot, 'tmp', 'new.log');

    // A bash command names the file before it exists.
    addGitignoreBypass(rowRoot, file);
    await sleep(300);
    fs.writeFileSync(file, '1\n');
    await sleep(400);
    // The tracker records the next edit, with the same owner.
    addGitignoreBypass(rowRoot, file);
    await untilWatched(recorded.handles[0], file);
    fs.appendFileSync(file, '2\n');
    await vi.waitFor(() => expect(editor.events).toContainEqual(['change', file, true]), waitOpts);
  }, 20_000);

  it('PM2-3b: a bypassed file deleted and recreated is watched again once it is registered again', async () => {
    const file = path.join(rowRoot, 'tmp', 'old.log');
    fs.writeFileSync(file, 'x\n');
    const editor = recorder();
    await subscribeWatching('editor', editor.listener);
    addGitignoreBypass(rowRoot, file, 'open:window:one');
    await untilWatched(recorded.handles[0], file);
    fs.appendFileSync(file, 'y\n');
    await vi.waitFor(() => expect(editor.events).toContainEqual(['change', file, true]), waitOpts);

    fs.unlinkSync(file);
    await vi.waitFor(() => expect(editor.events).toContainEqual(['unlink', file, true]), waitOpts);
    fs.writeFileSync(file, 'z\n');
    await sleep(400);
    editor.events.length = 0;
    // Another owner registers it again: the user opens it in a second window.
    addGitignoreBypass(rowRoot, file, 'open:window:two');
    await untilWatched(recorded.handles[0], file);
    fs.appendFileSync(file, 'w\n');
    await vi.waitFor(() => expect(editor.events).toContainEqual(['change', file, true]), waitOpts);
  }, 20_000);
});
