// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createStore } from 'jotai';
import type { SessionMeta } from '@nimbalyst/runtime';
import {
  isWorkstreamContainer,
  isWorkstreamParentSession,
  matchesSessionListPhases,
  matchesSessionListTag,
  sessionListHiddenPhasesAtom,
  unreadRootIds,
  unreadSessionIdsInScope,
  VIRTUAL_TAG_WORKSTREAMS,
  VIRTUAL_TAG_WORKTREE,
} from '../sessionListFilter';

function session(overrides: Partial<SessionMeta> & Pick<SessionMeta, 'id'>): SessionMeta {
  const { id, ...rest } = overrides;
  return {
    id,
    title: id,
    provider: 'test',
    sessionType: 'session',
    workspaceId: '/workspace',
    worktreeId: null,
    parentSessionId: null,
    childCount: 0,
    uncommittedCount: 0,
    createdAt: 1,
    updatedAt: 1,
    messageCount: 0,
    isArchived: false,
    isPinned: false,
    ...rest,
  };
}

describe('session list virtual tags', () => {
  const workstream = session({
    id: 'workstream',
    sessionType: 'workstream',
    childCount: 1,
  });
  const child = session({ id: 'child', parentSessionId: workstream.id });
  const standalone = session({ id: 'standalone', tags: ['feature'] });
  const worktreeSession = session({ id: 'worktree-session', worktreeId: 'wt-1' });
  const registry = new Map([workstream, child, standalone, worktreeSession].map(s => [s.id, s]));

  it('matches #workstreams for a workstream parent and its children only', () => {
    expect(matchesSessionListTag(workstream, VIRTUAL_TAG_WORKSTREAMS, registry)).toBe(true);
    expect(matchesSessionListTag(child, VIRTUAL_TAG_WORKSTREAMS, registry)).toBe(true);
    expect(matchesSessionListTag(standalone, VIRTUAL_TAG_WORKSTREAMS, registry)).toBe(false);
    expect(matchesSessionListTag(worktreeSession, VIRTUAL_TAG_WORKSTREAMS, registry)).toBe(false);
  });

  it('recognizes legacy child-bearing roots as workstreams without including blitzes', () => {
    expect(isWorkstreamParentSession(session({ id: 'legacy', childCount: 2 }))).toBe(true);
    expect(isWorkstreamParentSession(session({
      id: 'blitz',
      sessionType: 'blitz',
      childCount: 2,
    }))).toBe(false);
  });

  it('treats only conversation-less roots as workstream containers', () => {
    expect(isWorkstreamContainer(workstream)).toBe(true);
    expect(isWorkstreamContainer(session({ id: 'legacy', childCount: 2 }))).toBe(true);
    expect(isWorkstreamContainer(session({ id: 'parent', childCount: 2, messageCount: 12 }))).toBe(false);
    expect(isWorkstreamContainer(standalone)).toBe(false);
  });

  it('preserves the existing #worktree and persisted-tag predicates', () => {
    expect(matchesSessionListTag(worktreeSession, VIRTUAL_TAG_WORKTREE, registry)).toBe(true);
    expect(matchesSessionListTag(standalone, 'feature', registry)).toBe(true);
    expect(matchesSessionListTag(standalone, 'missing', registry)).toBe(false);
  });
});

describe('session list phase filter', () => {
  const done = session({ id: 'done', phase: 'complete' });
  const planning = session({ id: 'planning', phase: 'planning' });
  const unphased = session({ id: 'unphased' });
  const workstream = session({ id: 'ws', sessionType: 'workstream', childCount: 2 });
  const doneChild = session({ id: 'ws-a', parentSessionId: 'ws', phase: 'complete' });
  const activeChild = session({ id: 'ws-b', parentSessionId: 'ws', phase: 'implementing' });
  const registry = new Map(
    [done, planning, unphased, workstream, doneChild, activeChild].map(s => [s.id, s]),
  );

  it('shows every phase by default, including complete', () => {
    const hidden = createStore().get(sessionListHiddenPhasesAtom);
    expect(hidden).toEqual([]);
    expect(matchesSessionListPhases(done, hidden, registry)).toBe(true);
    expect(matchesSessionListPhases(planning, hidden, registry)).toBe(true);
    expect(matchesSessionListPhases(unphased, hidden, registry)).toBe(true);
  });

  it('hides complete sessions once complete is selected and never hides unphased ones', () => {
    expect(matchesSessionListPhases(done, ['complete'], registry)).toBe(false);
    expect(matchesSessionListPhases(planning, ['complete'], registry)).toBe(true);
    expect(matchesSessionListPhases(unphased, ['backlog', 'planning', 'implementing', 'validating', 'complete'], registry)).toBe(true);
  });

  it('filters a workstream without its own phase by its most active child', () => {
    expect(matchesSessionListPhases(workstream, ['complete'], registry)).toBe(true);
    expect(matchesSessionListPhases(workstream, ['implementing'], registry)).toBe(false);
  });
});

describe('session list unread filter (#1307)', () => {
  const workstream = session({ id: 'ws', sessionType: 'workstream', childCount: 2 });
  const readChild = session({ id: 'ws-read', parentSessionId: 'ws' });
  const unreadChild = session({ id: 'ws-unread', parentSessionId: 'ws' });
  const grandchild = session({ id: 'ws-unread-grandchild', parentSessionId: 'ws-unread' });
  const pinnedUnread = session({ id: 'pinned', isPinned: true });
  const read = session({ id: 'read' });
  const archivedUnread = session({ id: 'archived', isArchived: true });
  const otherWorkspace = session({ id: 'other', workspaceId: '/elsewhere' });
  const remote = session({ id: 'remote', remoteHostDeviceId: 'phone' });
  const registry = new Map(
    [workstream, readChild, unreadChild, grandchild, pinnedUnread, read, archivedUnread, otherWorkspace, remote].map(s => [s.id, s]),
  );
  const unread = new Set(['ws', 'ws-unread', 'ws-unread-grandchild', 'pinned', 'archived', 'other', 'remote']);
  const scope = { workspacePath: '/workspace', remoteHostDeviceId: '', includeArchived: false };

  it('counts unread sessions in one workspace and machine, children included, containers and archived excluded', () => {
    expect(unreadSessionIdsInScope(registry, scope, id => unread.has(id)))
      .toEqual(['pinned', 'ws-unread', 'ws-unread-grandchild']);
    expect(unreadSessionIdsInScope(registry, { ...scope, includeArchived: true }, id => unread.has(id)))
      .toEqual(['archived', 'pinned', 'ws-unread', 'ws-unread-grandchild']);
    expect(unreadSessionIdsInScope(registry, { ...scope, remoteHostDeviceId: 'phone' }, id => unread.has(id)))
      .toEqual(['remote']);
  });

  it('keeps the root row of every unread session, so a read workstream with an unread child still shows', () => {
    const roots = unreadRootIds(['pinned', 'ws-unread-grandchild'], registry);
    expect([...roots].sort()).toEqual(['pinned', 'ws']);
    expect(roots.has('read')).toBe(false);
  });
});
