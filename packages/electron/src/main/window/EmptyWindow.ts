import type { BrowserWindow } from 'electron';
import { basename } from 'path';
import { addToRecentItems, getWorkspaceWindowState } from '../utils/store';
import {
  bindWorkspaceToWindow,
  createWindow,
  findWorkspaceWindowMatch,
  type CreateWindowOptions,
} from './WindowManager';
import { getEmptyWindow, getWindowIdForWindow, windowReferencesWorkspace, windows, windowStates } from './windowState';
import { reuseWorkspaceWindow } from './workspaceWindowMatch';
import { AnalyticsService } from '../services/analytics/AnalyticsService';
import { GitStatusService } from '../services/GitStatusService';
import { bucketFileCount, getWorkspaceFiles, hasSubfolders } from './workspaceFileScan';
import { isStartPageBusy, setStartPageFirstRunPreview, setStartPageSafeMode } from './startPageState';

export { getEmptyWindow };

export interface EmptyWindowOptions {
  /** Opened by launch: reveal without activating; StartupActivation foregrounds once. */
  startupReveal?: boolean;
  /** Reveal without activating: the app is in the background (#1609 recovery). */
  revealInactive?: boolean;
  /** Launched with --safe-mode: the start page says saved windows were not restored. */
  safeMode?: boolean;
}

/**
 * Open the start page: a normal project window with no project. There is at
 * most one; asking again brings the existing one forward.
 */
export function createEmptyWindow(options: EmptyWindowOptions = {}): BrowserWindow {
  if (options.safeMode) setStartPageSafeMode(true);
  const existing = getEmptyWindow();
  if (existing) {
    if (!options.revealInactive && !options.startupReveal) {
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
    }
    return existing;
  }
  return createWindow(false, true, null, undefined, {
    empty: true,
    ...(options.startupReveal ? { startupReveal: true, startupFrontmost: true } : {}),
    ...(options.revealInactive ? { showInactive: true } : {}),
  });
}

/**
 * Developer > Show Dialogs: show the start page as a new install sees it. An
 * open start page is reloaded into the preview; closing that window ends it.
 */
export function showFirstRunStartPagePreview(): BrowserWindow {
  const alreadyOpen = getEmptyWindow() !== null;
  const win = createEmptyWindow();
  // Set before the renderer asks for its initial state: a new window has not
  // loaded yet, and an open one is reloaded below.
  setStartPageFirstRunPreview(win.webContents.id);
  if (alreadyOpen) win.webContents.reload();
  return win;
}

/** How a project open was satisfied. */
export type ProjectWindowOpenAction = 'focused' | 'switched' | 'adopted' | 'created';

/** The decision openProjectWindow makes, separated so it can be tested on its own. */
export type ProjectWindowPlan = 'focus-referencing' | 'adopt' | 'create';

/** What to do once no window's rail can host the project. */
export function planProjectWindowOpen(input: {
  forceNewWindow: boolean;
  hasReferencingWindow: boolean;
  hasEmptyWindow: boolean;
}): ProjectWindowPlan {
  // "Open in New Window" and rail tear-off ask for a new window explicitly;
  // they never reuse a window or take over the start page (#1856).
  if (input.forceNewWindow) return 'create';
  if (input.hasReferencingWindow) return 'focus-referencing';
  if (input.hasEmptyWindow) return 'adopt';
  return 'create';
}

export interface OpenProjectWindowOptions {
  /** Always make a new window: no reuse, no adoption, no restored rail. */
  forceNewWindow?: boolean;
  /** Screen position for a new window, e.g. where a rail project was dropped. */
  position?: { x: number; y: number };
  /** Bounds for a new window; defaults to the project's saved bounds. */
  bounds?: { x: number; y: number; width: number; height: number; isMaximized?: boolean };
  /** Extra options for a new window (startup reveal and the like). */
  createOptions?: CreateWindowOptions;
  /** Defaults to true. False for callers that record their own recent entry. */
  addToRecent?: boolean;
  /**
   * Report `workspace_opened` when a window is bound to the project (adopted
   * or created). Omitted by callers that report it themselves.
   */
  analytics?: { source: string; method?: string };
}

export interface OpenProjectWindowResult {
  window: BrowserWindow;
  action: ProjectWindowOpenAction;
  /** The project path the window shows; a rail match may resolve a variant spelling. */
  workspacePath: string;
}

function findWindowReferencingWorkspace(workspacePath: string): BrowserWindow | null {
  for (const [windowId, state] of windowStates) {
    if (state.mode === 'empty') continue;
    if (!windowReferencesWorkspace(state, workspacePath)) continue;
    const window = windows.get(windowId);
    if (window && !window.isDestroyed()) return window;
  }
  return null;
}

/**
 * The one way to open a project in a window. Focuses the window that already
 * has the project; else binds the empty window (the start page) to it; else
 * creates a window. Returns the window so callers can send it work.
 */
export function openProjectWindow(
  workspacePath: string,
  options: OpenProjectWindowOptions = {},
): OpenProjectWindowResult {
  if (options.addToRecent !== false) {
    addToRecentItems('workspaces', workspacePath, basename(workspacePath));
  }
  const forceNewWindow = options.forceNewWindow === true;

  // Reuse the window that already hosts this workspace. It may have switched
  // to a different project since it was created, in which case focusing it
  // alone leaves the user looking at the wrong project (#1427); the reuse
  // helper sends the message that actually switches it back.
  const match = forceNewWindow ? null : findWorkspaceWindowMatch(workspacePath);
  const reuse = match ? reuseWorkspaceWindow(match.window, match) : null;
  if (match && reuse && reuse !== 'unavailable') {
    return { window: match.window, action: reuse, workspacePath: match.matchedPath };
  }

  // Rail lookup missed but a window may still show this path as a folder
  // attached to one of its projects; that window is not switchable, so focus
  // is all we can do.
  const referencing = forceNewWindow ? null : findWindowReferencingWorkspace(workspacePath);
  const startPage = forceNewWindow ? null : getEmptyWindow();
  // A start page with Settings open (signing in to accept a team invitation)
  // is not taken over: the reload would wipe it. The project gets a new window.
  const emptyWindow = startPage && !isStartPageBusy(startPage.webContents.id) ? startPage : null;

  const plan = planProjectWindowOpen({
    forceNewWindow,
    hasReferencingWindow: !!referencing,
    hasEmptyWindow: !!emptyWindow,
  });

  if (plan === 'focus-referencing' && referencing) {
    if (referencing.isMinimized()) referencing.restore();
    referencing.focus();
    return { window: referencing, action: 'focused', workspacePath };
  }

  if (plan === 'adopt' && emptyWindow) {
    const windowId = getWindowIdForWindow(emptyWindow);
    if (windowId !== null) {
      bindWorkspaceToWindow(emptyWindow, windowId, workspacePath, { adopt: true });
      if (emptyWindow.isMinimized()) emptyWindow.restore();
      emptyWindow.show();
      emptyWindow.focus();
      if (options.analytics) {
        reportWorkspaceOpened(workspacePath, { ...options.analytics, adoptedEmptyWindow: true });
      }
      return { window: emptyWindow, action: 'adopted', workspacePath };
    }
  }

  const savedState = getWorkspaceWindowState(workspacePath);
  // A torn-off rail project keeps its saved size but lands where it was dropped.
  const bounds = options.position
    ? { width: savedState?.bounds?.width ?? 1200, height: savedState?.bounds?.height ?? 800, ...options.position }
    : options.bounds ?? savedState?.bounds;
  const window = createWindow(false, true, workspacePath, bounds, {
    ...(forceNewWindow ? { restorePreviousProjects: false } : {}),
    ...options.createOptions,
  });
  if (savedState?.devToolsOpen) {
    window.webContents.once('did-finish-load', () => {
      if (!window.isDestroyed()) window.webContents.openDevTools();
    });
  }
  if (options.analytics) {
    reportWorkspaceOpened(workspacePath, { ...options.analytics, adoptedEmptyWindow: false });
  }
  return { window, action: 'created', workspacePath };
}

/**
 * `workspace_opened` for a window that was just bound to a project. `method`
 * says which start-page action opened it; `adoptedEmptyWindow` whether the
 * start page window became the project window.
 */
export function reportWorkspaceOpened(
  workspacePath: string,
  props: { source: string; method?: string; adoptedEmptyWindow: boolean },
): void {
  void (async () => {
    try {
      const { files } = await getWorkspaceFiles(workspacePath, '', 1000, 8);
      let isGitRepository = false;
      let isGitHub = false;
      try {
        const gitStatusService = new GitStatusService();
        isGitRepository = await gitStatusService.isGitRepo(workspacePath);
        if (isGitRepository) {
          isGitHub = await gitStatusService.hasGitHubRemote(workspacePath);
        }
      } catch (gitError) {
        console.error('Error checking git status:', gitError);
      }
      AnalyticsService.getInstance().sendEvent('workspace_opened', {
        fileCount: bucketFileCount(files.length),
        hasSubfolders: await hasSubfolders(workspacePath),
        source: props.source,
        ...(props.method ? { method: props.method } : {}),
        adoptedEmptyWindow: props.adoptedEmptyWindow,
        isGitRepository,
        isGitHub,
      });
    } catch (error) {
      console.error('Error tracking workspace_opened event:', error);
    }
  })();
}
