// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';

/**
 * The debounced sync persist used to capture the config at SCHEDULE time.
 * Prevent-sleep / idle-timeout changes ride that 500ms debounce while the
 * mobile project multi-select writes `syncConfigAtom` directly, so a checkbox
 * flipped inside the window was erased on main by the stale snapshot while the
 * UI still showed it enabled. The persist must re-read at FIRE time.
 */

import { initSyncConfig, syncConfigAtom, setSyncConfigAtom } from '../appSettings';

const invoke = vi.fn();

describe('sync config debounced persistence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    invoke.mockReset().mockResolvedValue(undefined);
    // No DOM here: the persist only needs `window.electronAPI`.
    (globalThis as any).window = { electronAPI: { invoke } };
    store.set(syncConfigAtom, {
      enabled: true,
      serverUrl: 'wss://sync.test',
      enabledProjects: ['/project-0'],
      docSyncEnabledProjects: [],
      idleTimeoutMinutes: 5,
    } as any);
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it('persists the latest config, not the snapshot taken when it was scheduled', () => {
    // Prevent-sleep change: debounced.
    store.set(setSyncConfigAtom, { preventSleepMode: 'always' } as any);

    // Project checkbox lands inside the debounce window via the direct path.
    store.set(syncConfigAtom, {
      ...store.get(syncConfigAtom),
      enabledProjects: ['/project-a'],
    });

    vi.advanceTimersByTime(500);

    expect(invoke).toHaveBeenCalledTimes(1);
    const [channel, persisted] = invoke.mock.calls[0];
    expect(channel).toBe('sync:set-config');
    expect(persisted.preventSleepMode).toBe('always');
    // Project scope never rides on this write; the direct-path change stays in the atom.
    expect(persisted.enabledProjects).toBeUndefined();
    expect(store.get(syncConfigAtom).enabledProjects).toEqual(['/project-a']);
  });

  it('coalesces rapid debounced updates into a single write', () => {
    store.set(setSyncConfigAtom, { idleTimeoutMinutes: 1 } as any);
    store.set(setSyncConfigAtom, { idleTimeoutMinutes: 2 } as any);
    store.set(setSyncConfigAtom, { idleTimeoutMinutes: 10 } as any);

    vi.advanceTimersByTime(500);

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0][1].idleTimeoutMinutes).toBe(10);
  });

  it('sends only preference fields, never null and never project scope', () => {
    // A legacy, intentionally-off config main reported: it must stay off.
    store.set(syncConfigAtom, {
      enabled: false,
      serverUrl: 'wss://sync.test',
      enabledProjects: ['/p'],
      docSyncEnabledProjects: [],
      idleTimeoutMinutes: 5,
    } as any);
    store.set(setSyncConfigAtom, { preventSleepMode: 'pluggedIn', enabledProjects: [], enabled: true, projectMode: 'all' } as any);

    vi.advanceTimersByTime(500);

    expect(store.get(syncConfigAtom)).toMatchObject({ enabled: false, enabledProjects: ['/p'] });
    expect(store.get(syncConfigAtom).projectMode).toBeUndefined();
    expect(invoke).toHaveBeenCalledTimes(1);
    const [channel, persisted] = invoke.mock.calls[0];
    expect(channel).toBe('sync:set-config');
    expect(persisted).not.toBeNull();
    expect(Object.keys(persisted).sort()).toEqual(['environment', 'idleTimeoutMinutes', 'preventSleepMode', 'preventSleepWhenSyncing', 'serverUrl']);
    expect(persisted.preventSleepMode).toBe('pluggedIn');
  });

  it('sends nothing when the preferences did not change since the last save', () => {
    store.set(setSyncConfigAtom, { idleTimeoutMinutes: 10 } as any);
    vi.advanceTimersByTime(500);
    store.set(setSyncConfigAtom, { idleTimeoutMinutes: 10 } as any);
    vi.advanceTimersByTime(500);

    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('keeps the off state main reported at startup instead of deriving it from the list', async () => {
    invoke.mockResolvedValueOnce({ enabled: false, serverUrl: '', enabledProjects: ['/p'] });
    const config = await initSyncConfig();
    expect(config.enabled).toBe(false);
  });
});
