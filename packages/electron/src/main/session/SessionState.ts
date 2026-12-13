import { BrowserWindow } from 'electron';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { windows, windowStates, createWindow, windowFocusOrder, windowDevToolsState, getWindowId } from '../window/WindowManager';
import { loadFileIntoWindow } from '../file/FileOperations';
import { getSessionState, saveSessionState as saveToStore, SessionState, clearSessionState } from '../utils/store';
import { startWorkspaceWatcher } from '../file/WorkspaceWatcher.ts';
import { getFolderContents } from '../utils/FileTree';
import { basename } from 'path';
import { logger } from '../utils/logger';
import { AnalyticsService } from '../services/analytics/AnalyticsService';
import { GitStatusService } from '../services/GitStatusService';
import { ensureTrackerSyncForWorkspace } from '../services/TrackerSyncManager';
import { onStartupActivated } from '../window/StartupActivation';
import { shouldSuppressSafeModeSessionSave } from './safeModeSessionState';
import { getWindowProjectPaths, onWorkspaceBoundToWindow, setSessionStateSaver } from '../window/windowState';
import type { RestoredRail, SessionWindow } from '../types';

/**
 * The rail a restored window reopens with. Projects deleted since the save are
 * dropped; a rail left with only one project restores as a plain window.
 */
function getRestoredRail(sessionWindow: SessionWindow): RestoredRail | undefined {
    const projectPaths = (sessionWindow.projectPaths ?? [])
        .filter(path => path === sessionWindow.workspacePath || existsSync(path));
    if (projectPaths.length < 2) return undefined;
    const active = sessionWindow.activeWorkspacePath;
    return {
        projectPaths,
        activeWorkspacePath: active && projectPaths.includes(active) ? active : null,
    };
}

// Save session state
export async function saveSessionState() {
    const sessionWindows: any[] = [];

    for (const [windowId, window] of windows) {
        const state = windowStates.get(windowId);
        if (!state || window.isDestroyed()) continue;

        // The start page is never restored: launch shows it when nothing else opens.
        if (state.mode === 'empty') continue;

        // Don't save untitled empty documents
        if (state.mode === 'document' && !state.filePath && !state.documentEdited) {
            continue;
        }

        const bounds = {
            ...window.getBounds(),
            isMaximized: window.isMaximized(),
        };
        const focusOrder = windowFocusOrder.get(windowId) || 0;
        const devToolsOpen = windowDevToolsState.get(windowId) || false;
        const sessionWindow: any = {
            mode: state.mode,
            bounds,
            focusOrder,
            devToolsOpen
        };

        if (state.filePath) {
            sessionWindow.filePath = state.filePath;
        }
        if (state.workspacePath) {
            sessionWindow.workspacePath = state.workspacePath;
            const projectPaths = getWindowProjectPaths(state);
            if (projectPaths.length > 1) {
                sessionWindow.projectPaths = projectPaths;
                if (state.activeWorkspacePath && projectPaths.includes(state.activeWorkspacePath)) {
                    sessionWindow.activeWorkspacePath = state.activeWorkspacePath;
                }
            }
        }

        sessionWindows.push(sessionWindow);
    }

    const sessionState: SessionState = {
        windows: sessionWindows,
        lastUpdated: Date.now()
    };

    if (shouldSuppressSafeModeSessionSave(sessionWindows)) {
        logger.session.info('[SAFE MODE] Preserving the saved restoration state while Workspace Manager is open');
        return;
    }

    logger.session.debug(`[SAVE] Saving session state: ${sessionWindows.length} window(s): ${sessionWindows.map((w) => w.workspacePath || w.filePath || w.mode).join(', ')}`);
    saveToStore(sessionState);

    // Verify the save by reading it back
    const verified = getSessionState();
    logger.session.debug(`[SAVE] Verified session state: ${verified?.windows?.length ?? 0} window(s)`);
}

// WindowManager saves through this hook after creating a window.
setSessionStateSaver(() => saveSessionState());

// A project chosen on the start page turns that window into a project window
// without creating one, so the save that createWindow schedules never runs.
onWorkspaceBoundToWindow(() => {
    void saveSessionState();
});

// Restore session state
// Returns true only if at least one window was created; a saved list whose
// projects and files have all gone restores nothing, and launch then shows the
// start page.
// All restored windows use showInactive() so no single window takes focus back
// mid-load; StartupActivation foregrounds the app once when the last one is up.
export async function restoreSessionState(): Promise<boolean> {
    // In test mode (PLAYWRIGHT=1), always clear and skip session restoration
    // Tests that want to test restoration will not set PLAYWRIGHT env var at all
    if (process.env.PLAYWRIGHT === '1') {
        logger.session.info('Test mode: clearing and skipping session restoration');
        clearSessionState();
        return false;
    }

    const sessionState = getSessionState();

    // logger.session.info('[RESTORE] Retrieved session state:', JSON.stringify(sessionState, null, 2));

    if (!sessionState || !sessionState.windows || sessionState.windows.length === 0) {
        logger.session.info('[RESTORE] No session state to restore (empty or missing)');
        return false;
    }

    // logger.session.info(`[RESTORE] Restoring session with ${sessionState.windows.length} window(s)`);

    // Sort windows by focus order - LOWEST first, HIGHEST last
    // Windows are shown in creation order, and macOS will naturally focus the last shown window
    const sortedWindows = [...sessionState.windows].sort((a, b) => {
        const aOrder = a.focusOrder || 0;
        const bOrder = b.focusOrder || 0;
        return aOrder - bOrder;
    });

    logger.session.info(`Window creation order (by focusOrder):`, sortedWindows.map((w, i) =>
        `${i}: ${w.mode} focusOrder=${w.focusOrder}`
    ));

    // Restore each window in order
    // Use async creation to ensure windows are created sequentially
    // Every window is shown inactive so a late ready-to-show event cannot
    // foreground Nimbalyst after the user has switched applications. Each
    // registration claims `startupFrontmost`, so the last window created here —
    // the one with the highest focusOrder — is the one brought to the front.
    let restoredCount = 0;
    for (const sessionWindow of sortedWindows) {

        // Wait for previous window to be ready before creating next
        await new Promise<void>((resolve) => {
            setTimeout(async () => {
                let window: BrowserWindow | null = null;

                if (sessionWindow.mode === 'workspace' && sessionWindow.workspacePath) {
                    // Check if workspace path still exists
                    if (existsSync(sessionWindow.workspacePath)) {
                        // Track workspace opened from startup restore
                        try {
                            // Count files and check for subfolders
                            let fileCount = 0;
                            let hasSubfolders = false;
                            try {
                                const entries = readdirSync(sessionWindow.workspacePath, { withFileTypes: true });
                                for (const entry of entries) {
                                    if (entry.isFile()) {
                                        fileCount++;
                                    } else if (entry.isDirectory() && !entry.name.startsWith('.')) {
                                        hasSubfolders = true;
                                    }
                                }
                            } catch (error) {
                                // Ignore count errors
                            }

                            // Bucket file count
                            let fileCountBucket = '1-10';
                            if (fileCount > 100) fileCountBucket = '100+';
                            else if (fileCount > 50) fileCountBucket = '51-100';
                            else if (fileCount > 10) fileCountBucket = '11-50';

                            // Check git repository status (defaults to false if git not available)
                            let isGitRepository = false;
                            let isGitHub = false;

                            try {
                                const gitStatusService = new GitStatusService();
                                isGitRepository = await gitStatusService.isGitRepo(sessionWindow.workspacePath);
                                if (isGitRepository) {
                                    isGitHub = await gitStatusService.hasGitHubRemote(sessionWindow.workspacePath);
                                }
                            } catch (gitError) {
                                // Git checks failed - continue with defaults (false, false)
                                logger.session.error('Error checking git status:', gitError);
                            }

                            const analytics = AnalyticsService.getInstance();
                            analytics.sendEvent('workspace_opened', {
                                fileCount: fileCountBucket,
                                hasSubfolders,
                                source: 'startup_restore',
                                isGitRepository,
                                isGitHub,
                            });
                        } catch (error) {
                            logger.session.error('Error tracking workspace_opened event:', error);
                        }

                        const restoredRail = getRestoredRail(sessionWindow);
                        window = createWindow(false, true, sessionWindow.workspacePath, sessionWindow.bounds, {
                            showInactive: true,
                            startupReveal: true,
                            startupFrontmost: true,
                            ...(restoredRail ? { restoredRail } : {}),
                        });
                        logger.session.info(`Restored workspace window: ${sessionWindow.workspacePath}`);

                        const restoredWorkspacePath = sessionWindow.workspacePath;
                        setTimeout(() => {
                            // bindWorkspaceToWindow already matched the team,
                            // updated the tracker schema and started tracker sync.
                            // #2966: restore also retries a first init that
                            // produced no engine, so a restored window never
                            // publishes items that stay on the machine.
                            void ensureTrackerSyncForWorkspace(restoredWorkspacePath).catch((error) => {
                                logger.session.warn('Could not start tracker sync for restored workspace:', error);
                            });
                        }, 0);

                        // Note: Workspace tabs will be restored by the workspace's own tab state management
                        // We don't manually open files here to avoid interfering with tab restoration
                    } else {
                        logger.session.warn(`Workspace path no longer exists: ${sessionWindow.workspacePath}`);
                    }
                } else if (sessionWindow.mode === 'document' && sessionWindow.filePath) {
                    // Check if file still exists
                    if (existsSync(sessionWindow.filePath)) {
                        window = createWindow(true, false, undefined, sessionWindow.bounds, {
                            showInactive: true,
                            startupReveal: true,
                            startupFrontmost: true,
                        });
                        if (window) {
                            window.once('ready-to-show', () => {
                                loadFileIntoWindow(window!, sessionWindow.filePath!);
                            });
                            logger.session.info(`Restored document window: ${sessionWindow.filePath}`);
                        }
                    } else {
                        logger.session.warn(`File no longer exists: ${sessionWindow.filePath}`);
                    }
                }

                if (window) restoredCount++;

                // Restore dev tools state
                if (window && sessionWindow.devToolsOpen) {
                    // Wait for window to be ready before opening dev tools
                    // Detached dev tools activate the app, so wait for the
                    // single startup foregrounding rather than racing it.
                    window.webContents.once('did-finish-load', () => {
                        onStartupActivated(() => {
                            if (!window.isDestroyed()) window.webContents.openDevTools();
                        });
                    });
                }

                resolve();
            }, 300); // 300ms delay between each window creation
        });
    }

    return restoredCount > 0;
}
