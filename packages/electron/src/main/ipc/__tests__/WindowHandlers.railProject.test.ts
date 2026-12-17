// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const { handlers, windows, windowStates, fakeWindow, openPath, createFromPath } = vi.hoisted(() => {
  const fakeWindow = { isDestroyed: () => false };
  return {
    handlers: new Map<string, (...args: any[]) => any>(),
    windows: new Map<number, unknown>([[1, fakeWindow]]),
    windowStates: new Map<number, Record<string, any>>(),
    fakeWindow,
    openPath: vi.fn(async () => ''),
    createFromPath: vi.fn(),
  };
});

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => fakeWindow },
  app: { on: vi.fn() },
  powerMonitor: { on: vi.fn() },
  nativeImage: { createFromPath },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  net: { fetch: vi.fn() },
}));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (name: string, fn: any) => handlers.set(name, fn),
  safeOn: (name: string, fn: any) => handlers.set(name, fn),
}));
vi.mock('../../window/WindowManager', () => ({ windows, windowStates, getWindowId: () => 1 }));
vi.mock('../../window/windowState', async () => {
  const actual = await vi.importActual<typeof import('../../window/windowState')>('../../window/windowState');
  return { ...actual, windows, windowStates };
});
const onboarding = vi.hoisted(() => ({ state: { unifiedOnboardingCompleted: undefined as boolean | undefined } }));
vi.mock('../../utils/store', () => ({ getAttachedFolders: () => [], getOnboardingState: () => onboarding.state }));
vi.mock('../../utils/systemShell', () => ({ systemShell: { openPath } }));
vi.mock('../../services/SyncManager', () => ({
  reportDesktopActivity: vi.fn(),
  setWindowFocused: vi.fn(),
  setScreenLocked: vi.fn(),
  setIdleThresholdMs: vi.fn(),
  attemptReconnect: vi.fn(async () => {}),
}));
vi.mock('../../services/NetworkAvailability', () => ({
  startNetworkAvailability: vi.fn(),
  onNetworkAvailable: vi.fn(),
  notifyNetworkAvailable: vi.fn(),
}));
vi.mock('../../services/analytics/AnalyticsService', () => ({
  AnalyticsService: { getInstance: () => ({ sendEvent: vi.fn() }) },
}));
vi.mock('../../services/analytics/dailyActiveHeartbeat', () => ({ hasFocusedWindow: vi.fn() }));
vi.mock('../../utils/appPaths', () => ({ getPackageRoot: () => '/pkg' }));
vi.mock('../../services/attachments/attachmentStagingRoot', () => ({
  resolveWorkspaceAttachmentStagingDirectory: (workspacePath: string) => join(workspacePath, 'staging'),
}));
vi.mock('../../services/consoleLinks/consoleLinkHandlers', () => ({
  registerConsoleLinkHandlers: vi.fn(),
  routeConsoleLink: vi.fn(),
}));

import { registerWindowHandlers } from '../WindowHandlers';
import { addNimAssetRoot, clearNimAssetRoots, encodeNimAssetUrl } from '../../protocols/nimAssetProtocol';
import { pathToFileURL } from 'node:url';
import { setStartPageFirstRunPreview } from '../../window/startPageState';

describe('window handlers in a project-rail window', () => {
  let projectA: string;
  let projectB: string;

  beforeEach(() => {
    projectA = mkdtempSync(join(tmpdir(), 'nim-rail-a-'));
    projectB = mkdtempSync(join(tmpdir(), 'nim-rail-b-'));
    // Opened on A, user switched the rail to B.
    windowStates.set(1, {
      mode: 'workspace',
      workspacePath: projectA,
      additionalWorkspacePaths: [projectB],
      activeWorkspacePath: projectB,
    });
    handlers.clear();
    openPath.mockClear();
    createFromPath.mockReset();
    registerWindowHandlers();
  });

  afterEach(() => {
    clearNimAssetRoots();
    windowStates.clear();
    rmSync(projectA, { recursive: true, force: true });
    rmSync(projectB, { recursive: true, force: true });
  });

  it('workspace:get-current reports the project on screen, not the first rail project', () => {
    const current = handlers.get('workspace:get-current')!({ sender: {} });
    expect(current).toEqual({ path: projectB, name: projectB.split('/').pop() });
  });

  it('stages a pasted image under the project on screen', async () => {
    const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const result = await handlers.get('image:open-in-default-app')!({ sender: {} }, `data:image/png;base64,${pixel}`);

    expect(result).toEqual({ success: true });
    const tempPath = (openPath.mock.calls[0] as unknown as [string])[0];
    expect(dirname(tempPath)).toBe(join(projectB, 'staging', 'images'));
    expect(existsSync(tempPath)).toBe(true);
  });

  // The editor shows local images through `nim-asset://` links and passes
  // that link back when the user double-clicks the image.
  it('opens a local image the editor passes as a nim-asset link', async () => {
    const image = join(projectB, 'photo one.png');
    writeFileSync(image, 'png');
    addNimAssetRoot(projectB);
    const result = await handlers.get('image:open-in-default-app')!({ sender: {} }, encodeNimAssetUrl(image));
    expect(result).toEqual({ success: true });
    expect(openPath).toHaveBeenCalledWith(realpathSync(image));
  });

  it('starts a native drag with the authorized real path and the image preview', async () => {
    const image = join(projectB, 'drag me.png');
    writeFileSync(image, 'png');
    addNimAssetRoot(projectB);
    const icon = { preview: true };
    createFromPath.mockReturnValue({ resize: () => icon });
    const startDrag = vi.fn();

    const result = await handlers.get('image:start-drag')!({ sender: { startDrag } }, encodeNimAssetUrl(image));

    expect(result).toEqual({ success: true });
    expect(createFromPath).toHaveBeenCalledWith(realpathSync(image));
    expect(startDrag).toHaveBeenCalledExactlyOnceWith({ file: realpathSync(image), icon });
  });

  it('refuses a drag outside the allowed root before creating a native preview', async () => {
    const image = join(projectA, 'outside.png');
    writeFileSync(image, 'png');
    addNimAssetRoot(projectB);
    const startDrag = vi.fn();

    const result = await handlers.get('image:start-drag')!({ sender: { startDrag } }, encodeNimAssetUrl(image));

    expect(result).toMatchObject({ success: false, error: 'Image is outside the allowed folders' });
    expect(createFromPath).not.toHaveBeenCalled();
    expect(startDrag).not.toHaveBeenCalled();
  });

  it('refuses a nim-asset link to a file outside the allowed folders', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'nim-outside-'));
    const image = join(outside, 'secret.png');
    writeFileSync(image, 'png');
    try {
      const result = await handlers.get('image:open-in-default-app')!({ sender: {} }, encodeNimAssetUrl(image));
      expect(result).toMatchObject({ success: false });
      expect(openPath).not.toHaveBeenCalled();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses a malformed nim-asset link without throwing', async () => {
    const result = await handlers.get('image:open-in-default-app')!({ sender: {} }, 'nim-asset://local/%E0%A4%A');
    expect(result).toEqual({ success: false, error: 'Invalid image link' });
    expect(openPath).not.toHaveBeenCalled();
  });

  it('opens a file link whose name has an escaped space', async () => {
    const image = join(projectB, 'photo two.png');
    writeFileSync(image, 'png');
    const result = await handlers.get('image:open-in-default-app')!({ sender: {} }, pathToFileURL(image).href);
    expect(result).toEqual({ success: true });
    expect(openPath).toHaveBeenCalledWith(image);
  });
});

describe('get-initial-state for the start page window', () => {
  beforeEach(() => {
    handlers.clear();
    registerWindowHandlers();
    windowStates.set(1, { mode: 'empty', workspacePath: null });
  });
  afterEach(() => windowStates.clear());

  it.each([
    [undefined, true],
    [false, true],
    [true, false],
  ] as const)('with onboarding completed=%s reports setupPending=%s', (completed, setupPending) => {
    // Setup shows until the first project opens, not only on the first launch.
    onboarding.state = { unifiedOnboardingCompleted: completed };
    expect(handlers.get('get-initial-state')!({ sender: {} })).toEqual({ mode: 'empty', setupPending, safeMode: false, firstRunPreview: false });
  });

  it('shows setup to the window opened as a first-run preview, and only that window, on a finished install', () => {
    onboarding.state = { unifiedOnboardingCompleted: true };
    setStartPageFirstRunPreview(7);
    try {
      const read = handlers.get('get-initial-state')!;
      expect(read({ sender: { id: 7 } })).toEqual({ mode: 'empty', setupPending: true, safeMode: false, firstRunPreview: true });
      // A reload of the preview asks again and must get the same answer.
      expect(read({ sender: { id: 7 } })).toMatchObject({ setupPending: true, firstRunPreview: true });
      expect(read({ sender: { id: 8 } })).toMatchObject({ setupPending: false, firstRunPreview: false });
    } finally {
      setStartPageFirstRunPreview(null);
    }
  });
});
