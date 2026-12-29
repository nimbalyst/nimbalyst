// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({ channel: 'stable' }));
const configPresent = vi.hoisted(() => vi.fn(() => false));
vi.mock('fs', async importOriginal => {
  const fs = await importOriginal<typeof import('fs')>();
  return {
    ...fs,
    existsSync: (file: string) => String(file).endsWith('app-update.yml') ? configPresent() : fs.existsSync(file),
  };
});
const persisted = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../../utils/store', () => ({
  getReleaseChannel: () => settings.channel,
  store: {
    get: (key: string) => persisted.get(key),
    set: (key: string, value: unknown) => { persisted.set(key, value); },
    delete: (key: string) => { persisted.delete(key); },
  },
}));
vi.mock('../../utils/ipcRegistry', () => ({ safeHandle: vi.fn(), safeOn: vi.fn() }));
const electronApp = vi.hoisted(() => ({
  version: '0.78.1',
  packaged: false,
  quitListeners: [] as Array<(event: unknown, exitCode: number) => void>,
  sent: [] as Array<{ channel: string; data: unknown }>,
}));
vi.mock('electron', () => {
  const window = {
    isDestroyed: () => false,
    isVisible: () => true,
    webContents: {
      getURL: () => '',
      send: (channel: string, data: unknown) => { electronApp.sent.push({ channel, data }); },
    },
  };
  return {
    app: {
      removeAllListeners: vi.fn(),
      getPath: () => '/nonexistent-user-data',
      getVersion: () => electronApp.version,
      get isPackaged() { return electronApp.packaged; },
      on: (event: string, listener: (event: unknown, exitCode: number) => void) => {
        if (event === 'quit') electronApp.quitListeners.push(listener);
      },
    },
    BrowserWindow: { getFocusedWindow: () => window, getAllWindows: () => [window] },
    dialog: { showMessageBox: vi.fn() },
  };
});
vi.mock('electron-log/main', () => ({ default: { transports: { file: {} }, info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const analytics = vi.hoisted(() => ({
  destroy: vi.fn<() => Promise<void>>(),
  sendEvent: vi.fn<(event: string, properties?: Record<string, unknown>) => void>(),
}));
vi.mock('../analytics/AnalyticsService', () => ({ AnalyticsService: { getInstance: () => analytics } }));
vi.mock('../../ipc/SessionStateHandlers', () => ({ hasActiveStreamingSessions: vi.fn() }));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({ getSessionStateManager: vi.fn() }));
vi.mock('../../database/initialize', () => ({ getDatabase: vi.fn() }));
vi.mock('../electronUpdaterPatch', () => ({ installAtomFeedFilter: vi.fn() }));
const quitSteps = vi.hoisted(() => ({ stopAllBackendTerminals: vi.fn(async () => undefined) }));
vi.mock('../../extensions/backendTerminals', () => quitSteps);
vi.mock('../../index', () => ({ setRestarting: vi.fn() }));
vi.mock('../../session/SessionState', () => ({ saveSessionState: vi.fn(async () => undefined) }));
vi.mock('electron-updater', async () => {
  // Keep the dependency's REAL channel setter and semver admission logic.
  const { AppUpdater } = await import('electron-updater/out/AppUpdater');
  class TestUpdater extends AppUpdater {
    constructor() {
      super(undefined, { version: '0.78.1', name: 'test', isPackaged: true } as never);
    }
    protected async doDownloadUpdate(): Promise<string[]> { return []; }
    quitAndInstall(): void { throw new Error('This test must never install an update'); }
  }
  const updater = new TestUpdater();
  updater.setFeedURL = vi.fn();
  updater.isUpdateSupported = async () => true;
  updater.isUserWithinRollout = async () => true;
  return { autoUpdater: updater };
});

import { autoUpdater } from 'electron-updater';
import { dialog } from 'electron';
import { AutoUpdaterService } from '../autoUpdater';
import { isInstallingUpdate } from '../../window/windowState';

const realPlatform = process.platform;
function setPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

/** A fresh app launch on `version`: new service, no listeners carried over. */
function launch(version: string): AutoUpdaterService {
  autoUpdater.removeAllListeners();
  electronApp.version = version;
  electronApp.quitListeners.length = 0;
  electronApp.sent.length = 0;
  return new AutoUpdaterService();
}

/** electron-updater reports a finished (or cached) download. */
function downloaded(version: string) {
  autoUpdater.emit('update-downloaded', { version } as never);
}

function readyToast(): unknown {
  return electronApp.sent.filter((message) => message.channel === 'update-toast:show-ready').at(-1)?.data;
}

beforeEach(() => {
  autoUpdater.removeAllListeners();
  settings.channel = 'stable';
  persisted.clear();
  // Process-lifetime in the app; set by any test that reaches quit-and-install.
  (AutoUpdaterService as unknown as { isUpdating: boolean }).isUpdating = false;
  electronApp.version = '0.78.1';
  electronApp.quitListeners.length = 0;
  electronApp.sent.length = 0;
  analytics.destroy.mockReset().mockResolvedValue(undefined);
  analytics.sendEvent.mockReset();
  quitSteps.stopAllBackendTerminals.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); setPlatform(realPlatform); });

it('reports newer versions without downloading or installing in an unpacked Windows distribution', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  setPlatform('win32');
  electronApp.packaged = true;
  Object.defineProperty(process, 'resourcesPath', { value: '/missing-update-resources', configurable: true });
  try {
    const service = launch('0.78.1');
    expect(autoUpdater.autoDownload).toBe(false);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
    vi.spyOn(autoUpdater, 'checkForUpdates').mockImplementation(async () => {
      autoUpdater.emit('update-available', { version: '0.78.2' } as never);
      return null;
    });
    await service.checkForUpdatesWithUI();
    expect(dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('0.78.2') }));
    expect(electronApp.sent.some(m => m.channel.startsWith('update-toast:'))).toBe(false);
    downloaded('0.78.2');
    expect(readyToast()).toBeUndefined();
    (service as unknown as { performQuitAndInstall(): void }).performQuitAndInstall();
    // The install steps run from setImmediate, so let them start before asserting they did not.
    await new Promise(resolve => setImmediate(resolve));
    expect(quitSteps.stopAllBackendTerminals).not.toHaveBeenCalled();

    configPresent.mockReturnValueOnce(true);
    launch('0.78.1');
    expect(autoUpdater.autoDownload).toBe(true);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
    downloaded('0.78.2');
    expect(readyToast()).toBeDefined();
  } finally {
    electronApp.packaged = false;
    if (descriptor) Object.defineProperty(process, 'resourcesPath', descriptor);
    else Reflect.deleteProperty(process, 'resourcesPath');
  }
});

it('refuses older releases through launch, repeated checks, and channel changes', async () => {
  const dependency = autoUpdater as unknown as { isUpdateAvailable(info: { version: string }): Promise<boolean> };
  for (let launch = 0; launch < 2; launch++) {
    const service = new AutoUpdaterService();
    for (const channel of ['stable', 'alpha', 'stable', 'stable']) {
      settings.channel = channel;
      service.reconfigureFeedURL();
      expect(autoUpdater.allowDowngrade).toBe(false);
      expect(await dependency.isUpdateAvailable({ version: '0.77.5' })).toBe(false);
      expect(await dependency.isUpdateAvailable({ version: '0.78.2' })).toBe(true);
    }
    autoUpdater.removeAllListeners();
  }
});

// Installing removes the app's before-quit listener, so nothing else stops them.
it('stops extension-started commands before installing an update', async () => {
  const order: string[] = [];
  quitSteps.stopAllBackendTerminals.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    order.push('commands stopped');
  });
  analytics.destroy.mockImplementation(async () => { order.push('analytics stopped'); });
  vi.spyOn(autoUpdater, 'quitAndInstall').mockImplementation(() => { order.push('install'); });

  const service = new AutoUpdaterService();
  (service as unknown as { performQuitAndInstall(): void }).performQuitAndInstall();

  await vi.waitFor(() => expect(order).toContain('install'));
  expect(order).toEqual(['commands stopped', 'analytics stopped', 'install']);
});

// quit-and-install strips before-quit, so the window close guard needs its own
// signal or an unsaved-changes prompt holds the install back.
it('turns off the unsaved-changes close prompt before installing an update', async () => {
  let promptOffAtInstall: boolean | undefined;
  const install = vi.spyOn(autoUpdater, 'quitAndInstall').mockImplementation(() => {
    promptOffAtInstall = isInstallingUpdate();
  });
  const service = new AutoUpdaterService();
  (service as unknown as { performQuitAndInstall(): void }).performQuitAndInstall();
  await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
  expect(promptOffAtInstall).toBe(true);
});


it.each(['throws', 'rejects'] as const)('still installs when analytics shutdown %s', async (failure) => {
  analytics.destroy.mockImplementation(() => {
    if (failure === 'throws') throw new Error('analytics unavailable');
    return Promise.reject(new Error('analytics unavailable'));
  });
  const install = vi.spyOn(autoUpdater, 'quitAndInstall').mockImplementation(() => {});
  const service = new AutoUpdaterService();
  (service as unknown as { performQuitAndInstall(): void }).performQuitAndInstall();
  await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
  expect(quitSteps.stopAllBackendTerminals).toHaveBeenCalledOnce();
});

it('waits for analytics but installs after its five-second shutdown deadline', async () => {
  vi.useFakeTimers();
  analytics.destroy.mockImplementation(() => new Promise(() => {}));
  const install = vi.spyOn(autoUpdater, 'quitAndInstall').mockImplementation(() => {});
  const service = new AutoUpdaterService();
  (service as unknown as { performQuitAndInstall(): void }).performQuitAndInstall();
  await vi.waitFor(() => expect(analytics.destroy).toHaveBeenCalledOnce());
  expect(install).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(install).toHaveBeenCalledOnce();
  expect(quitSteps.stopAllBackendTerminals).toHaveBeenCalledOnce();
});

// #2059: the silent NSIS run hides every way it can fail, and the app never
// checked that the version changed, so the same silent install repeated on
// every launch.
it('opens the Windows installer on the relaunch after a silent install left the old version in place', async () => {
  setPlatform('win32');
  const install = vi.spyOn(autoUpdater, 'quitAndInstall').mockImplementation(() => {});
  const relaunch = (service: AutoUpdaterService) =>
    (service as unknown as { performQuitAndInstall(): void }).performQuitAndInstall();

  let service = launch('0.83.0');
  downloaded('0.84.5');
  expect(readyToast()).toMatchObject({ version: '0.84.5', previousInstallFailed: false, installerWillBeVisible: false });
  relaunch(service);
  await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(1));
  expect(install).toHaveBeenLastCalledWith(true, true);

  // The next launch is still 0.83.0: the installer did not replace the app.
  service = launch('0.83.0');
  downloaded('0.84.5');
  expect(readyToast()).toMatchObject({ previousInstallFailed: true, installerWillBeVisible: true });
  relaunch(service);
  await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(2));
  expect(install).toHaveBeenLastCalledWith(false, true);

  // Once a launch runs the new version the record is gone and installs are silent again.
  service = launch('0.84.5');
  expect(persisted.has('updateInstallAttempt')).toBe(false);
  downloaded('0.85.0');
  expect(readyToast()).toMatchObject({ previousInstallFailed: false });
  relaunch(service);
  await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(3));
  expect(install).toHaveBeenLastCalledWith(true, true);
});

it('reports an install-on-quit that left the old version in place, once per launch', () => {
  vi.useFakeTimers();
  setPlatform('win32');

  launch('0.83.0');
  downloaded('0.84.5');
  for (const listener of [...electronApp.quitListeners]) listener({}, 0);

  const service = launch('0.83.0');
  service.startAutoUpdateCheck();
  service.startAutoUpdateCheck();
  service.stopAutoUpdateCheck();

  const reports = analytics.sendEvent.mock.calls.filter(([event, properties]) =>
    event === 'update_error' && properties?.stage === 'install');
  expect(reports).toHaveLength(1);
  expect(reports[0][1]).toMatchObject({
    error_type: 'not_applied',
    platform: 'win32',
    install_mode: 'silent',
    install_trigger: 'quit',
    attempts: '1',
  });
});

it('does not record a hand-off when the app quits with nothing downloaded or with a failure exit code', () => {
  launch('0.83.0');
  for (const listener of [...electronApp.quitListeners]) listener({}, 0);
  expect(persisted.has('updateInstallAttempt')).toBe(false);

  launch('0.83.0');
  downloaded('0.84.5');
  for (const listener of [...electronApp.quitListeners]) listener({}, 1);
  expect(persisted.has('updateInstallAttempt')).toBe(false);
});
