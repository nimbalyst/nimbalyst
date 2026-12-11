import { useCallback, useEffect, useRef, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';

import { track } from '../../analytics/track';
import { releaseChannelAtom, syncConfigAtom } from '../../store/atoms/appSettings';
import {
  applyProjectSyncChange,
  persistProjectSyncSelection,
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
 * The mobile project selection: the project list, the single write path for
 * the multi-select (`applyProjectSync`), and alpha doc-sync status. Shared by
 * the setup steps and the management page so both write the same way.
 */
export function useMobileProjectSync(currentWorkspacePath?: string | null) {
  const [config, setConfig] = useAtom(syncConfigAtom);
  const isAlpha = useAtomValue(releaseChannelAtom) === 'alpha';
  const [recentProjects, setRecentProjects] = useState<MobileProject[]>([]);
  const [docSyncStatus, setDocSyncStatus] = useState<Record<string, DocSyncUiStatus>>({});
  const mounted = useRef(true);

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

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const workspaces = await window.electronAPI.invoke('get-recent-workspaces');
        if (cancelled) return;
        setRecentProjects((workspaces ?? []).map((ws: { path: string; name: string }) => ({
          path: ws.path,
          name: ws.name,
        })));
      } catch (error) {
        console.error('[useMobileProjectSync] Failed to load workspaces:', error);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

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
  const applyProjectSync = useCallback(async (
    axis: 'mobile' | 'docs',
    projectPaths: string[],
    enabled: boolean,
  ) => {
    const previousConfig = configRef.current;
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

    if (next.enabled && !previousConfig.enabled) {
      track('sync_enabled', { projectCount: next.enabledProjects.length });
    } else if (!next.enabled && previousConfig.enabled) {
      track('sync_disabled', { projectCount: 0 });
    }

    for (const path of docSyncTurnedOn) {
      updateDocSyncStatus(path, { pending: true, error: null });
    }

    try {
      await persistProjectSyncSelection(window.electronAPI.invoke, next);
    } catch (error) {
      console.error('[useMobileProjectSync] Failed to persist project sync selection:', error);
      configRef.current = previousConfig;
      setConfig(previousConfig);
      for (const path of docSyncTurnedOn) {
        updateDocSyncStatus(path, {
          pending: false,
          error: `Failed to enable document sync: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      return;
    }

    // Projects that lost doc sync have no status to show any more.
    if (mounted.current) {
      setDocSyncStatus((prev) => {
        const remaining = new Set(next.docSyncEnabledProjects);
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
  }, [setConfig, updateDocSyncStatus, pollDocSyncUntilConnected]);

  return {
    projects,
    enabledProjects: config.enabledProjects ?? [],
    docSyncEnabledProjects: config.docSyncEnabledProjects ?? [],
    docSyncStatus,
    isAlpha,
    applyProjectSync,
  };
}

export type MobileProjectSync = ReturnType<typeof useMobileProjectSync>;
