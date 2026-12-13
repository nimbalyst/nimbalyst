// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  match: vi.fn(),
  createWindow: vi.fn(),
  bind: vi.fn(),
  sendEvent: vi.fn(),
  addToRecentItems: vi.fn(),
  existing: {
    isDestroyed: () => false, isMinimized: () => false, restore: vi.fn(), focus: vi.fn(),
    webContents: { isDestroyed: () => false, send: vi.fn() },
  },
}));

vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: () => null }, dialog: {} }));
vi.mock('fs/promises', () => ({ readdir: vi.fn().mockResolvedValue([]) }));
vi.mock('../../utils/FileTree', () => ({ resolveEntryType: vi.fn() }));
vi.mock('../../utils/fileFilters', () => ({ shouldExcludeDir: vi.fn(), shouldExcludePath: vi.fn() }));
vi.mock('../../utils/store', () => ({
  getRecentItems: vi.fn(() => []), addToRecentItems: mocks.addToRecentItems, store: {},
  getWorkspaceWindowState: () => ({ bounds: { x: 10, y: 20, width: 1000, height: 700 } }),
  getAttachedFolders: () => [],
}));
vi.mock('../WindowManager', () => ({
  createWindow: mocks.createWindow,
  bindWorkspaceToWindow: mocks.bind,
  findWorkspaceWindowMatch: mocks.match,
}));
vi.mock('../../utils/ipcRegistry', () => ({ safeHandle: (channel: string, handler: (...args: any[]) => any) => mocks.handlers.set(channel, handler) }));
vi.mock('../../services/analytics/AnalyticsService', () => ({ AnalyticsService: { getInstance: () => ({ sendEvent: mocks.sendEvent }) } }));
vi.mock('../../services/GitStatusService', () => ({ GitStatusService: class { isGitRepo = async () => false; } }));
vi.mock('../../services/TeamService', () => ({ bindWorkspaceToSharedProject: vi.fn(), broadcastWorkspaceOrgChanged: vi.fn() }));
vi.mock('../../utils/dialogPaths', () => ({ getDialogDefaultPath: vi.fn(), rememberDialogSelection: vi.fn() }));
vi.mock('../../services/tutorial/TutorialProjectService', () => ({ TutorialProjectService: class {} }));
vi.mock('../../services/projectMoveRegistry', () => ({ isProjectMoving: () => false }));
vi.mock('../../extensions/backendModuleLifecycle', () => ({ getDefaultBackendModuleLifecycleDeps: vi.fn(), syncDeveloperModeBackendModules: vi.fn(async () => undefined) }));
vi.mock('../../utils/logger', () => ({ logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } } }));

import type { BrowserWindow } from 'electron';
import { windows, windowStates } from '../windowState';
import { openProjectWindow, planProjectWindowOpen } from '../EmptyWindow';
import { setupStartPageHandlers } from '../startPageHandlers';

setupStartPageHandlers();
const openFromRenderer = (options?: { forceNewWindow?: boolean; method?: string }) =>
  mocks.handlers.get('workspace-manager:open-workspace')!({}, '/project-b', options);

let nextWebContentsId = 100;
function fakeWindow() {
  return {
    isDestroyed: () => false, isMinimized: () => false, restore: vi.fn(), show: vi.fn(), focus: vi.fn(),
    webContents: { id: nextWebContentsId++, once: vi.fn(), send: vi.fn(), isDestroyed: () => false },
  };
}

/** Register a start page window the way createWindow({ empty: true }) does. */
function addEmptyWindow(id = 7) {
  const window = fakeWindow();
  windows.set(id, window as unknown as BrowserWindow);
  windowStates.set(id, { mode: 'empty', filePath: null, workspacePath: null, documentEdited: false });
  return window;
}

beforeEach(() => {
  vi.clearAllMocks();
  windows.clear();
  windowStates.clear();
  mocks.createWindow.mockImplementation(() => fakeWindow());
  mocks.match.mockReturnValue(null);
});

describe('openProjectWindow', () => {
  it('binds the start page window instead of opening a second window', () => {
    const empty = addEmptyWindow();

    const result = openProjectWindow('/project-b', { analytics: { source: 'start_page', method: 'open_folder' } });

    expect(result).toMatchObject({ action: 'adopted', window: empty });
    expect(mocks.bind).toHaveBeenCalledWith(empty, 7, '/project-b', { adopt: true });
    expect(mocks.createWindow).not.toHaveBeenCalled();
    expect(empty.focus).toHaveBeenCalled();
  });

  it('creates a window with saved bounds when no start page is open', () => {
    const result = openProjectWindow('/project-b');

    expect(result.action).toBe('created');
    expect(mocks.createWindow).toHaveBeenCalledWith(false, true, '/project-b',
      { x: 10, y: 20, width: 1000, height: 700 }, {});
    expect(mocks.bind).not.toHaveBeenCalled();
  });

  it('never takes over the start page for an explicit new-window request', () => {
    addEmptyWindow();
    mocks.match.mockReturnValue({ window: mocks.existing, windowId: 1, matchedPath: '/project-b', isActive: true, kind: 'primary' });

    const result = openProjectWindow('/project-b', { forceNewWindow: true });

    expect(result.action).toBe('created');
    expect(mocks.bind).not.toHaveBeenCalled();
    expect(mocks.existing.focus).not.toHaveBeenCalled();
    expect(mocks.createWindow).toHaveBeenCalledWith(false, true, '/project-b',
      { x: 10, y: 20, width: 1000, height: 700 }, { restorePreviousProjects: false });
  });

  it('switches the window that already has the project rather than adopting the start page', () => {
    addEmptyWindow();
    mocks.match.mockReturnValue({ window: mocks.existing, windowId: 1, matchedPath: '/project-b', isActive: false, kind: 'referenced' });

    const result = openProjectWindow('/project-b');

    expect(result.action).toBe('switched');
    expect(mocks.existing.webContents.send).toHaveBeenCalledWith('workspace:activate-project', { workspacePath: '/project-b' });
    expect(mocks.bind).not.toHaveBeenCalled();
    expect(mocks.createWindow).not.toHaveBeenCalled();
  });

  it('leaves the start page alone while the user is signing in there, and opens the project in a new window', async () => {
    const empty = addEmptyWindow();
    // Settings (account sign-in for a team invitation) is open on the start
    // page; adopting would reload the window and wipe it.
    await mocks.handlers.get('start-page:set-busy')!({ sender: empty.webContents }, true);

    const result = openProjectWindow('/project-b');

    expect(result.action).toBe('created');
    expect(mocks.bind).not.toHaveBeenCalled();

    await mocks.handlers.get('start-page:set-busy')!({ sender: empty.webContents }, false);
    expect(openProjectWindow('/project-c').action).toBe('adopted');
  });

  it('reports workspace_opened with the start-page method and that the start page was adopted', async () => {
    addEmptyWindow();
    openProjectWindow('/project-b', { analytics: { source: 'start_page', method: 'drag_drop' } });
    await vi.waitFor(() => expect(mocks.sendEvent).toHaveBeenCalled());
    expect(mocks.sendEvent).toHaveBeenCalledWith('workspace_opened', expect.objectContaining({
      source: 'start_page', method: 'drag_drop', adoptedEmptyWindow: true,
    }));
  });
});

describe('planProjectWindowOpen', () => {
  it.each([
    [{ forceNewWindow: true, hasReferencingWindow: true, hasEmptyWindow: true }, 'create'],
    [{ forceNewWindow: false, hasReferencingWindow: true, hasEmptyWindow: true }, 'focus-referencing'],
    [{ forceNewWindow: false, hasReferencingWindow: false, hasEmptyWindow: true }, 'adopt'],
    [{ forceNewWindow: false, hasReferencingWindow: false, hasEmptyWindow: false }, 'create'],
  ] as const)('%o -> %s', (input, expected) => {
    expect(planProjectWindowOpen(input)).toBe(expected);
  });
});

describe('workspace-manager:open-workspace', () => {
  it('reports how the request was satisfied', async () => {
    addEmptyWindow();
    expect(await openFromRenderer({ method: 'recent' })).toEqual({ success: true, action: 'adopted' });
  });

  it('lists every rail project as open, never the start page', async () => {
    windowStates.set(1, { mode: 'workspace', workspacePath: '/a', additionalWorkspacePaths: ['/b', '/c'], activeWorkspacePath: '/b', filePath: null, documentEdited: false });
    windowStates.set(2, { mode: 'workspace', workspacePath: '/d', additionalWorkspacePaths: ['/b'], filePath: null, documentEdited: false });
    windowStates.set(3, { mode: 'document', workspacePath: '/e', filePath: null, documentEdited: false });
    windowStates.set(4, { mode: 'empty', workspacePath: null, filePath: null, documentEdited: false });

    const open = await mocks.handlers.get('workspace-manager:get-open-workspaces')!({});

    expect([...open].sort()).toEqual(['/a', '/b', '/c', '/d']);
  });
});
