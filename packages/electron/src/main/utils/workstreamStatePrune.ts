/**
 * Eviction plan for accumulated per-workstream UI state.
 *
 * `WorkspaceState.workstreamStates` holds one entry per workstream -- layout
 * mode, split ratio, sidebar visibility, open files -- keyed by session id, and
 * nothing ever removed them. One workspace had grown to 3,798 entries (2.0MB)
 * against 683 live sessions. Because the settings store rewrites the whole file
 * on every `set`, that dead weight was paid on every persist.
 *
 * The decision is kept as a pure function so the dangerous part -- choosing what
 * to delete -- is testable without a database or a real settings file. The
 * caller supplies the live session ids; this returns the plan.
 */

export interface WorkstreamStatePrunePlan {
  /** Keys safe to delete. */
  remove: string[];
  /** Entries that will survive. */
  keptCount: number;
}

export function planWorkstreamStatePrune(
  existing: Record<string, unknown> | undefined,
  liveSessionIds: ReadonlySet<string>,
): WorkstreamStatePrunePlan {
  const keys = Object.keys(existing ?? {});

  // An empty session set is indistinguishable from "the query failed" or "the
  // database was not ready yet". Deleting every entry on that basis is exactly
  // the class of mistake this codebase has been bitten by before, so treat it
  // as no-information and leave the data alone.
  if (liveSessionIds.size === 0) {
    return { remove: [], keptCount: keys.length };
  }

  const remove = keys.filter(key => !liveSessionIds.has(key));
  return { remove, keptCount: keys.length - remove.length };
}

interface SavedResource {
  resource?: { kind?: string; resourceId?: string; sessionId?: string };
}

interface SavedWorkstream {
  openResources?: Array<SavedResource | null>;
  activeResourceId?: string | null;
}

const MCP_APP_RESTORE_LOOKUP_TIMEOUT_MS = 1_000;

/** Query just the origins referenced by saved MCP App tabs, in one batch. */
export async function findEndedMcpAppSessions(
  workstreams: ReadonlyArray<unknown>,
  getSessions: (ids: string[]) => Promise<Array<{ id: string; isArchived?: boolean }>>,
): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const raw of workstreams) {
    const state = raw as SavedWorkstream | null;
    if (!Array.isArray(state?.openResources)) continue;
    for (const tab of state.openResources) {
      const resource = tab?.resource;
      if (resource?.kind === 'mcpApp' && typeof resource.sessionId === 'string') ids.add(resource.sessionId);
    }
  }
  if (!ids.size) return ids;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const sessions = await Promise.race([
    getSessions([...ids]),
    new Promise<undefined>(resolve => {
      timer = setTimeout(resolve, MCP_APP_RESTORE_LOOKUP_TIMEOUT_MS, undefined);
    }),
  ]).finally(() => clearTimeout(timer));
  // A stalled or empty read gives us no basis to remove saved references.
  if (!sessions?.length) return new Set();
  for (const session of sessions) {
    if (!session.isArchived) ids.delete(session.id);
  }
  return ids;
}

/** Update only MCP App entries whose originating session was confirmed ended. */
export function pruneEndedMcpAppTabs(
  workstreams: Record<string, unknown>,
  ended: ReadonlySet<string>,
  workstreamId?: string,
): boolean {
  let changed = false;
  for (const id of workstreamId === undefined ? Object.keys(workstreams) : [workstreamId]) {
    const state = workstreams[id] as SavedWorkstream | null;
    if (!Array.isArray(state?.openResources)) continue;
    const removed = new Set<string>();
    const keep = state.openResources.filter(tab => {
      const resource = tab?.resource;
      if (resource?.kind !== 'mcpApp' || !resource.sessionId || !ended.has(resource.sessionId)) return true;
      if (resource.resourceId) removed.add(resource.resourceId);
      return false;
    });
    if (keep.length === state.openResources.length) continue;
    workstreams[id] = {
      ...state,
      openResources: keep,
      ...(state.activeResourceId && removed.has(state.activeResourceId)
        ? { activeResourceId: keep.at(-1)?.resource?.resourceId ?? null } : {}),
    };
    changed = true;
  }
  return changed;
}
