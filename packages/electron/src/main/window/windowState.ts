import type { BrowserWindow } from 'electron';
import { isAbsolute, relative, resolve as resolvePath, sep } from 'path';
import type { WindowState } from '../types';
import { getAttachedFolders } from '../utils/store';

// Shared window maps used across main-process modules.
// Keeping these in a lightweight module avoids importing WindowManager
// (and its transitive startup dependencies) where only map access is needed.
export const windows = new Map<number, BrowserWindow>();
export const windowStates = new Map<number, WindowState>();

/** Keep display order separate from service registration and active selection. */
export function getWindowProjectPaths(state: WindowState): string[] {
    const registered = new Set([state.workspacePath, ...(state.additionalWorkspacePaths ?? [])]
        .filter((path): path is string => typeof path === 'string' && path.length > 0));
    return [...new Set([...(state.projectRailOrder ?? []), ...registered])]
        .filter(path => registered.has(path));
}

/**
 * The rail a renderer boots with. A window restored from the session state
 * knows only its primary project until the renderer re-registers the others,
 * so until then the rail saved at last close is served instead.
 */
export function getInitialRailState(state: WindowState, primaryPath: string): {
    openProjectPaths: string[];
    activeWorkspacePath: string;
} {
    const liveProjectPaths = getWindowProjectPaths(state);
    const restoredRail = liveProjectPaths.length <= 1 ? state.restoredRail : undefined;
    const openProjectPaths = restoredRail?.projectPaths ?? liveProjectPaths;
    const candidate = restoredRail ? restoredRail.activeWorkspacePath : state.activeWorkspacePath;
    return {
        openProjectPaths,
        activeWorkspacePath: candidate && openProjectPaths.includes(candidate) ? candidate : primaryPath,
    };
}

/**
 * Workspace/document windows registered by WindowManager, including hidden
 * ones. The empty window (the start page) is not a project window.
 */
export function getProjectWindows(): BrowserWindow[] {
    const result: BrowserWindow[] = [];
    for (const [windowId, window] of windows) {
        if (window.isDestroyed()) continue;
        if (windowStates.get(windowId)?.mode === 'empty') continue;
        result.push(window);
    }
    return result;
}

/** The window showing the start page, if one is open. There is at most one. */
export function getEmptyWindow(): BrowserWindow | null {
    for (const [windowId, state] of windowStates) {
        if (state.mode !== 'empty') continue;
        const window = windows.get(windowId);
        if (window && !window.isDestroyed()) return window;
    }
    return null;
}

type WorkspaceBackgroundInit = (workspacePath: string) => void;
let workspaceBackgroundInit: WorkspaceBackgroundInit | null = null;

/** Installed once at startup (workspaceBackgroundInit.ts). */
export function setWorkspaceBackgroundInit(init: WorkspaceBackgroundInit | null): void {
    workspaceBackgroundInit = init;
}

/** Team match, tracker sync and schema work for a project just bound to a window. */
export function runWorkspaceBackgroundInit(workspacePath: string): void {
    workspaceBackgroundInit?.(workspacePath);
}

let sessionStateSaver: (() => unknown) | null = null;

/** Registered by SessionState, which imports WindowManager; avoids a lazy import cycle. */
export function setSessionStateSaver(saver: (() => unknown) | null): void {
    sessionStateSaver = saver;
}

/** Save the window session now (no-op until SessionState has loaded). */
export function requestSessionStateSave(): void {
    void sessionStateSaver?.();
}

type WorkspaceBoundListener = (window: BrowserWindow, workspacePath: string) => void;
const workspaceBoundListeners = new Set<WorkspaceBoundListener>();

/**
 * Runs after an existing window (the empty window) is bound to a project. The
 * menu and session save subscribe here so this module does not import them.
 */
export function onWorkspaceBoundToWindow(listener: WorkspaceBoundListener): () => void {
    workspaceBoundListeners.add(listener);
    return () => workspaceBoundListeners.delete(listener);
}

export function notifyWorkspaceBoundToWindow(window: BrowserWindow, workspacePath: string): void {
    for (const listener of workspaceBoundListeners) {
        try {
            listener(window, workspacePath);
        } catch (error) {
            console.error('[WindowState] workspace-bound listener failed:', error);
        }
    }
}

/**
 * The visible workspace path for a window. Falls back to the create-time
 * `workspacePath` when the rail is off.
 */
export function resolveActiveWorkspacePath(state: WindowState | undefined): string | null {
    if (!state) return null;
    return state.activeWorkspacePath ?? state.workspacePath;
}

/**
 * Reverse-lookup a window's id from the shared map. Single-sources the scan so
 * callers that only need "which window is this?" don't each reimplement it
 * (and don't have to import WindowManager to get it).
 */
export function getWindowIdForWindow(browserWindow: BrowserWindow | null | undefined): number | null {
    if (!browserWindow) return null;
    for (const [windowId, candidate] of windows) {
        if (candidate === browserWindow) {
            return windowId;
        }
    }
    return null;
}

/**
 * Record the renderer's "has unsaved changes" flag on the window's state, so
 * the close handler in WindowManager can ask before the window closes.
 */
export function setWindowDocumentEdited(browserWindow: BrowserWindow | null | undefined, edited: boolean): void {
    const windowId = getWindowIdForWindow(browserWindow);
    if (windowId === null) return;
    const state = windowStates.get(windowId);
    if (state) state.documentEdited = edited;
}

let installingUpdate = false;

/**
 * Set by the auto-updater just before quit-and-install. That path removes the
 * `before-quit` listeners, so WindowManager's `isQuitting` never turns true,
 * and the unsaved-changes prompt must not hold the install back.
 * `setRestarting` in index.ts is not enough: the updater sets it inside a try
 * block that can throw first, and this module must not import index.ts.
 */
export function markInstallingUpdate(): void {
    installingUpdate = true;
}

export function isInstallingUpdate(): boolean {
    return installingUpdate;
}

/**
 * Decision for the window `close` handler: ask about unsaved changes only for
 * a close the user started, never while the app quits or installs an update.
 */
export function shouldPromptOnClose(opts: {
    isQuitting: boolean;
    isInstallingUpdate: boolean;
    documentEdited: boolean | undefined;
}): boolean {
    return !opts.isQuitting && !opts.isInstallingUpdate && opts.documentEdited === true;
}

/**
 * Resolve the visible workspace path for a window id, honoring the project
 * rail's active selection. Returns the active rail project when set, falling
 * back to the window's primary/startup path, or `undefined` when the window
 * id is unknown.
 *
 * Use this (not a raw `windowStates.get(id)?.workspacePath` read) anywhere a
 * main-process handler must act on "the project the user is currently looking
 * at" — e.g. creating an AI session for an extension prompt. Reading the raw
 * primary path silently routes the action to the startup project in
 * Multi-Project mode (issue #544).
 */
export function resolveActiveWorkspacePathForWindowId(windowId: number | null | undefined): string | undefined {
    if (windowId === null || windowId === undefined) return undefined;
    return resolveActiveWorkspacePath(windowStates.get(windowId)) ?? undefined;
}

/**
 * Resolve the workspace path whose DocumentService should serve an IPC
 * request for this window. Honors the project rail's active selection so a
 * tracker / document query reads the project the user is currently looking
 * at, not the window's startup primary.
 *
 * Returns null for windows that should not have document-service access
 * (wrong mode, or no workspace at all). Single-sources the path logic for
 * both the WindowManager and MultiProjectRailHandlers resolvers so they
 * can't diverge again (issue #591: WindowManager's resolver read the raw
 * `workspacePath`, leaking another project's tracker items in the rail).
 *
 * When the request names its own project (`requestedPath`), answer for that
 * project, not the active one (#1822). The rail tells main about a project
 * switch without waiting, so a request for project A can arrive while main
 * already marks B active. A named project is accepted only if this window has
 * it open (its primary project or a rail project). Otherwise the result is
 * null, so main never answers with some other project's data.
 */
export function resolveDocumentServicePath(
    state: WindowState | undefined,
    requestedPath?: string | null,
): string | null {
    if (!state) return null;
    if (state.mode !== 'workspace' && state.mode !== 'agentic-coding') return null;
    if (requestedPath) {
        return getWindowProjectPaths(state).includes(requestedPath) ? requestedPath : null;
    }
    return resolveActiveWorkspacePath(state);
}

/**
 * The project a window-scoped request acts on, for any window mode. A request
 * that names its project gets that project when this window has it in its
 * rail, and null otherwise. A request that names nothing gets the active
 * project. Reading the raw `workspacePath` instead routes the request to the
 * window's first rail project while the user is looking at another one.
 */
export function resolveRequestWorkspacePath(
    state: WindowState | undefined,
    requestedPath?: string | null,
): string | null {
    if (!state) return null;
    if (requestedPath) {
        return getWindowProjectPaths(state).includes(requestedPath) ? requestedPath : null;
    }
    return resolveActiveWorkspacePath(state);
}

/**
 * The window that schedules a project's background work (automations), so a
 * project open in several windows runs it once. The window the project is
 * primary in wins; otherwise the lowest window id that has it in its rail.
 */
function schedulingOwnerWindowId(projectPath: string): number | null {
    let railOwner: number | null = null;
    for (const [id, state] of [...windowStates].sort(([a], [b]) => a - b)) {
        if (state.workspacePath === projectPath) return id;
        if (railOwner === null && state.additionalWorkspacePaths?.includes(projectPath)) railOwner = id;
    }
    return railOwner;
}

/**
 * The projects open in this window whose background work this window runs
 * (#1299). Every open project is listed by exactly one window.
 */
export function listScheduledProjectPaths(windowId: number | null | undefined): string[] {
    if (windowId === null || windowId === undefined) return [];
    const state = windowStates.get(windowId);
    if (!state) return [];
    return getWindowProjectPaths(state).filter(path => schedulingOwnerWindowId(path) === windowId);
}

/**
 * The rail project of this window that contains `filePath`, deepest root
 * first, or null when none does. Used where an action follows the file (save
 * refresh, recent files) rather than whichever project is on screen.
 */
export function resolveProjectForFile(state: WindowState | undefined, filePath: string): string | null {
    if (!state) return null;
    const target = resolvePath(filePath);
    let best: string | null = null;
    for (const project of getWindowProjectPaths(state)) {
        const rel = relative(resolvePath(project), target);
        const inside = rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
        if (inside && (!best || project.length > best.length)) best = project;
    }
    return best;
}

/**
 * Open windows that have `workspacePath` anywhere in their rail, not only as
 * the first project. Broadcasts scoped to a project go to these; the renderer
 * filters a delta for a project it is not showing.
 */
export function listWindowsWithProject(workspacePath: string): BrowserWindow[] {
    const target = resolvePath(workspacePath);
    const result: BrowserWindow[] = [];
    for (const [windowId, browserWindow] of windows) {
        if (browserWindow.isDestroyed()) continue;
        const state = windowStates.get(windowId);
        if (!state) continue;
        if (getWindowProjectPaths(state).some(project => resolvePath(project) === target)) {
            result.push(browserWindow);
        }
    }
    return result;
}

/**
 * Whether a window has any interest in a workspace path — as its primary path,
 * as a warm "additional" path in the project rail, or as a folder attached to
 * one of those. Used by service-cleanup logic so destroying a window only frees
 * a workspace's services when no other window references it.
 *
 * Attached folders count: detaching a folder from one workspace must not
 * destroy services another window still holds it open through.
 */
export function windowReferencesWorkspace(state: WindowState | undefined, path: string): boolean {
    if (!state) return false;
    if (state.workspacePath === path) return true;
    if (state.additionalWorkspacePaths?.includes(path) === true) return true;
    return listWindowRootPaths(state).includes(path);
}

/**
 * Every root a window shows: its rail projects plus the folders attached to
 * each of them. The rail paths themselves are excluded -- callers that need
 * those already check them directly.
 */
function listWindowRootPaths(state: WindowState): string[] {
    const roots: string[] = [];
    const railPaths = [state.workspacePath, ...(state.additionalWorkspacePaths ?? [])];
    for (const railPath of railPaths) {
        if (!railPath) continue;
        roots.push(...getAttachedFolders(railPath));
    }
    return roots;
}

/**
 * Every workspace path an open window references, primary and rail alike.
 *
 * Used by the post-sign-in project walk to ask "is the user already working in
 * one of their organization's projects?" before interrupting them. Attached
 * folders are deliberately NOT included: they have no workspace identity of
 * their own, so they can never be "one of the user's org projects".
 */
export function listOpenWorkspacePaths(): string[] {
    const paths = new Set<string>();
    for (const state of windowStates.values()) {
        if (state.workspacePath) paths.add(state.workspacePath);
        for (const extra of state.additionalWorkspacePaths ?? []) {
            if (extra) paths.add(extra);
        }
    }
    return [...paths];
}

/**
 * Whether any window in the current process references a workspace path.
 */
export function anyWindowReferencesWorkspace(path: string, excludeWindowId?: number): boolean {
    for (const [id, state] of windowStates) {
        if (excludeWindowId !== undefined && id === excludeWindowId) continue;
        if (windowReferencesWorkspace(state, path)) return true;
    }
    return false;
}

/**
 * #1375: Keep the window's represented file in lockstep with the document on
 * screen.
 *
 * Our windows use `titleBarStyle: 'hiddenInset'`, so the proxy icon this
 * normally draws is never rendered. What it still feeds is AXDocument, which
 * macOS hands to every accessibility client -- screen readers, automation,
 * time trackers -- as "the document this window is showing". That is the whole
 * payload here; there is nothing visual to check.
 *
 * Pass null when no document is visible. `setRepresentedFilename` has no
 * implicit clear, so without this the window keeps advertising the last file it
 * ever represented -- possibly one the user has since deleted, since clearing
 * window state on delete does not touch the OS-level value.
 *
 * No-ops off darwin, where represented filenames do not exist.
 */
export function syncRepresentedFilename(
    window: BrowserWindow | null | undefined,
    filePath: string | null,
): void {
    if (process.platform !== 'darwin') return;
    if (!window || window.isDestroyed()) return;

    window.setRepresentedFilename(filePath ?? '');
    if (!filePath) window.setDocumentEdited(false);
}
