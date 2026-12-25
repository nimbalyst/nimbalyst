// @vitest-environment node
import { afterEach, describe, it, expect, vi } from 'vitest';
import { createStore } from 'jotai';
import {
  forgetDeletedSessionsInManualOrderAtom,
  manualSessionOrderAtom,
  mergeWithDefaults,
  setCompactRowsAtom,
  updateManualSessionOrderAtom,
} from '../agentMode';
import { activeWorkspacePathAtom } from '../openProjects';
import { deleteSessionActionAtom } from '../../actions/sessionHistoryActions';

// Escape hatch for #924: a persisted sortOrder that the panel can't render must
// not brick the workspace on every launch. mergeWithDefaults is the single load
// path, so it coerces anything other than the two known values to 'updated'.
describe('mergeWithDefaults - sessionHistoryLayout.sortOrder (#924)', () => {
  it('preserves a valid "created" sortOrder', () => {
    const merged = mergeWithDefaults({
      sessionHistoryLayout: { sortOrder: 'created' } as never,
    });
    expect(merged.sessionHistoryLayout.sortOrder).toBe('created');
  });

  it('preserves a valid "updated" sortOrder', () => {
    const merged = mergeWithDefaults({
      sessionHistoryLayout: { sortOrder: 'updated' } as never,
    });
    expect(merged.sessionHistoryLayout.sortOrder).toBe('updated');
  });

  it('coerces an unknown/garbage persisted sortOrder to "updated"', () => {
    const merged = mergeWithDefaults({
      sessionHistoryLayout: { sortOrder: 'garbage' } as never,
    });
    expect(merged.sessionHistoryLayout.sortOrder).toBe('updated');
  });

  it('defaults to "updated" when sortOrder is missing', () => {
    const merged = mergeWithDefaults({ sessionHistoryLayout: {} as never });
    expect(merged.sessionHistoryLayout.sortOrder).toBe('updated');
  });
});

describe('mergeWithDefaults - sessionHistoryLayout.compactRows', () => {
  it('keeps a saved compact preference and defaults older layouts to full rows', () => {
    expect(mergeWithDefaults({ sessionHistoryLayout: { compactRows: true } as never }).sessionHistoryLayout.compactRows).toBe(true);
    expect(mergeWithDefaults({ sessionHistoryLayout: { sortOrder: 'created' } as never }).sessionHistoryLayout.compactRows).toBe(false);
    expect(mergeWithDefaults(undefined).sessionHistoryLayout.compactRows).toBe(false);
  });
});

describe('mergeWithDefaults - sessionHistoryLayout.showContextUsage', () => {
  it('keeps a saved context-bar preference and defaults older layouts to off', () => {
    expect(mergeWithDefaults({ sessionHistoryLayout: { showContextUsage: true } as never }).sessionHistoryLayout.showContextUsage).toBe(true);
    expect(mergeWithDefaults({ sessionHistoryLayout: { compactRows: true } as never }).sessionHistoryLayout.showContextUsage).toBe(false);
  });
});

describe('mergeWithDefaults - sessionHistoryLayout.collapsedKanbanColumns (#1855)', () => {
  it('defaults older layouts to no collapsed columns and drops malformed values', () => {
    const load = (sessionHistoryLayout: object) =>
      mergeWithDefaults({ sessionHistoryLayout: sessionHistoryLayout as never }).sessionHistoryLayout.collapsedKanbanColumns;
    expect(load({ sortOrder: 'created' })).toEqual([]);
    expect(load({ collapsedKanbanColumns: 'backlog' })).toEqual([]);
    expect(load({ collapsedKanbanColumns: ['backlog', 3, null] })).toEqual(['backlog']);
  });
});

describe('mergeWithDefaults - manual order (#2028)', () => {
  it('restores Manual and the saved order after a reload, and older layouts load with no order', () => {
    const saved = mergeWithDefaults({ sessionHistoryLayout: { sortOrder: 'manual', manualOrder: ['b', 'a'] } as never });
    const reloaded = mergeWithDefaults(JSON.parse(JSON.stringify(saved)));
    expect(reloaded.sessionHistoryLayout.sortOrder).toBe('manual');
    expect(reloaded.sessionHistoryLayout.manualOrder).toEqual(['b', 'a']);
    expect(mergeWithDefaults({ sessionHistoryLayout: { sortOrder: 'updated' } as never }).sessionHistoryLayout.manualOrder).toEqual([]);
    expect(mergeWithDefaults({ sessionHistoryLayout: { manualOrder: ['a', 3, null] } as never }).sessionHistoryLayout.manualOrder).toEqual(['a']);
  });
});

describe('session history layout persistence across windows (#2028)', () => {
  const WORKSPACE = '/two-windows';

  /** Main's workspace store: nested objects deep-merge, arrays replace (WorkspaceHandlers deepMerge). */
  function installMain() {
    const state: Record<string, any> = {};
    const merge = (target: any, source: any) => {
      for (const [key, value] of Object.entries(source)) {
        if (value && typeof value === 'object' && !Array.isArray(value) && target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])) merge(target[key], value);
        else target[key] = value;
      }
    };
    const invoke = vi.fn(async (channel: string, _path: string, updates?: unknown) => {
      if (channel === 'workspace:get-state') return JSON.parse(JSON.stringify(state));
      if (channel === 'workspace:update-state') merge(state, JSON.parse(JSON.stringify(updates)));
      return { success: true };
    });
    vi.stubGlobal('window', { electronAPI: { invoke } });
    return state;
  }

  function openWindow() {
    const windowStore = createStore();
    windowStore.set(activeWorkspacePathAtom, WORKSPACE);
    return windowStore;
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('a layout change in one window never writes back the manual order another window saved', async () => {
    vi.useFakeTimers();
    const persisted = installMain();
    const a = openWindow();
    const b = openWindow();

    await a.set(updateManualSessionOrderAtom, () => ['s2', 's1']);
    b.set(setCompactRowsAtom, true);
    await vi.runAllTimersAsync();

    expect(persisted.agenticCodingWindowState.sessionHistoryLayout.manualOrder).toEqual(['s2', 's1']);
    expect(persisted.agenticCodingWindowState.sessionHistoryLayout.compactRows).toBe(true);
  });

  it('a reorder in a window with a stale copy starts from the saved order', async () => {
    const persisted = installMain();
    const a = openWindow();
    const b = openWindow();
    await b.set(updateManualSessionOrderAtom, () => ['s1', 's2', 's3']);
    await a.set(updateManualSessionOrderAtom, (order) => [...order.slice(1), order[0]]);
    await b.set(updateManualSessionOrderAtom, (order) => order.filter((id) => id !== 's3').concat('s3'));

    expect(persisted.agenticCodingWindowState.sessionHistoryLayout.manualOrder).toEqual(['s2', 's1', 's3']);
    expect(b.get(manualSessionOrderAtom)).toEqual(['s2', 's1', 's3']);
  });

  it('deleting a session drops its id from the saved order; archiving keeps it', async () => {
    const persisted = installMain();
    const a = openWindow();
    await a.set(updateManualSessionOrderAtom, () => ['kept-archived', 'deleted', 'other']);
    await a.set(deleteSessionActionAtom, 'deleted');
    await vi.waitFor(() =>
      expect(persisted.agenticCodingWindowState.sessionHistoryLayout.manualOrder).toEqual(['kept-archived', 'other']));
    // Ids this window did not delete (archived, unloaded) are never dropped.
    await a.set(forgetDeletedSessionsInManualOrderAtom, []);
    expect(persisted.agenticCodingWindowState.sessionHistoryLayout.manualOrder).toEqual(['kept-archived', 'other']);
  });

  it('a delete that finishes after the window switched workspace prunes the workspace it started in', async () => {
    const OTHER = '/other-workspace';
    const orders: Record<string, string[]> = { [WORKSPACE]: ['keep', 'deleted'], [OTHER]: ['deleted', 'theirs'] };
    let finishDelete: () => void = () => {};
    const invoke = vi.fn(async (channel: string, path: string, updates?: any) => {
      if (channel === 'sessions:delete') {
        await new Promise<void>((resolve) => { finishDelete = resolve; });
        return { success: true };
      }
      if (channel === 'workspace:get-state') {
        return { agenticCodingWindowState: { sessionHistoryLayout: { manualOrder: [...(orders[path] ?? [])] } } };
      }
      if (channel === 'workspace:update-state') {
        const next = updates?.agenticCodingWindowState?.sessionHistoryLayout?.manualOrder;
        if (next) orders[path] = next;
      }
      return { success: true };
    });
    vi.stubGlobal('window', { electronAPI: { invoke } });
    const a = openWindow();

    const deleting = a.set(deleteSessionActionAtom, 'deleted');
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('sessions:delete', 'deleted'));
    a.set(activeWorkspacePathAtom, OTHER);
    finishDelete();
    await deleting;

    await vi.waitFor(() => expect(orders[WORKSPACE]).toEqual(['keep']));
    expect(orders[OTHER]).toEqual(['deleted', 'theirs']);
  });
});
