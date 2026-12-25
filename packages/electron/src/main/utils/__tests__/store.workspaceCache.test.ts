// @vitest-environment node
/**
 * `conf` has no read cache: its `get store()` runs readFileSync + JSON.parse on
 * every `.get()`. Against a workspace-settings.json that had grown to 7.5MB that
 * was ~19ms of synchronous main-thread time per call, and `getWorkspaceState`
 * sits on the hot path for team resolution and document sync. These cases pin
 * that the main process reads the file once and serves the rest from memory,
 * and that writes stay visible to the next read.
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'events';

/** Counts full-store reads the way `conf` would perform them. */
let storeReads = 0;
let backing: Record<string, unknown> = {};

vi.mock('electron-store', () => {
  class FakeStore {
    path = '/mock/path/workspace-settings.json';
    // conf emits 'change' from its store setter, which every in-process write uses.
    events = new EventEmitter();
    get store() {
      storeReads++;
      return JSON.parse(JSON.stringify(backing));
    }
    get(key: string, defaultValue?: unknown) {
      storeReads++;
      return JSON.parse(JSON.stringify(backing))[key] ?? defaultValue;
    }
    set(key: string, value: unknown) {
      backing[key] = JSON.parse(JSON.stringify(value));
      this.events.emit('change');
    }
    delete(key: string) {
      delete backing[key];
      this.events.emit('change');
    }
  }
  return { default: FakeStore };
});

const WORKSPACE = '/tmp/workspace-cache-fixture';

describe('workspace store read-through cache', () => {
  beforeEach(async () => {
    backing = {};
    storeReads = 0;
    const { invalidateWorkspaceStoreCache } = await import('../store');
    invalidateWorkspaceStoreCache();
  });

  it('reads the backing store once across many getWorkspaceState calls', async () => {
    const { getWorkspaceState } = await import('../store');

    getWorkspaceState(WORKSPACE);
    const readsAfterFirst = storeReads;

    for (let i = 0; i < 25; i++) getWorkspaceState(WORKSPACE);

    expect(readsAfterFirst).toBeGreaterThan(0);
    // The 25 follow-up calls must not touch the backing store at all.
    expect(storeReads).toBe(readsAfterFirst);
  });

  it('serves a written value from cache without re-reading', async () => {
    const { getWorkspaceState, updateWorkspaceState } = await import('../store');

    getWorkspaceState(WORKSPACE);
    const readsBefore = storeReads;

    updateWorkspaceState(WORKSPACE, state => {
      state.localKeyPrefix = 'ACME';
    });

    expect(getWorkspaceState(WORKSPACE).localKeyPrefix).toBe('ACME');
    expect(storeReads).toBe(readsBefore);
  });

  it('re-reads the backing store after an explicit invalidation', async () => {
    const { getWorkspaceState, invalidateWorkspaceStoreCache } = await import('../store');

    getWorkspaceState(WORKSPACE);
    const readsBefore = storeReads;

    // Stands in for a writer outside store.ts, e.g. ProjectMigrationService.
    invalidateWorkspaceStoreCache();
    getWorkspaceState(WORKSPACE);

    expect(storeReads).toBeGreaterThan(readsBefore);
  });
});

describe('workspace state field reads', () => {
  it('reads one field without cloning or creating the whole workspace state', async () => {
    const { getWorkspaceStateField, updateWorkspaceState, invalidateWorkspaceStoreCache } = await import('../store');
    backing = {};
    invalidateWorkspaceStoreCache();
    expect(getWorkspaceStateField('/tmp/unknown-ws', 'localOrgBinding')).toBeUndefined();
    expect(Object.keys(backing)).toEqual([]);

    updateWorkspaceState(WORKSPACE, state => { state.localOrgBinding = { orgId: 'org' }; });
    const binding = getWorkspaceStateField(WORKSPACE, 'localOrgBinding')!;
    expect(binding).toEqual({ orgId: 'org' });
    binding.orgId = 'mutated';
    expect(getWorkspaceStateField(WORKSPACE, 'localOrgBinding')).toEqual({ orgId: 'org' });
  });

  it('reads attached folders without cloning or creating the whole workspace state', async () => {
    const { getAttachedFolders, getWorkspaceRoots, updateWorkspaceState, invalidateWorkspaceStoreCache } = await import('../store');
    backing = {};
    invalidateWorkspaceStoreCache();
    expect(getAttachedFolders('/tmp/unknown-ws')).toEqual([]);
    expect(Object.keys(backing)).toEqual([]);

    updateWorkspaceState(WORKSPACE, state => {
      state.attachedFolders = ['/tmp/lib/', '/tmp/lib', WORKSPACE, '/tmp/docs'];
    });
    // A project switch asks this once per rail project per extension module.
    const clone = vi.spyOn(globalThis, 'structuredClone');
    try {
      const folders = getAttachedFolders(WORKSPACE);
      expect(folders).toEqual(['/tmp/lib', '/tmp/docs']);
      folders.push('/tmp/mutated');
      expect(getWorkspaceRoots(WORKSPACE)).toEqual([WORKSPACE, '/tmp/lib', '/tmp/docs']);
      expect(clone).not.toHaveBeenCalled();
    } finally {
      clone.mockRestore();
    }
  });
});

describe('app store extension settings cache', () => {
  beforeEach(() => {
    backing = {};
    storeReads = 0;
  });

  it('parses the settings file once per change, not once per extension check', async () => {
    const { getExtensionEnabled, setExtensionEnabled, getExtensionSettings, setAppSetting } = await import('../store');
    setExtensionEnabled('a', false);
    storeReads = 0;
    for (let i = 0; i < 25; i++) getExtensionEnabled('a');
    expect(storeReads).toBe(1);
    expect(getExtensionEnabled('a')).toBe(false);

    // A caller mutating the returned object must not change what the next read sees.
    getExtensionSettings().a.enabled = true;
    expect(getExtensionEnabled('a')).toBe(false);

    // Any writer invalidates, including the generic settings path.
    setAppSetting('extensionSettings', { a: { enabled: true } });
    expect(getExtensionEnabled('a')).toBe(true);
  });
});

describe('database maintenance settings', () => {
  beforeEach(() => {
    backing = {};
  });

  it('defaults tool output retention to 30 days when unset', async () => {
    const { getDatabaseMaintenanceSettings } = await import('../store');
    expect(getDatabaseMaintenanceSettings().toolOutputRetentionDays).toBe(30);
  });

  it('treats a stored 0 written by an unrelated backup change as unset', async () => {
    // What every older build persisted after the user touched a backup option.
    backing.databaseMaintenance = { backupCopiesKept: 1, backupIntervalHours: 12, toolOutputRetentionDays: 0 };
    const { getDatabaseMaintenanceSettings, setDatabaseMaintenanceSettings } = await import('../store');
    expect(getDatabaseMaintenanceSettings().toolOutputRetentionDays).toBe(30);

    setDatabaseMaintenanceSettings({ backupCopiesKept: 2 });
    expect(getDatabaseMaintenanceSettings().toolOutputRetentionDays).toBe(30);
  });

  it('respects an explicit 0 and keeps it across later backup changes', async () => {
    const { getDatabaseMaintenanceSettings, setDatabaseMaintenanceSettings } = await import('../store');
    setDatabaseMaintenanceSettings({ toolOutputRetentionDays: 0 });
    setDatabaseMaintenanceSettings({ backupIntervalHours: 24 });
    expect(getDatabaseMaintenanceSettings()).toEqual({
      backupCopiesKept: 2,
      backupIntervalHours: 24,
      toolOutputRetentionDays: 0,
      promptImageRetentionDays: 0,
    });
  });

  it('keeps prompt images forever unless the user picks a window', async () => {
    // Background expiration is opt-in: an install with stored settings from an
    // older build, and a fresh one, both read Forever (0).
    backing.databaseMaintenance = { backupCopiesKept: 1, backupIntervalHours: 12, toolOutputRetentionDays: 30 };
    const { getDatabaseMaintenanceSettings, setDatabaseMaintenanceSettings } = await import('../store');
    expect(getDatabaseMaintenanceSettings().promptImageRetentionDays).toBe(0);

    setDatabaseMaintenanceSettings({ promptImageRetentionDays: 90 });
    setDatabaseMaintenanceSettings({ backupCopiesKept: 3 });
    expect(getDatabaseMaintenanceSettings().promptImageRetentionDays).toBe(90);
  });

  it('keeps an explicit tool output window, and the unset default, when only the prompt image window changes', async () => {
    const { getDatabaseMaintenanceSettings, setDatabaseMaintenanceSettings } = await import('../store');
    setDatabaseMaintenanceSettings({ promptImageRetentionDays: 90 });
    // Still the default, not a stored choice: a later default change applies.
    expect((backing.databaseMaintenance as { toolOutputRetentionDaysUserSet?: boolean }).toolOutputRetentionDaysUserSet).toBe(false);
    setDatabaseMaintenanceSettings({ toolOutputRetentionDays: 7 });
    setDatabaseMaintenanceSettings({ promptImageRetentionDays: 180 });
    expect(getDatabaseMaintenanceSettings()).toMatchObject({ toolOutputRetentionDays: 7, promptImageRetentionDays: 180 });
  });

  it('rejects a prompt image window outside 0/30/90/180 without writing anything', async () => {
    const { getDatabaseMaintenanceSettings, setDatabaseMaintenanceSettings } = await import('../store');
    setDatabaseMaintenanceSettings({ promptImageRetentionDays: 30 });
    expect(() => setDatabaseMaintenanceSettings({ promptImageRetentionDays: 45 })).toThrow(/promptImageRetentionDays/);
    expect(() => setDatabaseMaintenanceSettings({ promptImageRetentionDays: -1 })).toThrow(/promptImageRetentionDays/);
    expect(getDatabaseMaintenanceSettings().promptImageRetentionDays).toBe(30);
  });

  it('keeps the scheduled prompt image cursor and deferred rows across settings writes', async () => {
    const { getPromptImageRetentionProgress, setPromptImageRetentionProgress, setDatabaseMaintenanceSettings } =
      await import('../store');
    expect(getPromptImageRetentionProgress()).toEqual({ cursor: 0, deferred: [], anchor: null, pending: null });
    const progress = {
      cursor: 900,
      deferred: [12, 40],
      anchor: { id: 900, createdAt: '2026-01-01T00:00:00.000Z', sessionId: 's' },
      pending: { scopeFixedAt: 1_765_000_000_000, maxId: 1200 },
    };
    setPromptImageRetentionProgress(progress);
    setDatabaseMaintenanceSettings({ promptImageRetentionDays: 90 });
    expect(getPromptImageRetentionProgress()).toEqual(progress);
  });

  it('stores the backup count the backup service will actually keep', async () => {
    // The service clamps to 1-3; storing the raw value made get report a count
    // that was never in effect.
    const { getDatabaseMaintenanceSettings, setDatabaseMaintenanceSettings } = await import('../store');
    expect(setDatabaseMaintenanceSettings({ backupCopiesKept: 9 }).backupCopiesKept).toBe(3);
    expect(getDatabaseMaintenanceSettings().backupCopiesKept).toBe(3);
    expect(setDatabaseMaintenanceSettings({ backupCopiesKept: 0 }).backupCopiesKept).toBe(1);
    expect(() => setDatabaseMaintenanceSettings({ backupCopiesKept: Number.NaN })).toThrow(/backupCopiesKept/);
    expect(getDatabaseMaintenanceSettings().backupCopiesKept).toBe(1);
  });

  it('persists the retention cursor without disturbing settings', async () => {
    const { getToolOutputRetentionCursor, setToolOutputRetentionCursor, setDatabaseMaintenanceSettings, getDatabaseMaintenanceSettings } =
      await import('../store');
    expect(getToolOutputRetentionCursor()).toBe(0);
    setDatabaseMaintenanceSettings({ toolOutputRetentionDays: 14 });
    setToolOutputRetentionCursor(4242);
    setDatabaseMaintenanceSettings({ backupCopiesKept: 1 });
    expect(getToolOutputRetentionCursor()).toBe(4242);
    expect(getDatabaseMaintenanceSettings().toolOutputRetentionDays).toBe(14);
  });

  it('ignores a cursor an older build stored, so the pass walks once from the start', async () => {
    // Older builds could leave this far past rows the pass never examined.
    backing.databaseMaintenance = { toolOutputRetentionCursor: 3712306 };
    const { getToolOutputRetentionCursor } = await import('../store');
    expect(getToolOutputRetentionCursor()).toBe(0);
  });
});

describe('setWorkspaceTrusted classifier flag', () => {
  beforeEach(async () => {
    backing = {};
    const { invalidateWorkspaceStoreCache } = await import('../store');
    invalidateWorkspaceStoreCache();
  });

  it('keeps the stored classifier opt-in when the caller omits it, and overrides it when given', async () => {
    const { getWorkspaceState, setWorkspaceTrusted } = await import('../store');

    setWorkspaceTrusted(WORKSPACE, true, 'bypass-all', true);
    setWorkspaceTrusted(WORKSPACE, true, 'allow-all');
    expect(getWorkspaceState(WORKSPACE).agentPermissions).toEqual({
      permissionMode: 'allow-all',
      allowAllUsesClassifier: true,
    });

    setWorkspaceTrusted(WORKSPACE, true, 'bypass-all', false);
    expect(getWorkspaceState(WORKSPACE).agentPermissions).toEqual({
      permissionMode: 'bypass-all',
      allowAllUsesClassifier: false,
    });
  });
});
