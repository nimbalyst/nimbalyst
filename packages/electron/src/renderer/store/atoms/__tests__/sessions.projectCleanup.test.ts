// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';
import {
  loadSessionDataAtom, reloadSessionDataAtom, sessionStoreAtom, sessionMessagesAtom,
  sessionDraftInputAtom, sessionProcessingAtom, sessionHasPendingInteractivePromptAtom,
  setSessionWorkspaceOpenAtom, pruneClosedSessionDataAtom,
} from '../sessions';

const data = (id: string, workspacePath = '/closed') => ({
  id, workspacePath, model: 'claude:test', messages: [{ id: 1, text: 'saved transcript' }],
} as any);
const deferred = () => {
  let resolve!: (value: any) => void;
  const promise = new Promise<any>(done => { resolve = done; });
  return { promise, resolve };
};

afterEach(() => vi.unstubAllGlobals());

describe('closed project conversation cache', () => {
  it('releases history and derived messages, preserving drafts, other projects and active work', () => {
    const store = createStore();
    for (const id of ['idle', 'running', 'waiting']) store.set(sessionStoreAtom(id), data(id));
    store.set(sessionStoreAtom('other'), data('other', '/open'));
    store.set(sessionDraftInputAtom('idle'), 'unsaved draft');
    store.set(sessionProcessingAtom('running'), true);
    store.set(sessionHasPendingInteractivePromptAtom('waiting'), true);
    expect(store.get(sessionMessagesAtom('idle'))).toHaveLength(1);
    store.set(setSessionWorkspaceOpenAtom, { workspacePath: '/closed', isOpen: false });
    expect(store.get(sessionStoreAtom('idle'))).toBeNull();
    expect(store.get(sessionMessagesAtom('idle'))).toHaveLength(0);
    expect(store.get(sessionDraftInputAtom('idle'))).toBe('unsaved draft');
    for (const id of ['running', 'waiting', 'other']) expect(store.get(sessionStoreAtom(id))).not.toBeNull();
    store.set(sessionProcessingAtom('running'), false);
    store.set(sessionHasPendingInteractivePromptAtom('waiting'), false);
    store.set(pruneClosedSessionDataAtom);
    expect(store.get(sessionStoreAtom('running'))).toBeNull();
    expect(store.get(sessionStoreAtom('waiting'))).toBeNull();
    store.set(setSessionWorkspaceOpenAtom, { workspacePath: '/closed', isOpen: true });
    store.set(sessionStoreAtom('idle'), data('idle'));
    expect(store.get(sessionMessagesAtom('idle'))).toHaveLength(1);
  });

  it.each([loadSessionDataAtom, reloadSessionDataAtom])('does not restore a closed history after its active turn finishes', async (loadAtom) => {
    const store = createStore();
    const response = deferred();
    vi.stubGlobal('window', { electronAPI: { aiLoadSession: vi.fn(() => response.promise) } });
    const sessionId = 'finishing';
    store.set(sessionProcessingAtom(sessionId), true);
    store.set(setSessionWorkspaceOpenAtom, { workspacePath: '/closed', isOpen: false });
    const loading = store.set(loadAtom, { sessionId, workspacePath: '/closed' });
    store.set(sessionProcessingAtom(sessionId), false);
    store.set(pruneClosedSessionDataAtom);
    response.resolve(data(sessionId));
    await loading;
    expect(store.get(sessionStoreAtom(sessionId))).toBeNull();
  });

  // reloadSessionDataAtom only refreshes resident data, and close releases it.
  it.each([loadSessionDataAtom])('rejects obsolete loads across close and reopen', async (loadAtom) => {
    const store = createStore();
    const old = deferred();
    const fresh = deferred();
    const aiLoadSession = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    vi.stubGlobal('window', { electronAPI: { aiLoadSession } });
    const request = { sessionId: 'late', workspacePath: '/closed' };
    const first = store.set(loadAtom, request);
    store.set(setSessionWorkspaceOpenAtom, { workspacePath: '/closed', isOpen: false });
    store.set(setSessionWorkspaceOpenAtom, { workspacePath: '/closed', isOpen: true });
    const second = store.set(loadAtom, request);
    old.resolve(data('late'));
    await first;
    expect(store.get(sessionStoreAtom('late'))).toBeNull();
    fresh.resolve({ ...data('late'), title: 'fresh' });
    await second;
    expect(store.get(sessionStoreAtom('late'))?.title).toBe('fresh');
  });
});

describe('rail project switch session list', () => {
  it('shows the cached list for a project the window already loaded while it refetches', async () => {
    const { store } = await import('@nimbalyst/runtime/store');
    const { initSessionList, sessionListRootAtom, sessionListLoadingAtom } = await import('../sessions');
    const row = (id: string, workspaceId: string) => ({ id, workspaceId, title: id, createdAt: 1, updatedAt: 1, sessionType: 'session' });
    const pending = deferred();
    // Each list refresh also asks for uncommitted counts, so answer by channel.
    const lists: unknown[] = [
      { success: true, sessions: [row('a1', '/a')] },
      { success: true, sessions: [row('b1', '/b')] },
      pending.promise,
    ];
    const invoke = vi.fn(async (channel: string) =>
      channel === 'sessions:list' ? lists.shift() : { success: true, counts: {} });
    const listCalls = () => invoke.mock.calls.filter(([channel]) => channel === 'sessions:list');
    vi.stubGlobal('window', { electronAPI: { invoke } });

    await initSessionList('/a');
    await initSessionList('/b');
    const back = initSessionList('/a');
    expect(store.get(sessionListRootAtom).map(s => s.id)).toEqual(['a1']);
    expect(store.get(sessionListLoadingAtom)).toBe(true);
    pending.resolve({ success: true, sessions: [row('a1', '/a'), row('a2', '/a')] });
    await back;
    expect(store.get(sessionListRootAtom).map(s => s.id).sort()).toEqual(['a1', 'a2']);
    expect(listCalls()).toHaveLength(3);
  });

  it('keeps the visible project list when the user switches back before the other project loads', async () => {
    const { store } = await import('@nimbalyst/runtime/store');
    const { initSessionList, sessionListRootAtom, sessionListWorkspaceAtom } = await import('../sessions');
    const row = (id: string, workspaceId: string) => ({ id, workspaceId, title: id, createdAt: 1, updatedAt: 1, sessionType: 'session' });
    const slow = deferred();
    let listsOfD = 0;
    const invoke = vi.fn(async (channel: string, workspacePath: string) => {
      if (channel !== 'sessions:list') return { success: true, counts: {} };
      return workspacePath === '/d' && ++listsOfD === 1 ? slow.promise : { success: true, sessions: [row(`${workspacePath}1`, workspacePath)] };
    });
    vi.stubGlobal('window', { electronAPI: { invoke } });

    await initSessionList('/c');
    const toD = initSessionList('/d');
    await initSessionList('/c');
    slow.resolve({ success: true, sessions: [row('/d1', '/d')] });
    await toD;
    expect(store.get(sessionListWorkspaceAtom)).toBe('/c');
    expect(store.get(sessionListRootAtom).map(s => s.id)).toEqual(['/c1']);

    // The abandoned /d load must not count as initialized, or the next switch skips the fetch.
    await initSessionList('/d');
    expect(store.get(sessionListWorkspaceAtom)).toBe('/d');
    expect(store.get(sessionListRootAtom).map(s => s.id)).toEqual(['/d1']);
  });
});
