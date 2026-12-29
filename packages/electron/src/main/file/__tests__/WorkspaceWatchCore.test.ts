// @vitest-environment node
// The watch core's generation guards (#2049): async work started for one
// native handle must not publish, buffer or reload rules once that handle is
// replaced or the core is stopped. The native layer is mocked so a test can
// call a replaced handle's callbacks directly.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = '/ws';

// Keep the mocked tree and path operations on the same virtual filesystem.
vi.mock('path', async (importOriginal) => {
  const { posix } = await importOriginal<typeof import('path')>();
  return { ...posix, default: posix };
});

const { native, probes, mocks } = vi.hoisted(() => {
  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
  };
  type Handle = {
    close: ReturnType<typeof vi.fn>;
    fail: ((reason: string) => void);
    deliver: (type: 'change' | 'rename' | 'add' | 'unlink', filePath: string, observedAt?: number) => void;
  };
  const native = { handles: [] as Handle[] };
  const probes: Array<ReturnType<typeof deferred<boolean>>> = [];
  const mocks = {
    deferred,
    resolveGlobalExcludesFile: vi.fn(async (_root: string): Promise<string | null> => null),
    existsSync: vi.fn((filePath: string) => filePath === '/ws/nested/.git' || filePath === '/ws/nested/cache'),
    readGitExcludeRulesSync: vi.fn((_root: string, _file: string | null) => ''),
    statSync: vi.fn((_filePath: string): Record<'atimeMs' | 'birthtimeMs' | 'ctimeMs' | 'mtimeMs', number> => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }),
    readFileSync: vi.fn((filePath: string) => {
      if (filePath === '/ws/.gitignore') return 'tmp/\n';
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }),
    readFile: vi.fn(async (filePath: string) => {
      if (filePath === '/ws/.gitignore') return 'tmp/\n';
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }),
  };
  return { native, probes, mocks };
});

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return { ...actual, existsSync: mocks.existsSync, readFileSync: mocks.readFileSync, statSync: mocks.statSync };
});
vi.mock('fs/promises', async () => {
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  return { ...actual, readFile: mocks.readFile };
});
vi.mock('../../utils/gitExcludes', () => ({
  resolveGlobalExcludesFile: mocks.resolveGlobalExcludesFile,
  readGitExcludeRules: vi.fn(async () => ''),
  readGitExcludeRulesSync: mocks.readGitExcludeRulesSync,
}));
vi.mock('../pathExistsAfterRename', () => ({
  pathExistsAfterRename: vi.fn(() => {
    const probe = mocks.deferred<boolean>();
    probes.push(probe);
    return probe.promise;
  }),
}));
vi.mock('../WorkspaceNativeWatcher', () => ({
  createWorkspaceNativeWatcher: vi.fn((_root, _current, fail, _ignored, deliver, ready) => {
    const handle = { close: vi.fn(), fail, deliver };
    native.handles.push(handle);
    ready();
    return handle;
  }),
  addNativeWatchPath: vi.fn(),
  drainNativeFileEvents: vi.fn(async () => {}),
}));

import { WorkspaceWatchCore, type WatchCoreItem } from '../WorkspaceWatchCore';
import { addNativeWatchPath, createWorkspaceNativeWatcher } from '../WorkspaceNativeWatcher';

const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const sinks = { log, event: vi.fn<(item: WatchCoreItem) => void>(), health: vi.fn(), gitignoreChanged: vi.fn() };
const cores: WorkspaceWatchCore[] = [];

function startCore(): WorkspaceWatchCore {
  const core = new WorkspaceWatchCore(ROOT, sinks);
  cores.push(core);
  return core;
}

const events = () => sinks.event.mock.calls.map(([item]) => item);
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

describe('WorkspaceWatchCore generation guards (#2049)', () => {
  beforeEach(() => {
    mocks.readGitExcludeRulesSync.mockReset();
    mocks.resolveGlobalExcludesFile.mockReset();
    native.handles.length = 0;
    probes.length = 0;
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await Promise.all(cores.splice(0).map(core => core.stop()));
    vi.useRealTimers();
  });

  it('rewatches a path pruned before the nested checkout resolved its own excludes', async () => {
    const nested = mocks.deferred<string | null>();
    mocks.resolveGlobalExcludesFile.mockImplementation(async root => root === ROOT ? '/global' : nested.promise);
    mocks.readGitExcludeRulesSync.mockImplementation((_root, file) => file === '/global' ? '/cache/' : '');
    const core = startCore();
    await core.start();
    const ignored = vi.mocked(createWorkspaceNativeWatcher).mock.calls[0][3];
    const folder = '/ws/nested/cache';
    expect(ignored(folder)).toBe(true);
    expect(addNativeWatchPath).not.toHaveBeenCalled();
    nested.resolve('/nested-excludes');
    await flush();
    expect(addNativeWatchPath).toHaveBeenCalledWith(native.handles[0], folder, false);
    expect(ignored(folder)).toBe(false);
    native.handles[0].deliver('change', folder + '/file.txt', 1);
    expect(events().map(item => item.path)).toEqual([folder + '/file.txt']);
  });

  it('G1: a create whose git lookup settles after stop opens no native handle', async () => {
    const lookup = mocks.deferred<string | null>();
    mocks.resolveGlobalExcludesFile.mockReturnValueOnce(lookup.promise);
    const core = startCore();
    const started = core.start();
    await vi.waitFor(() => expect(mocks.resolveGlobalExcludesFile).toHaveBeenCalledWith(ROOT));

    const stopped = core.stop();
    lookup.resolve(null);
    await Promise.all([started, stopped]);

    expect(createWorkspaceNativeWatcher).not.toHaveBeenCalled();
  });

  it('G2: a failed handle\'s late callbacks neither reload the rules nor fill the replay buffer', async () => {
    const core = startCore();
    await core.start();
    const handle = native.handles[0];
    handle.deliver('change', `${ROOT}/.gitignore`, 1);
    expect(sinks.gitignoreChanged).toHaveBeenCalledTimes(1);

    handle.fail('EMFILE');
    handle.deliver('change', `${ROOT}/.gitignore`, 2);
    handle.deliver('change', `${ROOT}/tmp/late.log`, 3);
    core.bypassAdd(`${ROOT}/tmp/late.log`, `${ROOT}/tmp/late.log`);

    expect(sinks.gitignoreChanged).toHaveBeenCalledTimes(1);
    expect(events().filter(item => item.path === `${ROOT}/tmp/late.log`)).toEqual([]);
  });

  it('G3: a rename probe that resolves after its handle failed publishes nothing', async () => {
    const core = startCore();
    await core.start();
    const handle = native.handles[0];
    handle.deliver('rename', `${ROOT}/src/live.ts`, 1);
    probes[0].resolve(true);
    await core.drain();
    expect(events()).toEqual([
      { type: 'add', path: `${ROOT}/src/live.ts`, observedAt: 1, bypassed: false, dropped: false, replayed: false },
    ]);

    handle.deliver('rename', `${ROOT}/src/stale.ts`, 2);
    handle.fail('EMFILE');
    probes[1].resolve(true);
    await core.drain();

    expect(events().map(item => item.path)).toEqual([`${ROOT}/src/live.ts`]);
  });

  it('G4: a replayed rename whose probe resolves after its handle failed is not replayed', async () => {
    const core = startCore();
    await core.start();
    const handle = native.handles[0];
    handle.deliver('rename', `${ROOT}/tmp/live.log`, 1);
    handle.deliver('rename', `${ROOT}/tmp/stale.log`, 2);
    probes[0].resolve(true);
    probes[1].resolve(true);
    await core.drain();

    core.bypassAdd(`${ROOT}/tmp/live.log`, `${ROOT}/tmp/live.log`);
    probes[2].resolve(true);
    await flush();
    expect(events().filter(item => item.replayed).map(item => [item.type, item.path])).toEqual([
      ['add', `${ROOT}/tmp/live.log`],
    ]);

    core.bypassAdd(`${ROOT}/tmp/stale.log`, `${ROOT}/tmp/stale.log`);
    handle.fail('EMFILE');
    probes[3].resolve(true);
    await flush();

    expect(events().filter(item => item.replayed).map(item => item.path)).toEqual([`${ROOT}/tmp/live.log`]);
  });

  it('G5: a .gitignore rename whose probe resolves after its handle failed does not reload the rules', async () => {
    const core = startCore();
    await core.start();
    const handle = native.handles[0];
    handle.deliver('rename', `${ROOT}/.gitignore`, 1);
    for (const probe of probes) probe.resolve(true);
    await flush();
    expect(sinks.gitignoreChanged).toHaveBeenCalledTimes(1);

    handle.deliver('rename', `${ROOT}/.gitignore`, 2);
    handle.fail('EMFILE');
    for (const probe of probes) probe.resolve(true);
    await flush();

    expect(sinks.gitignoreChanged).toHaveBeenCalledTimes(1);
  });

  it('G6: a nested checkout\'s excludes file that git resolves after its handle failed leaves the next handle\'s replay buffer alone', async () => {
    vi.useFakeTimers();
    const nested = mocks.deferred<string | null>();
    mocks.resolveGlobalExcludesFile.mockImplementation(async root => root === `${ROOT}/nested` ? nested.promise : null);
    const core = startCore();
    await core.start();
    native.handles[0].deliver('change', `${ROOT}/nested/a.txt`, 1);
    expect(mocks.resolveGlobalExcludesFile).toHaveBeenCalledWith(`${ROOT}/nested`);

    native.handles[0].fail('EMFILE');
    await vi.advanceTimersByTimeAsync(1000);
    expect(core.health).toEqual({ state: 'watching', generation: 3 });
    native.handles[1].deliver('change', `${ROOT}/tmp/x.log`, 2);
    nested.resolve('/home/user/.nested-excludes');
    await vi.advanceTimersByTimeAsync(0);
    core.bypassAdd(`${ROOT}/tmp/x.log`, `${ROOT}/tmp/x.log`);

    expect(events().filter(item => item.replayed).map(item => [item.type, item.path])).toEqual([
      ['change', `${ROOT}/tmp/x.log`],
    ]);
  });
});

describe('files that were only read on Windows (libuv#5449)', () => {
  const platform = process.platform;
  const HOUR = 60 * 60 * 1000;
  const NOW = Date.UTC(2026, 11, 22, 12, 30);
  const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { value, writable: true });

  beforeEach(() => {
    native.handles.length = 0;
    vi.clearAllMocks();
    setPlatform('win32');
  });

  afterEach(async () => {
    setPlatform(platform);
    mocks.statSync.mockReset();
    mocks.statSync.mockImplementation(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
    await Promise.all(cores.splice(0).map(core => core.stop()));
  });

  /** Times of a file made two days ago; `null` is a file that is gone. */
  async function deliver(
    times: { atimeMs: number; ctimeMs: number; mtimeMs: number } | null,
    type: 'change' | 'add' = 'change',
  ) {
    if (times) mocks.statSync.mockReturnValue({ birthtimeMs: NOW - 48 * HOUR, ...times });
    await startCore().start();
    native.handles[0].deliver(type, `${ROOT}/src/a.ts`, NOW);
    return events().map(item => item.type);
  }

  it('drops a change report for a file that was read now and changed long before', async () => {
    expect(await deliver({ atimeMs: NOW - 5, ctimeMs: NOW - HOUR, mtimeMs: NOW - HOUR })).toEqual([]);
  });

  it('keeps an edit whose tool put the old modified time back', async () => {
    expect(await deliver({ atimeMs: NOW - 5, ctimeMs: NOW - 5, mtimeMs: NOW - 24 * HOUR })).toEqual(['change']);
  });

  // libuv turns "no change time" into 1601, or 2009 where its 32-bit seconds wrap.
  it.each([-11644473600000, 1240428288000])('keeps an edit on a volume without change times (%i)', async ctimeMs => {
    expect(await deliver({ atimeMs: NOW - 5, ctimeMs, mtimeMs: NOW - HOUR })).toEqual(['change']);
  });

  it('keeps an older version that a cloud drive puts in place', async () => {
    const synced = NOW - 3 * HOUR;
    expect(await deliver({ atimeMs: synced, ctimeMs: synced, mtimeMs: synced })).toEqual(['change']);
  });

  it('keeps an edit on a file server whose clock is behind', async () => {
    const behind = NOW - HOUR / 3;
    expect(await deliver({ atimeMs: behind, ctimeMs: behind, mtimeMs: behind })).toEqual(['change']);
  });

  it('keeps a change for a file that is gone by now', async () => {
    expect(await deliver(null)).toEqual(['change']);
  });

  it('asks only about change reports, and only on Windows', async () => {
    const read = { atimeMs: NOW - 5, ctimeMs: NOW - HOUR, mtimeMs: NOW - HOUR };
    expect(await deliver(read, 'add')).toEqual(['add']);
    setPlatform('linux');
    native.handles[0].deliver('change', `${ROOT}/src/b.ts`, NOW);
    expect(events().map(item => item.type)).toEqual(['add', 'change']);
    expect(mocks.statSync).not.toHaveBeenCalled();
  });
});
