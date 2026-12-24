import { BrowserWindow, dialog } from 'electron';
import { basename, join } from 'path';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'fs';
import {
  getOnboardingState,
  getRecentItems,
  isDeveloperMode,
  setDeveloperMode,
  store,
  updateOnboardingState,
} from '../utils/store';
import { claimFirstRunCompletion, type FirstRunCompletionRequest } from './firstRunCompletion';
import { setStartPageBusy } from './startPageState';
import {
  getDefaultBackendModuleLifecycleDeps,
  syncDeveloperModeBackendModules,
} from '../extensions/backendModuleLifecycle';
import { logger } from '../utils/logger';
import { safeHandle } from '../utils/ipcRegistry';
import { windowStates } from './windowState';
import { getWindowProjectPaths } from './windowState';
import { formatScannedCount, isMarkdownFile } from './workspaceScanCounts';
import { getWorkspaceFiles } from './workspaceFileScan';
import { openProjectWindow } from './EmptyWindow';
import {
  bindWorkspaceToSharedProject,
  broadcastWorkspaceOrgChanged,
} from '../services/TeamService';
import { getDialogDefaultPath, rememberDialogSelection } from '../utils/dialogPaths';
import { TutorialProjectService } from '../services/tutorial/TutorialProjectService';
import { isProjectMoving } from '../services/projectMoveRegistry';
import {
  normalizeTutorialEntryPoint,
  type TutorialEntryPoint,
} from '../services/tutorial/tutorialAnalytics';
import type { TutorialStartResult } from '../../shared/tutorial';

const tutorialProjectService = new TutorialProjectService();

/**
 * Materializes (or reopens) the tutorial project and opens it in a window.
 * Shared by the `tutorial:start` IPC channel and the Help menu entry.
 */
export function startTutorialProject(
  entryPoint: TutorialEntryPoint = 'unknown'
): Promise<TutorialStartResult> {
  return tutorialProjectService.startTutorial(entryPoint);
}

/** Start-page actions that open a project, reported as `workspace_opened.method`. */
const START_PAGE_OPEN_METHODS = new Set(['open_folder', 'new_project', 'recent', 'drag_drop']);

export interface OpenWorkspaceRequestOptions {
  forceNewWindow?: boolean;
  /** Set by the start page; one of START_PAGE_OPEN_METHODS. */
  method?: string;
}

/**
 * Open a project from the renderer: the start page, the rail's "Open in New
 * Window", quick open. Goes through openProjectWindow like every other path.
 */
export function openWorkspaceFromRenderer(workspacePath: string, options: OpenWorkspaceRequestOptions = {}) {
  if (!workspacePath || typeof workspacePath !== 'string') {
    throw new Error('workspace-manager:open-workspace requires workspacePath');
  }
  // A background move rewrites this project's records and may have already
  // renamed its directory; opening it now would race the migration.
  if (isProjectMoving(workspacePath)) {
    return { success: false as const, error: 'This project is being moved. Open it from its new location when the move finishes.' };
  }
  const method = options.method && START_PAGE_OPEN_METHODS.has(options.method) ? options.method : undefined;
  const result = openProjectWindow(workspacePath, {
    forceNewWindow: options.forceNewWindow === true,
    analytics: method ? { source: 'start_page', method } : { source: 'dialog' },
  });
  return { success: true as const, action: result.action };
}

let handlersRegistered = false;

export function setupStartPageHandlers() {
  if (handlersRegistered) return;
  handlersRegistered = true;

  // The one place first-run setup is marked complete. Synchronous body: read,
  // write and answer with no await, so two windows cannot both win.
  safeHandle('onboarding:claim-first-run-completion', (event, request: FirstRunCompletionRequest) => {
    const claim = claimFirstRunCompletion(request, {
      isCompleted: () => getOnboardingState().unifiedOnboardingCompleted === true,
      isDeveloperMode,
      setDeveloperMode,
      markCompleted: (referralSource) =>
        updateOnboardingState({ referralSource, unifiedOnboardingCompleted: true, onboardingCompleted: true }),
    });
    if (claim.claimed && claim.previousDeveloperMode !== request.developerMode) {
      // Same follow-up as developer-mode:set: keep other windows in step and
      // start or stop the extension backends that need Developer mode.
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed() || win.webContents.id === event.sender.id) continue;
        win.webContents.send('app-settings:changed', { key: 'developerMode', value: request.developerMode });
      }
      void syncDeveloperModeBackendModules(getDefaultBackendModuleLifecycleDeps()).catch((err) =>
        logger.main.error('[startPage] backend-module sync for Developer Mode failed:', err)
      );
    }
    return claim;
  });

  // The start page reports while Settings is open on it, so openProjectWindow
  // does not reload it out from under a sign-in.
  safeHandle('start-page:set-busy', (event, busy: boolean) => {
    setStartPageBusy(event.sender.id, busy === true);
  });

  safeHandle('tutorial:get-status', async () => {
    return tutorialProjectService.getStatus();
  });

  safeHandle('tutorial:start', async (_event, entryPoint?: unknown) => {
    return startTutorialProject(normalizeTutorialEntryPoint(entryPoint));
  });

  // Recent projects for the start page. Only an existence check per folder:
  // a recursive scan of every recent project on each open is what the start
  // page must not pay for, so rows show when the project was last opened.
  safeHandle('workspace-manager:get-recent-workspaces', async () => {
    const recentWorkspaces = getRecentItems('workspaces');
    const result = [];
    for (const workspace of recentWorkspaces) {
      try {
        if (!existsSync(workspace.path)) continue;
        result.push({
          ...workspace,
          lastOpened: workspace.timestamp || Date.now(),
          exists: true,
        });
      } catch (error) {
        console.error('Error getting workspace info:', error);
      }
    }
    return result;
  });

  // Currently open workspace paths (for Project Quick Open). A window's rail
  // projects count as open even when another project is in front.
  safeHandle('workspace-manager:get-open-workspaces', async () => {
    const openPaths = new Set<string>();
    for (const [, state] of windowStates) {
      if (state.mode !== 'workspace') continue;
      for (const path of getWindowProjectPaths(state)) openPaths.add(path);
    }
    return [...openPaths];
  });

  // Workspace statistics for the rename and move confirmations.
  safeHandle('workspace-manager:get-workspace-stats', async (_event, workspacePath: string) => {
    try {
      const { files, limited } = await getWorkspaceFiles(workspacePath, '', 10000, 10);
      let totalSize = 0;
      const markdownFiles = [];

      for (const file of files) {
        try {
          const stats = statSync(join(workspacePath, file));
          totalSize += stats.size;
          if (isMarkdownFile(file)) markdownFiles.push(file);
        } catch {
          // Ignore files we can't stat
        }
      }

      const recentFiles = store.get(`workspaceRecentFiles.${workspacePath}`, []) as string[];

      return {
        fileCount: formatScannedCount(files.length, limited),
        markdownCount: formatScannedCount(markdownFiles.length, limited),
        totalSize,
        recentFiles: recentFiles.slice(0, 5),
        limited
      };
    } catch (error) {
      console.error('Failed to get workspace stats:', error);
      return { fileCount: 0, markdownCount: 0, totalSize: 0, recentFiles: [], limited: false };
    }
  });

  safeHandle('workspace-manager:open-folder-dialog', async (event) => {
    const parent = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = {
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: getDialogDefaultPath({ window: parent }),
    };
    const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);

    if (!result.canceled && result.filePaths.length > 0) {
      rememberDialogSelection(result.filePaths[0], 'directory');
      return { success: true, path: result.filePaths[0] };
    }
    return { success: false };
  });

  safeHandle('workspace-manager:create-workspace-dialog', async (event) => {
    const parent = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.SaveDialogOptions = {
      title: 'Create New Project',
      defaultPath: getDialogDefaultPath({ suggestedName: 'Untitled Project' }),
      buttonLabel: 'Create',
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    };
    const result = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);

    if (!result.canceled && result.filePath) {
      rememberDialogSelection(result.filePath, 'file');
      try {
        if (!existsSync(result.filePath)) {
          mkdirSync(result.filePath, { recursive: true });
        }
        const readmePath = join(result.filePath, 'README.md');
        if (!existsSync(readmePath)) {
          writeFileSync(readmePath, `# ${basename(result.filePath)}\n\nWelcome to your new project!\n`);
        }
        return { success: true, path: result.filePath };
      } catch (error) {
        console.error('Failed to create project:', error);
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
    return { success: false };
  });

  // Open a project: focus the window that has it, else bind the start page
  // window, else create one. `forceNewWindow` always creates.
  safeHandle('workspace-manager:open-workspace', async (_event, workspacePath: string, options?: OpenWorkspaceRequestOptions) => {
    return openWorkspaceFromRenderer(workspacePath, options ?? {});
  });

  safeHandle('team:open-project-workspace', async (_event, workspacePath: string) => {
    try {
      if (!workspacePath || typeof workspacePath !== 'string') {
        throw new Error('team:open-project-workspace requires workspacePath');
      }
      if (!existsSync(workspacePath)) {
        throw new Error(`Workspace does not exist: ${workspacePath}`);
      }
      openProjectWindow(workspacePath);
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  /**
   * Open a shared project that has no git remote by attaching a directory to
   * it. TeamService owns the validation and the binding; this handler owns the
   * window, the same way `team:open-project-workspace` does.
   */
  safeHandle('team:open-shared-project', async (_event, payload: {
    orgId: string;
    teamProjectId: string;
    directoryPath: string;
  }) => {
    try {
      if (!payload?.directoryPath) {
        throw new Error('team:open-shared-project requires a directory');
      }
      await bindWorkspaceToSharedProject(payload);
      openProjectWindow(payload.directoryPath);
      broadcastWorkspaceOrgChanged({
        orgId: payload.orgId,
        workspacePath: payload.directoryPath,
      });
      return { success: true, workspacePath: payload.directoryPath };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  safeHandle('workspace-manager:remove-recent', async (_event, workspacePath: string) => {
    const items = getRecentItems('workspaces').filter(item => item.path !== workspacePath);
    store.set('recent.workspaces', items);
    return { success: true };
  });
}
