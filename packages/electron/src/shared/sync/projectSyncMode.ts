/**
 * Which projects personal (mobile) sync covers.
 *
 * Two modes:
 * - `selected` (also the meaning of a missing mode, so configs written before
 *   the mode existed keep their behaviour): only `enabledProjects`.
 * - `all`: every project on this computer, including ones opened later,
 *   except `excludedProjects`.
 *
 * This is the one rule both processes use. Main applies it to what is
 * uploaded; the renderer uses it to draw the project list. Do not re-derive
 * "sync is on" from `enabledProjects.length` anywhere else: in `all` mode
 * that list can be empty while sync is on.
 */

export type ProjectSyncMode = 'all' | 'selected';

/** The fields of the sync config (and of a per-account profile) this rule reads. */
export interface ProjectSyncScope {
  projectMode?: ProjectSyncMode;
  enabledProjects?: readonly string[];
  excludedProjects?: readonly string[];
}

export function resolveProjectSyncMode(scope: ProjectSyncScope | null | undefined): ProjectSyncMode {
  return scope?.projectMode === 'all' ? 'all' : 'selected';
}

/** Whether sync as a whole is on: `all` mode, or at least one selected project. */
export function isProjectSyncOn(scope: ProjectSyncScope | null | undefined): boolean {
  if (!scope) return false;
  return resolveProjectSyncMode(scope) === 'all' || (scope.enabledProjects?.length ?? 0) > 0;
}

/**
 * Whether one project is covered.
 *
 * `resolve` maps a worktree path to its parent project, so a session running
 * in `<project>_worktrees/<name>` follows the project the user chose or
 * excluded. It can touch the disk; it is only called when the path itself is
 * not listed.
 */
export function isProjectSynced(
  scope: ProjectSyncScope | null | undefined,
  projectPath: string,
  resolve?: (projectPath: string) => string,
): boolean {
  if (!scope) return false;
  const mode = resolveProjectSyncMode(scope);
  const list = (mode === 'all' ? scope.excludedProjects : scope.enabledProjects) ?? [];
  let listed = list.includes(projectPath);
  if (!listed && resolve && list.length > 0) {
    const resolved = resolve(projectPath);
    listed = resolved !== projectPath && list.includes(resolved);
  }
  return mode === 'all' ? !listed : listed;
}
