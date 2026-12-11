import { compareManualOrder } from './sessionHistoryOrder';
/** Tree projection shared by the sidebar, navigation, and move validation. */
export interface TreeSession {
  id: string;
  parentSessionId?: string | null;
  worktreeId?: string | null;
  workspaceId?: string;
  remoteHostDeviceId?: string;
  sessionType?: string;
  /** A workstream the user created on purpose; never merged into its child. */
  userWorkstream?: boolean;
  isPinned?: boolean;
  createdAt: number;
  updatedAt?: number;
  uncommittedCount?: number;
}

export interface SessionTreeNode<T extends TreeSession> {
  session: T;
  children: SessionTreeNode<T>[];
  depth: number;
  activity: number;
  uncommittedCount: number;
  ids: string[];
}

/** Mirrors MAX_SESSION_DEPTH in main/services/sessionHierarchy.ts, which enforces it. */
export const MAX_TREE_DEPTH = 256;

export function treeIndent(depth: number) {
  return { level: Math.min(Math.max(0, depth), 3), rail: depth > 3 };
}

/**
 * Missing parents become visible roots; corrupt cycles are cut without losing rows.
 * With `manualRanks` (the list is sorted by Manual, #2028) siblings follow the
 * saved order instead of activity; pinned siblings still come first.
 */
export function buildSessionTree<T extends TreeSession>(rows: readonly T[], manualRanks?: ReadonlyMap<string, number>): SessionTreeNode<T>[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const nodes = new Map<string, SessionTreeNode<T>>();
  const parentIds = new Map<string, string>();
  for (const row of byId.values()) {
    nodes.set(row.id, {
      session: row,
      children: [],
      depth: 0,
      activity: row.updatedAt ?? row.createdAt,
      uncommittedCount: row.uncommittedCount ?? 0,
      ids: [row.id],
    });
    const parent = row.parentSessionId && byId.get(row.parentSessionId);
    if (!parent || parent.id === row.id || (parent.worktreeId ?? null) !== (row.worktreeId ?? null)) continue;
    const seen = new Set([row.id]);
    let cursor: string | undefined = parent.id;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      cursor = parentIds.get(cursor);
    }
    if (!cursor) parentIds.set(row.id, parent.id);
  }
  const roots: SessionTreeNode<T>[] = [];
  for (const node of nodes.values()) {
    const parent = nodes.get(parentIds.get(node.session.id) ?? '');
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const finish = (node: SessionTreeNode<T>, depth: number) => {
    node.depth = depth;
    for (const child of node.children) {
      finish(child, depth + 1);
      node.activity = Math.max(node.activity, child.activity);
      node.uncommittedCount += child.uncommittedCount;
      node.ids.push(...child.ids);
    }
    node.children.sort(compare);
  };
  const compare = manualRanks
    ? (a: SessionTreeNode<T>, b: SessionTreeNode<T>) =>
        Number(!!b.session.isPinned) - Number(!!a.session.isPinned) ||
        compareManualOrder(manualRanks, a.session, b.session)
    : compareNodes<T>;
  roots.forEach((node) => finish(node, 0));
  return roots.sort(compare);
}

function compareNodes<T extends TreeSession>(a: SessionTreeNode<T>, b: SessionTreeNode<T>) {
  return (
    Number(!!b.session.isPinned) - Number(!!a.session.isPinned) ||
    b.activity - a.activity ||
    a.session.id.localeCompare(b.session.id)
  );
}

/** True for the folder-style grouping row, as opposed to a session that has children. */
export function isWorkstreamContainer(session: Pick<TreeSession, 'sessionType'>): boolean {
  return session.sessionType === 'workstream';
}

/** The sidebar renders a row as a tree when it groups sessions; an empty workstream still does. */
export function rendersAsSessionTree(session: { sessionType?: string; childCount?: number }): boolean {
  return isWorkstreamContainer(session) || (session.childCount ?? 0) > 0;
}

/** Ids of every node that has children, whether or not it is currently expanded. */
export function treeParentIds<T extends TreeSession>(rows: readonly T[]): string[] {
  const ids: string[] = [];
  const visit = (node: SessionTreeNode<T>) => {
    if (!node.children.length) return;
    ids.push(node.session.id);
    node.children.forEach(visit);
  };
  buildSessionTree(rows).forEach(visit);
  return ids;
}

/**
 * Wrappers the app created automatically before the session tree carry no meaning
 * with one session in them, so they are hidden behind that session. A workstream
 * the user made (`userWorkstream`) always keeps its row.
 */
export function mergedTreeHeader<T extends TreeSession>(node: SessionTreeNode<T>): SessionTreeNode<T> {
  return isWorkstreamContainer(node.session) && !node.session.userWorkstream && node.children.length === 1
    ? node.children[0]
    : node;
}

/** Visible preorder is also the range-selection order; hidden wrappers never participate. */
export function visibleSessionTreeIds<T extends TreeSession>(
  rows: readonly T[],
  isExpanded: (node: SessionTreeNode<T>) => boolean
): string[] {
  const ids: string[] = [];
  const visit = (node: SessionTreeNode<T>) => {
    ids.push(node.session.id);
    if (isExpanded(node)) node.children.forEach(visit);
  };
  buildSessionTree(rows).forEach((root) => visit(mergedTreeHeader(root)));
  return ids;
}

/** The session and its ancestors up to the sidebar root; stops at a blitz parent, a worktree boundary, or a cycle. */
export function sessionTreePath(id: string, rows: ReadonlyMap<string, TreeSession>): string[] {
  const path = [id];
  const visited = new Set<string>();
  let current = id;
  while (!visited.has(current)) {
    visited.add(current);
    const row = rows.get(current);
    const parent = row?.parentSessionId && rows.get(row.parentSessionId);
    if (
      !row ||
      !parent ||
      parent.sessionType === 'blitz' ||
      (row.worktreeId ?? null) !== (parent.worktreeId ?? null) ||
      visited.has(parent.id)
    )
      break;
    current = parent.id;
    path.push(current);
  }
  return path;
}

export function sessionTreeRootId(id: string, rows: ReadonlyMap<string, TreeSession>): string {
  const path = sessionTreePath(id, rows);
  return path[path.length - 1];
}

/**
 * Title search: the sidebar roots whose tree holds a match, and the ancestors to open
 * so a nested match is visible. A match's own expansion is left alone, so a matching
 * parent keeps its children behind its chevron.
 */
export function titleSearchReveal(
  rows: ReadonlyMap<string, TreeSession>,
  matches: (row: TreeSession) => boolean
): { rootIds: Set<string>; expandIds: Set<string> } {
  const rootIds = new Set<string>();
  const expandIds = new Set<string>();
  for (const row of rows.values()) {
    if (!matches(row)) continue;
    const path = sessionTreePath(row.id, rows);
    rootIds.add(path[path.length - 1]);
    for (const id of path.slice(1)) expandIds.add(id);
  }
  return { rootIds, expandIds };
}

/** A hidden archived session is not a title match; its ancestors are still walked. */
export function titleSearchMatcher(query: string, showArchived: boolean) {
  const q = query.trim().toLowerCase();
  return (row: TreeSession & { title?: string; isArchived?: boolean }) =>
    (showArchived || !row.isArchived) && (row.title ?? '').toLowerCase().includes(q);
}

/**
 * The search-only expansion entries for a query. Keyed by the query as well as the
 * ancestors, so a new query re-opens ancestors the user collapsed under the old one.
 */
export function searchExpandKey(query: string, expandIds: Iterable<string> | null): string {
  return expandIds ? [query.trim().toLowerCase(), ...[...expandIds].sort()].join('\0') : '';
}
export function searchExpandEntries(key: string): Map<string, boolean> {
  return new Map(key ? key.split('\0').slice(1).map((id) => [id, true] as const) : []);
}

/** Collapse all / Expand all during search: ancestors opened by search change only their override. */
export function bulkTreeExpand(ids: readonly string[], overrides: ReadonlyMap<string, boolean>, expanded: boolean) {
  return {
    persistIds: ids.filter((id) => !overrides.has(id)),
    overrides: overrides.size ? new Map([...overrides.keys()].map((id) => [id, expanded] as const)) : overrides,
  };
}

/** Server is authoritative; this check supplies immediate drag and picker feedback. */
export function sessionMoveError(
  rows: ReadonlyMap<string, TreeSession>,
  sourceId: string,
  parentId: string | null
): string | null {
  const source = rows.get(sourceId);
  if (!source) return 'Session is no longer available';
  if (source.sessionType === 'workstream' || source.sessionType === 'blitz')
    return 'Containers must stay at top level';
  if (parentId === null) return null;
  const parent = rows.get(parentId);
  if (!parent) return 'Parent is no longer available';
  if (
    (source.remoteHostDeviceId ?? '') !== (parent.remoteHostDeviceId ?? '') ||
    (source.workspaceId && parent.workspaceId && source.workspaceId !== parent.workspaceId)
  )
    return 'Sessions must stay in the same workspace and machine';
  if (parent.sessionType === 'blitz') return 'Blitz sessions cannot receive moved sessions';
  if ((source.worktreeId ?? null) !== (parent.worktreeId ?? null))
    return 'Sessions must stay in the same worktree';
  let depth = 1;
  let cursor: TreeSession | undefined = parent;
  const seen = new Set<string>();
  while (cursor) {
    if (cursor.id === sourceId) return 'A session cannot move under its descendant';
    if (seen.has(cursor.id)) return 'The target has a cyclic parent chain';
    seen.add(cursor.id);
    if (!cursor.parentSessionId) break;
    cursor = rows.get(cursor.parentSessionId);
    if (!cursor) return 'Parent hierarchy is not loaded';
    depth++;
  }
  const forest = buildSessionTree([...rows.values()]);
  const find = (nodes: SessionTreeNode<TreeSession>[]): SessionTreeNode<TreeSession> | undefined => {
    for (const node of nodes) {
      if (node.session.id === sourceId) return node;
      const found = find(node.children);
      if (found) return found;
    }
    return undefined;
  };
  const node = find(forest);
  const height = (n: SessionTreeNode<TreeSession>): number =>
    n.children.length ? 1 + Math.max(...n.children.map(height)) : 0;
  return depth + (node ? height(node) : 0) > MAX_TREE_DEPTH ? `The moved tree would exceed ${MAX_TREE_DEPTH} levels` : null;
}
