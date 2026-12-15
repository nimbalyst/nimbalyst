// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  created: [] as any[],
  startWorkspaceWatcher: vi.fn(),
  backgroundInit: vi.fn(),
  startWatchingWorkspaceConfig: vi.fn(),
  recoverAfterWindowClosed: vi.fn(),
  getWorkspaceWindowState: vi.fn((): unknown => undefined),
  // Registered once at import, so kept out of vi.clearAllMocks.
  ipcOn: new Map<string, (event: { sender: unknown }) => void>(),
  fromWebContents: { current: null as unknown },
}));

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class FakeBrowserWindow extends EventEmitter {
    static nextId = 1;
    id = FakeBrowserWindow.nextId++;
    webContents = Object.assign(new EventEmitter(), {
      send: vi.fn(), setMaxListeners: vi.fn(), openDevTools: vi.fn(), isDestroyed: () => false,
      getURL: () => '',
    });
    loadURL = vi.fn().mockResolvedValue(undefined);
    loadFile = vi.fn().mockResolvedValue(undefined);
    setTitle = vi.fn(); setBounds = vi.fn(); show = vi.fn(); focus = vi.fn(); reload = vi.fn();
    isDestroyed = () => false; isFullScreen = () => false; isMinimized = () => false;
    isFocused = () => false; isVisible = () => true; getBounds = () => ({ x: 0, y: 0, width: 100, height: 100 });
    constructor(public options: unknown) { super(); mocks.created.push(this); }
    static getFocusedWindow() { return null; }
    static getAllWindows() { return mocks.created; }
    static fromWebContents() { return mocks.fromWebContents.current; }
    destroy = vi.fn();
  }
  return {
    BrowserWindow: FakeBrowserWindow,
    app: Object.assign(new EventEmitter(), { getAppPath: () => '/app', isPackaged: false }),
    nativeImage: { createFromPath: vi.fn() },
    ipcMain: { emit: vi.fn() },
    screen: {
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getDisplayNearestPoint: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
      getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
    },
    Menu: { buildFromTemplate: vi.fn() },
  };
});
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: vi.fn(),
  safeOn: (channel: string, handler: (event: { sender: unknown }) => void) => { mocks.ipcOn.set(channel, handler); },
}));
vi.mock('../windowIcon', () => ({ resolveWindowIconPath: () => null }));
vi.mock('../../utils/store', () => ({
  getTheme: () => 'dark', saveWorkspaceWindowState: vi.fn(), getWorkspaceNavigationHistory: () => null,
  saveWorkspaceNavigationHistory: vi.fn(), getWorkspaceWindowState: mocks.getWorkspaceWindowState, getAttachedFolders: () => [],
}));
vi.mock('../../file/FileWatcher', () => ({ stopFileWatcher: vi.fn() }));
vi.mock('../../file/GitWatcherLifecycle', () => ({ releaseWhenWorkspaceUnused: vi.fn() }));
vi.mock('../../file/WorkspaceWatcher.ts', () => ({ startWorkspaceWatcher: mocks.startWorkspaceWatcher, stopWorkspaceWatcher: vi.fn() }));
vi.mock('../../utils/FileTree', () => ({ getFolderContents: vi.fn() }));
vi.mock('../../theme/ThemeManager', () => ({ getBackgroundColor: () => '#000', getTitleBarColors: () => ({}) }));
vi.mock('../../services/ElectronDocumentService', () => ({ ElectronDocumentService: class { destroy() {} }, setupDocumentServiceHandlers: vi.fn() }));
vi.mock('../../services/ElectronFileSystemService', () => ({ ElectronFileSystemService: class { destroy() {} } }));
vi.mock('../../utils/workspaceDetection', () => ({ isWorktreePath: () => false, resolveProjectPath: (p: string) => p, resolveProjectPathCandidates: (p: string) => [p] }));
vi.mock('../../utils/appPaths', () => ({ getPreloadPath: () => '/preload.js' }));
vi.mock('../unresponsiveHandler', () => ({ createUnresponsiveHandler: () => () => {} }));
vi.mock('../ApplicationWindowRecovery', () => ({ recoverAfterWindowClosed: mocks.recoverAfterWindowClosed }));
vi.mock('@nimbalyst/runtime/core/FileSystemService', () => ({ setFileSystemService: vi.fn(), clearFileSystemServiceFor: vi.fn(), setFileSystemServiceFor: vi.fn() }));
vi.mock('../../services/NavigationHistoryService', () => ({ navigationHistoryService: { restoreNavigationState: vi.fn(), saveNavigationState: vi.fn(), removeWindow: vi.fn() } }));
vi.mock('../revealReadyWindow', () => ({ revealReadyWindow: vi.fn() }));
vi.mock('../StartupActivation', () => ({ registerStartupWindow: vi.fn() }));
vi.mock('../../services/startupMaintenanceGate', () => ({ signalFirstWindowLoaded: vi.fn() }));
vi.mock('../../services/analytics/AnalyticsService', () => ({ AnalyticsService: { getInstance: () => ({ sendEvent: vi.fn() }) } }));
vi.mock('../../services/analytics/FeatureTrackingService', () => ({ FeatureTrackingService: { getInstance: () => ({ isFirstUse: () => false }) } }));
vi.mock('../../services/ExtensionLogService', () => ({ ExtensionLogService: { getInstance: () => ({ addRendererLog: vi.fn() }) } }));
vi.mock('../../mcpConfigServiceRef', () => ({ getMcpConfigService: () => ({ startWatchingWorkspaceConfig: mocks.startWatchingWorkspaceConfig }) }));
vi.mock('../../protocols/nimAssetProtocol', () => ({ addNimAssetRoot: vi.fn() }));
vi.mock('../../protocols/nimPreviewProtocol', () => ({ addNimPreviewWorkspaceRoot: vi.fn() }));
vi.mock('../../services/attachments/attachmentStagingCleanup', () => ({ scheduleAttachmentStagingCleanup: vi.fn() }));
vi.mock('../sessionSaveOnClose', () => ({ shouldSaveSessionOnWindowClose: () => false }));
vi.mock('../windowChrome', () => ({ registerCustomTitleBarWindow: vi.fn(), registerFullScreenChrome: vi.fn(), titleBarOptionsForWindow: () => ({}) }));
vi.mock('../../mcp/httpServer', () => ({ unregisterWindow: vi.fn() }));

import { bindWorkspaceToWindow, createWindow } from '../WindowManager';
import { saveWorkspaceWindowState } from '../../utils/store';
import { getEmptyWindow, getWindowIdForWindow, onWorkspaceBoundToWindow, setWorkspaceBackgroundInit, windows, windowStates } from '../windowState';

const originalEnv = process.env.NODE_ENV;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.created.length = 0;
  windows.clear();
  windowStates.clear();
  setWorkspaceBackgroundInit(mocks.backgroundInit);
  process.env.NODE_ENV = 'development';
});
afterEach(async () => {
  // Closing a window imports httpServer lazily; let it resolve against the
  // mock before the environment is torn down.
  vi.useRealTimers();
  await vi.dynamicImportSettled();
  process.env.NODE_ENV = originalEnv;
});

function untitledSends(window: any): unknown[] {
  return window.webContents.send.mock.calls.filter(([channel]: [string]) => channel === 'new-untitled-document');
}

describe('the empty window and bindWorkspaceToWindow', () => {
  it('the start page keeps its position and size when it becomes the project', () => {
    const startPage: any = createWindow(false, true, null, undefined, { empty: true });
    mocks.getWorkspaceWindowState.mockReturnValue({ bounds: { x: 900, y: 600, width: 700, height: 500 }, devToolsOpen: false });

    bindWorkspaceToWindow(startPage, getWindowIdForWindow(startPage)!, '/projects/alpha', { adopt: true });

    // The user is looking at this window; jumping to the project's last
    // position would move it out from under them.
    expect(startPage.setBounds).not.toHaveBeenCalled();
  });

  it('a document window gets an untitled document; the start page never does', async () => {
    const documentWindow: any = createWindow();
    const startPage: any = createWindow(false, true, null, undefined, { empty: true });
    documentWindow.webContents.emit('did-finish-load');
    startPage.webContents.emit('did-finish-load');
    await vi.advanceTimersByTimeAsync(500);

    expect(untitledSends(documentWindow)).toHaveLength(1);
    expect(untitledSends(startPage)).toHaveLength(0);
    expect(startPage.loadURL.mock.calls[0][0]).toContain('mode=empty');
    expect(getEmptyWindow()).toBe(startPage);
    expect(mocks.startWorkspaceWatcher).not.toHaveBeenCalled();
  });

  it('binding the start page reloads it into the project and starts everything a new project window gets', async () => {
    const startPage: any = createWindow(false, true, null, undefined, { empty: true });
    startPage.webContents.emit('did-finish-load');
    const bound = vi.fn();
    const unsubscribe = onWorkspaceBoundToWindow(bound);
    const windowId = getWindowIdForWindow(startPage)!;

    bindWorkspaceToWindow(startPage, windowId, '/projects/alpha', { adopt: true });

    const state = windowStates.get(windowId)!;
    expect(state).toMatchObject({ mode: 'workspace', workspacePath: '/projects/alpha', restorePreviousProjects: false });
    expect(getEmptyWindow()).toBeNull();
    expect(startPage.setTitle).toHaveBeenCalledWith('alpha');
    // Reloaded without the start-page mode, so the renderer reads the project.
    expect(startPage.loadURL).toHaveBeenCalledTimes(2);
    expect(startPage.loadURL.mock.calls[1][0]).not.toContain('mode=empty');
    // The menu and session save hear about it.
    expect(bound).toHaveBeenCalledWith(startPage, '/projects/alpha');

    await vi.advanceTimersByTimeAsync(0);
    // Team match, tracker sync and tracker schema, after yielding.
    expect(mocks.backgroundInit).toHaveBeenCalledWith('/projects/alpha');
    expect(mocks.startWatchingWorkspaceConfig).toHaveBeenCalledWith('/projects/alpha');

    // The watcher waits for the project renderer, not the start page's load.
    expect(mocks.startWorkspaceWatcher).not.toHaveBeenCalled();
    startPage.webContents.emit('did-finish-load');
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.startWorkspaceWatcher).toHaveBeenCalledWith(startPage, '/projects/alpha');
    expect(untitledSends(startPage)).toHaveLength(0);
    unsubscribe();
  });

  it('a new project window runs the same bind steps', async () => {
    const window: any = createWindow(false, true, '/projects/beta');
    window.webContents.emit('did-finish-load');
    await vi.advanceTimersByTimeAsync(200);

    expect(windowStates.get(getWindowIdForWindow(window)!)).toMatchObject({ mode: 'workspace', workspacePath: '/projects/beta' });
    expect(mocks.startWorkspaceWatcher).toHaveBeenCalledWith(window, '/projects/beta');
    expect(mocks.backgroundInit).toHaveBeenCalledWith('/projects/beta');
    expect(window.loadURL).toHaveBeenCalledTimes(1);
  });

  it('tells recovery which kind of window closed', () => {
    const startPage: any = createWindow(false, true, null, undefined, { empty: true });
    const project: any = createWindow(false, true, '/projects/gamma');
    startPage.emit('close', { defaultPrevented: false });
    startPage.emit('closed');
    project.emit('close', { defaultPrevented: false });
    project.emit('closed');

    expect(mocks.recoverAfterWindowClosed.mock.calls).toEqual([['empty'], ['project']]);
  });

  describe('closing a window with unsaved changes', () => {
    function closeEvent() {
      return { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    }
    function promptsSent(window: any): number {
      return window.webContents.send.mock.calls.filter(([channel]: [string]) => channel === 'confirm-close-unsaved').length;
    }

    it('keeps the window registered while the prompt is up, so a second close asks again', () => {
      const project: any = createWindow(false, true, '/projects/delta');
      const windowId = getWindowIdForWindow(project)!;
      windowStates.get(windowId)!.documentEdited = true;

      project.emit('close', closeEvent());
      expect(promptsSent(project)).toBe(1);
      expect(windowStates.get(windowId)).toMatchObject({ workspacePath: '/projects/delta', documentEdited: true });
      expect(saveWorkspaceWindowState).not.toHaveBeenCalled();

      project.emit('close', closeEvent());
      expect(promptsSent(project)).toBe(2);
    });

    it.each(['close-window-save', 'close-window-discard'])('%s saves the window state that the prevented close skipped', (channel) => {
      const project: any = createWindow(false, true, '/projects/delta');
      const windowId = getWindowIdForWindow(project)!;
      windowStates.get(windowId)!.documentEdited = true;
      project.emit('close', closeEvent());

      mocks.fromWebContents.current = project;
      try {
        mocks.ipcOn.get(channel)!({ sender: project.webContents });
      } finally {
        mocks.fromWebContents.current = null;
      }

      // destroy() emits no `close`, so this work must run before it.
      expect(saveWorkspaceWindowState).toHaveBeenCalledWith('/projects/delta', expect.objectContaining({ workspacePath: '/projects/delta' }));
      expect(windowStates.has(windowId)).toBe(false);
      expect(project.destroy).toHaveBeenCalledTimes(1);
    });
  });
});
