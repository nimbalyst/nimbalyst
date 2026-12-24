import {
  isProjectSyncOn,
  type ProjectSyncMode,
} from '../../../../shared/sync/projectSyncMode';

/**
 * Project sync selection for the Mobile App panel.
 *
 * Two independent-looking axes with one dependency between them:
 * - `enabledProjects` — the project is reachable from the mobile app at all.
 * - `docSyncEnabledProjects` — its `.md` files sync too. A doc-synced project
 *   must also be mobile-enabled, so turning docs on pulls the project in and
 *   turning mobile sync off drops docs with it.
 *
 * Every change (one checkbox or Select all) goes through here so bulk edits are
 * a single config write plus exactly the membership toggles that actually
 * changed. Pure — tested in `__tests__/projectSyncSelection.test.ts`.
 */

export interface ProjectSyncSelection {
  enabledProjects: string[];
  docSyncEnabledProjects: string[];
}

export interface ProjectSyncChange {
  axis: 'mobile' | 'docs';
  /** Projects the change applies to — one for a checkbox, all of them for Select all. */
  projectPaths: string[];
  enabled: boolean;
}

export interface ProjectSyncChangeResult {
  next: ProjectSyncSelection & { enabled: boolean };
  /** `sync:toggle-project` calls needed for the membership changes, in list order. */
  syncToggles: Array<{ projectPath: string; enabled: boolean }>;
  /** Projects whose doc sync switched on, so the caller can poll their status. */
  docSyncTurnedOn: string[];
}

/** Keep the caller's ordering stable so the config diff stays readable. */
function withPaths(current: string[], paths: string[], enabled: boolean): string[] {
  if (!enabled) {
    const removing = new Set(paths);
    return current.filter((path) => !removing.has(path));
  }
  const existing = new Set(current);
  return [...current, ...paths.filter((path) => !existing.has(path))];
}

export function applyProjectSyncChange(
  current: ProjectSyncSelection,
  change: ProjectSyncChange,
): ProjectSyncChangeResult {
  const before = new Set(current.enabledProjects);
  const beforeDocs = new Set(current.docSyncEnabledProjects);

  let enabledProjects = current.enabledProjects;
  let docSyncEnabledProjects = current.docSyncEnabledProjects;

  if (change.axis === 'mobile') {
    enabledProjects = withPaths(enabledProjects, change.projectPaths, change.enabled);
    // Docs cannot outlive mobile access for a project.
    if (!change.enabled) {
      docSyncEnabledProjects = withPaths(docSyncEnabledProjects, change.projectPaths, false);
    }
  } else {
    docSyncEnabledProjects = withPaths(docSyncEnabledProjects, change.projectPaths, change.enabled);
    if (change.enabled) {
      enabledProjects = withPaths(enabledProjects, change.projectPaths, true);
    }
  }

  const after = new Set(enabledProjects);
  const syncToggles: Array<{ projectPath: string; enabled: boolean }> = [];
  for (const projectPath of new Set([...current.enabledProjects, ...enabledProjects])) {
    if (before.has(projectPath) !== after.has(projectPath)) {
      syncToggles.push({ projectPath, enabled: after.has(projectPath) });
    }
  }

  return {
    next: {
      enabledProjects,
      docSyncEnabledProjects,
      // In selected mode, sync is on exactly while a project is selected.
      enabled: isProjectSyncOn({ projectMode: 'selected', enabledProjects }),
    },
    syncToggles,
    docSyncTurnedOn: docSyncEnabledProjects.filter((path) => !beforeDocs.has(path)),
  };
}

/**
 * Push a computed selection to main as ONE call. Selecting 20 projects must not
 * become 20 read-modify-writes plus 20 sync triggers — the handler takes the
 * full membership sets and applies them in a single write + single trigger.
 */
export async function persistProjectSyncSelection(
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>,
  next: ProjectSyncSelection,
): Promise<void> {
  const result = await invoke('sync:set-project-selection', {
    enabledProjects: next.enabledProjects,
    docSyncEnabledProjects: next.docSyncEnabledProjects,
  }) as { success?: boolean; error?: string } | undefined;
  // A resolved failure is a failure: the caller must reconcile with main.
  if (result?.success === false) {
    throw new Error(result.error ?? 'Could not save the project selection');
  }
}

export type SelectionState = 'none' | 'some' | 'all';

/** Tri-state for the Select all / Deselect all header control. */
export function selectionState(selected: string[], allPaths: string[]): SelectionState {
  if (allPaths.length === 0) return 'none';
  const chosen = new Set(selected);
  const count = allPaths.filter((path) => chosen.has(path)).length;
  if (count === 0) return 'none';
  return count === allPaths.length ? 'all' : 'some';
}

// ---------------------------------------------------------------------------
// All projects mode
// ---------------------------------------------------------------------------

export interface AllModeSelection {
  excludedProjects: string[];
  docSyncEnabledProjects: string[];
}

export interface AllModeChangeResult {
  next: AllModeSelection;
  /** Send `sync:set-project-mode` with the new exclusions. */
  excludedChanged: boolean;
  /** Send `sync:set-project-selection` with the new doc list. */
  docsChanged: boolean;
  docSyncTurnedOn: string[];
}

/**
 * The same checkbox gestures as `applyProjectSyncChange`, under All projects:
 * a project is on the phone unless excluded. Unchecking excludes it (and,
 * as in selected mode, its docs go with it); docs on brings it back.
 */
export function applyAllModeChange(current: AllModeSelection, change: ProjectSyncChange): AllModeChangeResult {
  let excludedProjects = current.excludedProjects;
  let docSyncEnabledProjects = current.docSyncEnabledProjects;
  if (change.axis === 'mobile') {
    excludedProjects = withPaths(excludedProjects, change.projectPaths, !change.enabled);
    if (!change.enabled) {
      docSyncEnabledProjects = withPaths(docSyncEnabledProjects, change.projectPaths, false);
    }
  } else {
    docSyncEnabledProjects = withPaths(docSyncEnabledProjects, change.projectPaths, change.enabled);
    if (change.enabled) {
      excludedProjects = withPaths(excludedProjects, change.projectPaths, false);
    }
  }
  const beforeDocs = new Set(current.docSyncEnabledProjects);
  return {
    next: { excludedProjects, docSyncEnabledProjects },
    excludedChanged: !sameMembers(current.excludedProjects, excludedProjects),
    docsChanged: !sameMembers(current.docSyncEnabledProjects, docSyncEnabledProjects),
    docSyncTurnedOn: docSyncEnabledProjects.filter((path) => !beforeDocs.has(path)),
  };
}

function sameMembers(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((path) => set.has(path));
}

/** Body of IPC `sync:set-project-mode`. Present lists replace the stored ones; absent lists are kept. */
export interface SetProjectModeRequest {
  mode: ProjectSyncMode;
  excludedProjects?: string[];
  enabledProjects?: string[];
}

/**
 * What to send when the user picks the other mode.
 *
 * - To All: nothing but the mode. Exclusions made earlier stay; they are
 *   shown unchecked in the list, so nothing private reappears on the phone
 *   because the mode was toggled.
 * - To Selected with nothing selected: an empty selection would turn sync
 *   off, so the selection starts as what the phone shows now (known
 *   projects minus exclusions).
 */
export function planProjectModeSwitch(input: {
  to: ProjectSyncMode;
  enabledProjects: readonly string[];
  excludedProjects: readonly string[];
  knownProjects: readonly string[];
}): SetProjectModeRequest {
  if (input.to === 'all') return { mode: 'all' };
  if (input.enabledProjects.length > 0) return { mode: 'selected' };
  const excluded = new Set(input.excludedProjects);
  return { mode: 'selected', enabledProjects: input.knownProjects.filter((path) => !excluded.has(path)) };
}

/** Sends the mode change to main, which owns it; returns the config main saved. */
export async function persistProjectMode<TConfig>(
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>,
  request: SetProjectModeRequest,
): Promise<TConfig> {
  const result = await invoke('sync:set-project-mode', request) as
    { success?: boolean; error?: string; config?: TConfig | null } | undefined;
  if (!result?.success || !result.config) {
    throw new Error(result?.error ?? 'Could not change which projects sync to your phone');
  }
  return result.config;
}

/**
 * The one-time "New: sync all projects." offer. Existing setups are never
 * switched on their own; a selected-mode setup that is on sees the offer
 * until the user acts on it or says "Not now". `hiddenProjectCount` is the
 * known projects not selected: the phone cannot open their sessions, whether
 * or not any are recent enough to be listed there.
 */
export function allProjectsOffer(input: {
  mode: ProjectSyncMode;
  syncOn: boolean;
  dismissed: boolean;
  knownProjects: readonly string[];
  enabledProjects: readonly string[];
}): { hiddenProjectCount: number } | null {
  if (input.mode !== 'selected' || !input.syncOn || input.dismissed) return null;
  const selected = new Set(input.enabledProjects);
  return { hiddenProjectCount: input.knownProjects.filter((path) => !selected.has(path)).length };
}
