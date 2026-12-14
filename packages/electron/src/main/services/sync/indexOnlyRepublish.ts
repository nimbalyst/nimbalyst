import { isRetainedSession } from '@nimbalyst/collab-protocol';
import type { SyncProvider } from '@nimbalyst/runtime/sync/types';

type ServerIndex = Awaited<ReturnType<NonNullable<SyncProvider['fetchIndex']>>>;

/** Whether this desktop decides the row's mark: it hosts it, or nobody is recorded as host. */
export function hostsRow(row: { hostDeviceId?: string }, localDeviceId: string | undefined): boolean {
  return !row.hostDeviceId || !localDeviceId || row.hostDeviceId === localDeviceId;
}

/**
 * Server rows whose index entry this desktop should republish without
 * touching messages: rows in a project the user did not enable whose server
 * mark does not say `transcriptSyncDisabled` yet (published before the mark
 * existed, or before the project was disabled), plus any forced rows. A row
 * another desktop hosts is skipped: its mark is that desktop's to set, and
 * selecting it here would load and offer it on every pass without effect.
 * Only rows that are also local sessions are ever republished; the caller
 * intersects.
 *
 * Absent and false are the same here (NIM-7951 invariant 3): a server row
 * written before the column existed is not selected merely to turn NULL
 * into 0. After one send the server row carries the mark and this selects
 * nothing.
 */
export function selectIndexOnlyRepublish(
  serverIndex: ServerIndex,
  isProjectEnabled: (workspaceId: string) => boolean,
  now: number,
  forceIds: ReadonlySet<string> = new Set(),
  localDeviceId?: string,
): { sessionIds: Set<string>; markIds: Set<string>; optedOutProjects: Set<string> } {
  const sessionIds = new Set<string>();
  const markIds = new Set<string>();
  const optedOutProjects = new Set<string>();
  for (const row of serverIndex.sessions) {
    const enabled = isProjectEnabled(row.projectId);
    const needsMark = !enabled && row.transcriptSyncDisabled !== true && hostsRow(row, localDeviceId)
      && isRetainedSession(row.updatedAt, now);
    if (!needsMark && !forceIds.has(row.sessionId)) continue;
    sessionIds.add(row.sessionId);
    if (needsMark && !forceIds.has(row.sessionId)) markIds.add(row.sessionId);
    if (!enabled) optedOutProjects.add(row.projectId);
  }
  return { sessionIds, markIds, optedOutProjects };
}
