import { autoUpdater } from 'electron-updater';
import { app, BrowserWindow, dialog } from 'electron';
import log from 'electron-log/main';
import * as fs from 'fs';
import * as path from 'path';
import { getReleaseChannel, store } from '../utils/store';
import { safeHandle, safeOn } from '../utils/ipcRegistry';
import { AnalyticsService } from './analytics/AnalyticsService';
import { boundedAnalyticsShutdown } from './analytics/boundedAnalyticsShutdown';
import { hasActiveStreamingSessions } from '../ipc/SessionStateHandlers';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { getDatabase } from '../database/initialize';
import { stopAllBackendTerminals } from '../extensions/backendTerminals';
import {
  categorizeDownloadDuration,
  classifyUpdateError,
  isFlatpak,
  isWindowsRenameLockError,
  planDownloadCompletedEmit,
  planUpdateErrorEmit,
  EMPTY_UPDATE_ANALYTICS_STATE,
  type UpdateAnalyticsState,
} from './autoUpdaterUtils';
import { installAtomFeedFilter } from './electronUpdaterPatch';
import { markInstallingUpdate } from '../window/windowState';
import { createWindowsSignatureVerifier } from './windowsSignatureVerifier';
import {
  chooseInstallMode,
  describeInstallFailure,
  recordInstallHandoff,
  resolvePreviousInstall,
  type InstallAttemptStorage,
  type InstallMode,
  type InstallTrigger,
  type UpdateInstallAttempt,
} from './updateInstallAttempt';
import type { NsisUpdater } from 'electron-updater';

// Install the atom-feed filter before any AutoUpdaterService is constructed
// (which is the first thing that triggers electron-updater to read the feed).
installAtomFeedFilter();

// Re-export the pure utilities so callers that already pulled them from this
// module keep working. Unit tests should import from `autoUpdaterUtils`
// directly to avoid the Electron app-global load chain.
export { classifyUpdateError, categorizeDownloadDuration, isWindowsRenameLockError };

// Reminder suppression duration: 24 hours
const REMINDER_SUPPRESSION_DURATION_MS = 24 * 60 * 60 * 1000;
const GITHUB_UPDATE_PROVIDER = {
  provider: 'github' as const,
  owner: 'nimbalyst',
  repo: 'nimbalyst'
};

// classifyUpdateError, categorizeDownloadDuration, isWindowsRenameLockError
// moved to ./autoUpdaterUtils so unit tests can import them without pulling
// in this module's Electron-app-global load chain (see #245). Alias keeps
// the original call-site name (`getDurationCategory`) in scope.
const getDurationCategory = categorizeDownloadDuration;

const installAttemptStorage: InstallAttemptStorage = {
  read: () => store.get('updateInstallAttempt'),
  write: (attempt) => store.set('updateInstallAttempt', attempt),
  clear: () => store.delete('updateInstallAttempt'),
};

export class AutoUpdaterService {
  private updateCheckInterval: NodeJS.Timeout | null = null;
  private isCheckingForUpdate = false;
  private isManualCheck = false; // Track if this is a user-initiated check (for showing up-to-date toast)
  private static isUpdating = false;
  private pendingUpdateInfo: { version: string; releaseNotes?: string; releaseDate?: string } | null = null;
  private downloadStartTime: number | null = null; // Track download start time for duration analytics
  private downloadRetryAttempted = false; // Windows EPERM rename retry guard (one retry per user-initiated download)
  // Dedup for the two analytics events driven by the hourly poll rather than by
  // a user action -- `update_error` and `update_download_completed`. Both fired
  // once per poll before this: a flapping network re-emitted every hour, and a
  // pending-but-uninstalled update re-emitted `update-downloaded` from cache
  // every hour. Transitions are pure and live in autoUpdaterUtils so they can be
  // tested without an Electron app global.
  private updateAnalytics: UpdateAnalyticsState = EMPTY_UPDATE_ANALYTICS_STATE;
  // Version of the installer electron-updater currently holds. Set by
  // `update-downloaded`; a hand-off is only recorded when this is set.
  private downloadedVersion: string | null = null;
  // An earlier hand-off from this installed version that did not replace the
  // app (#2059). Null when the last hand-off took or there was none.
  private failedInstallAttempt: UpdateInstallAttempt | null = null;
  private readonly checkOnly: boolean;

  constructor() {
    // Configure electron-updater logger
    log.transports.file.level = 'info';
    autoUpdater.logger = log;

    // Configure auto-updater. autoDownload=true: both background polls and the
    // manual "Check for Updates" trigger download immediately, then surface a
    // single "Ready to install" toast. Per maintainer direction on #327.
    // A Windows directory build can query the feed but has no installer configuration.
    this.checkOnly = process.platform === 'win32' && app.isPackaged === true
      && !fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'));
    autoUpdater.autoDownload = !this.checkOnly;
    autoUpdater.autoInstallOnAppQuit = !this.checkOnly;

    // electron-updater's stock Authenticode check times out at 20s, which a
    // freshly downloaded installer can exceed while Defender scans it.
    if (process.platform === 'win32') {
      (autoUpdater as NsisUpdater).verifyUpdateCodeSignature = createWindowsSignatureVerifier(log);
    }

    // Configure feed URL based on release channel
    this.configureFeedURL();

    this.checkPreviousInstall();

    // Set up event handlers
    this.setupEventHandlers();

    // Set up IPC handlers for renderer communication
    this.setupIpcHandlers();
  }

  private configureFeedURL() {
    const channel = getReleaseChannel();

    log.info(`Configuring ${channel} channel updates from GitHub`);
    autoUpdater.allowPrerelease = channel === 'alpha';
    autoUpdater.channel = channel === 'alpha' ? 'alpha' : 'latest';
    // electron-updater's channel setter enables downgrades. Reset AFTER the
    // assignment on every launch and channel change (the policy from PR #811).
    autoUpdater.allowDowngrade = false;
    autoUpdater.setFeedURL(GITHUB_UPDATE_PROVIDER);
  }

  /**
   * Did the last hand-off to the installer replace the app? The installer runs
   * after this process is gone, so the only evidence is the version of the
   * next launch. Wrapped so a settings read failure cannot block startup.
   */
  private checkPreviousInstall() {
    try {
      const outcome = resolvePreviousInstall(installAttemptStorage, app.getVersion());
      if (outcome.status === 'applied') {
        log.info(
          `Update install confirmed: now ${app.getVersion()} (was ${outcome.attempt.fromVersion}, ` +
          `target ${outcome.attempt.targetVersion}, ${outcome.attempt.attempts} hand-off(s))`
        );
      } else if (outcome.status === 'not-applied') {
        this.failedInstallAttempt = outcome.attempt;
        log.warn(
          `Update install did not apply: still ${app.getVersion()} after ${outcome.attempt.attempts} hand-off(s) ` +
          `to the ${outcome.attempt.targetVersion} installer (last: ${outcome.attempt.lastMode}, ` +
          `on ${outcome.attempt.lastTrigger}, ${new Date(outcome.attempt.lastAttemptAt).toISOString()}); ` +
          `app at ${process.execPath}`
        );
      }
    } catch (err) {
      log.warn('Failed to check the previous update install:', err);
    }
  }

  /** Record a hand-off to the installer so the next launch can tell whether it took. */
  private recordHandoff(mode: InstallMode, trigger: InstallTrigger) {
    if (!this.downloadedVersion) return;
    try {
      const attempt = recordInstallHandoff(installAttemptStorage, {
        targetVersion: this.downloadedVersion,
        fromVersion: app.getVersion(),
        mode,
        trigger,
        now: Date.now(),
      });
      log.info(
        `Handing off to the ${attempt.targetVersion} installer (${mode}, on ${trigger}, hand-off ${attempt.attempts})`
      );
    } catch (err) {
      log.warn('Failed to record the update install hand-off:', err);
    }
  }

  private setupEventHandlers() {
    // electron-updater installs a downloaded update when the app quits
    // normally (autoInstallOnAppQuit). That hand-off is silent on every
    // platform, so record it here; quit-and-install records its own.
    app.on('quit', (_event, exitCode) => {
      if (exitCode !== 0 || AutoUpdaterService.isUpdating || !autoUpdater.autoInstallOnAppQuit) return;
      this.recordHandoff('silent', 'quit');
    });

    autoUpdater.on('checking-for-update', () => {
      log.info('Checking for update...');
      this.isCheckingForUpdate = true;
      this.sendToAllWindows('update-checking');
    });

    autoUpdater.on('update-available', async (info) => {
      log.info('Update available:', info);
      this.isCheckingForUpdate = false;
      // Deliberately does NOT clear the error dedup key. Clearing it here is
      // what let a flapping network re-emit `update_error` on every hourly
      // poll (error -> success -> error -> ...), for 182,624 events in 30 days.
      const manual = this.isManualCheck;
      this.isManualCheck = false;
      if (this.checkOnly) {
        if (manual) {
          void dialog.showMessageBox({
            type: 'info',
            message: `Nimbalyst ${info.version} is available`,
            detail: 'This build can check for updates. Install the new version separately.',
          });
        }
        return;
      }

      let releaseNotes = info.releaseNotes as string | undefined;
      const channel = getReleaseChannel();
      log.info(`Release channel: ${channel}, releaseNotes present: ${Boolean(releaseNotes)}`);

      log.info(`Final releaseNotes being sent to window: "${releaseNotes?.substring(0, 100)}..."`);

      // Store pending update info for later use
      this.pendingUpdateInfo = {
        version: info.version,
        releaseNotes: releaseNotes,
        releaseDate: info.releaseDate
      };

      // With autoDownload=true the download starts immediately. Per maintainer
      // direction on #327 we no longer surface an "Update Available" toast - the
      // download runs in the background and only the "Ready to install" toast
      // (update-downloaded) is shown. The update-available event is still
      // broadcast so renderer state stays in sync.
      this.sendToAllWindows('update-available', info);
    });

    autoUpdater.on('update-not-available', (info) => {
      log.info('Update not available:', info);
      this.isCheckingForUpdate = false;
      // See the note in `update-available`: a successful check must not re-arm
      // the `update_error` dedup key.
      // Only show up-to-date toast for manual (user-initiated) checks
      if (this.isManualCheck) {
        this.sendToFrontmostWindow('update-toast:up-to-date');
        this.isManualCheck = false;
      }
      this.sendToAllWindows('update-not-available', info);
    });

    autoUpdater.on('error', (err) => {
      log.error('Update error:', err);
      this.isCheckingForUpdate = false;
      // Capture before reset so the suppression below can distinguish
      // user-initiated checks from the hourly background poll.
      const wasManualCheck = this.isManualCheck;
      this.isManualCheck = false;

      // Windows-only: antivirus often holds a transient handle on the freshly
      // downloaded installer, so electron-updater's temp -> final rename throws
      // EPERM. Clean the pending dir and retry once after a short delay.
      const wasDownloading = this.downloadStartTime !== null;
      if (!this.checkOnly && wasDownloading && !this.downloadRetryAttempted && isWindowsRenameLockError(err)) {
        this.downloadRetryAttempted = true;
        log.warn('Windows rename lock during update; cleaning pending dir and retrying once');
        this.cleanupWindowsPendingDirectory();
        setTimeout(() => {
          autoUpdater.downloadUpdate().catch(retryErr => {
            log.error('Retry of downloadUpdate failed:', retryErr);
          });
        }, 3000);
        return;
      }

      // Track update error - determine stage based on context
      // If downloadStartTime is set, we were downloading; otherwise it was a check error
      const stage = wasDownloading ? 'download' : 'check';
      const errorType = classifyUpdateError(err);
      const errorPlan = planUpdateErrorEmit(this.updateAnalytics, stage, errorType);
      this.updateAnalytics = errorPlan.next;
      if (errorPlan.emit) {
        AnalyticsService.getInstance().sendEvent('update_error', {
          stage,
          error_type: errorType,
          release_channel: getReleaseChannel()
        });
      }
      this.downloadStartTime = null;
      this.downloadRetryAttempted = false;

      // Suppress the user-facing toast for transient network errors on
      // automatic background checks (#56). Users on networks that can't
      // resolve the update endpoint (LAN-only, captive portal, restrictive
      // firewall) were getting an "Update Error: net::ERR_NAME_NOT_RESOLVED"
      // toast every hour because the auto-updater retries on a 60-minute
      // schedule. The error is still logged and reported to analytics.
      // Manual checks (`Check for Updates` menu item) and download errors
      // still surface so the user gets feedback when they asked for it
      // or are mid-download.
      //
      // Same treatment for `release_pending` (404 on `latest-*.yml`): the
      // release workflow pushes the tag minutes before it uploads metadata,
      // so every alpha client polling during the build window would otherwise
      // see "Cannot find latest-mac.yml ... HttpError: 404" -- functionally
      // identical to "no update available". Background polls get nothing;
      // manual checks get a friendly "release is being published" toast
      // instead of the raw HttpError dump.
      const isTransientCheckError =
        stage === 'check' &&
        (errorType === 'network' || errorType === 'release_pending') &&
        !wasManualCheck;
      if (!isTransientCheckError) {
        const message =
          errorType === 'release_pending'
            ? 'A new release is being published. Check back in a few minutes.'
            : err.message;
        this.sendToFrontmostWindow('update-toast:error', { message });
      }

      this.sendToAllWindows('update-error', err.message);
    });

    autoUpdater.on('download-progress', (progressObj) => {
      let logMessage = `Download speed: ${progressObj.bytesPerSecond}`;
      logMessage = `${logMessage} - Downloaded ${progressObj.percent}%`;
      logMessage = `${logMessage} (${progressObj.transferred}/${progressObj.total})`;
      log.info(logMessage);

      // Send progress to frontmost window via toast system
      this.sendToFrontmostWindow('update-toast:progress', {
        bytesPerSecond: progressObj.bytesPerSecond,
        percent: progressObj.percent,
        transferred: progressObj.transferred,
        total: progressObj.total
      });

      this.sendToAllWindows('update-download-progress', progressObj);
    });

    autoUpdater.on('update-downloaded', (info) => {
      if (this.checkOnly) return;
      log.info('Update downloaded:', info);
      this.downloadedVersion = info.version;

      // Track download completed with duration. Deduped per version: once a
      // download is pending, electron-updater re-emits this event from cache on
      // every hourly poll until the user restarts to install, so an undeduped
      // emit is one event per hour of uptime rather than one per download.
      const downloadDuration = this.downloadStartTime ? Date.now() - this.downloadStartTime : 0;
      const downloadPlan = planDownloadCompletedEmit(this.updateAnalytics, info.version);
      this.updateAnalytics = downloadPlan.next;
      if (downloadPlan.emit) {
        AnalyticsService.getInstance().sendEvent('update_download_completed', {
          release_channel: getReleaseChannel(),
          new_version: info.version,
          duration_category: getDurationCategory(downloadDuration)
        });
      }
      this.downloadStartTime = null;

      // Reset retry guard now that we have a successful download in pending
      this.downloadRetryAttempted = false;

      // Send ready notification to frontmost window via toast system
      this.sendToFrontmostWindow('update-toast:show-ready', {
        version: info.version,
        // #2059: an earlier hand-off from this installed version did not take.
        previousInstallFailed: this.failedInstallAttempt != null,
        installerWillBeVisible: chooseInstallMode(process.platform, this.failedInstallAttempt) === 'interactive'
      });

      this.sendToAllWindows('update-downloaded', info);
    });
  }

  /**
   * Compute the electron-updater pending download directory on Windows.
   * Mirrors electron-updater's path resolution: `${baseCachePath}\${appName}-updater\pending`,
   * where baseCachePath on Windows is %LOCALAPPDATA% and appName is `app.getName()`.
   */
  private getWindowsPendingDirectory(): string | null {
    if (process.platform !== 'win32') return null;
    const baseCachePath = process.env['LOCALAPPDATA'] || path.join(app.getPath('home'), 'AppData', 'Local');
    return path.join(baseCachePath, `${app.getName()}-updater`, 'pending');
  }

  /**
   * Delete the pending download directory on Windows. Stale or AV-locked files
   * here are the most common cause of EPERM on the final temp -> installer rename.
   * Non-fatal: best-effort, logs and continues on failure.
   */
  private cleanupWindowsPendingDirectory(): void {
    const pendingDir = this.getWindowsPendingDirectory();
    if (!pendingDir) return;
    try {
      if (fs.existsSync(pendingDir)) {
        log.info(`Removing stale pending update directory: ${pendingDir}`);
        fs.rmSync(pendingDir, { recursive: true, force: true });
      }
    } catch (err) {
      log.warn('Failed to clean pending update directory:', err);
    }
  }

  /**
   * Get the frontmost (focused) window, or the first workspace window if no window is focused
   */
  private getFrontmostWindow(): BrowserWindow | null {
    // First try to get the focused window
    const focused = BrowserWindow.getFocusedWindow();
    if (focused && !focused.isDestroyed()) {
      return focused;
    }

    // Otherwise, find the first visible workspace window
    const allWindows = BrowserWindow.getAllWindows();
    for (const win of allWindows) {
      if (!win.isDestroyed() && win.isVisible()) {
        // Check if it's a workspace window (not update window, settings window, etc.)
        const url = win.webContents.getURL();
        if (!url.includes('mode=') || url.includes('mode=workspace')) {
          return win;
        }
      }
    }

    // Last resort: return the first visible window
    return allWindows.find(w => !w.isDestroyed() && w.isVisible()) || null;
  }

  /**
   * Send a message to the frontmost window
   */
  private sendToFrontmostWindow(channel: string, data?: any) {
    const window = this.getFrontmostWindow();
    if (window && !window.isDestroyed()) {
      log.info(`Sending ${channel} to frontmost window`);
      window.webContents.send(channel, data);
    } else {
      log.warn(`No frontmost window available to send ${channel}`);
    }
  }

  /**
   * Close the database and release the PID lock before force-quitting.
   * quitAndInstall() bypasses the before-quit handler, so the normal
   * cleanup in index.ts never runs. Without this, a stale lock file
   * persists and blocks relaunch -- especially after a system reboot
   * where the old PID gets reused by a different process.
   */
  private async closeDatabaseBeforeQuit() {
    try {
      const db = getDatabase();
      if (db) {
        log.info('Closing database before quit-and-install...');
        const closePromise = db.close();
        const timeoutPromise = new Promise((resolve) => setTimeout(resolve, 2000));
        await Promise.race([closePromise, timeoutPromise]);
        log.info('Database closed before quit-and-install');
      }
    } catch (err) {
      log.warn('Database close failed before quit-and-install:', err);
    }

    // Fallback: if db.close() didn't release the lock (timeout or error),
    // delete the PID file directly so the next launch isn't blocked.
    try {
      const lockPath = path.join(app.getPath('userData'), 'nimbalyst-db.pid');
      if (fs.existsSync(lockPath)) {
        fs.unlinkSync(lockPath);
        log.info('Removed residual PID lock file');
      }
    } catch (lockErr) {
      log.warn('Failed to remove PID lock file:', lockErr);
    }
  }

  private performQuitAndInstall() {
    if (this.checkOnly) return;
    setImmediate(async () => {
      try {
        log.info('Performing quit and install...');

        // Persist open-window list BEFORE we tear listeners down. We remove
        // the index.ts `before-quit` handler below, which is what normally
        // calls saveSessionState() during a clean quit. Without saving here
        // the window-close cascade triggered by quitAndInstall() iterates
        // each window's WindowManager `close` handler, which deletes the
        // window from windowStates and re-saves session state minus that
        // window -- the last window ends up writing `{ windows: [] }`, so
        // no workspaces restore after the update relaunch (issue #232).
        //
        // Mark restarting first so those close handlers short-circuit their
        // own save (same path the MCP restart flow uses).
        try {
          const { setRestarting } = await import('../index');
          setRestarting(true);
          const { saveSessionState } = await import('../session/SessionState');
          await saveSessionState();
          log.info('Session state saved before quit-and-install');
        } catch (saveErr) {
          log.error('Failed to save session state before quit-and-install:', saveErr);
        }

        // Removing the `before-quit` listener below also skips the stop of
        // extension-started commands. Do it here, or their process groups
        // outlive the app and keep their ports through the update.
        try {
          await stopAllBackendTerminals();
        } catch (stopErr) {
          log.error('Failed to stop extension command terminals before quit-and-install:', stopErr);
        }

        // Keep telemetry failures out of the updater's relaunch fallback. This
        // also bounds initialization failures and a shutdown that never settles.
        const analyticsShutdown = await boundedAnalyticsShutdown(() => AnalyticsService.getInstance().destroy());
        if (analyticsShutdown !== 'complete') log.warn('Analytics shutdown before install:', analyticsShutdown);
        await this.closeDatabaseBeforeQuit();
        AutoUpdaterService.isUpdating = true;
        markInstallingUpdate();
        app.removeAllListeners('before-quit');
        app.removeAllListeners('window-all-closed');

        // Silent unless a hand-off from this installed version already failed.
        // A silent NSIS run auto-cancels its own retry and error prompts, so a
        // repeat would fail the same unseen way on every launch (#2059).
        const installMode = chooseInstallMode(process.platform, this.failedInstallAttempt);
        this.recordHandoff(installMode, 'relaunch');
        autoUpdater.quitAndInstall(installMode === 'silent', true);
      } catch (error) {
        log.error('Failed to quit and install:', error);
        AutoUpdaterService.isUpdating = true;
        markInstallingUpdate();
        app.removeAllListeners('before-quit');
        app.removeAllListeners('window-all-closed');
        app.relaunch();
        app.exit(0);
      }
    });
  }

  public reconfigureFeedURL() {
    this.configureFeedURL();
  }

  private setupIpcHandlers() {
    safeHandle('check-for-updates', async () => {
      if (this.isCheckingForUpdate) {
        return { checking: true };
      }

      try {
        const result = await autoUpdater.checkForUpdatesAndNotify();
        return result;
      } catch (error) {
        log.error('Failed to check for updates:', error);
        throw error;
      }
    });

    safeHandle('download-update', async () => {
      if (this.checkOnly) return { success: false, error: 'This build only checks for updates.' };
      try {
        await autoUpdater.downloadUpdate();
        return { success: true };
      } catch (error) {
        log.error('Failed to download update:', error);
        throw error;
      }
    });

    safeHandle('quit-and-install', () => {
      // Reuse the same quit flow as performQuitAndInstall
      this.performQuitAndInstall();
    });

    safeHandle('get-current-version', () => {
      return app.getVersion();
    });

    // Toast-based update IPC handlers
    safeOn('update-toast:download', async () => {
      if (this.checkOnly) return;
      try {
        log.info('Update toast: Starting download...');

        // Track download started (user action tracking is done in renderer)
        this.downloadStartTime = Date.now();
        this.downloadRetryAttempted = false;
        AnalyticsService.getInstance().sendEvent('update_download_started', {
          release_channel: getReleaseChannel(),
          new_version: this.pendingUpdateInfo?.version || 'unknown'
        });

        // Windows: clear out any stale/locked installer left in the pending dir
        // before starting a fresh download, to avoid EPERM on the final rename.
        this.cleanupWindowsPendingDirectory();

        // In test mode, skip the actual download (tests will manually trigger progress)
        if (process.env.NODE_ENV !== 'test' && process.env.PLAYWRIGHT !== '1') {
          // Re-check for the latest version before downloading in case a newer update
          // was released while the update window was sitting idle
          await this.checkAndDownloadLatest();
        } else {
          log.info('Test mode: Skipping actual download');
        }
      } catch (error) {
        log.error('Failed to download update from toast:', error);

        // Track download error. Shares the dedup state with the `error` handler
        // above -- this path had none, so a user retrying a failing download
        // from the toast emitted one event per click.
        const errorType = classifyUpdateError(error instanceof Error ? error : new Error(String(error)));
        const errorPlan = planUpdateErrorEmit(this.updateAnalytics, 'download', errorType);
        this.updateAnalytics = errorPlan.next;
        if (errorPlan.emit) {
          AnalyticsService.getInstance().sendEvent('update_error', {
            stage: 'download',
            error_type: errorType,
            release_channel: getReleaseChannel()
          });
        }

        this.sendToFrontmostWindow('update-toast:error', {
          message: error instanceof Error ? error.message : 'Unknown error'
        });
      }
    });

    safeOn('update-toast:install', () => {
      if (this.checkOnly) return;
      log.info('Update toast: Installing update...');

      // Track install initiated
      AnalyticsService.getInstance().sendEvent('update_install_initiated', {
        new_version: this.pendingUpdateInfo?.version || 'unknown'
      });

      this.performQuitAndInstall();
    });

    // Check if any AI sessions are currently active
    safeHandle('update:has-active-sessions', () => {
      return { hasActiveSessions: hasActiveStreamingSessions() };
    });

    // Deferred install: wait for all AI sessions to finish, then install
    safeOn('update-toast:install-when-idle', () => {
      if (this.checkOnly) return;
      log.info('Update toast: Deferring install until AI sessions finish...');

      AnalyticsService.getInstance().sendEvent('update_install_deferred', {
        new_version: this.pendingUpdateInfo?.version || 'unknown'
      });

      // Subscribe to session state changes to detect when all sessions complete
      const stateManager = getSessionStateManager();
      const unsubscribe = stateManager.subscribe((event) => {
        if (event.type === 'session:completed' || event.type === 'session:interrupted') {
          // Check if there are still active sessions
          if (!hasActiveStreamingSessions()) {
            log.info('Update toast: All AI sessions finished, proceeding with install');
            unsubscribe();
            // Notify renderer that we're about to install
            this.sendToFrontmostWindow('update-toast:sessions-finished');
            // Small delay to let the user see the transition
            setTimeout(() => {
              this.performQuitAndInstall();
            }, 1500);
          }
        }
      });
    });

    // Reminder suppression handlers
    safeHandle('update:check-reminder-suppression', (_event, version: string) => {
      const dismissedVersion = store.get('updateDismissedVersion');
      const dismissedAt = store.get('updateDismissedAt') as number | undefined;

      if (dismissedVersion !== version) {
        // Different version, don't suppress
        return { suppressed: false };
      }

      if (!dismissedAt) {
        return { suppressed: false };
      }

      const timeSinceDismissal = Date.now() - dismissedAt;
      if (timeSinceDismissal < REMINDER_SUPPRESSION_DURATION_MS) {
        log.info(`Update reminder suppressed for version ${version} (${Math.round(timeSinceDismissal / 1000 / 60)} minutes ago)`);
        return { suppressed: true };
      }

      // Suppression expired
      return { suppressed: false };
    });

    safeHandle('update:set-reminder-suppression', (_event, version: string) => {
      store.set('updateDismissedVersion', version);
      store.set('updateDismissedAt', Date.now());
      log.info(`Update reminder suppressed for version ${version}`);
      // User action tracking is done in renderer
      return { success: true };
    });
  }

  private sendToAllWindows(channel: string, data?: any) {
    BrowserWindow.getAllWindows().forEach(window => {
      window.webContents.send(channel, data);
    });
  }

  /**
   * Report a hand-off that did not replace the app. Sent from here rather
   * than the constructor because analytics is not initialized at module load.
   */
  private reportFailedInstall() {
    if (!this.failedInstallAttempt) return;
    const plan = planUpdateErrorEmit(this.updateAnalytics, 'install', 'not_applied');
    this.updateAnalytics = plan.next;
    if (!plan.emit) return;
    AnalyticsService.getInstance().sendEvent('update_error', {
      stage: 'install',
      error_type: 'not_applied',
      release_channel: getReleaseChannel(),
      platform: process.platform,
      ...describeInstallFailure(this.failedInstallAttempt, Date.now())
    });
  }

  public startAutoUpdateCheck(intervalMinutes = 60) {
    if (isFlatpak()) {
      log.info('Skipping auto-update checks: updates are managed by Flatpak');
      return;
    }

    this.reportFailedInstall();

    // Initial check after 30 seconds
    setTimeout(() => {
      this.checkForUpdates();
    }, 30000);

    // Set up periodic checks
    this.updateCheckInterval = setInterval(() => {
      this.checkForUpdates();
    }, intervalMinutes * 60 * 1000);
  }

  public stopAutoUpdateCheck() {
    if (this.updateCheckInterval) {
      clearInterval(this.updateCheckInterval);
      this.updateCheckInterval = null;
    }
  }

  public static isUpdatingApp(): boolean {
    return AutoUpdaterService.isUpdating;
  }

  public async checkForUpdates() {
    if (isFlatpak()) return;
    if (this.isCheckingForUpdate) {
      log.info('Already checking for updates, skipping...');
      return;
    }

    try {
      log.info('Checking for updates...');
      await autoUpdater.checkForUpdatesAndNotify();
    } catch (error) {
      log.error('Failed to check for updates:', error);
    }
  }

  public async checkForUpdatesWithUI() {
    if (this.isCheckingForUpdate) {
      // Already checking, don't show anything - the checking toast is already visible
      return;
    }

    if (isFlatpak()) {
      log.info('Skipping manual update check: updates are managed by Flatpak');
      this.sendToFrontmostWindow('update-toast:error', {
        message: 'Updates are managed by Flatpak. Run "flatpak update" or use your software center.'
      });
      return;
    }

    // In dev mode (not packaged), electron-updater skips the check without firing events
    // Show appropriate feedback to the user
    if (!app.isPackaged) {
      log.info('Skipping update check in dev mode (app not packaged)');
      this.sendToFrontmostWindow('update-toast:checking');
      // Brief delay so user sees the checking state, then show error
      setTimeout(() => {
        this.sendToFrontmostWindow('update-toast:error', {
          message: 'Update checking is not available in development mode'
        });
      }, 500);
      return;
    }

    // Mark this as a manual check so the event handlers know to show UI feedback
    this.isManualCheck = true;

    // A check-only hit is reported by an informational dialog with no installer action.
    if (!this.checkOnly) this.sendToFrontmostWindow('update-toast:checking');

    try {
      // checkForUpdates() will fire either 'update-available' or 'update-not-available' events
      // The event handlers will send the appropriate toast messages
      await autoUpdater.checkForUpdates();
    } catch (error) {
      log.error('Failed to check for updates:', error);
      this.isManualCheck = false;
      this.sendToFrontmostWindow('update-toast:error', {
        message: error instanceof Error ? error.message : 'Failed to check for updates'
      });
    }
  }

  private async checkAndDownloadLatest() {
    try {
      // Previously this method called `autoUpdater.checkForUpdates()` immediately
      // before `downloadUpdate()` to "get the absolute latest version" - but on
      // macOS each `checkForUpdates()` call spins up a new Squirrel.Mac proxy
      // server, and the new proxy tears down the prior one that the original
      // `update-available` event had already handed Squirrel's `SQRLUpdater` a
      // reference to. By the time `quitAndInstall` fires, Squirrel's internal
      // downloader points at a closed proxy and rejects the install with
      // "The command is disabled and cannot be executed." adambhenry hit
      // exactly this on macOS arm64 (#245); the race is sensitive to process
      // scheduling so arm64 reproduces it more reliably than x86_64.
      //
      // The `update-available` event has already populated `pendingUpdateInfo`
      // with the version that triggered this download path. Go straight to
      // `downloadUpdate()` and let the existing event handlers keep the toast
      // in sync. The single-check flow does not break the proxy lifecycle and
      // matches how Squirrel.Mac is documented to be driven.
      log.info('Starting update download (single-check path to avoid Squirrel.Mac proxy race)...');
      await autoUpdater.downloadUpdate();
    } catch (error) {
      log.error('Failed to download latest:', error);
      this.sendToFrontmostWindow('update-toast:error', {
        message: error instanceof Error ? error.message : 'Failed to download the update'
      });
    }
  }
}

// Export singleton instance
export const autoUpdaterService = new AutoUpdaterService();

// Test helpers - only used in test environment
if (process.env.NODE_ENV === 'test' || process.env.PLAYWRIGHT === '1') {
  safeHandle('test:trigger-update-available', (_event, updateInfo: { version: string; releaseNotes?: string; releaseDate?: string }) => {
    log.info('Test: Triggering update available');
    const focused = BrowserWindow.getFocusedWindow();
    const window = focused || BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.isVisible());
    if (window && !window.isDestroyed()) {
      window.webContents.send('update-toast:show-available', {
        currentVersion: app.getVersion(),
        newVersion: updateInfo.version,
        releaseNotes: updateInfo.releaseNotes || '',
        releaseDate: updateInfo.releaseDate
      });
    }
  });

  safeHandle('test:trigger-download-progress', (_event, progress: { bytesPerSecond: number; percent: number; transferred: number; total: number }) => {
    log.info(`Test: Triggering download progress ${progress.percent}%`);
    const focused = BrowserWindow.getFocusedWindow();
    const window = focused || BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.isVisible());
    if (window && !window.isDestroyed()) {
      window.webContents.send('update-toast:progress', progress);
    }
  });

  safeHandle('test:trigger-update-ready', (_event, updateInfo: { version: string }) => {
    log.info('Test: Triggering update ready');
    const focused = BrowserWindow.getFocusedWindow();
    const window = focused || BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.isVisible());
    if (window && !window.isDestroyed()) {
      window.webContents.send('update-toast:show-ready', {
        version: updateInfo.version
      });
    }
  });

  safeHandle('test:trigger-update-error', (_event, errorMessage: string) => {
    log.info('Test: Triggering update error');
    const focused = BrowserWindow.getFocusedWindow();
    const window = focused || BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.isVisible());
    if (window && !window.isDestroyed()) {
      window.webContents.send('update-toast:error', {
        message: errorMessage
      });
    }
  });

  safeHandle('test:trigger-update-checking', () => {
    log.info('Test: Triggering update checking');
    const focused = BrowserWindow.getFocusedWindow();
    const window = focused || BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.isVisible());
    if (window && !window.isDestroyed()) {
      window.webContents.send('update-toast:checking');
    }
  });

  safeHandle('test:trigger-update-up-to-date', () => {
    log.info('Test: Triggering up to date');
    const focused = BrowserWindow.getFocusedWindow();
    const window = focused || BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.isVisible());
    if (window && !window.isDestroyed()) {
      window.webContents.send('update-toast:up-to-date');
    }
  });

  safeHandle('test:clear-update-suppression', () => {
    log.info('Test: Clearing update suppression');
    store.delete('updateDismissedVersion');
    store.delete('updateDismissedAt');
  });
}
