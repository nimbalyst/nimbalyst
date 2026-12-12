import { app, BrowserWindow, dialog, nativeImage, nativeTheme, session, shell } from 'electron';
import {
    parseTrackerDeepLink,
    type TrackerDeepLinkTarget,
    type TrackerDeepLinkView,
} from '../shared/trackerDeepLinks';
import {
    OPEN_FILE_DEEP_LINK_HOST,
    parseOpenFileDeepLink,
    resolveOpenFileDeepLinkTarget,
    type OpenFileDeepLinkTarget,
} from './utils/openFileLinks';
import { parseSessionDeepLink, planSessionDeepLinkOpen, SESSION_DEEP_LINK_HOST } from './utils/sessionDeepLinks';
import { parseInviteDeepLink, type InviteDeepLinkTarget } from '../shared/inviteDeepLinks';
import { safeHandle, safeOn } from './utils/ipcRegistry';
import { installMicrophoneGate } from './mediaPermissionGate';
import { markBootComplete } from './utils/bootState';
import { markStart, markEnd, checkpoint, logSummary } from './utils/startupTiming';
import { resolveSpellCheckerLanguages } from './utils/spellcheckLanguages';
import type { SessionStore } from '@nimbalyst/runtime';
import * as os from 'os';
import * as path from 'path';
import { join } from 'path';
import * as fs from 'fs';
import { appendFileSync, existsSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import {
    createWindow,
    documentServices,
    findWindowByWorkspace,
    getMostRecentlyFocusedWorkspaceWindow,
} from './window/WindowManager';
import { beginStartupActivation, finishStartupWindowCreation } from './window/StartupActivation';
import { loadFileIntoWindow, loadFileIntoWorkspaceWindow, reloadIntoWindowWithFile } from './file/FileOperations';
import { createApplicationMenu } from './menu/ApplicationMenu';
import { updateNativeTheme, updateWindowTitleBars } from './theme/ThemeManager';
import { restoreSessionState, saveSessionState } from './session/SessionState';
import { createRestartShutdown } from './session/restartShutdown';
import { resumeBackendTerminalsAfterAbortedQuit, stopAllBackendTerminals } from './extensions/backendTerminals';
import { setSafeModeSessionStateProtection } from './session/safeModeSessionState';
import { isSafeModeArgument } from './session/startupSafeMode';
import { getRestartSignalPath } from './utils/appPaths';
import { planProtocolRegistration } from './utils/protocolRegistration';
import {
    dispatchAppActionLink,
    type AppAction,
} from './utils/appActionLinks';
import { createWorkspaceManagerWindow, getWorkspaceManagerWindow, openOrFocusWorkspaceWindow, setupWorkspaceManagerHandlers, wasWorkspaceManagerManuallyClosed } from './window/WorkspaceManagerWindow.ts';
import { initializeApplicationWindowRecovery } from './window/ApplicationWindowRecovery';
import { handleSecondInstance } from './window/secondInstanceActivation';
import { createTeamManagementWindow, setupTeamManagementHandlers } from './window/TeamManagementWindow';
import { hideTrayPanelWindow, isTrayPanelVisible, isTrayPanelWindow, setupTrayPanelHandlers } from './window/TrayPanelWindow';
import {
    isMenuBarIslandInteracting,
    isMenuBarIslandVisible,
    isMenuBarIslandWindow,
    setupMenuBarIslandHandlers,
    temporarilyHideMenuBarIslandForSpaceSwitch,
} from './window/MenuBarIslandWindow';
import { applyDockIcon } from './utils/dockIcon';
import { showSplashScreen, closeSplashScreen } from './window/SplashScreen';
import { registerFileHandlers } from './ipc/FileHandlers';
import { registerWorkspaceHandlers } from './ipc/WorkspaceHandlers.ts';
import { registerSettingsHandlers } from './ipc/SettingsHandlers';
import { registerWindowHandlers } from './ipc/WindowHandlers';
import { registerWindowChromeHandlers } from './ipc/WindowChromeHandlers';
import { registerEditorStateHandlers } from './ipc/EditorStateHandlers';
import { registerHistoryHandlers } from './ipc/HistoryHandlers';
import { registerSessionHandlers } from './ipc/SessionHandlers';
import { registerSessionStateHandlers, shutdownSessionStateHandlers, hasActiveStreamingSessions } from './ipc/SessionStateHandlers';
import { registerAttachmentHandlers } from './ipc/AttachmentHandlers';
import { registerThemeHandlers } from './ipc/ThemeHandlers';
import { registerWorkspaceWatcherHandlers } from './file/WorkspaceWatcher';
import { setupSessionFileHandlers } from './ipc/SessionFileHandlers';
import { setupCanvasRevisionProvenanceHandlers } from './ipc/CanvasRevisionProvenanceHandlers';
import { registerSlashCommandHandlers } from './ipc/SlashCommandHandlers';
import { registerActionPromptHandlers } from './ipc/ActionPromptHandlers';
import { registerClaudeCodeHandlers } from './ipc/ClaudeCodeHandlers';
import { registerCodexAuthHandlers } from './ipc/CodexAuthHandlers';
import { initializeClaudeCodeSessionHandlers } from './ipc/ClaudeCodeSessionHandlers';
import { getExternalSessionService, stopExternalSessionService } from './services/externalSessions/ExternalSessionService';
import { registerNotificationHandlers } from './ipc/NotificationHandlers';
import { registerPermissionHandlers } from './ipc/PermissionHandlers';
import { registerGitStatusHandlers } from './ipc/GitStatusHandlers';
import { registerShellCommandHandlers } from './shellCommand/shellCommandActions';
import { resolveLaunchTarget, statPathKind, userArgsStart, type LaunchTarget } from './shellCommand/launchTarget';
import { markSingleInstanceLockLost, ownerOnly, ownsAppLifecycle } from './singleInstance/lifecycleOwnership';
import { planLosingInstance } from './singleInstance/losingInstancePlan';
import {
    consumeLaunchSignals,
    isLaunchSignalFilename,
    relayAppleEventThenQuit,
    relayFileToLockOwner,
} from './singleInstance/launchRelay';
import { registerGitHandlers } from './ipc/GitHandlers';
import { registerProjectSelectionHandlers } from './ipc/ProjectSelectionHandlers';
import { registerProjectAppearanceHandlers } from './ipc/ProjectAppearanceHandlers';
import { registerMultiProjectRailHandlers } from './ipc/MultiProjectRailHandlers';
import { registerUsageAnalyticsHandlers } from './ipc/UsageAnalyticsHandlers';
import { registerYearInReviewHandlers } from './ipc/YearInReviewHandlers';
import { registerWorktreeHandlers } from './ipc/WorktreeHandlers';
import { registerPullRequestHandlers, stopPullRequestPollScheduler } from './ipc/PullRequestHandlers';
import { registerGithubIssueHandlers } from './ipc/GithubIssueHandlers';
import { registerReadReceiptHandlers } from './ipc/ReadReceiptHandlers';
import { registerTrackerPersonalStateHandlers } from './ipc/TrackerPersonalStateHandlers';
import { registerTrackerPageLinkHandlers } from './ipc/TrackerPageLinkHandlers';
import { registerTrackerPageTypeHandlers } from './ipc/TrackerPageTypeHandlers';
import { registerLinkPreviewHandlers } from './ipc/LinkPreviewHandlers';
import { registerCodeExcerptHandlers } from './ipc/CodeExcerptHandlers';
import {
    registerTeamInboxHandlers,
    shutdownTeamInboxHandlers,
} from './ipc/TeamInboxHandlers';
import {
    startAgentMentionDispatchService,
    shutdownAgentMentionDispatchService,
} from './services/AgentMentionDispatchService';
import {
    registerConversationHandlers,
    shutdownConversationHandlers,
} from './ipc/ConversationHandlers';
import {
    registerFeedbackRequestHandlers,
    shutdownFeedbackRequestHandlers,
} from './ipc/FeedbackRequestHandlers';
import { registerOrgSettingsHandlers } from './ipc/OrgSettingsHandlers';
import { registerWakeupHandlers } from './ipc/WakeupHandlers';
import { registerBlitzHandlers } from './ipc/BlitzHandlers';
import { registerProjectMigrationHandlers } from './ipc/ProjectMigrationHandlers';
import { registerSuperLoopHandlers } from './ipc/SuperLoopHandlers';
import { getSuperLoopService } from './services/SuperLoopService';
import {
    type AppTheme,
    dismissClaudeCodeWindowsWarning,
    dismissCommunityPopup,
    dismissDiscordInvitation,
    getCompletedSessionsWithTools,
    markCommunityPopupShown,
    shouldShowCommunityPopup,
    shouldShowRosettaWarning,
    dismissRosettaWarning,
    getSessionSyncConfig,
    addToRecentItems,
    getTheme,
    hasCheckedClaudeCodeInstallation,
    getLaunchCount,
    getOnboardingState,
    incrementLaunchCount,
    wasCommunityPopupShownThisLaunch,
    markClaudeCodeInstallationChecked,
    setTheme,
    clearPendingThemeFallback,
    updateWorkspaceState,
    runMigrations,
    getAppSetting,
    getClaudeCodeSettings,
    getAttachmentStagingConfig,
    getOpenCodeModelCatalogCache,
    getAiSettingsStore,
    getProviderApiKeyFromSettings,
    isSettingsAgentToolsDisabled,
    isTrackersAgentToolsEnabled,
    setOpenCodeModelCatalogCache,
    store
} from './utils/store';
import { shouldShowFirstLaunchOnboarding } from './utils/firstLaunchOnboarding';
import { getAIProviderOverridesWithWorktreeFallback } from './utils/aiSettingsMerge';
import { registerMCPConfigHandlers } from './ipc/MCPConfigHandlers';
import { registerMcpSessionStatusHandlers } from './ipc/McpSessionStatusHandlers';
import { getOpenCodeConfigService, registerOpenCodeConfigHandlers } from './ipc/OpenCodeConfigHandlers';
import { createOpenCodeModelCatalogCacheKey } from './services/OpenCodeModelCatalogService';
import { registerClaudeCodePluginHandlers } from './ipc/ClaudeCodePluginHandlers';
import { registerExportHandlers } from './ipc/ExportHandlers';
import { registerSemanticSearchHandlers } from './ipc/SemanticSearchHandlers';
import { SemanticCatalogService } from './services/SemanticCatalogService';
import { registerShareHandlers } from './ipc/ShareHandlers';
import { MCPConfigService, loadTrustGatedMcpServers } from './services/MCPConfigService';
import { compressImage, shouldCompress } from './services/ImageCompressor';
import { setMcpConfigServiceGetter } from './mcpConfigServiceRef';
import { ClaudeCliLauncherConfig } from './services/ai/claudeCliLauncherSingleton';
import { registerDatabaseBrowserHandlers } from './ipc/DatabaseBrowserHandlers';
import { registerDatabaseBrowserSqliteHandlers } from './ipc/DatabaseBrowserSqliteHandlers';
import { registerMigrationHandlers } from './ipc/MigrationHandlers';
import { registerRecoveryHandlers } from './ipc/RecoveryHandlers';
import { registerTerminalHandlers, shutdownTerminalHandlers } from './ipc/TerminalHandlers';
import { AIService } from './services/ai/AIService';
import { detectFileWorkspace, suggestWorkspaceForFile, getAdditionalDirectoriesForWorkspace } from './utils/workspaceDetection';
import { getAgentGitContext } from './utils/gitAgentContext';
import {
  getExternalAttachmentStagingDirectory,
  resolveWorkspaceAttachmentStagingDirectory,
} from './services/attachments/attachmentStagingRoot';
import { cliManager } from './services/CLIManager';
import { initEnhancedPath, getEnhancedPath, getShellEnvironment } from './services/shellEnvironment';
import { registerWorkspaceWindow, registerExtensionTools, shutdownHttpServer, startMcpHttpServer, updateDocumentState, getActiveExtensionShortNames } from './mcp/httpServer';
import { writeMcpEndpointDescriptor, removeMcpEndpointDescriptor, type EndpointWorkspace } from './mcp/mcpEndpointDescriptor';
import {
  WorkspaceBackendLifecycle,
  getDefaultBackendModuleLifecycleDeps,
} from './extensions/backendModuleLifecycle';
import { onWorkspaceUsageChanged } from './file/GitWatcherLifecycle';
// MCP consolidation Phase 7: sessionContextServer / settingsServer no longer run
// as standalone HTTP servers; their tool dispatch + schemas are imported by the
// unified httpServer instead. Nothing to start/shutdown from here.
import { generateMcpAuthToken, getMcpAuthToken } from './mcp/mcpAuth';
import { configureMcpRemoteGatewayEndpoint } from './services/mcpOAuth';
import {
  registerNimAssetSchemeAsPrivileged,
  registerNimAssetProtocolHandler,
  addNimAssetRoot,
  removeNimAssetRoot,
} from './protocols/nimAssetProtocol';
import {
  registerNimPreviewSchemeAsPrivileged,
  registerNimPreviewProtocolHandler,
  addNimPreviewWorkspaceRoot,
} from './protocols/nimPreviewProtocol';
import { registerBrowserSessionHandlers } from './ipc/BrowserSessionHandlers';
import { BrowserSessionService } from './services/BrowserSessionService';
import {
  registerCollabAssetSchemeAsPrivileged,
  installCollabAssetProtocolHandler,
} from './protocols/collabAssetProtocol';
import { SessionNamingService } from './services/SessionNamingService';
import { SessionWakeupScheduler } from './services/SessionWakeupScheduler';
import { createSessionWakeupExecutor } from './services/sessionWakeupExecutor';
import { createSessionWakeup } from './services/sessionWakeupCreation';
import { configureUsageLimitAutoResume } from './services/ai/usageLimitAutoResume';
import { getSettingsService } from './services/SettingsService';
import { getPendingSubmissionStore, getSessionWakeupsStore, repositoryManager } from './services/RepositoryManager';
import { recoverPendingSubmissionsOnBoot } from './services/ai/pendingSubmissions';
import { takeLateAnswersForRunningTurn } from './services/ai/requestUserInputOrphanedAnswer';
import { ExtensionDevService } from './services/ExtensionDevService';
import { MetaAgentService } from './services/MetaAgentService';
import { notificationService } from './services/NotificationService';
// SuperLoopProgressService import removed - server disabled (leaking into non-super-loop sessions)
import { registerMockupHandlers } from './ipc/MockupHandlers';
import { registerOffscreenEditorHandlers } from './ipc/OffscreenEditorHandlers';
import { initVoiceModeService } from './services/voice/VoiceModeService';
import { initVoiceModeSettingsHandler } from './services/voice/VoiceModeSettingsHandler';
import { initDictationService } from './services/dictation/DictationService';
import { registerWalkthroughHandlers } from './ipc/WalkthroughHandlers';
import { registerDataModelHandlers } from './ipc/DataModelHandlers';
import { registerClaudeUsageHandlers } from './ipc/ClaudeUsageHandlers';
import { claudeUsageService } from './services/ClaudeUsageService';
import { registerCodexUsageHandlers } from './ipc/CodexUsageHandlers';
import { codexUsageService } from './services/CodexUsageService';
import { registerGeminiUsageHandlers } from './ipc/GeminiUsageHandlers';
import { registerGeminiAuthHandlers } from './ipc/GeminiAuthHandlers';
import { geminiUsageService } from './services/GeminiUsageService';
import { codexAuthService } from './services/CodexAuthService';
import { registerExtensionHandlers, getClaudePluginPaths, initializeExtensionFileTypes } from './ipc/ExtensionHandlers';
import { registerExtensionPermissionHandlers } from './ipc/ExtensionPermissionHandlers';
import { registerTrackerImporterHandlers } from './ipc/TrackerImporterHandlers';
import { installExtensionAgentBridge } from './extensions/extensionAgentBridge';
import { getAgentWorkflowService } from './services/AgentWorkflowService';
import { queueMarketplaceInstallRequest, registerExtensionMarketplaceHandlers, runExtensionAutoUpdate } from './ipc/ExtensionMarketplaceHandlers';
import { getRegisteredExtensions } from './extensions/RegisteredFileTypes';
import {
  ClaudeCodeProvider,
  OpenAICodexProvider,
  OpenAICodexACPProvider,
  OpenCodeProvider,
  CopilotCLIProvider,
  GrokBuildProvider,
  CursorAgentProvider,
  GeminiAntigravityProvider,
  GeminiCodingAgentProvider,
  configureOpenCodeModelCatalog,
} from '@nimbalyst/runtime/ai/server';
import { configureMcpServers } from '@nimbalyst/runtime/ai/server';
import { matchesAllowPattern } from '@nimbalyst/runtime/ai/server/permissions/toolPermissionHelpers';
import { resolveCodexPreEditHookScriptPath } from './services/ai/codexPreEditHookPath';
import {configureCodexShellTracking, shellTrackingCoverage} from './services/ai/codexShellTrackingHost';
import { configureGitRunner, shutdownGitRunner } from './services/git/gitRunnerService';
import {configureClaudeShellTracking, registerClaudeShellSession, releaseClaudeShellSession} from './services/ai/claudeShellTrackingHost';
import {setShellWindowLifecycle, setWatcherLossReporter} from './services/ai/HooklessAgentFileWatcher';
import { createGrokAskUserQuestionHandler } from './services/ai/grokAskUserQuestionHandler';
import { executeGeminiTool } from './services/ai/geminiToolExecutor';
import { sessionFileTracker } from './services/SessionFileTracker';
import {
  refreshHeadlessAgentAvailability,
  setHeadlessAgentEnhancedPathLoader,
} from './services/ai/headlessAgentAvailability';
import {
  headlessAgentMcpConfigService,
  type HeadlessAgentMcpTarget,
} from './services/HeadlessAgentMcpConfigService';
import { historyManager } from './HistoryManager';
import { readFileContentOrNull } from './services/ai/aiServiceUtils';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { isMCPServerEnabledForProvider, MCP_PROVIDER_IDS, type MCPProviderId } from '@nimbalyst/runtime/types/MCPServerConfig';
import type { MCPServerConfig } from '@nimbalyst/runtime/types/MCPServerConfig';
import { logger, overrideConsole } from './utils/logger';
import { startPerformanceMonitoring, stopPerformanceMonitoring } from './utils/performanceMonitor';
import { setupForceQuit } from './utils/forceQuit';
import { stopAllFileWatchers } from './file/FileWatcher';
import { stopAllWorkspaceWatchers } from './file/WorkspaceWatcher.ts';
import { commitTrackerLinker } from './services/CommitTrackerLinker';
import { gitRefWatcher } from './file/GitRefWatcher';
import { autoUpdaterService, AutoUpdaterService } from './services/autoUpdater';
import { initializeDatabase } from './database/initialize';
import { database, HandledError } from './database/PGLiteDatabaseWorker';
import { drainMigrationForQuit, migrationNeedsQuitDrain } from './database/migrationOperation';
import { endDatabaseOperationShutdown } from './database/databaseOperationLock';
import { showDatabaseStartupFailure } from './database/showDatabaseStartupFailure';
import { reconcileRecoveryOnStartup } from './database/recovery';
import { resolveDatabaseUserDataPath } from './database/userDataPath';
import { resolveTrackerDeepLinkId } from './services/tracker/resolveTrackerDeepLinkId';
import { AnalyticsService } from "./services/analytics/AnalyticsService.ts";
import { registerAnalyticsHandlers } from "./ipc/AnalyticsHandlers.ts";
import { registerFeatureUsageHandlers } from "./ipc/FeatureUsageHandlers.ts";
import { FeatureUsageService, FEATURES } from "./services/FeatureUsageService.ts";
import {
  shutdownStytchAuth,
  handleAuthCallbackUrl,
  isAuthenticated,
  getPersonalUserId,
  setAuthCallbackSuccessHandler,
} from './services/StytchAuthService';
import { requestMobilePush } from './services/ai/mobilePushRequest';
import { registerTrackerSyncHandlers, initializeTrackerSync } from './services/TrackerSyncManager';
import { ensureWorkspaceLocalNumbersInBackground } from './services/tracker/ensureWorkspaceLocalNumbers';
import { initTrackerSchemaService, updateTrackerSchemaWorkspace } from './services/TrackerSchemaService';
import { registerTrackerLifecycleIpc } from './services/tracker/trackerLifecycleService';
import { initTrackerNavigationService } from './services/TrackerNavigationService';
import { initPersonalPagesService } from './services/PersonalPagesService';
import { initLocalWikiService } from './services/localWiki/LocalWikiService';
import { initTrackerSavedViewService } from './services/TrackerSavedViewService';
import { initTrackerRevisionService } from './services/tracker/trackerRevisionService';
import {
  registerTeamHandlers,
  autoMatchTeamForWorkspace,
  getOrgScopedJwt,
  resolveInviteDeepLink,
  type InviteDeepLinkOutcome,
} from './services/TeamService';
import { registerOrgProjectWalkHandlers } from './services/OrgProjectWalkService';
import {
    consumePendingOrgFeedbackLink,
} from './services/PendingOrgFeedbackLinks';
import { registerSignInAttributionHandlers } from './services/SignInAttribution';
import { registerProjectWalkClaimHandlers } from './services/ProjectWalkClaim';
import {
    getWindowIdForWindow,
    resolveActiveWorkspacePath,
    resolveActiveWorkspacePathForWindowId,
    windowStates,
    windows,
} from './window/windowState';
import { getRecentItems } from './utils/store';
import { registerTeamCustodyHandlers } from './services/TeamCustodyService';
import { registerTeamRecoveryHandlers } from './services/TeamRecoveryService';
import { findLegacyRecoveryKeyFiles } from './services/LegacyRecoveryKeyFiles';
import { registerDocumentSyncHandlers } from './ipc/DocumentSyncHandlers';
import { registerCollabTestIdentityHandlers } from './ipc/CollabTestIdentityHandlers';
import { getCollabOutboxDrainCoordinator } from './services/CollabOutboxDrainerService';
import { getCollabAssetOutboxDrainCoordinator } from './services/CollabAssetOutboxDrainCoordinator';
import { getCollabAssetStore } from './services/CollabAssetStore';
import { registerCollabBackupHandlers } from './ipc/CollabBackupHandlers';
import { flushPendingCollabBackups } from './services/CollabBackupService';
import { registerCollabConversionClient } from './services/CollabConversionClient';
import { registerCollabV3TestHandlers } from './ipc/CollabV3TestHandlers';
import { registerHeapSnapshotHandlers } from './ipc/HeapSnapshotHandlers';
import { getPermissionService } from './services/PermissionService';
import { ClaudeSettingsManager } from './services/ClaudeSettingsManager';
import { setClaudeModelPickerSource } from '@nimbalyst/runtime/ai/claudeCustomModels';
import { TrayManager } from './tray/TrayManager';
import { pathToFileURL } from 'url';
import { registerLinuxAppImageProtocolHandler } from './services/LinuxProtocolRegistration';
import { installWindowOpenGuard } from './window/windowOpenGuard';
import { openConsoleDeepLink } from './services/consoleLinks/consoleLinkHandlers';
import { resolveClaudeConfigDir } from '@nimbalyst/runtime/ai/server/providers/claudeCode/claudeConfigDir';
import { parseConversationDeepLink } from '../shared/conversationDeepLinks';
import {
    FEEDBACK_REQUEST_DEEP_LINK_HOST,
    parseFeedbackRequestDeepLink,
} from '../shared/feedbackRequestLinks';
import {
    findWorkspaceForOrgId,
    openFeedbackRequestFromDeepLink,
    openSharedDocumentFromDeepLink,
    openSharedFolderFromDeepLink,
    registerDeepLinkRoutingHandlers,
} from './deepLinks/registerDeepLinkRouting';
import { parseSharedDocumentDeepLink, parseSharedFolderDeepLink } from './deepLinks/sharedDocumentRouting';

setAuthCallbackSuccessHandler(async () => {
  try {
    await repositoryManager.reinitializeSyncWithNewConfig();
    logger.main.info('[AuthCallback] Sync reinitialized after auth');
  } catch (error) {
    logger.main.error('[AuthCallback] Failed to reinitialize sync after auth:', error);
  }
});

// Register before any startup path can create a partition session. Browsed web
// content stays microphone-denied even after Voice Mode receives an OS grant.
// The default session is skipped here: this event also fires for it, and its
// timing relative to the explicit allow-when-granted install in whenReady is
// not guaranteed — without the guard, deny-always could overwrite that gate
// and block Voice Mode capture even after the OS grant.
app.on('session-created', (createdSession) => {
  if (createdSession === session.defaultSession) return;
  installMicrophoneGate(createdSession, {
    allowWhenGranted: false,
    label: createdSession.storagePath ?? 'session-created',
  });
});

// CRITICAL: Hide dock icon when running as background Node process
// This prevents Terminal icon from appearing when Claude Code spawns child processes
if (process.env.ELECTRON_RUN_AS_NODE === '1' && process.platform === 'darwin') {
  // When Electron runs as Node (ELECTRON_RUN_AS_NODE=1), hide from dock
  // This must happen before app.whenReady()
  if (app.dock) {
    app.dock.hide();
  }
}

// Windows notifications require a stable AppUserModelID.
if (process.platform === 'win32') {
  app.setAppUserModelId('com.nimbalyst.electron');
}

// Issue #146: register the `nim-asset://` scheme as standard/secure BEFORE
// `app.whenReady` resolves. Per Electron docs, schemes must be marked as
// privileged before the app is ready or the renderer treats them as opaque
// origins. The actual request handler is wired up after whenReady.
registerNimAssetSchemeAsPrivileged();
registerNimPreviewSchemeAsPrivileged();
registerCollabAssetSchemeAsPrivileged();

// NIM-1487: no window may be spawned by an unhandled window.open — relative
// file links that slip past the renderer's link routing used to open blank
// white child windows.
installWindowOpenGuard();

// NOTE: User data directory configuration is handled in bootstrap.ts
// which runs BEFORE this file is imported, ensuring electron-store
// uses the correct path.

// Track pending file to open
let pendingFilePath: string | null = null;
// Track pending workspace to open
let pendingWorkspacePath: string | null = null;
// Track pending filter to apply
let pendingFilter: string | null = null;
// Track pending file to open within workspace (--file flag, requires --workspace)
let pendingCliFilePath: string | null = null;
let safeModeRequested = false;

// Session save interval
let sessionSaveInterval: NodeJS.Timeout | null = null;
let menuUpdateInterval: NodeJS.Timeout | null = null;
let memoryMonitorInterval: NodeJS.Timeout | null = null;

// Track if app is quitting
let isAppQuitting = false;

// Track if app is restarting (to prevent session state from being overwritten during window close)
let isAppRestarting = false;

/** Check if the app is in a restart flow (session state already saved) */
export function isRestarting(): boolean {
    return isAppRestarting;
}

/**
 * Mark the app as restarting. Set by code paths that have already persisted
 * session state and don't want window-close handlers to clobber it as
 * windows tear down (e.g. auto-update quit-and-install, MCP restart).
 */
export function setRestarting(value: boolean): void {
    isAppRestarting = value;
}

// Track app start time for memory monitoring
const appStartTime = Date.now();

// Single instance lock removed - allow multiple instances to run

const analytics = AnalyticsService.getInstance();

/**
 * Check for pending restart continuations and queue continuation prompts.
 * This is called after AIService is initialized on app startup.
 * If restart_nimbalyst was called, this queues continuation prompts for all
 * sessions that were active at restart time.
 */
async function checkForRestartContinuation(aiService: AIService): Promise<void> {
    try {
        const restartContinuationPath = path.join(app.getPath('userData'), 'restart-continuation.json');

        // Check if continuation file exists
        if (!fs.existsSync(restartContinuationPath)) {
            return;
        }

        // Read and parse continuation data
        const continuationJson = fs.readFileSync(restartContinuationPath, 'utf8');
        const continuation = JSON.parse(continuationJson);

        // Validate continuation data
        if (!continuation.sessionIds || !Array.isArray(continuation.sessionIds)) {
            logger.main.warn('[RestartContinuation] Invalid continuation data, skipping');
            fs.unlinkSync(restartContinuationPath);
            return;
        }

        const { sessionIds, timestamp } = continuation;

        // Check if continuation is stale (older than 5 minutes)
        const ageMs = Date.now() - (timestamp || 0);
        if (ageMs > 5 * 60 * 1000) {
            logger.main.warn(`[RestartContinuation] Continuation is stale (${Math.round(ageMs / 1000)}s old), skipping`);
            fs.unlinkSync(restartContinuationPath);
            return;
        }

        if (sessionIds.length === 0) {
            logger.main.info('[RestartContinuation] No active sessions to continue');
            fs.unlinkSync(restartContinuationPath);
            return;
        }

        logger.main.info(`[RestartContinuation] Found continuation for ${sessionIds.length} session(s), queueing continuation prompts`);

        // Queue continuation prompts for all sessions
        const { getQueuedPromptsStore } = await import('./services/RepositoryManager');
        const queuedPromptsStore = getQueuedPromptsStore();

        let successCount = 0;
        let errorCount = 0;

        for (const sessionId of sessionIds) {
            try {
                await queuedPromptsStore.create({
                    id: `restart-continuation-${sessionId}-${Date.now()}`,
                    sessionId,
                    prompt: 'Nimbalyst has restarted. Please continue with your work.'
                });
                successCount++;
                logger.main.info(`[RestartContinuation] Queued continuation prompt for session ${sessionId}`);
            } catch (error) {
                errorCount++;
                logger.main.error(`[RestartContinuation] Failed to queue continuation prompt for session ${sessionId}:`, error);
            }
        }

        logger.main.info(`[RestartContinuation] Continuation complete: ${successCount} succeeded, ${errorCount} failed`);

        // Delete the continuation file after processing
        fs.unlinkSync(restartContinuationPath);
    } catch (error) {
        logger.main.error('[RestartContinuation] Error checking for restart continuation:', error);
        // Try to clean up the file even on error
        try {
            const restartContinuationPath = path.join(app.getPath('userData'), 'restart-continuation.json');
            if (fs.existsSync(restartContinuationPath)) {
                fs.unlinkSync(restartContinuationPath);
            }
        } catch {}
    }
}

/**
 * Check if Claude Code is installed on first app launch.
 * This only runs once ever - on the very first launch of the app.
 * We check for the ~/.claude/ directory which is created when Claude CLI is installed.
 */
function checkClaudeCodeInstallationOnFirstLaunch(): void {
    // Only run this check once ever
    if (hasCheckedClaudeCodeInstallation()) {
        return;
    }

    try {
        // Check for the user-level Claude config directory
        const claudeSettingsDir = resolveClaudeConfigDir();
        const hasClaudeInstalled = existsSync(claudeSettingsDir);

        logger.main.info(`First launch Claude Code check: hasClaudeInstalled=${hasClaudeInstalled}`);

        // Send analytics event
        analytics.sendEvent('first_launch_claude_check', {
            hasClaudeInstalled,
        });
    } catch (error) {
        logger.main.error('Error checking Claude Code installation:', error);
    } finally {
        // Mark the check as done regardless of outcome
        markClaudeCodeInstallationChecked();
    }
}

// AI service instance
let aiService: AIService | null = null;
let runtimeSessionStore: SessionStore | null = null;
let mcpHttpServer: any = null;
let mcpConfigService: MCPConfigService | null = null;
let mcpConfigServiceCleanedUp = false;

// Publish a closure over the local variable so other modules can read the
// live MCPConfigService without back-importing this entry-point file (which
// would drag the whole app graph in at module load). See mcpConfigServiceRef.
setMcpConfigServiceGetter(() => mcpConfigService);

export { getMcpConfigService } from './mcpConfigServiceRef';

// Set custom userData path if RUN_ONE_DEV_MODE environment variable is set
// This allows running a dev instance alongside a production build without conflicts
// This must be done before app is ready and before any calls to app.getPath('userData')
if (process.env.RUN_ONE_DEV_MODE === 'true') {
    const defaultUserData = app.getPath('userData');
    const devUserData = path.join(path.dirname(defaultUserData), 'Nimbalyst-Dev');
    app.setPath('userData', devUserData);
    console.log(`Dev mode enabled: Using isolated userData path: ${devUserData}`);
}

// Log rotation constants
const MAX_DEBUG_LOG_SESSIONS = 5; // Keep current + 4 previous sessions
const MAX_MAIN_LOG_SESSIONS = 3; // Keep current + 2 previous sessions

/**
 * Rotate main process log on app startup.
 * Files: main.log (current), main.1.log (previous), main.2.log (oldest)
 */
function rotateMainLog() {
    const logsDir = join(app.getPath('userData'), 'logs');
    const baseName = 'main';
    const ext = '.log';

    try {
        // Delete oldest log if it exists
        const oldestPath = join(logsDir, `${baseName}.${MAX_MAIN_LOG_SESSIONS - 1}${ext}`);
        if (existsSync(oldestPath)) {
            unlinkSync(oldestPath);
        }

        // Shift existing logs: N-1 -> N, ..., 1 -> 2
        for (let i = MAX_MAIN_LOG_SESSIONS - 2; i >= 1; i--) {
            const currentPath = join(logsDir, `${baseName}.${i}${ext}`);
            const nextPath = join(logsDir, `${baseName}.${i + 1}${ext}`);
            if (existsSync(currentPath)) {
                renameSync(currentPath, nextPath);
            }
        }

        // Move current log to .1
        const currentLogPath = join(logsDir, `${baseName}${ext}`);
        const firstBackupPath = join(logsDir, `${baseName}.1${ext}`);
        if (existsSync(currentLogPath)) {
            renameSync(currentLogPath, firstBackupPath);
        }
    } catch (error) {
        // Log rotation is best-effort, don't fail startup
        console.error('Failed to rotate main log:', error);
    }
}

/**
 * Rotate debug logs on app startup.
 * Each log file represents one app session, preserving crash logs intact.
 * Files: nimbalyst-debug.log (current), .1.log (previous), .2.log, .3.log, .4.log (oldest)
 */
function rotateDebugLogs() {
    const userData = app.getPath('userData');
    const baseName = 'nimbalyst-debug';
    const ext = '.log';

    try {
        // Delete oldest log if it exists
        const oldestPath = join(userData, `${baseName}.${MAX_DEBUG_LOG_SESSIONS - 1}${ext}`);
        if (existsSync(oldestPath)) {
            unlinkSync(oldestPath);
        }

        // Shift existing logs: N-1 -> N, N-2 -> N-1, ..., 1 -> 2
        for (let i = MAX_DEBUG_LOG_SESSIONS - 2; i >= 1; i--) {
            const currentPath = join(userData, `${baseName}.${i}${ext}`);
            const nextPath = join(userData, `${baseName}.${i + 1}${ext}`);
            if (existsSync(currentPath)) {
                renameSync(currentPath, nextPath);
            }
        }

        // Move current log to .1
        const currentLogPath = join(userData, `${baseName}${ext}`);
        const firstBackupPath = join(userData, `${baseName}.1${ext}`);
        if (existsSync(currentLogPath)) {
            renameSync(currentLogPath, firstBackupPath);
        }
    } catch (error) {
        // Log rotation is best-effort, don't fail startup
        console.error('Failed to rotate debug logs:', error);
    }
}

// Initialize logging
function initializeLogging() {
    // electron-log handles main process logging
    logger.main.info('Application logging initialized');

    // Always capture error logs for debugging
    const debugLogPath = join(app.getPath('userData'), 'nimbalyst-debug.log');

    // Rotate main log on every startup (keeps 2 previous sessions)
    rotateMainLog();

    // Rotate debug logs on startup (development mode only - preserves previous session logs)
    if (process.env.NODE_ENV !== 'production') {
        rotateDebugLogs();
    }

    // Initialize or append to log
    try {
        const timestamp = new Date().toISOString();
        if (process.env.NODE_ENV !== 'production') {
            writeFileSync(debugLogPath, `=== Debug Log Started ${timestamp} ===\n`);
        } else {
            appendFileSync(debugLogPath, `\n=== App Started ${timestamp} ===\n`);
        }
    } catch (error) {
        logger.main.error('Failed to initialize debug log:', error);
    }

    // Listen for console logs from renderer (always capture errors)
    safeOn('console-log', (_event, data) => {
        // In production, only log errors and warnings
        if (process.env.NODE_ENV === 'production' && !['error', 'warn'].includes(data.level)) {
            return;
        }

        const logEntry = `[${data.timestamp}] [${data.level.toUpperCase()}] [${data.source}] ${data.message}\n`;
        try {
            appendFileSync(debugLogPath, logEntry);
        } catch (error) {
            // Ignore write errors
        }
    });

    logger.main.info(`Debug logs will be written to: ${debugLogPath}`);
}

// Register custom URL protocol handler (nimbalyst://)
// Must be done before app is ready on macOS
const protocolPlan = planProtocolRegistration({
    platform: process.platform,
    isDefaultApp: !!process.defaultApp,
    argv: process.argv,
    execPath: process.execPath,
    forceDevRegistration: process.env.NIMBALYST_DEV_PROTOCOL === '1',
});

if (protocolPlan.action === 'register-packaged') {
    app.removeAsDefaultProtocolClient('nimbalyst');
    app.setAsDefaultProtocolClient('nimbalyst');
} else if (protocolPlan.action === 'register-dev') {
    // Remove any stale registration first (e.g. from packaged builds or Electron Fiddle)
    app.removeAsDefaultProtocolClient('nimbalyst', protocolPlan.execPath, protocolPlan.args);
    app.setAsDefaultProtocolClient('nimbalyst', protocolPlan.execPath, protocolPlan.args);
    logger.main.info(`[DeepLink] Registered nimbalyst:// protocol for dev mode (exec: ${protocolPlan.execPath}, arg: ${protocolPlan.args.join(' ')})`);
    logger.main.info(`[DeepLink] isDefaultProtocolClient: ${app.isDefaultProtocolClient('nimbalyst', protocolPlan.execPath, protocolPlan.args)}`);
} else {
    logger.main.info(`[DeepLink] Not claiming nimbalyst:// scheme: ${protocolPlan.reason}`);
}

registerLinuxAppImageProtocolHandler();

// Single-instance lock
// Ensures only one instance runs at a time. When a second instance launches
// (e.g., from a file double-click), it forwards its context to the primary instance.
// Skip for multi-instance dev mode and Playwright tests.
const allowMultipleInstances = !!process.env.NIMBALYST_USER_DATA_DIR || !!process.env.PLAYWRIGHT;

if (!allowMultipleInstances) {
    const gotTheLock = app.requestSingleInstanceLock();

    if (!gotTheLock) {
        // Another instance holds the lock. This process only hands its launch
        // over and quits; it must not boot the app, open the shared database
        // or run the quit cleanup (#1188, #1070). Recorded before any
        // app.quit(), which emits before-quit synchronously.
        markSingleInstanceLockLost();

        logger.main.info(`[SingleInstance] Second instance launched. argv=${JSON.stringify(process.argv)}`);

        // A file in argv (Windows/Linux, or CLI open --args) is relayed through
        // a signal file. A folder (`nimbalyst .`), a missing path or a deep link
        // reaches the primary through its second-instance event, which carries
        // this process's argv and cwd.
        const launchTarget = resolveLaunchTarget(process.argv.slice(userArgsStart(app.isPackaged)), process.cwd());
        const plan = planLosingInstance({
            platform: process.platform,
            launchTarget,
            hasDeepLink: process.argv.some(arg => arg.startsWith('nimbalyst://')),
        });
        if (plan.action === 'relay-file-and-quit') {
            logger.main.info(`[SingleInstance] Found file in argv: ${plan.filePath}`);
            relayFileToLockOwner(app.getPath('userData'), plan.filePath);
            app.quit();
        } else if (plan.action === 'quit') {
            const why = plan.reason === 'no-target'
                ? 'no file, folder or deep link to hand over'
                : plan.reason === 'deep-link'
                    ? 'a deep link arg'
                    : `a ${plan.reason} target (${launchTarget?.path})`;
            logger.main.info(`[SingleInstance] Another instance holds the lock and this launch has ${why}, quitting now`);
            app.quit();
        } else {
            // macOS only: when the OS launches the packaged app to open a file
            // or a nimbalyst:// link, it arrives as an Apple Event (open-file
            // or open-url) once the event loop is running, never in argv.
            // Quitting synchronously would lose it, so wait, relay it via a
            // signal file, then quit.
            logger.main.info('[SingleInstance] Waiting for open-file or open-url');
            relayAppleEventThenQuit({
                app,
                userDataPath: app.getPath('userData'),
                timeoutMs: plan.timeoutMs,
                quit: () => app.quit(),
            });
        }
    } else {
        // We are the primary instance. When a second instance tries to launch,
        // extract any deep link URL or file path and handle it here.
        app.on('second-instance', (_event, argv, workingDirectory) => {
            handleSecondInstance(argv, workingDirectory, {
                handleDeepLink: (deepLinkUrl) => {
                    logger.main.info('[SingleInstance] Found deep link in argv:', summarizeDeepLink(deepLinkUrl));
                    handleDeepLink(deepLinkUrl);
                },
                openLaunchTarget,
            });
        });
    }
}

// Track pending deep link URL. Declared before the signal check below, which
// can queue one before the app is ready.
let pendingDeepLinkUrl: string | null = null;

// Watch for launch signals from a second instance that lost the lock: a file
// named in its argv, or on macOS an open-file or open-url Apple Event, which
// never reaches this process's second-instance argv. See launchRelay.ts.
// Only the lock owner watches: a second instance would consume the signal it
// just wrote, or one meant for the primary, and open the file itself (#1188).
if (ownsAppLifecycle()) {
    const userDataPath = app.getPath('userData');

    // A second instance may have written a signal before we started watching.
    const checkPendingSignals = () => consumeLaunchSignals(userDataPath, {
        openFile: (filePath) => {
            if (app.isReady()) {
                openFileWithWorkspaceDetection(filePath);
            } else {
                pendingFilePath = filePath;
            }
        },
        openUrl: (url) => {
            if (app.isReady()) {
                handleDeepLink(url);
            } else {
                pendingDeepLinkUrl = url;
            }
        },
    });

    // Check immediately
    checkPendingSignals();

    // Watch the userData directory for the signal files
    try {
        const signalWatcher = fs.watch(userDataPath, (eventType, filename) => {
            if (isLaunchSignalFilename(filename)) {
                // Small delay to ensure the file is fully written
                setTimeout(checkPendingSignals, 50);
            }
        });
        // Without a listener an async watch error (EMFILE once the process
        // is out of descriptors) is an uncaught exception (#1779).
        signalWatcher.on('error', (err) => {
            logger.main.warn('[SingleInstance] Launch signal watcher error:', err);
        });
    } catch (err) {
        logger.main.warn('[SingleInstance] Failed to watch for launch signals:', err);
    }
}


// Shared-document, shared-folder and feedback-request links: queues, notices
// for links that cannot be routed, and the routing itself.
registerDeepLinkRoutingHandlers();

// Project-org feedback requests land in Org mode. Queued by workspace so a
// renderer still mounting can consume the same target as a live window; see
// PendingOrgFeedbackLinks for why the sender's own window decides.
safeHandle('deep-link:consume-pending-org-feedback-request', (event, workspacePath: string) => {
    // The sender's path is resolved with the same resolver that keyed the
    // entry in `openFeedbackRequestFromDeepLink`, so the two sides agree on
    // what "this window's project" means.
    const senderWorkspacePath = resolveActiveWorkspacePathForWindowId(
        getWindowIdForWindow(BrowserWindow.fromWebContents(event.sender)),
    );
    return consumePendingOrgFeedbackLink(workspacePath, senderWorkspacePath);
});

// Same pattern for tracker deep links:
// nimbalyst://tracker/{trackerId}?orgId=...&view=document
const pendingTrackerLinks = new Map<string, TrackerDeepLinkTarget>();

safeHandle('deep-link:consume-pending-tracker', (_event, workspacePath: string) => {
    if (!workspacePath) return null;
    const pending = pendingTrackerLinks.get(workspacePath);
    if (!pending) return null;
    pendingTrackerLinks.delete(workspacePath);
    return { ...pending, workspacePath };
});

// Team-invitation handoff: nimbalyst://invite/{orgId}?email=...
// Not keyed by workspace — an invitee following this link from the email may
// have no team workspace yet, and on a cold launch no window at all. The
// single most recent outcome is held for whichever renderer mounts first.
let pendingTeamInviteOutcome: InviteDeepLinkOutcome | null = null;

safeHandle('deep-link:consume-pending-team-invite', () => {
    const pending = pendingTeamInviteOutcome;
    pendingTeamInviteOutcome = null;
    return pending;
});

async function openInboxSourceFromDeepLink(rawUrl: string): Promise<boolean> {
    try {
        const parsed = new URL(rawUrl);
        const orgId = parsed.searchParams.get('orgId');
        if (parsed.protocol !== 'nimbalyst:') return false;
        if (parsed.host === 'tracker' && orgId) {
            const trackerLink = parseTrackerDeepLink(rawUrl);
            return openTrackerFromDeepLink(
                trackerLink.trackerId,
                trackerLink.orgId,
                trackerLink.view,
            );
        }
        if (parsed.host === 'doc' && orgId) {
            const link = parseSharedDocumentDeepLink(rawUrl);
            return link ? openSharedDocumentFromDeepLink(link) : false;
        }
        if (parsed.host === 'conversation' && orgId) {
            const conversation = parseConversationDeepLink(rawUrl);
            createTeamManagementWindow({
                orgId: conversation.orgId,
                conversationId: conversation.conversationId,
            });
            return true;
        }
        if (parsed.host === FEEDBACK_REQUEST_DEEP_LINK_HOST) {
            const feedback = parseFeedbackRequestDeepLink(rawUrl);
            return feedback ? openFeedbackRequestFromDeepLink(feedback) : false;
        }
        return false;
    } catch {
        return false;
    }
}

safeHandle('deep-link:open-inbox-source', async (_event, rawUrl: string) => {
    return openInboxSourceFromDeepLink(rawUrl);
});

// Sensitive query params that must not be logged verbatim. Anything not in
// this set is logged as-is so worker-supplied error codes/messages are visible.
const SENSITIVE_DEEP_LINK_PARAMS = new Set([
    'session_token',
    'session_jwt',
    'token',
    'stytch_token',
    'oauth_state',
    'state',
]);

/**
 * Summarize a deep-link URL for logging. Keeps host/pathname intact, replaces
 * any sensitive param value with `[redacted:N]` (length only), and passes
 * everything else through. Worker error codes (`error`, `error_description`,
 * `stytch_error_type`) end up logged verbatim so a failed sign-in is diagnosable.
 */
function summarizeDeepLink(url: string): { host: string; pathname: string; params: Record<string, string> } | { rawUrl: string; parseError: string } {
    try {
        const parsed = new URL(url);
        const params: Record<string, string> = {};
        for (const [key, value] of parsed.searchParams.entries()) {
            params[key] = SENSITIVE_DEEP_LINK_PARAMS.has(key) ? `[redacted:${value.length}]` : value;
        }
        return { host: parsed.host, pathname: parsed.pathname, params };
    } catch (err) {
        return { rawUrl: url, parseError: String(err) };
    }
}

// Handle deep link URLs (nimbalyst://...)
app.on('open-url', ownerOnly('open-url', (event, url) => {
    event.preventDefault();
    logger.main.info('[DeepLink] open-url event:', summarizeDeepLink(url));

    if (app.isReady()) {
        handleDeepLink(url);
    } else {
        // Store the URL to handle after app is ready
        pendingDeepLinkUrl = url;
    }
}));

function handleAppActionLink(
    url: string,
    sourceWindow?: BrowserWindow | null,
): AppAction | null {
    const action = dispatchAppActionLink(url, {
        openProjectManager: () => {
            createWorkspaceManagerWindow();
        },
        openKeyboardShortcuts: () => {
            const targetWindow =
                sourceWindow && !sourceWindow.isDestroyed()
                    ? sourceWindow
                    : getMostRecentlyFocusedWorkspaceWindow();
            if (!targetWindow || targetWindow.isDestroyed()) {
                logger.main.warn('[AppAction] No workspace window available for keyboard shortcuts');
                return;
            }
            targetWindow.webContents.send('open-keyboard-shortcuts');
        },
        recognizedNoop: (recognizedAction) => {
            logger.main.info('[AppAction] Recognized action is not implemented yet:', recognizedAction);
        },
        unknownAction: (unknownUrl) => {
            logger.main.warn('[AppAction] Unknown action link ignored:', summarizeDeepLink(unknownUrl));
        },
    });
    return action;
}

// Handle deep link URL
async function handleDeepLink(url: string): Promise<void> {
    try {
        const parsed = new URL(url);

        // Legacy scheme callbacks are routed through the same validator, which
        // rejects everything except a nonce-bearing 127.0.0.1 callback whose
        // port matches the pending-flow ledger.
        if (parsed.host === 'auth' && parsed.pathname === '/callback') {
            await handleAuthCallbackUrl(url);
        } else if (parsed.host === 'console') {
            // A console link the web console handed back: nimbalyst://console/<console path>
            openConsoleDeepLink(url, getMostRecentlyFocusedWorkspaceWindow());
        } else if (parsed.host === 'install' || parsed.pathname?.startsWith('/install/')) {
            // Handle extension install: nimbalyst://install/com.nimbalyst.excalidraw
            const extensionId = parsed.host === 'install'
                ? parsed.pathname?.replace(/^\//, '')
                : parsed.pathname?.replace('/install/', '');

            if (extensionId) {
                logger.main.info(`[DeepLink] Extension install request: ${extensionId}`);
                queueMarketplaceInstallRequest(extensionId);
            } else {
                logger.main.warn('[DeepLink] Extension install missing extension ID');
            }
        } else if (parsed.host === 'doc' || parsed.pathname?.startsWith('/doc/')) {
            // nimbalyst://doc/{documentId}?orgId={orgId}[&projectId={teamProjectId}]
            const link = parseSharedDocumentDeepLink(url);
            if (!link) {
                logger.main.warn('[DeepLink] Shared doc link is malformed or missing documentId or orgId:', summarizeDeepLink(url));
                return;
            }
            await openSharedDocumentFromDeepLink(link);
        } else if (parsed.host === 'folder' || parsed.pathname?.startsWith('/folder/')) {
            // nimbalyst://folder/{folderId}?orgId={orgId}[&projectId={teamProjectId}]
            const link = parseSharedFolderDeepLink(url);
            if (!link) {
                logger.main.warn('[DeepLink] Shared folder link is malformed or missing folderId or orgId:', summarizeDeepLink(url));
                return;
            }
            await openSharedFolderFromDeepLink(link);
        } else if (parsed.host === FEEDBACK_REQUEST_DEEP_LINK_HOST) {
            // nimbalyst://feedback-request/{requestId}?orgId={orgId} — the app
            // half of the pasteable link, and the console's "Open in Nimbalyst"
            // hand-off. Lands on the request's Inbox row.
            const feedback = parseFeedbackRequestDeepLink(url);
            if (!feedback) {
                logger.main.warn('[DeepLink] Feedback request link is incomplete:', summarizeDeepLink(url));
                return;
            }
            await openFeedbackRequestFromDeepLink(feedback);
        } else if (parsed.host === 'invite' || parsed.pathname?.startsWith('/invite/')) {
            // Handle team invitation handoff from the web console:
            // nimbalyst://invite/{orgId}?email={email}
            let inviteLink: InviteDeepLinkTarget;
            try {
                inviteLink = parseInviteDeepLink(url);
            } catch (error) {
                logger.main.warn('[DeepLink] Invalid invite link:', {
                    link: summarizeDeepLink(url),
                    error: error instanceof Error ? error.message : String(error),
                });
                return;
            }

            await openTeamInviteFromDeepLink(inviteLink.orgId, inviteLink.email);
        } else if (parsed.host === 'action') {
            handleAppActionLink(url);
        } else if (parsed.host === 'tracker' || parsed.pathname?.startsWith('/tracker/')) {
            // Handle tracker link:
            // nimbalyst://tracker/{trackerId}?orgId={orgId}&view=document
            let trackerLink: TrackerDeepLinkTarget;
            try {
                trackerLink = parseTrackerDeepLink(url);
            } catch (error) {
                logger.main.warn('[DeepLink] Invalid tracker link:', {
                    link: summarizeDeepLink(url),
                    error: error instanceof Error ? error.message : String(error),
                });
                return;
            }

            await openTrackerFromDeepLink(
                trackerLink.trackerId,
                trackerLink.orgId,
                trackerLink.view,
            );
        } else if (parsed.host === SESSION_DEEP_LINK_HOST || parsed.pathname?.startsWith(`/${SESSION_DEEP_LINK_HOST}/`)) {
            // nimbalyst://session/{sessionId}
            const target = parseSessionDeepLink(url);
            if (!target) {
                logger.main.warn('[DeepLink] Invalid session link:', summarizeDeepLink(url));
                return;
            }
            await openSessionFromDeepLink(target.sessionId);
        } else if (parsed.host === OPEN_FILE_DEEP_LINK_HOST || parsed.pathname === `/${OPEN_FILE_DEEP_LINK_HOST}`) {
            // Open a local file, optionally at a line:
            // nimbalyst://open?path=/abs/file[&line=N]
            const target = parseOpenFileDeepLink(url);
            if (!target) {
                logger.main.warn('[DeepLink] Invalid open-file link:', summarizeDeepLink(url));
                return;
            }
            await openFileFromDeepLink(target);
        } else {
            logger.main.warn('[DeepLink] Unknown deep link:', summarizeDeepLink(url));
        }
    } catch (error) {
        logger.main.error('[DeepLink] Failed to handle deep link:', error);
    }
}

/**
 * Snapshot the workspaces currently open across all windows, for the `nim` CLI
 * endpoint descriptor. Best-effort and de-duplicated; falls back to recent
 * workspaces if no windows are open yet.
 */
/**
 * Workspaces we've already kicked backend-module startup for, so the per-document
 * `mcp:updateDocumentState` events don't re-scan extension dirs on every update.
 */
const workspaceBackendLifecycle = new WorkspaceBackendLifecycle(getDefaultBackendModuleLifecycleDeps());
onWorkspaceUsageChanged(() => {
    // Startup can wait for consent. Closing a window must not wait for it.
    void workspaceBackendLifecycle.prune().catch(error => logger.main.error('Failed to release workspace extensions:', error));
    void sweepOpenWindowsForBackendModules().catch(error => logger.main.error('Failed to start workspace extensions:', error));
});

/**
 * Start the backend modules of every enabled extension across the workspaces of
 * all currently-open windows, derived from `windowStates` (main-side, NOT the
 * renderer). The per-workspace `mcp:updateDocumentState` hook only fires once
 * the renderer pushes document state — which is driven by MCP/agent usage — so a
 * freshly-restarted app with an enabled engine would otherwise not start it
 * until something touched that window's MCP surface. This sweep (run shortly
 * after startup and on window focus) makes enabled engines come up promptly.
 * Idempotent: workspaces already swept are skipped, and `startModule` itself is
 * idempotent.
 */
async function sweepOpenWindowsForBackendModules(): Promise<boolean> {
    const seen = new Set<string>();
    const workspaces: string[] = [];
    for (const state of windowStates.values()) {
        const candidates = [
            resolveActiveWorkspacePath(state),
            state?.workspacePath,
            ...(state?.additionalWorkspacePaths ?? []),
        ];
        for (const p of candidates) {
            if (p && !seen.has(p)) {
                seen.add(p);
                workspaces.push(p);
            }
        }
    }
    let started = false;
    for (const workspacePath of workspaces) {
        started = (await workspaceBackendLifecycle.open(workspacePath)) || started;
    }
    return started;
}

function collectOpenWorkspaces(): EndpointWorkspace[] {
    const seen = new Set<string>();
    const out: EndpointWorkspace[] = [];
    try {
        for (const state of windowStates.values()) {
            const paths = new Set<string>();
            const active = resolveActiveWorkspacePath(state);
            if (active) paths.add(active);
            if (state?.workspacePath) paths.add(state.workspacePath);
            for (const p of state?.additionalWorkspacePaths ?? []) paths.add(p);
            for (const p of paths) {
                if (!p || seen.has(p)) continue;
                seen.add(p);
                out.push({ path: p, name: path.basename(p) });
            }
        }
        if (out.length === 0) {
            for (const item of getRecentItems('workspaces')) {
                if (!item?.path || seen.has(item.path)) continue;
                seen.add(item.path);
                out.push({ path: item.path, name: (item as any).name ?? path.basename(item.path) });
            }
        }
    } catch {
        /* best-effort */
    }
    return out;
}

/**
 * Handle the team-invitation handoff the web console sends after it accepts an
 * invitation in the browser: `nimbalyst://invite/{orgId}?email={email}`.
 *
 * Unlike the doc/folder/tracker links this does not target a workspace — a new
 * invitee has none — so the outcome goes to whichever window is frontmost, and
 * is queued for a renderer that has not mounted yet (cold launch from the
 * email).
 */
async function openTeamInviteFromDeepLink(orgId: string, email?: string): Promise<void> {
    const outcome = await resolveInviteDeepLink(orgId, email);
    logger.main.info('[DeepLink] Team invite outcome:', {
        status: outcome.status,
        orgId,
        hasEmail: !!email,
    });

    // The outcome is only ever read through `consume-pending-team-invite`,
    // which clears it. The event below is a bare nudge carrying no payload, so
    // a renderer that is mid-mount (draining) and one that is already listening
    // cannot both apply the same invitation.
    pendingTeamInviteOutcome = outcome;

    const target = getMostRecentlyFocusedWorkspaceWindow();
    if (!target || target.isDestroyed()) {
        // No project window to surface this in — the workspace manager is the
        // only place a brand-new invitee can act on it.
        createWorkspaceManagerWindow();
        return;
    }

    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
    app.focus({ steal: true });
    target.webContents.send('deep-link:team-invite-available');
}

/**
 * Route a tracker deep link to the matching team workspace. Mirrors the
 * shared-document flow, but targets tracker mode + tracker-item selection.
 */
async function openTrackerFromDeepLink(
    trackerId: string,
    orgId: string,
    view?: TrackerDeepLinkView,
): Promise<boolean> {
    const trackerLink: TrackerDeepLinkTarget = {
        trackerId,
        orgId,
        ...(view ? { view } : {}),
    };
    const reason = !isAuthenticated() ? 'not-authenticated' : 'no-workspace';
    const workspacePath = isAuthenticated() ? await findWorkspaceForOrgId(orgId) : null;

    if (!workspacePath) {
        logger.main.warn('[DeepLink] Cannot route tracker:', { reason, ...trackerLink });
        const fallback = getMostRecentlyFocusedWorkspaceWindow();
        if (fallback) {
            if (fallback.isMinimized()) fallback.restore();
            fallback.focus();
            fallback.webContents.send('deep-link:tracker-not-available', {
                ...trackerLink,
                reason,
            });
        }
        return false;
    }

    // A link may address the item by an id it no longer has: `fm:<type>:<path>`
    // links were minted before a shared plan was promoted to a stable id, and
    // issue keys were never row ids to begin with. Resolve here, in main, so the
    // renderer only ever receives an id it can actually select.
    trackerLink.trackerId = await resolveTrackerDeepLinkId(database, workspacePath, trackerId);
    if (trackerLink.trackerId !== trackerId) {
        logger.main.info('[DeepLink] Resolved tracker id:', { from: trackerId, to: trackerLink.trackerId });
    }

    pendingTrackerLinks.set(workspacePath, trackerLink);

    const existing = findWindowByWorkspace(workspacePath);
    if (existing && !existing.isDestroyed()) {
        if (existing.isMinimized()) existing.restore();
        existing.focus();
        existing.webContents.send('deep-link:open-tracker', {
            ...trackerLink,
            workspacePath,
        });
        logger.main.info('[DeepLink] Routed tracker to existing window:', {
            workspacePath,
            trackerId,
            view,
        });
        return true;
    }

    logger.main.info('[DeepLink] Opening new window for tracker workspace:', {
        workspacePath,
        trackerId,
        view,
    });
    createWindow(false, true, workspacePath);
    return true;
}

/**
 * Open a local AI session in its project's window, with the same routing a
 * session notification click uses (focus the project's window, or open the
 * project and queue the selection). An id with no local session opens nothing:
 * the frontmost project window shows its "could not be found" warning.
 */
async function openSessionFromDeepLink(sessionId: string): Promise<void> {
    let session: { workspacePath?: string | null } | null = null;
    try {
        session = await AISessionsRepository.get(sessionId);
    } catch (error) {
        logger.main.warn('[DeepLink] Could not read session for link:', { sessionId, error });
    }
    const frontmost = getMostRecentlyFocusedWorkspaceWindow();
    const frontmostWorkspacePath = frontmost && !frontmost.isDestroyed()
        ? resolveActiveWorkspacePathForWindowId(getWindowIdForWindow(frontmost)) ?? null
        : null;

    const plan = planSessionDeepLinkOpen(sessionId, session, frontmostWorkspacePath);
    if (plan.action === 'ignore') {
        logger.main.warn('[DeepLink] Session link names no local session and no project window is open:', { sessionId });
        return;
    }
    if (plan.action === 'not-found') {
        logger.main.warn('[DeepLink] Session link names no local session:', { sessionId });
    }
    notificationService.navigateToSession({ sessionId: plan.sessionId, workspacePath: plan.workspacePath, sourceLabel: '' });
}

/**
 * Deep-link twin of the OS open-file path. Stricter than
 * openFileWithWorkspaceDetection's fallbacks: a link any web page can mint
 * must not enroll new workspaces, land arbitrary files in the frontmost
 * window, or make the filesystem contact another host. resolveOpenFileDeepLinkTarget
 * admits only a regular file whose real path is inside a recent workspace,
 * and refuses UNC and device paths before any filesystem call.
 */
async function openFileFromDeepLink(target: OpenFileDeepLinkTarget): Promise<boolean> {
    const decision = resolveOpenFileDeepLinkTarget(target.path, {
        platform: process.platform,
        recentWorkspaces: getRecentItems('workspaces').map(item => item.path),
        // The native call reports the case stored on disk, which the gate needs
        // on case-insensitive macOS volumes. Elsewhere the two agree on case.
        realpath: p => (process.platform === 'darwin' ? fs.realpathSync.native(p) : fs.realpathSync(p)),
        isFile: p => fs.statSync(p).isFile(),
    });
    if (!decision.ok) {
        logger.main.warn('[DeepLink] Open-file link refused:', { reason: decision.reason, path: target.path });
        return false;
    }
    await openFileWithWorkspaceDetection(decision.filePath, target.line);
    return true;
}

// Handle file open from OS (macOS). A second instance relays it instead (above).
app.on('open-file', ownerOnly('open-file', (event, path) => {
    event.preventDefault();
    logger.main.info(`open-file event received: ${path}`);

    // `open -a Nimbalyst <folder>` and folders dropped on the Dock icon.
    if (statPathKind(path) === 'directory') {
        if (app.isReady()) {
            openLaunchTarget({ kind: 'directory', path });
        } else {
            pendingWorkspacePath = path;
        }
        return;
    }

    if (app.isReady()) {
        openFileWithWorkspaceDetection(path);
    } else {
        // Store the file path to open after app is ready
        pendingFilePath = path;
    }
}));

/**
 * Open what a launch asked for in the running app. Returns false when there
 * was nothing to open, so the caller falls back to focusing a window.
 */
function openLaunchTarget(target: LaunchTarget): boolean {
    if (target.kind === 'directory') {
        logger.main.info(`[LaunchTarget] Opening folder: ${target.path}`);
        openOrFocusWorkspaceWindow(target.path);
        updateTrackerSchemaWorkspace(target.path);
        return true;
    }
    if (target.kind === 'file') {
        logger.main.info(`[LaunchTarget] Opening file: ${target.path}`);
        void openFileWithWorkspaceDetection(target.path);
        return true;
    }
    logger.main.warn(`[LaunchTarget] Path does not exist: ${target.path}`);
    return false;
}

// Helper function to open a file with workspace detection
async function openFileWithWorkspaceDetection(filePath: string, line?: number): Promise<void> {
    // Detect which workspace this file belongs to
    const workspacePath = detectFileWorkspace(filePath);

    // The window whose rail holds the project may be showing another rail
    // project; it switches to the file's project before the file opens. This
    // also covers a file that window already has open.
    if (workspacePath && loadFileIntoWorkspaceWindow(workspacePath, filePath, line)) {
        return;
    }

    // Check if file is already open in a window
    if (reloadIntoWindowWithFile(filePath, line)) {
        return;
    }

    if (workspacePath) {
        // File belongs to a known workspace
        logger.main.info(`File belongs to workspace: ${workspacePath}`);

        // No open window holds the project: create a workspace window for it
        const workspaceWindow = createWindow(false, true, workspacePath, undefined, {
            startupReveal: true,
            startupFrontmost: true,
        });
        updateTrackerSchemaWorkspace(workspacePath);
        // createWindow reveals the window itself — inactive while this runs
        // during launch, activating for a file opened later.
        loadFileIntoWindow(workspaceWindow, filePath, undefined, line);
    } else {
        // File is not in a known workspace - open it in the frontmost workspace window as an external file
        logger.main.info(`File not in known workspace, opening as external file in frontmost window`);

        const frontmostWindow = getMostRecentlyFocusedWorkspaceWindow();
        if (frontmostWindow) {
            await loadFileIntoWindow(frontmostWindow, filePath, undefined, line);
        } else {
            // No workspace windows open - try to detect a project root and open it
            const suggestedWorkspace = suggestWorkspaceForFile(filePath);
            if (suggestedWorkspace && suggestedWorkspace !== path.dirname(filePath)) {
                logger.main.info(`Opening suggested workspace: ${suggestedWorkspace}`);
                addToRecentItems('workspaces', suggestedWorkspace, path.basename(suggestedWorkspace));
                const newWindow = createWindow(false, true, suggestedWorkspace, undefined, {
                    startupReveal: true,
                    startupFrontmost: true,
                });
                updateTrackerSchemaWorkspace(suggestedWorkspace);
                loadFileIntoWindow(newWindow, filePath, undefined, line);
            } else {
                // No project root detected - use the file's directory as workspace
                const fileDir = path.dirname(filePath);
                logger.main.info(`Using file directory as workspace: ${fileDir}`);
                addToRecentItems('workspaces', fileDir, path.basename(fileDir));
                const newWindow = createWindow(false, true, fileDir, undefined, {
                    startupReveal: true,
                    startupFrontmost: true,
                });
                updateTrackerSchemaWorkspace(fileDir);
                loadFileIntoWindow(newWindow, filePath, undefined, line);
            }
        }
    }
}

// Parse command line arguments
function parseCommandLineArgs() {
    logger.main.info(`Full process.argv:`, process.argv);
    const args = process.argv.slice(app.isPackaged ? 1 : 2);
    logger.main.info(`Parsing command line args (after slice):`, args);

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        logger.main.info(`Checking arg[${i}]: "${arg}"`);

        if (isSafeModeArgument(arg)) {
            safeModeRequested = true;
            logger.main.warn('[SAFE MODE] Session restoration will be skipped');
        } else if (arg === '--workspace' && i + 1 < args.length) {
            pendingWorkspacePath = args[i + 1];
            logger.main.info(`✓ Workspace path from CLI: ${pendingWorkspacePath}`);
        } else if (arg === '--file' && i + 1 < args.length) {
            pendingCliFilePath = args[i + 1];
            logger.main.info(`✓ File path from CLI (--file): ${pendingCliFilePath}`);
        } else if (arg === '--filter' && i + 1 < args.length) {
            pendingFilter = args[i + 1];
            logger.main.info(`✓ Filter from CLI: ${pendingFilter}`);
        } else if (arg.startsWith('nimbalyst://')) {
            pendingDeepLinkUrl = arg;
            logger.main.info(`[SingleInstance] Found deep link in argv: ${arg.substring(0, 60)}...`);
        }
    }

    // Plain path argument: `nimbalyst .`, `nimbalyst notes.md`, or a file the
    // OS passes as an argument on Windows/Linux.
    const launchTarget = resolveLaunchTarget(args, process.cwd());
    if (launchTarget?.kind === 'directory' && !pendingWorkspacePath) {
        pendingWorkspacePath = launchTarget.path;
        logger.main.info(`✓ Folder from CLI: ${pendingWorkspacePath}`);
    } else if (launchTarget?.kind === 'file') {
        pendingFilePath = launchTarget.path;
        logger.main.info(`✓ File path from CLI: ${pendingFilePath}`);
    } else if (launchTarget?.kind === 'missing') {
        logger.main.warn(`Path from CLI does not exist: ${launchTarget.path}`);
    }

    // Validate --file requires --workspace
    if (pendingCliFilePath && !pendingWorkspacePath) {
        logger.main.warn('--file flag requires --workspace to be specified. Ignoring --file.');
        pendingCliFilePath = null;
    }

    logger.main.info(`FINAL: pendingFilePath=${pendingFilePath}, pendingWorkspacePath=${pendingWorkspacePath}, pendingFilter=${pendingFilter}, pendingCliFilePath=${pendingCliFilePath}`);
}


// --- ACTIVATION DEBUGGING ---
// Log every app activation and browser-window-focus event to trace focus stealing during launch
const appLaunchTime = Date.now();
function activationLog(msg: string) {
    const elapsed = Date.now() - appLaunchTime;
    // Use logger directly since overrideConsole() hasn't run yet at startup
    // logger.main.info(`[ACTIVATION +${elapsed}ms] ${msg}`);
}

app.on('did-become-active', () => {
    activationLog('app did-become-active');
});

app.on('did-resign-active', () => {
    activationLog('app did-resign-active');
});

app.on('browser-window-focus', (_event, win) => {
    activationLog(`browser-window-focus: window id=${win.id} title="${win.getTitle()}"`);
});

app.on('browser-window-blur', (_event, win) => {
    activationLog(`browser-window-blur: window id=${win.id} title="${win.getTitle()}"`);
});

app.on('activate', () => {
    activationLog('app activate event fired');
});

// Monkey-patch BrowserWindow prototype to log show/focus calls with stack traces
const origShow = BrowserWindow.prototype.show;
BrowserWindow.prototype.show = function(this: BrowserWindow) {
    activationLog(`BrowserWindow.show() called on id=${this.id} title="${this.getTitle()}"\n  stack: ${new Error().stack?.split('\n').slice(1, 4).join('\n  ')}`);
    return origShow.call(this);
};

const origShowInactive = BrowserWindow.prototype.showInactive;
BrowserWindow.prototype.showInactive = function(this: BrowserWindow) {
    activationLog(`BrowserWindow.showInactive() called on id=${this.id} title="${this.getTitle()}"\n  stack: ${new Error().stack?.split('\n').slice(1, 4).join('\n  ')}`);
    return origShowInactive.call(this);
};

const origFocus = BrowserWindow.prototype.focus;
BrowserWindow.prototype.focus = function(this: BrowserWindow) {
    activationLog(`BrowserWindow.focus() called on id=${this.id} title="${this.getTitle()}"\n  stack: ${new Error().stack?.split('\n').slice(1, 4).join('\n  ')}`);
    return origFocus.call(this);
};
// --- END ACTIVATION DEBUGGING ---

// App ready handler. Electron emits ready even after an early app.quit(), so a
// second instance must skip this explicitly (#1188).
app.whenReady().then(ownerOnly('app initialisation', async () => {
    analytics.init();
    workspaceBackendLifecycle.observeModuleStarts();
    checkpoint('app-ready');

    // Enable lazy Git runner startup on Linux for shell tracking and status reads.
    configureGitRunner();

    // Windows opened from here on are revealed without activating; the app is
    // foregrounded exactly once, after the last of them is on screen.
    beginStartupActivation();

    // The default renderer session may use the microphone after Voice Mode has
    // explicitly obtained the OS grant. Non-default sessions are deny-always.
    installMicrophoneGate(session.defaultSession, {
        allowWhenGranted: true,
        label: 'default',
    });

    // Raise the file descriptor soft limit from the macOS default of 256.
    // Nimbalyst uses recursive fs.watch, chokidar per open tab, terminal PTYs,
    // and database connections — 256 FDs is far too low and causes silent
    // watcher failures (EMFILE) on machines that haven't manually raised it.
    if (process.platform === 'darwin' || process.platform === 'linux') {
        try {
            process.setFdLimit(10240);
        } catch {
            // setFdLimit may fail if the hard limit is lower — not fatal
        }
    }

    // Apply saved spellcheck preference (enabled by default)
    const spellcheckEnabled = getAppSetting<boolean>('spellcheckEnabled');
    if (spellcheckEnabled === false) {
        session.defaultSession.setSpellCheckerEnabled(false);
    }

    // Set the spellchecker LANGUAGE. Chromium otherwise defaults to en-US and
    // ignores the OS locale, so an `en_CA` user sees Canadian spelling flagged
    // as wrong. Prefer a saved override, else the system locale. macOS uses the
    // OS spellchecker and ignores setSpellCheckerLanguages, so skip it there.
    if (spellcheckEnabled !== false && process.platform !== 'darwin') {
        try {
            const available = session.defaultSession.availableSpellCheckerLanguages ?? [];
            const saved = getAppSetting<string[]>('spellcheckLanguages');
            const localeSource =
                app.getSystemLocale?.() ||
                app.getLocale() ||
                process.env.LC_ALL ||
                process.env.LANG ||
                process.env.LC_MESSAGES;
            const langs = resolveSpellCheckerLanguages(localeSource, available, saved);
            if (langs.length > 0) {
                session.defaultSession.setSpellCheckerLanguages(langs);
            }
        } catch {
            // Non-fatal: fall back to Chromium's default language selection.
        }
    }

    // Issue #146: wire up the `nim-asset://` request handler. Workspaces are
    // added to its allowlist below, as windows register their workspace path.
    registerNimAssetProtocolHandler();

    // `nim-preview://` serves HTML/CSS/JS assets from active workspaces to the
    // BrowserSessionService's WebContentsView. Workspaces are added to the
    // allowlist alongside nim-asset below.
    registerNimPreviewProtocolHandler();

    // Browser session IPC handlers + state-changed event broadcast. The
    // service itself owns the WebContentsView pool.
    registerBrowserSessionHandlers();

    // collab-asset:// document attachment handler. Same-origins the production
    // worker request from Chromium's perspective, so we can keep
    // webSecurity:true. The per-doc registry is populated by
    // document-sync:open / torn down by document-sync:close-doc.
    //
    // No key material is wired in on purpose: attachments are encrypted at rest
    // server-side under the team DEK, so this side only fetches and serves.
    installCollabAssetProtocolHandler({
        getOrgScopedJwt,
        getAccountId: getPersonalUserId,
        assetStore: getCollabAssetStore(),
        getCollabHttpUrl: () => {
            const config = getSessionSyncConfig();
            const isDev = process.env.NODE_ENV !== 'production';
            const env = isDev ? config?.environment : undefined;
            return env === 'development'
                ? 'http://localhost:8790'
                : 'https://sync.nimbalyst.com';
        },
    });

    // Show splash screen immediately so the user sees something while we initialize
    // Skip splash in Playwright tests - the splash window would be returned by firstWindow()
    // instead of the actual workspace window, causing tests to fail
    if (!process.env.PLAYWRIGHT) {
        showSplashScreen();
    }

    // Override console methods to capture all console output in log file
    // This must be called FIRST before any console.log calls
    overrideConsole();

    logger.main.info('App ready');

    // Start async PATH detection early (doesn't block startup)
    initEnhancedPath().catch(err => {
        logger.main.warn('Failed to initialize enhanced PATH:', err);
    });

    // Run migrations based on version changes
    runMigrations(app.getVersion());

    // Track app launch for community popup fallback
    const launchCount = incrementLaunchCount();
    logger.main.info(`App launch count: ${launchCount}`);

    // Track app launch in feature usage system
    FeatureUsageService.getInstance().recordUsage(FEATURES.APP_LAUNCH);

    // Check if Claude Code is installed (only on very first launch)
    checkClaudeCodeInstallationOnFirstLaunch();

    // Fire user_created event on very first launch (launchCount === 1)
    if (launchCount === 1) {
        analytics.sendEvent('user_created', {
            $set_once: { first_seen_version: app.getVersion() },
        });
    }

    // Parse command line arguments
    parseCommandLineArgs();

    // Initialize logging
    initializeLogging();

    // NOTE: Stytch auth is initialized lazily when sync is requested for a project
    // This avoids loading sync code at startup and prevents IPC handler registration issues

    // Initialize PGLite database
    markStart('database-init');
    try {
        // Before anything can open -- and therefore CREATE -- a database at the
        // live path, put back one that an interrupted recovery left displaced.
        // A recovery killed between its two renames leaves no database where
        // the app looks for it and a perfectly good copy one name over; this
        // reads the journal that recovery wrote before it moved anything and
        // acts on the paths recorded there. `blockDatabaseOpen` is the case
        // where it cannot: throwing here surfaces the failure dialog, which is
        // where the user can restore, rather than silently starting empty.
        // `resolveDatabaseUserDataPath`, not `app.getPath('userData')`: the
        // recovery journal is written next to the database, and
        // `NIMBALYST_USER_DATA_PATH` can put the database somewhere else. Read
        // from the wrong root this returns "no interrupted recovery" for an
        // install that has one.
        const interruptedRecovery = reconcileRecoveryOnStartup({
            userDataPath: resolveDatabaseUserDataPath(),
            log: (level, msg, meta) => logger.main[level](msg, meta),
        });
        if (interruptedRecovery.plan.blockDatabaseOpen) {
            throw new Error(interruptedRecovery.plan.message);
        }

        runtimeSessionStore = await initializeDatabase();
        markEnd('database-init');
        logger.main.info('Database initialization completed');
      } catch (error) {
        logger.main.error('Error initializing database:', error);

        // If the error was already handled with a user-facing dialog (e.g. DATABASE_LOCKED),
        // don't show a second dialog. The dialog's own callback will call app.quit().
        if (error instanceof HandledError) {
            logger.main.info('Database error already handled via dialog, skipping redundant error UI');
            return;
        }

        await showDatabaseStartupFailure(error);

        // Exit the app
        app.quit();
        return;
    }

    // Set dock icon for macOS. Shared with TrayPanelWindow, which has to
    // re-apply it after setting the activation policy.
    applyDockIcon();

    // Register all IPC handlers
    markStart('ipc-handlers');
    registerFileHandlers();
    registerWorkspaceHandlers();
    registerWorkspaceWatcherHandlers();
    registerSettingsHandlers();
    registerWindowHandlers();
    registerWindowChromeHandlers();
    registerEditorStateHandlers();
    await registerHistoryHandlers();
    await registerSessionHandlers();
    await registerSessionStateHandlers();
    await registerThemeHandlers();
    setupWorkspaceManagerHandlers();
    safeOn('app-action:dispatch', (event, url: unknown) => {
        if (typeof url !== 'string') {
            logger.main.warn('[AppAction] Ignoring non-string renderer action link');
            return;
        }
        handleAppActionLink(url, BrowserWindow.fromWebContents(event.sender));
    });
    setupTeamManagementHandlers({
        listTrackerItemsForOrg: async (orgId) => {
            const workspacePath = await findWorkspaceForOrgId(orgId);
            if (!workspacePath) return [];
            return documentServices.get(workspacePath)?.listTrackerItems() ?? [];
        },
    });
    setupTrayPanelHandlers({
        getFeed: () => TrayManager.getInstance().buildPanelFeed(),
        onSelectSession: (sessionId, workspacePath) =>
            TrayManager.getInstance().handleSessionClick(sessionId, workspacePath),
        onNewSession: () => TrayManager.getInstance().handleNewSession(),
        onOpenApp: () => TrayManager.getInstance().handleOpenApp(),
        onClearAllUnread: () => {
            void TrayManager.getInstance().clearAllUnreadSessions();
        },
    });
    setupMenuBarIslandHandlers({
        onSelectSession: (sessionId, workspacePath) =>
            TrayManager.getInstance().handleSessionClick(sessionId, workspacePath),
        onExpandedChange: (expanded) =>
            TrayManager.getInstance().onIslandExpandedChange(expanded),
        onNewSession: () => TrayManager.getInstance().handleNewSession(),
        onOpenApp: () => TrayManager.getInstance().handleOpenApp(),
        onSettingChange: (change) => TrayManager.getInstance().applyIslandSetting(change),
        onClearAllUnread: () => {
            void TrayManager.getInstance().clearAllUnreadSessions();
        },
    });
    setupSessionFileHandlers();
    setupCanvasRevisionProvenanceHandlers();
    registerSlashCommandHandlers();
    registerActionPromptHandlers();
    await registerUsageAnalyticsHandlers();
    registerYearInReviewHandlers();
    registerAttachmentHandlers();
    registerProjectSelectionHandlers();
    registerMultiProjectRailHandlers();
    registerProjectAppearanceHandlers();
    registerClaudeCodeHandlers();
    registerCodexAuthHandlers();
    initializeClaudeCodeSessionHandlers();  // Initialize Claude Code session import
    getExternalSessionService().initialize(); // Explicit opt-in only; waits for first usable before watching.
    registerAnalyticsHandlers();
    registerFeatureUsageHandlers();
    registerNotificationHandlers();
    registerClaudeUsageHandlers();
    claudeUsageService.initialize();
    registerCodexUsageHandlers();
    codexUsageService.initialize();
    registerGeminiUsageHandlers();
    registerGeminiAuthHandlers();
    geminiUsageService.initialize();
    registerPermissionHandlers();
    registerGitStatusHandlers();
    registerShellCommandHandlers();
    registerGitHandlers();
    registerWorktreeHandlers();
    registerPullRequestHandlers();
    registerGithubIssueHandlers();
    registerReadReceiptHandlers();
    registerTrackerPersonalStateHandlers();
    registerTrackerPageLinkHandlers();
    registerTrackerPageTypeHandlers();
    registerLinkPreviewHandlers();
    registerCodeExcerptHandlers();
    registerWakeupHandlers();
    registerBlitzHandlers();
    registerProjectMigrationHandlers();
    registerSuperLoopHandlers();
    registerMCPConfigHandlers();
    registerMcpSessionStatusHandlers();
    registerOpenCodeConfigHandlers();
    registerClaudeCodePluginHandlers();
    const activeSqlite = database.getActiveSQLiteDatabase();
    if (database.getEngine() === 'sqlite' && activeSqlite) {
        const userDataPath = process.env.NIMBALYST_USER_DATA_PATH || app.getPath('userData');
        registerDatabaseBrowserSqliteHandlers({
            sqlite: activeSqlite,
            backupService: database.getBackupService() as any,
            sqliteFilePath: join(userDataPath, 'sqlite-db', 'nimbalyst.sqlite'),
        });
    } else {
        registerDatabaseBrowserHandlers();
    }
    registerMigrationHandlers();
    registerRecoveryHandlers();
    registerTerminalHandlers();
    registerExportHandlers();
    registerShareHandlers();
    registerTrackerSyncHandlers();
    registerSemanticSearchHandlers();
    // Reactively catalog trackers into the memory engine (when enabled) and
    // serve Quick Open semantic search.
    SemanticCatalogService.getInstance().start();
    initTrackerSchemaService(); // Register IPC handlers + load built-in schemas
    registerTrackerLifecycleIpc(); // Promote to team / archive, from the UI
    initTrackerNavigationService();
    initPersonalPagesService();
    initLocalWikiService();
    initTrackerSavedViewService();
    initTrackerRevisionService();

    // Initialize commit-tracker linking (listens to GitRefWatcher for all commits)
    commitTrackerLinker.initialize({ getDatabase: () => database });
    gitRefWatcher.onCommitDetected((event) => commitTrackerLinker.handleCommitDetected(event));

    registerTeamHandlers();
    registerOrgProjectWalkHandlers();
    registerSignInAttributionHandlers();
    registerProjectWalkClaimHandlers();
    registerTeamInboxHandlers({
        openInboxSource: openInboxSourceFromDeepLink,
    });
    registerConversationHandlers();
    registerFeedbackRequestHandlers();
    registerOrgSettingsHandlers();
    registerTeamCustodyHandlers();
    registerTeamRecoveryHandlers();
    // Custody retirement does not prove every old organization was recovered.
    findLegacyRecoveryKeyFiles();
    registerCollabConversionClient();
    registerDocumentSyncHandlers();
    // No-op outside an unpackaged Playwright run with the collab harness env.
    registerCollabTestIdentityHandlers();
    getCollabOutboxDrainCoordinator().start();
    getCollabAssetOutboxDrainCoordinator().start();
    registerCollabBackupHandlers();
    registerCollabV3TestHandlers();
    registerHeapSnapshotHandlers();
    markEnd('ipc-handlers');

    // Initialize system tray for session status visibility
    try {
        const trayManager = TrayManager.getInstance();
        trayManager.setDatabase(database);
        await trayManager.initialize();
    } catch (error) {
        logger.main.error('[TrayManager] Failed to initialize:', error);
    }

    // Inject MCP config loader into ClaudeCodeProvider
    // This allows the runtime package to load merged user + workspace MCP configs
    mcpConfigService = new MCPConfigService();

    // Start watching user-level MCP config for changes
    mcpConfigService.startWatchingUserConfig();

    // Register change callback to notify all windows when MCP config changes
    mcpConfigService.onChange((scope, workspacePath) => {
        logger.mcp.info('[MCP] Config changed:', { scope, workspacePath });

        // Notify all windows
        BrowserWindow.getAllWindows().forEach(window => {
            if (!window.isDestroyed()) {
                window.webContents.send('mcp-config-changed', { scope, workspacePath });
            }
        });
    });

    // NIM-2372: Claude Code discovers its own MCP config again (no more
    // `--strict-mcp-config`), so Nimbalyst's off-toggle has to be expressed in the
    // CLI's own vocabulary. Both Claude loaders project it before handing back the
    // enabled set. Servers skipped for a pending OAuth are deliberately NOT
    // included — they're unauthorized, not user-disabled.
    const syncClaudeDisabledServers = async (
        workspacePath: string | undefined,
        allServers: Record<string, MCPServerConfig>
    ): Promise<void> => {
        await mcpConfigService?.projectClaudeCodeDisabledServers(workspacePath, allServers);
    };

    // Servers the loader below withheld on its most recent pass, per workspace.
    // The session status surface reads these so an unauthorized server shows up
    // as "needs authorization" instead of vanishing with only a log line
    // (GH #1057). Keyed by workspace because one main process serves several.
    const claudeAgentWithheldServerNames = new Map<string, string[]>();
    const withheldNamesKey = (workspacePath?: string) => workspacePath ?? '';

    ClaudeCodeProvider.setMCPConfigLoader(async (workspacePath?: string) => {
        if (!mcpConfigService) {
            throw new Error('MCP config service not initialized');
        }
        const mergedConfig = await mcpConfigService.getMergedConfig(workspacePath);
        const allServers = mergedConfig.mcpServers || {};

        // Filter to servers enabled for Claude Agent and process for runtime
        // (On Windows, converts npm/npx/etc commands to .cmd equivalents)
        const enabledServers: Record<string, any> = {};
        const withheldServers: string[] = [];
        for (const [name, config] of Object.entries(allServers)) {
            if (isMCPServerEnabledForProvider(config as MCPServerConfig, MCP_PROVIDER_IDS.CLAUDE_AGENT)) {
                // Claude Code speaks HTTP natively, so a server with no OAuth is
                // passed through instead of being routed through the gateway.
                // A server Nimbalyst holds a credential for still goes through
                // it -- the config alone cannot tell those two apart (NIM-2433).
                const claudeHttp = await mcpConfigService.resolveMcpRemoteOptions(
                    config as MCPServerConfig,
                    { nativeHttpSupported: true }
                );
                const isAuthorized = await mcpConfigService.isOAuthAuthorized(config as MCPServerConfig, claudeHttp);
                if (!isAuthorized) {
                    logger.mcp.info(`[MCP] Skipping unauthorized OAuth server for Claude Agent: ${name}`);
                    withheldServers.push(name);
                    continue;
                }
                enabledServers[name] = mcpConfigService.processServerConfigForRuntime(config as any, claudeHttp);
            }
        }
        claudeAgentWithheldServerNames.set(withheldNamesKey(workspacePath), withheldServers);
        await syncClaudeDisabledServers(workspacePath, allServers);
        return enabledServers;
    });

    ClaudeCodeProvider.setMcpWithheldNamesLoader(
        (workspacePath?: string) => claudeAgentWithheldServerNames.get(withheldNamesKey(workspacePath)) ?? []
    );
    OpenAICodexProvider.setMCPConfigLoader(async (workspacePath?: string) => {
        if (!mcpConfigService) {
            throw new Error('MCP config service not initialized');
        }
        const mergedConfig = await mcpConfigService.getMergedConfig(workspacePath);
        const allServers = mergedConfig.mcpServers || {};

        // Filter to servers enabled for Codex and process for runtime
        const enabledServers: Record<string, any> = {};
        for (const [name, config] of Object.entries(allServers)) {
            if (isMCPServerEnabledForProvider(config as MCPServerConfig, MCP_PROVIDER_IDS.CODEX)) {
                // Codex speaks Streamable HTTP natively. Rewriting a server that is
                // also present in ~/.codex/config.toml to a stdio entry
                // makes Codex deep-merge `command` with the persisted `url`, which
                // is an invalid mixed-transport configuration.
                const codexHttp = await mcpConfigService.resolveMcpRemoteOptions(
                    config as MCPServerConfig,
                    { nativeHttpSupported: true }
                );
                const isAuthorized = await mcpConfigService.isOAuthAuthorized(config as MCPServerConfig, {
                    ...codexHttp,
                    useMcpRemoteForNativeOAuth: true,
                });
                if (!isAuthorized) {
                    logger.mcp.info(`[MCP] Skipping unauthorized OAuth server for Codex: ${name}`);
                    continue;
                }
                enabledServers[name] = mcpConfigService.processServerConfigForRuntime(
                    config as MCPServerConfig,
                    { ...codexHttp, useMcpRemoteForNativeOAuth: true }
                );
            }
        }
        return enabledServers;
    });
    // Codex ACP shares the Codex MCP enablement filter -- it's the same Codex
    // CLI under the hood, just with a different transport.
    OpenAICodexACPProvider.setMCPConfigLoader(async (workspacePath?: string) => {
        if (!mcpConfigService) {
            throw new Error('MCP config service not initialized');
        }
        const mergedConfig = await mcpConfigService.getMergedConfig(workspacePath);
        const allServers = mergedConfig.mcpServers || {};

        const enabledServers: Record<string, any> = {};
        for (const [name, config] of Object.entries(allServers)) {
            if (isMCPServerEnabledForProvider(config as MCPServerConfig, MCP_PROVIDER_IDS.CODEX)) {
                const isAuthorized = await mcpConfigService.isOAuthAuthorized(config as MCPServerConfig, {
                    useMcpRemoteForNativeOAuth: true,
                });
                if (!isAuthorized) {
                    logger.mcp.info(`[MCP] Skipping unauthorized OAuth server for Codex ACP: ${name}`);
                    continue;
                }
                enabledServers[name] = mcpConfigService.processServerConfigForRuntime(config as any, {
                    useMcpRemoteForNativeOAuth: true,
                });
            }
        }
        return enabledServers;
    });
    /**
     * Filter the merged MCP config down to the servers enabled for one
     * provider, dropping any OAuth server the user has not authorized.
     *
     * Extracted because the per-provider loaders below were four copies of the
     * same twenty lines with the provider id and a log string swapped.
     */
    const loadEnabledMcpServersFor = async (
        providerId: MCPProviderId,
        displayName: string,
        workspacePath?: string,
    ): Promise<Record<string, any>> => {
        if (!mcpConfigService) {
            // Never throw from here: the runtime's config service treats a
            // throwing loader as permission to load `<workspace>/.mcp.json`
            // itself, without the trust gate below.
            logger.mcp.warn(`[MCP] MCP config service not initialized; ${displayName} gets no servers`);
            return {};
        }
        // The trust read is passed as a thunk so it runs inside the loader's
        // fail-closed catch: a throw out of the permission store here would
        // otherwise reach the runtime's ungated fallback loader.
        // getPermissionMode resolves worktrees to the project that owns trust,
        // matching the path the turn's own permission check uses.
        return loadTrustGatedMcpServers({
            service: mcpConfigService,
            providerId,
            displayName,
            workspacePath,
            getTrustMode: () =>
                workspacePath ? getPermissionService().getPermissionMode(workspacePath) : null,
        });
    };

    CopilotCLIProvider.setMCPConfigLoader(async (workspacePath?: string) => {
        if (!mcpConfigService) {
            throw new Error('MCP config service not initialized');
        }
        const mergedConfig = await mcpConfigService.getMergedConfig(workspacePath);
        const allServers = mergedConfig.mcpServers || {};

        const enabledServers: Record<string, any> = {};
        for (const [name, config] of Object.entries(allServers)) {
            if (isMCPServerEnabledForProvider(config as MCPServerConfig, MCP_PROVIDER_IDS.COPILOT)) {
                const isAuthorized = await mcpConfigService.isOAuthAuthorized(config as MCPServerConfig, {
                    useMcpRemoteForNativeOAuth: true,
                });
                if (!isAuthorized) {
                    logger.mcp.info(`[MCP] Skipping unauthorized OAuth server for Copilot: ${name}`);
                    continue;
                }
                enabledServers[name] = mcpConfigService.processServerConfigForRuntime(config as any, {
                    useMcpRemoteForNativeOAuth: true,
                });
            }
        }
        return enabledServers;
    });

    // Cursor reads MCP servers from a config file, not from a command-line
    // list or a session/new payload. So its loader writes the filtered set to
    // disk before returning it -- the returned value still feeds the provider's
    // mcpServerCount, but the file is what the CLI acts on. Only
    // `nimbalyst:`-prefixed entries are touched, and any server carrying a
    // resolved credential is withheld rather than written into the user's
    // repository; see HeadlessAgentMcpConfigService.
    const syncHeadlessAgentMcpConfig = async (
        target: HeadlessAgentMcpTarget,
        providerId: MCPProviderId,
        displayName: string,
        workspacePath?: string,
    ): Promise<Record<string, any>> => {
        const servers = await loadEnabledMcpServersFor(providerId, displayName, workspacePath);
        try {
            const { path: written, cleanedWorkspacePath } = await headlessAgentMcpConfigService.sync(
                target,
                servers,
                workspacePath,
            );
            if (written) {
                logger.mcp.info(`[MCP] Wrote ${Object.keys(servers).length} server(s) for ${displayName}: ${written}`);
            }
            if (cleanedWorkspacePath) {
                logger.mcp.info(
                    `[MCP] Removed Nimbalyst MCP entries an earlier version wrote inside the workspace: ${cleanedWorkspacePath}`,
                );
            }
        } catch (error) {
            // A turn with no MCP servers is far better than a turn that cannot
            // start, so this never throws into the provider.
            logger.mcp.warn(`[MCP] Could not write ${displayName} MCP config:`, error);
        }
        return servers;
    };

    // Grok gets its servers inline through ACP `session/new`, so it writes
    // nothing to disk. `~/.grok/mcp.json` used to be written here for the old
    // `grok -p` transport; it is mode 0644 and holds resolved credentials, so
    // once ACP delivery landed the write was redundant exposure.
    GrokBuildProvider.setMCPConfigLoader(
        (workspacePath?: string) => loadEnabledMcpServersFor(MCP_PROVIDER_IDS.GROK, 'Grok', workspacePath),
    );
    CursorAgentProvider.setMCPConfigLoader(
        (workspacePath?: string) => syncHeadlessAgentMcpConfig('cursor-agent', MCP_PROVIDER_IDS.CURSOR, 'Cursor', workspacePath),
    );

    // Claude CLI (subscription) launcher shares the Claude Agent MCP filter —
    // the genuine CLI hits the identical MCP handlers as the SDK path (NIM-806).
    ClaudeCliLauncherConfig.setMcpConfigLoader(async (workspacePath?: string) => {
        if (!mcpConfigService) {
            throw new Error('MCP config service not initialized');
        }
        const mergedConfig = await mcpConfigService.getMergedConfig(workspacePath);
        const allServers = mergedConfig.mcpServers || {};

        const enabledServers: Record<string, any> = {};
        for (const [name, config] of Object.entries(allServers)) {
            if (isMCPServerEnabledForProvider(config as MCPServerConfig, MCP_PROVIDER_IDS.CLAUDE_AGENT)) {
                // Same as the Agent path: the CLI speaks HTTP natively, but a
                // server Nimbalyst holds a credential for still needs the gateway.
                const claudeHttp = await mcpConfigService.resolveMcpRemoteOptions(
                    config as MCPServerConfig,
                    { nativeHttpSupported: true }
                );
                const isAuthorized = await mcpConfigService.isOAuthAuthorized(config as MCPServerConfig, claudeHttp);
                if (!isAuthorized) {
                    logger.mcp.info(`[MCP] Skipping unauthorized OAuth server for Claude CLI: ${name}`);
                    continue;
                }
                enabledServers[name] = mcpConfigService.processServerConfigForRuntime(config as any, claudeHttp);
            }
        }
        await syncClaudeDisabledServers(workspacePath, allServers);
        return enabledServers;
    });

    // Inject extension plugins loader into ClaudeCodeProvider
    // This allows extensions to provide Claude SDK plugins with custom commands/agents
    // Uses main-process-native implementation that reads extension manifests directly
    ClaudeCodeProvider.setExtensionPluginsLoader(async (workspacePath?: string) => {
        if (!workspacePath) {
            return getClaudePluginPaths(workspacePath);
        }
        return getAgentWorkflowService(workspacePath).getClaudeProviderPluginPaths();
    });

    // ScheduleWakeup handler: the CLI emits ScheduleWakeup tool calls but its tool_result is
    // informational only. Re-queue the prompt at fire time via SessionWakeupScheduler.
    // Lives here in main because runtime is cross-platform (Capacitor/mobile too) and must
    // not import Electron-only services.
    ClaudeCodeProvider.setScheduleWakeupHandler(async ({ sessionId, workspacePath, delaySeconds, prompt, reason }) => {
        const fireAt = new Date(Date.now() + delaySeconds * 1000);
        await createSessionWakeup(getSessionWakeupsStore(), { sessionId, workspacePath, prompt, reason, fireAt });

        console.log(`[CLAUDE-CODE] ScheduleWakeup -> session=${sessionId} fireAt=${fireAt.toISOString()} delay=${delaySeconds}s`);
    });

    // Inject Claude Code settings loader
    // This allows user/project commands to be enabled/disabled via settings
    ClaudeCodeProvider.setClaudeCodeSettingsLoader(async () => {
        return getClaudeCodeSettings();
    });

    // Inject env vars loader to pass ~/.claude/settings.json env vars to the SDK
    // This ensures experimental flags (e.g., CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS)
    // are passed directly via the SDK env option for maximum reliability
    ClaudeCodeProvider.setClaudeSettingsEnvLoader(async () => {
        const settingsManager = ClaudeSettingsManager.getInstance();
        return settingsManager.getUserLevelEnv();
    });
    // Custom gateway models from Claude settings `modelPicker` for the picker.
    setClaudeModelPickerSource((workspacePath) => ClaudeSettingsManager.getInstance().getModelPicker(workspacePath));
    OpenAICodexProvider.setClaudeSettingsEnvLoader(async () => {
        const settingsManager = ClaudeSettingsManager.getInstance();
        return settingsManager.getUserLevelEnv();
    });
    OpenAICodexACPProvider.setClaudeSettingsEnvLoader(async () => {
        const settingsManager = ClaudeSettingsManager.getInstance();
        return settingsManager.getUserLevelEnv();
    });

    // Inject shell environment loader to pass the user's full login shell env vars
    // (AWS credentials, NODE_EXTRA_CA_CERTS, etc.) to the Claude Code subprocess.
    // Without this, Dock/Finder-launched Nimbalyst has a minimal environment.
    ClaudeCodeProvider.setShellEnvironmentLoader(() => getShellEnvironment());
    OpenAICodexProvider.setShellEnvironmentLoader(() => getShellEnvironment());
    OpenAICodexACPProvider.setShellEnvironmentLoader(() => getShellEnvironment());
    OpenCodeProvider.setShellEnvironmentLoader(() => getShellEnvironment());
    CopilotCLIProvider.setShellEnvironmentLoader(() => getShellEnvironment());
    GrokBuildProvider.setShellEnvironmentLoader(() => getShellEnvironment());
    CursorAgentProvider.setShellEnvironmentLoader(() => getShellEnvironment());

    // Inject enhanced PATH loader so agents can access system tools
    // (docker, homebrew, nvm, etc.) that are missing from Electron's GUI PATH.
    // For Claude Code this is critical: the SDK spawns stdio MCP subprocesses
    // (`npx`, `uvx`, ...) using options.env.PATH and fails with "Executable not
    // found in $PATH: npx" otherwise when Nimbalyst is launched from Dock.
    ClaudeCodeProvider.setEnhancedPathLoader(() => getEnhancedPath());
    OpenAICodexProvider.setEnhancedPathLoader(() => getEnhancedPath());
    OpenAICodexACPProvider.setEnhancedPathLoader(() => getEnhancedPath());
    OpenCodeProvider.setEnhancedPathLoader(() => getEnhancedPath());
    CopilotCLIProvider.setEnhancedPathLoader(() => getEnhancedPath());
    GrokBuildProvider.setEnhancedPathLoader(() => getEnhancedPath());
    CursorAgentProvider.setEnhancedPathLoader(() => getEnhancedPath());

    // Gemini executes its tools in this process. The provider ships in the
    // runtime package, which cannot import from main, so the executor is
    // injected rather than imported.
    GeminiAntigravityProvider.setToolExecutor(executeGeminiTool);
    GeminiCodingAgentProvider.configureCli(
      workspace => loadEnabledMcpServersFor(MCP_PROVIDER_IDS.GEMINI, 'Gemini', workspace),
      () => getShellEnvironment(),
      () => getEnhancedPath(),
    );
    // The Antigravity language server enforces a supported-build floor against
    // --override_ide_version and rejects anything below it. Reading the value
    // from settings means a user hit by a vendor-side bump can raise it without
    // waiting for a Nimbalyst release; the baked-in default is what works today.
    GeminiAntigravityProvider.setServerConfigLoader(() => {
      const settings = (getAiSettingsStore().get('providerSettings', {}) as Record<string, {
        overrideIdeVersion?: unknown;
        spawnPortCandidates?: unknown;
      }>)['antigravity-gemini-agent'] ?? {};
      return {
        overrideIdeVersion: typeof settings.overrideIdeVersion === 'string'
          ? settings.overrideIdeVersion
          : undefined,
        spawnPortCandidates: Array.isArray(settings.spawnPortCandidates)
          ? settings.spawnPortCandidates.filter(
            (port): port is number => typeof port === 'number' && Number.isFinite(port) && port > 0,
          )
          : undefined,
      };
    });

    // Grok, Cursor and Gemini default to on when their tool is present and
    // usable. Deliberately fire-and-forget: subprocess spawns must not sit on
    // the startup path, and until this resolves all three read as unavailable,
    // so the providers appear a beat after launch rather than blocking it.
    // Nothing is written to settings -- see headlessAgentAvailability.ts.
    setHeadlessAgentEnhancedPathLoader(() => getEnhancedPath());
    void refreshHeadlessAgentAvailability().catch((error) => {
      logger.ai.warn('[AI] Headless agent availability probe failed:', error);
    });

    configureOpenCodeModelCatalog({
      loadCache: (workspacePath) => getOpenCodeModelCatalogCache(workspacePath),
      saveCache: (cache) => setOpenCodeModelCatalogCache(cache),
      getCacheKey: (workspacePath) => {
        const shellEnvironment = getShellEnvironment();
        return createOpenCodeModelCatalogCacheKey({
          enhancedPath: getEnhancedPath(),
          configPath: getOpenCodeConfigService().getConfigPath(),
          workspacePath,
          xdgDataHome: shellEnvironment?.XDG_DATA_HOME ?? process.env.XDG_DATA_HOME,
          configuredApiKey: getProviderApiKeyFromSettings('opencode'),
        });
      },
      getRetainedModelIds: async () => {
        // The model the user picked in settings stays in the catalog even if
        // discovery stops reporting its provider as connected, so a revoked or
        // not-yet-added credential never silently erases the selection (#916).
        try {
          const config = await getOpenCodeConfigService().readConfig();
          return config?.model ? [config.model] : [];
        } catch {
          return [];
        }
      },
      getEnvironment: () => ({
        ...(getShellEnvironment() ?? {}),
        PATH: getEnhancedPath(),
      }),
    });

    // Inject SDK module loader for packaged builds where dynamic import('@openai/codex-sdk')
    // can't resolve the package from within app.asar.
    // Note: @openai/codex-sdk is ESM-only, so requiring the package directory fails.
    if (app.isPackaged) {
      const sdkEntryCandidates = [
        path.join(
          process.resourcesPath,
          'app.asar.unpacked',
          'node_modules',
          '@openai',
          'codex-sdk',
          'dist',
          'index.js'
        ),
        path.join(
          process.resourcesPath,
          'node_modules',
          '@openai',
          'codex-sdk',
          'dist',
          'index.js'
        ),
        path.join(
          process.resourcesPath,
          'app.asar.unpacked',
          '@openai',
          'codex-sdk',
          'dist',
          'index.js'
        ),
      ];
      OpenAICodexProvider.setSdkModuleLoader(async () => {
        let lastError: unknown = null;
        for (const entryPath of sdkEntryCandidates) {
          if (!existsSync(entryPath)) {
            continue;
          }

          try {
            const sdkModule = await import(pathToFileURL(entryPath).href);
            if ((sdkModule as any).Codex) {
              return sdkModule as any;
            }
            if ((sdkModule as any).default?.Codex) {
              return (sdkModule as any).default;
            }
          } catch (error) {
            lastError = error;
          }
        }

        const lastMessage = lastError instanceof Error ? lastError.message : String(lastError ?? 'unknown');
        throw new Error(
          `[OpenAICodexProvider] Failed to load @openai/codex-sdk from packaged resources. ` +
          `Checked: ${sdkEntryCandidates.join(', ')}. Last error: ${lastMessage}`
        );
      });
    }

    // Inject additional directories loader. Adds the parent project root and
    // sibling worktrees so agents can read shared configs, traverse the .git
    // common dir from a worktree, and (for Codex) escape its workspace-write
    // sandbox when an orchestrator session needs to edit sibling worktrees.
    // Issue #37 problem 1.
    // Claude opts out of sibling worktrees: the Claude CLI loads .claude/commands
    // skills from every additional directory, so N worktrees = N duplicate
    // copies of every project skill in the system prompt (~7K tokens wasted per
    // session). Claude has no Codex-style sandbox; cross-worktree file access
    // still works through the normal permission flow.
    const withAttachmentStagingDirectory = (workspacePath: string, directories: string[]) => {
      const attachmentDirectory = getExternalAttachmentStagingDirectory(workspacePath);
      return attachmentDirectory
        ? [...new Set([...directories, attachmentDirectory])]
        : directories;
    };
    ClaudeCodeProvider.setAdditionalDirectoriesLoader((workspacePath: string) =>
      withAttachmentStagingDirectory(
        workspacePath,
        getAdditionalDirectoriesForWorkspace(workspacePath, { includeSiblingWorktrees: false }),
      ));
    OpenAICodexProvider.setAdditionalDirectoriesLoader((workspacePath: string) =>
      withAttachmentStagingDirectory(workspacePath, getAdditionalDirectoriesForWorkspace(workspacePath)));
    // #1177: replaces the CLI's own git-status block, which we suppress because
    // it is rebuilt from the live working tree on every resumed turn and busts
    // the prompt cache. The provider resolves this once per session and freezes
    // it.
    ClaudeCodeProvider.setGitContextLoader((workspacePath: string) => getAgentGitContext(workspacePath));
    // A widget answer queued while its turn runs reaches the turn at the next
    // tool boundary instead of after the turn ends. Broadcast the claim like
    // the CLI queue flush: there is no originating window, and the renderer
    // filters by sessionId.
    ClaudeCodeProvider.setLateAnswerLoader((sessionId: string) =>
      takeLateAnswersForRunningTurn(sessionId, (promptId) => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send('ai:promptClaimed', { sessionId, promptId });
        }
      }));
    // Document history for the agent tool hooks. The runtime used to import
    // HistoryManager by a relative path out of its own package, which dragged
    // the desktop app into every graph that touched session execution.
    ClaudeCodeProvider.setHistoryManager({
      createSnapshot: async (filePath, content, snapshotType, message, metadata) => {
        await historyManager.createSnapshot(filePath, content, snapshotType as any, message, metadata);
      },
      getPendingTags: async (filePath) => {
        const tags = await historyManager.getPendingTags(filePath);
        return tags.map((tag) => ({ id: tag.id, createdAt: tag.createdAt, sessionId: tag.sessionId }));
      },
      tagFile: async (workspacePath, filePath, tagId, content, metadata) => {
        await historyManager.createTag(
          workspacePath,
          filePath,
          tagId,
          content,
          metadata?.sessionId || 'unknown',
          metadata?.toolUseId || ''
        );
      },
      updateTagStatus: async (filePath, tagId, status) => {
        await historyManager.updateTagStatus(filePath, tagId, status as any);
      },
    });
    ClaudeCodeProvider.setAttachmentStagingLoader((workspacePath: string) => ({
      root: resolveWorkspaceAttachmentStagingDirectory(workspacePath),
      mode: getAttachmentStagingConfig().mode,
    }));
    ClaudeCodeProvider.setAttachmentDenyRulesLoader(async (workspacePath: string) => {
      const effective = await ClaudeSettingsManager.getInstance().getEffectiveSettings(workspacePath);
      return effective.permissions.deny;
    });

    // Wire the Codex PreToolUse hook (LEGACY -- only consulted by the SDK
    // transport, which is no longer the default). The hook script ships
    // under packages/electron/resources/ and is invoked synchronously by
    // Codex before every apply_patch, snapshotting each affected path's
    // pre-edit content to a per-session sidecar dir under userData. The
    // provider reads from the sidecar at item.started time, bypassing the
    // race where Codex emits item.started after the patch is already on
    // disk. The new app-server transport recovers pre-edit content from the
    // diff text in item/completed and does not need this hook.
    OpenAICodexProvider.setPreEditHookScriptPathResolver(resolveCodexPreEditHookScriptPath);
    configureCodexShellTracking();
    configureClaudeShellTracking();
    setShellWindowLifecycle({ register: registerClaudeShellSession, release: releaseClaudeShellSession });
    setWatcherLossReporter((sessionId) => shellTrackingCoverage.reportSession(sessionId, 'watcherLoss'));
    OpenAICodexProvider.setPreEditSidecarDirResolver((sessionId: string) => {
      if (!sessionId) return undefined;
      const safeId = sessionId.replace(/[^A-Za-z0-9_-]/g, '_');
      return join(app.getPath('userData'), 'codex-pre-edit-snapshots', safeId);
    });

    // Codex transport selection. Default to 'app-server' for new sessions
    // unless the user has explicitly opted into the legacy 'sdk' transport
    // via the `openaiCodex.transport` app setting (the documented escape
    // hatch). Captured at provider-construct time per session so a settings
    // change takes effect on the next codex session without an app restart.
    OpenAICodexProvider.setCodexTransportResolver(() => {
      const setting = getAppSetting<{ transport?: 'sdk' | 'app-server' }>('openaiCodex')?.transport;
      return setting === 'sdk' ? 'sdk' : 'app-server';
    });

    // Pre-flight auth gate for the codex app-server transport. Reuses the
    // long-lived codexAuthService child (no extra spawn per turn). Returning a
    // permissive `{ requiresOpenaiAuth: false }` on failure means the provider
    // falls through to its normal createSession path -- the child will surface
    // any real auth issue mid-stream as before, so we never block a turn on a
    // gate that itself broke.
    //
    // We force `refreshToken: true` so codex re-reads ~/.codex/auth.json (and
    // refreshes the OAuth token if expired) before answering. Without this the
    // long-lived child can stay cached on a "not signed in" view it loaded
    // before the user completed the browser flow. We treat `account === null`
    // as the only valid "not signed in" signal -- `requiresOpenaiAuth` can be
    // true on signed-in-but-no-codex-access plans, which is a different state
    // and should surface as a 401 mid-turn, not as a sign-in prompt.
    OpenAICodexProvider.setCodexAuthGate(async () => {
      try {
        const status = await codexAuthService.getStatus(true);
        return { requiresOpenaiAuth: status.account === null };
      } catch (err) {
        console.warn('[CODEX] codexAuthService.getStatus() failed in auth gate:', err);
        return { requiresOpenaiAuth: false };
      }
    });

    // Wire shared permission infrastructure for all agent providers.
    // Both Claude Code and OpenAI Codex use the same pattern storage,
    // trust checking, and security logging, just via different setter names.
    const claudeSettingsManager = ClaudeSettingsManager.getInstance();
    const permissionService = getPermissionService();

    const patternSaver = async (workspacePath: string, pattern: string) => {
      await claudeSettingsManager.addAllowedTool(workspacePath, pattern);
    };
    // Claude Code allow patterns are prefix-wildcards, not exact strings:
    // `Bash(git:*)` covers `Bash(git status:*)`, `WebFetch` covers any
    // `WebFetch(domain:...)`, and `mcp__server` covers every tool under
    // that server. The old `.includes(pattern)` check only ever matched
    // exact strings, so a user with broad allows in `~/.claude/settings.json`
    // still saw a permission dialog for every distinct subcommand. The
    // wildcard-aware `matchesAllowPattern` brings Nimbalyst's pre-screen
    // in line with Claude Code's own pattern semantics. Fixes #152.
    const patternChecker = async (workspacePath: string, pattern: string) => {
      const effectiveSettings = await claudeSettingsManager.getEffectiveSettings(workspacePath);
      return effectiveSettings.permissions.allow.some((allow) =>
        matchesAllowPattern(pattern, allow),
      );
    };
    // NOTE: For worktree sessions, AIService pre-resolves the worktree path to the parent
    // project (worktreeProjectPath) and passes it via documentContext.permissionsPath.
    // Providers then use permissionsPath for trust checks, ensuring this
    // checker receives the parent project path, not the worktree path.
    const trustChecker = (workspacePath: string) => {
      const mode = permissionService.getPermissionMode(workspacePath);
      return {
        trusted: mode !== null,
        mode,
        allowAllUsesClassifier: permissionService.getAllowAllUsesClassifier(workspacePath),
      };
    };

    if (process.env.NODE_ENV === 'development') {
      const securityLogger = (message: string, data?: any) => {
        logger.agentSecurity.info(message, data);
      };
      ClaudeCodeProvider.setSecurityLogger(securityLogger);
      OpenAICodexProvider.setSecurityLogger(securityLogger);
      OpenCodeProvider.setSecurityLogger(securityLogger);
      OpenAICodexACPProvider.setSecurityLogger(securityLogger);
      GrokBuildProvider.setSecurityLogger(securityLogger);
      CursorAgentProvider.setSecurityLogger(securityLogger);
    }

    ClaudeCodeProvider.setClaudeSettingsPatternSaver(patternSaver);
    ClaudeCodeProvider.setClaudeSettingsPatternChecker(patternChecker);
    // Project-local rules only: "Always" approvals land there, while committed
    // project settings stay under the CLI's auto-mode filter.
    ClaudeCodeProvider.setClaudeLocalAllowRuleChecker(async (workspacePath, pattern) => {
      const local = await claudeSettingsManager.getLocalPatterns(workspacePath);
      return (local?.allow ?? []).some((allow) => matchesAllowPattern(pattern, allow));
    });
    ClaudeCodeProvider.setTrustChecker(trustChecker);

    OpenAICodexProvider.setPermissionPatternSaver(patternSaver);
    OpenAICodexProvider.setPermissionPatternChecker(patternChecker);
    OpenAICodexProvider.setTrustChecker(trustChecker);

    OpenCodeProvider.setPermissionPatternSaver(patternSaver);
    OpenCodeProvider.setPermissionPatternChecker(patternChecker);
    OpenCodeProvider.setTrustChecker(trustChecker);

    OpenAICodexACPProvider.setPermissionPatternSaver(patternSaver);
    OpenAICodexACPProvider.setPermissionPatternChecker(patternChecker);
    OpenAICodexACPProvider.setTrustChecker(trustChecker);

    GrokBuildProvider.setPermissionPatternSaver(patternSaver);
    GrokBuildProvider.setPermissionPatternChecker(patternChecker);
    GrokBuildProvider.setTrustChecker(trustChecker);

    // Grok's native `ask_user_question` tool reaches the user through the
    // ordinary AskUserQuestion widget. Without a handler the ACP request
    // returns `cancelled` and Grok answers itself, which is the bug that
    // started this workstream.
    GrokBuildProvider.setAskUserQuestionHandler(createGrokAskUserQuestionHandler());
    GeminiCodingAgentProvider.setAskUserQuestionHandler(createGrokAskUserQuestionHandler(undefined, 'antigravity-gemini-agent'));

    // Cursor's one-shot headless transport still gates the whole turn; Grok's
    // ACP transport uses the same trust check plus per-tool permission events.
    CursorAgentProvider.setTrustChecker(trustChecker);

    // ACP exposes pre/post file-write hooks. Wire them so Codex ACP edits
    // produce the same FilesEditedSidebar entries and pre-edit baselines as
    // Claude Code edits, even when Codex routes the write through
    // fs/write_text_file (which doesn't always emit a session/tool_call).
    OpenAICodexACPProvider.setOnBeforeFileWrite(async (filePath, sessionId) => {
      if (!sessionId) return;
      try {
        const session = await AISessionsRepository.get(sessionId);
        const workspacePath = session?.workspacePath;
        if (!workspacePath) return;

        const beforeContent = (await readFileContentOrNull(filePath)) ?? '';
        const toolUseId = `codex-acp-write-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const tagId = `ai-edit-pending-${sessionId}-${toolUseId}`;

        await historyManager.createTag(
          workspacePath,
          filePath,
          tagId,
          beforeContent,
          sessionId,
          toolUseId,
        );

        await sessionFileTracker.trackToolExecution(
          sessionId,
          workspacePath,
          'Write',
          { path: filePath },
          undefined,
          toolUseId,
          findWindowByWorkspace(workspacePath),
        );
      } catch (error) {
        const errorStr = String(error);
        if (!errorStr.includes('unique') && !errorStr.includes('UNIQUE') && !errorStr.includes('duplicate')) {
          logger.ai.error('[CodexACP] onBeforeFileWrite hook failed:', error);
        }
      }
    });

    OpenAICodexACPProvider.setOnTurnFilesEdited(async (filePaths, sessionId) => {
      if (!sessionId || filePaths.size === 0) return;
      try {
        const session = await AISessionsRepository.get(sessionId);
        const workspacePath = session?.workspacePath;
        if (!workspacePath) return;
        // The turn-end snapshot pass is handled by the watcher pipeline; the
        // hook just emits a renderer notification so the FilesEditedSidebar
        // refreshes after a multi-file turn completes.
        const window = findWindowByWorkspace(workspacePath);
        if (window && !window.isDestroyed()) {
          window.webContents.send('session-files:updated', sessionId);
        }
      } catch (error) {
        logger.ai.error('[CodexACP] onTurnFilesEdited hook failed:', error);
      }
    });

    // Inject image compressor
    // Compresses images to fit within Claude API 5MB base64 limit
    ClaudeCodeProvider.setImageCompressor(async (buffer, mimeType, options) => {
      // A small or animated image gains nothing from a re-encode, so decoding it
      // only creates a way to fail. Skipping keeps those attachments off Jimp
      // entirely. #1389
      if (!shouldCompress(buffer, mimeType)) {
        return { buffer, mimeType, wasCompressed: false };
      }
      const result = await compressImage(buffer, mimeType, options);
      return {
        buffer: result.buffer,
        mimeType: result.mimeType,
        wasCompressed: result.wasCompressed
      };
    });

    // Inject extension file types loader
    // Allows planning mode to permit editing extension-registered file types
    ClaudeCodeProvider.setExtensionFileTypesLoader(getRegisteredExtensions);

    registerMockupHandlers();
    registerDataModelHandlers();
    registerExtensionHandlers();
    registerExtensionPermissionHandlers();
    registerTrackerImporterHandlers();
    registerExtensionMarketplaceHandlers();
    registerOffscreenEditorHandlers();

    // Phase 4: install the extension-agent bridge so the runtime-side
    // `ExtensionAgentProvider` wrapper can route to PrivilegedExtensionHost.
    // Workspace resolution prefers the focused window's active workspace;
    // falls back to any window with one open. Returns null if no window has
    // a workspace path -- the bridge surfaces this as a `no-workspace` error.
    installExtensionAgentBridge({
      resolveActiveWorkspacePath: () => {
        const { BrowserWindow } = require('electron') as typeof import('electron');
        const focused = BrowserWindow.getFocusedWindow();
        if (focused) {
          const state = windowStates.get(focused.id);
          const path = resolveActiveWorkspacePath(state);
          if (path) return path;
        }
        for (const state of windowStates.values()) {
          const path = resolveActiveWorkspacePath(state);
          if (path) return path;
        }
        return null;
      },
    });

    // Initialize extension file types (must happen before file operations)
    markStart('extension-file-types');
    await initializeExtensionFileTypes();
    markEnd('extension-file-types');

    // Initialize AI service
    markStart('ai-service-init');
    if (!runtimeSessionStore) {
        throw new Error('AI session store unavailable after database initialization');
    }
    aiService = new AIService(runtimeSessionStore);
    markEnd('ai-service-init');

    // Recovery sweep: any queued_prompts row that was 'executing' when the
    // app shut down is now invisible to listPending. sweepExecutingOnBoot
    // distinguishes "delivered, but the agent was paused on a user prompt
    // (AskUserQuestion / ExitPlanMode / permission request) at quit" from
    // "crashed before the user message was ever sent" by checking whether
    // an ai_agent_messages input row exists for the session at or after
    // claimed_at. Delivered rows are marked completed; undelivered rows
    // are rolled back to pending for retry. Without this split, a session
    // paused on AskUserQuestion at quit gets its original user prompt
    // re-sent on next launch (NIM-615).
    try {
      const { getQueuedPromptsStore } = await import('./services/RepositoryManager');
      const queuedPromptsStore = getQueuedPromptsStore();
      const { completed, failed, rolledBack } = await queuedPromptsStore.sweepExecutingOnBoot();
      if (completed > 0 || failed > 0 || rolledBack > 0) {
        logger.main.info(
          `[Main] Boot sweep: ${completed} answered prompt(s) marked completed, ${failed} delivered-but-unanswered prompt(s) marked failed, ${rolledBack} undelivered prompt(s) rolled back to pending`
        );
      }

    } catch (sweepErr) {
      logger.main.error('[Main] Boot sweep failed:', sweepErr);
    }

    await recoverPendingSubmissionsOnBoot(getPendingSubmissionStore());

    // Check for pending restart continuations and queue continuation prompts
    await checkForRestartContinuation(aiService);

    // The boot sweep normalizes rows to 'pending' but claims none of them, and
    // restart continuation only queues — before this, both sat there until the
    // user happened to open the session's transcript (#962). Hand every session
    // with pending rows to the queue driver, which defers until a window for
    // that workspace exists. Exactly-once is still the store's atomic claim.
    try {
      const { getQueuedPromptsStore } = await import('./services/RepositoryManager');
      const { driveStrandedQueuesOnBoot } = await import('./services/ai/bootQueueRecovery');
      const { AISessionsRepository } = await import('@nimbalyst/runtime/storage/repositories/AISessionsRepository');
      const bootAiService = aiService;
      await driveStrandedQueuesOnBoot({
        listSessionIdsWithPending: () => getQueuedPromptsStore().listSessionIdsWithPending(),
        getWorkspacePath: async (sessionId) => (await AISessionsRepository.get(sessionId))?.workspacePath,
        requestDrive: (sessionId, workspacePath) =>
          bootAiService.requestQueueDrive(sessionId, workspacePath, 'boot-recovery'),
        logInfo: (message) => logger.main.info(message),
        logWarn: (message) => logger.main.warn(message),
      });
    } catch (recoveryErr) {
      logger.main.error('[Main] Boot queue recovery failed:', recoveryErr);
    }

    try {
      await startAgentMentionDispatchService(aiService);
    } catch (error) {
      logger.main.error('[AgentMentionDispatch] Failed to start agent wake dispatch:', error);
    }

    // Recover any super loops that were running when the app last shut down
    await getSuperLoopService().recoverStaleLoopState();

    // Initialize Voice Mode handlers
    // The renderer calls 'voice-mode:init' to trigger initialization
    safeHandle('voice-mode:init', async () => {
      return { success: true };
    });
    initVoiceModeService();
    initVoiceModeSettingsHandler();
    initDictationService();
    registerWalkthroughHandlers();

    // Start MCP SSE server
    markStart('mcp-servers');

    // Generate the per-launch bearer token before any MCP server starts.
    // The same token is shared across all five internal MCP servers (they all
    // run in this process). It is held in memory only -- never persisted.
    // Issue #146: required so a malicious page in the user's browser can't
    // invoke MCP tools against the localhost ports.
    const mcpAuthToken = generateMcpAuthToken();
    configureMcpServers({ mcpAuthToken });

    // Test-only IPC handler: lets E2E tests verify the bearer token is
    // enforced by the MCP servers. Mirrors the pattern used for
    // `meta-agent:get-server-port`.
    if (process.env.PLAYWRIGHT === '1' || process.env.PLAYWRIGHT_TEST === 'true' || process.env.NODE_ENV === 'test') {
        safeHandle('mcp:get-server-port', async () => {
            const port = (global as any).mcpServerPort;
            return { success: typeof port === 'number', port: typeof port === 'number' ? port : null };
        });
        safeHandle('mcp:get-auth-token', async () => {
            const token = getMcpAuthToken();
            return { success: token !== null, token };
        });
    }

    try {
        const result = await startMcpHttpServer(3456);
        mcpHttpServer = result.httpServer;
        logger.mcp.info('MCP SSE server started on port', result.port);

        // Store the actual port for providers to use
        (global as any).mcpServerPort = result.port;
        // Remote MCP servers reach their credentials through the gateway on
        // this same server (docs/MCP_OAUTH.md).
        configureMcpRemoteGatewayEndpoint({ port: result.port, getToken: getMcpAuthToken });

        // MCP consolidation: all internal MCP-server enablement (port, per-ext
        // servers, tracker opt-out) goes through the shared registry once —
        // every provider + the CLI launcher read it via getMcpConfigService.
        //
        // Per-extension servers (Phase 3): each active extension gets its own
        // deferred `nimbalyst-<ext>` server; read fresh per session-start so
        // newly-loaded extensions get a server without an app restart.
        //
        // Tracker opt-out (Phase 4): read `trackers.enabled` from workspace state
        // per config build so the Trackers settings toggle takes effect on the
        // next session start without a restart. Returns "disabled" (true => omit
        // `nimbalyst-trackers`); default on.
        configureMcpServers({
            mcpServerPort: result.port,
            extensionMcpServerNamesLoader: (workspacePath?: string) =>
                getActiveExtensionShortNames(workspacePath),
            trackersAgentToolsDisabledLoader: (workspacePath?: string) =>
                workspacePath ? !isTrackersAgentToolsEnabled(workspacePath) : false,
        });

        // Publish the loopback endpoint + per-launch token so the `nim`
        // companion CLI can discover and talk to this running instance (live
        // mode). The file is 0600 and removed on quit; the CLI checks pid
        // liveness before trusting it. See mcpEndpointDescriptor.ts.
        try {
            writeMcpEndpointDescriptor({
                port: result.port,
                token: mcpAuthToken,
                workspaces: collectOpenWorkspaces(),
            });
        } catch (descriptorError) {
            logger.mcp.error('Failed to publish MCP endpoint descriptor:', descriptorError);
        }

        // Backend modules: sweep open windows after startup so enabled extension
        // engines (e.g. project-memory) come up without waiting for an agent to
        // touch the window's MCP surface (which is what drives the renderer
        // mcp:updateDocumentState the per-workspace hook relies on). `windowStates`
        // populates as windows finish restoring — AFTER this point — so retry on a
        // short interval until a sweep finds open workspaces, then stop (later
        // opens are covered by the focus listener + per-workspace hook). Capped so
        // a windowless run doesn't poll forever. All paths are idempotent.
        let backendSweepAttempts = 0;
        const backendSweepTimer = setInterval(() => {
            backendSweepAttempts += 1;
            void sweepOpenWindowsForBackendModules()
                .then((sweptAny) => {
                    if (sweptAny || backendSweepAttempts >= 20) {
                        clearInterval(backendSweepTimer);
                    }
                })
                .catch((err) => {
                    logger.mcp.error('Startup backend-module sweep failed:', err);
                    if (backendSweepAttempts >= 20) clearInterval(backendSweepTimer);
                });
        }, 3000);
        app.on('browser-window-focus', () => {
            void sweepOpenWindowsForBackendModules().catch((err) =>
                logger.mcp.error('Focus backend-module sweep failed:', err)
            );
        });
    } catch (error) {
            logger.mcp.error('Failed to start MCP SSE server:', error);
    }

    // Session metadata fns injection (MCP consolidation Phase 7: no standalone
    // HTTP server — `update_session_meta` is served by the unified `/mcp/core`).
    // The service still injects the title/metadata/query fns that dispatch uses.
    try {
        const sessionNamingService = SessionNamingService.getInstance();
        await sessionNamingService.start();
    } catch (error) {
        logger.mcp.error('Failed to start session naming service:', error);
    }

    // Start extension dev MCP server (for Extension Developer Kit). Still its own
    // standalone HTTP server (profile-gated); registers its port via the shared
    // MCP config registry.
    try {
        const extensionDevService = ExtensionDevService.getInstance();
        await extensionDevService.start();
    } catch (error) {
        logger.mcp.error('Failed to start extension dev MCP server:', error);
    }

    // MCP consolidation Phase 7: session-context + settings tools fold onto the
    // unified server (`/mcp/host`); no standalone HTTP servers. The settings
    // kill-switch (read fresh from the store per config build, so flipping
    // `settingsAgentToolsDisabled` in Settings > Advanced takes effect on the
    // next session start) is the only thing still wired here.
    configureMcpServers({
        settingsAgentToolsDisabledLoader: () => isSettingsAgentToolsDisabled(),
    });

    try {
        const metaAgentService = MetaAgentService.getInstance();
        await metaAgentService.start(
            aiService,
            (options) => notificationService.showNotificationWithResult(options),
            (sessionId, title, body, options) =>
                requestMobilePush(sessionId, title, body, options),
        );
    } catch (error) {
        logger.mcp.error('Failed to start meta-agent MCP server:', error);
    }

    // Start session wakeup scheduler (persistent scheduled re-invocations)
    try {
        const aiSvcRef = aiService;
        const scheduler = SessionWakeupScheduler.getInstance();
        scheduler.configure({
            store: getSessionWakeupsStore(),
            executor: aiSvcRef
                ? createSessionWakeupExecutor({
                    queueWakeupPrompt: (sessionId, prompt) => aiSvcRef.queueWakeupPrompt(sessionId, prompt),
                    stopQueuedPrompt: async (promptId) => {
                        const { getQueuedPromptsStore } = await import('./services/RepositoryManager');
                        const { QUEUED_PROMPT_STOPPED_MESSAGE } = await import('./services/PGLiteQueuedPromptsStore');
                        await getQueuedPromptsStore().fail(promptId, QUEUED_PROMPT_STOPPED_MESSAGE);
                    },
                    drive: (sessionId, workspacePath) => aiSvcRef.driveQueuedPrompts(sessionId, workspacePath, 'wakeup'),
                })
                : async () => ({ triggered: false }),
            broadcastChanged: (row) => {
                for (const window of BrowserWindow.getAllWindows()) {
                    if (!window.isDestroyed()) {
                        try {
                            window.webContents.send('wakeup:changed', row);
                        } catch {
                            // ignore -- destroyed window
                        }
                    }
                }
            },
        });
        await scheduler.start();
        const wakeupsStore = getSessionWakeupsStore();
        configureUsageLimitAutoResume({
            store: wakeupsStore,
            isEnabled: () => getSettingsService().get('ai.usageLimitAutoResumeEnabled'),
            setEnabled: (enabled) => getSettingsService().set('ai.usageLimitAutoResumeEnabled', enabled),
            create: (request) => createSessionWakeup(wakeupsStore, request),
            cancel: (id) => scheduler.cancel(id),
            now: () => Date.now(),
        });
    } catch (error) {
        logger.mcp.error('Failed to start session wakeup scheduler:', error);
    }
    markEnd('mcp-servers');

    // Set up IPC handler to update document state for MCP
    safeOn('mcp:updateDocumentState', (event, state) => {
        // Get the window that sent this message
        const window = BrowserWindow.fromWebContents(event.sender);
        const windowId = window?.id;

        // Register the workspace-to-window mapping for routing
        if (state?.workspacePath && windowId) {
            // logger.mcp.info(`Registering workspace ${state.workspacePath} -> window ${windowId}`);
            registerWorkspaceWindow(state.workspacePath, windowId);

            // First time we see this workspace, start the backend modules of any
            // enabled extension in it. This is the reliable "workspace is open in
            // a window" signal (the renderer reports document state after init),
            // so it doubles as the startup path for already-enabled extensions
            // and the open-path for newly-opened workspaces. startModule is
            // idempotent, so the guard is only an efficiency measure.
            const ws = state.workspacePath;
            void workspaceBackendLifecycle.open(ws).catch(
                (err) => logger.mcp.error(`Backend-module start failed for workspace ${ws}:`, err)
            );
            // Issue #146: also allow `nim-asset://` to serve images from the
            // workspace. addNimAssetRoot is idempotent.
            addNimAssetRoot(state.workspacePath);
            // Browser previews serve HTML/CSS/JS from the same workspace via
            // the `nim-preview://` scheme.
            addNimPreviewWorkspaceRoot(state.workspacePath);
        } else {
            logger.mcp.warn(`Cannot register workspace: workspacePath=${state?.workspacePath}, windowId=${windowId}`);
        }

        // Update document state with the workspace path (canonical identifier)
        updateDocumentState(state);
    });

    // Set up IPC handler for extension tool registration
    safeOn('mcp:registerExtensionTools', (event, data) => {
        const { workspacePath, tools } = data;
        if (workspacePath && tools) {
            registerExtensionTools(workspacePath, tools);
        }
    });

    // Set up IPC handler for theme changes from renderer
    safeOn('set-theme', (event, theme: AppTheme, isDark?: boolean) => {
        setTheme(theme, isDark);
        FeatureUsageService.getInstance().recordUsage(FEATURES.THEME_CHANGED);
        // User explicitly applied a theme — clear any pending fallback banner
        clearPendingThemeFallback();
        updateNativeTheme();
        BrowserWindow.getAllWindows().forEach(window => {
            window.webContents.send('theme-change', theme);
        });
        updateWindowTitleBars();
    });

    // Set up IPC handler for Discord invitation dismissal
    safeOn('dismiss-discord-invitation', (event) => {
        logger.main.info('User dismissed community popup permanently');
        dismissCommunityPopup();
        dismissDiscordInvitation();
    });

    // Set up IPC handler for Windows Claude Code warning dismissal
    safeOn('dismiss-claude-code-windows-warning', (event) => {
        logger.main.info('User dismissed Windows Claude Code warning permanently');
        dismissClaudeCodeWindowsWarning();
    });

    // Rosetta warning: x64 build running on Apple Silicon via translation
    safeHandle('platform:should-show-rosetta-warning', async () => {
        return shouldShowRosettaWarning();
    });

    safeOn('dismiss-rosetta-warning', (event) => {
        logger.main.info('User dismissed Rosetta warning permanently');
        dismissRosettaWarning();
    });

    // Skip session restoration if opening a specific workspace from CLI
    markStart('session-restore');
    const shouldSkipSessionRestore = !!pendingWorkspacePath || safeModeRequested;
    if (safeModeRequested) {
        setSafeModeSessionStateProtection(true);
    }
    const sessionRestored = shouldSkipSessionRestore ? false : await restoreSessionState();
    markEnd('session-restore');

    // Note: customClaudeCodePathLoader is now set up in AIService constructor,
    // where it has direct access to the ai-settings store that owns this value.

    // Close splash screen now that initialization is done and a real window is about to show.
    // Restored windows reveal themselves without activating; StartupActivation
    // brings Nimbalyst to the front once, after the last of them has painted.
    closeSplashScreen();

    if (pendingWorkspacePath) {
        // Handle workspace path from CLI
        const workspacePath = pendingWorkspacePath;
        const filterToApply = pendingFilter;
        const fileToOpen = pendingCliFilePath;
        pendingWorkspacePath = null;
        pendingFilter = null;
        pendingCliFilePath = null;

        // Track workspace opened from CLI
        try {
            const { readdirSync, statSync } = await import('fs');
            const { join } = await import('path');
            const { GitStatusService } = await import('./services/GitStatusService');

            // Count files in workspace
            let fileCount = 0;
            let hasSubfolders = false;
            try {
                const entries = readdirSync(workspacePath, { withFileTypes: true });
                for (const entry of entries) {
                    if (entry.isFile()) {
                        fileCount++;
                    } else if (entry.isDirectory() && !entry.name.startsWith('.')) {
                        hasSubfolders = true;
                    }
                }
            } catch (error) {
                // Ignore count errors
            }

            // Bucket file count
            let fileCountBucket = '1-10';
            if (fileCount > 100) fileCountBucket = '100+';
            else if (fileCount > 50) fileCountBucket = '51-100';
            else if (fileCount > 10) fileCountBucket = '11-50';

            // Check git repository status (defaults to false if git not available)
            let isGitRepository = false;
            let isGitHub = false;

            try {
                const gitStatusService = new GitStatusService();
                isGitRepository = await gitStatusService.isGitRepo(workspacePath);
                if (isGitRepository) {
                    isGitHub = await gitStatusService.hasGitHubRemote(workspacePath);
                }
            } catch (gitError) {
                // Git checks failed - continue with defaults (false, false)
                logger.main.error('Error checking git status:', gitError);
            }

            analytics.sendEvent('workspace_opened', {
                fileCount: fileCountBucket,
                hasSubfolders,
                source: 'cli',
                isGitRepository,
                isGitHub,
            });
        } catch (error) {
            logger.main.error('Error tracking workspace_opened event:', error);
        }

        // Ensure .nimbalyst/trackers/ directory exists
        // DISABLED FOR NOW - test creates it
        // if (workspacePath) {
        //     const { getTrackerLoaderService } = await import('./services/TrackerLoaderService');
        //     await getTrackerLoaderService().ensureTrackersDirectory(workspacePath);
        // }

        // Apply filter to workspace state if specified
        if (filterToApply) {
            const validFilters = ['all', 'markdown', 'known', 'git-uncommitted', 'git-worktree', 'ai-read', 'ai-written'];
            if (validFilters.includes(filterToApply)) {
                logger.main.info(`Applying filter '${filterToApply}' to workspace ${workspacePath}`);
                updateWorkspaceState(workspacePath, (state) => {
                    state.fileTreeFilter = filterToApply as any;
                });

                // Track git-worktree filter usage with set-once property
                if (filterToApply === 'git-worktree') {
                    analytics.sendEvent('workspace_opened_with_filter', {
                        filter: 'git-worktree',
                        $set_once: {
                            'ever_opened_direct_to_worktree': true
                        }
                    });
                }
            } else {
                logger.main.warn(`Invalid filter '${filterToApply}' specified via CLI. Valid filters: ${validFilters.join(', ')}`);
            }
        }

        const window = createWindow(false, true, workspacePath, undefined, {
            startupReveal: true,
            startupFrontmost: true,
        });

        setTimeout(() => {
            // Yield before background workspace initialization so CLI opens don't
            // inherit synchronous git/process work on the startup tick.
            void autoMatchTeamForWorkspace(workspacePath).catch(() => {});
            void initializeTrackerSync(workspacePath).catch(() => {});
            // Sibling, not a step inside tracker sync: that path returns early
            // for a workspace with no team, which is exactly the workspace whose
            // items have nothing but a local number.
            ensureWorkspaceLocalNumbersInBackground(workspacePath);
            updateTrackerSchemaWorkspace(workspacePath);
        }, 0);

        window.once('ready-to-show', () => {
            // createWindow already revealed the window; showing it again here
            // would activate the app ahead of the single startup foregrounding.
            // Notify renderer to ensure workspace UI syncs with the selected path
            window.webContents.send('open-workspace-from-cli', workspacePath);

            // If --file was specified, open the file after workspace UI initializes
            if (fileToOpen) {
                // Give the renderer time to initialize workspace mode, then load the file
                setTimeout(() => {
                    loadFileIntoWindow(window, fileToOpen);
                }, 200);
            }
        });
    } else if (!sessionRestored && !pendingFilePath) {
        // No session to restore and no file to open - show Workspace Manager
        const onboardingState = getOnboardingState();
        if (shouldShowFirstLaunchOnboarding({
            unifiedOnboardingCompleted: onboardingState.unifiedOnboardingCompleted,
            launchCount: getLaunchCount(),
        })) {
            createWorkspaceManagerWindow({ showOnboarding: true, safeMode: safeModeRequested, startupReveal: true });
        } else {
            createWorkspaceManagerWindow({ safeMode: safeModeRequested, startupReveal: true });
        }
    } else if (pendingFilePath) {
        // Handle pending file with workspace detection
        const fileToOpen = pendingFilePath;
        pendingFilePath = null;
        await openFileWithWorkspaceDetection(fileToOpen);
    }

    // Handle pending deep link URL (e.g., auth callback)
    if (pendingDeepLinkUrl) {
        const urlToHandle = pendingDeepLinkUrl;
        pendingDeepLinkUrl = null;
        await handleDeepLink(urlToHandle);
    }

    // Every window launch intends to open has been requested. Nimbalyst comes
    // to the front once, as soon as the last of them has painted.
    finishStartupWindowCreation();

    // Community popup fallback for passive users:
    // show on launch 5+ if success-moment trigger (3 tool sessions) has not fired.
    if (
        shouldShowCommunityPopup()
        && launchCount >= 5
        && getCompletedSessionsWithTools() < 3
        && !wasCommunityPopupShownThisLaunch()
    ) {
        setTimeout(() => {
            if (wasCommunityPopupShownThisLaunch()) {
                return;
            }

            const windows = BrowserWindow.getAllWindows().filter(window => !window.isDestroyed());
            const focusedWindow = BrowserWindow.getFocusedWindow();
            const targetWindow = focusedWindow && !focusedWindow.isDestroyed() ? focusedWindow : windows[0];

            if (!targetWindow || targetWindow.isDestroyed()) {
                return;
            }

            targetWindow.webContents.send('show-discord-invitation');
            markCommunityPopupShown();
        }, 2000);
    }

    // Create application menu
    await createApplicationMenu();

    // Set initial native theme
    updateNativeTheme();

    // Initialize auto-updater (only in production)
    if (app.isPackaged) {
        logger.main.info('Starting auto-updater service');
        autoUpdaterService.startAutoUpdateCheck(60); // Check every hour
    } else {
        logger.main.info('Skipping auto-updater in development mode');
    }

    // Start performance monitoring
    startPerformanceMonitoring();

    // Mark boot as complete - all critical initialization is done
    markBootComplete();

    // Auto-update marketplace extensions (fire-and-forget, don't block startup)
    runExtensionAutoUpdate();

    // Log startup timing summary (in dev mode or when NIMBALYST_STARTUP_TIMING=true)
    logSummary();

    // Remove periodic menu updates - menus should update on events only
    // This was causing high CPU usage by updating every second
    // menuUpdateInterval = setInterval(() => {
    //     if (!isAppQuitting && BrowserWindow.getAllWindows().length > 0) {
    //         updateApplicationMenu();
    //     }
    // }, 1000);

    // Save session periodically (every 30 seconds)
    sessionSaveInterval = setInterval(async () => {
        // Only save if app is not quitting or restarting. During a restart the
        // good state is saved once in `before-quit`; a periodic save firing
        // afterward (over an emptied windows map) would clobber it (NIM-869).
        if (!isAppQuitting && !isRestarting()) {
            await saveSessionState();
        }
    }, 30000);

    // Monitor memory usage and perform cleanup for long-running sessions
    memoryMonitorInterval = setInterval(() => {
        if (!isAppQuitting) {
            const memUsage = process.memoryUsage();
            const uptime = Date.now() - appStartTime;

            // Log memory usage every hour
            if (uptime % 3600000 < 60000) {
                console.log('[Memory] Usage:', JSON.stringify({
                    rss: `${Math.round(memUsage.rss / 1024 / 1024)}MB`,
                    heapUsed: `${Math.round(memUsage.heapUsed / 1024 / 1024)}MB`,
                    heapTotal: `${Math.round(memUsage.heapTotal / 1024 / 1024)}MB`,
                    uptime: `${Math.round(uptime / 1000 / 60)} minutes`
                }));
            }

            // If memory usage is high (>1GB heap), trigger garbage collection
            if (memUsage.heapUsed > 1024 * 1024 * 1024) {
                if (global.gc) {
                    console.log('[Memory] High heap usage detected, running garbage collection');
                    global.gc();
                }

                // Also clear webContents caches for all windows
                BrowserWindow.getAllWindows().forEach(window => {
                    if (!window.isDestroyed()) {
                        window.webContents.session.clearCache();
                    }
                });
            }

        }
    }, 60000); // Check every minute

    // Listen for system theme changes
    let lastNativeDark = nativeTheme.shouldUseDarkColors;
    nativeTheme.on('updated', () => {
        const currentTheme = getTheme();
        const isDark = nativeTheme.shouldUseDarkColors;
        // Only react when:
        //  - app theme is 'system', and
        //  - the effective dark/light value actually changed
        if (currentTheme === 'system' && isDark !== lastNativeDark) {
            lastNativeDark = isDark;
            // Update windows when system theme changes
            updateWindowTitleBars();
            // Send RESOLVED theme (light or dark) to all windows
            const resolvedTheme = isDark ? 'dark' : 'light';
            BrowserWindow.getAllWindows().forEach(window => {
                window.webContents.send('theme-change', resolvedTheme);
            });
        }
    });
}));

// Its activate and window-all-closed handlers open the Project Manager, which a
// second instance waiting for open-file on macOS must not do (#1188).
if (ownsAppLifecycle()) {
    initializeApplicationWindowRecovery({
        // quit-and-install strips before-quit, so isAppQuitting never flips on that path.
        isQuitting: () => isAppQuitting || isAppRestarting || AutoUpdaterService.isUpdatingApp(),
        getPreferredProjectWindow: getMostRecentlyFocusedWorkspaceWindow,
        getWorkspaceManagerWindow,
        createWorkspaceManagerWindow,
        wasWorkspaceManagerManuallyClosed,
        isMenuBarIslandWindow,
        isMenuBarIslandVisible,
        isMenuBarIslandInteracting,
        temporarilyHideMenuBarIsland: temporarilyHideMenuBarIslandForSpaceSwitch,
        isTrayPanelWindow,
        isTrayPanelVisible,
        hideTrayPanelWindow,
    });
}

let migrationQuitDraining = false;
const shutdownForRestart = createRestartShutdown({
    beginRestart: () => {
        console.log('[QUIT] Restart signal detected, saving session state before restart');
        isAppRestarting = true;
        isAppQuitting = true;
        // The normal quit path below never runs on restart, and a live tray
        // repaints the menu bar island into a fresh window mid-quit.
        try {
            TrayManager.getInstance().shutdown();
        } catch (error) {
            console.error('[QUIT] Error shutting down TrayManager for restart:', error);
        }
        if (sessionSaveInterval) clearInterval(sessionSaveInterval);
        sessionSaveInterval = null;
    },
    stopExternalSessions: stopExternalSessionService,
    saveSessionState,
    // The normal quit cleanup below never runs on restart. Without this the
    // process groups of extension-started commands outlive the app and keep
    // their ports. A failure here must not block the restart.
    stopCommandTerminals: () => stopAllBackendTerminals().catch((error) => {
        console.error('[QUIT] Error stopping extension command terminals for restart:', error);
    }),
    restartAborted: resumeBackendTerminalsAfterAbortedQuit,
    flushPendingBackups: async () => {
        await flushPendingCollabBackups();
        await analytics.destroy();
    },
    quit: () => {
        console.log('[QUIT] Session state saved for restart');
        app.quit();
    },
});
// A second instance never booted the app, so it has nothing of its own to
// clean up: this cleanup would back up and close the primary's database (#1188).
let analyticsShutdownPending = false;
app.on('before-quit', ownerOnly('quit cleanup', async (event) => {
    if (analyticsShutdownPending) {
        event.preventDefault();
        return;
    }
    if (migrationQuitDraining || migrationNeedsQuitDrain()) {
        event.preventDefault();
        if (!migrationQuitDraining) {
            migrationQuitDraining = true;
            try {
                await drainMigrationForQuit();
            } catch (error) {
                logger.main.warn('[Migration] Quit drain failed', error);
                migrationQuitDraining = false;
                endDatabaseOperationShutdown();
                return;
            }
            migrationQuitDraining = false;
            app.quit();
        }
        return;
    }
    getCollabOutboxDrainCoordinator().stop();
    getCollabAssetOutboxDrainCoordinator().stop();
    console.log('[QUIT] before-quit event triggered');

    // If auto-updater is updating, don't prevent quit
    if (AutoUpdaterService.isUpdatingApp()) {
        void stopExternalSessionService(); // Revoke immediately, including the updater's early-exit path.
        console.log('[QUIT] Auto-updater is updating, allowing quit');
        return;
    }

    // Handle repeated restart requests before the already-quitting shortcut.
    if (fs.existsSync(getRestartSignalPath())) {
        try {
            await shutdownForRestart(event);
        } catch (error) {
            console.error('[QUIT] Error saving session state for restart:', error);
            dialog.showErrorBox('Unable to restart Nimbalyst',
                'Restart stopped before closing your project windows. Please try restarting again.\n\n' +
                (error instanceof Error ? error.message : String(error)));
        }
        // Don't delete the file here - dev-loop.sh needs it to know to restart
        return;
    }

    // If we're already quitting, don't prevent default to avoid infinite loop
    if (isAppQuitting) {
        return;
    }

    // Check for active AI sessions before proceeding
    // Skip in Playwright test environment to allow clean test teardown
    if (hasActiveStreamingSessions() && !process.env.PLAYWRIGHT) {
        event.preventDefault();

        analytics.sendEvent('quit_confirmation_shown', {
            reason: 'active_ai_session'
        });

        const response = await dialog.showMessageBox({
            type: 'warning',
            title: 'AI Session in Progress',
            message: 'An AI session is currently running.',
            detail: 'If you quit now, the current AI response will be lost. Are you sure you want to quit?',
            buttons: ['Quit Anyway', 'Cancel'],
            defaultId: 1,
            cancelId: 1
        });

        if (response.response !== 0) {
            // User cancelled - stay running.
            endDatabaseOperationShutdown();
            console.log('[QUIT] User cancelled quit due to active AI session');
            analytics.sendEvent('quit_confirmation_result', {
                result: 'cancelled'
            });
            return;
        }

        // User clicked "Quit Anyway". Fall through to the graceful cleanup block
        // below (event.preventDefault was already called above) so the database
        // is checkpointed, closed, and its lock released. The old code called
        // app.quit() and returned here, which skipped cleanup on BOTH passes (the
        // second before-quit short-circuits on isAppQuitting), leaking
        // nimbalyst-db.pid and forcing the next launch onto stale-lock detection.
        console.log('[QUIT] User confirmed quit with active AI session');
        analytics.sendEvent('quit_confirmation_result', {
            result: 'quit_anyway'
        });
    }

    // Prevent default to do async cleanup
    event.preventDefault();

    // Mark app as quitting to prevent interval operations
    isAppQuitting = true;

    // Past the cancellable dialog, cancel pending Git work before stopping the runner.
    shutdownGitRunner();

    // Start stopping extension-started commands now (the quit can no longer be
    // cancelled) so their grace period overlaps the rest of the cleanup instead
    // of starting late in the force-quit budget. shutdownTerminalHandlers()
    // awaits this same stop before destroying PTYs.
    void stopAllBackendTerminals().catch((error) => {
        console.error('[QUIT] Error stopping extension command terminals:', error);
    });

    // Revoke source readers and drain their commits before database shutdown.
    await stopExternalSessionService();

    // Live collaboration backups are debounced. Flush the latest decrypted
    // snapshots before renderer teardown so a quick quit cannot drop them.
    await flushPendingCollabBackups();

    // Setup force quit timer - allow enough time for database backup + close
    // Database operations: backup (up to 5s) + close worker (up to 5s) + buffer (5s/3s)
    // The close budget is 5s instead of 2s because PGLite runs Postgres in --single
    // mode (no background checkpointer), so close() now issues an explicit CHECKPOINT
    // first; on a large WAL that can take several seconds. Force-quit total bumped
    // accordingly so the new close budget isn't preempted.
    // This is CRITICAL for Windows where forced shutdowns need proper cleanup time
    const forceQuitDelay = app.isPackaged ? 15000 : 13000;
    setupForceQuit(forceQuitDelay);

    let debugLog: string | null = null;
    let canWriteLogs = false;

    // Electron does not await before-quit listeners; repeated quits must also wait.
    analyticsShutdownPending = true;
    try { await analytics.destroy(); } finally { analyticsShutdownPending = false; }

    // Shutdown tray
    try {
        TrayManager.getInstance().shutdown();
    } catch (error) {
        console.error('[QUIT] Error shutting down TrayManager:', error);
    }

    // Shutdown Stytch auth service
    try {
        await shutdownStytchAuth();
    } catch (error) {
        console.error('[QUIT] Error shutting down Stytch auth:', error);
    }

    try {
        shutdownAgentMentionDispatchService();
        shutdownTeamInboxHandlers();
    } catch (error) {
        console.error('[QUIT] Error shutting down Teams inbox:', error);
    }
    try {
        shutdownConversationHandlers();
    } catch (error) {
        console.error('[QUIT] Error shutting down Teams conversations:', error);
    }
    try {
        shutdownFeedbackRequestHandlers();
    } catch (error) {
        console.error('[QUIT] Error shutting down feedback requests:', error);
    }

    // Check if we can write to userData directory
    try {
        const userDataPath = app.getPath('userData');
        debugLog = path.join(userDataPath, 'preditor-debug.log');

        // Test write permission
        fs.accessSync(userDataPath, fs.constants.W_OK);
        canWriteLogs = true;
        fs.appendFileSync(debugLog, `\n[QUIT] before-quit event at ${new Date().toISOString()}\n`);
        fs.appendFileSync(debugLog, `[QUIT] User: ${process.env.USER || 'unknown'}, UID: ${process.getuid?.() || 'unknown'}\n`);
    } catch (e) {
        console.error('[QUIT] Cannot write to userData directory:', e);
        canWriteLogs = false;
    }

    try {
        // Clear ALL intervals first (should not fail)
        if (sessionSaveInterval) {
            clearInterval(sessionSaveInterval);
            sessionSaveInterval = null;
        }
        if (menuUpdateInterval) {
            clearInterval(menuUpdateInterval);
            menuUpdateInterval = null;
        }
        if (memoryMonitorInterval) {
            clearInterval(memoryMonitorInterval);
            memoryMonitorInterval = null;
        }

        // Stop the PR review polling scheduler (issue #307, Phase D).
        try {
            stopPullRequestPollScheduler();
        } catch (e) {
            console.error('[QUIT] Failed to stop PR poll scheduler:', e);
        }

        // CRITICAL: Stop performance monitoring - this has an interval that keeps the process alive!
        stopPerformanceMonitoring();

        if (canWriteLogs) {
            logger.session.info('App quitting, intervals cleared');
        }
    } catch (error) {
        console.error('Error clearing intervals:', error);
        if (canWriteLogs && debugLog) {
            try {
                fs.appendFileSync(debugLog, `[QUIT] Error clearing intervals: ${error}\n`);
            } catch (e) {}
        }
    }

    // Clean up all file watchers FIRST - these can keep the process alive
    try {
        const t1 = Date.now();
        console.log(`[QUIT] [${t1}] About to clean up file watchers`);
        if (canWriteLogs && debugLog) {
            try {
                fs.appendFileSync(debugLog, '[QUIT] Cleaning up file watchers\n');
            } catch (e) {}
        }

        console.log(`[QUIT] [${t1}] Calling stopAllFileWatchers...`);
        await stopAllFileWatchers();
        const t2 = Date.now();
        console.log(`[QUIT] [${t2}] stopAllFileWatchers returned (${t2-t1}ms)`);

        console.log(`[QUIT] [${t2}] Calling stopAllWorkspaceWatchers...`);
        await stopAllWorkspaceWatchers();
        const t3 = Date.now();
        console.log(`[QUIT] [${t3}] stopAllWorkspaceWatchers returned (${t3-t2}ms)`);

        // Tear down any in-flight browser preview sessions so we don't leak
        // WebContentsViews if the host windows are torn down asynchronously.
        try {
            BrowserSessionService.getInstance().cleanup();
        } catch (e) {
            console.warn('[QUIT] BrowserSessionService cleanup error:', e);
        }

        if (canWriteLogs && debugLog) {
            try {
                fs.appendFileSync(debugLog, '[QUIT] File watchers cleaned up\n');
            } catch (e) {}
        }
    } catch (error) {
        console.error('[QUIT] Error cleaning up file watchers:', error);
        if (canWriteLogs && debugLog) {
            try {
                fs.appendFileSync(debugLog, `[QUIT] Error cleaning up file watchers: ${error}\n`);
            } catch (e) {}
        }
    }

    try {
        // Clean up session state manager
        const t3_5 = Date.now();
        console.log(`[QUIT] [${t3_5}] Shutting down session state manager`);
        if (canWriteLogs && debugLog) {
            try {
                fs.appendFileSync(debugLog, '[QUIT] Shutting down session state manager\n');
            } catch (e) {}
        }
        await shutdownSessionStateHandlers();
        const t3_6 = Date.now();
        console.log(`[QUIT] [${t3_6}] Session state manager shutdown (${t3_6-t3_5}ms)`);

        // Shutdown terminal sessions
        await shutdownTerminalHandlers();
        console.log(`[QUIT] Terminal sessions shutdown`);

        // Tear down the codex auth app-server child if it was lazily started.
        try {
            codexAuthService.shutdown();
        } catch (e) {
            console.warn('[QUIT] codexAuthService shutdown failed:', e);
        }
    } catch (error) {
        console.error('[QUIT] Error shutting down session state manager:', error);
        if (canWriteLogs && debugLog) {
            try {
                fs.appendFileSync(debugLog, `[QUIT] Error shutting down session state manager: ${error}\n`);
            } catch (e) {}
        }
    }

    try {
        // Clean up AI service
        const t4 = Date.now();
        console.log(`[QUIT] [${t4}] Cleaning up AI service`);
        if (aiService) {
            if (canWriteLogs && debugLog) {
                try {
                    fs.appendFileSync(debugLog, '[QUIT] Destroying AI service\n');
                } catch (e) {}
            }
            aiService.destroy();
            aiService = null;
        }
        const t5 = Date.now();
        console.log(`[QUIT] [${t5}] AI service cleanup complete (${t5-t4}ms)`);
    } catch (error) {
        console.error('[QUIT] Error destroying AI service:', error);
        if (canWriteLogs && debugLog) {
            try {
                fs.appendFileSync(debugLog, `[QUIT] Error destroying AI service: ${error}\n`);
            } catch (e) {}
        }
    }

    try {
        // Shutdown MCP HTTP server with timeout
        const t6 = Date.now();
        console.log(`[QUIT] [${t6}] Shutting down MCP HTTP server`);
        if (canWriteLogs && debugLog) {
            try {
                fs.appendFileSync(debugLog, '[QUIT] Shutting down MCP HTTP server\n');
            } catch (e) {}
        }

        // Add timeout to prevent hanging
        const shutdownPromise = shutdownHttpServer();
        const timeoutPromise = new Promise((resolve) => setTimeout(resolve, 500));
        await Promise.race([shutdownPromise, timeoutPromise]);
        const t7 = Date.now();
        console.log(`[QUIT] [${t7}] MCP HTTP server shutdown complete (${t7-t6}ms)`);

        mcpHttpServer = null;

        // Remove the nim CLI endpoint descriptor so a stale token/port can't be
        // discovered after this instance exits.
        try {
            removeMcpEndpointDescriptor();
        } catch (e) {}

        // Clean up MCP config service file watchers
        if (mcpConfigService && !mcpConfigServiceCleanedUp) {
            try {
                mcpConfigServiceCleanedUp = true;
                mcpConfigService.cleanup();
                mcpConfigService = null;
                console.log('[QUIT] MCP config service cleaned up');
            } catch (error) {
                console.error('[QUIT] Error cleaning up MCP config service:', error);
            }
        }

        // Clean up CLI manager
        const t8 = Date.now();
        console.log(`[QUIT] [${t8}] Cleaning up CLI manager`);
        cliManager.cleanup();
        const t9 = Date.now();
        console.log(`[QUIT] [${t9}] CLI manager cleanup complete (${t9-t8}ms)`);

        if (canWriteLogs && debugLog) {
            try {
                fs.appendFileSync(debugLog, '[QUIT] MCP HTTP server shutdown complete\n');
            } catch (e) {}
        }
    } catch (error) {
        console.error('[QUIT] Error closing MCP server:', error);
        if (canWriteLogs && debugLog) {
            try {
                fs.appendFileSync(debugLog, `[QUIT] Error closing MCP server: ${error}\n`);
            } catch (e) {}
        }
    }

    try {
        // Shutdown session naming MCP HTTP server
        const t6a = Date.now();
        console.log(`[QUIT] [${t6a}] Shutting down session naming MCP HTTP server`);
        if (canWriteLogs && debugLog) {
            try {
                fs.appendFileSync(debugLog, '[QUIT] Shutting down session naming MCP HTTP server\n');
            } catch (e) {}
        }

        const sessionNamingService = SessionNamingService.getInstance();
        const shutdownPromise = sessionNamingService.shutdown();
        const timeoutPromise = new Promise((resolve) => setTimeout(resolve, 500));
        await Promise.race([shutdownPromise, timeoutPromise]);
        const t7a = Date.now();
        console.log(`[QUIT] [${t7a}] Session naming MCP HTTP server shutdown complete (${t7a-t6a}ms)`);

        if (canWriteLogs && debugLog) {
            try {
                fs.appendFileSync(debugLog, '[QUIT] Session naming MCP HTTP server shutdown complete\n');
            } catch (e) {}
        }
    } catch (error) {
        console.error('[QUIT] Error closing session naming MCP server:', error);
        if (canWriteLogs && debugLog) {
            try {
                fs.appendFileSync(debugLog, `[QUIT] Error closing session naming MCP server: ${error}\n`);
            } catch (e) {}
        }
    }

    try {
        // Stop session wakeup scheduler (clears timer; rows in DB persist for next launch)
        SessionWakeupScheduler.getInstance().stop();
    } catch (error) {
        console.error('[QUIT] Error stopping session wakeup scheduler:', error);
    }

    try {
        // Shutdown extension dev MCP server
        const extensionDevService = ExtensionDevService.getInstance();
        const shutdownPromise = extensionDevService.shutdown();
        const timeoutPromise = new Promise((resolve) => setTimeout(resolve, 500));
        await Promise.race([shutdownPromise, timeoutPromise]);
        console.log('[QUIT] Extension dev MCP server shutdown complete');
    } catch (error) {
        console.error('[QUIT] Error closing extension dev MCP server:', error);
    }

    // Super Loop progress MCP server shutdown skipped (server disabled)

    // MCP consolidation Phase 7: session-context / settings / meta-agent tools
    // are served by the unified server; no standalone HTTP servers to tear down.
    // The meta-agent service shutdown still detaches its state listener.
    try {
        const metaAgentService = MetaAgentService.getInstance();
        const shutdownPromise = metaAgentService.shutdown();
        const timeoutPromise = new Promise((resolve) => setTimeout(resolve, 500));
        await Promise.race([shutdownPromise, timeoutPromise]);
        console.log('[QUIT] Meta-agent service shutdown complete');
    } catch (error) {
        console.error('[QUIT] Error shutting down meta-agent service:', error);
    }

    try {
        // Cleanup services (placeholder for future cleanup)
    } catch (error) {
        console.error('[QUIT] Error cleaning up mockup screenshot service:', error);
    }

    try {
        // CRITICAL: Save session state BEFORE destroying windows
        // Destroying windows removes them from the windows Map, so save must happen first
        const t10 = Date.now();
        console.log(`[QUIT] [${t10}] Saving session state`);
        if (canWriteLogs) {
            if (debugLog) {
                try {
                    fs.appendFileSync(debugLog, '[QUIT] Saving session state\n');
                } catch (e) {}
            }

            // Wrap session save with timeout
            const savePromise = new Promise(async (resolve, reject) => {
                try {
                    await saveSessionState();
                    resolve(true);
                } catch (error) {
                    reject(error);
                }
            });
            const timeoutPromise = new Promise((resolve) => setTimeout(() => resolve(false), 300));
            await Promise.race([savePromise, timeoutPromise]);
            const t11 = Date.now();
            console.log(`[QUIT] [${t11}] Session state saved (${t11-t10}ms)`);

            if (debugLog) {
                try {
                    fs.appendFileSync(debugLog, '[QUIT] Session state saved\n');
                } catch (e) {}
            }
        } else {
            console.log('[QUIT] Skipping session save - no write permissions');
        }
    } catch (error) {
        console.error('[QUIT] Error saving session state:', error);
        if (canWriteLogs && debugLog) {
            try {
                fs.appendFileSync(debugLog, `[QUIT] Error saving session: ${error}\n`);
            } catch (e) {}
        }
    }

    // Create database backup (async, but don't wait too long)
    try {
        const t11a = Date.now();
        console.log(`[QUIT] [${t11a}] Creating database backup...`);
        if (canWriteLogs && debugLog) {
            try { fs.appendFileSync(debugLog, '[QUIT] Creating database backup\n'); } catch (e) {}
        }

        // Import database and create backup (with timeout)
        const { checkQuitBackupFreshness, getDatabase, stopPeriodicBackupTimer } = await import('./database/initialize');
        const db = getDatabase();

        // Stop the 4h periodic backup timer before doing anything else.
        // If it fires after we close the DB, better-sqlite3's setImmediate-
        // driven backup step throws "database connection is not open" from
        // inside an async chain we no longer await.
        stopPeriodicBackupTimer();

        if (db) {
            const quitFreshness = checkQuitBackupFreshness();
            if (quitFreshness.skip) {
                const ageMinutes = quitFreshness.ageMs !== null ? Math.round(quitFreshness.ageMs / 60000) : 0;
                console.log(`[QUIT] Skipping database backup — recent backup succeeded ${ageMinutes}m ago`);
                if (canWriteLogs && debugLog) {
                    try { fs.appendFileSync(debugLog, `[QUIT] Skipping database backup (fresh: ${ageMinutes}m ago)\n`); } catch (e) {}
                }
            } else {
                const backupPromise = db.createBackup();
                const timeoutPromise = new Promise((resolve) => setTimeout(() => resolve({ success: false, error: 'Timeout' }), 5000));
                const backupResult: any = await Promise.race([backupPromise, timeoutPromise]);

                const t11b = Date.now();
                if (backupResult.success) {
                    console.log(`[QUIT] [${t11b}] Database backup created successfully (${t11b-t11a}ms)`);
                    if (canWriteLogs && debugLog) {
                        try { fs.appendFileSync(debugLog, `[QUIT] Database backup created (${t11b-t11a}ms)\n`); } catch (e) {}
                    }
                } else {
                    console.log(`[QUIT] [${t11b}] Database backup failed (${t11b-t11a}ms): ${backupResult.error}`);
                    if (canWriteLogs && debugLog) {
                        try { fs.appendFileSync(debugLog, `[QUIT] Database backup failed: ${backupResult.error}\n`); } catch (e) {}
                    }
                }
            }

            // Clean up old corrupted backups
            const backupService = db.getBackupService();
            if (backupService) {
                try {
                    await backupService.cleanupOldCorruptedBackups?.();
                    console.log('[QUIT] Old corrupted backups cleaned up');
                    if (canWriteLogs && debugLog) {
                        try { fs.appendFileSync(debugLog, '[QUIT] Old backups cleaned up\n'); } catch (e) {}
                    }
                } catch (error) {
                    console.error('[QUIT] Error cleaning up old backups:', error);
                }
            }

            // CRITICAL: Close database worker to ensure PGlite releases lock files
            // This is essential for Windows where forced shutdowns may not give cleanup time
            const t11c = Date.now();
            console.log(`[QUIT] [${t11c}] Closing database worker...`);
            if (canWriteLogs && debugLog) {
                try { fs.appendFileSync(debugLog, '[QUIT] Closing database worker\n'); } catch (e) {}
            }

            try {
                const closePromise = db.close();
                // 5s instead of 2s: db.close() now issues an explicit CHECKPOINT first
                // (PGLite --single mode has no background checkpointer), which can take
                // several seconds when WAL is large.
                const timeoutPromise = new Promise((resolve) => setTimeout(resolve, 5000));
                await Promise.race([closePromise, timeoutPromise]);
                const t11d = Date.now();
                console.log(`[QUIT] [${t11d}] Database worker closed (${t11d-t11c}ms)`);
                if (canWriteLogs && debugLog) {
                    try { fs.appendFileSync(debugLog, `[QUIT] Database worker closed (${t11d-t11c}ms)\n`); } catch (e) {}
                }
            } catch (closeError) {
                console.error('[QUIT] Error closing database worker:', closeError);
                if (canWriteLogs && debugLog) {
                    try { fs.appendFileSync(debugLog, `[QUIT] Error closing database worker: ${closeError}\n`); } catch (e) {}
                }
            }
        } else {
            console.log('[QUIT] Database not initialized, skipping backup');
        }
    } catch (error) {
        console.error('[QUIT] Error creating database backup:', error);
        if (canWriteLogs && debugLog) {
            try { fs.appendFileSync(debugLog, `[QUIT] Error creating backup: ${error}\n`); } catch (e) {}
        }
    }

    // Aggressively close all windows to avoid any close prompts or handlers
    // IMPORTANT: This must happen AFTER saving session state
    try {
        const t12 = Date.now();
        const all = BrowserWindow.getAllWindows();
        console.log(`[QUIT] [${t12}] Destroying ${all.length} windows`);
        if (canWriteLogs && debugLog) {
            try { fs.appendFileSync(debugLog, `[QUIT] Destroying ${all.length} windows\n`); } catch (e) {}
        }
        for (const win of all) {
            try {
                win.removeAllListeners('close');
                if (!win.isDestroyed()) win.destroy();
            } catch {}
        }
        const t13 = Date.now();
        console.log(`[QUIT] [${t13}] Windows destroyed (${t13-t12}ms)`);
    } catch {}

    // After all cleanup, quit the app
    const t14 = Date.now();
    console.log(`[QUIT] [${t14}] All cleanup complete, checking for active handles`);
    if (canWriteLogs && debugLog) {
        try {
            fs.appendFileSync(debugLog, '[QUIT] All cleanup complete, quitting app\n');

            // Log what's still keeping the process alive
            const activeHandles = (process as any)._getActiveHandles?.();
            const activeRequests = (process as any)._getActiveRequests?.();

            if (activeHandles && activeHandles.length > 0) {
                fs.appendFileSync(debugLog, `[QUIT] WARNING: ${activeHandles.length} handles still active:\n`);
                activeHandles.forEach((handle: any, i: number) => {
                    const name = handle.constructor.name;
                    let details = `  ${i}: ${name}`;
                    if (name === 'Server' || name === 'Socket' || name === 'TCP') {
                        try {
                            details += ` (address: ${handle.address?.() || 'unknown'})`;
                        } catch (e) {}
                    }
                    if (name === 'FSWatcher') {
                        details += ' (file watcher!) - FORCE CLOSING';
                        // Force close ANY FSWatcher we find
                        try {
                            handle.close();
                            fs.appendFileSync(debugLog, `    FORCE CLOSED FSWatcher ${i}\n`);
                        } catch (e) {
                            fs.appendFileSync(debugLog, `    Failed to force close: ${e}\n`);
                        }
                    }
                    if (name === 'Timer' || name === 'Timeout') {
                        details += ' (timer/interval!)';
                    }
                    fs.appendFileSync(debugLog, details + '\n');
                });
            }

            if (activeRequests && activeRequests.length > 0) {
                fs.appendFileSync(debugLog, `[QUIT] WARNING: ${activeRequests.length} requests still active\n`);
            }
        } catch (e) {}
    }

    // Ensure process terminates even if something re-hooks quit
    // Use a short delay to allow logs to flush
    const t15 = Date.now();
    console.log(`[QUIT] [${t15}] Setting exit timeout`);
    setTimeout(() => {
        const t16 = Date.now();
        console.log(`[QUIT] [${t16}] Calling app.exit(0) (${t16-t15}ms after timeout set)`);
        try { app.exit(0); } catch {}
    }, 50);
}));

// Windows-specific shutdown signal handlers
// Windows sends different signals than Unix systems during forced shutdowns
if (process.platform === 'win32') {
  // Handle SIGBREAK (Windows equivalent of SIGTERM for graceful shutdown)
  process.on('SIGBREAK', () => {
    console.log('[SHUTDOWN] SIGBREAK received (Windows graceful shutdown)');
    logger.main.info('SIGBREAK received, initiating graceful shutdown');
    if (!isAppQuitting) {
      app.quit();
    }
  });

  // Handle SIGINT (Ctrl+C in console, or task manager "End Task")
  process.on('SIGINT', () => {
    console.log('[SHUTDOWN] SIGINT received');
    logger.main.info('SIGINT received, initiating graceful shutdown');
    if (!isAppQuitting) {
      app.quit();
    }
  });

  // Handle SIGTERM (sent by Windows Update restart, shutdown -s, etc.)
  // Note: Windows doesn't always send this, but handle it if it does
  process.on('SIGTERM', () => {
    console.log('[SHUTDOWN] SIGTERM received (Windows forced shutdown)');
    logger.main.info('SIGTERM received, initiating graceful shutdown');
    if (!isAppQuitting) {
      app.quit();
    }
  });
}
