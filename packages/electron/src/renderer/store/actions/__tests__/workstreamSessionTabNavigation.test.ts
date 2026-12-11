// @vitest-environment node
/**
 * View > Next Tab / Previous Tab in Agent mode move between the session tabs
 * of the selected workstream (#1671), stopping at the ends as editor tabs do.
 */
import { describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';
import { sessionRegistryAtom } from '../../atoms/sessions';
import { initWorkstreamState, setWorkstreamActiveChildAtom, workstreamActiveChildAtom } from '../../atoms/workstreamState';
import { stepWorkstreamSessionTabAtom } from '../workstreamSessionTabNavigation';

function workstreamWithChildren() {
  // Active-child changes persist to workspace state over IPC.
  vi.stubGlobal('window', { electronAPI: { invoke: vi.fn().mockResolvedValue({}) } });
  initWorkstreamState('/ws');
  const store = createStore();
  const row = (id: string, extra: Record<string, unknown> = {}) =>
    [id, { id, isArchived: false, createdAt: 0, ...extra }] as const;
  store.set(sessionRegistryAtom, new Map([
    row('ws', { sessionType: 'workstream' }),
    row('a', { parentSessionId: 'ws', createdAt: 1 }),
    row('b', { parentSessionId: 'ws', createdAt: 2 }),
    row('c', { parentSessionId: 'ws', createdAt: 3 }),
  ]) as never);
  store.set(setWorkstreamActiveChildAtom, { workstreamId: 'ws', childId: 'a' });
  return store;
}

describe('stepWorkstreamSessionTabAtom', () => {
  it('activates the next and the previous session tab', () => {
    const store = workstreamWithChildren();
    store.set(stepWorkstreamSessionTabAtom, { workstreamId: 'ws', offset: 1 });
    expect(store.get(workstreamActiveChildAtom('ws'))).toBe('b');
    store.set(stepWorkstreamSessionTabAtom, { workstreamId: 'ws', offset: 1 });
    expect(store.get(workstreamActiveChildAtom('ws'))).toBe('c');
    store.set(stepWorkstreamSessionTabAtom, { workstreamId: 'ws', offset: -1 });
    expect(store.get(workstreamActiveChildAtom('ws'))).toBe('b');
  });

  it('does nothing while no session tab is active yet (the strip is still loading)', () => {
    const store = workstreamWithChildren();
    store.set(setWorkstreamActiveChildAtom, { workstreamId: 'ws', childId: null as never });
    store.set(stepWorkstreamSessionTabAtom, { workstreamId: 'ws', offset: 1 });
    expect(store.get(workstreamActiveChildAtom('ws'))).toBeNull();
  });

  it('stays put at either end', () => {
    const store = workstreamWithChildren();
    store.set(stepWorkstreamSessionTabAtom, { workstreamId: 'ws', offset: -1 });
    expect(store.get(workstreamActiveChildAtom('ws'))).toBe('a');
    store.set(stepWorkstreamSessionTabAtom, { workstreamId: 'ws', offset: 1 });
    store.set(stepWorkstreamSessionTabAtom, { workstreamId: 'ws', offset: 1 });
    store.set(stepWorkstreamSessionTabAtom, { workstreamId: 'ws', offset: 1 });
    expect(store.get(workstreamActiveChildAtom('ws'))).toBe('c');
  });
});
