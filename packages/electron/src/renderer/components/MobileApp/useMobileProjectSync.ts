import { useCallback, useEffect, useRef, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';

import { track } from '../../analytics/track';
import {
  releaseChannelAtom,
  syncConfigAtom,
  type SyncConfig,
} from '../../store/atoms/appSettings';
import {
  isProjectSynced,
  resolveProjectSyncMode,
  type ProjectSyncMode,
} from '../../../shared/sync/projectSyncMode';
import {
  applyAllModeChange,
  applyProjectSyncChange,
  persistProjectMode,
  persistProjectSyncSelection,
  planProjectModeSwitch,
} from '../GlobalSettings/panels/projectSyncSelection';

export interface MobileProject {
  path: string;
  name: string;
}

/**
 * Per-project doc sync UI feedback (alpha Docs checkbox): pending while the
 * toggle is applied, then live status (connected + file count) or an error.
 */
export interface DocSyncUiStatus {
  pending: boolean;
  error: string | null;
  subscribed?: boolean;
  connected?: boolean;
  fileCount?: number;
}

function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/**
 * The mobile project selection: the project list, the mode (All projects or
 * Only selected), the single write path for the checkboxes
 * (`applyProjectSync`, which follows the mode), the mode switch, and alpha
 * doc-sync status. Shared by the setup steps and the management page so
 * both write the same way.
 *
 * Main owns the mode: it changes only through `sync:set-project-mode`, and
 * the config main returns replaces the atom's copy.
 */
export function useMobileProjectSync(currentWorkspacePath?: string | null) {
  const [config, setConfig] = useAtom(syncConfigAtom);
  const isAlpha = useAtomValue(releaseChannelAtom) === 'alpha';
  const [recentProjects, setRecentProjects] = useState<MobileProject[]>([]);
  const [docSyncStatus, setDocSyncStatus] = useState<Record<string, DocSyncUiStatus>>({});
  const mounted = useRef(true);
  // The latest recent-project load. `ok: false` is a failed load, which is
  // not an empty list: a mode switch that seeds a selection from it must not
  // plan against `[]` (that would turn sync off).
  type ProjectsLoad = { ok: boolean; projects: MobileProject[] };
  const projectsLoad = useRef<Promise<ProjectsLoad> | null>(null);
  const [projectsLoadFailed, setProjectsLoadFailed] = useState(false);

  // `applyProjectSync` can run from an effect (the one-time pre-select) before
  // a re-render hands it fresh config, so it reads the latest value via a ref.
  const configRef = useRef(config);
  configRef.current = config;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const loadProjects = useCallback((): Promise<ProjectsLoad> => {
    const load = (async (): Promise<ProjectsLoad> => {
      try {
        const workspaces = await window.electronAPI.invoke('get-recent-workspaces');
        const loaded = (workspaces ?? []).map((ws: { path: string; name: string }) => ({
          path: ws.path,
          name: ws.name,
        }));
        if (mounted.current) {
          setRecentProjects(loaded);
          setProjectsLoadFailed(false);
        }
        return { ok: true, projects: loaded };
      } catch (error) {
        console.error('[useMobileProjectSync] Failed to load workspaces:', error);
        if (mounted.current) setProjectsLoadFailed(true);
        return { ok: false, projects: [] };
      }
    })();
    projectsLoad.current = load;
    return load;
  }, []);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  const retryProjects = useCallback(async () => {
    await loadProjects();
  }, [loadProjects]);

  // The current workspace is normally in the recent list; if it is not, it
  // still belongs in the checklist because it can be pre-selected.
  const projects: MobileProject[] = currentWorkspacePath && !recentProjects.some((p) => p.path === currentWorkspacePath)
    ? [{ path: currentWorkspacePath, name: basename(currentWorkspacePath) }, ...recentProjects]
    : recentProjects;

  const updateDocSyncStatus = useCallback((projectPath: string, updates: Partial<DocSyncUiStatus>) => {
    if (!mounted.current) return;
    setDocSyncStatus((prev) => {
      const existing: DocSyncUiStatus = prev[projectPath] ?? { pending: false, error: null };
      return { ...prev, [projectPath]: { ...existing, ...updates } };
    });
  }, []);

  const fetchDocSyncStatus = useCallback(async (projectPath: string): Promise<boolean> => {
    try {
      const result = await window.electronAPI.invoke('sync:get-doc-sync-status', projectPath);
      if (result?.success) {
        updateDocSyncStatus(projectPath, {
          subscribed: result.subscribed,
          connected: result.connected,
          fileCount: result.fileCount,
        });
        return !!result.connected;
      }
    } catch {
      // Non-fatal; leave prior status in place
    }
    return false;
  }, [updateDocSyncStatus]);

  // Load status for projects that already have doc sync enabled.
  useEffect(() => {
    for (const projectPath of configRef.current.docSyncEnabledProjects ?? []) {
      void fetchDocSyncStatus(projectPath);
    }
  }, [fetchDocSyncStatus]);

  const pollDocSyncUntilConnected = useCallback(async (projectPath: string) => {
    for (const delayMs of [700, 1500, 3000, 5000]) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (!mounted.current) return;
      if (await fetchDocSyncStatus(projectPath)) {
        updateDocSyncStatus(projectPath, { pending: false, error: null });
        return;
      }
    }
    updateDocSyncStatus(projectPath, {
      pending: false,
      error: 'Document sync did not connect. Check your connection, then toggle again or restart the app.',
    });
  }, [fetchDocSyncStatus, updateDocSyncStatus]);

  // Single write path for the project multi-select: one checkbox and
  // "Select all" go through the same helper and the same one-shot IPC, so a
  // bulk change is one config write and one sync trigger regardless of size.
  // A config main returned replaces the atom's copy, `enabled` included.
  const applyMainConfig = useCallback((saved: Partial<SyncConfig>) => {
    const merged = { ...configRef.current, ...saved };
    configRef.current = merged;
    setConfig(merged);
  }, [setConfig]);

  /**
   * Show what main actually saved: after a write that returned no config
   * (the selection IPC), and after a failed or partly completed write (main
   * may have kept the first of two writes, or rolled a refused one back).
   * `sync:get-config` is the truth, `enabled` included. Only if that read
   * fails too does the view fall back to `fallback`.
   */
  const reconcileWithMain = useCallback(async (fallback: SyncConfig) => {
    let saved: Partial<SyncConfig> | null | undefined;
    try {
      saved = await window.electronAPI.invoke('sync:get-config') as Partial<SyncConfig> | null;
      if (saved !== null && (typeof saved !== 'object' || !('enabled' in saved || 'serverUrl' in saved))) {
        throw new Error('sync:get-config returned no config');
      }
    } catch (error) {
      console.error('[useMobileProjectSync] Could not re-read the sync config:', error);
      configRef.current = fallback;
      setConfig(fallback);
      return;
    }
    const current = configRef.current;
    const merged: SyncConfig = {
      ...current,
      ...(saved ?? {}),
      // Lists main omits are empty on main, not "unchanged".
      enabledProjects: saved?.enabledProjects ?? [],
      docSyncEnabledProjects: saved?.docSyncEnabledProjects ?? [],
      projectMode: saved?.projectMode,
      excludedProjects: saved?.excludedProjects,
      enabled: !!saved?.enabled,
    };
    configRef.current = merged;
    setConfig(merged);
  }, [setConfig]);

  const afterDocSyncWrite = useCallback((docSyncEnabledProjects: string[], docSyncTurnedOn: string[]) => {
    // Projects that lost doc sync have no status to show any more.
    if (mounted.current) {
      setDocSyncStatus((prev) => {
        const remaining = new Set(docSyncEnabledProjects);
        const cleaned: typeof prev = {};
        for (const [path, status] of Object.entries(prev)) {
          if (remaining.has(path)) cleaned[path] = status;
        }
        return cleaned;
      });
    }
    // Newly doc-synced projects connect asynchronously; poll so the user sees
    // the toggle take effect (or an error if it never does).
    for (const path of docSyncTurnedOn) {
      void pollDocSyncUntilConnected(path);
    }
  }, [pollDocSyncUntilConnected]);

  const failDocSync = useCallback((docSyncTurnedOn: string[], error: unknown) => {
    for (const path of docSyncTurnedOn) {
      updateDocSyncStatus(path, {
        pending: false,
        error: `Failed to enable document sync: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }, [updateDocSyncStatus]);

  /**
   * Under All projects: a checkbox excludes or re-includes a project
   * (`sync:set-project-mode` with the new exclusions); docs keep their own
   * per-project list (`sync:set-project-selection`, selected list unchanged).
   */
  const applyAllModeProjectSync = useCallback(async (
    axis: 'mobile' | 'docs',
    projectPaths: string[],
    enabled: boolean,
  ) => {
    const previousConfig = configRef.current;
    const result = applyAllModeChange(
      {
        excludedProjects: previousConfig.excludedProjects ?? [],
        docSyncEnabledProjects: previousConfig.docSyncEnabledProjects ?? [],
      },
      { axis, projectPaths, enabled },
    );
    if (!result.excludedChanged && !result.docsChanged) return;

    const optimistic = { ...previousConfig, ...result.next };
    configRef.current = optimistic;
    setConfig(optimistic);
    for (const path of result.docSyncTurnedOn) {
      updateDocSyncStatus(path, { pending: true, error: null });
    }

    try {
      if (result.excludedChanged) {
        applyMainConfig(await persistProjectMode<SyncConfig>(window.electronAPI.invoke, {
          mode: 'all',
          excludedProjects: result.next.excludedProjects,
        }));
      }
      if (result.docsChanged) {
        await persistProjectSyncSelection(window.electronAPI.invoke, {
          enabledProjects: configRef.current.enabledProjects ?? [],
          docSyncEnabledProjects: result.next.docSyncEnabledProjects,
        });
        // The selection IPC returns no config; read what main saved.
        await reconcileWithMain({ ...configRef.current, docSyncEnabledProjects: result.next.docSyncEnabledProjects });
      }
    } catch (error) {
      console.error('[useMobileProjectSync] Failed to persist All projects change:', error);
      failDocSync(result.docSyncTurnedOn, error);
      await reconcileWithMain(previousConfig);
      return;
    }
    afterDocSyncWrite(result.next.docSyncEnabledProjects, result.docSyncTurnedOn);
  }, [setConfig, updateDocSyncStatus, applyMainConfig, failDocSync, afterDocSyncWrite, reconcileWithMain]);

  const applyProjectSync = useCallback(async (
    axis: 'mobile' | 'docs',
    projectPaths: string[],
    enabled: boolean,
  ) => {
    const previousConfig = configRef.current;
    if (resolveProjectSyncMode(previousConfig) === 'all') {
      await applyAllModeProjectSync(axis, projectPaths, enabled);
      return;
    }
    const { next, syncToggles, docSyncTurnedOn } = applyProjectSyncChange(
      {
        enabledProjects: previousConfig.enabledProjects ?? [],
        docSyncEnabledProjects: previousConfig.docSyncEnabledProjects ?? [],
      },
      { axis, projectPaths, enabled },
    );
    if (syncToggles.length === 0 && next.docSyncEnabledProjects.length === (previousConfig.docSyncEnabledProjects ?? []).length) {
      return;
    }

    const newConfig = { ...previousConfig, ...next };
    configRef.current = newConfig;
    setConfig(newConfig);

    // On/off as main last reported it; `next.enabled` is only the optimistic guess.
    const wasOn = !!previousConfig.enabled;
    if (next.enabled && !wasOn) {
      track('sync_enabled', { projectCount: next.enabledProjects.length, mode: 'selected' });
    } else if (!next.enabled && wasOn) {
      track('sync_disabled', { projectCount: 0, mode: 'selected' });
    }

    for (const path of docSyncTurnedOn) {
      updateDocSyncStatus(path, { pending: true, error: null });
    }

    try {
      await persistProjectSyncSelection(window.electronAPI.invoke, next);
      // The optimistic `enabled` is replaced by what main saved.
      await reconcileWithMain(newConfig);
    } catch (error) {
      console.error('[useMobileProjectSync] Failed to persist project sync selection:', error);
      failDocSync(docSyncTurnedOn, error);
      await reconcileWithMain(previousConfig);
      return;
    }

    afterDocSyncWrite(next.docSyncEnabledProjects, docSyncTurnedOn);
  }, [setConfig, updateDocSyncStatus, applyAllModeProjectSync, failDocSync, afterDocSyncWrite, reconcileWithMain]);

  /**
   * Picks All projects or Only selected projects. Main saves it and returns
   * the config; leaving All with nothing selected seeds the selection with
   * what the phone shows now, so sync does not turn off by accident.
   */
  const setProjectMode = useCallback(async (to: ProjectSyncMode): Promise<boolean> => {
    if (resolveProjectSyncMode(configRef.current) === to) return true;
    // The seed for All to Selected comes from the known projects, so plan
    // only once they have loaded.
    const load = await (projectsLoad.current ?? loadProjects());
    const previousConfig = configRef.current;
    if (resolveProjectSyncMode(previousConfig) === to) return true;
    // A seed is needed (All to Selected with nothing selected) but the
    // project list failed to load: keep the mode; the page shows the failure
    // and a retry.
    if (to === 'selected' && (previousConfig.enabledProjects ?? []).length === 0 && !load.ok) {
      return false;
    }
    const known = new Set(load.projects.map((project) => project.path));
    if (currentWorkspacePath) known.add(currentWorkspacePath);
    const request = planProjectModeSwitch({
      to,
      enabledProjects: previousConfig.enabledProjects ?? [],
      excludedProjects: previousConfig.excludedProjects ?? [],
      knownProjects: [...known],
    });
    try {
      const saved = await persistProjectMode<SyncConfig>(window.electronAPI.invoke, request);
      applyMainConfig(saved);
    } catch (error) {
      console.error('[useMobileProjectSync] Failed to change the project mode:', error);
      await reconcileWithMain(previousConfig);
      return false;
    }
    const wasOn = !!previousConfig.enabled;
    const isOn = !!configRef.current.enabled;
    const projectCount = to === 'all' ? 0 : (configRef.current.enabledProjects ?? []).length;
    if (isOn && !wasOn) track('sync_enabled', { projectCount, mode: to });
    else if (!isOn && wasOn) track('sync_disabled', { projectCount: 0, mode: to });
    return true;
  }, [currentWorkspacePath, applyMainConfig, reconcileWithMain, loadProjects]);

  const scope = {
    projectMode: config.projectMode,
    enabledProjects: config.enabledProjects,
    excludedProjects: config.excludedProjects,
  };

  return {
    projects,
    mode: resolveProjectSyncMode(config),
    /** Whether sync is on, as main last reported it (never derived here). */
    syncOn: !!config.enabled,
    enabledProjects: config.enabledProjects ?? [],
    excludedProjects: config.excludedProjects ?? [],
    docSyncEnabledProjects: config.docSyncEnabledProjects ?? [],
    /** Whether the phone gets this project's transcripts under the current mode. */
    isOnPhone: (projectPath: string) => isProjectSynced(scope, projectPath),
    docSyncStatus,
    isAlpha,
    applyProjectSync,
    setProjectMode,
    /** The recent-project list failed to load; `retryProjects` loads it again. */
    projectsLoadFailed,
    retryProjects,
  };
}

export type MobileProjectSync = ReturnType<typeof useMobileProjectSync>;
