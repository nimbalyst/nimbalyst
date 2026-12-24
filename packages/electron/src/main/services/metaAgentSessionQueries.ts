/**
 * The workspace-scoped `ai_sessions` reads the meta-agent tools run, split out
 * of `MetaAgentService` so the SQL (and the spawn ceilings it enforces) sits in
 * one small module rather than inside the orchestration flow.
 *
 * Every query here is keyed by the workspace a session is STORED under, which
 * is not always the spelling the caller arrived with — see
 * `utils/workspaceIdentity` (https://github.com/nimbalyst/nimbalyst/issues/1551).
 */

import { database as databaseWorker } from '../database/PGLiteDatabaseWorker';
import { automaticChildUpdateFilter } from './ai/automaticChildUpdates';

/**
 * Settings > Agent Features labels, named in refusals so the agent can tell
 * the user which setting to raise (#1931, #2102).
 */
export const MAX_CONCURRENT_SETTING_LABEL = 'Max concurrent child sessions';
export const MAX_LIFETIME_SETTING_LABEL = 'Max child sessions per agent';

/** Read per call so a changed setting applies to the next spawn. Defaults 4 and 50. */
async function readSpawnLimits(): Promise<{ maxInFlight: number; lifetimeBackstop: number }> {
  // Loaded lazily: SettingsService pulls in electron-store, which the query
  // helpers here do not otherwise need.
  const { getSettingsService } = await import('./SettingsService');
  const settings = getSettingsService();
  return {
    maxInFlight: settings.get('agent.maxConcurrentChildSessions'),
    lifetimeBackstop: settings.get('agent.maxLifetimeChildSessions'),
  };
}

export async function getSessionStatusRow(sessionId: string, workspaceId: string): Promise<any | null> {
  const { rows } = await databaseWorker.query<any>(
    `SELECT id, title, provider, model, status, last_activity, updated_at, created_by_session_id, agent_role
       FROM ai_sessions
       WHERE id = $1 AND workspace_id = $2
       LIMIT 1`,
    [sessionId, workspaceId]
  );
  return rows[0] || null;
}

export async function getSpawnedSessionRows(metaSessionId: string, workspaceId: string, db: Pick<typeof databaseWorker, 'query'> = databaseWorker): Promise<any[]> {
  const { rows } = await db.query<any>(
    `SELECT id, title, provider, model, status, last_activity, created_at, updated_at, worktree_id, agent_role, created_by_session_id
       FROM ai_sessions
       WHERE workspace_id = $1
         AND created_by_session_id = $2
         AND (is_archived = FALSE OR is_archived IS NULL)
       ORDER BY created_at DESC`,
    [workspaceId, metaSessionId]
  );
  return rows;
}

/**
 * Two independent gates on how many children a parent can spawn.
 *
 * The concurrent limit (`agent.maxConcurrentChildSessions`) counts children currently active (running /
 * waiting_for_input) or with a durable pending/executing prompt. Deferred
 * launches remain charged while queue-drive waits for a window or provider.
 * A finished child with no queued work frees a slot for another launch.
 *
 * The lifetime limit (`agent.maxLifetimeChildSessions`) bounds ALL children ever created (any status,
 * non-archived). An in-flight count alone does NOT bound SEQUENTIAL re-spawn
 * runaways: a completion-wakeup re-drives the parent, a weak model spawns
 * another child, the child settles in milliseconds, so the in-flight count
 * stays ~0 and never fires. This backstop catches that loop without imposing a
 * low lifetime cap on normal use. Mirrors the created_by_session_id query in
 * `getSpawnedSessionRows`.
 */
export async function assertChildSpawnCapacity(workspaceId: string, metaSessionId: string, db: Pick<typeof databaseWorker, 'query'> = databaseWorker, pendingIds: string[] = [], automatic = true): Promise<void> {
  // SUM(CASE ...) rather than COUNT(*) FILTER (...) so the aggregate is
  // portable across both PGLite and better-sqlite3 (see DATABASE.md).
  const { rows } = await db.query<{ in_flight: string; total: string }>(
    `SELECT
         SUM(CASE WHEN status IN ('running', 'waiting_for_input')
                   OR EXISTS (SELECT 1 FROM queued_prompts q WHERE q.session_id = ai_sessions.id AND q.status IN ('pending', 'executing')${automaticChildUpdateFilter(automatic, 'q')})
                  THEN 1 ELSE 0 END)::text AS in_flight,
         SUM(CASE WHEN CAST(metadata->>'managerReassignedByUser' AS TEXT) IN ('true', '1')
                   AND (metadata->>'originalSpawnerSessionId' IS NULL OR metadata->>'originalSpawnerSessionId' <> created_by_session_id)
                  THEN 0 ELSE 1 END)::text AS total
       FROM ai_sessions
       WHERE workspace_id = $1
         AND created_by_session_id = $2
         AND (is_archived = FALSE OR is_archived IS NULL)
         ${pendingIds.length ? `AND id NOT IN (${pendingIds.map((_, index) => `$${index + 3}`).join(', ')})` : ''}`,
    [workspaceId, metaSessionId, ...pendingIds]
  );

  const inFlightCount = Number(rows[0]?.in_flight ?? '0') + pendingIds.length;
  const totalCount = Number(rows[0]?.total ?? '0') + pendingIds.length;
  const { maxInFlight, lifetimeBackstop } = await readSpawnLimits();
  if (inFlightCount >= maxInFlight) {
    throw new Error(
      `Too many child sessions running at once (${inFlightCount}/${maxInFlight} in flight). ` +
      `Wait for a spawned session to finish before spawning more. ` +
      `The user can raise this limit in Settings > Agent Features > "${MAX_CONCURRENT_SETTING_LABEL}".`
    );
  }
  if (totalCount >= lifetimeBackstop) {
    throw new Error(
      `Meta-agent lifetime spawn backstop reached (${lifetimeBackstop} total children spawned by this parent); refusing to spawn more. ` +
      `Archiving finished child sessions frees capacity, and the user can raise this limit in Settings > Agent Features > "${MAX_LIFETIME_SETTING_LABEL}".`
    );
  }
}

const pendingSpawns = new Map<string, Set<string>>();
const reservationLanes = new Map<string, Promise<unknown>>();

/** Reserve before side effects; inserted rows are excluded while their reservation counts them. */
export async function reserveChildSpawnCapacity(workspaceId: string, managerId: string, childId: string, db: Pick<typeof databaseWorker, 'query'> = databaseWorker, automaticChildReporting: () => boolean = () => true): Promise<() => void> {
  const key = JSON.stringify([workspaceId, managerId]);
  const reserve = (reservationLanes.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const pending = pendingSpawns.get(key) ?? new Set<string>();
    await assertChildSpawnCapacity(workspaceId, managerId, db, [...pending], automaticChildReporting());
    pending.add(childId);
    pendingSpawns.set(key, pending);
    return () => { pending.delete(childId); if (!pending.size && pendingSpawns.get(key) === pending) pendingSpawns.delete(key); };
  });
  reservationLanes.set(key, reserve);
  void reserve.finally(() => { if (reservationLanes.get(key) === reserve) reservationLanes.delete(key); }).catch(() => {});
  return reserve;
}
