import { registerProviderCredentialHandlers } from './ProviderCredentialHandlers';
import { registerOpenAICompatibleHandlers } from './OpenAICompatibleHandlers';
import { registerCloudflareSandboxHandlers } from './CloudflareSandboxHandlers';
import { BrowserWindow, safeStorage, session, dialog } from 'electron';
import { getWindowIdForWindow, windowStates } from '../window/windowState';
import { applyAnalyticsEnabled } from '../services/analytics/applyAnalyticsEnabled';
import { safeHandle, safeOn } from '../utils/ipcRegistry';
import { deleteSecretFile, readSecretFile, writeSecretFile } from '../utils/fileUtils';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import {
    getWorkspaceState, updateWorkspaceState,
    getTheme, getThemeSync, getResolvedThemeSync, getThemeBackgroundColor,
    isCompletionSoundEnabled, setCompletionSoundEnabled,
    getCompletionSoundType, setCompletionSoundType, CompletionSoundType,
    getCompletionSoundCustomPath, setCompletionSoundCustomPath,
    getCompletionSoundVolume, setCompletionSoundVolume,
    getReleaseChannel, setReleaseChannel, ReleaseChannel,
    getRecentItems,
    getDefaultAIModel, setDefaultAIModel,
    getDefaultEffortLevel, setDefaultEffortLevel, getLastEffortByModel, recordEffortChoice,
    getDefaultThinkingMode, setDefaultThinkingMode,
    isAnalyticsEnabled,
    getSessionSyncConfig, setSessionSyncConfig, SessionSyncConfig,
    isExtensionDevToolsEnabled, setExtensionDevToolsEnabled,
    getAppSetting, setAppSetting,
    getAlphaFeatures, setAlphaFeatures,
    getBetaFeatures, setBetaFeatures,
    getEnableAllBetaFeatures, setEnableAllBetaFeatures,
    getDeveloperFeatures, setDeveloperFeatures, isDeveloperFeatureAvailable,
    isShowTrayIcon,
    setPreferredAgentLanguage,
    getMultiProjectMode, setMultiProjectMode,
    getOpenProjectPaths, setOpenProjectPaths,
    getActiveProjectPath, setActiveProjectPath,
    getRestorePreviousProjectsOnLaunch, setRestorePreviousProjectsOnLaunch,
    getOnboardingState, updateOnboardingState,
    isDeveloperMode, setDeveloperMode,
    isFeatureWalkthroughCompleted, setFeatureWalkthroughCompleted,
    isWorktreeOnboardingShown, setWorktreeOnboardingShown,
    getClaudeCodeSettings,
    getAttachmentStagingConfig,
    setAttachmentStagingConfig,
    setClaudeCodeProjectCommandsEnabled, setClaudeCodeUserCommandsEnabled,
    setClaudeCodeApiUpstreamUrl,
    getAgentWorkflowSourceSettings, getAgentWorkflowExportSettings,
    setAgentWorkflowSourceSettings, setAgentWorkflowExportSettings,
} from '../utils/store';
import { getEnhancedPath } from '../services/shellEnvironment';
import { logger } from '../utils/logger';
import { getSettingsService, isSettingKey } from '../services/SettingsService';
import { assertRendererMayWriteSetting } from '../../shared/settings/keys';
import { SessionNamingService } from '../services/SessionNamingService';
import { getDialogDefaultPath, rememberDialogSelection } from '../utils/dialogPaths';
import { SoundNotificationService } from '../services/SoundNotificationService';
import { autoUpdaterService } from '../services/autoUpdater';
import type { OnboardingState } from '../utils/store';
import { getCredentials, resetCredentials, generateQRPairingPayload, isUsingSecureStorage } from '../services/CredentialService';
import {
    isSyncProviderReady,
    onSyncStatusChange,
    triggerIncrementalSync, projectConfigSync,
    updateSleepPrevention,
} from '../services/SyncManager';
import { getDocSyncStatusForWorkspace } from '../file/WorkspaceWatcher';
import { transcriptBackfill } from '../services/sync/transcriptBackfill';
import * as StytchAuth from '../services/StytchAuthService';
import { getRestartSignalPath } from '../utils/appPaths';
import { TrayManager } from '../tray/TrayManager';
import { STYTCH_CONFIG } from '@nimbalyst/runtime/config/stytch';
import { type EffortLevel, parseEffortLevel, parseThinkingMode } from '@nimbalyst/runtime/ai/server/effortLevels';
import { repositoryManager } from '../services/RepositoryManager';
import {
    migratePersonalSyncProfiles,
    persistActivePersonalSyncProfile,
    switchPersonalSyncProfile,
} from '../services/PersonalSyncProfiles';
import { purgeOfflineCollabAccounts } from '../services/CollabOfflineAccountLifecycle';
import { listPersonalSyncDevices, updatePersonalSyncDevices } from '../services/PersonalSyncDevicesService';
import { decideMobileProjectPreselect } from '../services/MobileProjectPreselect';
import { recordProjectWalkOriginator } from '../services/ProjectWalkClaim';
import {
  getDefaultBackendModuleLifecycleDeps,
  syncDeveloperModeBackendModules,
} from '../extensions/backendModuleLifecycle';

// Track if we've subscribed to sync status changes
let syncStatusListenerSetup = false;

// Track if Stytch has been initialized
let stytchInitialized = false;

/**
 * Ensure Stytch is initialized based on current sync config.
 * This is called lazily when any Stytch IPC is invoked.
 */
function ensureStytchInitialized(): void {
    if (stytchInitialized) return;

    const config = STYTCH_CONFIG.live;

    logger.main.info('[SettingsHandlers] Lazy-initializing Stytch');

    StytchAuth.initializeStytchAuth({
        projectId: config.projectId,
        publicToken: config.publicToken,
        apiBase: config.apiBase,
    });

    stytchInitialized = true;
}

/**
 * Note the window a sign-in was started from, so the post-sign-in project walk
 * comes back to it. Sign-in finishes in an external browser, so by the time the
 * auth broadcast lands there is no focused window to infer this from.
 */
function rememberSignInWindow(event: Electron.IpcMainInvokeEvent): void {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window) recordProjectWalkOriginator(window.id, Date.now());
}

function parseAuthFlowOptions(
    value: unknown,
    fallbackIntent: StytchAuth.AuthIntent,
): StytchAuth.AuthFlowOptions {
    if (value === undefined) return { intent: fallbackIntent };
    if (!value || typeof value !== 'object') {
        throw new Error('Auth flow options must be an object');
    }
    const options = value as { intent?: unknown; targetPersonalOrgId?: unknown };
    if (!['sign-in', 'add-account', 'reauth'].includes(String(options.intent))) {
        throw new Error('Auth flow intent must be sign-in, add-account, or reauth');
    }
    if (options.targetPersonalOrgId !== undefined && typeof options.targetPersonalOrgId !== 'string') {
        throw new Error('targetPersonalOrgId must be a string');
    }
    if (options.intent === 'reauth' && !options.targetPersonalOrgId) {
        throw new Error('Reauth requires targetPersonalOrgId');
    }
    if (options.intent !== 'reauth' && options.targetPersonalOrgId) {
        throw new Error('targetPersonalOrgId is only valid for reauth');
    }
    return {
        intent: options.intent as StytchAuth.AuthIntent,
        targetPersonalOrgId: options.targetPersonalOrgId as string | undefined,
    };
}

/**
 * Get the local network IP address (for LAN access from mobile devices)
 */
function getLocalNetworkIP(): string | null {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        const iface = interfaces[name];
        if (!iface) continue;
        for (const info of iface) {
            // Skip internal (loopback) and non-IPv4 addresses
            if (info.internal || info.family !== 'IPv4') continue;
            // Return the first non-internal IPv4 address
            return info.address;
        }
    }
    return null;
}

export function registerSettingsHandlers() {
    registerProviderCredentialHandlers();
    registerOpenAICompatibleHandlers();
    registerCloudflareSandboxHandlers();
    // ============================================================
    // Flat-key SettingsService (per-key reads/writes + broadcast)
    //
    // The renderer hydrates every setting at startup via `settings:getAll`,
    // mutates via `settings:set`/`delete`, and stays in lockstep across windows
    // via the `settings:changed` broadcast emitted from SettingsService.notify.
    // See packages/electron/src/main/services/SettingsService.ts for the
    // authority model and packages/electron/src/shared/settings/keys.ts for
    // the key registry.
    // ============================================================
    const settingsService = getSettingsService();
    settingsService.init();

    safeHandle('settings:getAll', () => {
        return settingsService.getAll();
    });

    safeHandle('settings:set', (_event, key: string, value: unknown) => {
        if (!isSettingKey(key)) {
            // Reject loudly -- a renderer asking for an unknown key is a
            // registry/key mismatch we want to catch in dev, not paper over.
            throw new Error(`[settings:set] Unknown setting key: ${key}`);
        }
        assertRendererMayWriteSetting(key);
        settingsService.set(key, value as any);
        return { ok: true };
    });

    safeHandle('settings:delete', (_event, key: string) => {
        if (!isSettingKey(key)) {
            throw new Error(`[settings:delete] Unknown setting key: ${key}`);
        }
        assertRendererMayWriteSetting(key);
        settingsService.delete(key);
        return { ok: true };
    });

    // Generic app settings get/set (for extension storage)
    safeHandle('app-settings:get', (_event, key: string) => {
        return getAppSetting(key);
    });

    safeHandle('app-settings:set', (event, key: string, value: unknown) => {
        setAppSetting(key, value);
        // Broadcast to every OTHER window so cross-window state (e.g.
        // navigation-gutter customization) stays in lockstep without a reload.
        // Exclude the sender: it already applied the change locally before
        // invoking, and re-applying its own write would be redundant.
        const payload = { key, value };
        for (const win of BrowserWindow.getAllWindows()) {
            if (win.isDestroyed()) continue;
            if (win.webContents.id === event.sender.id) continue;
            win.webContents.send('app-settings:changed', payload);
        }
    });

    // Spellcheck toggle - controls Chromium's built-in spellchecker for all windows
    safeHandle('spellcheck:set-enabled', (_event, enabled: boolean) => {
        session.defaultSession.setSpellCheckerEnabled(enabled);
        setAppSetting('spellcheckEnabled', enabled);
    });

    // Preferred agent language. Persists to the electron-store and pushes
    // the new value into the runtime so providers pick it up on the next turn.
    safeHandle('preferred-agent-language:set', (_event, language: unknown) => {
        const value = typeof language === 'string' ? language : undefined;
        setPreferredAgentLanguage(value);
        SessionNamingService.getInstance().setLanguage(value);
    });

    safeHandle('preferred-agent-language:get', () => {
        return getAppSetting<string>('preferredAgentLanguage') ?? '';
    });

    // Get the enhanced PATH that Nimbalyst uses for spawning processes
    // This includes custom user paths, detected paths, and common system paths
    safeHandle('environment:get-enhanced-path', () => {
        return getEnhancedPath();
    });

    // ============================================================
    // Extension Secrets Storage (using safeStorage)
    // Keys are namespaced: nimbalyst:extensionId:key
    // ============================================================

    const SECRETS_DIR = 'extension-secrets';

    function getSecretsDir(): string {
        const userDataPath = app.getPath('userData');
        const secretsDir = path.join(userDataPath, SECRETS_DIR);
        if (!fs.existsSync(secretsDir)) {
            fs.mkdirSync(secretsDir, { recursive: true });
        }
        return secretsDir;
    }

    safeHandle('secrets:get', async (_event, key: string) => {
        if (!key) {
            throw new Error('Key is required for secrets:get');
        }

        const decrypt = (data: Buffer) =>
            safeStorage.isEncryptionAvailable()
                ? safeStorage.decryptString(data)
                : data.toString('utf8');

        try {
            return readSecretFile(getSecretsDir(), key, decrypt);
        } catch (error) {
            // A file exists but will not read back, which is a different
            // situation from "no secret stored" - that path returns null
            // without ever reaching here. Log it so a corrupt or undecryptable
            // secret is greppable rather than silently indistinguishable.
            logger.main.error(`[secrets:get] Failed to read existing secret for key ${key}:`, error);
            return null;
        }
    });

    safeHandle('secrets:set', async (_event, key: string, value: string) => {
        if (!key) {
            throw new Error('Key is required for secrets:set');
        }
        if (value === undefined || value === null) {
            throw new Error('Value is required for secrets:set');
        }

        try {
            if (safeStorage.isEncryptionAvailable()) {
                writeSecretFile(getSecretsDir(), key, safeStorage.encryptString(value));
            } else {
                // Fallback: save as plain text (with warning)
                logger.main.warn(`[secrets:set] safeStorage not available - saving secret without encryption`);
                writeSecretFile(getSecretsDir(), key, value);
            }
            logger.main.info(`[secrets:set] Secret saved for key: ${key}`);
        } catch (error) {
            logger.main.error(`[secrets:set] Failed to save secret for key ${key}:`, error);
            throw error;
        }
    });

    safeHandle('secrets:delete', async (_event, key: string) => {
        if (!key) {
            throw new Error('Key is required for secrets:delete');
        }

        try {
            deleteSecretFile(getSecretsDir(), key);
            logger.main.info(`[secrets:delete] Secret deleted for key: ${key}`);
        } catch (error) {
            logger.main.error(`[secrets:delete] Failed to delete secret for key ${key}:`, error);
            throw error;
        }
    });

    // Get sidebar width
    safeHandle('get-sidebar-width', (_event, workspacePath: string) => {
        if (!workspacePath) {
            throw new Error('workspacePath is required for get-sidebar-width');
        }
        return getWorkspaceState(workspacePath).sidebarWidth;
    });

    // Set sidebar width
    safeOn('set-sidebar-width', (_event, payload: { workspacePath: string; width: number }) => {
        if (!payload?.workspacePath) {
            logger.store.warn('[ipc] set-sidebar-width called without workspacePath');
            return;
        }
        updateWorkspaceState(payload.workspacePath, state => {
            state.sidebarWidth = payload.width;
        });
    });

    // Get theme (async)
    safeHandle('get-theme', () => {
        return getTheme();
    });

    // Get theme (sync) - for immediate HTML script use
    // CRITICAL: Must use getThemeSync() to resolve 'system' to actual theme
    safeOn('get-theme-sync', (event) => {
        const theme = getThemeSync();
        console.log('[SettingsHandlers] get-theme-sync returning:', theme);
        event.returnValue = theme;
    });

    // Get fully-resolved theme (sync) - collapses extension/filesystem themes
    // into 'dark' | 'light' | 'crystal-dark'. Used by callers that cannot
    // consult the in-renderer extension theme registry (project picker window
    // and the flash-prevention script in index.html).
    safeOn('get-resolved-theme-sync', (event) => {
        const theme = getResolvedThemeSync();
        event.returnValue = theme;
    });

    // The active theme's resolved --nim-bg, for the same flash-prevention
    // script. The base theme classes only carry base colours, so an extension
    // or file-based theme would still paint light/dark white until React
    // resolves it; this seeds the variable before the first stylesheet applies.
    safeOn('get-theme-background-color-sync', (event) => {
        event.returnValue = getThemeBackgroundColor() ?? null;
    });

    // Get app version (from app.getVersion)
    safeHandle('get-app-version', () => {
        const { app } = require('electron');
        return app.getVersion();
    });

    // AI Chat state has been moved to unified workspace state
    // Use workspace:get-state and workspace:update-state instead

    // Completion sound settings
    safeHandle('completion-sound:is-enabled', () => {
        return isCompletionSoundEnabled();
    });

    safeHandle('completion-sound:set-enabled', (_event, enabled: boolean) => {
        setCompletionSoundEnabled(enabled);
    });

    safeHandle('completion-sound:get-type', () => {
        return getCompletionSoundType();
    });

    safeHandle('completion-sound:set-type', (_event, soundType: CompletionSoundType) => {
        setCompletionSoundType(soundType);
    });

    safeHandle('completion-sound:get-volume', () => {
        return getCompletionSoundVolume();
    });

    safeHandle('completion-sound:set-volume', (_event, volumePercent: number) => {
        setCompletionSoundVolume(volumePercent);
    });

    safeHandle('completion-sound:test', (_event, soundType: CompletionSoundType, volumePercent?: number) => {
        const soundService = SoundNotificationService.getInstance();
        // Prefer the volume passed from the renderer (reflects the live slider
        // position before the debounced persist lands); fall back to the stored value.
        const volume = typeof volumePercent === 'number' ? volumePercent : getCompletionSoundVolume();
        soundService.testSound(soundType, volume);
    });

    // Custom completion sound file management. The chosen file is copied into
    // userData/custom-sounds so playback survives the original being moved or
    // deleted. Only one custom sound is kept at a time. The renderer owns the
    // completionSoundType value (single writer) to avoid racing the debounced
    // `completion-sound:set-type` persist; these handlers only manage the file.
    const MAX_CUSTOM_SOUND_BYTES = 10 * 1024 * 1024;
    const customSoundDir = () => path.join(app.getPath('userData'), 'custom-sounds');

    // Cheap content sniff so a renamed non-audio file (e.g. notes.txt -> x.mp3)
    // is rejected before we commit it. Truncated/corrupt-but-headered audio is
    // caught later by the renderer's decodeAudioData validation.
    const looksLikeAudio = (filePath: string): boolean => {
        let fd: number | undefined;
        try {
            const buf = Buffer.alloc(16);
            fd = fs.openSync(filePath, 'r');
            const read = fs.readSync(fd, buf, 0, 16, 0);
            if (read < 4) return false;
            const tag = (start: number, len: number) => buf.toString('latin1', start, start + len);
            if (tag(0, 4) === 'RIFF') return true;          // WAV
            if (tag(0, 4) === 'OggS') return true;          // OGG
            if (tag(0, 4) === 'fLaC') return true;          // FLAC
            if (tag(0, 3) === 'ID3') return true;           // MP3 with ID3 tag
            if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true; // MP3 frame sync
            if (tag(4, 4) === 'ftyp') return true;          // MP4 / M4A / AAC container
            return false;
        } catch {
            return false;
        } finally {
            if (fd !== undefined) {
                try { fs.closeSync(fd); } catch { /* ignore */ }
            }
        }
    };

    // Notify every window so a custom-sound change made in one window does not
    // leave another window's settings panel showing stale state.
    const broadcastCustomChanged = (fileName: string | null) => {
        for (const win of BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed()) {
                win.webContents.send('completion-sound:custom-changed', { fileName });
            }
        }
    };

    safeHandle('completion-sound:get-custom', () => {
        const stored = getCompletionSoundCustomPath();
        if (!stored) {
            return null;
        }
        if (!fs.existsSync(stored)) {
            // The app-owned copy vanished (out-of-band delete / migration).
            // Drop the dangling path; the renderer reconciles a stuck 'custom'
            // type back to a built-in sound at init.
            setCompletionSoundCustomPath(undefined);
            return null;
        }
        return { path: stored, fileName: path.basename(stored) };
    });

    safeHandle('completion-sound:choose-custom', async (event) => {
        const window = BrowserWindow.fromWebContents(event.sender);
        const dialogOptions: Electron.OpenDialogOptions = {
            title: 'Choose Completion Sound',
            buttonLabel: 'Use Sound',
            properties: ['openFile'],
            filters: [{ name: 'Audio', extensions: ['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac'] }],
            // Deliberately window-less: sound files live in the user's music
            // library, not inside the open workspace.
            defaultPath: getDialogDefaultPath(),
        };
        const result = window
            ? await dialog.showOpenDialog(window, dialogOptions)
            : await dialog.showOpenDialog(dialogOptions);
        if (result.canceled || result.filePaths.length === 0) {
            return null;
        }

        const sourcePath = result.filePaths[0];
        rememberDialogSelection(sourcePath, 'file');

        // Reject oversized files: the bytes are read into memory and cloned over
        // IPC on every completion, so a huge file means churn / OOM risk.
        let size: number;
        try {
            size = fs.statSync(sourcePath).size;
        } catch {
            return { error: 'unreadable' };
        }
        if (size > MAX_CUSTOM_SOUND_BYTES) {
            return { error: 'too-large', maxBytes: MAX_CUSTOM_SOUND_BYTES };
        }
        if (!looksLikeAudio(sourcePath)) {
            return { error: 'invalid' };
        }

        const destDir = customSoundDir();
        const fileName = path.basename(sourcePath);
        // Stage the copy OUTSIDE destDir first, so the existing custom sound is
        // never destroyed before the new one is safely written (and so the user
        // can re-select the current file without it deleting itself).
        const stagingPath = path.join(app.getPath('userData'), `custom-sound.staging${path.extname(sourcePath)}`);
        try {
            fs.copyFileSync(sourcePath, stagingPath);
        } catch (error) {
            logger.store.warn('[SettingsHandlers] Failed to copy custom sound:', error);
            try { fs.rmSync(stagingPath, { force: true }); } catch { /* ignore */ }
            return { error: 'copy-failed' };
        }

        // The new file is staged; now it is safe to replace the directory.
        try { fs.rmSync(destDir, { recursive: true, force: true }); } catch { /* ignore */ }
        fs.mkdirSync(destDir, { recursive: true });
        const destPath = path.join(destDir, fileName);
        try {
            fs.renameSync(stagingPath, destPath);
        } catch {
            // Cross-device or rename failure: fall back to copy + cleanup.
            fs.copyFileSync(stagingPath, destPath);
            try { fs.rmSync(stagingPath, { force: true }); } catch { /* ignore */ }
        }

        setCompletionSoundCustomPath(destPath);
        broadcastCustomChanged(fileName);
        return { path: destPath, fileName };
    });

    safeHandle('completion-sound:clear-custom', () => {
        try {
            fs.rmSync(customSoundDir(), { recursive: true, force: true });
        } catch {
            // Best effort.
        }
        setCompletionSoundCustomPath(undefined);
        broadcastCustomChanged(null);
    });

    // Returns the raw bytes of the custom sound file so the renderer can decode
    // and play it via the Web Audio API. Returns null when no file is set.
    safeHandle('completion-sound:get-custom-data', () => {
        const stored = getCompletionSoundCustomPath();
        if (!stored || !fs.existsSync(stored)) {
            return null;
        }
        try {
            return fs.readFileSync(stored);
        } catch (error) {
            logger.store.warn('[SettingsHandlers] Failed to read custom sound file:', error);
            return null;
        }
    });

    // Release channel settings
    safeHandle('release-channel:get', () => {
        return getReleaseChannel();
    });

    safeHandle('release-channel:set', (_event, channel: ReleaseChannel) => {
        setReleaseChannel(channel);
        // Reconfigure auto-updater with new channel
        autoUpdaterService.reconfigureFeedURL();
        logger.store.info(`[SettingsHandlers] Release channel changed to ${channel}, auto-updater reconfigured`);
    });

    // Alpha feature flags
    safeHandle('alpha-features:get', () => {
        return getAlphaFeatures();
    });

    safeHandle('alpha-features:set', (_event, features: Record<string, boolean>) => {
        setAlphaFeatures(features as any);
        logger.store.info('[SettingsHandlers] Alpha features updated:', features);
    });

    // Beta feature flags
    safeHandle('beta-features:get', () => {
        return getBetaFeatures();
    });

    safeHandle('beta-features:set', (_event, features: Record<string, boolean>) => {
        setBetaFeatures(features as any);
        logger.store.info('[SettingsHandlers] Beta features updated:', features);
    });

    safeHandle('beta-features:get-enable-all', () => {
        return getEnableAllBetaFeatures();
    });

    safeHandle('beta-features:set-enable-all', (_event, enabled: boolean) => {
        setEnableAllBetaFeatures(enabled);
        logger.store.info('[SettingsHandlers] Enable all beta features:', enabled);
    });

    // Developer feature flags (features only available in developer mode)
    safeHandle('developer-features:get', () => {
        return getDeveloperFeatures();
    });

    safeHandle('developer-features:set', (_event, features: Record<string, boolean>) => {
        setDeveloperFeatures(features as any);
        logger.store.info('[SettingsHandlers] Developer features updated:', features);
    });

    // Check if a specific developer feature is available (developer mode + feature enabled)
    safeHandle('developer-features:is-available', (_event, tag: string) => {
        return isDeveloperFeatureAvailable(tag as any);
    });

    // Get recent projects
    safeHandle('settings:get-recent-projects', () => {
        return getRecentItems('workspaces');
    });

    // Multi-project rail (opt-in: hosts multiple projects in a single window)
    safeHandle('app:get-multi-project-mode', async () => {
        return getMultiProjectMode();
    });

    safeHandle('app:set-multi-project-mode', async (_event, enabled: boolean) => {
        setMultiProjectMode(enabled);
    });

    safeHandle('app:get-open-projects', async () => {
        return getOpenProjectPaths();
    });

    safeHandle('app:set-open-projects', async (event, paths: string[]) => {
        const order = Array.isArray(paths) ? paths.filter(path => typeof path === 'string') : [];
        const windowId = getWindowIdForWindow(BrowserWindow.fromWebContents(event.sender));
        const state = windowId === null ? undefined : windowStates.get(windowId);
        if (state) {
            state.projectRailOrder = order;
            // The renderer now owns the rail; a reload must not resurrect the saved one.
            state.restoredRail = undefined;
        }
        setOpenProjectPaths(order);
    });

    safeHandle('app:get-active-project-path', async () => {
        return getActiveProjectPath();
    });

    safeHandle('app:set-active-project-path', async (_event, path: string | null) => {
        setActiveProjectPath(path);
    });

    safeHandle('app:get-restore-previous-projects', async () => {
        return getRestorePreviousProjectsOnLaunch();
    });

    safeHandle('app:set-restore-previous-projects', async (_event, enabled: boolean) => {
        setRestorePreviousProjectsOnLaunch(!!enabled);
    });

    // Onboarding state.
    //
    // Diagnostic timing is emitted here because issue #260 reports a beach-ball
    // hang on the developer-vs-standard mode picker, where this IPC is the
    // suspected stall point on cold start. The renderer races this call against
    // a timeout (see useOnboarding.ts), so we want a main-side breadcrumb that
    // tells us whether the handler ever ran and how long the underlying store
    // read took. Slow reads and failures remain visible in packaged builds;
    // successful fast reads are debug-only.
    safeHandle('onboarding:get', async () => {
        const t0 = Date.now();
        try {
            const state = getOnboardingState();
            const elapsed = Date.now() - t0;
            if (elapsed > 50) {
                logger.main.warn(`[SettingsHandlers] onboarding:get slow read: ${elapsed}ms`);
            } else {
                logger.main.debug(`[SettingsHandlers] onboarding:get ok (${elapsed}ms)`);
            }
            return state;
        } catch (err) {
            logger.main.error('[SettingsHandlers] onboarding:get failed:', err);
            throw err;
        }
    });

    safeHandle('onboarding:update', async (_event, state: Partial<OnboardingState>) => {
        updateOnboardingState(state);
    });

    // Developer mode (global app setting)
    safeHandle('developer-mode:get', async () => {
        const enabled = isDeveloperMode();
        // A `false` here hydrates a window into Standard Mode. Log it so a
        // spurious flip (NIM-3963) can be told apart from a real setting.
        if (!enabled) {
            logger.main.info(`[SettingsHandlers] developer-mode:get -> false (stored key present: ${getAppSetting('developerMode') !== undefined})`);
        }
        return enabled;
    });

    safeHandle('developer-mode:set', async (event, enabled: boolean) => {
        // Logged because this write was previously silent, which left no way to
        // tell a spurious flip back to Standard Mode from a deliberate one.
        const before = isDeveloperMode();
        if (before !== enabled) {
            logger.main.info(`[SettingsHandlers] developer-mode:set ${before} -> ${enabled}`);
        }
        setDeveloperMode(enabled);
        // Main is the source of truth; keep every other window in step.
        for (const win of BrowserWindow.getAllWindows()) {
            if (win.isDestroyed() || win.webContents.id === event.sender.id) continue;
            win.webContents.send('app-settings:changed', { key: 'developerMode', value: enabled });
        }
        // Extensions that declare `requiresDeveloperMode` run their backend
        // modules only while it is on. Fire-and-forget, like extension enable.
        if (before !== enabled) {
            void syncDeveloperModeBackendModules(getDefaultBackendModuleLifecycleDeps()).catch((err) =>
                logger.main.error('[SettingsHandlers] backend-module sync for Developer Mode failed:', err)
            );
        }
    });

    // Feature walkthrough state (shown on first launch)
    safeHandle('feature-walkthrough:is-completed', async () => {
        return isFeatureWalkthroughCompleted();
    });

    safeHandle('feature-walkthrough:set-completed', async (_event, completed: boolean) => {
        setFeatureWalkthroughCompleted(completed);
    });

    // Worktree onboarding state
    safeHandle('worktree-onboarding:is-shown', async () => {
        return isWorktreeOnboardingShown();
    });

    safeHandle('worktree-onboarding:set-shown', async (_event: Electron.IpcMainInvokeEvent, shown: boolean) => {
        setWorktreeOnboardingShown(shown);
    });

    // Default AI model settings
    safeHandle('settings:get-default-ai-model', () => {
        return getDefaultAIModel();
    });

    safeHandle('settings:set-default-ai-model', (_event, model: string) => {
        setDefaultAIModel(model);
    });

    // Default effort level settings (Opus 4.6 adaptive reasoning)
    safeHandle('settings:get-default-effort-level', () => {
        return getDefaultEffortLevel();
    });

    safeHandle('settings:set-default-effort-level', (_event, level: string) => {
        setDefaultEffortLevel(parseEffortLevel(level));
    });

    // Effort last chosen per model, so a session with no explicit effort uses
    // the level last picked for its own model rather than for any model.
    safeHandle('settings:get-last-effort-by-model', () => {
        return getLastEffortByModel();
    });

    safeHandle('settings:record-effort-choice', (_event, level: string, modelId?: string | null) => {
        recordEffortChoice(parseEffortLevel(level), typeof modelId === 'string' && modelId ? modelId : null);
    });

    // Default extended-thinking mode (composer "Extended" selector)
    safeHandle('settings:get-default-thinking-mode', () => {
        return getDefaultThinkingMode();
    });

    safeHandle('settings:set-default-thinking-mode', (_event, mode: string) => {
        setDefaultThinkingMode(parseThinkingMode(mode));
    });

    // Analytics settings
    safeHandle('analytics:is-enabled', () => {
        return isAnalyticsEnabled();
    });

    safeHandle('analytics:set-enabled', async (_event, enabled: boolean) => {
        await applyAnalyticsEnabled(enabled);
    });

    // NOTE: MockupLM settings handlers removed - MockupLM now managed via extension system

    // Claude Code settings
    safeHandle('claudeCode:get-settings', async () => {
        return getClaudeCodeSettings();
    });

    safeHandle('attachment-staging:get-settings', async () => {
        return getAttachmentStagingConfig();
    });

    safeHandle('attachment-staging:set-settings', async (_event, config: {
        mode: 'temp' | 'workspace' | 'custom';
        customPath?: string;
    }) => {
        setAttachmentStagingConfig(config);
        return getAttachmentStagingConfig();
    });

    safeHandle('agentWorkflows:get-settings', async () => {
        return {
            sourceSettings: getAgentWorkflowSourceSettings(),
            exportSettings: getAgentWorkflowExportSettings(),
        };
    });

    // Claude Code user-level environment variables (~/.claude/settings.json)
    safeHandle('claudeSettings:get-env', async () => {
        const { ClaudeSettingsManager } = await import('../services/ClaudeSettingsManager');
        const claudeSettingsManager = ClaudeSettingsManager.getInstance();
        return claudeSettingsManager.getUserLevelEnv();
    });

    safeHandle('claudeSettings:set-env', async (_event, env: Record<string, string>) => {
        const { ClaudeSettingsManager } = await import('../services/ClaudeSettingsManager');
        const claudeSettingsManager = ClaudeSettingsManager.getInstance();
        await claudeSettingsManager.setUserLevelEnv(env);
        logger.store.info('[SettingsHandlers] Claude Code user-level env vars updated');
        return { success: true };
    });

    safeHandle('claudeCode:set-project-commands-enabled', async (_event, enabled: boolean) => {
        setClaudeCodeProjectCommandsEnabled(enabled);
        logger.store.info(`[SettingsHandlers] Claude Code project commands ${enabled ? 'enabled' : 'disabled'}`);
    });

    safeHandle('claudeCode:set-user-commands-enabled', async (_event, enabled: boolean) => {
        setClaudeCodeUserCommandsEnabled(enabled);
        logger.store.info(`[SettingsHandlers] Claude Code user commands ${enabled ? 'enabled' : 'disabled'}`);
    });

    safeHandle('claudeCode:set-api-upstream-url', async (_event, url: string) => {
        try {
            setClaudeCodeApiUpstreamUrl(url ?? '');
            logger.store.info(`[SettingsHandlers] Claude Code API upstream URL ${url?.trim() ? 'set' : 'cleared'}`);
            return { success: true as const };
        } catch (err) {
            return { success: false as const, error: err instanceof Error ? err.message : String(err) };
        }
    });

    safeHandle('agentWorkflows:set-source-settings', async (_event, updates: {
        workspaceClaudeCompatibilityEnabled?: boolean;
        includeProjectClaudeSources?: boolean;
        includeUserClaudeSources?: boolean;
        extensionWorkflowsEnabled?: boolean;
    }) => {
        const next = setAgentWorkflowSourceSettings(updates ?? {});
        logger.store.info('[SettingsHandlers] Agent workflow source settings updated');
        return next;
    });

    safeHandle('agentWorkflows:set-export-settings', async (_event, updates: {
        codexEnabled?: boolean;
        claudeGeneratedExtensionWorkflowsEnabled?: boolean;
    }) => {
        const next = setAgentWorkflowExportSettings(updates ?? {});
        logger.store.info('[SettingsHandlers] Agent workflow export settings updated');
        return next;
    });

    // Extension Development Kit (EDK) settings
    safeHandle('extensionDevTools:is-enabled', () => {
        return isExtensionDevToolsEnabled();
    });

    safeHandle('extensionDevTools:set-enabled', async (_event, enabled: boolean) => {
        setExtensionDevToolsEnabled(enabled);
        logger.store.info(`[SettingsHandlers] Extension dev tools ${enabled ? 'enabled' : 'disabled'}`);

        // Start or stop the ExtensionDevService based on the new setting
        const { ExtensionDevService } = await import('../services/ExtensionDevService');
        const service = ExtensionDevService.getInstance();

        if (enabled) {
            await service.start();
        } else {
            await service.shutdown();
        }
    });

    safeHandle('extensionDevTools:get-logs', async (_event, filter?: {
        extensionId?: string;
        lastSeconds?: number;
        logLevel?: 'error' | 'warn' | 'info' | 'debug' | 'all';
        source?: 'renderer' | 'main' | 'build' | 'all';
    }) => {
        const { ExtensionLogService } = await import('../services/ExtensionLogService');
        const logService = ExtensionLogService.getInstance();

        const logs = logService.getLogs({
            extensionId: filter?.extensionId,
            lastSeconds: filter?.lastSeconds ?? 300, // Default to 5 minutes for UI
            logLevel: filter?.logLevel ?? 'all',
            source: filter?.source ?? 'all',
        });

        const stats = logService.getStats();

        return { logs, stats };
    });

    safeHandle('extensionDevTools:clear-logs', async (_event, extensionId?: string) => {
        const { ExtensionLogService } = await import('../services/ExtensionLogService');
        const logService = ExtensionLogService.getInstance();

        if (extensionId) {
            logService.clearForExtension(extensionId);
        } else {
            logService.clear();
        }
    });

    safeHandle('extensionDevTools:get-process-info', () => {
        // Return process start time as epoch milliseconds
        const uptimeSeconds = process.uptime();
        const startTime = Date.now() - (uptimeSeconds * 1000);
        return {
            startTime,
            uptimeSeconds,
        };
    });

    // App restart (used by extension dev mode)
    safeHandle('app:restart', async () => {
        const { app } = await import('electron');
        const path = await import('path');
        const fs = await import('fs');

        // Check if we're in dev mode (electron-vite spawns both vite and electron)
        const isDev = process.env.NODE_ENV === 'development' || !!process.env.ELECTRON_RENDERER_URL;

        if (isDev) {
            // In dev mode, write a restart signal file and quit.
            // The outer dev-loop.sh script watches for this file and restarts npm run dev.
            const restartSignalPath = getRestartSignalPath();

            logger.store.info(`[app:restart] Dev mode restart: writing signal to ${restartSignalPath}`);

            fs.writeFileSync(restartSignalPath, Date.now().toString(), 'utf8');

            // Give the file a moment to be written, then quit
            setTimeout(() => {
                app.quit();
            }, 100);

            return { success: true, mode: 'dev' };
        } else {
            // In production, use the standard relaunch mechanism
            app.relaunch();
            app.exit(0);

            return { success: true, mode: 'production' };
        }
    });

    // Session sync settings
    safeHandle('sync:get-config', () => {
        const config = getSessionSyncConfig();
        if (!config) return config;
        const migrated = migratePersonalSyncProfiles(config);
        if (migrated !== config) setSessionSyncConfig(migrated);
        return migrated;
    });

    safeHandle('sync:set-config', async (_event, config: SessionSyncConfig | null) => {
        // The renderer persists its whole atom, which can predate the one-time
        // pre-select marker, and saves null when sync is off. Neither may undo
        // the marker, or an unchecked project would be selected again.
        const preselectDone = getSessionSyncConfig()?.mobileProjectPreselectDone === true;
        if (config) {
            const next = persistActivePersonalSyncProfile(config);
            setSessionSyncConfig(preselectDone ? { ...next, mobileProjectPreselectDone: true } : next);
        } else {
            setSessionSyncConfig(preselectDone
                ? { enabled: false, serverUrl: '', enabledProjects: [], mobileProjectPreselectDone: true }
                : undefined);
        }
        logger.store.info(`[SettingsHandlers] Session sync ${config?.enabled ? 'enabled' : 'disabled'}`);

        // Reinitialize sync with the new configuration
        try {
            await repositoryManager.reinitializeSyncWithNewConfig();
        } catch (error) {
            logger.store.error('[SettingsHandlers] Failed to reinitialize sync:', error);
        }
    });

    // Switch which account's personalOrgId is used for session sync.
    // This persists the choice and reinitializes sync to connect to the new index room.
    safeHandle('sync:switch-sync-account', async (_event, personalOrgId: string) => {
        ensureStytchInitialized();
        const accounts = StytchAuth.getAccounts();
        const account = accounts.find(a => a.personalOrgId === personalOrgId);
        if (!account) {
            return { success: false, error: 'Account not found' };
        }
        if (!StytchAuth.setSyncAccount(personalOrgId)) {
            return { success: false, error: 'Unable to select sync account' };
        }

        const currentConfig = getSessionSyncConfig();
        if (!currentConfig) {
            return { success: false, error: 'Sync not configured' };
        }

        // Update the persisted sync identity
        setSessionSyncConfig(switchPersonalSyncProfile(currentConfig, {
            personalOrgId: account.personalOrgId,
            personalUserId: account.personalUserId ?? undefined,
        }));
        logger.store.info('[SettingsHandlers] Switched sync account to:', account.email, account.personalOrgId);

        // Reinitialize sync with the new identity
        try {
            await repositoryManager.reinitializeSyncWithNewConfig();
        } catch (error) {
            logger.store.error('[SettingsHandlers] Failed to reinitialize sync after account switch:', error);
            return { success: false, error: 'Failed to reinitialize sync' };
        }

        return { success: true };
    });

    safeHandle('sync:set-prevent-sleep', (_event, mode: 'off' | 'always' | 'pluggedIn') => {
        const currentConfig = getSessionSyncConfig();
        if (currentConfig) {
            setSessionSyncConfig({ ...currentConfig, preventSleepMode: mode, preventSleepWhenSyncing: undefined });
        }
        // Update the blocker state without full sync reinit
        updateSleepPrevention();
        return { success: true };
    });

    safeHandle('sync:test-connection', async (_event, config: SessionSyncConfig) => {
        // Simple test - try to connect to the health endpoint
        if (!config.serverUrl) {
            return { success: false, error: 'Server URL is required' };
        }

        // Require Stytch authentication
        const jwt = StytchAuth.getSessionJwt();
        if (!jwt) {
            return { success: false, error: 'Not authenticated. Please sign in first.' };
        }

        try {
            // Convert ws:// to http:// for health check
            const httpUrl = config.serverUrl
                .replace(/^ws:/, 'http:')
                .replace(/^wss:/, 'https:')
                .replace(/\/$/, '');

            const response = await fetch(`${httpUrl}/health`, {
                method: 'GET',
                headers: {
                    'Authorization': `Bearer ${jwt}`,
                },
                signal: AbortSignal.timeout(5000),
            });

            if (response.ok) {
                // CollabV3 returns plain text "OK"
                const text = await response.text();
                try {
                    const data = JSON.parse(text);
                    return { success: true, data };
                } catch {
                    // Plain text response (e.g., "OK" from CollabV3)
                    return { success: true, data: { status: text } };
                }
            } else {
                return { success: false, error: `Server returned ${response.status}` };
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Connection failed';
            return { success: false, error: message };
        }
    });

    // Read the personal account's device list with the canonical derived sync
    // URL and personal-org JWT. The stored config intentionally omits serverUrl
    // when production is selected, and a team JWT targets a different member.
    safeHandle('sync:get-devices', listPersonalSyncDevices);
    safeHandle('sync:update-devices', (_event, update) => updatePersonalSyncDevices(update));

    // Get sync status for the navigation gutter button
    safeHandle('sync:get-status', async (_event, workspacePath?: string) => {
        const config = getSessionSyncConfig();

        // Lazy init Stytch to check auth status
        ensureStytchInitialized();

        // Sync is "configured" if the user is authenticated with Stytch
        // The serverUrl is derived from environment (defaults to wss://sync.nimbalyst.com)
        // so we don't need to check config.serverUrl anymore
        if (!StytchAuth.isAuthenticated()) {
            return {
                appConfigured: false,
                projectEnabled: false,
                connected: false,
                syncing: false,
                error: null,
                stats: {
                    sessionCount: 0,
                    lastSyncedAt: null,
                },
            };
        }

        // Check if project is enabled - only explicitly selected projects sync
        const enabledProjects = config?.enabledProjects ?? [];
        const isProjectEnabled = workspacePath ? enabledProjects.includes(workspacePath) : false;

        // Get sync provider status from SyncManager
        const { getSyncStatusSnapshot, isSyncEnabled } = await import('../services/SyncManager');

        // Get session count for this workspace using a simple, fast query
        let sessionCount = 0;
        let lastSyncedAt: number | null = null;

        if (workspacePath && isSyncEnabled()) {
            try {
                // Get session count for status display (only called on mount, not polled)
                const { database } = await import('../database/PGLiteDatabaseWorker');
                const { rows } = await database.query<{ count: string; max_updated: Date | null }>(
                    `SELECT COUNT(*) as count, MAX(updated_at) as max_updated
                     FROM ai_sessions
                     WHERE workspace_id = $1 AND (is_archived = FALSE OR is_archived IS NULL)`,
                    [workspacePath]
                );
                if (rows[0]) {
                    sessionCount = parseInt(rows[0].count) || 0;
                    if (rows[0].max_updated) {
                        lastSyncedAt = rows[0].max_updated instanceof Date
                            ? rows[0].max_updated.getTime()
                            : new Date(rows[0].max_updated).getTime();
                    }
                }
            } catch (error) {
                logger.store.warn('[sync:get-status] Failed to get session count:', error);
            }
        }

        // Get doc sync stats from ProjectFileSyncService
        let docSyncStats = { projectCount: 0, fileCount: 0, connected: false };
        try {
            const { getProjectFileSyncService } = await import('../services/ProjectFileSyncService');
            docSyncStats = getProjectFileSyncService().getStats();
        } catch {
            // Non-fatal
        }

        return {
            appConfigured: true,
            projectEnabled: isProjectEnabled,
            ...getSyncStatusSnapshot(),
            stats: {
                sessionCount,
                lastSyncedAt,
            },
            docSyncStats,
            userEmail: StytchAuth.getUserEmail(),
        };
    });

    // Per-project doc (.md file) sync status, for Docs-toggle feedback in the sync panel
    safeHandle('sync:get-doc-sync-status', async (_event, workspacePath: string) => {
        if (!workspacePath) {
            return { success: false, error: 'workspacePath is required' };
        }
        try {
            const config = getSessionSyncConfig();
            const enabled = (config?.docSyncEnabledProjects ?? []).includes(workspacePath);
            const status = getDocSyncStatusForWorkspace(workspacePath);
            return { success: true, enabled, ...status };
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to get doc sync status';
            return { success: false, error: message };
        }
    });

    // Apply a whole project selection at once. The multi-select UI can change
    // every project in one interaction; routing that through per-project
    // toggles meant N read-modify-writes and up to N sync triggers.
    // Shared by the Mobile App checklist and the one-time pre-select below,
    // so a pre-selected project starts syncing exactly as if it were ticked.
    const applyProjectSelection = async (
        selection: { enabledProjects?: string[]; docSyncEnabledProjects?: string[] },
    ) => {
        const config = getSessionSyncConfig() ?? { enabled: false, serverUrl: '', enabledProjects: [] };
        const previousEnabled = config.enabledProjects ?? [];
        const previousDocSync = config.docSyncEnabledProjects ?? [];
        const enabledProjects = [...new Set(selection?.enabledProjects ?? [])];
        const docSyncEnabledProjects = [...new Set(selection?.docSyncEnabledProjects ?? [])];

        const addedProjects = enabledProjects.filter((path) => !previousEnabled.includes(path));
        const removedProjects = previousEnabled.filter((path) => !enabledProjects.includes(path));
        const docSyncChanged = docSyncEnabledProjects.length !== previousDocSync.length
            || docSyncEnabledProjects.some((path) => !previousDocSync.includes(path));

        // Before the write: newly enabled projects keep their sessions marked
        // until the next reconcile queues the transcripts they withheld.
        transcriptBackfill.holdProjects(addedProjects);
        // One write for the whole selection.
        setSessionSyncConfig(persistActivePersonalSyncProfile({
            ...config,
            enabledProjects,
            docSyncEnabledProjects,
            enabled: enabledProjects.length > 0,
        }));
        void projectConfigSync.refresh().catch(err => logger.main.warn('[sync:set-project-selection] Failed to refresh project config', err));
        logger.store.info(
            `[sync:set-project-selection] ${enabledProjects.length} project(s) enabled, `
            + `${docSyncEnabledProjects.length} with document sync`,
        );

        // ...and one sync trigger. Doc-sync membership is applied during
        // reinitialization; a project that gained or lost session sync needs
        // its sessions republished (transcripts uploaded, or marked withheld).
        try {
            if (docSyncChanged || !isSyncProviderReady()) {
                await repositoryManager.reinitializeSyncWithNewConfig();
            } else if (addedProjects.length > 0 || removedProjects.length > 0) {
                triggerIncrementalSync({ force: true }).catch(err => {
                    logger.store.error('[sync:set-project-selection] Failed to trigger sync:', err);
                });
            }
        } catch (error) {
            logger.store.error('[sync:set-project-selection] Failed to apply sync config:', error);
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }

        return { success: true, enabledProjects, docSyncEnabledProjects };
    };

    safeHandle('sync:set-project-selection', async (
        _event,
        selection: { enabledProjects?: string[]; docSyncEnabledProjects?: string[] },
    ) => applyProjectSelection(selection));

    // Mobile App setup: select the current project for the phone at most once
    // per install. The marker is written synchronously before any await, so two
    // calls (React StrictMode, two windows) cannot both select. Idempotent; the
    // renderer calls it every time the setup steps mount signed in.
    safeHandle('sync:preselect-mobile-project-once', async (_event, workspacePath: string) => {
        if (typeof workspacePath !== 'string') {
            throw new Error('sync:preselect-mobile-project-once requires a workspacePath');
        }
        const current = getSessionSyncConfig();
        const decision = decideMobileProjectPreselect(current, workspacePath);
        if (decision.markDone) {
            setSessionSyncConfig({
                ...(current ?? { enabled: false, serverUrl: '', enabledProjects: [] }),
                mobileProjectPreselectDone: true,
            });
        }
        if (decision.enable) {
            const result = await applyProjectSelection({
                enabledProjects: [workspacePath],
                docSyncEnabledProjects: current?.docSyncEnabledProjects ?? [],
            });
            if (!result.success) {
                return { success: false, selected: false, error: result.error, config: getSessionSyncConfig() ?? null };
            }
        }
        logger.store.info(`[sync:preselect-mobile-project-once] markDone=${decision.markDone} selected=${decision.enable}`);
        return { success: true, selected: decision.enable, config: getSessionSyncConfig() ?? null };
    });

    // Toggle sync for a specific project
    safeHandle('sync:toggle-project', async (_event, workspacePath: string, enabled: boolean) => {
        if (!workspacePath) {
            throw new Error('workspacePath is required for sync:toggle-project');
        }

        // Bootstrap config if it doesn't exist yet (e.g., user just authenticated
        // but hasn't explicitly configured sync settings)
        let config = getSessionSyncConfig();
        if (!config) {
            config = { enabled: false, serverUrl: '', enabledProjects: [] };
        }

        let enabledProjects = config.enabledProjects || [];

        if (enabled) {
            // Add project to enabled list if not already present
            if (!enabledProjects.includes(workspacePath)) {
                enabledProjects = [...enabledProjects, workspacePath];
                transcriptBackfill.holdProjects([workspacePath]);
            }
        } else {
            // Remove project from enabled list
            enabledProjects = enabledProjects.filter(p => p !== workspacePath);
        }

        // Save updated config (also update enabled based on whether any projects are selected)
        setSessionSyncConfig({
            ...config,
            enabledProjects,
            enabled: enabledProjects.length > 0,
        });

        logger.store.info(`[sync:toggle-project] Project sync ${enabled ? 'enabled' : 'disabled'} for: ${workspacePath}`);
        void projectConfigSync.refresh(workspacePath).catch(err => logger.main.warn(`[sync:toggle-project] Failed to refresh config for ${workspacePath}`, err));

        // Republish the project's sessions now: enabled uploads their
        // transcripts, disabled marks them as withheld on the phone.
        if (enabled || isSyncProviderReady()) {
            try {
                if (isSyncProviderReady()) {
                    // Provider exists - trigger incremental sync directly
                    triggerIncrementalSync({ force: true }).catch(err => {
                        logger.store.error('[sync:toggle-project] Failed to trigger sync:', err);
                    });
                } else {
                    // Provider not ready yet (e.g. sync was just enabled) - reinitialize
                    // which will create the provider and run initial sync including this project
                    repositoryManager.reinitializeSyncWithNewConfig().catch(err => {
                        logger.store.error('[sync:toggle-project] Failed to reinitialize sync:', err);
                    });
                }
            } catch (err) {
                logger.store.error('[sync:toggle-project] Failed to trigger sync:', err);
            }
        }

        return { success: true };
    });

    // Subscribe to sync status changes and broadcast to all windows
    // This is called once when the first window requests it
    safeHandle('sync:subscribe-status', () => {
        if (syncStatusListenerSetup) {
            return; // Already subscribed
        }
        syncStatusListenerSetup = true;

        onSyncStatusChange((status) => {
            // Broadcast to all windows
            for (const window of BrowserWindow.getAllWindows()) {
                window.webContents.send('sync:status-changed', status);
            }
        });

        logger.store.info('[sync:subscribe-status] Subscribed to sync status changes');
    });

    // ============================================================
    // Credential Management (for E2E encryption key)
    // ============================================================

    // Get encryption key info (for sync pairing)
    safeHandle('credentials:get', () => {
        const creds = getCredentials();
        return {
            encryptionKeySeed: creds.encryptionKeySeed,
            createdAt: creds.createdAt,
            isSecure: isUsingSecureStorage(),
        };
    });

    // Reset encryption key (generates new one - invalidates paired devices)
    safeHandle('credentials:reset', () => {
        const creds = resetCredentials();
        return {
            encryptionKeySeed: creds.encryptionKeySeed,
            createdAt: creds.createdAt,
            isSecure: isUsingSecureStorage(),
        };
    });

    // Generate QR pairing payload for mobile device
    safeHandle('credentials:generate-qr-payload', (_event, serverUrl: string) => {
        if (!serverUrl) {
            throw new Error('serverUrl is required for QR pairing');
        }
        // Include the sync email so mobile can validate it matches their login.
        // Include personalOrgId/personalUserId so mobile uses the same room IDs as desktop.
        const authState = StytchAuth.getAuthState();
        const syncEmail = authState.user?.emails?.[0]?.email;
        const personalOrgId = StytchAuth.getPersonalOrgId() ?? undefined;
        const personalUserId = StytchAuth.getPersonalUserId() ?? undefined;

        // Persist the sync identity at pairing time -- this is the authoritative
        // moment for which org sessions should sync to. Survives logout/re-login
        // so login order doesn't matter.
        if (personalOrgId) {
            const currentConfig = getSessionSyncConfig();
            if (currentConfig) {
                setSessionSyncConfig({
                    ...currentConfig,
                    personalOrgId,
                    personalUserId,
                });
            }
        }

        return generateQRPairingPayload(
            serverUrl,
            syncEmail,
            personalOrgId,
            personalUserId,
        );
    });

    // Check if secure storage (keychain) is available
    safeHandle('credentials:is-secure', () => {
        return isUsingSecureStorage();
    });

    // Get local network IP for mobile pairing with local dev server
    safeHandle('network:get-local-ip', () => {
        return getLocalNetworkIP();
    });

    // ============================================================
    // Stytch Authentication (for account-based sync)
    // ============================================================

    // Get current Stytch auth state
    safeHandle('stytch:get-auth-state', () => {
        ensureStytchInitialized();
        return StytchAuth.getAuthState();
    });

    // Get all signed-in accounts (public info, no JWTs)
    safeHandle('stytch:get-accounts', () => {
        ensureStytchInitialized();
        return StytchAuth.getAccounts();
    });

    safeHandle('stytch:get-sync-account', () => {
        ensureStytchInitialized();
        return StytchAuth.getSyncAccount();
    });

    safeHandle('stytch:set-sync-account', (_event, personalOrgId: string) => {
        ensureStytchInitialized();
        return { success: StytchAuth.setSyncAccount(personalOrgId) };
    });

    // Check if user is authenticated with Stytch
    safeHandle('stytch:is-authenticated', () => {
        ensureStytchInitialized();
        return StytchAuth.isAuthenticated();
    });

    // Sign in with Google OAuth
    safeHandle('stytch:sign-in-google', async (event, rawOptions?: unknown) => {
        ensureStytchInitialized();
        rememberSignInWindow(event);
        const options = parseAuthFlowOptions(rawOptions, 'sign-in');
        // Get the sync server URL from settings
        const syncConfig = getSessionSyncConfig();
        const isDev = process.env.NODE_ENV !== 'production';

        // Only honor environment config in dev builds - production builds always use production
        const effectiveEnvironment = isDev ? syncConfig?.environment : undefined;

        // Derive server URL from environment - don't rely on persisted serverUrl
        let serverUrl: string;
        if (effectiveEnvironment === 'development') {
            serverUrl = 'ws://localhost:8790';
        } else {
            // Production is the default (for both prod builds and when not explicitly set in dev)
            serverUrl = 'wss://sync.nimbalyst.com';
        }

        // Convert WebSocket URLs to HTTP: wss:// -> https://, ws:// -> http://
        const httpUrl = serverUrl.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
        logger.main.info('[stytch:sign-in-google] Auth URL:', httpUrl, 'effectiveEnvironment:', effectiveEnvironment);
        return StytchAuth.signInWithGoogle(httpUrl, options);
    });

    // Send magic link for passwordless authentication
    safeHandle('stytch:send-magic-link', async (event, email: string, rawOptions?: unknown) => {
        ensureStytchInitialized();
        if (!email) {
            return { success: false, error: 'Email is required' };
        }
        rememberSignInWindow(event);
        const options = parseAuthFlowOptions(rawOptions, 'sign-in');
        // Get the sync server URL from settings
        const syncConfig = getSessionSyncConfig();
        const isDev = process.env.NODE_ENV !== 'production';

        // Only honor environment config in dev builds - production builds always use production
        const effectiveEnvironment = isDev ? syncConfig?.environment : undefined;

        // Derive server URL from environment - don't rely on persisted serverUrl
        let serverUrl: string;
        if (effectiveEnvironment === 'development') {
            serverUrl = 'ws://localhost:8790';
        } else {
            // Production is the default (for both prod builds and when not explicitly set in dev)
            serverUrl = 'wss://sync.nimbalyst.com';
        }

        // Convert WebSocket URLs to HTTP: wss:// -> https://, ws:// -> http://
        const httpUrl = serverUrl.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
        logger.main.info('[stytch:send-magic-link] Sending to:', httpUrl, 'effectiveEnvironment:', effectiveEnvironment);
        return StytchAuth.sendMagicLink(email, httpUrl, options);
    });

    // Sign out (all accounts)
    safeHandle('stytch:sign-out', async (_event, forceOfflinePurge = false) => {
        ensureStytchInitialized();
        const accountIds = StytchAuth.getAccounts()
            .map((account) => account.personalUserId)
            .filter((accountId): accountId is string => !!accountId);
        try {
            const purge = await purgeOfflineCollabAccounts(accountIds, {
                force: forceOfflinePurge,
            });
            if (!purge.purged) {
                return {
                    success: false,
                    requiresOfflinePurgeConfirmation: true,
                    pendingDocumentCount: purge.pendingDocumentCount,
                };
            }
        } catch (error) {
            // Authentication must remain usable even when the local database
            // is unavailable. A failed purge preserves the local rows/key.
            logger.main.warn('[stytch:sign-out] Offline collaboration purge failed; preserving local data', error);
        }
        await StytchAuth.signOut();
        return { success: true };
    });

    // Remove a specific account by personalOrgId
    safeHandle('stytch:remove-account', async (
        _event,
        personalOrgId: string,
        forceOfflinePurge = false,
    ) => {
        ensureStytchInitialized();
        const accountId = StytchAuth.getAccounts()
            .find((account) => account.personalOrgId === personalOrgId)
            ?.personalUserId;
        if (accountId) {
            try {
                const purge = await purgeOfflineCollabAccounts([accountId], {
                    force: forceOfflinePurge,
                });
                if (!purge.purged) {
                    return {
                        success: false,
                        requiresOfflinePurgeConfirmation: true,
                        pendingDocumentCount: purge.pendingDocumentCount,
                    };
                }
            } catch (error) {
                logger.main.warn('[stytch:remove-account] Offline collaboration purge failed; preserving local data', error);
            }
        }
        await StytchAuth.removeAccount(personalOrgId);
        return { success: true };
    });

    // Delete account and all associated data
    safeHandle('stytch:delete-account', async (_event, personalOrgId?: string) => {
        ensureStytchInitialized();
        // Derive server URL same as other Stytch handlers
        const syncConfig = getSessionSyncConfig();
        const isDev = process.env.NODE_ENV !== 'production';
        const effectiveEnvironment = isDev ? syncConfig?.environment : undefined;
        let serverUrl: string;
        if (effectiveEnvironment === 'development') {
            serverUrl = 'ws://localhost:8790';
        } else {
            serverUrl = 'wss://sync.nimbalyst.com';
        }
        return StytchAuth.deleteAccount(personalOrgId, serverUrl);
    });

    // Get session JWT for server authentication
    safeHandle('stytch:get-session-jwt', () => {
        ensureStytchInitialized();
        return StytchAuth.getSessionJwt();
    });

    // Validate and refresh the current session
    safeHandle('stytch:refresh-session', async () => {
        ensureStytchInitialized();
        return StytchAuth.validateAndRefreshSession();
    });

    // Subscribe to auth state changes
    safeHandle('stytch:subscribe-auth-state', () => {
        ensureStytchInitialized();
        // Set up listener to broadcast auth state changes to all windows
        StytchAuth.onAuthStateChange((state) => {
            for (const window of BrowserWindow.getAllWindows()) {
                window.webContents.send('stytch:auth-state-changed', state);
            }
        });
        return StytchAuth.getAuthState();
    });

    // ============================================================
    // System Tray Settings
    // ============================================================

    safeHandle('tray:get-visible', () => {
        return isShowTrayIcon();
    });

    safeHandle('tray:set-visible', (_event, visible: boolean) => {
        TrayManager.getInstance().setVisible(visible);
        logger.store.info(`[SettingsHandlers] Tray icon ${visible ? 'shown' : 'hidden'}`);
    });

    // ============================================================
    // External Editor Settings
    // ============================================================

    safeHandle('external-editor:get-settings', () => {
        const editorType = getAppSetting('externalEditorType') ?? 'none';
        const customPath = getAppSetting('externalEditorCustomPath') ?? '';
        return { editorType, customPath };
    });

    safeHandle('external-editor:set-settings', (_event, settings: { editorType: string; customPath?: string }) => {
        if (!settings) {
            throw new Error('Settings object is required for external-editor:set-settings');
        }
        setAppSetting('externalEditorType', settings.editorType);
        setAppSetting('externalEditorCustomPath', settings.customPath ?? '');
        logger.store.info(`[SettingsHandlers] External editor settings updated: ${settings.editorType}`);
    });

    // Switch Stytch environment (dev only - signs out and switches to test/live)
    safeHandle('stytch:switch-environment', async (_event, environment: 'development' | 'production') => {
        try {
            // Reset initialized flag so next call re-initializes with new environment
            stytchInitialized = false;
            await StytchAuth.switchStytchEnvironment(environment);
            stytchInitialized = true; // Mark as initialized after switch
            return { success: true };
        } catch (error) {
            logger.main.error('[Settings] Failed to switch Stytch environment:', error);
            return { success: false, error: String(error) };
        }
    });
}
