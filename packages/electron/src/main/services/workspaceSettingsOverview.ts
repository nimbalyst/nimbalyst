import type { SessionSyncConfig, WorkspaceState } from '../utils/store';
import { isProjectSynced } from '../../shared/sync/projectSyncMode';

/** The name the trust setting has in the UI. */
export function agentTrustLabelFor(permissionMode: string | null, allowAllUsesClassifier: boolean): string {
  if (permissionMode === null) return 'Untrusted';
  if (permissionMode === 'bypass-all') return allowAllUsesClassifier ? 'Agent-verified' : 'Allow everything';
  return permissionMode === 'allow-all' ? 'Allow edits only' : 'Ask every time';
}

export function getWorkspaceSettingsOverview(
  workspacePath: string,
  workspace: WorkspaceState,
  sync: SessionSyncConfig | undefined,
) {
  const agentPermissionMode = workspace.agentPermissions?.permissionMode ?? null;
  // #1517: bypass-all stores both Agent-verified and Allow everything. Report
  // the flag even when inactive so agents can see what a trust toggle preserves.
  const allowAllUsesClassifier = workspace.agentPermissions?.allowAllUsesClassifier === true;
  const agentTrustLabel = agentTrustLabelFor(agentPermissionMode, allowAllUsesClassifier);

  return {
    path: workspacePath,
    accountId: workspace.accountId ?? null,
    trackerSharingMigration: workspace.trackerSharingMigration ?? null,
    issueKeyPrefix: workspace.issueKeyPrefix ?? null,
    // Selected, or not excluded under all-projects mode.
    sessionSyncEnabled: isProjectSynced(sync, workspacePath),
    docSyncEnabled: (sync?.docSyncEnabledProjects ?? []).includes(workspacePath),
    agentPermissionMode,
    allowAllUsesClassifier,
    agentTrustLabel,
  };
}
