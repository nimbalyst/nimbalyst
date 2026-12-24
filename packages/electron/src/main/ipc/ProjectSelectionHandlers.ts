import { dialog, BrowserWindow } from 'electron';
import { safeHandle, safeOn } from '../utils/ipcRegistry';
import { getRecentItems } from '../utils/store';
import { loadFileIntoWindow } from '../file/FileOperations';
import { openProjectWindow } from '../window/EmptyWindow';
import { getWindowIdForWindow, windowStates } from '../window/windowState';
import { logger } from '../utils/logger';
import { getDialogDefaultPath, rememberDialogSelection } from '../utils/dialogPaths';

export function registerProjectSelectionHandlers() {
  // Get recent workspaces for project selection dialog
  safeHandle('get-recent-workspaces', async () => {
    return getRecentItems('workspaces');
  });

  // Show native folder selection dialog
  safeHandle('dialog-show-open-dialog', async (event, options) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    // The renderer's only reaction to a rejected invoke is a console.error, and
    // renderer console output is not captured in packaged builds — so a failure
    // anywhere in here reads to the user as "the button does nothing" with no
    // trace at all. Log it where a bug reporter can find it, then let it
    // propagate rather than handing back a fake result.
    try {
      const dialogOptions: Electron.OpenDialogOptions = {
        ...(options ?? {}),
        defaultPath: getDialogDefaultPath({ window, explicitPath: options?.defaultPath }),
      };
      const result = window
        ? await dialog.showOpenDialog(window, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      if (!result.canceled) {
        const isDirectory = dialogOptions.properties?.includes('openDirectory') === true;
        rememberDialogSelection(result.filePaths[0], isDirectory ? 'directory' : 'file');
      }
      return result;
    } catch (error) {
      logger.main.error('[ProjectSelection] open dialog failed:', error);
      throw error;
    }
  });

  // Handle project selection - user chose a project for the file
  safeHandle('project-selected', async (event, data: { filePath: string; workspacePath: string }) => {
    const { filePath, workspacePath } = data;
    logger.main.info(`[ProjectSelection] User selected workspace: ${workspacePath} for file: ${filePath}`);

    try {
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window) {
        logger.main.error('[ProjectSelection] No window found for event sender');
        return { success: false, error: 'No window found' };
      }

      // Open the project the way every other path does (focus the window that
      // has it, else bind the start page window, else create one), then hand
      // it the file. The queued file makes a project with no saved mode open
      // in Files mode. This document-only window has no project chrome and
      // cannot become a project window, so it closes once the file is handed off.
      const senderIsDocumentWindow = windowStates.get(getWindowIdForWindow(window) ?? -1)?.mode === 'document';
      const opened = openProjectWindow(workspacePath);
      loadFileIntoWindow(opened.window, filePath, opened.workspacePath);
      if (senderIsDocumentWindow && opened.window !== window && !window.isDestroyed()) {
        window.close();
      }

      return { success: true };
    } catch (error: any) {
      logger.main.error('[ProjectSelection] Error opening file in workspace:', error);
      return { success: false, error: error.message };
    }
  });

  // Handle project selection cancelled - close window since document mode isn't supported
  safeHandle('project-selection-cancelled', async (event, data: { filePath: string }) => {
    const { filePath } = data;
    logger.main.info(`[ProjectSelection] User cancelled project selection for file: ${filePath}`);

    try {
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window) {
        logger.main.error('[ProjectSelection] No window found for event sender');
        return { success: false, error: 'No window found' };
      }

      // Close the temp window since document mode is no longer supported
      window.close();

      return { success: true };
    } catch (error: any) {
      logger.main.error('[ProjectSelection] Error closing window:', error);
      return { success: false, error: error.message };
    }
  });
}
