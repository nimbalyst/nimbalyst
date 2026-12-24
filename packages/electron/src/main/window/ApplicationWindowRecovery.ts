import { app, BrowserWindow } from 'electron';
import { getProjectWindows } from './windowState';
import { logger } from '../utils/logger';
import { isStartupActivationPending } from './StartupActivation';

interface RecoveryDependencies {
    isQuitting(): boolean;
    getPreferredProjectWindow(): BrowserWindow | null;
    /** The window showing the start page, if one is open. */
    getEmptyWindow(): BrowserWindow | null;
    /** Open (or focus) the start page window. */
    createEmptyWindow(options?: { revealInactive?: boolean }): BrowserWindow;
    isMenuBarIslandWindow?(window: BrowserWindow): boolean;
    isMenuBarIslandVisible?(): boolean;
    isMenuBarIslandInteracting?(): boolean;
    temporarilyHideMenuBarIsland?(durationMs?: number): boolean;
    isTrayPanelWindow?(window: BrowserWindow): boolean;
    isTrayPanelVisible?(): boolean;
    hideTrayPanelWindow?(): void;
}

let dependencies: RecoveryDependencies | null = null;
let pendingRecovery: ReturnType<typeof setImmediate> | null = null;
let pendingDismissal: ReturnType<typeof setImmediate> | null = null;
let cmdTabTimer: ReturnType<typeof setTimeout> | null = null;
let refocusTimer: ReturnType<typeof setTimeout> | null = null;
let lastRestoreAt = 0;
// Only macOS emits the active/resign events, so elsewhere this stays true.
let appActive = true;
// Bumped whenever focus or activation state changes, so an async hidden-probe
// result that resolves after the user moved on can tell it is stale.
let focusGeneration = 0;
// The window an in-flight probe would foreground; its own focus events are not "the user moved on".
let probeTarget: BrowserWindow | null = null;
// Same for a scheduled 30 ms refocus: the target's own focus event must not cancel it.
let refocusTarget: BrowserWindow | null = null;
// What the most recent managed-window close was. When the user closed the
// start page, nothing reopens it: a later window-all-closed (for example the
// About window closing) quits on Windows and Linux instead.
let lastClosedKind: 'project' | 'empty' | null = null;

function probeWindowHidden(win: BrowserWindow, timeoutMs = 180): Promise<boolean> {
    return new Promise((resolve) => {
        if (!win || win.isDestroyed()) return resolve(false);
        if (win.isMinimized() || (typeof win.isVisible === 'function' && !win.isVisible())) {
            return resolve(true);
        }
        if (!win.webContents || typeof win.webContents.executeJavaScript !== 'function') {
            return resolve(false);
        }
        let settled = false;
        const done = (value: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        // Default to false on renderer jank/timeout so we never trigger spurious Space switches.
        const timer = setTimeout(() => done(false), timeoutMs);
        timer.unref?.();
        try {
            win.webContents.executeJavaScript('document.visibilityState', true).then(
                (state) => done(state === 'hidden'),
                () => done(false),
            );
        } catch {
            done(false);
        }
    });
}

/** Known without asking the renderer: these need a Space switch to come forward. */
function targetNeedsSpaceSwitch(win: BrowserWindow): boolean {
    return (
        win.isMinimized() ||
        (typeof win.isVisible === 'function' && !win.isVisible()) ||
        (typeof win.isFullScreen === 'function' && win.isFullScreen())
    );
}

/** True when the focused window is absent, the target, or our own island/tray chrome. */
function focusAllowsForeground(target: BrowserWindow): boolean {
    const focused = typeof BrowserWindow.getFocusedWindow === 'function' ? BrowserWindow.getFocusedWindow() : null;
    if (!focused || focused === target) return true;
    return (dependencies?.isMenuBarIslandWindow?.(focused) ?? false) || (dependencies?.isTrayPanelWindow?.(focused) ?? false);
}

/** A probe result may act only if nothing about activation or focus changed since it started. */
function probeStillCurrent(generation: number, target: BrowserWindow): boolean {
    return (
        generation === focusGeneration &&
        appActive &&
        !target.isDestroyed() &&
        focusAllowsForeground(target)
    );
}

/**
 * Runs `run` after the island has had time to hide, unless the user moved on in
 * the meantime (another window gained focus, the app resigned, a new activation).
 */
function scheduleRefocus(target: BrowserWindow, run: () => void): void {
    if (refocusTimer) clearTimeout(refocusTimer);
    const generation = focusGeneration;
    refocusTarget = target;
    refocusTimer = setTimeout(() => {
        refocusTimer = null;
        refocusTarget = null;
        if (!probeStillCurrent(generation, target)) return;
        run();
    }, 30);
    refocusTimer.unref?.();
}

function focusTargetAcrossSpaces(target: BrowserWindow): void {
    if (process.platform !== 'darwin' || !target || target.isDestroyed()) return;
    if (dependencies?.isTrayPanelVisible?.()) {
        try {
            dependencies.hideTrayPanelWindow?.();
        } catch {
            // Ignore.
        }
    }
    const hidIsland = dependencies?.temporarilyHideMenuBarIsland?.(950) ?? false;
    const focusNow = () => {
        if (!appActive || target.isDestroyed()) return;
        if (target.isMinimized()) target.restore();
        target.show();
        target.focus();
        try {
            app.focus({ steal: true });
        } catch {
            // Ignore.
        }
    };
    if (hidIsland) {
        scheduleRefocus(target, focusNow);
    } else {
        focusNow();
    }
}

/** The project window the user last worked in, else any survivor. Hidden windows count. */
export function getRestorableProjectWindow(): BrowserWindow | null {
    const preferred = dependencies?.getPreferredProjectWindow() ?? null;
    const projects = getProjectWindows();
    return (preferred && projects.includes(preferred) ? preferred : projects[0]) ?? null;
}

/** #1609: auxiliary render/preview windows must never count as app windows. */
export function restoreApplicationWindow(): void {
    if (!dependencies) throw new Error('Application window recovery has not been initialized');
    if (dependencies.isQuitting() || !app.isReady() || isStartupActivationPending()) return;

    const target = getRestorableProjectWindow() ?? dependencies.getEmptyWindow();
    if (target && !target.isDestroyed()) {
        logger.main.info('[WindowLifecycle] Restoring app window', { windowId: target.id });
        lastRestoreAt = Date.now();
        focusGeneration++;
        // Read before restore(), which clears the minimized state.
        const needsSwitch = process.platform === 'darwin' && targetNeedsSpaceSwitch(target);
        if (target.isMinimized()) target.restore();
        if (process.platform === 'darwin') {
            if (dependencies.isTrayPanelVisible?.()) {
                try {
                    dependencies.hideTrayPanelWindow?.();
                } catch {
                    // Ignore.
                }
            }
            if (needsSwitch) {
                const hidIsland = dependencies.temporarilyHideMenuBarIsland?.(950) ?? false;
                target.show();
                target.focus();
                if (hidIsland) {
                    scheduleRefocus(target, () => {
                        target.show();
                        target.focus();
                        try {
                            app.focus({ steal: true });
                        } catch {
                            // Ignore.
                        }
                    });
                }
            } else {
                // Same as before the island/Space handling: no island hide, no extra refocus.
                target.show();
                target.focus();
                // A window on another Space can look visible here; only the renderer knows it is hidden.
                const generation = focusGeneration;
                probeTarget = target;
                void probeWindowHidden(target, 180).then((hidden) => {
                    if (probeTarget === target) probeTarget = null;
                    if (!hidden || !probeStillCurrent(generation, target)) return;
                    focusTargetAcrossSpaces(target);
                });
            }
        } else {
            target.show();
            target.focus();
        }
    } else {
        logger.main.info('[WindowLifecycle] No app window remains; opening the start page');
        // Creation owns ready-to-show. Do not reveal an unpainted window here.
        dependencies.createEmptyWindow();
    }
}

/**
 * Called after a managed window is removed, even if a hidden helper survives.
 * `kind` says whether the window that closed was a project window or the
 * empty window (the start page).
 */
export function recoverAfterWindowClosed(kind: 'project' | 'empty'): void {
    lastClosedKind = kind;
    if (kind === 'empty') {
        quitAfterEmptyWindowDismissed();
        return;
    }
    if (!dependencies || dependencies.isQuitting() || pendingRecovery) return;
    // Let all closed listeners finish and any synchronous replacement register.
    pendingRecovery = setImmediate(() => {
        pendingRecovery = null;
        if (!dependencies || dependencies.isQuitting() || !app.isReady()) return;
        if (getProjectWindows().length > 0) return;
        const emptyWindow = dependencies.getEmptyWindow();
        if (emptyWindow && !emptyWindow.isDestroyed()) return;
        // Decided here rather than in window-all-closed, which a hidden helper
        // window can keep from ever firing.
        if (lastClosedKind === 'empty') return;
        if (isStartupActivationPending()) return;
        logger.main.info('[WindowLifecycle] Last project window closed; opening the start page', { appActive });
        // A window that closed while the user was in another app must not pull them back.
        dependencies.createEmptyWindow({ revealInactive: !appActive });
    });
}

/**
 * #1189: the user closed the start page. On Windows and Linux, quit once no
 * project window and no visible window remain. A hidden helper (the capture
 * window) keeps window-all-closed from firing, so this cannot wait for it.
 * While a visible window such as About stays open the app keeps running, and
 * window-all-closed sees `lastClosedKind` when that window closes. macOS never
 * quits on a window close.
 */
function quitAfterEmptyWindowDismissed(): void {
    if (process.platform === 'darwin') return;
    if (!dependencies || dependencies.isQuitting() || pendingDismissal) return;
    pendingDismissal = setImmediate(() => {
        pendingDismissal = null;
        if (!dependencies || dependencies.isQuitting() || !app.isReady()) return;
        if (getProjectWindows().length > 0) return;
        const emptyWindow = dependencies.getEmptyWindow();
        if (emptyWindow && !emptyWindow.isDestroyed()) return;
        const visible = BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w.isVisible());
        if (visible) {
            logger.main.info('[WindowLifecycle] Start page closed; another window is visible, staying open');
            return;
        }
        logger.main.info('[WindowLifecycle] Start page closed with no visible window left; quitting');
        app.quit();
    });
}

/** Wired from index to avoid importing its startup graph through tray/window code. */
export function initializeApplicationWindowRecovery(deps: RecoveryDependencies): () => void {
    if (dependencies) throw new Error('Application window recovery is already initialized');
    dependencies = deps;
    const onActivate = () => restoreApplicationWindow();
    const onAllClosed = () => {
        logger.main.info('All windows closed');
        if (deps.isQuitting()) {
            app.quit();
            return;
        }
        if (lastClosedKind === 'empty') {
            // The user dismissed the start page and then closed the last other
            // window; nothing reopens it.
            logger.main.info('[WindowLifecycle] Start page was closed by the user; not reopening it');
            if (process.platform !== 'darwin') app.quit();
            return;
        }
        recoverAfterWindowClosed('project');
    };
    const onBecomeActive = () => {
        appActive = true;
        focusGeneration++;
        if (process.platform !== 'darwin') return;
        if (Date.now() - lastRestoreAt < 900) return;
        if (cmdTabTimer) clearTimeout(cmdTabTimer);
        cmdTabTimer = setTimeout(async () => {
            cmdTabTimer = null;
            const generation = focusGeneration;
            if (!appActive || !dependencies || dependencies.isQuitting() || !app.isReady() || isStartupActivationPending()) return;
            if (Date.now() - lastRestoreAt < 900) return;
            if (dependencies.isMenuBarIslandInteracting?.() || dependencies.isTrayPanelVisible?.()) return;
            const islandVisible = dependencies.isMenuBarIslandVisible?.() ?? false;
            if (!islandVisible) return;
            const target = getRestorableProjectWindow() ?? dependencies.getEmptyWindow();
            if (!target || target.isDestroyed()) return;
            const focused = typeof BrowserWindow.getFocusedWindow === 'function'
                ? BrowserWindow.getFocusedWindow()
                : null;
            const isIsland = !!focused && (dependencies.isMenuBarIslandWindow?.(focused) ?? false);
            const isTray = !!focused && (dependencies.isTrayPanelWindow?.(focused) ?? false);
            if (focused && focused !== target && !isIsland && !isTray) return;
            let needsSwitch =
                !focused ||
                isIsland ||
                isTray ||
                target.isMinimized() ||
                (typeof target.isVisible === 'function' && !target.isVisible());
            if (!needsSwitch) {
                probeTarget = target;
                try {
                    needsSwitch = await probeWindowHidden(target, 180);
                } finally {
                    if (probeTarget === target) probeTarget = null;
                }
                // The user may have focused another window or left the app while the renderer answered.
                if (!probeStillCurrent(generation, target)) return;
            }
            if (!needsSwitch || !appActive || target.isDestroyed()) return;
            logger.main.info('[WindowLifecycle] Foregrounding window across Spaces on activation', {
                windowId: target.id,
                hadFocus: !!focused,
                islandVisible,
            });
            focusTargetAcrossSpaces(target);
        }, 120);
        cmdTabTimer.unref?.();
    };
    const onBrowserWindowFocus = (_event: unknown, win?: BrowserWindow) => {
        if (win && (win === probeTarget || win === refocusTarget)) return;
        focusGeneration++;
    };
    const onResignActive = () => {
        appActive = false;
        focusGeneration++;
        if (cmdTabTimer) {
            clearTimeout(cmdTabTimer);
            cmdTabTimer = null;
        }
        if (refocusTimer) {
            clearTimeout(refocusTimer);
            refocusTimer = null;
            refocusTarget = null;
        }
    };
    app.on('activate', onActivate);
    app.on('window-all-closed', onAllClosed);
    app.on('did-become-active', onBecomeActive);
    app.on('did-resign-active', onResignActive);
    app.on('browser-window-focus', onBrowserWindowFocus);
    return () => {
        app.removeListener('activate', onActivate);
        app.removeListener('window-all-closed', onAllClosed);
        app.removeListener('did-become-active', onBecomeActive);
        app.removeListener('did-resign-active', onResignActive);
        app.removeListener('browser-window-focus', onBrowserWindowFocus);
        if (pendingRecovery) clearImmediate(pendingRecovery);
        pendingRecovery = null;
        if (pendingDismissal) clearImmediate(pendingDismissal);
        pendingDismissal = null;
        if (cmdTabTimer) clearTimeout(cmdTabTimer);
        cmdTabTimer = null;
        if (refocusTimer) clearTimeout(refocusTimer);
        refocusTimer = null;
        refocusTarget = null;
        lastRestoreAt = 0;
        focusGeneration = 0;
        probeTarget = null;
        lastClosedKind = null;
        dependencies = null;
        appActive = true;
    };
}
