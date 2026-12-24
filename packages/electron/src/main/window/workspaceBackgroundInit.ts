import { autoMatchTeamForWorkspace } from '../services/TeamService';
import { initializeTrackerSync } from '../services/TrackerSyncManager';
import { ensureWorkspaceLocalNumbersInBackground } from '../services/tracker/ensureWorkspaceLocalNumbers';
import { updateTrackerSchemaWorkspace } from '../services/TrackerSchemaService';
import { setWorkspaceBackgroundInit } from './windowState';
import { noticeProjectConfigEligibility } from '../services/sync/projectConfigEligibility';

/**
 * The background work every project window starts when a project is bound to
 * it (bindWorkspaceToWindow). Installed from startup rather than imported by
 * WindowManager, so the window module does not pull the team and tracker-sync
 * graph into everything that imports it.
 */
export function installWorkspaceBackgroundInit(): void {
  setWorkspaceBackgroundInit((workspacePath) => {
    // All idempotent per workspace; they may probe git remotes, so they run
    // after the open has yielded the main thread.
    void autoMatchTeamForWorkspace(workspacePath).catch(() => {});
    void initializeTrackerSync(workspacePath).catch(() => {});
    // Sibling, not a step inside tracker sync: that path returns early for a
    // workspace with no team, which is exactly the workspace whose items have
    // nothing but a local number.
    ensureWorkspaceLocalNumbersInBackground(workspacePath);
    updateTrackerSchemaWorkspace(workspacePath);
    noticeProjectConfigEligibility(workspacePath); // All-projects sync: publish this project's config now.
  });
}
