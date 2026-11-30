// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({ channel: 'stable' }));
vi.mock('../../utils/store', () => ({ getReleaseChannel: () => settings.channel, store: {} }));
vi.mock('../../utils/ipcRegistry', () => ({ safeHandle: vi.fn(), safeOn: vi.fn() }));
vi.mock('electron', () => ({ app: { removeAllListeners: vi.fn(), getPath: () => '/nonexistent-user-data' }, BrowserWindow: {}, dialog: {} }));
vi.mock('electron-log/main', () => ({ default: { transports: { file: {} }, info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const analytics = vi.hoisted(() => ({ destroy: vi.fn<() => Promise<void>>() }));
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
import { AutoUpdaterService } from '../autoUpdater';

beforeEach(() => {
  autoUpdater.removeAllListeners();
  settings.channel = 'stable';
  analytics.destroy.mockReset().mockResolvedValue(undefined);
  quitSteps.stopAllBackendTerminals.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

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
