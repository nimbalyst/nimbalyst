import { BrowserWindow, app, nativeImage, ipcMain, screen, Menu, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { safeHandle, safeOn } from '../utils/ipcRegistry';
import { join, basename } from 'path';
import { resolveWindowIconPath } from './windowIcon';
import { WindowState, FileTreeItem, RestoredRail } from '../types';
import { WINDOW_CASCADE_OFFSET } from '../utils/constants';
import { getTheme, saveWorkspaceWindowState, getWorkspaceNavigationHistory, saveWorkspaceNavigationHistory, getWorkspaceWindowState } from '../utils/store';
import { stopFileWatcher } from '../file/FileWatcher';
import { releaseWhenWorkspaceUnused } from '../file/GitWatcherLifecycle';
import { stopWorkspaceWatcher, startWorkspaceWatcher } from '../file/WorkspaceWatcher.ts';
import { getFolderContents } from '../utils/FileTree';
import { getBackgroundColor, getTitleBarColors } from '../theme/ThemeManager';
import { ElectronDocumentService, setupDocumentServiceHandlers } from '../services/ElectronDocumentService';
import { ElectronFileSystemService } from '../services/ElectronFileSystemService';
import { isWorktreePath, resolveProjectPath, resolveProjectPathCandidates } from '../utils/workspaceDetection';
import { getPreloadPath } from '../utils/appPaths';
import { createUnresponsiveHandler } from './unresponsiveHandler';
import { recoverAfterWindowClosed } from './ApplicationWindowRecovery';
import { setFileSystemService, clearFileSystemServiceFor, setFileSystemServiceFor } from '@nimbalyst/runtime/core/FileSystemService';
import { navigationHistoryService } from '../services/NavigationHistoryService';
import { revealReadyWindow } from './revealReadyWindow';
import { registerStartupWindow } from './StartupActivation';
import { signalFirstWindowLoaded } from '../services/startupMaintenanceGate';
import { AnalyticsService } from '../services/analytics/AnalyticsService';
import { trackWindowProcessGone, trackWindowUnresponsive } from '../services/analytics/failureTelemetry';
import { FeatureTrackingService } from '../services/analytics/FeatureTrackingService';
import { ExtensionLogService } from '../services/ExtensionLogService';
import { getMcpConfigService } from '../mcpConfigServiceRef';
import { addNimAssetRoot } from '../protocols/nimAssetProtocol';
import { registerProjectAttachmentAssetRoots } from '../protocols/nimAssetAttachmentRoots';
import { addNimPreviewWorkspaceRoot } from '../protocols/nimPreviewProtocol';
import { scheduleAttachmentStagingCleanup } from '../services/attachments/attachmentStagingCleanup';
import { windows, windowStates, resolveDocumentServicePath, getWindowIdForWindow, notifyWorkspaceBoundToWindow, requestSessionStateSave, runWorkspaceBackgroundInit, isInstallingUpdate, shouldPromptOnClose } from './windowState';
import { applyUiScale } from '../services/UiScale';
import {
    matchWorkspaceWindow,
    type WorkspaceWindowCandidate,
    type WorkspaceWindowMatch,
} from './workspaceWindowMatch';
import { shouldSaveSessionOnWindowClose } from './sessionSaveOnClose';
import {
    registerCustomTitleBarWindow,
    registerFullScreenChrome,
    titleBarOptionsForWindow,
} from './windowChrome';
import { cascadeWindowBounds, restoreVisibleWindowBounds } from './windowBounds';

// Window management
export { windows, windowStates };
export const savingWindows = new Set<number>();
export const windowFocusOrder = new Map<number, number>(); // Track focus order for each window
export const windowDevToolsState = new Map<number, boolean>(); // Track dev tools state for each window
/**
 * Per-window close bookkeeping (window state, navigation history, session
 * save). The unsaved-changes prompt prevents the first `close` and later ends
 * the window with `destroy()`, which emits no `close`, so the confirm handlers
 * run this before destroying.
 */
const windowCloseFinalizers = new Map<number, () => void>();

/**
 * Lifecycle-bound deletion tracking.
 *
 * When a file is deleted (UI delete, rename, move, or watcher-detected
 * deletion), an entry is added here. While an entry exists, the save-file
 * IPC handler refuses to write to that path -- protecting against
 * in-flight autosaves recreating the file with stale buffer content.
 *
 * Entries are cleared when the renderer signals via `editor:released-deleted-path`
 * that no editor still holds the path AND a fresh load has been observed
 * (DocumentModel.loadContent fires this notification on success). A 5-minute
 * absolute fallback prevents the map from growing without bound in the face
 * of a renderer bug or premature renderer process crash.
 */
interface RecentlyDeletedEntry {
    addedAt: number;
    fallbackTimer: ReturnType<typeof setTimeout>;
}
const recentlyDeletedEntries = new Map<string, RecentlyDeletedEntry>();
const RECENTLY_DELETED_FALLBACK_MS = 5 * 60 * 1000;

/** Renderer crashes seen this run; logged so repeat crashes are distinguishable from a one-off. */
let rendererCrashCount = 0;

export function markRecentlyDeleted(filePath: string): void {
    // If already tracked, refresh the fallback timer.
    const existing = recentlyDeletedEntries.get(filePath);
    if (existing) {
        clearTimeout(existing.fallbackTimer);
    }
    const fallbackTimer = setTimeout(() => {
        recentlyDeletedEntries.delete(filePath);
    }, RECENTLY_DELETED_FALLBACK_MS);
    recentlyDeletedEntries.set(filePath, {
        addedAt: Date.now(),
        fallbackTimer,
    });
}

export function clearRecentlyDeleted(filePath: string): void {
    const entry = recentlyDeletedEntries.get(filePath);
    if (!entry) return;
    clearTimeout(entry.fallbackTimer);
    recentlyDeletedEntries.delete(filePath);
}

export function isRecentlyDeleted(filePath: string): boolean {
    return recentlyDeletedEntries.has(filePath);
}

/**
 * Backwards-compatible wrapper for callers that previously held a Set
 * reference (`recentlyDeletedFiles.has(...)`, `.add(...)`, `.delete(...)`).
 * New code should call the lifecycle helpers directly.
 */
export const recentlyDeletedFiles = {
    has: (filePath: string): boolean => isRecentlyDeleted(filePath),
    add: (filePath: string): void => markRecentlyDeleted(filePath),
    delete: (filePath: string): void => clearRecentlyDeleted(filePath),
};

// Store document services for each workspace
export const documentServices = new Map<string, ElectronDocumentService>();
// File-system services live in a separate module so the multi-project rail
// handlers can register/free them without importing this whole module.
import { fileSystemServices } from './serviceRegistry';

function resolveDocumentServiceForEvent(event: IpcMainEvent | IpcMainInvokeEvent, workspacePath?: string): ElectronDocumentService | null {
    const browserWindow = BrowserWindow.fromWebContents(event.sender);
    if (!browserWindow) {
        // console.log('[DocumentService] No browser window from event');
        return null;
    }
    const windowId = getWindowId(browserWindow);
    if (windowId === null) {
        // console.log('[DocumentService] No window ID');
        return null;
    }
    const state = windowStates.get(windowId);
    // Honor the project rail's active selection (issue #591). Reading the raw
    // primary `workspacePath` here leaked another project's tracker items when
    // the visible project differed from the window's startup project.
    // A request that names its project (#1822) is answered for that project,
    // whichever one the rail has marked active by now.
    const path = resolveDocumentServicePath(state, workspacePath);
    if (!path) {
        return null;
    }
    const service = documentServices.get(path);
    // console.log('[DocumentService] Resolved service for path:', path, '-> found:', !!service);
    return service ?? null;
}

let windowIdCounter = 0;
let windowPositionOffset = 0;
let untitledCounter = 0;
let focusOrderCounter = 0; // Counter for tracking focus order

// Export function to increment and get focus order counter
export function incrementFocusOrderCounter(): number {
    return ++focusOrderCounter;
}

// Track whether the app is in the process of quitting so we don't block window close
let isQuitting = false;
app.on('before-quit', () => {
    isQuitting = true;
});

/** True once `before-quit` has fired. Callers that create windows lazily
 *  (e.g. auto-opening a project to deliver a queued prompt) must check this. */
export function isAppQuitting(): boolean {
    return isQuitting;
}

// Get focused window or create new one
export function getFocusedOrNewWindow(): BrowserWindow {
    const focusedWindow = BrowserWindow.getFocusedWindow();
    if (focusedWindow) {
        return focusedWindow;
    }

    // If no focused window, create a new one
    return createWindow();
}

export interface CreateWindowOptions {
    /** Explicit project windows must not inherit another window's saved rail. */
    restorePreviousProjects?: boolean;
    /** Rail projects saved with this window by session restore. */
    restoredRail?: RestoredRail;
    /** Show the window without activating the app (no focus steal). */
    showInactive?: boolean;
    /**
     * This window is part of app launch: reveal it without activating and let
     * StartupActivation foreground the app once, at the end of startup.
     */
    startupReveal?: boolean;
    /** Among the startup windows, the one that should end up frontmost. */
    startupFrontmost?: boolean;
    /**
     * Create the empty window: project chrome with no project, showing the
     * start page until a project is bound to it. `workspacePath` is ignored.
     */
    empty?: boolean;
}

export function createWindow(
    isOpeningFile: boolean = false,
    isWorkspaceMode: boolean = false,
    workspacePath: string | null = null,
    savedBounds?: { x: number; y: number; width: number; height: number; isMaximized?: boolean },
    options?: CreateWindowOptions
): BrowserWindow {
    const startTime = Date.now();
    const isEmptyWindow = options?.empty === true;
    if (isEmptyWindow) {
        // The title bar style cannot change after construction, so the empty
        // window is built with project chrome from the start.
        isWorkspaceMode = true;
        workspacePath = null;
        isOpeningFile = false;
    }
    try {
        // console.log('[MAIN] Creating window at', new Date().toISOString());

        const iconPath = resolveWindowIconPath(app.getAppPath(), process.platform, app.isPackaged);

        let resolvedBounds;
        if (!savedBounds) {
            const cursorPoint = screen.getCursorScreenPoint();
            const display = screen.getDisplayNearestPoint(cursorPoint);
            resolvedBounds = cascadeWindowBounds(display.bounds, windowPositionOffset, {
                width: 1024,
                height: 768,
            });
            windowPositionOffset = (windowPositionOffset + WINDOW_CASCADE_OFFSET) % (WINDOW_CASCADE_OFFSET * 10);
        } else {
            const savedCenter = {
                x: Math.round(savedBounds.x + savedBounds.width / 2),
                y: Math.round(savedBounds.y + savedBounds.height / 2),
            };
            resolvedBounds = restoreVisibleWindowBounds(
                savedBounds,
                screen.getAllDisplays().map((display) => display.workArea),
                screen.getDisplayNearestPoint(savedCenter).workArea,
            );
        }
        const { x, y, width, height } = resolvedBounds;

        // The canvas colour behind the renderer, painted before any CSS parses.
        // Single source of truth in ThemeManager: it prefers the real --nim-bg
        // the renderer last reported (the only way an extension or file-based
        // theme's colour is knowable here) and falls back to the base themes.
        const backgroundColor = getBackgroundColor();

        const preloadPath = getPreloadPath();

        const windowOptions: Electron.BrowserWindowConstructorOptions = {
            width,
            height,
            x,
            y,
            title: isWorkspaceMode && workspacePath ? basename(workspacePath) : 'Nimbalyst',
            backgroundColor,
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: true,
                preload: preloadPath,
                // Issue #146: webSecurity enforces same-origin policy. We
                // previously disabled it so the renderer could load workspace
                // images via `<img src="file://...">`. Those four call sites
                // (ImageViewer, ImageDiffViewer, HistoryDialog,
                // AttachmentPreview) now go through the registered
                // `nim-asset://` scheme (see protocols/nimAssetProtocol.ts),
                // which is treated as same-origin by the renderer. Leaving
                // webSecurity at its default (true).
                webviewTag: false
            },
            show: false,
            ...titleBarOptionsForWindow({
                customTitleBar: isWorkspaceMode,
                platform: process.platform,
                overlayColors: getTitleBarColors(),
            }),
        };

        if (iconPath) {
            windowOptions.icon = nativeImage.createFromPath(iconPath);
        }

        const window = new BrowserWindow(windowOptions);
        if (isWorkspaceMode) {
            registerCustomTitleBarWindow(window);
            registerFullScreenChrome(window);
        }

        // Join the startup cohort before ready-to-show can fire, so launch
        // knows to wait for this window before foregrounding the app once.
        if (options?.startupReveal) {
            registerStartupWindow(window, { frontmost: options.startupFrontmost });
        }

        // Generate a unique window ID
        const windowId = ++windowIdCounter;
        const electronWindowId = window.id;
        // console.log('[MAIN] Created window with ID:', windowId, 'Electron ID:', window.id);

        // Store window and initial state
        windows.set(windowId, window);
        window.webContents.once('did-finish-load', () => applyUiScale(window));
        windowStates.set(windowId, {
            mode: isEmptyWindow ? 'empty' : isWorkspaceMode ? 'workspace' : 'document',
            filePath: null,
            workspacePath: isWorkspaceMode ? workspacePath : null,
            restorePreviousProjects: options?.restorePreviousProjects,
            restoredRail: options?.restoredRail,
            documentEdited: false
        });

        if (isWorkspaceMode && workspacePath) {
            bindWorkspaceToWindow(window, windowId, workspacePath);
        }
        windowFocusOrder.set(windowId, ++focusOrderCounter); // Track initial focus order

        // console.log('[MAIN] Window stored in maps. Mode:', isWorkspaceMode ? 'workspace' : 'document');
        // console.log('[MAIN] Windows Map now has:', windows.size, 'windows');
        // console.log('[MAIN] Window IDs in map:', [...windows.keys()]);

        // Increase max listeners to avoid warning (we have multiple event handlers)
        window.webContents.setMaxListeners(20);

        // Capture console messages from renderer for debugging and extension log capture
        // Always capture for extension logs, but only emit to IPC in dev mode
        window.webContents.on('console-message', (_event, level, message, line, sourceId) => {
            // Always send to extension log service for agent debugging
            ExtensionLogService.getInstance().addRendererLog(level, message, line, sourceId);

            // Only emit to main process file logging in dev mode
            if (process.env.NODE_ENV !== 'production') {
                const levelNames = ['verbose', 'info', 'warning', 'error'];
                const levelName = levelNames[level] || 'unknown';

                // Send to main process for file logging
                const timestamp = new Date().toISOString();
                const logData = {
                    timestamp,
                    level: levelName,
                    source: sourceId || 'renderer',
                    message: `${message} ${line ? `(line ${line})` : ''}`
                };

                // Emit to IPC for file logging
                ipcMain.emit('console-log', null, logData);
            }
        });

        // Handle window close with unsaved changes
        window.on('close', (event) => {
            const state = windowStates.get(windowId);
            if (shouldPromptOnClose({
                isQuitting,
                isInstallingUpdate: isInstallingUpdate(),
                documentEdited: state?.documentEdited,
            })) {
                event.preventDefault();
                // Send message to renderer to show custom dialog
                window.webContents.send('confirm-close-unsaved');
            }
        });

        // Store state for use in both 'close' and 'closed' handlers
        let savedState: WindowState | undefined;

        window.on('close', (event) => {
            console.info('[WindowLifecycle] Project close requested', {
                windowId: electronWindowId, managedWindowId: windowId, isQuitting,
                prevented: event.defaultPrevented, focused: window.isFocused(),
                visible: window.isVisible(), minimized: window.isMinimized(),
            });
            // The unsaved-changes prompt kept the window open. Unregistering it
            // now would drop its state while it stays on screen, and a second
            // close would no longer ask.
            if (event.defaultPrevented) return;
            finalizeClose();
        });

        const finalizeClose = () => {
            windowCloseFinalizers.delete(windowId);
            // Save workspace-specific window state before closing
            const state = windowStates.get(windowId);
            savedState = state; // Preserve for 'closed' handler

            if (state?.mode === 'workspace' && state.workspacePath) {
                const bounds = window.getBounds();
                const focusOrder = windowFocusOrder.get(windowId) || 0;
                const devToolsOpen = windowDevToolsState.get(windowId) || false;

                saveWorkspaceWindowState(state.workspacePath, {
                    mode: 'workspace',
                    workspacePath: state.workspacePath,
                    filePath: state.filePath ?? undefined,
                    bounds,
                    focusOrder,
                    devToolsOpen
                });

                // Save navigation history
                const navHistory = navigationHistoryService.saveNavigationState(windowId);
                if (navHistory) {
                    saveWorkspaceNavigationHistory(state.workspacePath, navHistory);
                }
            }

            // Remove from windowStates so saveSessionState() will skip this closing window
            windowStates.delete(windowId);

            // Save global session state (will not include this window since we removed it from windowStates)
            // This ensures closed windows are not restored on next launch
            // SKIP during quit/restart - the complete state was already saved in
            // before-quit; re-saving here as Electron tears the windows down would
            // persist a shrinking list ending at `{ windows: [] }`, so the next
            // launch would restore nothing (NIM-1518, same clobber as NIM-869)
            if (!shouldSaveSessionOnWindowClose({ isQuitting, isRestarting: false })) {
                console.log('[MAIN] Skipping session save during quit (session already saved)');
                return;
            }
            import('../index').then(({ isRestarting }) => {
                if (!shouldSaveSessionOnWindowClose({ isQuitting, isRestarting: isRestarting() })) {
                    console.log('[MAIN] Skipping session save during quit/restart (session already saved)');
                    return;
                }
                import('../session/SessionState').then(({ saveSessionState }) => {
                    saveSessionState();
                });
            });
        };
        windowCloseFinalizers.set(windowId, finalizeClose);

        window.on('closed', () => {
            windowCloseFinalizers.delete(windowId);
            // destroy() skips 'close', so the state may still be registered.
            const state = savedState ?? windowStates.get(windowId);
            windowStates.delete(windowId);
            windows.delete(windowId);
            console.info('[WindowLifecycle] Project closed', {
                windowId: electronWindowId, managedWindowId: windowId, isQuitting,
                mode: state?.mode,
                remainingProjectWindows: windows.size,
                remainingBrowserWindows: BrowserWindow.getAllWindows().length,
            });
            recoverAfterWindowClosed(state?.mode === 'empty' ? 'empty' : 'project');
            savingWindows.delete(windowId);
            windowFocusOrder.delete(windowId);
            windowDevToolsState.delete(windowId);
            stopFileWatcher(windowId);
            stopWorkspaceWatcher(windowId);

            // Clean up MCP workspace-to-window mapping
            import('../mcp/httpServer').then(({ unregisterWindow }) => {
                unregisterWindow(windowId);
            }).catch(err => {
                console.error('[MAIN] Error unregistering window from MCP:', err);
            });

            // Clean up navigation history for this window
            navigationHistoryService.removeWindow(windowId);

            // Clean up document/file-system services for any workspace this
            // window referenced (its primary path AND any rail-warm
            // additional paths). A path is freed only when no other window
            // still references it and no agent turn is unfinished — covers window-per-project overlap
            // and the multi-project rail.
            if (state?.mode === 'workspace') {
                const referencedPaths = new Set<string>();
                if (state.workspacePath) referencedPaths.add(state.workspacePath);
                state.additionalWorkspacePaths?.forEach((p) => referencedPaths.add(p));

                for (const path of referencedPaths) {
                    releaseWhenWorkspaceUnused(path, () => {
                        const docService = documentServices.get(path);
                        if (docService) {
                            docService.destroy();
                            documentServices.delete(path);
                            console.log('[MAIN] Destroyed DocumentService for workspace:', path);
                        }
                        const fileSystemService = fileSystemServices.get(path);
                        if (fileSystemService) {
                            fileSystemService.destroy();
                            fileSystemServices.delete(path);
                            clearFileSystemServiceFor(path);
                            console.log('[MAIN] Destroyed FileSystemService for workspace:', path);
                        }
                        try {
                            const mcpService = getMcpConfigService();
                            if (mcpService) {
                                mcpService.stopWatchingWorkspaceConfig(path);
                                console.log('[MAIN] Stopped watching MCP config for workspace:', path);
                            }
                        } catch (error) {
                            console.error('[MAIN] Error stopping MCP config watcher:', error);
                        }
                    });
                }
            }

            // Note: We do NOT save global session state here because this window has already
            // been removed from the windows Map. Session state is saved on app quit in main/index.ts
            // which captures all open windows at that moment.

            // Update menu to reflect window closure
            // This will be handled by the menu system
        });

        // Save session state when window is created
        setTimeout(() => requestSessionStateSave(), 1000);

        // Update menu when window gains/loses focus
        window.on('focus', () => {
            // Update focus order
            windowFocusOrder.set(windowId, ++focusOrderCounter);
            // This will be handled by the menu system
        });

        window.on('blur', () => {
            // This will be handled by the menu system
        });

        // Track dev tools state
        window.webContents.on('devtools-opened', () => {
            windowDevToolsState.set(windowId, true);
        });

        window.webContents.on('devtools-closed', () => {
            windowDevToolsState.set(windowId, false);
        });

        // Load the HTML file with error handling
        const loadContent = () => loadWindowRenderer(window, isEmptyWindow ? 'empty' : null);

        loadContent().catch(err => {
            console.error('[MAIN] Failed to load window content:', err);
            // Try to reload once
            setTimeout(() => {
                if (!window.isDestroyed()) {
                    loadContent().catch(err2 => {
                        console.error('[MAIN] Failed to reload window content:', err2);
                    });
                }
            }, 1000);
        });

        // Show window when ready
        window.once('ready-to-show', () => {
            // console.log('[MAIN] Window ready to show at', new Date().toISOString(), 'elapsed:', Date.now() - startTime, 'ms');
            revealReadyWindow(window, options, savedBounds);
        });

        // Handle renderer process crashes.
        //
        // Log the fields explicitly rather than relying on the crash reporter:
        // when a user files a crash report (issue #943) the reason/exitCode and
        // the memory footprint at the time are the whole diagnosis, and a
        // reloaded window loses the renderer's state forever.
        window.webContents.on('render-process-gone', (event, details) => {
            rendererCrashCount++;
            trackWindowProcessGone('main', details);
            const memory = process.memoryUsage();
            console.error(
                '[MAIN] Renderer process gone:',
                {
                    reason: details.reason,
                    exitCode: details.exitCode,
                    crashCountThisRun: rendererCrashCount,
                    uptimeSeconds: Math.round(process.uptime()),
                    mainRssMb: Math.round(memory.rss / 1024 / 1024),
                    mainHeapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
                    windowId: window.id,
                    url: window.webContents.getURL(),
                }
            );
            if (!window.isDestroyed()) {
                // Reload the window
                window.reload();
            }
        });

        // Handle unresponsive renderer
        window.webContents.on('unresponsive', createUnresponsiveHandler({
            message: 'The window is not responding',
            logLabel: '[MAIN]',
            getWindow: () => window,
            onUnresponsive: () => trackWindowUnresponsive('main'),
        }));

        // Handle responsive again
        window.webContents.on('responsive', () => {
            console.log('[MAIN] Window became responsive again');
        });

        // Handle context menu for spell check suggestions
        window.webContents.on('context-menu', (_event, params) => {
            const menuTemplate: Electron.MenuItemConstructorOptions[] = [];

            // Spell check suggestions
            if (params.misspelledWord) {
                if (params.dictionarySuggestions.length > 0) {
                    for (const suggestion of params.dictionarySuggestions) {
                        menuTemplate.push({
                            label: suggestion,
                            click: () => {
                                window.webContents.replaceMisspelling(suggestion);
                            }
                        });
                    }
                } else {
                    menuTemplate.push({
                        label: 'No suggestions',
                        enabled: false
                    });
                }

                menuTemplate.push({ type: 'separator' });

                menuTemplate.push({
                    label: 'Add to Dictionary',
                    click: () => {
                        window.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord);
                    }
                });

                menuTemplate.push({ type: 'separator' });
            }

            // Standard edit operations when there's editable content
            if (params.isEditable) {
                menuTemplate.push(
                    { label: 'Cut', role: 'cut', enabled: params.editFlags.canCut },
                    { label: 'Copy', role: 'copy', enabled: params.editFlags.canCopy },
                    { label: 'Paste', role: 'paste', enabled: params.editFlags.canPaste }
                );

                if (params.selectionText) {
                    menuTemplate.push(
                        { type: 'separator' },
                        { label: 'Select All', role: 'selectAll' }
                    );
                }
            } else if (params.selectionText) {
                // Non-editable but has selection - just show copy
                menuTemplate.push(
                    { label: 'Copy', role: 'copy' }
                );
            }

            // Only show menu if we have items
            if (menuTemplate.length > 0) {
                const menu = Menu.buildFromTemplate(menuTemplate);
                menu.popup({ window });
            }
        });

        // When the window is ready, send initial data
        window.webContents.once('did-finish-load', () => {
            // console.log('[MAIN] did-finish-load at', new Date().toISOString(), 'elapsed:', Date.now() - startTime, 'ms');

            // Mark "first usable" so deferred startup maintenance (transcript
            // backfill, etc.) is released only after the first window has
            // painted, never competing with the queries that load it. NIM-899.
            signalFirstWindowLoaded();

            // DO NOT send theme-change here - the window already got the theme via getThemeSync()
            // Sending it again causes a flash as React re-applies the same theme
            // Only send theme-change when user actually changes theme from menu

            // Don't send 'workspace-opened' to a project window - the renderer
            // already knows it's in workspace mode from the initial state, and
            // that event clears the tabs. The workspace watcher is started by
            // bindWorkspaceToWindow. A project window, and the empty window, never
            // get an untitled document.
            if (!isWorkspaceMode && !isOpeningFile) {
                // Create new untitled document
                untitledCounter++;
                const untitledName = untitledCounter === 1 ? 'Untitled' : `Untitled ${untitledCounter}`;
                setTimeout(() => {
                    window.webContents.send('new-untitled-document', { untitledName });
                }, 100);
            }
        });

        // console.log('[MAIN] Window created successfully at', new Date().toISOString(), 'elapsed:', Date.now() - startTime, 'ms');
        return window;

    } catch (error) {
        console.error('Error creating window:', error);
        throw error;
    }
}


/**
 * Load the renderer into a managed window. `mode` is the renderer's window
 * mode query (`empty` shows the start page); null loads the normal app, which
 * reads its project from `get-initial-state`.
 */
export function loadWindowRenderer(window: BrowserWindow, mode: 'empty' | null): Promise<void> {
    // Passed as a query param so the renderer applies the theme on first paint.
    const currentTheme = getTheme();
    const query: Record<string, string> = { theme: currentTheme, ...(mode ? { mode } : {}) };

    // Check for explicit renderer URL from environment (for Playwright tests)
    if (process.env.ELECTRON_RENDERER_URL) {
        const url = new URL(process.env.ELECTRON_RENDERER_URL);
        url.searchParams.delete('mode');
        for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
        return window.loadURL(url.toString());
    }
    if (process.env.NODE_ENV === 'development') {
        // Use VITE_PORT if set (for isolated dev mode), otherwise default to 5273
        const devPort = process.env.VITE_PORT || '5273';
        return window.loadURL(`http://localhost:${devPort}?${new URLSearchParams(query).toString()}`);
    }
    // Use loadFile which handles App Translocation properly.
    // Note: Due to code splitting, __dirname is out/main/chunks/, not out/main/
    // Use app.getAppPath() to reliably find the renderer
    const appPath = app.getAppPath();
    let htmlPath: string;
    if (app.isPackaged) {
        // Packaged: app.asar contains out/ at root
        htmlPath = join(appPath, 'out/renderer/index.html');
    } else if (appPath.includes('/out/main') || appPath.includes('\\out\\main')) {
        // Playwright running built output: appPath is out/main
        htmlPath = join(appPath, '../renderer/index.html');
    } else {
        // Fallback for other built scenarios
        htmlPath = join(appPath, 'out/renderer/index.html');
    }
    return window.loadFile(htmlPath, { query });
}

export interface BindWorkspaceOptions {
    /**
     * The window already shows a renderer (the start page). Keep its bounds,
     * apply the project's devtools state, reload the renderer into the
     * project, and tell the menu and session save. createWindow passes none of
     * this: its window was created with the bounds and has not loaded yet.
     */
    adopt?: boolean;
}

/**
 * Everything that makes a window a project window, for both a new window
 * (createWindow) and the empty window when a project is chosen from it. One
 * routine so the two cannot drift.
 */
export function bindWorkspaceToWindow(
    window: BrowserWindow,
    windowId: number,
    workspacePath: string,
    options: BindWorkspaceOptions = {},
): void {
    const state = windowStates.get(windowId);
    if (!state) throw new Error(`bindWorkspaceToWindow: no state for window ${windowId}`);
    state.mode = 'workspace';
    state.workspacePath = workspacePath;
    state.activeWorkspacePath = undefined;
    state.filePath = null;
    if (options.adopt) {
        // The user chose this one project; a restored rail must not replace it.
        state.restorePreviousProjects = false;
        state.restoredRail = undefined;
        if (!window.isDestroyed()) window.setTitle(basename(workspacePath));
    }

    // Issue #146: register the workspace path with the nim-asset protocol
    // so the renderer can render workspace images via `nim-asset://`. This
    // happens before the renderer mounts, so the allowlist is ready when
    // image components first render.
    addNimAssetRoot(workspacePath);
    registerProjectAttachmentAssetRoots(workspacePath);
    addNimPreviewWorkspaceRoot(workspacePath);
    scheduleAttachmentStagingCleanup(workspacePath);

    if (!documentServices.has(workspacePath)) {
        const docService = new ElectronDocumentService(workspacePath);
        documentServices.set(workspacePath, docService);
        setupDocumentServiceHandlers(resolveDocumentServiceForEvent);
    }
    if (!fileSystemServices.has(workspacePath)) {
        const fileSystemService = new ElectronFileSystemService(workspacePath);
        fileSystemServices.set(workspacePath, fileSystemService);
        // Set the file system service globally for the runtime
        setFileSystemService(fileSystemService);
        // Also register it in the per-path runtime registry so AI
        // tool dispatch in inactive rail projects can resolve the
        // correct workspace's service without falling back to the
        // global (see fileTools.resolveFileSystemServiceForCall).
        setFileSystemServiceFor(workspacePath, fileSystemService);
    }

    // Track workspace feature first use
    const featureTracking = FeatureTrackingService.getInstance();
    if (featureTracking.isFirstUse('workspace')) {
        const daysSinceInstall = featureTracking.getDaysSinceInstall();
        AnalyticsService.getInstance().sendEvent('feature_first_use', {
            feature: 'workspace',
            daysSinceInstall,
        });
    }

    // Restore navigation history for this workspace
    const navHistory = getWorkspaceNavigationHistory(workspacePath);
    if (navHistory) {
        navigationHistoryService.restoreNavigationState(windowId, navHistory);
    }

    // Watch the workspace directory once the project renderer has loaded. For
    // the empty window that is the load started below, not the start page's.
    window.webContents.once('did-finish-load', () => {
        setTimeout(() => {
            if (!window.isDestroyed()) startWorkspaceWatcher(window, workspacePath);
        }, 100);
    });

    setTimeout(() => {
        // Start watching workspace MCP config after the open returns.
        try {
            getMcpConfigService()?.startWatchingWorkspaceConfig(workspacePath);
        } catch (error) {
            // Opening the workspace must continue.
            console.error('[MCP] Failed to start watching workspace config:', error);
        }
        // Team match, tracker sync, local numbers, tracker schema: installed at
        // startup (workspaceBackgroundInit.ts), idempotent per workspace.
        runWorkspaceBackgroundInit(workspacePath);
    }, 0);

    if (!options.adopt) return;

    // The window keeps its position and size: the user is looking at it, and
    // jumping to where this project was last open would move it out from under
    // them. Moving or closing it saves these bounds for the project as usual.
    const savedState = getWorkspaceWindowState(workspacePath);
    if (savedState?.devToolsOpen) {
        window.webContents.once('did-finish-load', () => {
            if (!window.isDestroyed()) window.webContents.openDevTools();
        });
    }

    loadWindowRenderer(window, null).catch((error) => {
        console.error('[MAIN] Failed to load project into the empty window:', error);
    });
    notifyWorkspaceBoundToWindow(window, workspacePath);
}

// Find window by file path
export function findWindowByFilePath(filePath: string): BrowserWindow | null {
    for (const [windowId, window] of windows) {
        const state = windowStates.get(windowId);
        if (state?.filePath === filePath) {
            return window;
        }
    }
    return null;
}

/**
 * Find window by workspace path (stable identifier)
 *
 * IMPORTANT: This is the preferred way to route to windows for async/deferred operations
 * (like notifications, sounds, etc.) because workspace paths are STABLE identifiers,
 * while Electron window IDs are TRANSIENT and change when windows close/reopen.
 *
 * Routing Strategy:
 * - Use workspacePath for: OS notifications, sound notifications, any deferred routing
 * - Use event.sender for: Immediate IPC responses during the same call
 * - Window IDs should only be used as a fallback when workspace path is unavailable
 *
 * This function is worktree-aware: if the given path is a worktree path, it will also
 * check for windows registered under the parent project path, and vice versa.
 *
 * @param workspacePath The absolute path to the workspace directory
 * @returns The BrowserWindow for that workspace, or null if not found
 */
export function findWindowByWorkspace(workspacePath: string): BrowserWindow | null {
    return findWorkspaceWindowMatch(workspacePath)?.window ?? null;
}

/** A window that can host the workspace, plus how it currently relates to it. */
export interface WorkspaceWindowMatchResult extends WorkspaceWindowMatch {
    window: BrowserWindow;
}

/**
 * Same lookup as `findWindowByWorkspace`, but it also reports whether the
 * matched window is *showing* the workspace. Callers that reuse a window need
 * that: a window keeps referencing every rail project, so the window that has
 * Project-A may be displaying Project-B, and focusing it changes nothing on
 * screen (https://github.com/nimbalyst/nimbalyst/issues/1427).
 */
export function findWorkspaceWindowMatch(workspacePath: string): WorkspaceWindowMatchResult | null {
    const candidates: WorkspaceWindowCandidate[] = [];
    for (const [windowId] of windows) {
        const state = windowStates.get(windowId);
        if (!state || state.mode === 'empty') continue;
        candidates.push({
            windowId,
            workspacePath: state.workspacePath,
            activeWorkspacePath: state.activeWorkspacePath,
            additionalWorkspacePaths: state.additionalWorkspacePaths,
        });
    }

    // resolveProjectPathCandidates lets the match see through a symlinked or
    // case-variant spelling, so a window opened as `~/dev/x` is still found when
    // a worktree resolves the request to `~/Dev/x` (#1551).
    const match = matchWorkspaceWindow(candidates, workspacePath, {
        isWorktreePath,
        resolveProjectPath,
        resolveProjectPathCandidates,
    });
    if (!match) return null;

    const window = windows.get(match.windowId);
    if (!window) return null;
    return { ...match, window };
}

/**
 * Find the most recently focused workspace window.
 * Uses the windowFocusOrder map to determine which workspace window
 * was focused most recently. Falls back to BrowserWindow.getFocusedWindow()
 * if it's a workspace window.
 */
export function getMostRecentlyFocusedWorkspaceWindow(): BrowserWindow | null {
    let bestWindowId: number | null = null;
    let bestFocusOrder = -1;

    for (const [windowId, state] of windowStates) {
        if (state?.mode === 'workspace' || state?.mode === 'agentic-coding') {
            const focusOrder = windowFocusOrder.get(windowId) || 0;
            if (focusOrder > bestFocusOrder) {
                bestFocusOrder = focusOrder;
                bestWindowId = windowId;
            }
        }
    }

    if (bestWindowId !== null) {
        const win = windows.get(bestWindowId);
        if (win && !win.isDestroyed()) {
            return win;
        }
    }

    return null;
}

// Find custom window ID from BrowserWindow
export function getWindowId(browserWindow: BrowserWindow): number | null {
    return getWindowIdForWindow(browserWindow);
}

// IPC handler to check if a window is focused
safeHandle('window:is-focused', (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    return window ? window.isFocused() : false;
});

// IPC handler to force focus a window (for testing)
safeHandle('window:force-focus', (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window) {
        window.focus();
        return true;
    }
    return false;
});

// Handle close-window responses from renderer's custom dialog. The renderer
// sends `close-window-save` only after every dirty tab saved, so both end the
// window the same way.
function closeConfirmedWindow(window: BrowserWindow | null): void {
    if (!window || window.isDestroyed()) return;
    const windowId = getWindowId(window);
    if (windowId !== null) windowCloseFinalizers.get(windowId)?.();
    window.destroy();
}

safeOn('close-window-save', (event) => {
    closeConfirmedWindow(BrowserWindow.fromWebContents(event.sender));
});

safeOn('close-window-discard', (event) => {
    closeConfirmedWindow(BrowserWindow.fromWebContents(event.sender));
});
