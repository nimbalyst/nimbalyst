import type { SessionSyncConfig } from '../../utils/store';
import { persistActivePersonalSyncProfile } from '../PersonalSyncProfiles';
import { decideMobileProjectPreselect } from '../MobileProjectPreselect';
import { isProjectSyncOn, isProjectSynced, resolveProjectSyncMode, type ProjectSyncMode } from '../../../shared/sync/projectSyncMode';
import { newlyCoveredProjects, withProjectCovered, withProjectMode, type ProjectModeRequest } from './projectSyncConfig';

/**
 * The project-scope writes behind the Mobile App IPC handlers
 * (`sync:set-project-selection`, `sync:set-project-mode`,
 * `sync:preselect-mobile-project-once`, `sync:toggle-project`).
 *
 * Every write that starts covering a project holds it in transcriptBackfill
 * first, so its already-listed sessions keep their "transcript not synced"
 * mark until the next reconcile has read the server and queued the
 * transcripts they withheld (NIM-7545). Every write that stops covering one
 * is followed by a sync trigger, whose reconcile republishes that project's
 * sessions as withheld.
 *
 * Failure rule (selection, mode, pre-select): if starting or triggering sync
 * after the write throws, the write is rolled back to the config as it was
 * before the call, and the result is `success: false` with that previous
 * config, so settings and the next startup agree. Holds written before the
 * failure stay; they only keep a session marked until a reconcile reads the
 * server, and are released by it.
 *
 * Ordering rule: every write of the stored sync config made on a user's or
 * agent's behalf (these four, `SettingsControlService.setProjectSync`, the
 * account switch and `sync:set-config`) runs through `runProjectScopeWrite`,
 * one at a time, so an older call that fails cannot restore its snapshot over
 * a newer call that succeeded. A rollback is also skipped when the stored
 * config is no longer the one the failed call wrote (a write outside the
 * queue, such as sync start persisting the account identity).
 */
let scopeWriteTail: Promise<unknown> = Promise.resolve();

/** Run `write` after every earlier project-scope or account write has settled. */
export function runProjectScopeWrite<T>(write: () => T | Promise<T>): Promise<T> {
  const run = scopeWriteTail.then(() => write());
  scopeWriteTail = run.catch(() => undefined);
  return run;
}

/** Restore `previous` only if the stored config is still what the failed call wrote. Returns what is stored after. */
export function rollBackIfCurrent<C>(
  getConfig: () => C | undefined,
  setConfig: (config: C | undefined) => void,
  previous: C | undefined,
  written: C | undefined,
  log: (message: string) => void,
): C | null {
  if (JSON.stringify(getConfig() ?? null) === JSON.stringify(written ?? null)) {
    setConfig(previous);
    return previous ?? null;
  }
  log('[sync] A failed scope write was not rolled back: the stored config changed after it');
  return getConfig() ?? null;
}

export interface ProjectSyncScopeWriteDeps {
  getConfig(): SessionSyncConfig | undefined;
  /** `undefined` deletes the config (a rollback to "never configured"). */
  setConfig(config: SessionSyncConfig | undefined): void;
  holdProjects(paths: readonly string[]): void;
  /** Workspace paths an `all`-mode change may start covering (see projectSyncCandidates.ts). */
  listCoverageCandidates(): Promise<string[]>;
  resolve(workspacePath: string): string;
  /** Republish and re-watch project config for the new scope (fire and forget). */
  refreshProjectConfig(workspacePath?: string): void;
  /** Reinitialize when document sync changed or no provider is running, else an incremental sync when coverage changed. */
  applySync(change: { docSyncChanged: boolean; coverageChanged: boolean }): Promise<void>;
  log(message: string): void;
  /** Personal sync has run on this install before (see MobileProjectPreselect.ts). */
  hasSyncHistory?(): boolean;
}

const emptyConfig = (): SessionSyncConfig => ({ enabled: false, serverUrl: '', enabledProjects: [] });
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === 'string');

export function createProjectSyncScopeWrites(deps: ProjectSyncScopeWriteDeps) {
  const rollBack = (previous: SessionSyncConfig | undefined, written: SessionSyncConfig | undefined) =>
    rollBackIfCurrent(deps.getConfig, deps.setConfig, previous, written, deps.log);

  /**
   * Apply a whole project selection at once. The multi-select UI can change
   * every project in one interaction; routing that through per-project
   * toggles meant N read-modify-writes and up to N sync triggers. Under `all`
   * mode the enabled list does not decide coverage, so only document sync can
   * change what is uploaded.
   */
  async function setProjectSelection(selection: { enabledProjects?: string[]; docSyncEnabledProjects?: string[] }) {
    const previous = deps.getConfig();
    const config = previous ?? emptyConfig();
    const previousEnabled = config.enabledProjects ?? [];
    const previousDocSync = config.docSyncEnabledProjects ?? [];
    const enabledProjects = [...new Set(selection?.enabledProjects ?? [])];
    const docSyncEnabledProjects = [...new Set(selection?.docSyncEnabledProjects ?? [])];
    const next: SessionSyncConfig = { ...config, enabledProjects, docSyncEnabledProjects };
    next.enabled = isProjectSyncOn(next);

    const selectedMode = resolveProjectSyncMode(config) === 'selected';
    const addedProjects = enabledProjects.filter(path => !previousEnabled.includes(path));
    const removedProjects = previousEnabled.filter(path => !enabledProjects.includes(path));
    const docSyncChanged = docSyncEnabledProjects.length !== previousDocSync.length
      || docSyncEnabledProjects.some(path => !previousDocSync.includes(path));

    // Before the write: newly covered projects keep their sessions marked
    // until the next reconcile queues the transcripts they withheld.
    deps.holdProjects(newlyCoveredProjects(config, next, enabledProjects, deps.resolve));
    // One write for the whole selection.
    const written = persistActivePersonalSyncProfile(next);
    deps.setConfig(written);
    deps.refreshProjectConfig();
    deps.log(`[sync:set-project-selection] ${enabledProjects.length} project(s) enabled, `
      + `${docSyncEnabledProjects.length} with document sync`);

    // ...and one sync trigger.
    try {
      await deps.applySync({
        docSyncChanged,
        coverageChanged: selectedMode && (addedProjects.length > 0 || removedProjects.length > 0),
      });
    } catch (error) {
      return { success: false, error: errorMessage(error), config: rollBack(previous, written) };
    }
    return { success: true, enabledProjects, docSyncEnabledProjects };
  }

  /**
   * `sync:set-project-mode`. Lists present in the request replace the stored
   * ones; absent lists are kept. Document sync is untouched in both modes.
   * One config write and one sync trigger.
   */
  async function setProjectMode(request: ProjectModeRequest): Promise<{ success: boolean; error?: string; config: SessionSyncConfig | null }> {
    const mode: unknown = request?.mode;
    if (mode !== 'all' && mode !== 'selected') {
      return { success: false, error: `projectMode must be 'all' or 'selected'`, config: deps.getConfig() ?? null };
    }
    for (const key of ['excludedProjects', 'enabledProjects'] as const) {
      if (request[key] !== undefined && !isStringList(request[key])) {
        return { success: false, error: `${key} must be a list of paths`, config: deps.getConfig() ?? null };
      }
    }
    // Read candidates first: the config is read and written after the last
    // await so a concurrent write is not overwritten with a stale copy.
    let candidates: string[];
    try {
      candidates = await deps.listCoverageCandidates();
    } catch (error) {
      return { success: false, error: errorMessage(error), config: deps.getConfig() ?? null };
    }
    const previous = deps.getConfig();
    const before = previous ?? emptyConfig();
    const next = persistActivePersonalSyncProfile(withProjectMode(before, {
      mode: mode as ProjectSyncMode,
      excludedProjects: request.excludedProjects,
      enabledProjects: request.enabledProjects,
    }));
    deps.holdProjects(newlyCoveredProjects(before, next, [
      ...candidates,
      ...(before.excludedProjects ?? []),
      ...(before.enabledProjects ?? []),
      ...(next.enabledProjects ?? []),
    ], deps.resolve));
    deps.setConfig(next);
    deps.refreshProjectConfig();
    deps.log(`[sync:set-project-mode] mode=${next.projectMode} enabled=${next.enabledProjects?.length ?? 0} excluded=${next.excludedProjects?.length ?? 0}`);
    try {
      await deps.applySync({ docSyncChanged: false, coverageChanged: true });
    } catch (error) {
      return { success: false, error: errorMessage(error), config: rollBack(previous, next) };
    }
    return { success: true, config: deps.getConfig() ?? null };
  }

  /**
   * Mobile App setup: at most once per install, a new setup starts in `all`
   * mode (see MobileProjectPreselect.ts). Calls run one at a time through the
   * scope-write queue and the marker is written before any await, so two calls
   * (React StrictMode, two windows) cannot both act. Idempotent; the renderer calls it every time the setup steps mount
   * signed in. `selected` in the result means "this call turned sync on".
   */
  async function preselectOnce(workspacePath: string) {
    const current = deps.getConfig();
    const decision = decideMobileProjectPreselect(current, workspacePath, { syncRan: deps.hasSyncHistory?.() ?? false });
    const marked = decision.markDone ? { ...(current ?? emptyConfig()), mobileProjectPreselectDone: true } : current;
    if (decision.markDone) deps.setConfig(marked);
    if (decision.startAllProjects) {
      const result = await setProjectMode({ mode: 'all' });
      if (!result.success) {
        // Back to before the marker too, so the next mount can retry the default.
        return { success: false, selected: false, error: result.error, config: rollBack(current, marked) };
      }
    }
    deps.log(`[sync:preselect-mobile-project-once] markDone=${decision.markDone} startAllProjects=${decision.startAllProjects}`);
    return { success: true, selected: decision.startAllProjects, config: deps.getConfig() ?? null };
  }

  /**
   * Turn one project on or off in the active mode (`sync:toggle-project`).
   * Under `all` that edits the exclusions; otherwise the enabled list. The
   * caller triggers the sync.
   */
  function setProjectCovered(workspacePath: string, covered: boolean): SessionSyncConfig {
    const before = deps.getConfig() ?? emptyConfig();
    const next = persistActivePersonalSyncProfile(withProjectCovered(before, workspacePath, covered));
    if (covered && !(isProjectSyncOn(before) && isProjectSynced(before, workspacePath, deps.resolve))) {
      deps.holdProjects([workspacePath]);
    }
    deps.setConfig(next);
    return next;
  }

  return {
    setProjectSelection: (...args: Parameters<typeof setProjectSelection>) => runProjectScopeWrite(() => setProjectSelection(...args)),
    setProjectMode: (...args: Parameters<typeof setProjectMode>) => runProjectScopeWrite(() => setProjectMode(...args)),
    // Calls the unqueued setProjectMode inside its own turn.
    preselectOnce: (...args: Parameters<typeof preselectOnce>) => runProjectScopeWrite(() => preselectOnce(...args)),
    setProjectCovered: (...args: Parameters<typeof setProjectCovered>) => runProjectScopeWrite(() => setProjectCovered(...args)),
  };
}
