// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import type { WorkspaceEventListener } from '../../file/WorkspaceEventBus';
import type { FileWatchHealth } from '../../../shared/fileWatchHealth';

/**
 * A bus that behaves like the real one where these tests depend on it: one
 * listener per id, replaced by a re-subscribe, which hands the new listener the
 * root's current health synchronously before resolving; health is stored
 * before listeners hear it (RecoveringFileWatcher.publish); unsubscribe
 * delivers `stopped`.
 */
const fakeBus = vi.hoisted(() => {
  const listeners = new Map<string, WorkspaceEventListener>();
  const state = { health: { state: 'watching', generation: 1 } as FileWatchHealth };
  return {
    listeners, state,
    publish(health: FileWatchHealth) {
      state.health = health;
      for (const listener of listeners.values()) listener.onHealthChanged?.(health);
    },
    reset() { listeners.clear(); state.health = { state: 'watching', generation: 1 }; },
  };
});
const ipc = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => any>(), send: vi.fn() }));

vi.mock('../../file/WorkspaceEventBus', () => ({
  subscribe: vi.fn(async (_root: string, id: string, listener: WorkspaceEventListener) => {
    fakeBus.listeners.set(id, listener);
    listener.onHealthChanged?.(fakeBus.state.health);
  }),
  unsubscribe: vi.fn((_root: string, id: string) => {
    const listener = fakeBus.listeners.get(id);
    if (!listener) return;
    fakeBus.listeners.delete(id);
    listener.onHealthChanged?.({ state: 'stopped', generation: fakeBus.state.health.generation });
  }),
}));
// Reads pass through; a few tests count them.
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});
// The IPC side of the real broadcast listener (ActionPromptHandlers.ensureChangeBroadcast).
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: vi.fn() } }));
vi.mock('../../utils/ipcRegistry', () => ({ safeHandle: (channel: string, handler: (...args: any[]) => any) => { ipc.handlers.set(channel, handler); } }));
vi.mock('../../window/WindowManager', () => ({ findWindowByWorkspace: () => ({ isDestroyed: () => false, webContents: { send: ipc.send } }) }));
vi.mock('../MetaAgentService', () => ({ MetaAgentService: {} }));
vi.mock('../../database/PGLiteDatabaseWorker', () => ({ database: {} }));
vi.mock('../sessionHierarchy', () => ({ findSessionTreeRoot: vi.fn() }));

import { ActionPromptService, getActionPromptService } from '../ActionPromptService';
import { registerActionPromptHandlers } from '../../ipc/ActionPromptHandlers';

// Health in the shapes RecoveringFileWatcher publishes: an overflow episode keeps the generation.
const starting = (generation: number): FileWatchHealth => ({ state: 'starting', generation });
const watching = (generation: number): FileWatchHealth => ({ state: 'watching', generation });
const overflow = (generation: number): FileWatchHealth => ({ state: 'recovering', generation, reason: 'event_queue_overflow' });
const failed = (generation: number, reason = 'ENOSPC'): FileWatchHealth => ({ state: 'recovering', generation, reason, nextRetryAt: 60_000 });
const stopped = (generation: number): FileWatchHealth => ({ state: 'stopped', generation });
const flushImmediate = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('ActionPromptService', () => {
  let workspacePath: string;
  let actionsFile: string;

  beforeEach(() => {
    workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'action-prompts-svc-'));
    actionsFile = path.join(workspacePath, 'nimbalyst-local', 'ai-actions.md');
  });

  afterEach(() => {
    fs.rmSync(workspacePath, { recursive: true, force: true });
    fakeBus.reset();
    ipc.send.mockReset();
  });

  it('returns fileExists=false and an empty list when the file is missing', async () => {
    const service = new ActionPromptService(workspacePath);
    const result = await service.list();
    expect(result.fileExists).toBe(false);
    expect(result.actions).toEqual([]);
    expect(result.filePath).toBe(actionsFile);
  });

  it('rereads edits and deletion when native events are missed (#1524)', async () => {
    fs.mkdirSync(path.dirname(actionsFile), { recursive: true });
    fs.writeFileSync(actionsFile, '## First\nbody one\n', 'utf8');

    const service = new ActionPromptService(workspacePath);
    const first = await service.list();
    expect(first.actions).toHaveLength(1);
    expect(first.actions[0].label).toBe('First');

    // No watcher callback: an edit during watcher downtime must still be visible.
    fs.writeFileSync(actionsFile, '## Second\nbody two\n', 'utf8');
    const fresh = await service.list();
    expect(fresh.actions).toHaveLength(1);
    expect(fresh.actions[0].label).toBe('Second');
    fs.unlinkSync(actionsFile);
    expect((await service.list()).fileExists).toBe(false);
  });

  it('reasserts its subscription on list after the bus loses subscribers', async () => {
    const bus = await import('../../file/WorkspaceEventBus');
    const service = new ActionPromptService(workspacePath);
    await service.list();
    vi.mocked(bus.subscribe).mockClear();
    await service.list();
    expect(bus.subscribe).toHaveBeenCalledTimes(1);
    await service.dispose();
  });

  it('does not report a read error as a missing file and recovers on the next read', async () => {
    fs.mkdirSync(actionsFile, { recursive: true });
    const service = new ActionPromptService(workspacePath);
    await expect(service.list()).rejects.toThrow();
    fs.rmdirSync(actionsFile);
    fs.writeFileSync(actionsFile, '## Recovered\nUsable again.\n');
    expect((await service.list()).actions[0].label).toBe('Recovered');
    await service.dispose();
  });

  it('ensureFileExists() seeds the default template when the file is missing', async () => {
    const service = new ActionPromptService(workspacePath);
    const filePath = await service.ensureFileExists();
    expect(filePath).toBe(actionsFile);
    const content = await fsp.readFile(filePath, 'utf8');
    expect(content).toContain('## Review Changed Files');
    expect(content).toContain('## Plan Implementation');
  });

  it('ensureFileExists() leaves an existing file untouched', async () => {
    fs.mkdirSync(path.dirname(actionsFile), { recursive: true });
    fs.writeFileSync(actionsFile, '## Existing\ncustom body\n', 'utf8');

    const service = new ActionPromptService(workspacePath);
    await service.ensureFileExists();
    const content = await fsp.readFile(actionsFile, 'utf8');
    expect(content).toBe('## Existing\ncustom body\n');
  });

  it('notifies change listeners on workspace fs events', async () => {
    fs.mkdirSync(path.dirname(actionsFile), { recursive: true });
    fs.writeFileSync(actionsFile, '## Original\noriginal body\n', 'utf8');

    const bus = await import('../../file/WorkspaceEventBus');
    const service = new ActionPromptService(workspacePath);
    const listener = vi.fn();
    service.onChange(listener);

    await service.list();
    expect(bus.subscribe).toHaveBeenCalled();

    // Pull the listener registration the service handed to the bus.
    const subscribeCall = (bus.subscribe as ReturnType<typeof vi.fn>).mock.calls.at(-1)!;
    const wsListener = subscribeCall[2];

    fs.writeFileSync(actionsFile, '## Updated\nupdated body\n', 'utf8');
    wsListener.onChange(actionsFile);

    expect(listener).toHaveBeenCalledTimes(1);

    const after = await service.list();
    expect(after.actions[0].label).toBe('Updated');
  });
  describe('resync after a watcher outage (D slice 0)', () => {
    // The first element is the root's health at the first list(); the rest arrive later.
    it.each<[string, FileWatchHealth[], number]>([
      ['(a) a first start does not resync', [starting(1), watching(1)], 0],
      ['(b) a failed first create resyncs once', [starting(1), failed(2), starting(2), watching(2)], 1],
      ['(c) an overflow episode resyncs once', [watching(1), overflow(1), watching(1)], 1],
      ['(d) an overflow during the first crawl resyncs once', [starting(1), overflow(1), watching(1)], 1],
      ['(e) an overflow, then a native failure in the same episode, resyncs once', [watching(1), overflow(1), failed(2), starting(2), watching(2)], 1],
      ['(f) recovering then stopped does not resync', [watching(1), overflow(1), stopped(1)], 0],
      ['(g) two episodes resync twice', [watching(1), overflow(1), watching(1), overflow(1), watching(1)], 2],
      ['(PM0-2) listing during an episode resyncs when it ends', [overflow(1), watching(1)], 1],
    ])('PM0-1 %s', async (_name, [first, ...rest], resyncs) => {
      fakeBus.state.health = first;
      const service = new ActionPromptService(workspacePath);
      const listener = vi.fn();
      service.onChange(listener);
      await service.list();
      for (const health of rest) fakeBus.publish(health);
      expect(listener).toHaveBeenCalledTimes(resyncs);
      await service.dispose();
    });

    it('PM0-13 runs every change listener once, even when one throws', async () => {
      const service = new ActionPromptService(workspacePath);
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const throwing = vi.fn(() => { throw new Error('listener failed'); });
      const second = vi.fn();
      service.onChange(throwing);
      service.onChange(second);
      await service.list();
      fakeBus.publish(overflow(1));
      fakeBus.publish(watching(1));
      expect(throwing).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(1);
      consoleError.mockRestore();
      await service.dispose();
    });

    it('PM0-13 reads nothing when no window listens', async () => {
      const service = new ActionPromptService(workspacePath);
      await service.list();
      vi.mocked(fsp.readFile).mockClear();
      fakeBus.publish(overflow(1));
      fakeBus.publish(watching(1));
      await flushImmediate();
      expect(fsp.readFile).not.toHaveBeenCalled();
      await service.dispose();
    });

    it('PM0-13 PM0-14 re-lists once through the real broadcast listener and sends the edit made during the episode', async () => {
      fs.mkdirSync(path.dirname(actionsFile), { recursive: true });
      fs.writeFileSync(actionsFile, '## First\nbody one\n', 'utf8');
      registerActionPromptHandlers();
      await ipc.handlers.get('action-prompts:list')!({}, { workspacePath });
      const list = vi.spyOn(getActionPromptService(workspacePath), 'list');

      fakeBus.publish(overflow(1));
      fs.writeFileSync(actionsFile, '## Second\nbody two\n', 'utf8');
      const broadcast = new Promise<any[]>((resolve) => { ipc.send.mockImplementation((...args: any[]) => resolve(args)); });
      // The listener's list() re-subscribes, and the bus hands the new listener `watching` at once.
      fakeBus.publish(watching(1));
      expect(list).toHaveBeenCalledTimes(1);
      const [channel, payload] = await broadcast;
      expect(channel).toBe('action-prompts:changed');
      expect(payload.actions.map((action: { label: string }) => action.label)).toEqual(['Second']);
      await flushImmediate();
      expect(list).toHaveBeenCalledTimes(1);
      expect(ipc.send).toHaveBeenCalledTimes(1);
    });

    it('PM0-15 keeps the episode across the listener a list() replaces mid-episode', async () => {
      const service = new ActionPromptService(workspacePath);
      const listener = vi.fn();
      service.onChange(listener);
      await service.list();
      fakeBus.publish(failed(2));
      fakeBus.publish(starting(2));
      // The replacement listener hears only `starting`.
      await service.list();
      fakeBus.publish(watching(2));
      expect(listener).toHaveBeenCalledTimes(1);
      // A list() while healthy starts no resync.
      await service.list();
      fakeBus.publish(watching(2));
      expect(listener).toHaveBeenCalledTimes(1);
      await service.dispose();
    });

    it('PM0-9 resyncs nothing after dispose, through a stale listener or a later subscription', async () => {
      const service = new ActionPromptService(workspacePath);
      const listener = vi.fn();
      service.onChange(listener);
      await service.list();
      const stale = fakeBus.listeners.get(`action-prompt-service:${workspacePath}`)!;
      fakeBus.publish(overflow(1));
      await service.dispose();
      // A window that registers again after dispose starts with no episode,
      // whether the old listener or a new subscription hears the next `watching`.
      const later = vi.fn();
      service.onChange(later);
      stale.onHealthChanged!(watching(1));
      expect(listener).not.toHaveBeenCalled();
      expect(later).not.toHaveBeenCalled();
      fakeBus.state.health = watching(1);
      await service.list();
      fakeBus.publish(watching(1));
      expect(later).not.toHaveBeenCalled();
      await service.dispose();
    });

    it('PM0-9 a new subscription after dispose does not inherit the old episode', async () => {
      const service = new ActionPromptService(workspacePath);
      await service.list();
      fakeBus.publish(overflow(1));
      await service.dispose();
      const later = vi.fn();
      service.onChange(later);
      fakeBus.state.health = watching(1);
      await service.list();
      expect(later).not.toHaveBeenCalled();
      await service.dispose();
    });
  });
});
