import { database } from '../../database/PGLiteDatabaseWorker';
import { sameWorkspaceIdentity } from '../../utils/workspaceIdentity';
import type { RunSheetResolveResult } from '../../../shared/runSheet';
import { readRunSheetHead, resolveRunSheetForSession, type RunSheetSessionRow } from './runSheetDiscovery';

export async function getRunSheetSession(sessionId: string, workspacePath: string): Promise<RunSheetSessionRow | null> {
  const { rows } = await database.query<any>(
    `SELECT s.id, s.workspace_id, s.created_by_session_id,
            s.metadata->>'originalSpawnerSessionId' AS original_spawner_session_id,
            w.path AS worktree_path
       FROM ai_sessions s
       LEFT JOIN worktrees w ON s.worktree_id = w.id
      WHERE s.id = $1
      LIMIT 1`,
    [sessionId],
  );
  const row = rows[0];
  if (!row || !sameWorkspaceIdentity(row.workspace_id, workspacePath)) return null;
  return {
    id: row.id,
    workspacePath: row.workspace_id,
    createdBySessionId: row.created_by_session_id ?? null,
    originalSpawnerSessionId: row.original_spawner_session_id ?? null,
    worktreePath: row.worktree_path ?? null,
  };
}

export async function resolveRunSheet(sessionId: string, workspacePath: string): Promise<RunSheetResolveResult> {
  const candidatePaths: string[] = [];
  const match = await resolveRunSheetForSession(sessionId, workspacePath, {
    getSession: getRunSheetSession,
    readHead: (filePath) => {
      candidatePaths.push(filePath);
      return readRunSheetHead(filePath);
    },
  });
  return { candidatePaths, ...(match ?? { filePath: null }) };
}
