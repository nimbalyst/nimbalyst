/**
 * Session List Filter Atoms
 *
 * Renderer-only filter state for the sessions list panel. Mirrors the tag
 * picker behavior the kanban view already provides (see sessionKanban.ts), plus
 * per-phase visibility toggles scoped to the list.
 *
 * Session-only state -- clears on reload, like the kanban filter.
 */

import { atom } from 'jotai';
import type { SessionMeta } from '@nimbalyst/runtime';
import { getEffectiveSessionPhase, type SessionPhase } from './sessionKanban';

// Virtual tags are renderer-only predicates. They are never persisted in a
// session's metadata.tags array.
export const VIRTUAL_TAG_WORKTREE = 'worktree';
export const VIRTUAL_TAG_WORKSTREAMS = 'workstreams';

export const SESSION_LIST_VIRTUAL_TAGS = new Set([
  VIRTUAL_TAG_WORKTREE,
  VIRTUAL_TAG_WORKSTREAMS,
]);

/** Match the same root shapes that SessionHistory renders as workstream groups. */
export function isWorkstreamParentSession(session: SessionMeta): boolean {
  return !session.worktreeId
    && session.sessionType !== 'blitz'
    && (session.sessionType === 'workstream' || session.childCount > 0);
}

/**
 * A workstream root that only groups its children. A session that spawned
 * children but has its own conversation is not a container.
 */
export function isWorkstreamContainer(
  session: Pick<SessionMeta, 'sessionType' | 'childCount' | 'messageCount'>,
): boolean {
  return session.sessionType === 'workstream'
    || (session.childCount > 0 && session.messageCount === 0);
}

/**
 * Match one list tag, including virtual structural tags. Workstream children
 * inherit the virtual #workstreams match from their parent so the predicate
 * stays correct if it is reused with the full registry rather than root rows.
 */
export function matchesSessionListTag(
  session: SessionMeta,
  tag: string,
  registry: ReadonlyMap<string, SessionMeta>,
): boolean {
  if (tag === VIRTUAL_TAG_WORKTREE) {
    return !!session.worktreeId;
  }

  if (tag === VIRTUAL_TAG_WORKSTREAMS) {
    if (isWorkstreamParentSession(session)) return true;
    if (!session.parentSessionId) return false;

    const parent = registry.get(session.parentSessionId);
    return parent ? isWorkstreamParentSession(parent) : false;
  }

  return (session.tags ?? []).includes(tag);
}

export interface SessionListFilter {
  tags: string[];
}

export const sessionListTagFilterAtom = atom<SessionListFilter>({ tags: [] });

/** Phases hidden from the sessions list. Opt-in: every phase, including complete, is shown by default. */
export const sessionListHiddenPhasesAtom = atom<SessionPhase[]>([]);

/**
 * Whether a root session survives the phase toggles. Sessions without a phase
 * are never hidden: the toggles only narrow sessions that have one.
 */
export function matchesSessionListPhases(
  session: SessionMeta,
  hiddenPhases: readonly SessionPhase[],
  registry: ReadonlyMap<string, SessionMeta>,
): boolean {
  if (hiddenPhases.length === 0) return true;
  const phase = getEffectiveSessionPhase(session, registry);
  return !phase || !hiddenPhases.includes(phase as SessionPhase);
}

/** Show only unread sessions (#1307). Off by default, session-only like the phase toggles. */
export const sessionListUnreadOnlyAtom = atom(false);

/** The sessions one list shows: one workspace on one machine, with or without archived ones. */
export interface SessionListScope {
  workspacePath: string;
  remoteHostDeviceId: string;
  includeArchived: boolean;
}

/**
 * Unread sessions in a list's scope, children of workstreams included. Workstream
 * and blitz containers are never counted: they have no conversation of their own.
 * Sorted so the result can be compared as a key.
 */
export function unreadSessionIdsInScope(
  registry: ReadonlyMap<string, SessionMeta>,
  scope: SessionListScope,
  isUnread: (sessionId: string) => boolean,
): string[] {
  const ids: string[] = [];
  for (const s of registry.values()) {
    if (s.workspaceId !== scope.workspacePath) continue;
    if ((s.remoteHostDeviceId ?? '') !== scope.remoteHostDeviceId) continue;
    if (!scope.includeArchived && s.isArchived) continue;
    if (s.sessionType === 'workstream' || s.sessionType === 'blitz') continue;
    if (isUnread(s.id)) ids.push(s.id);
  }
  return ids.sort();
}

/**
 * Root rows the Unread filter keeps: the root of every unread session, so a
 * workstream whose own row is read still shows when one of its children is unread.
 */
export function unreadRootIds(
  unreadIds: Iterable<string>,
  registry: ReadonlyMap<string, SessionMeta>,
): Set<string> {
  const roots = new Set<string>();
  for (const id of unreadIds) {
    let current = id;
    const seen = new Set<string>();
    for (;;) {
      seen.add(current);
      const parentId = registry.get(current)?.parentSessionId;
      if (!parentId || seen.has(parentId) || !registry.has(parentId)) break;
      current = parentId;
    }
    roots.add(current);
  }
  return roots;
}
