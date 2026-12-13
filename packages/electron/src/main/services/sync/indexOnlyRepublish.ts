import { isRetainedSession } from '@nimbalyst/collab-protocol';
import type { SyncProvider } from '@nimbalyst/runtime/sync/types';

// No imports beyond the protocol and runtime types: the runtime package's
// tests read this selection, and pulling the electron store (and with it
// Electron's type declarations) into that program breaks its typecheck.

type ServerIndex = Awaited<ReturnType<NonNullable<SyncProvider['fetchIndex']>>>;

/**
 * Server rows whose index entry this desktop should republish without
 * touching messages: rows in a project the user did not enable that do not
 * yet say `transcriptSyncDisabled` (published before the flag existed, or
 * before the project was disabled), plus any forced rows. Only rows that are
 * also local sessions are ever republished; the caller intersects.
 *
 * Cost: one billed index write per listed, retained, opted-out session, once.
 * After that the server row carries the flag and this selects nothing.
 */
export function selectIndexOnlyRepublish(
  serverIndex: ServerIndex,
  isProjectEnabled: (workspaceId: string) => boolean,
  now: number,
  forceIds: ReadonlySet<string> = new Set(),
): { sessionIds: Set<string>; optedOutProjects: Set<string> } {
  const sessionIds = new Set<string>();
  const optedOutProjects = new Set<string>();
  for (const row of serverIndex.sessions) {
    const enabled = isProjectEnabled(row.projectId);
    const needsFlag = !enabled && !row.transcriptSyncDisabled && isRetainedSession(row.updatedAt, now);
    if (!needsFlag && !forceIds.has(row.sessionId)) continue;
    sessionIds.add(row.sessionId);
    if (!enabled) optedOutProjects.add(row.projectId);
  }
  return { sessionIds, optedOutProjects };
}
