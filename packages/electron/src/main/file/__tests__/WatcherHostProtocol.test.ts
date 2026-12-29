// @vitest-environment node
/**
 * The watcher host protocol (#2049): what the bus promises its listeners,
 * whichever transport carries the watch. Each case runs once per transport;
 * slice 3 adds the host-process row. The native layer is mocked as in the bus
 * tests; `supportsRecursiveWatch` is switchable so one file covers both the
 * recursive fs.watch path and the Linux chokidar path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileWatchHealth } from '../../../shared/fileWatchHealth';

const ROOT = '/Users/test/project';

// This virtual filesystem uses POSIX paths even when the test runner is on Windows.
vi.mock('path', async (importOriginal) => {
  const { posix } = await importOriginal<typeof import('path')>();
  return { ...posix, default: posix };
});

const h = vi.hoisted(() => {
  const platform = { recursive: true };
  const fsWatchCallbacks: Array<(type: string, filename: string | null) => void> = [];
  const fsWatch = vi.fn((_root: string, _options: unknown, callback: (type: string, filename: string | null) => void) => {
    fsWatchCallbacks.push(callback);
    return { close: vi.fn(), on: vi.fn().mockReturnThis() };
  });
  type ChokidarHandle = {
    add: ReturnType<typeof vi.fn>;
    unwatch: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    emit(event: string, ...args: unknown[]): void;
  };
  const chokidarHandles: ChokidarHandle[] = [];
  const chokidarWatch = vi.fn(() => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const handle: ChokidarHandle = {
      add: vi.fn(),
      unwatch: vi.fn(),
      close: vi.fn(async () => {}),
      on: vi.fn((event: string, callback: (...args: unknown[]) => void) => {
        handlers.set(event, callback);
        return handle;
      }),
      emit: (event, ...args) => handlers.get(event)?.(...args),
    };
    chokidarHandles.push(handle);
    return handle;
  });
  const gitignoreText = (filePath: string) => {
    if (filePath === '/Users/test/project/.gitignore') return 'temp/\n';
    throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
  };
  return {
    platform,
    fsWatch,
    fsWatchCallbacks,
    chokidarWatch,
    chokidarHandles,
    gitignoreText,
    readFileSync: vi.fn(gitignoreText),
    readFile: vi.fn(async (filePath: string) => gitignoreText(filePath)),
    access: vi.fn(async (_filePath: string) => {}),
    stat: vi.fn(async (_filePath: string) => ({ size: 5 })),
  };
});

vi.mock('../watchPlatform', () => ({
  get supportsRecursiveWatch() { return h.platform.recursive; },
}));
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  // Every path exists for chokidar's add, so it adds the path itself.
  return { ...actual, watch: h.fsWatch, readFileSync: h.readFileSync, lstatSync: vi.fn(() => ({})) };
});
vi.mock('fs/promises', async () => {
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  return { ...actual, readFile: h.readFile, access: h.access, stat: h.stat };
});
// Opens the file through `fs`, so the virtual files above need their own hook here.
vi.mock('../../utils/readRegularFile', () => ({
  readRegularFile: (filePath: string) => h.readFile(filePath),
}));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('chokidar', () => ({ default: { watch: h.chokidarWatch } }));
vi.mock('../../utils/gitExcludes', () => ({
  resolveGlobalExcludesFile: vi.fn(async () => null),
  readGitExcludeRules: vi.fn(async () => ''),
  readGitExcludeRulesSync: vi.fn(() => ''),
}));
vi.mock('../../utils/logger', () => ({
  logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
}));
vi.mock('../../utils/workspaceDetection', () => ({
  isPathInWorkspace: (filePath: string, workspacePath: string) =>
    filePath === workspacePath || filePath.startsWith(workspacePath + '/'),
}));
vi.mock('ignore', () => {
  const createMatcher = () => {
    const rules: string[] = [];
    const matcher = {
      add: (input: string | string[]) => {
        for (const line of Array.isArray(input) ? input : String(input).split('\n')) {
          const trimmed = line.trim();
          if (trimmed && !trimmed.startsWith('#')) rules.push(trimmed.replace(/^\//, '').replace(/\/$/, ''));
        }
        return matcher;
      },
      ignores: (p: string) => rules.some(rule => p === rule || p.startsWith(`${rule}/`)),
    };
    return matcher;
  };
  return { default: createMatcher };
});

import {
  addGitignoreBypass,
  clearGitignoreBypasses,
  drainWorkspaceEvents,
  getStats,
  hasGitignoreBypass,
  removeGitignoreBypass,
  resetBus,
  setGitignoreChangeHandler,
  setWatchTransportForTests,
  subscribe,
  unsubscribe,
  type WorkspaceEventListener,
} from '../WorkspaceEventBus';
import { createInProcessWatchTransport, type WatchEntrySink, type WatchTransport } from '../watchTransport';
import { SessionFileWatcher } from '../SessionFileWatcher';
import type { FileSnapshotCache } from '../FileSnapshotCache';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
const flushImmediate = () => new Promise<void>(resolve => setImmediate(resolve));

/** Wraps a transport so a case can see which commands the bus sent. */
function spyTransport(inner: WatchTransport) {
  return {
    watch: vi.fn(inner.watch),
    start: vi.fn(inner.start),
    unwatch: vi.fn(inner.unwatch),
    addPath: vi.fn(inner.addPath),
    removePath: vi.fn(inner.removePath),
    bypassAdd: vi.fn(inner.bypassAdd),
    bypassRemove: vi.fn(inner.bypassRemove),
    replayClear: vi.fn(inner.replayClear),
    drain: vi.fn(inner.drain),
  } satisfies WatchTransport;
}

function recorder<T extends Partial<WorkspaceEventListener> = Record<never, never>>(options: T = {} as T) {
  const states: FileWatchHealth[] = [];
  const listener = {
    onChange: vi.fn(),
    onAdd: vi.fn(),
    onUnlink: vi.fn(),
    onObserved: vi.fn(),
    onHealthChanged: (health: FileWatchHealth) => { states.push(health); },
    ...options,
  };
  return { states, listener };
}

/** An fs.watch event on the newest handle; `filename` is relative to the root. */
function fire(type: 'change' | 'rename', filename: string) {
  h.fsWatchCallbacks.at(-1)!(type, filename);
}

function nativeError(code: string) {
  const handle = h.fsWatch.mock.results.at(-1)!.value;
  const onError = handle.on.mock.calls.find(([event]: [string]) => event === 'error')[1];
  onError(Object.assign(new Error(code), { code }));
}

const transports = [{ name: 'in-process', create: createInProcessWatchTransport }];

describe.each(transports)('watcher host protocol over the $name transport (#2049)', ({ create }) => {
  let spy: ReturnType<typeof spyTransport>;

  beforeEach(() => {
    h.platform.recursive = true;
    h.fsWatch.mockClear();
    h.fsWatchCallbacks.length = 0;
    h.chokidarWatch.mockClear();
    h.chokidarHandles.length = 0;
    h.access.mockReset();
    h.access.mockResolvedValue(undefined);
    h.readFile.mockReset();
    h.readFile.mockImplementation(async (filePath: string) => h.gitignoreText(filePath));
    setGitignoreChangeHandler(null);
    spy = spyTransport(create());
    setWatchTransportForTests(spy);
    // The queue delivers synchronously within a 4 ms budget; a frozen clock keeps that budget under load.
    vi.useFakeTimers({ toFake: ['performance'] });
  });

  afterEach(() => {
    resetBus();
    setWatchTransportForTests(null);
    setGitignoreChangeHandler(null);
    vi.useRealTimers();
    h.platform.recursive = true;
  });

  it('1a: the gitignore handler runs before listeners get the .gitignore change that triggered it', async () => {
    const order: string[] = [];
    setGitignoreChangeHandler(root => order.push(`handler ${root}`));
    await subscribe(ROOT, 'listener', recorder({ onChange: (file: string) => order.push(`change ${file}`) }).listener);
    fire('change', '.gitignore');
    expect(order).toEqual([`handler ${ROOT}`, `change ${ROOT}/.gitignore`]);
  });

  it('1b: events seen before a native failure reach listeners before its recovering', async () => {
    const seen: string[] = [];
    await subscribe(ROOT, 'listener', recorder({
      onChange: (file: string) => seen.push(file.slice(ROOT.length + 1)),
      onHealthChanged: (health: FileWatchHealth) => seen.push(health.state),
    }).listener);
    const files = Array.from({ length: 10 }, (_, i) => `src/f${i}.ts`);
    for (const file of files) fire('change', file);
    nativeError('EMFILE');
    expect(seen).toEqual(['starting', 'watching', ...files, 'recovering']);
  });

  it('1c: the first listener hears starting and watching before subscribe resolves', async () => {
    const first = recorder();
    const subscribed = subscribe(ROOT, 'first', first.listener);
    expect(first.states).toEqual([{ state: 'starting', generation: 1 }]);
    await subscribed;
    expect(first.states).toEqual([{ state: 'starting', generation: 1 }, { state: 'watching', generation: 1 }]);
  });

  it('1c, PM2-4: when the first create fails, a same-tick subscriber waits for it, a codex-style listener ends unavailable, and an early bypass reaches the watch', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    h.fsWatch.mockImplementationOnce(() => { throw Object.assign(new Error('too many open files'), { code: 'EMFILE' }); });
    const oww = recorder();
    const first = subscribe(ROOT, 'oww', oww.listener);
    addGitignoreBypass(ROOT, `${ROOT}/temp/x.log`);
    // As codexShellTrackingHost decides whether the watcher covers its turn.
    const codex = recorder();
    let available = false;
    const joined = subscribe(ROOT, 'codex', recorder({
      onHealthChanged: (health: FileWatchHealth) => {
        codex.states.push(health);
        available = health.state === 'watching' || health.state === 'starting' ||
          (health.state === 'recovering' && health.reason === 'event_queue_overflow');
      },
    }).listener);
    expect(codex.states).toEqual([{ state: 'starting', generation: 1 }]);
    expect(spy.start).toHaveBeenCalledTimes(1);
    expect(spy.bypassAdd).toHaveBeenCalledWith(spy.watch.mock.calls[0][0], `${ROOT}/temp/x.log`, `${ROOT}/temp/x.log`, 0);

    await Promise.all([first, joined]);
    expect(available).toBe(false);
    expect(codex.states.at(-1)).toMatchObject({ state: 'recovering', generation: 2, reason: 'EMFILE' });
    expect(oww.states.map(health => health.state)).toEqual(['starting', 'recovering']);

    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(oww.states.at(-1)).toEqual({ state: 'watching', generation: 3 }));
    fire('change', 'temp/x.log');
    expect(oww.listener.onChange).toHaveBeenLastCalledWith(`${ROOT}/temp/x.log`, true);
  });

  it('1d: a rename probe\'s event reaches listeners before drain resolves', async () => {
    const listener = recorder();
    await subscribe(ROOT, 'listener', listener.listener);
    h.access.mockRejectedValueOnce(enoent());
    fire('rename', 'src/moved.ts');
    expect(listener.listener.onAdd).not.toHaveBeenCalled();
    await drainWorkspaceEvents(ROOT);
    expect(listener.listener.onAdd).toHaveBeenCalledWith(`${ROOT}/src/moved.ts`, undefined);
  });

  it('3, PM2-9: after unsubscribe and re-subscribe nothing from the old watch reaches the new listeners, and commands for the old wid resolve at once', async () => {
    // A subscribe whose create is still running resolves once it is unsubscribed.
    const gate = deferred<string>();
    h.readFile.mockReturnValueOnce(gate.promise);
    const abandoned = subscribe(ROOT, 'old', recorder().listener);
    unsubscribe(ROOT, 'old');
    gate.resolve('temp/\n');
    await abandoned;

    await subscribe(ROOT, 'old', recorder().listener);
    const oldWid = spy.watch.mock.calls.at(-1)![0];
    const stale = h.fsWatchCallbacks.at(-1)!;
    const probe = deferred<void>();
    h.access.mockReturnValueOnce(probe.promise);
    stale('rename', 'src/held.ts');
    for (let i = 0; i < 300; i++) stale('change', `src/queued-${i}.ts`);
    unsubscribe(ROOT, 'old');

    const fresh = recorder();
    await subscribe(ROOT, 'new', fresh.listener);
    expect(spy.watch.mock.calls.at(-1)![0]).not.toBe(oldWid);
    stale('change', 'src/stale.ts');
    // The new entry's drain does not wait for the old watch's probe, which is still held.
    await drainWorkspaceEvents(ROOT);
    probe.resolve();
    await flushImmediate();
    await flushImmediate();

    expect(fresh.listener.onChange).not.toHaveBeenCalled();
    expect(fresh.listener.onAdd).not.toHaveBeenCalled();
    expect(fresh.listener.onObserved).not.toHaveBeenCalled();
    await expect(spy.drain(oldWid)).resolves.toBeUndefined();
    await expect(spy.start(oldWid)).resolves.toBeUndefined();
    await expect(spy.unwatch(oldWid)).resolves.toBeUndefined();
  });

  it('4, PM2-5, PM2-13: an existing-entry subscribe waits only for a create that has not settled', async () => {
    h.platform.recursive = false;
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const gate = deferred<string>();
    h.readFile.mockReturnValueOnce(gate.promise);
    const first = subscribe(ROOT, 'first', recorder().listener);
    let joinedCount = 0;
    const joiners = ['second', 'third'].map(id => subscribe(ROOT, id, recorder().listener).then(() => { joinedCount++; }));
    await vi.advanceTimersByTimeAsync(0);
    expect(joinedCount).toBe(0);
    expect(spy.start).toHaveBeenCalledTimes(2);

    gate.resolve('temp/\n');
    await Promise.all([first, ...joiners]);
    // chokidar has not reported ready: still starting, but the create has settled.
    expect(getStats().workspaces[0]).toMatchObject({ state: 'starting', generation: 1 });
    await subscribe(ROOT, 'after-settle', recorder().listener);
    expect(spy.start).toHaveBeenCalledTimes(2);

    // A timer-driven retry's create settles the same way.
    h.chokidarHandles[0].emit('error', Object.assign(new Error('EMFILE'), { code: 'EMFILE' }));
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(h.chokidarHandles).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(getStats().workspaces[0]).toMatchObject({ state: 'starting', generation: 3 });
    await subscribe(ROOT, 'after-retry', recorder().listener);
    expect(spy.start).toHaveBeenCalledTimes(2);
  });

  it('6: a replay reaches every listener as onX(path, true) without onObserved or meta; a second owner replays nothing new; a clear keeps the other owners', async () => {
    const plain = recorder();
    const structure = recorder({ receiveGitignoredStructureEvents: true });
    const opted = recorder({ receiveEventMeta: true });
    await subscribe(ROOT, 'plain', plain.listener);
    await subscribe(ROOT, 'structure', structure.listener);
    await subscribe(ROOT, 'opted', opted.listener);
    h.access.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith('gone.log')) throw enoent();
    });
    fire('change', 'temp/x.log');
    fire('rename', 'temp/y.log');
    fire('rename', 'temp/gone.log');
    await drainWorkspaceEvents(ROOT);
    for (const { listener } of [plain, structure, opted]) {
      for (const fn of [listener.onChange, listener.onAdd, listener.onUnlink, listener.onObserved]) fn.mockClear();
    }

    addGitignoreBypass(ROOT, `${ROOT}/temp/x.log`, 'open:a');
    addGitignoreBypass(ROOT, `${ROOT}/temp/y.log`, 'open:a');
    addGitignoreBypass(ROOT, `${ROOT}/temp/gone.log`, 'open:a');
    await vi.waitFor(() => expect(plain.listener.onUnlink).toHaveBeenCalled());
    for (const { listener } of [plain, structure, opted]) {
      expect(listener.onChange.mock.calls).toEqual([[`${ROOT}/temp/x.log`, true]]);
      expect(listener.onAdd.mock.calls).toEqual([[`${ROOT}/temp/y.log`, true]]);
      expect(listener.onUnlink.mock.calls).toEqual([[`${ROOT}/temp/gone.log`, true]]);
      expect(listener.onObserved).not.toHaveBeenCalled();
    }

    // A second owner's add still reaches the watch (Linux needs it), but there is nothing new to replay.
    addGitignoreBypass(ROOT, `${ROOT}/temp/x.log`, 'open:b');
    expect(spy.bypassAdd).toHaveBeenCalledTimes(4);
    expect(plain.listener.onChange).toHaveBeenCalledTimes(1);

    addGitignoreBypass(ROOT, `${ROOT}/temp/legacy.log`);
    clearGitignoreBypasses(ROOT);
    expect(hasGitignoreBypass(ROOT, `${ROOT}/temp/x.log`)).toBe(true);
    expect(hasGitignoreBypass(ROOT, `${ROOT}/temp/legacy.log`)).toBe(false);
    expect(spy.replayClear).toHaveBeenCalledTimes(1);
    fire('change', 'temp/x.log');
    expect(plain.listener.onChange).toHaveBeenLastCalledWith(`${ROOT}/temp/x.log`, true);
  });

  it('PM2-2: a bypass with two owners survives one removal, ends with the last, and comes back on a re-add', async () => {
    const plain = recorder();
    await subscribe(ROOT, 'plain', plain.listener);
    const file = `${ROOT}/temp/x.log`;
    addGitignoreBypass(ROOT, file, 'open:a');
    addGitignoreBypass(ROOT, file, 'open:b');

    removeGitignoreBypass(ROOT, file, 'open:a');
    fire('change', 'temp/x.log');
    expect(plain.listener.onChange).toHaveBeenLastCalledWith(file, true);

    removeGitignoreBypass(ROOT, file, 'open:b');
    plain.listener.onChange.mockClear();
    fire('change', 'temp/x.log');
    expect(plain.listener.onChange).not.toHaveBeenCalled();

    addGitignoreBypass(ROOT, file, 'open:c');
    plain.listener.onChange.mockClear();
    fire('change', 'temp/x.log');
    expect(plain.listener.onChange).toHaveBeenLastCalledWith(file, true);
    expect(spy.bypassRemove).toHaveBeenCalledTimes(1);
    expect(spy.bypassAdd).toHaveBeenCalledTimes(3);
  });

  it('9 (PM-32): a backslash path reaches the watch as a forward-slash key and the raw native path', async () => {
    await subscribe(ROOT, 'listener', recorder().listener);
    const raw = `${ROOT}/temp\\x.log`;
    addGitignoreBypass(ROOT, raw);
    expect(spy.bypassAdd).toHaveBeenCalledWith(spy.watch.mock.calls[0][0], `${ROOT}/temp/x.log`, raw, 0);
    expect(hasGitignoreBypass(ROOT, `${ROOT}/temp/x.log`)).toBe(true);
  });

  it('20: two listeners on one root share one watch; removing one keeps the other\'s events and health', async () => {
    const a = recorder();
    const b = recorder();
    await subscribe(ROOT, 'a', a.listener);
    await subscribe(ROOT, 'b', b.listener);
    expect(spy.watch).toHaveBeenCalledTimes(1);
    expect(h.fsWatch).toHaveBeenCalledTimes(1);

    unsubscribe(ROOT, 'a');
    expect(a.states.at(-1)).toEqual({ state: 'stopped', generation: 1 });
    fire('change', 'src/a.ts');
    nativeError('EMFILE');
    expect(b.listener.onChange).toHaveBeenCalledWith(`${ROOT}/src/a.ts`, undefined);
    expect(b.states.at(-1)).toMatchObject({ state: 'recovering', generation: 2 });
    expect(a.listener.onChange).not.toHaveBeenCalled();
    expect(a.states.at(-1)).toEqual({ state: 'stopped', generation: 1 });
    expect(spy.unwatch).not.toHaveBeenCalled();
  });

  it('PM2-6: a subscriber that joins after an overflow episode starts from watching', async () => {
    const failure = new Error('destroyed renderer');
    const handler = vi.fn(() => { throw failure; });
    setGitignoreChangeHandler(handler);
    const first = recorder({ onChange: () => {} });
    await subscribe(ROOT, 'first', first.listener);
    for (let i = 0; i < 16_384 + 130; i++) fire('change', `src/f-${i}.ts`);
    expect(first.states.at(-1)).toMatchObject({ state: 'recovering', generation: 1, reason: 'event_queue_overflow' });
    for (let turns = 0; first.states.at(-1)!.state !== 'watching'; turns++) {
      if (turns > 100_000) throw new Error('the overflow episode never ended');
      await flushImmediate();
    }

    const late = recorder();
    await subscribe(ROOT, 'late', late.listener);
    expect(handler).toHaveBeenCalledWith(ROOT);
    expect(late.states).toEqual([{ state: 'watching', generation: 1 }]);
    expect(getStats()).toMatchObject({ activeWorkspaces: 1, workspaces: [expect.objectContaining({ state: 'watching', generation: 1 })] });
  });

  it('PM2-10: only an opted-in listener gets meta, with the push time for live, coalesced and renamed events, and none for a replay', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'Date'] });
    vi.setSystemTime(1_000);
    const opted = recorder({ receiveEventMeta: true });
    const plain = recorder();
    await subscribe(ROOT, 'opted', opted.listener);
    await subscribe(ROOT, 'plain', plain.listener);
    fire('change', 'src/live.ts');
    // The queue delivers 128 events at once and holds the rest; a repeat of a held event keeps its first push time.
    for (let i = 0; i < 200; i++) fire('change', `src/burst-${i}.ts`);
    vi.setSystemTime(2_000);
    fire('change', 'src/burst-150.ts');
    vi.setSystemTime(3_000);
    h.access.mockRejectedValueOnce(enoent());
    fire('rename', 'src/renamed.ts');
    vi.setSystemTime(4_000);
    await drainWorkspaceEvents(ROOT);

    const metaFor = (calls: unknown[][], file: string) => calls.filter(([path]) => path === `${ROOT}/${file}`).map(call => call.slice(1));
    expect(metaFor(opted.listener.onChange.mock.calls, 'src/live.ts')).toEqual([[undefined, { observedAt: 1_000, hostLagMs: 0 }]]);
    expect(metaFor(opted.listener.onChange.mock.calls, 'src/burst-150.ts')).toEqual([[undefined, { observedAt: 1_000, hostLagMs: 0 }]]);
    expect(metaFor(opted.listener.onAdd.mock.calls, 'src/renamed.ts')).toEqual([[undefined, { observedAt: 3_000, hostLagMs: 0 }]]);
    expect(opted.listener.onChange).toHaveBeenCalledTimes(201);
    for (const calls of [plain.listener.onChange.mock.calls, plain.listener.onAdd.mock.calls]) {
      expect(calls.map(call => call.length)).toEqual(calls.map(() => 2));
    }
    expect(plain.listener.onChange).toHaveBeenCalledTimes(201);

    fire('change', 'temp/x.log');
    addGitignoreBypass(ROOT, `${ROOT}/temp/x.log`);
    expect(opted.listener.onChange.mock.calls.at(-1)).toEqual([`${ROOT}/temp/x.log`, true]);
    expect(opted.listener.onChange.mock.calls.at(-1)).toHaveLength(2);
  });

  it('PM-20: a real SessionFileWatcher judges an editor save by the push time, not the delivery time', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'Date', 'setTimeout', 'clearTimeout'] });
    const T = 1_000_000;
    vi.setSystemTime(T);
    const saved = `${ROOT}/src/saved.ts`;
    const later = `${ROOT}/src/later.ts`;
    SessionFileWatcher.markEditorSave(saved);
    SessionFileWatcher.markEditorSave(later);
    h.readFile.mockImplementation(async (filePath: string) => filePath.endsWith('.ts') ? 'after' : h.gitignoreText(filePath));
    const cache = { getBeforeState: vi.fn(async () => 'before'), updateSnapshot: vi.fn() } as unknown as FileSnapshotCache;
    const onFileChanged = vi.fn();
    const session = new SessionFileWatcher();
    await session.start(ROOT, 'session', cache, onFileChanged);

    // Pushed inside the 2 s window and delivered after it: the rename probe retries after 25 ms.
    vi.setSystemTime(T + 1990);
    h.access.mockRejectedValueOnce(enoent());
    fire('rename', 'src/saved.ts');
    await vi.advanceTimersByTimeAsync(25);
    await drainWorkspaceEvents(ROOT);
    // Pushed after the window: attributed, which shows the session sees events at all.
    vi.setSystemTime(T + 2100);
    fire('change', 'src/later.ts');
    await vi.waitFor(() => expect(onFileChanged).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(0);

    expect(onFileChanged.mock.calls.map(([event]) => event.filePath)).toEqual([later]);
    await session.stop();
  });

  it('PM2-16: watch applies init before it starts: the first health is generationBase + 1 and the first handle watches the init paths', async () => {
    h.platform.recursive = false;
    const transport = create();
    const sink = { event: vi.fn(), health: vi.fn(), gitignoreChanged: vi.fn(), settled: vi.fn() };
    const started = transport.watch(99, ROOT, {
      generationBase: 5,
      expandedPaths: [`${ROOT}/src`],
      bypass: [{ key: `${ROOT}/temp/x.log`, nativePath: `${ROOT}/temp/x.log` }],
    }, sink);
    expect(sink.health.mock.calls[0][0]).toEqual({ state: 'starting', generation: 6 });
    await started;
    expect(sink.settled.mock.calls).toEqual([[6]]);
    expect(h.chokidarHandles[0].add.mock.calls.map(([file]) => file)).toEqual([`${ROOT}/src`, `${ROOT}/temp/x.log`]);
    await transport.unwatch(99);
    await expect(transport.start(99)).resolves.toBeUndefined();
  });
});

describe('watcher host facade (#2049)', () => {
  afterEach(() => {
    resetBus();
    setWatchTransportForTests(null);
    setGitignoreChangeHandler(null);
  });

  it('PM2-8, PM2-9: resetBus stops each watch before it retires the entry, and a retired entry drops whatever its watch still reports', async () => {
    let sink!: WatchEntrySink;
    const transport: WatchTransport = {
      watch: vi.fn(async (_wid: number, _root: string, _init, entrySink: WatchEntrySink) => {
        sink = entrySink;
        sink.health({ state: 'starting', generation: 1 });
        sink.settled(1);
        sink.health({ state: 'watching', generation: 1 });
      }),
      start: vi.fn(async () => {}),
      unwatch: vi.fn(async () => { sink.health({ state: 'stopped', generation: 2 }); }),
      addPath: vi.fn(),
      removePath: vi.fn(),
      bypassAdd: vi.fn(),
      bypassRemove: vi.fn(),
      replayClear: vi.fn(),
      drain: vi.fn(async () => {}),
    };
    setWatchTransportForTests(transport);
    const handler = vi.fn();
    setGitignoreChangeHandler(handler);
    const listener = recorder();
    await subscribe(ROOT, 'listener', listener.listener);

    resetBus();
    expect(listener.states.at(-1)).toEqual({ state: 'stopped', generation: 2 });
    sink.event({ type: 'change', path: `${ROOT}/src/late.ts`, observedAt: 1, bypassed: false, dropped: false, replayed: false });
    sink.health({ state: 'recovering', generation: 3, reason: 'EMFILE' });
    sink.gitignoreChanged();
    expect(listener.listener.onChange).not.toHaveBeenCalled();
    expect(listener.listener.onObserved).not.toHaveBeenCalled();
    expect(listener.states.at(-1)).toEqual({ state: 'stopped', generation: 2 });
    expect(handler).not.toHaveBeenCalled();
  });
});
