// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FileSnapshotCache } from '../FileSnapshotCache';
import type { WorkspaceEventListener } from '../WorkspaceEventBus';
import type { FileWatchHealth } from '../../../shared/fileWatchHealth';

// ---------------------------------------------------------------------------
// Hoisted shared state for mocks (vi.hoisted runs before vi.mock factories)
// ---------------------------------------------------------------------------

const {
  capturedListeners,
  subscriberCountRef,
  busHealth,
  mockReadFile,
  mockStat,
} = vi.hoisted(() => ({
  capturedListeners: new Map<string, WorkspaceEventListener>(),
  subscriberCountRef: { value: 0 },
  /** What the bus hands a listener inside `subscribe`, before it resolves, as the real bus does. */
  busHealth: { atSubscribe: [] as FileWatchHealth[] },
  mockReadFile: vi.fn(),
  mockStat: vi.fn(),
}));

// Mock electron
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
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
  },
}));

// ---------------------------------------------------------------------------
// Mock WorkspaceEventBus — capture the listener passed to subscribe() so we
// can invoke it directly in tests, exactly like the old chokidar mock did.
// ---------------------------------------------------------------------------

vi.mock('../WorkspaceEventBus', () => ({
  // Like the real bus: a new entry publishes `starting` (and here `watching`)
  // synchronously inside subscribe; an existing one hands over its current health.
  subscribe: vi.fn(async (_wp: string, id: string, listener: WorkspaceEventListener) => {
    capturedListeners.set(id, listener);
    subscriberCountRef.value++;
    for (const health of busHealth.atSubscribe) listener.onHealthChanged?.(health);
  }),
  unsubscribe: vi.fn((_wp: string, id: string) => {
    const listener = capturedListeners.get(id);
    capturedListeners.delete(id);
    subscriberCountRef.value--;
    listener?.onHealthChanged?.({ state: 'stopped', generation: busHealth.atSubscribe.at(-1)?.generation ?? 0 });
  }),
  getSubscriberIds: vi.fn(() => [...capturedListeners.keys()]),
  getBusEntryCount: vi.fn(() => (capturedListeners.size > 0 ? 1 : 0)),
  getRefCount: vi.fn(() => subscriberCountRef.value),
  resetBus: vi.fn(() => {
    capturedListeners.clear();
    subscriberCountRef.value = 0;
  }),
}));

// Mock fs/promises
vi.mock('../../utils/readRegularFile', () => ({
  readRegularFile: (filePath: string) => mockReadFile(filePath, 'utf-8'),
}));

vi.mock('fs/promises', () => ({
  readFile: (...args: any[]) => mockReadFile(...args),
  stat: (...args: any[]) => mockStat(...args),
}));

import * as bus from '../WorkspaceEventBus';

import {
  SessionFileWatcher,
  getSharedWatcherRefCount,
  getSharedWatcherSessionIds,
  resetSharedWatchers,
} from '../SessionFileWatcher';

function flush(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

// Health in the shapes RecoveringFileWatcher publishes. An overflow episode
// keeps the generation; a native failure moves to the next one.
const starting = (generation: number): FileWatchHealth => ({ state: 'starting', generation });
const watching = (generation: number): FileWatchHealth => ({ state: 'watching', generation });
const overflow = (generation: number): FileWatchHealth => ({ state: 'recovering', generation, reason: 'event_queue_overflow' });
const failed = (generation: number, reason = 'ENOSPC'): FileWatchHealth => ({ state: 'recovering', generation, reason, nextRetryAt: 60_000 });
const stopped = (generation: number): FileWatchHealth => ({ state: 'stopped', generation });

function createMockCache(): FileSnapshotCache {
  return {
    getBeforeState: vi.fn(),
    updateSnapshot: vi.fn(),
    removeSnapshot: vi.fn(),
    startSession: vi.fn(),
    stopSession: vi.fn(),
    getStats: vi.fn(() => ({ fileCount: 0, totalBytes: 0, sessionId: null, isGitRepo: false })),
  } as any;
}

/** Map of file path -> content (or Error to reject). Used by mockReadFile. */
let mockFileContents: Record<string, string | Error> = {};

function setMockFileContent(filePath: string, content: string | Error): void {
  mockFileContents[filePath] = content;
}

/** Helper to fire a change event for all captured listeners */
function fireChange(filePath: string): void {
  for (const listener of capturedListeners.values()) {
    listener.onChange(filePath);
  }
}

function fireAdd(filePath: string): void {
  for (const listener of capturedListeners.values()) {
    listener.onAdd(filePath);
  }
}

function fireUnlink(filePath: string): void {
  for (const listener of capturedListeners.values()) {
    listener.onUnlink(filePath);
  }
}

describe('SessionFileWatcher', () => {
  const workspacePath = '/test/workspace';
  const sessionId = 'test-session-1';

  beforeEach(() => {
    vi.clearAllMocks();
    capturedListeners.clear();
    subscriberCountRef.value = 0;
    busHealth.atSubscribe = [starting(1), watching(1)];

    mockFileContents = {};
    mockReadFile.mockImplementation((filePath: string) => {
      if (filePath in mockFileContents) {
        const value = mockFileContents[filePath];
        if (value instanceof Error) return Promise.reject(value);
        return Promise.resolve(value);
      }
      if (filePath.endsWith('.gitignore')) {
        return Promise.reject(new Error('ENOENT'));
      }
      return Promise.resolve('');
    });
    mockStat.mockResolvedValue({ size: 100 });
  });

  describe('start/stop lifecycle', () => {
    it('starts and stops with active state updates', async () => {
      const watcher = new SessionFileWatcher();
      const cache = createMockCache();

      await watcher.start(workspacePath, sessionId, cache);
      expect(watcher.isActive()).toBe(true);

      await watcher.stop();
      expect(watcher.isActive()).toBe(false);
    });

    it('handles stop when not started', async () => {
      const watcher = new SessionFileWatcher();
      await watcher.stop();
      expect(watcher.isActive()).toBe(false);
    });
  });

  describe('shared watcher behavior', () => {
    it('shares one bus entry across sessions for the same workspace', async () => {
      const watcher1 = new SessionFileWatcher();
      const watcher2 = new SessionFileWatcher();

      await watcher1.start(workspacePath, 'session-1', createMockCache());
      await watcher2.start(workspacePath, 'session-2', createMockCache());

      expect(bus.subscribe).toHaveBeenCalledTimes(2);
      expect(getSharedWatcherRefCount(workspacePath)).toBe(2);
      expect(getSharedWatcherSessionIds(workspacePath).sort()).toEqual(['session-1', 'session-2']);

      await watcher1.stop();
      expect(bus.unsubscribe).toHaveBeenCalledTimes(1);

      await watcher2.stop();
      expect(bus.unsubscribe).toHaveBeenCalledTimes(2);
    });

    it('dispatches change events to all session listeners', async () => {
      const cache1 = createMockCache();
      const cache2 = createMockCache();
      (cache1.getBeforeState as any).mockResolvedValue('before');
      (cache2.getBeforeState as any).mockResolvedValue('before');
      setMockFileContent('/test/workspace/src/file.ts', 'after');

      const cb1 = vi.fn();
      const cb2 = vi.fn();

      const watcher1 = new SessionFileWatcher();
      const watcher2 = new SessionFileWatcher();

      await watcher1.start(workspacePath, 'session-1', cache1, cb1);
      await watcher2.start(workspacePath, 'session-2', cache2, cb2);

      // Fire change through the bus listener directly
      fireChange('/test/workspace/src/file.ts');
      await flush();

      expect(cb1).toHaveBeenCalled();
      expect(cb2).toHaveBeenCalled();

      await watcher1.stop();
      await watcher2.stop();
    });
  });

  describe('change event handling', () => {
    it('emits watcher edit payload and updates cache when content changes', async () => {
      const cache = createMockCache();
      (cache.getBeforeState as any).mockResolvedValue('original content');
      setMockFileContent('/test/workspace/src/file.ts', 'modified content');

      const callback = vi.fn();
      const watcher = new SessionFileWatcher();
      await watcher.start(workspacePath, sessionId, cache, callback);

      fireChange('/test/workspace/src/file.ts');
      await flush();

      expect(callback).toHaveBeenCalledWith(
        expect.objectContaining({
          workspacePath,
          filePath: '/test/workspace/src/file.ts',
          beforeContent: 'original content',
          timestamp: expect.any(Number),
        })
      );
      expect(cache.updateSnapshot).toHaveBeenCalledWith('/test/workspace/src/file.ts', 'modified content');

      await watcher.stop();
    });

    it('does not emit event when content is unchanged', async () => {
      const cache = createMockCache();
      (cache.getBeforeState as any).mockResolvedValue('same content');
      setMockFileContent('/test/workspace/src/file.ts', 'same content');

      const callback = vi.fn();
      const watcher = new SessionFileWatcher();
      await watcher.start(workspacePath, sessionId, cache, callback);

      fireChange('/test/workspace/src/file.ts');
      await flush();

      expect(callback).not.toHaveBeenCalled();
      expect(cache.updateSnapshot).toHaveBeenCalledWith('/test/workspace/src/file.ts', 'same content');

      await watcher.stop();
    });

    it('logs no-op skip with reason when content is unchanged', async () => {
      const { logger } = await import('../../utils/logger');
      const cache = createMockCache();
      (cache.getBeforeState as any).mockResolvedValue('same content');
      setMockFileContent('/test/workspace/src/file.ts', 'same content');

      const watcher = new SessionFileWatcher();
      await watcher.start(workspacePath, sessionId, cache);

      fireChange('/test/workspace/src/file.ts');
      await flush();

      expect(logger.main.debug).toHaveBeenCalledWith(
        '[SessionFileWatcher] No-op skip (content unchanged):',
        expect.objectContaining({
          workspacePath,
          filePath: '/test/workspace/src/file.ts',
          sessionId,
          reason: 'no_content_change',
        })
      );

      await watcher.stop();
    });

    it('skips binary files', async () => {
      const cache = createMockCache();
      const callback = vi.fn();
      const watcher = new SessionFileWatcher();

      await watcher.start(workspacePath, sessionId, cache, callback);

      fireChange('/test/workspace/image.png');

      expect(cache.getBeforeState).not.toHaveBeenCalled();
      expect(callback).not.toHaveBeenCalled();

      await watcher.stop();
    });

    it('never snapshots extensionless binary content (#1599: Chrome profile churn)', async () => {
      const cache = createMockCache();
      const callback = vi.fn();
      const watcher = new SessionFileWatcher();
      const journal = '/test/workspace/audit/prof-1/Default/History-journal';
      setMockFileContent(journal, 'SQLite\u0000\u0000journal');

      await watcher.start(workspacePath, sessionId, cache, callback);
      fireChange(journal);
      fireAdd(journal);
      await flush();

      expect(callback).not.toHaveBeenCalled();
      expect(cache.updateSnapshot).not.toHaveBeenCalled();

      await watcher.stop();
    });

    it('does not read files over the snapshot size cap', async () => {
      const cache = createMockCache();
      const callback = vi.fn();
      const watcher = new SessionFileWatcher();
      mockStat.mockResolvedValue({ size: 5_000_000 });

      await watcher.start(workspacePath, sessionId, cache, callback);
      fireChange('/test/workspace/audit/prof-1/Default/Cache/Cache_Data/f_000001');
      await flush();

      expect(mockReadFile).not.toHaveBeenCalled();
      expect(callback).not.toHaveBeenCalled();

      await watcher.stop();
    });
  });

  describe('add event handling', () => {
    it('emits add payload with empty before content for truly new files', async () => {
      const cache = createMockCache();
      (cache.getBeforeState as any).mockResolvedValue(null);
      setMockFileContent('/test/workspace/src/new-file.ts', 'new file content');

      const callback = vi.fn();
      const watcher = new SessionFileWatcher();
      await watcher.start(workspacePath, sessionId, cache, callback);

      fireAdd('/test/workspace/src/new-file.ts');
      await flush();

      expect(cache.getBeforeState).toHaveBeenCalledWith('/test/workspace/src/new-file.ts');
      expect(cache.updateSnapshot).toHaveBeenCalledWith('/test/workspace/src/new-file.ts', 'new file content');
      expect(callback).toHaveBeenCalledWith(
        expect.objectContaining({
          workspacePath,
          filePath: '/test/workspace/src/new-file.ts',
          beforeContent: '',
          timestamp: expect.any(Number),
        })
      );

      await watcher.stop();
    });

    it('uses cached before content for atomic rewrites (rename events)', async () => {
      const cache = createMockCache();
      (cache.getBeforeState as any).mockResolvedValue('original content');
      setMockFileContent('/test/workspace/src/file.ts', 'modified content');

      const callback = vi.fn();
      const watcher = new SessionFileWatcher();
      await watcher.start(workspacePath, sessionId, cache, callback);

      fireAdd('/test/workspace/src/file.ts');
      await flush();

      expect(callback).toHaveBeenCalledWith(
        expect.objectContaining({
          workspacePath,
          filePath: '/test/workspace/src/file.ts',
          beforeContent: 'original content',
          timestamp: expect.any(Number),
        })
      );
      expect(cache.updateSnapshot).toHaveBeenCalledWith('/test/workspace/src/file.ts', 'modified content');

      await watcher.stop();
    });

    it('skips add event when cached content matches new content', async () => {
      const cache = createMockCache();
      (cache.getBeforeState as any).mockResolvedValue('same content');
      setMockFileContent('/test/workspace/src/file.ts', 'same content');

      const callback = vi.fn();
      const watcher = new SessionFileWatcher();
      await watcher.start(workspacePath, sessionId, cache, callback);

      fireAdd('/test/workspace/src/file.ts');
      await flush();

      expect(callback).not.toHaveBeenCalled();

      await watcher.stop();
    });

    it('skips binary files on add', async () => {
      const cache = createMockCache();
      const callback = vi.fn();
      const watcher = new SessionFileWatcher();

      await watcher.start(workspacePath, sessionId, cache, callback);

      fireAdd('/test/workspace/file.jpg');

      expect(callback).not.toHaveBeenCalled();

      await watcher.stop();
    });
  });

  describe('unlink event handling', () => {
    it('does not remove snapshot on unlink (preserves cache for atomic rewrites)', async () => {
      const cache = createMockCache();
      const watcher = new SessionFileWatcher();

      await watcher.start(workspacePath, sessionId, cache);

      fireUnlink('/test/workspace/src/deleted.ts');

      // Cache entry is intentionally preserved so that subsequent
      // atomic write add events can provide correct before-content
      expect(cache.removeSnapshot).not.toHaveBeenCalled();

      await watcher.stop();
    });
  });

  describe('inactive state', () => {
    it('does not process events after stop', async () => {
      const cache = createMockCache();
      const callback = vi.fn();
      const watcher = new SessionFileWatcher();

      await watcher.start(workspacePath, sessionId, cache, callback);

      // Capture the listener before stop removes it from the bus
      const listener = capturedListeners.get(sessionId);

      await watcher.stop();

      // Events fired after stop should be ignored by the watcher
      if (listener) {
        listener.onChange('/test/workspace/src/file.ts');
        listener.onAdd('/test/workspace/src/new.ts');
      }
      await flush();

      expect(callback).not.toHaveBeenCalled();
    });
  });
  describe('watcher loss marks (D slice 0)', () => {
    const deliver = (...sequence: FileWatchHealth[]) => {
      for (const health of sequence) capturedListeners.get(sessionId)!.onHealthChanged!(health);
    };

    // The first element is what the bus hands over inside subscribe; the rest arrive later.
    it.each<[string, FileWatchHealth[], number]>([
      ['(a) a first start does not mark', [starting(1), watching(1)], 0],
      ['(b) a failed first create marks once', [starting(1), failed(2), starting(2), watching(2)], 1],
      ['(c) an overflow episode marks once', [starting(1), watching(1), overflow(1), watching(1)], 1],
      ['(d) an overflow during the first crawl marks once', [starting(1), overflow(1), watching(1)], 1],
      ['(e) an overflow, then a native failure in the same episode, marks once', [starting(1), watching(1), overflow(1), failed(2), starting(2), watching(2)], 1],
      ['(f) recovering then stopped marks once', [starting(1), watching(1), overflow(1), stopped(1)], 1],
      ['(g) two episodes mark twice', [starting(1), watching(1), overflow(1), watching(1), overflow(1), watching(1)], 2],
      ['D:1012 recovering, starting, recovering, watching, recovering marks twice', [failed(1), starting(2), failed(3), watching(3), overflow(3)], 2],
    ])('PM0-1 %s', async (_name, [first, ...rest], marks) => {
      busHealth.atSubscribe = [first];
      const onWatcherLoss = vi.fn();
      const watcher = new SessionFileWatcher();
      await watcher.start(workspacePath, sessionId, createMockCache(), undefined, onWatcherLoss);
      deliver(...rest);
      expect(onWatcherLoss).toHaveBeenCalledTimes(marks);
      for (const [health] of onWatcherLoss.mock.calls) expect(health.state).toBe('recovering');
      await watcher.stop();
      // The unsubscribe's `stopped` adds nothing.
      expect(onWatcherLoss).toHaveBeenCalledTimes(marks);
    });

    it('PM0-2 marks a session that subscribes during an episode, inside subscribe, before start resolves', async () => {
      busHealth.atSubscribe = [overflow(1)];
      let started = false;
      const markedBeforeStart: boolean[] = [];
      const watcher = new SessionFileWatcher();
      await watcher.start(workspacePath, sessionId, createMockCache(), undefined, () => {
        markedBeforeStart.push(!started);
      }).then(() => { started = true; });
      deliver(watching(1));
      expect(markedBeforeStart).toEqual([true]);
      await watcher.stop();
    });

    it('PM0-9 a stopped watcher marks nothing, even through a stale listener or after a restart', async () => {
      const first = vi.fn();
      const watcher = new SessionFileWatcher();
      await watcher.start(workspacePath, sessionId, createMockCache(), undefined, first);
      const stale = capturedListeners.get(sessionId)!;
      stale.onHealthChanged!(overflow(1));
      expect(first).toHaveBeenCalledTimes(1);
      await watcher.stop();
      stale.onHealthChanged!(watching(1));
      stale.onHealthChanged!(overflow(1));
      expect(first).toHaveBeenCalledTimes(1);

      // The next turn's start gets its own episodes; the old closure stays inert.
      const second = vi.fn();
      await watcher.start(workspacePath, sessionId, createMockCache(), undefined, second);
      stale.onHealthChanged!(overflow(1));
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).not.toHaveBeenCalled();
      deliver(overflow(1));
      expect(second).toHaveBeenCalledTimes(1);
      await watcher.stop();
    });

    // #2089 notes C-N1/T-3: a session can become fuzzy in place during an outage.
    it('C-N1/T-3 a declined mark is asked again while the outage lasts, and a taken one is not', async () => {
      const answers = [false, false, true];
      const onWatcherLoss = vi.fn((_health: FileWatchHealth) => answers.shift());
      const watcher = new SessionFileWatcher();
      await watcher.start(workspacePath, sessionId, createMockCache(), undefined, onWatcherLoss);
      deliver(overflow(1));
      expect(onWatcherLoss).toHaveBeenCalledTimes(1);
      // A native failure in the same outage asks again; so does a caller whose mode changed.
      deliver(failed(2));
      expect(onWatcherLoss).toHaveBeenCalledTimes(2);
      watcher.reportOpenOutage();
      expect(onWatcherLoss).toHaveBeenCalledTimes(3);
      expect(onWatcherLoss.mock.calls.map(([health]) => health)).toEqual([overflow(1), failed(2), failed(2)]);
      // Taken: the rest of this outage asks nothing.
      watcher.reportOpenOutage();
      deliver(starting(2), failed(3));
      expect(onWatcherLoss).toHaveBeenCalledTimes(3);
      deliver(watching(3), overflow(3));
      expect(onWatcherLoss).toHaveBeenCalledTimes(4);
      await watcher.stop();
    });

    it('C-N1/T-3 reportOpenOutage asks nothing with no open outage, after stop, or for a previous start', async () => {
      const onWatcherLoss = vi.fn(() => false);
      const watcher = new SessionFileWatcher();
      watcher.reportOpenOutage();
      await watcher.start(workspacePath, sessionId, createMockCache(), undefined, onWatcherLoss);
      watcher.reportOpenOutage();
      deliver(overflow(1), watching(1));
      watcher.reportOpenOutage();
      expect(onWatcherLoss).toHaveBeenCalledTimes(1);

      // Declined, then stopped while the outage is open.
      deliver(overflow(1));
      expect(onWatcherLoss).toHaveBeenCalledTimes(2);
      await watcher.stop();
      watcher.reportOpenOutage();
      expect(onWatcherLoss).toHaveBeenCalledTimes(2);

      // The next start in a quiet root does not inherit the old start's outage.
      const next = vi.fn(() => false);
      await watcher.start(workspacePath, sessionId, createMockCache(), undefined, next);
      watcher.reportOpenOutage();
      expect(next).not.toHaveBeenCalled();
      expect(onWatcherLoss).toHaveBeenCalledTimes(2);
      await watcher.stop();
    });
  });

  describe('editor saves judged by when the watcher saw the event (PM-20)', () => {
    const T = 1_000_000;
    afterEach(() => vi.useRealTimers());

    // The save is marked at T and the event is delivered at T+3000, past the 2 s window.
    it.each([
      ['(a) a change seen 100 ms after the save is that save', 'onChange', { observedAt: T + 100, hostLagMs: 0 }, false],
      ['(b) host lag widens the window', 'onChange', { observedAt: T + 2500, hostLagMs: 3000 }, false],
      ['(c) a change seen 2.5 s after the save is not that save', 'onChange', { observedAt: T + 2500, hostLagMs: 0 }, true],
      ['(d) without meta, delivery time decides, as before', 'onChange', undefined, true],
      ['(e) an add seen 100 ms after the save is that save', 'onAdd', { observedAt: T + 100, hostLagMs: 0 }, false],
      ['a queued change predating the save is attributed even with lag', 'onChange', { observedAt: T - 1, hostLagMs: 3000 }, true],
      ['a rename predating the save is attributed', 'onAdd', { observedAt: T - 1, hostLagMs: 0 }, true],
    ] as const)('%s', async (_name, handler, meta, attributed) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(T);
      const file = `/test/workspace/src/saved-${handler}-${meta?.observedAt ?? 'none'}-${meta?.hostLagMs ?? 'none'}.ts`;
      SessionFileWatcher.markEditorSave(file);
      const cache = createMockCache();
      (cache.getBeforeState as any).mockResolvedValue('before');
      setMockFileContent(file, 'after');
      const callback = vi.fn();
      const watcher = new SessionFileWatcher();
      await watcher.start(workspacePath, sessionId, cache, callback);

      vi.setSystemTime(T + 3000);
      capturedListeners.get(sessionId)![handler](file, undefined, meta);
      await flush();

      expect(callback).toHaveBeenCalledTimes(attributed ? 1 : 0);
      await watcher.stop();
    });
  });
});
