/**
 * Application menu builder for Nimbalyst Electron app.
 *
 * Creates and manages the native application menu bar with support for:
 * - File operations (new, open, save, recent items)
 * - Edit commands (undo/redo, copy/paste, find/replace)
 * - View modes (files, agent) and panels (AI chat, bottom panel)
 * - Window management (minimize, close, window list with keyboard shortcuts)
 * - Theme switching (light, dark, crystal-dark, system)
 * - Developer tools (console, file watcher diagnostics, database server)
 * - Help and documentation
 *
 * The menu adapts based on:
 * - Platform (macOS vs Windows/Linux)
 * - Window state (workspace vs document mode)
 * - Active mode (files vs agent mode for context-aware New command)
 * - Development vs production build (shows/hides dev-only features)
 *
 * Menu updates are triggered when:
 * - Theme changes
 * - Recent items change
 * - Windows are opened/closed/focused
 */
import { Menu, BrowserWindow, app, dialog, nativeTheme } from 'electron';
import { systemShell, openExternalInBackground } from '../utils/systemShell';
import { basename, join } from 'path';
import * as path from 'path';
import { existsSync } from 'fs';
import * as fs from 'fs';
import { windowStates, createWindow, findWindowByFilePath, getWindowId } from '../window/WindowManager';
import { resolveActiveWorkspacePath } from '../window/windowState';
import { installShellCommandInteractive, uninstallShellCommandInteractive } from '../shellCommand/shellCommandActions';
import { createAboutWindow } from '../window/AboutWindow';
import { installWindowListMenuRefresh } from './windowListMenuRefresh';
import { createEmptyWindow, openProjectWindow, showFirstRunStartPagePreview } from '../window/EmptyWindow';
import { onWorkspaceBoundToWindow } from '../window/windowState';
import { launchTutorialFromMenu } from './helpMenuActions';
import {
    createTeamManagementWindow,
    isTeamManagementWindowFocused,
    registerTeamManagementFocusChange,
} from '../window/TeamManagementWindow';
import { buildMessagesMenu } from './messagesMenu';
import { dynamicNewShortcut, installShortcutSettingMenuRefresh, onContentModeChanged, resolveMenuShortcuts } from './menuShortcuts';
import { getShortcutAccelerator, isShortcutDisabled } from '../../shared/shortcutRegistry';
import { getSettingsService } from '../services/SettingsService';
import { resolveCreateAction, type CreateActionMode } from '../../shared/createActions';
import { createAIUsageReportWindow } from '../window/AIUsageReportWindow';
import { createYearInReviewWindow } from '../window/YearInReviewWindow';
import { createDatabaseBrowserWindow } from '../window/DatabaseBrowserWindow';
import { createDeveloperDashboardWindow } from '../window/DeveloperDashboardWindow';
import { runDiffErgonomicsHarness } from '../file/DiffErgonomicsFixture';
import { loadFileIntoWindow } from '../file/FileOperations';
import { getRecentItems, clearRecentItems, addToRecentItems, getTheme, setTheme, store, getWorkspaceState, isExtensionDevToolsEnabled, setWorktreeOnboardingShown } from '../utils/store';
import { updateWindowTitleBars, updateNativeTheme } from '../theme/ThemeManager';
import { refreshWorkspaceFileTree } from '../file/FileWatcherDebug';
import { getFolderContents } from '../utils/FileTree';
import { logger } from '../utils/logger';
import { getFocusedWindow } from '../utils/windowFocus';
import { showSplashScreen } from '../window/SplashScreen';
import { autoUpdaterService } from '../services/autoUpdater';
import { notifyWindowMenuChanged } from './menuBarBridge';
import { getHasOrganizationsForMenu, registerOrganizationMenuRebuild } from './organizationMenuState';
import { AnalyticsService } from '../services/analytics/AnalyticsService';
import { FeatureTrackingService } from '../services/analytics/FeatureTrackingService';
import { getDialogDefaultPath, rememberDialogSelection } from '../utils/dialogPaths';
import {
    showExtensionProjectIntroDialog,
    showNewExtensionProjectDialog,
} from '../services/ExtensionProjectScaffolder';

// Import shared SDK docs path function
import { ensureExtensionSDKDocsTrusted, getExtensionSDKDocsPath } from '../utils/workspaceDetection';
import { database } from '../database/PGLiteDatabaseWorker';
import { getRegisteredWalkthroughs, getRegisteredTips } from '../ipc/WalkthroughHandlers';
import { BrowserSessionService } from '../services/BrowserSessionService';
import { getUiScaleFactor } from '../services/UiScale';

/**
 * Applies a zoom factor to the focused window and re-positions any native
 * browser views hosted in it. Those views live outside the renderer's CSS
 * pixel grid, so their bounds have to be re-derived from the new factor.
 */
function applyZoomFactor(window: BrowserWindow, factor: number): void {
    window.webContents.setZoomFactor(factor);
    BrowserSessionService.getInstance().refreshBoundsForWindow(window);
}

// Create window list menu items
function createWindowListMenu(): any[] {
    const menuItems: any[] = [];
    const allWindows = BrowserWindow.getAllWindows();

    if (allWindows.length === 0) {
        return [];
    }

    // Categorize windows
    const workspaceWindows: { window: BrowserWindow; title: string }[] = [];
    const documentWindows: { window: BrowserWindow; title: string }[] = [];
    const otherWindows: { window: BrowserWindow; title: string }[] = [];

    allWindows.forEach((window) => {
        // Skip destroyed windows
        if (!window || window.isDestroyed()) {
            return;
        }

        const windowId = getWindowId(window);
        const state = windowId !== null ? windowStates.get(windowId) : undefined;
        let title = 'Untitled';
        let category: 'workspace' | 'document' | 'other' = 'document';

        // Check for special windows first. The start page window is not a
        // document: listing it under Open Documents would read as a file.
        if (state?.mode === 'empty') {
            title = 'Projects';
            category = 'other';
        } else if (isAboutWindow(window)) {
            title = 'About';
            category = 'other';
        } else if (state) {
            const activeWorkspacePath = resolveActiveWorkspacePath(state);
            if (state.mode === 'workspace' && activeWorkspacePath) {
                title = basename(activeWorkspacePath);
                category = 'workspace';
            }
        }

        // Add to appropriate category
        if (category === 'workspace') {
            workspaceWindows.push({ window, title });
        } else if (category === 'document') {
            documentWindows.push({ window, title });
        } else {
            otherWindows.push({ window, title });
        }
    });

    // Build menu items with groups

    // Add workspace windows
    if (workspaceWindows.length > 0) {
        if (menuItems.length > 0) {
            menuItems.push({ type: 'separator' });
        }
        menuItems.push({ label: 'Open Projects', enabled: false });
        workspaceWindows.forEach(({ window, title }) => {
            menuItems.push({
                label: title,
                type: 'checkbox',
                checked: !window.isDestroyed() && window.isFocused(),
                click: async () => {
                    if (!window.isDestroyed()) {
                        window.focus();
                    }
                }
            });
        });
    }

    // Add document windows
    if (documentWindows.length > 0) {
        if (menuItems.length > 0) {
            menuItems.push({ type: 'separator' });
        }
        menuItems.push({ label: 'Open Documents', enabled: false });
        documentWindows.forEach(({ window, title }) => {
            menuItems.push({
                label: title,
                type: 'checkbox',
                checked: !window.isDestroyed() && window.isFocused(),
                click: async () => {
                    if (!window.isDestroyed()) {
                        window.focus();
                    }
                }
            });
        });
    }

    // Add other windows
    // if (otherWindows.length > 0) {
    //     if (menuItems.length > 0) {
    //         menuItems.push({ type: 'separator' });
    //     }
    //     menuItems.push({ label: 'Other Windows', enabled: false });
    //     otherWindows.forEach(({ window, title }) => {
    //         const accelerator = shortcutIndex < 9 ? `CmdOrCtrl+${shortcutIndex + 1}` : undefined;
    //         shortcutIndex++;
    //         menuItems.push({
    //             label: title,
    //             accelerator,
    //             type: 'checkbox',
    //             checked: window.isFocused(),
    //             click: async () => {
    //                 window.focus();
    //             }
    //         });
    //     });
    // }

    return menuItems;
}

// Create the recent projects submenu
async function createRecentSubmenu(): Promise<any[]> {
    const recentWorkspaces = await getRecentItems('workspaces');
    const submenu: any[] = [];

    if (recentWorkspaces.length > 0) {
        recentWorkspaces.forEach(workspace => {
            submenu.push({
                label: workspace.name,
                click: async () => {
                    // Check if workspace exists
                    if (existsSync(workspace.path)) {
                        // Focus the window that has it, else bind the start
                        // page window, else create one with its saved bounds.
                        openProjectWindow(workspace.path, { analytics: { source: 'menu_recent' } });
                    } else {
                        // Remove from recent if doesn't exist
                        const items = getRecentItems('workspaces').filter(item => item.path !== workspace.path);
                        store.set('recent.workspaces', items);
                        updateApplicationMenu();
                        dialog.showErrorBox('Project Not Found', `The project "${workspace.name}" could not be found at:\n${workspace.path}`);
                    }
                }
            });
        });

        submenu.push({ type: 'separator' });
        submenu.push({
            label: 'Clear Recent Projects',
            click: async () => {
                clearRecentItems('workspaces');
                updateApplicationMenu();
            }
        });
    }

    // If no recent items
    if (submenu.length === 0) {
        submenu.push({ label: 'No Recent Projects', enabled: false });
    }

    return submenu;
}

/**
 * The content mode of the focused project window's on-screen project, or
 * undefined for any other window. Decides what Cmd+N makes and which of New
 * File and New Session governs it.
 */
function focusedWorkspaceMode(): string | undefined {
    const focusedWindow = getFocusedWindow();
    const windowId = focusedWindow ? getWindowId(focusedWindow) : null;
    const state = windowId !== null ? windowStates.get(windowId) : undefined;
    const activeWorkspacePath = resolveActiveWorkspacePath(state);
    if (state?.mode !== 'workspace' || !activeWorkspacePath) return undefined;
    return getWorkspaceState(activeWorkspacePath)?.activeMode;
}

// The Cmd+N accelerator the last build attached, so a mode change rebuilds
// only when it changes which switch governs the key.
let builtDynamicNewAccelerator: string | undefined;

function currentDynamicNewAccelerator(): string | undefined {
    return getShortcutAccelerator(
        dynamicNewShortcut(focusedWorkspaceMode()),
        getSettingsService().get('keyboard.disabledShortcuts'),
    );
}

/**
 * Called when a project's content mode changes. With exactly one of New File
 * and New Session turned off, Cmd+N's accelerator depends on the mode, so the
 * menu is rebuilt when it would change.
 */
onContentModeChanged(() => {
    if (currentDynamicNewAccelerator() !== builtDynamicNewAccelerator) void updateApplicationMenu();
});

// Create application menu
export async function createApplicationMenu() {
    // Get current theme from store
    const currentTheme = getTheme();
    const isDev = process.env.NODE_ENV !== 'production';
    // Drives the Messages menu and the two accelerators it borrows. Rebuilt on
    // every org-window focus transition (see registerTeamManagementFocusChange).
    const orgWindowFocused = isTeamManagementWindowFocused();

    const template: any[] = [
        {
            label: 'File',
            submenu: [
                {
                    id: 'file-new-file',
                    label: 'New File...',
                    click: async () => {
                        const focusedWindow = getFocusedWindow();

                        if (focusedWindow) {
                            const windowId = getWindowId(focusedWindow);

                            if (windowId !== null) {
                                const state = windowStates.get(windowId);

                                if (state?.mode === 'workspace') {
                                    // Switch to files mode first (in case we're in agent mode)
                                    focusedWindow.webContents.send('set-content-mode', 'files');
                                    // Small delay to let mode switch complete before opening dialog
                                    setTimeout(() => {
                                        focusedWindow.webContents.send('file-new-in-workspace');
                                    }, 50);
                                } else {
                                    // In document mode, create new window
                                    createWindow();
                                }
                            } else {
                                createWindow();
                            }
                        } else {
                            createWindow();
                        }
                    }
                },
                {
                    id: 'file-new-session',
                    label: 'Launch New Session...',
                    shortcut: 'file.sessionLaunchPopup',
                    click: async () => {
                        const focusedWindow = getFocusedWindow();

                        if (focusedWindow) {
                            const windowId = getWindowId(focusedWindow);

                            if (windowId !== null) {
                                const state = windowStates.get(windowId);

                                if (state?.mode === 'workspace' && state.workspacePath) {
                                    focusedWindow.webContents.send('session-launch-popup-open');
                                }
                            }
                        }
                    }
                },
                {
                    id: 'file-new-tracker-item',
                    label: 'New Tracker Item...',
                    shortcut: 'file.trackerQuickCreate',
                    click: async () => {
                        const focusedWindow = getFocusedWindow();
                        if (!focusedWindow) return;

                        const windowId = getWindowId(focusedWindow);
                        if (windowId === null) return;

                        const state = windowStates.get(windowId);
                        if (state?.mode !== 'workspace' || !state.workspacePath) return;

                        focusedWindow.webContents.send('tracker-quick-create-open');
                    }
                },
                {
                    id: 'file-new-browser-tab',
                    label: 'New Browser Tab',
                    shortcut: 'file.newBrowserTab',
                    click: async () => {
                        const focusedWindow = getFocusedWindow();
                        if (!focusedWindow) return;

                        const windowId = getWindowId(focusedWindow);
                        if (windowId === null) return;

                        const state = windowStates.get(windowId);
                        if (state?.mode !== 'workspace' || !state.workspacePath) return;

                        AnalyticsService.getInstance().sendEvent('menu_action_used', {
                            menu: 'file',
                            action: 'new_browser_tab',
                            hasKeyboardEquivalent: true,
                        });

                        // Switch to files mode first (in case we're in agent mode),
                        // then open the browser virtual tab once the mode settles.
                        focusedWindow.webContents.send('set-content-mode', 'files');
                        setTimeout(() => {
                            focusedWindow.webContents.send('file-new-browser-tab');
                        }, 50);
                    }
                },
                {
                    id: 'file-new-extension-project',
                    label: 'New Extension Project...',
                    click: async () => {
                        AnalyticsService.getInstance().sendEvent('menu_action_used', {
                            menu: 'file',
                            action: 'new_extension_project',
                            hasKeyboardEquivalent: false,
                        });

                        await showNewExtensionProjectDialog(getFocusedWindow());
                    }
                },
                {
                    id: 'file-import-claude-code-sessions',
                    label: 'Import earlier sessions...',
                    click: async () => {
                        AnalyticsService.getInstance().sendEvent('claude_code_import_dialog_opened', {
                            source: 'file_menu',
                        });
                        const focused = getFocusedWindow();
                        if (focused) {
                            focused.webContents.send('show-session-import-dialog');
                        }
                    }
                },
                {
                    // Hidden menu item that handles Cmd+N dynamically based on current mode
                    id: 'file-new-dynamic',
                    label: 'New',
                    // New Session in Agent mode, New File elsewhere, so each
                    // switch turns Cmd+N off only where it is that action.
                    shortcut: dynamicNewShortcut(focusedWorkspaceMode()),
                    visible: false, // Hidden from menu - only provides the accelerator
                    click: async () => {
                        // Check current mode at keypress time (not menu build time),
                        // for the rail project on screen, not the window's first one.
                        const currentMode = focusedWorkspaceMode();
                        // The menu may predate a mode change; the switch of the
                        // action this key would run decides.
                        if (isShortcutDisabled(dynamicNewShortcut(currentMode), getSettingsService().get('keyboard.disabledShortcuts'))) {
                            return;
                        }

                        const focusedWindow = getFocusedWindow();
                        if (!focusedWindow) {
                            createWindow();
                            return;
                        }

                        const windowId = getWindowId(focusedWindow);
                        if (windowId === null) {
                            createWindow();
                            return;
                        }

                        const state = windowStates.get(windowId);
                        const activeWorkspacePath = resolveActiveWorkspacePath(state);
                        if (state?.mode !== 'workspace' || !activeWorkspacePath) {
                            createWindow();
                            return;
                        }

                        // One resolver decides what Cmd+N makes, shared with the
                        // title bar's create control. Before this, every mode
                        // that was not `agent` fell through to the local-file
                        // branch, so Cmd+N in Shared Docs opened the local file
                        // dialog and Cmd+N in Tracker did nothing useful.
                        const action = resolveCreateAction(currentMode as CreateActionMode);

                        switch (action?.kind) {
                            case 'session':
                                focusedWindow.webContents.send('agent-new-session');
                                return;
                            case 'file':
                                focusedWindow.webContents.send('file-new-in-workspace');
                                return;
                            case 'sharedDoc':
                            case 'trackerItem':
                                focusedWindow.webContents.send('create-in-tree', action.kind);
                                return;
                            default:
                                // No tree of creatable things in this mode.
                                return;
                        }
                    }
                },
                { type: 'separator' },
                {
                    label: 'Open...',
                    shortcut: 'file.open',
                    click: async () => {
                        const focusedWindow = BrowserWindow.getFocusedWindow();
                        const dialogOptions: Electron.OpenDialogOptions = {
                            defaultPath: getDialogDefaultPath({ window: focusedWindow }),
                            properties: ['openFile'],
                            filters: [
                                { name: 'Markdown Files', extensions: ['md', 'markdown'] },
                                { name: 'Text Files', extensions: ['txt'] },
                                { name: 'All Files', extensions: ['*'] }
                            ]
                        };
                        const result = focusedWindow
                            ? await dialog.showOpenDialog(focusedWindow, dialogOptions)
                            : await dialog.showOpenDialog(dialogOptions);

                        if (!result.canceled && result.filePaths.length > 0) {
                            const filePath = result.filePaths[0];
                            rememberDialogSelection(filePath, 'file');
                            // Check if file is already open
                            const existingWindow = findWindowByFilePath(filePath);
                            if (existingWindow) {
                                existingWindow.focus();
                            } else {
                                // Open in new window
                                const window = createWindow(true);
                                window.once('ready-to-show', () => {
                                    loadFileIntoWindow(window, filePath);
                                });
                            }
                        }
                    }
                },
                {
                    label: 'Open Project...',
                    click: async () => {
                        // Track menu action
                        AnalyticsService.getInstance().sendEvent('menu_action_used', {
                            menu: 'file',
                            action: 'open_project',
                            hasKeyboardEquivalent: false,
                        });

                        // A folder picker, the same as the start page's Open a folder.
                        const parent = BrowserWindow.getFocusedWindow();
                        const dialogOptions: Electron.OpenDialogOptions = {
                            properties: ['openDirectory', 'createDirectory'],
                            defaultPath: getDialogDefaultPath({ window: parent }),
                        };
                        const result = parent
                            ? await dialog.showOpenDialog(parent, dialogOptions)
                            : await dialog.showOpenDialog(dialogOptions);
                        if (result.canceled || result.filePaths.length === 0) return;
                        rememberDialogSelection(result.filePaths[0], 'directory');
                        openProjectWindow(result.filePaths[0], { analytics: { source: 'menu_open_project' } });
                    }
                },
                {
                    id: 'file-attach-folder',
                    label: 'Attach Folder to Workspace...',
                    click: async () => {
                        const focusedWindow = getFocusedWindow();
                        if (!focusedWindow) return;

                        const windowId = getWindowId(focusedWindow);
                        if (windowId === null) return;

                        const state = windowStates.get(windowId);
                        if (state?.mode !== 'workspace' || !state.workspacePath) return;

                        AnalyticsService.getInstance().sendEvent('menu_action_used', {
                            menu: 'file',
                            action: 'attach_folder',
                            hasKeyboardEquivalent: false,
                        });

                        // The renderer owns the picker and the trust prompt, so
                        // every attach entry point runs the same flow.
                        focusedWindow.webContents.send('workspace-attach-folder-requested');
                    }
                },
                { type: 'separator' },
                {
                    label: 'Recent Projects',
                    submenu: await createRecentSubmenu()
                },
                ...(process.platform !== 'darwin' ? [
                  {
                      label: 'Settings...',
                      shortcut: 'window.aiModels',
                      click: async () => {
                          // Track settings opened
                          AnalyticsService.getInstance().sendEvent('global_settings_opened', {
                              source: 'menu',
                              section: 'general',
                          });
                          // Switch to settings mode in the focused window
                          const focused = getFocusedWindow();
                          if (focused && !isAboutWindow(focused)) {
                              focused.webContents.send('set-content-mode', 'settings');
                          }
                      }
                  },
                ]: []),
                { type: 'separator' },
                {
                    label: 'Save',
                    shortcut: 'file.save',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused && !isAboutWindow(focused)) {
                            focused.webContents.send('file-save');
                        }
                    }
                },
                { type: 'separator' },
                {
                    label: 'Close Tab',
                    shortcut: 'file.closeTab',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            const windowId = getWindowId(focused);
                            if (windowId !== null) {
                                const state = windowStates.get(windowId);

                                // If in workspace or agentic coding mode, close the active tab
                                if (state?.mode === 'workspace' || state?.mode === 'agentic-coding') {
                                    logger.menu.info(`[Close Tab] Sending close-active-tab to window ${windowId}`);
                                    focused.webContents.send('close-active-tab');
                                    return;
                                }
                            }

                            // Default behavior: close the window
                            focused.close();
                        } else {
                            logger.menu.warn('[Close Tab] No focused window found');
                        }
                    }
                },
                {
                    label: 'Reopen Closed Tab',
                    shortcut: 'file.reopenClosedTab',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            const windowId = getWindowId(focused);
                            if (windowId !== null) {
                                const state = windowStates.get(windowId);

                                // Only works in workspace or agentic coding mode
                                if (state?.mode === 'workspace' || state?.mode === 'agentic-coding') {
                                    logger.menu.info(`[Reopen Closed Tab] Sending reopen-last-closed-tab to window ${windowId}`);
                                    focused.webContents.send('reopen-last-closed-tab');
                                } else {
                                    logger.menu.warn('[Reopen Closed Tab] Not in workspace/agentic mode');
                                }
                            }
                        } else {
                            logger.menu.warn('[Reopen Closed Tab] No focused window found');
                        }
                    }
                },
                {
                    label: 'Close Project',
                    shortcut: 'file.closeProject',
                    click: async () => {
                        const focused = getFocusedWindow();

                        if (focused && !focused.isDestroyed()) {
                            // Get window info for logging
                            const windowId = getWindowId(focused);
                            const state = windowId !== null ? windowStates.get(windowId) : undefined;
                            let projectName = 'Untitled';

                            const activeWorkspacePath = resolveActiveWorkspacePath(state);
                            if (state?.mode === 'workspace' && activeWorkspacePath) {
                                projectName = basename(activeWorkspacePath);
                            } else if (state?.filePath) {
                                projectName = basename(state.filePath);
                            }

                            console.log('[Close Project] Closing:', {
                                windowId,
                                projectName,
                                mode: state?.mode,
                                electronId: focused.id
                            });

                            // TODO: Add warning dialog if AI/agent is running
                            focused.close();
                        } else {
                            console.error('[Close Project] No focused window found or window is destroyed');
                        }
                    }
                },
                { type: 'separator' },
                {
                    label: 'Quit',
                    shortcut: 'file.quit',
                    click: async () => {
                        try {
                            console.log('Quit menu item clicked');
                            app.quit();
                        } catch (error) {
                            console.error('Error during quit:', error);
                            // Force quit if normal quit fails
                            process.exit(0);
                        }
                    }
                }
            ]
        },
        {
            label: 'Edit',
            submenu: [
                { label: 'Undo', shortcut: 'edit.undo', role: 'undo' },
                { label: 'Redo', shortcut: 'edit.redo', role: 'redo' },
                { type: 'separator' },
                { label: 'Cut', shortcut: 'edit.cut', role: 'cut' },
                { label: 'Copy', shortcut: 'edit.copy', role: 'copy' },
                {
                    label: 'Copy as Markdown',
                    shortcut: 'edit.copyMarkdown',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            focused.webContents.send('copy-as-markdown');
                        }
                    }
                },
                { label: 'Paste', shortcut: 'edit.paste', role: 'paste' },
                { label: 'Select All', shortcut: 'edit.selectAll', role: 'selectAll' },
                { type: 'separator' },
                {
                    label: 'Find...',
                    // Yielded to Messages > Search Messages while the org
                    // window is focused; there is nothing to find there.
                    shortcut: orgWindowFocused ? undefined : 'edit.find',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            focused.webContents.send('menu:find');
                        }
                    }
                },
                {
                    label: 'Find Next',
                    shortcut: 'edit.findNext',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            focused.webContents.send('menu:find-next');
                        }
                    }
                },
                {
                    label: 'Find Previous',
                    shortcut: 'edit.findPrevious',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            focused.webContents.send('menu:find-previous');
                        }
                    }
                },
                { type: 'separator' },
                {
                    label: 'View Local History...',
                    shortcut: 'edit.viewHistory',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            focused.webContents.send('view-history');
                        }
                    }
                },
                {
                    label: 'View Folder History...',
                    shortcut: 'edit.viewFolderHistory',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            focused.webContents.send('view-workspace-history');
                        }
                    }
                },
                { type: 'separator' },
                {
                    label: 'Approve Current Action',
                    shortcut: 'edit.approve',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            focused.webContents.send('approve-action');
                        }
                    }
                },
                {
                    label: 'Reject Current Action',
                    shortcut: 'edit.reject',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            focused.webContents.send('reject-action');
                        }
                    }
                }
            ]
        },
        {
            label: 'View',
            submenu: [
                {
                    label: 'Command Palette...',
                    shortcut: 'window.commandPalette',
                    registerAccelerator: false, // Handled by renderer keyboard handler
                    click: () => {
                        const focused = getFocusedWindow();
                        if (focused) focused.webContents.send('open-navigation-dialog', 'command-palette');
                    }
                },
                { type: 'separator' },
                // View Modes
                {
                    label: 'Files Mode',
                    shortcut: 'view.filesMode',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            focused.webContents.send('set-content-mode', 'files');
                        }
                    }
                },
                {
                    label: 'Agent Mode',
                    // Yielded to Messages > New Message while the org window is
                    // focused; it has no content modes to switch between.
                    shortcut: orgWindowFocused ? undefined : 'view.agentMode',
                    click: async () => {
                        console.log('[Menu] Agent Mode clicked');
                        const focused = getFocusedWindow();
                        console.log('[Menu] Focused window:', focused ? 'exists' : 'null');
                        if (focused) {
                            console.log('[Menu] Sending set-content-mode event with agent');
                            focused.webContents.send('set-content-mode', 'agent');
                        }
                    }
                },
                { type: 'separator' },
                // Panels
                {
                    label: 'Toggle AI Chat Panel',
                    shortcut: 'view.toggleAIChat',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            focused.webContents.send('toggle-ai-chat-panel');
                        }
                    }
                },
                {
                    label: 'Toggle Bottom Panel',
                    shortcut: 'view.toggleBottomPanel',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            focused.webContents.send('toggle-bottom-panel');
                        }
                    }
                },
                {
                    // Same action as double-clicking a tab: collapse the active
                    // mode's surrounding panels so the editor fills the window.
                    label: 'Toggle Expanded Tab',
                    shortcut: 'view.toggleExpandedTab',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            focused.webContents.send('toggle-expanded-tab');
                        }
                    }
                },
                { type: 'separator' },
                // Navigation
                {
                    label: 'Navigate Back',
                    shortcut: 'view.navigateBack',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            focused.webContents.send('navigation:go-back');
                        }
                    }
                },
                {
                    label: 'Navigate Forward',
                    shortcut: 'view.navigateForward',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            focused.webContents.send('navigation:go-forward');
                        }
                    }
                },
                { type: 'separator' },
                // Tab Navigation
                {
                    label: 'Next Tab',
                    shortcut: 'view.nextTab',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            focused.webContents.send('next-tab');
                        }
                    }
                },
                {
                    label: 'Previous Tab',
                    shortcut: 'view.prevTab',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            focused.webContents.send('previous-tab');
                        }
                    }
                },
                { type: 'separator' },
                // Zoom
                {
                    label: 'Actual Size',
                    shortcut: 'view.actualSize',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) applyZoomFactor(focused, getUiScaleFactor());
                    }
                },
                {
                    label: 'Zoom In',
                    shortcut: 'view.zoomIn',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            const currentZoom = focused.webContents.getZoomFactor();
                            applyZoomFactor(focused, currentZoom + 0.1);
                        }
                    }
                },
                {
                    // Hidden alias for Zoom In so users can press CmdOrCtrl+=
                    // without holding Shift. The visible accelerator `Cmd+Plus`
                    // requires Shift+= on Windows/Linux QWERTY layouts and the
                    // Electron `Plus` accelerator can also miss the keystroke
                    // when Windows reports the unshifted `=` keycode. Pattern
                    // matches the hidden `New File` accelerator above. See #205.
                    label: 'Zoom In (alt)',
                    shortcut: 'view.zoomInEquals',
                    visible: false,
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            const currentZoom = focused.webContents.getZoomFactor();
                            applyZoomFactor(focused, currentZoom + 0.1);
                        }
                    }
                },
                {
                    // Hidden alias matching the literal Shift+= keystroke that
                    // produces `+` on QWERTY layouts; some keyboard drivers
                    // report this with the Shift modifier still set, so the
                    // bare `CmdOrCtrl+=` binding above doesn't always catch it.
                    label: 'Zoom In (Shift+=)',
                    shortcut: 'view.zoomInShiftEquals',
                    visible: false,
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            const currentZoom = focused.webContents.getZoomFactor();
                            applyZoomFactor(focused, currentZoom + 0.1);
                        }
                    }
                },
                {
                    // Hidden alias for the numeric keypad `+`. Reported as a
                    // distinct keycode from the main-row `+`, so neither
                    // CmdOrCtrl+Plus nor CmdOrCtrl+= pick it up.
                    label: 'Zoom In (numpad)',
                    shortcut: 'view.zoomInNumpad',
                    visible: false,
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            const currentZoom = focused.webContents.getZoomFactor();
                            applyZoomFactor(focused, currentZoom + 0.1);
                        }
                    }
                },
                {
                    label: 'Zoom Out',
                    shortcut: 'view.zoomOut',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            const currentZoom = focused.webContents.getZoomFactor();
                            applyZoomFactor(focused, Math.max(0.5, currentZoom - 0.1));
                        }
                    }
                },
                {
                    // Hidden alias for the numeric keypad `-`. Symmetric with
                    // the numpad zoom-in binding above.
                    label: 'Zoom Out (numpad)',
                    shortcut: 'view.zoomOutNumpad',
                    visible: false,
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            const currentZoom = focused.webContents.getZoomFactor();
                            applyZoomFactor(focused, Math.max(0.5, currentZoom - 0.1));
                        }
                    }
                },
                { type: 'separator' },
                // Appearance
                {
                    label: 'Theme',
                    submenu: [
                        {
                            label: 'Light',
                            type: 'radio',
                            checked: currentTheme === 'light',
                            click: async () => {
                                const fromTheme = currentTheme;
                                const featureTracking = FeatureTrackingService.getInstance();
                                const isFirstChange = !featureTracking.hasBeenUsed('theme_changed' as any);

                                if (isFirstChange) {
                                    featureTracking.isFirstUse('theme_changed' as any);
                                }

                                setTheme('light');
                                updateNativeTheme();
                                BrowserWindow.getAllWindows().forEach(window => {
                                    window.webContents.send('theme-change', 'light');
                                });
                                updateWindowTitleBars();
                                await createApplicationMenu();

                                // Track theme change
                                AnalyticsService.getInstance().sendEvent('theme_changed', {
                                    fromTheme,
                                    toTheme: 'light',
                                    isFirstChange,
                                });
                            }
                        },
                        {
                            label: 'Dark',
                            type: 'radio',
                            checked: currentTheme === 'dark',
                            click: async () => {
                                const fromTheme = currentTheme;
                                const featureTracking = FeatureTrackingService.getInstance();
                                const isFirstChange = !featureTracking.hasBeenUsed('theme_changed' as any);

                                if (isFirstChange) {
                                    featureTracking.isFirstUse('theme_changed' as any);
                                }

                                setTheme('dark');
                                updateNativeTheme();
                                BrowserWindow.getAllWindows().forEach(window => {
                                    window.webContents.send('theme-change', 'dark');
                                });
                                updateWindowTitleBars();
                                await createApplicationMenu();

                                // Track theme change
                                AnalyticsService.getInstance().sendEvent('theme_changed', {
                                    fromTheme,
                                    toTheme: 'dark',
                                    isFirstChange,
                                });
                            }
                        },
                        {
                            label: 'Crystal Dark',
                            type: 'radio',
                            checked: currentTheme === 'crystal-dark',
                            click: async () => {
                                const fromTheme = currentTheme;
                                const featureTracking = FeatureTrackingService.getInstance();
                                const isFirstChange = !featureTracking.hasBeenUsed('theme_changed' as any);

                                if (isFirstChange) {
                                    featureTracking.isFirstUse('theme_changed' as any);
                                }

                                setTheme('crystal-dark');
                                updateNativeTheme();
                                BrowserWindow.getAllWindows().forEach(window => {
                                    window.webContents.send('theme-change', 'crystal-dark');
                                });
                                updateWindowTitleBars();
                                await createApplicationMenu();

                                // Track theme change
                                AnalyticsService.getInstance().sendEvent('theme_changed', {
                                    fromTheme,
                                    toTheme: 'crystal-dark',
                                    isFirstChange,
                                });
                            }
                        },
                        {
                            label: 'System',
                            type: 'radio',
                            checked: currentTheme === 'system',
                            click: async () => {
                                const fromTheme = currentTheme;
                                const featureTracking = FeatureTrackingService.getInstance();
                                const isFirstChange = !featureTracking.hasBeenUsed('theme_changed' as any);

                                if (isFirstChange) {
                                    featureTracking.isFirstUse('theme_changed' as any);
                                }

                                setTheme('system');
                                updateNativeTheme();
                                // Send resolved theme (light or dark) to renderers
                                const resolvedTheme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
                                BrowserWindow.getAllWindows().forEach(window => {
                                    window.webContents.send('theme-change', resolvedTheme);
                                });
                                updateWindowTitleBars();
                                await createApplicationMenu();

                                // Track theme change
                                AnalyticsService.getInstance().sendEvent('theme_changed', {
                                    fromTheme,
                                    toTheme: 'system',
                                    isFirstChange,
                                });
                            }
                        }
                    ]
                },
                { type: 'separator' },
                // Full screen
                {
                    label: 'Toggle Full Screen',
                    shortcut: 'view.toggleFullScreen',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            focused.setFullScreen(!focused.isFullScreen());
                        }
                    }
                }
            ]
        },
        ...(orgWindowFocused ? [buildMessagesMenu()] : []),
        {
            label: 'Window',
            submenu: [
                {
                    // Opens the start page, or brings it forward if it is open.
                    label: 'Projects',
                    click: async () => {
                        // Track menu action
                        AnalyticsService.getInstance().sendEvent('menu_action_used', {
                            menu: 'window',
                            action: 'project_manager',
                            hasKeyboardEquivalent: false,
                        });
                        createEmptyWindow();
                    }
                },
                {
                    // No orgId: the window opens on the last-selected organization
                    // (or the first one you belong to), same as the switcher's
                    // untargeted entry points.
                    // The window is messaging only since NIM-2322 —
                    // administration is a dialog in whichever window you are in.
                    label: 'Organization Messages',
                    // Orgs are invite-only during the alpha: hidden until
                    // listTeams reports a membership (dev builds always show it
                    // so the create flow stays reachable).
                    visible: isDev || getHasOrganizationsForMenu(),
                    shortcut: 'window.organizationManager',
                    click: async () => {
                        AnalyticsService.getInstance().sendEvent('menu_action_used', {
                            menu: 'window',
                            action: 'organization_manager',
                            hasKeyboardEquivalent: true,
                        });
                        createTeamManagementWindow();
                    }
                },
                {
                    label: 'Switch Project',
                    shortcut: 'window.projectQuickOpen',
                    registerAccelerator: false, // Handled by renderer keyboard handler
                    click: () => {
                        const focused = getFocusedWindow();
                        if (focused) focused.webContents.send('open-navigation-dialog', 'project-quick-open');
                    }
                },
                { type: 'separator' },
                {
                    label: 'Quick Open',
                    shortcut: 'file.open',
                    registerAccelerator: false,
                    click: () => {
                        const focused = getFocusedWindow();
                        if (focused) focused.webContents.send('open-navigation-dialog', 'quick-open');
                    }
                },
                {
                    label: 'Session Quick Open',
                    shortcut: 'window.sessionQuickOpen',
                    registerAccelerator: false,
                    click: () => {
                        const focused = getFocusedWindow();
                        if (focused) focused.webContents.send('open-navigation-dialog', 'session-quick-open');
                    }
                },
                {
                    label: 'Prompt Quick Open',
                    shortcut: 'window.promptQuickOpen',
                    registerAccelerator: false,
                    click: () => {
                        const focused = getFocusedWindow();
                        if (focused) focused.webContents.send('open-navigation-dialog', 'prompt-quick-open');
                    }
                },
                {
                    label: 'Content Search',
                    shortcut: 'window.contentSearch',
                    registerAccelerator: false,
                    click: () => {
                        const focused = getFocusedWindow();
                        if (focused) focused.webContents.send('open-navigation-dialog', 'content-search');
                    }
                },
                {
                    label: 'Memory Search',
                    shortcut: 'window.globalSearch',
                    registerAccelerator: false, // Handled by renderer keyboard handler
                    click: () => {
                        const focused = getFocusedWindow();
                        if (focused) focused.webContents.send('open-navigation-dialog', 'global-search');
                    }
                },
                {
                    label: 'Team Quick Open',
                    shortcut: 'window.teamQuickOpen',
                    registerAccelerator: false, // Handled by renderer keyboard handler
                    click: () => {
                        const focused = getFocusedWindow();
                        if (focused) focused.webContents.send('open-navigation-dialog', 'team-quick-open');
                    }
                },
                { type: 'separator' },
                {
                    label: 'AI Usage Report',
                    click: async () => {
                        // Track menu action
                        AnalyticsService.getInstance().sendEvent('menu_action_used', {
                            menu: 'window',
                            action: 'ai_usage_report',
                        });
                        createAIUsageReportWindow();
                    }
                },
                {
                    label: 'Year in Review',
                    click: async () => {
                        AnalyticsService.getInstance().sendEvent('menu_action_used', {
                            menu: 'window',
                            action: 'year_in_review',
                        });
                        createYearInReviewWindow();
                    }
                },
                // {
                //     label: 'Session Manager',
                //     accelerator: KeyboardShortcuts.window.sessionManager,
                //     click: async () => {
                //         createSessionManagerWindow();
                //     }
                // },
                // {
                //     label: 'Agentic Coding...',
                //     accelerator: KeyboardShortcuts.window.agenticCoding,
                //     click: async () => {
                //         const focused = getFocusedWindow();
                //         if (!focused) return;
                //
                //         const windowId = getWindowId(focused);
                //         const state = windowId !== null ? windowStates.get(windowId) : undefined;
                //
                //         if (!state || !state.workspacePath) {
                //             dialog.showMessageBox(focused, {
                //                 type: 'info',
                //                 title: 'No Workspace',
                //                 message: 'Please open a workspace to use agentic coding.'
                //             });
                //             return;
                //         }
                //
                //         createAgenticCodingWindow({
                //             workspacePath: state.workspacePath,
                //             planDocumentPath: state.filePath && state.filePath.endsWith('.md') ? state.filePath : undefined
                //         });
                //     }
                // },
                { type: 'separator' },
                { label: 'Minimize', shortcut: 'window.minimize', role: 'minimize' },
                { type: 'separator' },
                { label: 'Bring All to Front', role: 'front' },
                { type: 'separator' },
                ...createWindowListMenu()
            ]
        },
        {
            label: 'Developer',
            submenu: [
                {
                    label: 'For assisting the development of Nimbalyst',
                    enabled: false
                },
                { type: 'separator' },
                {
                    label: 'Toggle Developer Tools',
                    shortcut: 'view.toggleDevTools',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) focused.webContents.toggleDevTools();
                    }
                },
                {
                    label: 'New Extension Project...',
                    click: async () => {
                        AnalyticsService.getInstance().sendEvent('menu_action_used', {
                            menu: 'developer',
                            action: 'new_extension_project',
                            hasKeyboardEquivalent: false,
                        });

                        await showNewExtensionProjectDialog(getFocusedWindow());
                    }
                },
                { type: 'separator' },
                {
                    label: 'Reload',
                    shortcut: 'view.reload',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) focused.webContents.reload();
                    }
                },
                {
                    label: 'Force Reload',
                    shortcut: 'view.forceReload',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) focused.webContents.reloadIgnoringCache();
                    }
                },
                { type: 'separator' },
                {
                    label: 'Developer Dashboard',
                    click: () => {
                        createDeveloperDashboardWindow();
                    }
                },
                {
                    label: 'Diff Ergonomics Test Harness',
                    click: async () => {
                        await runDiffErgonomicsHarness(getFocusedWindow());
                    }
                },
                {
                    label: 'Refresh File Tree',
                    shortcut: 'developer.refreshFileTree',
                    click: async () => {
                        const focused = getFocusedWindow();
                        if (focused) {
                            refreshWorkspaceFileTree(focused);
                        }
                    }
                },
                { type: 'separator' },
                {
                    label: 'Open Debug Log',
                    click: async () => {
                        const logPath = path.join(app.getPath('userData'), 'nimbalyst-debug.log');

                        // Create the log file if it doesn't exist
                        if (!fs.existsSync(logPath)) {
                            fs.writeFileSync(logPath, `=== Nimbalyst Debug Log ===\nNo debug messages yet.\n\nDebug logging is only active in development mode.\nTo enable debug logging in production, set NODE_ENV=development\n`);
                        }

                        systemShell.openPath(logPath).catch((err: any) => {
                            console.error('Failed to open debug log:', err);
                            dialog.showErrorBox('Error', `Could not open debug log at: ${logPath}`);
                        });
                    }
                },
                {
                    label: 'Open Main Log',
                    click: async () => {
                        const logPath = path.join(app.getPath('userData'), 'logs', 'main.log');

                        // Create the log file if it doesn't exist
                        if (!fs.existsSync(logPath)) {
                            const logsDir = path.dirname(logPath);
                            if (!fs.existsSync(logsDir)) {
                                fs.mkdirSync(logsDir, { recursive: true });
                            }
                            fs.writeFileSync(logPath, `=== Nimbalyst Main Log ===\nNo log messages yet.\n\nThis log contains main process and application logs.\n`);
                        }

                        systemShell.openPath(logPath).catch((err: any) => {
                            console.error('Failed to open main log:', err);
                            dialog.showErrorBox('Error', `Could not open main log at: ${logPath}`);
                        });
                    }
                },
                {
                    label: 'Rotate Logs',
                    click: async () => {
                        const userData = app.getPath('userData');
                        const results: string[] = [];

                        // Rotate debug logs (shift numbered backups, move current to .1)
                        try {
                            const baseName = 'nimbalyst-debug';
                            const ext = '.log';
                            const maxSessions = 5;

                            // Delete oldest
                            const oldestPath = path.join(userData, `${baseName}.${maxSessions - 1}${ext}`);
                            if (fs.existsSync(oldestPath)) {
                                fs.unlinkSync(oldestPath);
                            }

                            // Shift existing: N-1 -> N, ..., 1 -> 2
                            for (let i = maxSessions - 2; i >= 1; i--) {
                                const currentPath = path.join(userData, `${baseName}.${i}${ext}`);
                                const nextPath = path.join(userData, `${baseName}.${i + 1}${ext}`);
                                if (fs.existsSync(currentPath)) {
                                    fs.renameSync(currentPath, nextPath);
                                }
                            }

                            // Move current to .1
                            const currentLogPath = path.join(userData, `${baseName}${ext}`);
                            const firstBackupPath = path.join(userData, `${baseName}.1${ext}`);
                            if (fs.existsSync(currentLogPath)) {
                                fs.renameSync(currentLogPath, firstBackupPath);
                                results.push('Debug log rotated');
                            } else {
                                results.push('Debug log: no file to rotate');
                            }

                            // Start fresh debug log
                            const timestamp = new Date().toISOString();
                            fs.writeFileSync(currentLogPath, `=== Debug Log Started ${timestamp} (manual rotation) ===\n`);
                        } catch (error) {
                            results.push(`Debug log rotation failed: ${error}`);
                        }

                        // Rotate main log (shift numbered backups, same as startup)
                        try {
                            const logsDir = path.join(userData, 'logs');
                            const mainBase = 'main';
                            const mainExt = '.log';
                            const maxMainSessions = 3;

                            const mainLogPath = path.join(logsDir, `${mainBase}${mainExt}`);
                            let sizeMB = '0';
                            if (fs.existsSync(mainLogPath)) {
                                sizeMB = (fs.statSync(mainLogPath).size / (1024 * 1024)).toFixed(1);
                            }

                            // Delete oldest
                            const oldestMain = path.join(logsDir, `${mainBase}.${maxMainSessions - 1}${mainExt}`);
                            if (fs.existsSync(oldestMain)) {
                                fs.unlinkSync(oldestMain);
                            }

                            // Shift existing: N-1 -> N, ..., 1 -> 2
                            for (let i = maxMainSessions - 2; i >= 1; i--) {
                                const cur = path.join(logsDir, `${mainBase}.${i}${mainExt}`);
                                const nxt = path.join(logsDir, `${mainBase}.${i + 1}${mainExt}`);
                                if (fs.existsSync(cur)) {
                                    fs.renameSync(cur, nxt);
                                }
                            }

                            // Move current to .1 (electron-log will create a fresh main.log on next write)
                            if (fs.existsSync(mainLogPath)) {
                                fs.renameSync(mainLogPath, path.join(logsDir, `${mainBase}.1${mainExt}`));
                                results.push(`Main log rotated (was ${sizeMB} MB)`);
                            } else {
                                results.push('Main log: no file to rotate');
                            }
                        } catch (error) {
                            results.push(`Main log rotation failed: ${error}`);
                        }

                        const focused = getFocusedWindow();
                        if (focused) {
                            dialog.showMessageBox(focused, {
                                type: 'info',
                                title: 'Log Rotation',
                                message: 'Logs Rotated',
                                detail: results.join('\n'),
                                buttons: ['OK']
                            });
                        }
                    }
                },
                {
                    label: 'Open User Data Directory',
                    click: async () => {
                        const userDataPath = app.getPath('userData');
                        systemShell.openPath(userDataPath).catch((err: any) => {
                            console.error('Failed to open user data directory:', err);
                            dialog.showErrorBox('Error', `Could not open user data directory at: ${userDataPath}`);
                        });
                    }
                },
                { type: 'separator' },
                {
                    label: 'Show Dialogs',
                    submenu: [
                        {
                            // The start page as a new install sees it. The
                            // normal one is Window > Projects.
                            label: 'Show Start Page (First Run)',
                            click: () => {
                                showFirstRunStartPagePreview();
                            }
                        },
                        {
                            label: 'Show Discord Invitation',
                            click: async () => {
                                const focused = getFocusedWindow();
                                if (focused) {
                                    focused.webContents.send('show-discord-invitation');
                                }
                            }
                        },
                        {
                            label: 'Show Extension Project Intro',
                            click: async () => {
                                await showExtensionProjectIntroDialog(getFocusedWindow(), {
                                    forceShow: true,
                                    markShown: false,
                                });
                            }
                        },
                        {
                            label: 'Show Worktree Onboarding',
                            click: async () => {
                                const focused = getFocusedWindow();
                                if (focused) {
                                    focused.webContents.send('show-worktree-onboarding');
                                }
                            }
                        },
                        {
                            label: 'Show Commands Toast',
                            click: async () => {
                                const focused = getFocusedWindow();
                                if (focused) {
                                    focused.webContents.send('show-commands-toast');
                                }
                            }
                        },
                        {
                            label: 'Show Trust Toast',
                            click: async () => {
                                const focused = getFocusedWindow();
                                if (focused) {
                                    focused.webContents.send('show-trust-toast');
                                }
                            }
                        },
                        {
                            label: 'Show Figma MCP Migration Toast',
                            click: async () => {
                                const focused = getFocusedWindow();
                                if (focused) {
                                    focused.webContents.send('show-figma-mcp-migration');
                                }
                            }
                        },
                        {
                            label: 'Reset Worktree Onboarding',
                            click: () => {
                                setWorktreeOnboardingShown(false);
                            }
                        },
                        { type: 'separator' },
                        {
                            label: 'Show Database Recovery Dialog',
                            click: async () => {
                                database.showRecoveryDialog();
                            }
                        },
                        {
                            label: 'Show Splash Screen',
                            click: () => {
                                showSplashScreen();
                            }
                        },
                        { type: 'separator' },
                        {
                            label: 'Show Update Error Toast',
                            click: async () => {
                                const focused = getFocusedWindow();
                                if (focused) {
                                    focused.webContents.send('update-toast:error', {
                                        message: 'Certificate verification failed: the update signature does not match'
                                    });
                                }
                            }
                        }
                    ]
                },
                {
                    label: 'Show Walkthroughs',
                    submenu: [
                        // Dynamically generated from registered walkthroughs
                        ...getRegisteredWalkthroughs().map(walkthrough => ({
                            label: walkthrough.name,
                            click: async () => {
                                const focused = getFocusedWindow();
                                if (focused) {
                                    focused.webContents.send('trigger-walkthrough', walkthrough.id);
                                }
                            }
                        })),
                        ...(getRegisteredWalkthroughs().length > 0 ? [{ type: 'separator' as const }] : []),
                        {
                            label: 'Reset All Walkthroughs',
                            click: async () => {
                                const focused = getFocusedWindow();
                                if (focused) {
                                    focused.webContents.send('reset-walkthroughs');
                                }
                            }
                        }
                    ]
                },
                {
                    label: 'Show Tips',
                    submenu: [
                        ...getRegisteredTips().map(tip => ({
                            label: tip.name,
                            click: async () => {
                                const focused = getFocusedWindow();
                                if (focused) {
                                    focused.webContents.send('trigger-tip', tip.id);
                                }
                            }
                        })),
                        ...(getRegisteredTips().length > 0 ? [{ type: 'separator' as const }] : []),
                        {
                            label: 'Reset All Tips',
                            click: async () => {
                                const focused = getFocusedWindow();
                                if (focused) {
                                    focused.webContents.send('reset-tips');
                                }
                            }
                        }
                    ]
                },
                ...(isDev ? [
                    { type: 'separator' },
                    {
                        label: 'Database Browser',
                        click: async () => {
                            createDatabaseBrowserWindow();
                        }
                    }
                ] : [])
            ]
        }
    ];

    // Add app menu on macOS
    if (process.platform === 'darwin') {
        template.unshift({
            label: app.getName(),
            submenu: [
                {
                    label: 'About Nimbalyst',
                    click: async () => {
                        createAboutWindow();
                    }
                },
                {
                    label: 'Check for Updates...',
                    click: async () => {
                        autoUpdaterService.checkForUpdatesWithUI();
                    }
                },
                { type: 'separator' },
                {
                    label: "Install 'nimbalyst' Command in PATH...",
                    click: async () => {
                        await installShellCommandInteractive(getFocusedWindow());
                    }
                },
                {
                    label: "Uninstall 'nimbalyst' Command...",
                    click: async () => {
                        await uninstallShellCommandInteractive(getFocusedWindow());
                    }
                },
                { type: 'separator' },
                {
                    label: 'Settings...',
                    shortcut: 'window.aiModels',
                    click: async () => {
                        // Track settings opened
                        AnalyticsService.getInstance().sendEvent('global_settings_opened', {
                            source: 'menu',
                            section: 'general',
                        });
                        // Switch to settings mode in the focused window
                        const focused = getFocusedWindow();
                        if (focused && !isAboutWindow(focused)) {
                            focused.webContents.send('set-content-mode', 'settings');
                        }
                    }
                },
                { type: 'separator' },
                { label: 'Services', submenu: [] },
                { type: 'separator' },
                { label: 'Hide ' + app.getName(), accelerator: 'Command+H', role: 'hide' },
                { label: 'Hide Others', accelerator: 'Command+Shift+H', role: 'hideothers' },
                { label: 'Show All', role: 'unhide' },
                { type: 'separator' },
                {
                    label: 'Quit',
                    accelerator: 'Command+Q',
                    click: async () => {
                        try {
                            console.log('Quit menu item clicked (macOS)');
                            app.quit();
                        } catch (error) {
                            console.error('Error during quit:', error);
                            // Force quit if normal quit fails
                            process.exit(0);
                        }
                    }
                }
            ]
        });

        // Add Help menu for macOS
        template.push({
            label: 'Help',
            submenu: [
                // {
                //     label: 'Welcome',
                //     click: async () => {
                //         // Track help accessed
                //         AnalyticsService.getInstance().sendEvent('help_accessed', {
                //             helpType: 'welcome',
                //             context: 'menu',
                //         });
                //         // Send message to renderer to open welcome tab
                //         const focusedWindow = getFocusedWindow();
                //         if (focusedWindow) {
                //             focusedWindow.webContents.send('open-welcome-tab');
                //         }
                //     }
                // },
                {
                    label: 'Launch Tutorial',
                    click: launchTutorialFromMenu
                },
                { type: 'separator' },
                {
                    label: 'Documentation',
                    click: async () => {
                        // Track help accessed
                        AnalyticsService.getInstance().sendEvent('help_accessed', {
                            helpType: 'docs',
                            context: 'menu',
                        });
                        openExternalInBackground('https://docs.nimbalyst.com/');
                    }
                },
                {
                    label: 'Install Chrome Extension',
                    click: async () => {
                        AnalyticsService.getInstance().sendEvent('help_accessed', {
                            helpType: 'chrome_extension',
                            context: 'menu',
                        });
                        openExternalInBackground('https://chromewebstore.google.com/detail/nimbalyst-web-clipper/fdbmklnnkalihoblphakoebgmieljkbb');
                    }
                },
                // Extension SDK Documentation - only show when Extension Development Kit is enabled
                ...(isExtensionDevToolsEnabled() ? [{
                    label: 'Extension SDK Documentation',
                    click: async () => {
                        AnalyticsService.getInstance().sendEvent('help_accessed', {
                            helpType: 'extension_sdk_docs',
                            context: 'menu',
                        });
                        const sdkDocsPath = getExtensionSDKDocsPath();
                        if (sdkDocsPath) {
                            // Open as a workspace window. The docs ship with the
                            // app, so trust them rather than prompting.
                            ensureExtensionSDKDocsTrusted(sdkDocsPath);
                            addToRecentItems('workspaces', sdkDocsPath, 'Extension SDK Docs');
                            openProjectWindow(sdkDocsPath, { addToRecent: false });
                        } else {
                            dialog.showErrorBox(
                                'SDK Documentation Not Found',
                                'The Extension SDK documentation could not be found. Please reinstall Nimbalyst.'
                            );
                        }
                    }
                }] : []),
                {
                    label: 'Keyboard Shortcuts',
                    shortcut: 'help.keyboardShortcuts',
                    click: async () => {
                        // Track help accessed
                        AnalyticsService.getInstance().sendEvent('help_accessed', {
                            helpType: 'keyboard_shortcuts',
                            context: 'menu',
                        });
                        const focusedWindow = getFocusedWindow();
                        if (focusedWindow) {
                            focusedWindow.webContents.send('open-keyboard-shortcuts');
                        }
                    }
                },
                { type: 'separator' },
                {
                    label: 'Send Feedback...',
                    click: async () => {
                        AnalyticsService.getInstance().sendEvent('help_accessed', {
                            helpType: 'feedback',
                            context: 'menu',
                        });
                        const focusedWindow = getFocusedWindow();
                        if (focusedWindow) {
                            focusedWindow.webContents.send('open-feedback');
                        }
                    }
                },
                {
                    label: 'Browse Issues on GitHub',
                    click: async () => {
                        AnalyticsService.getInstance().sendEvent('help_accessed', {
                            helpType: 'github_issues',
                            context: 'menu',
                        });
                        openExternalInBackground('https://github.com/nimbalyst/nimbalyst/issues');
                    }
                },
                {
                    label: 'GitHub Discussions',
                    click: async () => {
                        AnalyticsService.getInstance().sendEvent('help_accessed', {
                            helpType: 'github_discussions',
                            context: 'menu',
                        });
                        openExternalInBackground('https://github.com/nimbalyst/nimbalyst/discussions');
                    }
                },
                { type: 'separator' },
                {
                    label: 'Community',
                    submenu: [
                        {
                            label: 'Join Discord',
                            click: async () => {
                                AnalyticsService.getInstance().sendEvent('help_accessed', { helpType: 'discord', context: 'menu' });
                                openExternalInBackground('https://discord.gg/ubZDt4esEn');
                            }
                        },
                        { type: 'separator' },
                        {
                            label: 'YouTube',
                            click: async () => {
                                AnalyticsService.getInstance().sendEvent('help_accessed', { helpType: 'youtube', context: 'menu' });
                                openExternalInBackground('https://youtube.com/@nimbalyst');
                            }
                        },
                        {
                            label: 'LinkedIn',
                            click: async () => {
                                AnalyticsService.getInstance().sendEvent('help_accessed', { helpType: 'linkedin', context: 'menu' });
                                openExternalInBackground('https://linkedin.com/company/nimbalyst');
                            }
                        },
                        {
                            label: 'X (Twitter)',
                            click: async () => {
                                AnalyticsService.getInstance().sendEvent('help_accessed', { helpType: 'x', context: 'menu' });
                                openExternalInBackground('https://x.com/nimbalyst');
                            }
                        },
                        {
                            label: 'TikTok',
                            click: async () => {
                                AnalyticsService.getInstance().sendEvent('help_accessed', { helpType: 'tiktok', context: 'menu' });
                                openExternalInBackground('https://www.tiktok.com/@nimbalyst');
                            }
                        },
                        {
                            label: 'Instagram',
                            click: async () => {
                                AnalyticsService.getInstance().sendEvent('help_accessed', { helpType: 'instagram', context: 'menu' });
                                openExternalInBackground('https://www.instagram.com/nimbalyst');
                            }
                        },
                    ]
                }
            ]
        });
    } else {
        // Windows and Linux
        template.push({
            label: 'Help',
            submenu: [
                {
                    label: 'Launch Tutorial',
                    click: launchTutorialFromMenu
                },
                { type: 'separator' },
                {
                    label: 'Welcome',
                    click: async () => {
                        // Track help accessed
                        AnalyticsService.getInstance().sendEvent('help_accessed', {
                            helpType: 'welcome',
                            context: 'menu',
                        });
                        // Send message to renderer to open welcome tab
                        const focusedWindow = getFocusedWindow();
                        if (focusedWindow) {
                            focusedWindow.webContents.send('open-welcome-tab');
                        }
                    }
                },
                {
                    label: 'Documentation',
                    click: async () => {
                        // Track help accessed
                        AnalyticsService.getInstance().sendEvent('help_accessed', {
                            helpType: 'docs',
                            context: 'menu',
                        });
                        openExternalInBackground('https://docs.nimbalyst.com/');
                    }
                },
                {
                    label: 'Install Chrome Extension',
                    click: async () => {
                        AnalyticsService.getInstance().sendEvent('help_accessed', {
                            helpType: 'chrome_extension',
                            context: 'menu',
                        });
                        openExternalInBackground('https://chromewebstore.google.com/detail/nimbalyst-web-clipper/fdbmklnnkalihoblphakoebgmieljkbb');
                    }
                },
                // Extension SDK Documentation - only show when Extension Development Kit is enabled
                ...(isExtensionDevToolsEnabled() ? [{
                    label: 'Extension SDK Documentation',
                    click: async () => {
                        AnalyticsService.getInstance().sendEvent('help_accessed', {
                            helpType: 'extension_sdk_docs',
                            context: 'menu',
                        });
                        const sdkDocsPath = getExtensionSDKDocsPath();
                        if (sdkDocsPath) {
                            // Open as a workspace window. The docs ship with the
                            // app, so trust them rather than prompting.
                            ensureExtensionSDKDocsTrusted(sdkDocsPath);
                            addToRecentItems('workspaces', sdkDocsPath, 'Extension SDK Docs');
                            openProjectWindow(sdkDocsPath, { addToRecent: false });
                        } else {
                            dialog.showErrorBox(
                                'SDK Documentation Not Found',
                                'The Extension SDK documentation could not be found. Please reinstall Nimbalyst.'
                            );
                        }
                    }
                }] : []),
                {
                    label: 'Keyboard Shortcuts',
                    shortcut: 'help.keyboardShortcuts',
                    click: async () => {
                        // Track help accessed
                        AnalyticsService.getInstance().sendEvent('help_accessed', {
                            helpType: 'keyboard_shortcuts',
                            context: 'menu',
                        });
                        const focusedWindow = getFocusedWindow();
                        if (focusedWindow) {
                            focusedWindow.webContents.send('open-keyboard-shortcuts');
                        }
                    }
                },
                { type: 'separator' },
                {
                    label: 'Send Feedback...',
                    click: async () => {
                        AnalyticsService.getInstance().sendEvent('help_accessed', {
                            helpType: 'feedback',
                            context: 'menu',
                        });
                        const focusedWindow = getFocusedWindow();
                        if (focusedWindow) {
                            focusedWindow.webContents.send('open-feedback');
                        }
                    }
                },
                {
                    label: 'Browse Issues on GitHub',
                    click: async () => {
                        AnalyticsService.getInstance().sendEvent('help_accessed', {
                            helpType: 'github_issues',
                            context: 'menu',
                        });
                        openExternalInBackground('https://github.com/nimbalyst/nimbalyst/issues');
                    }
                },
                {
                    label: 'GitHub Discussions',
                    click: async () => {
                        AnalyticsService.getInstance().sendEvent('help_accessed', {
                            helpType: 'github_discussions',
                            context: 'menu',
                        });
                        openExternalInBackground('https://github.com/nimbalyst/nimbalyst/discussions');
                    }
                },
                { type: 'separator' },
                {
                    label: 'Community',
                    submenu: [
                        {
                            label: 'Join Discord',
                            click: async () => {
                                AnalyticsService.getInstance().sendEvent('help_accessed', { helpType: 'discord', context: 'menu' });
                                openExternalInBackground('https://discord.gg/ubZDt4esEn');
                            }
                        },
                        { type: 'separator' },
                        {
                            label: 'YouTube',
                            click: async () => {
                                AnalyticsService.getInstance().sendEvent('help_accessed', { helpType: 'youtube', context: 'menu' });
                                openExternalInBackground('https://youtube.com/@nimbalyst');
                            }
                        },
                        {
                            label: 'LinkedIn',
                            click: async () => {
                                AnalyticsService.getInstance().sendEvent('help_accessed', { helpType: 'linkedin', context: 'menu' });
                                openExternalInBackground('https://linkedin.com/company/nimbalyst');
                            }
                        },
                        {
                            label: 'X (Twitter)',
                            click: async () => {
                                AnalyticsService.getInstance().sendEvent('help_accessed', { helpType: 'x', context: 'menu' });
                                openExternalInBackground('https://x.com/nimbalyst');
                            }
                        },
                        {
                            label: 'TikTok',
                            click: async () => {
                                AnalyticsService.getInstance().sendEvent('help_accessed', { helpType: 'tiktok', context: 'menu' });
                                openExternalInBackground('https://www.tiktok.com/@nimbalyst');
                            }
                        },
                        {
                            label: 'Instagram',
                            click: async () => {
                                AnalyticsService.getInstance().sendEvent('help_accessed', { helpType: 'instagram', context: 'menu' });
                                openExternalInBackground('https://www.instagram.com/nimbalyst');
                            }
                        },
                    ]
                },
                { type: 'separator' },
                {
                    label: 'About Nimbalyst',
                    click: async () => {
                        createAboutWindow();
                    }
                },
                {
                    label: 'Check for Updates...',
                    click: async () => {
                        autoUpdaterService.checkForUpdatesWithUI();
                    }
                }
            ]
        });
    }

    // Items name registry ids; turned-off ids get no accelerator (#1677).
    const disabledShortcuts = getSettingsService().get('keyboard.disabledShortcuts');
    builtDynamicNewAccelerator = currentDynamicNewAccelerator();
    Menu.setApplicationMenu(Menu.buildFromTemplate(resolveMenuShortcuts(template, disabledShortcuts)));
    // Windows/Linux hide the native strip behind the custom title bar, so the
    // renderer mirrors this menu — tell it the model changed.
    notifyWindowMenuChanged();
}

// Rebuild when TeamService learns whether the account belongs to any org, so
// the Organization Messages item can appear/disappear without a restart.
registerOrganizationMenuRebuild(() => { void updateApplicationMenu(); });

// Rebuild when the organization window gains or loses focus, so the Messages
// menu (and the Cmd+K / Cmd+F accelerators it borrows) follows the key window.
registerTeamManagementFocusChange(() => { void updateApplicationMenu(); });

// Rebuild when shortcuts are turned on or off in the Keyboard Shortcuts dialog,
// so the menu's accelerators follow the setting.
installShortcutSettingMenuRefresh((fn) => getSettingsService().subscribe(fn), () => { void updateApplicationMenu(); });

// Rebuild when windows open, close, or take focus, so the Window menu's
// project list and checkmark match the real windows.
installWindowListMenuRefresh(app, () => { void updateApplicationMenu(); });
// A project bound to the start page window changes the window list and the
// focused window's mode without a create, close or focus event.
onWorkspaceBoundToWindow(() => { void updateApplicationMenu(); });

// Update application menu
export async function updateApplicationMenu() {
    try {
        await createApplicationMenu();
    } catch (error) {
        logger.menu.error('Error updating application menu:', error);
    }
}

// Helper to check if window is about window
function isAboutWindow(window: BrowserWindow): boolean {
    // Check if window is destroyed first
    if (!window || window.isDestroyed()) {
        return false;
    }
    // Check if this is the about window by checking the title
    return window.getTitle() === 'About Nimbalyst';
}

