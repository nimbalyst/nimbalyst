import { SESSION_INDEX_TTL_MS } from '@nimbalyst/collab-protocol';
import { store } from '../../utils/store';
import { resolveProjectPath } from '../../utils/workspaceDetection';
import { listOpenWorkspacePaths } from '../../window/windowState';
import { projectConfigPaths } from './projectSyncConfig';

/**
 * Workspace paths sync work is bounded to under `all` mode: every project open
 * in a window (each window's primary project and its project rail) plus every
 * workspace with a session updated inside the 30-day session index window.
 * Sessions older than that window are not listed on the phone, so a project
 * with no session inside it has nothing for a phone to open.
 */
export async function listRecentProjectWorkspaces(now = Date.now()): Promise<{ open: string[]; recent: string[] }> {
  const { getRecentSessionWorkspaceIds } = await import('../PGLiteSessionStore');
  return {
    open: listOpenWorkspacePaths(),
    recent: await getRecentSessionWorkspaceIds(now - SESSION_INDEX_TTL_MS),
  };
}

/** Raw workspace paths (worktrees included) that a coverage change may start covering. */
export async function listCoverageCandidates(): Promise<string[]> {
  const { open, recent } = await listRecentProjectWorkspaces();
  return [...new Set([...open, ...recent])];
}

/** The projectConfigSync project list for the stored config (see projectConfigPaths). */
export async function listProjectConfigPaths(): Promise<string[]> {
  const scope = store.get('sessionSync');
  if (scope?.projectMode !== 'all') return projectConfigPaths(scope, [], [], resolveProjectPath);
  const { open, recent } = await listRecentProjectWorkspaces();
  return projectConfigPaths(scope, open, recent, resolveProjectPath);
}
