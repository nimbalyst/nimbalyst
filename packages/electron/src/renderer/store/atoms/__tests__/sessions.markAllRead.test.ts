import { afterEach, describe, expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import type { SessionMeta } from '@nimbalyst/runtime';
import { markSessionsReadAtom, sessionListUnreadIdsAtom, sessionRegistryAtom, sessionUnreadAtom } from '../sessions';

describe('markSessionsReadAtom', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('clears unread for every session once, even when an id repeats', () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('window', { electronAPI: { invoke } });

    const parent = 'mark-all-read-parent';
    const children = ['mark-all-read-child-1', 'mark-all-read-child-2'];
    for (const id of [parent, ...children]) {
      store.set(sessionUnreadAtom(id), true);
    }

    store.set(markSessionsReadAtom, [parent, ...children, parent]);

    for (const id of [parent, ...children]) {
      expect(store.get(sessionUnreadAtom(id))).toBe(false);
    }
    const persisted = invoke.mock.calls
      .filter(([channel]) => channel === 'ai:updateSessionMetadata')
      .map(([, sessionId]) => sessionId);
    expect(persisted).toEqual([parent, ...children]);
  });
});

describe('sessionListUnreadIdsAtom (#1307)', () => {
  it('follows unread changes for the scope it was asked about', () => {
    const base = { title: 't', provider: 'p', sessionType: 'session', worktreeId: null, parentSessionId: null, childCount: 0, uncommittedCount: 0, createdAt: 1, updatedAt: 1, messageCount: 1, isArchived: false, isPinned: false } as const;
    const a = { ...base, id: 'unread-scope-a', workspaceId: '/unread-scope' } as SessionMeta;
    const b = { ...base, id: 'unread-scope-b', workspaceId: '/unread-scope' } as SessionMeta;
    const elsewhere = { ...base, id: 'unread-scope-c', workspaceId: '/other' } as SessionMeta;
    store.set(sessionRegistryAtom, new Map([a, b, elsewhere].map(s => [s.id, s])));
    const scoped = sessionListUnreadIdsAtom(JSON.stringify({ workspacePath: '/unread-scope', remoteHostDeviceId: '', includeArchived: false }));

    expect(store.get(scoped)).toEqual([]);
    store.set(sessionUnreadAtom('unread-scope-b'), true);
    store.set(sessionUnreadAtom('unread-scope-c'), true);
    expect(store.get(scoped)).toEqual(['unread-scope-b']);
    const first = store.get(scoped);
    store.set(sessionUnreadAtom('unread-scope-c'), false);
    expect(store.get(scoped)).toBe(first);
  });
});
