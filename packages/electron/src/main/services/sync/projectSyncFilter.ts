import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { store } from '../../utils/store';
import { resolveProjectPath } from '../../utils/workspaceDetection';
import { transcriptBackfill, type TranscriptBackfill } from './transcriptBackfill';
import { isProjectSynced, type ProjectSyncScope } from '../../../shared/sync/projectSyncMode';

export type ProjectSyncScopeSource = () => ProjectSyncScope | null | undefined;

const storedScope: ProjectSyncScopeSource = () => store.get('sessionSync');

/** `resolve` with one disk touch per distinct workspace path. */
function memoizeResolve(resolve: (workspaceId: string) => string): (workspaceId: string) => string {
  const resolvedByWorkspace = new Map<string, string>();
  return (workspaceId) => {
    let resolved = resolvedByWorkspace.get(workspaceId);
    if (resolved === undefined) {
      resolved = resolve(workspaceId);
      resolvedByWorkspace.set(workspaceId, resolved);
    }
    return resolved;
  };
}

/**
 * Predicate handed to `getAllSessionsForSync` so reconciliation never loads
 * sessions from projects sync does not cover. Coverage is the shared rule in
 * `shared/sync/projectSyncMode.ts`: `selected` mode (or no mode, for configs
 * written before it existed) covers `enabledProjects`, so an empty list syncs
 * nothing; `all` mode covers every project except `excludedProjects`.
 *
 * Sessions running in a git worktree may have a workspaceId of
 * ".../<project>_worktrees/<name>" rather than the parent project path the user
 * chose. Claude sessions normally adopt the parent path via
 * adoptWorktreeForSession(), but the Codex provider currently does not, so a
 * Codex worktree session keeps the raw worktree path and follows its parent in
 * both modes. `resolveProjectPath` touches the disk, so this runs once per
 * distinct workspace path rather than once per session.
 */
export function createEnabledProjectFilter(
  getScope: ProjectSyncScopeSource = storedScope,
  resolve: (workspaceId: string) => string = resolveProjectPath,
): (workspaceId: string) => boolean {
  const scope = getScope();
  const cachedResolve = memoizeResolve(resolve);
  return (workspaceId: string) => isProjectSynced(scope, workspaceId, cachedResolve);
}

/**
 * Whether a project is covered right now. The config is read on every call so
 * a Settings change applies without restarting sync; each workspace path
 * resolves (a disk touch) once.
 */
export function createLiveProjectEnabledCheck(
  getScope: ProjectSyncScopeSource = storedScope,
  resolve: (workspaceId: string) => string = resolveProjectPath,
): (workspaceId: string) => boolean {
  const cachedResolve = memoizeResolve(resolve);
  return (workspaceId) => isProjectSynced(getScope(), workspaceId, cachedResolve);
}

/**
 * The live-message counterpart of the reconcile filter (NIM-7479): whether a
 * session's new transcript rows may be uploaded. The session's workspace is
 * looked up once.
 */
export function createLiveSessionSyncFilter(
  getWorkspaceId: (sessionId: string) => Promise<string | null | undefined>,
  getScope?: ProjectSyncScopeSource,
  resolve?: (workspaceId: string) => string,
): (sessionId: string) => Promise<boolean> {
  const workspaceBySession = new Map<string, string | null>();
  const isEnabled = createLiveProjectEnabledCheck(getScope, resolve);
  return async (sessionId) => {
    let workspaceId = workspaceBySession.get(sessionId);
    if (workspaceId === undefined) {
      workspaceId = (await getWorkspaceId(sessionId)) ?? null;
      workspaceBySession.set(sessionId, workspaceId);
    }
    return workspaceId !== null && isEnabled(workspaceId);
  };
}

/**
 * The provider's `isTranscriptSyncDisabled`: true for a project sync does not
 * cover (not selected, or excluded under `all`), a project covered so recently
 * no reconcile has read the server since, or a session whose earlier
 * transcript is still owed (see transcriptBackfill.ts). With an empty session
 * id it answers for the project alone; the provider's transcript batches ask
 * that before each batch, so an exclusion stops queued uploads without a
 * session's own owed transcript blocking its backfill.
 */
export function createTranscriptSyncDisabledPredicate(
  backfill: Pick<TranscriptBackfill, 'isWithheld'> = transcriptBackfill,
  getScope?: ProjectSyncScopeSource,
  resolve?: (workspaceId: string) => string,
): (projectId: string, sessionId: string) => boolean {
  const isEnabled = createLiveProjectEnabledCheck(getScope, resolve);
  return (projectId, sessionId) => !isEnabled(projectId) || backfill.isWithheld(projectId, sessionId);
}

/** A turn in progress on this desktop; its rows publish live (see selectSessionsForIndexSync). */
export function isSessionMidTurn(sessionId: string): boolean {
  const status = getSessionStateManager().getSessionState(sessionId)?.status;
  return status === 'running' || status === 'waiting_for_input';
}
