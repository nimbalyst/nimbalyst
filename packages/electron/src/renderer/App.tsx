// Side-effect: patch window.addEventListener to guard text inputs from extension key handlers.
// MUST be the very first import so it patches before any listeners are registered.
import './hooks/useExtensionInputGuard';

// Side-effect: ensure atomFamily registry is initialized and window.__atomFamilyStats is set
import './store/debug/atomFamilyRegistry';
import { agentRightPanelOptions } from './components/AgentMode/agentRightPanelOptions';
import { revealWorkstreamEditorAtom } from './store/atoms/agentFileViewer';

import React, { Activity, useCallback, useEffect, useRef, useState, useMemo } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { logger } from './utils/logger';
import type { LexicalCommand } from '@nimbalyst/runtime';
// aiChatBridge has been replaced by editorRegistry
// Import editor styles (CSS side-effect)
import '../../../runtime/src/editor/index.css';
// Shared runtime UI rendered by extensions lives in the host document, so its
// styles must be injected by the host rather than imported by extension code.
import '../../../runtime/src/editor/commenting/ui/comments.css';
// Import refactored hooks and utilities
import { useIPCHandlers } from './hooks/useIPCHandlers';
import { useWindowLifecycle } from './hooks/useWindowLifecycle';
import { useTheme } from './hooks/useTheme';
import { useConfirmDialog } from './hooks/useConfirmDialog';
import { useDialogRequestTrigger } from './hooks/useDialogRequestTrigger';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { useExtensionKeybindings } from './extensions/commands/useExtensionKeybindings';
import { useOnboarding } from './hooks/useOnboarding';
// NOTE: useDocumentContext removed - we build documentContext manually now
import { handleWorkspaceFileSelect as handleWorkspaceFileSelectUtil } from './utils/workspaceFileOperations';
import { createInitialFileContent } from './utils/fileUtils';
import { resolveHistoryDocumentPath } from './utils/historyDocumentResolver';
import { parseExtensionInstallLink } from './utils/extensionInstallDeepLink';
import { useExtensionPanels } from './hooks/useExtensionPanels';
import { aiToolService } from './services/AIToolService';
import { editorRegistry } from '@nimbalyst/runtime/ai/EditorRegistry';
import { WorkspaceWelcome } from './components/WorkspaceWelcome.tsx';
// Dialog system - new centralized dialog management
import { DialogProvider, dialogRef } from './contexts/DialogContext';
import { initializeDialogs, DIALOG_IDS } from './dialogs';
import type { ProjectSelectionData, ErrorDialogData, ExtensionProjectIntroData } from './dialogs';
import { NavigationDialogKeyboardHandler } from './components/NavigationDialogKeyboardHandler';
import {
  revealEditorPosition,
  type EditorRevealPosition,
} from './components/TabEditor/editorRevealCommand';
import { ConfirmDialog } from './components/ConfirmDialog/ConfirmDialog';
import { GlobalHistoryDialog } from './components/HistoryDialog';
// NOTE: DiscordInvitation, KeyboardShortcutsDialog, ApiKeyDialog now managed by DialogProvider
// NOTE: ErrorDialog now managed by DialogProvider
import { ErrorToastContainer } from './components/ErrorToast/ErrorToast';
import { ExtensionPermissionPrompt } from './components/ExtensionPermissions/ExtensionPermissionPrompt';
import { errorNotificationService } from './services/ErrorNotificationService';
// NOTE: ProjectSelectionDialog now managed by DialogProvider
import { EmptyWindowApp } from './components/WorkspaceManager/EmptyWindowApp';

// The empty window (no project yet) loads with `?mode=empty` and shows the
// start page. Main reloads it into the project when one is chosen.
const isEmptyWindow = new URLSearchParams(window.location.search).get('mode') === 'empty';
import { AIUsageReport } from './components/AIUsageReport';
import { YearInReview } from './components/YearInReview';
import { DatabaseBrowser } from './components/DatabaseBrowser/DatabaseBrowser';
import { DeveloperDashboard } from './components/DeveloperDashboard/DeveloperDashboard';
import {
  AgentMode,
  type AgentModePanelState,
  type AgentModeRef,
} from './components/AgentMode';
import { ChatSidebar, type ChatSidebarRef } from './components/ChatSidebar';
import EditorMode, { type EditorModeRef } from './components/EditorMode/EditorMode';
import { TabsProvider } from './contexts/TabsContext';
import { DocumentModelRegistry } from './services/document-model/DocumentModelRegistry';
import {
  addWorkstreamFileAtom,
  addWorkstreamTrackerAtom,
  mcpAppResource,
  openWorkstreamResourceAtom,
  workstreamStateAtom,
} from './store/atoms/workstreamState';
import {
  addSessionFullAtom,
  selectedActiveSessionIdAtom,
  setSelectedWorkstreamAtom,
  initSessionList,
} from './store/atoms/sessions';
import { sessionTreeRootId } from './components/AgenticCoding/sessionTreeModel';
import { MCP_APP_TAB_NAVIGATE, MCP_APP_TAB_OPEN, type McpAppCall, type McpAppTabOpenDetail } from '../shared/mcpAppDisplay';
import { moveMcpAppToTab } from './services/mcpAppDisplays';
import {
  initAgentBrowserTabListeners,
  parseAgentBrowserTabPath,
  routeAgentBrowserTab,
} from './utils/agentBrowserTab';
import { dispatchCreateNewSession, openWorktreeSessionActionAtom } from './store/actions/sessionHistoryActions';
import { openSessionInOwningProject } from './store/actions/sessionNotificationNavigation';
import { NavigationGutter } from './components/NavigationGutter';
// NOTE: useTabs and useTabNavigation removed - EditorMode manages tabs now
import type { ContentMode } from './types/WindowModeTypes';
import {
  windowModeAtom,
  setWindowModeAtom,
  initWindowMode,
  settingsInitialCategoryAtom,
  settingsInitialScopeAtom,
  settingsKeyAtom,
  settingsDestinationAtom,
  setSettingsInitialCategoryAtom,
  setSettingsInitialScopeAtom,
  setSettingsDestinationAtom,
  navigateSettingsInPlaceAtom,
  incrementSettingsKeyAtom,
  clearSettingsNavigationAtom,
  openSettingsCommandAtom,
  // Unified navigation history
  goBackAtom,
  goForwardAtom,
  registerNavigationRestoreCallbacks,
  initNavigationHistory,
  // Session state
  sessionModeAtom,
  selectedWorkstreamAtom,
  // Session draft utilities
  setSessionDraftInputAtom,
  // File navigation
  openFileRequestAtom,
  // Session list refresh (used in test helpers)
  refreshSessionListAtom,
  sessionRegistryAtom,
  historyDialogFileAtom,
} from './store';
import { initOpenProjects } from './store/atoms/openProjects';
import { initWorkspaceStatePruner } from './store/workspaceStatePruner';
import { initActionPromptListeners } from './store/listeners/actionPromptListeners';
import { initAiCommandListeners } from './store/listeners/aiCommandListeners';
import { initAppCommandListeners } from './store/listeners/appCommandListeners';
import { initProviderUsageListeners } from './store/listeners/providerUsageListeners';
import { initPromptSuggestionListeners } from './store/listeners/promptSuggestionListeners';
import { initApiRetryListeners } from './store/listeners/apiRetryListeners';
import { initClaudeCliTerminalListeners } from './store/listeners/claudeCliTerminalListeners';
import { initWindowFocusListeners } from './store/listeners/windowFocusListeners';
import { initRailProjectListeners } from './store/listeners/railProjectListeners';
import { initProjectMoveListeners } from './store/listeners/projectMoveListeners';
import { initModelCatalogListeners } from './store/listeners/modelCatalogListeners';
import { initFileOpenListeners } from './store/listeners/fileOpenListeners';
import { initFileChangeListeners } from './store/listeners/fileChangeListeners';
import { initMcpListeners } from './store/listeners/mcpListeners';
import { initMenuCommandListeners } from './store/listeners/menuCommandListeners';
import { initNetworkAvailabilityListeners } from './store/listeners/networkAvailabilityListeners';
import { initTeamInboxListeners } from './store/listeners/teamInboxListeners';
import { initConversationListeners } from './store/listeners/conversationListeners';
import { initFeedbackRequestListeners } from './store/listeners/feedbackRequestListeners';
import { initConversationDirectoryListeners } from './store/listeners/conversationDirectoryListeners';
import { initOrgSettingsListeners } from './store/listeners/orgSettingsListeners';
import { initProjectOrgListeners } from './store/listeners/projectOrgListeners';
import { initOrgProjectWalkListeners } from './store/listeners/orgProjectWalkListeners';
import { initCollabScopeListeners } from './store/listeners/collabScopeListeners';
import { initCollabReplicaListeners } from './store/listeners/collabReplicaListeners';
import { initCollabConversionListeners } from './store/listeners/collabConversionListeners';
import { initNotificationListeners } from './store/listeners/notificationListeners';
import { initExtensionPermissionListeners } from './store/listeners/extensionPermissionListeners';
import { initPanelGutterBadgeListeners } from './store/listeners/panelGutterBadgeListeners';
import { initTerminalRevealListeners } from './store/listeners/terminalRevealListeners';
import { initPermissionListeners } from './store/listeners/permissionListeners';
import { initSoundListeners } from './store/listeners/soundListeners';
import { initStytchAuthListeners } from './store/listeners/stytchAuthListeners';
import { initSyncListeners } from './store/listeners/syncListeners';
import { initRemoteHostListeners } from './store/listeners/remoteHostListeners';
import { DatabaseMaintenanceNotice } from './components/DatabaseMaintenanceNotice';
import { initDbMigrationListeners } from './store/listeners/dbMigrationListeners';
import { initOpenAICodexAuthListeners } from './store/listeners/openAICodexAuthListeners';
import { initThemeListener } from './store/listeners/themeListeners';
import { initWindowMenuListener } from './store/listeners/windowMenuListeners';
import { initProjectAppearanceListener } from './store/listeners/projectAppearanceListeners';
import { initWorkspaceActivationListeners } from './store/listeners/workspaceActivationListeners';
import { initWindowFullScreenListener } from './store/listeners/windowFullScreenListeners';
import { initThemeFallbackListener } from './store/listeners/themeFallbackListeners';
import { initTrackerSyncListeners } from './store/listeners/trackerSyncListeners';
import { installLocalWikiTrackerWriter } from './services/localWikiTrackerWrites';
import { createTrackerItem } from './services/localWikiTrackerRecords';
import { initPullRequestListeners } from './store/listeners/pullRequestListeners';
import { initGithubIssueListeners } from './store/listeners/githubIssueListeners';
import { initReadReceiptListeners } from './store/listeners/readReceiptListeners';
import { initWorktreeListeners } from './store/listeners/worktreeListeners';
import { initBlitzListeners } from './store/listeners/blitzListeners';
import { initUpdateListeners } from './store/listeners/updateListeners';
import { initWalkthroughListeners } from './store/listeners/walkthroughListeners';
import { initWakeupListeners } from './store/listeners/wakeupListener';
import { initDictationListeners } from './store/listeners/dictationListeners';
import { installDictationShortcut } from './dictation/dictationShortcut';
import { getDictationController } from './dictation/dictationController';
import { DictationPendingOverlay } from './dictation/DictationPendingOverlay';
import { TrackerMode } from './components/TrackerMode';
import { PullRequestMode, type PullRequestModeRef } from './components/PullRequestMode';
import { CollabMode, type CollabModeRef } from './components/CollabMode';
import { navigatePagesHistory } from './components/CollabMode/pagesTabNavigation';
import { openAgentEditedPage, openFileAsWikiPage } from './utils/agentEditedPage';
import { openConsoleLinkInWindow } from './utils/openConsoleLink';
import {
  OrgModeHost,
  PROJECT_ORG_MODE_SURFACE_ID,
  TeamManagementApp,
  type OrgModeHostRef,
} from './components/TeamMode';
import { useProjectOrg } from './hooks/useProjectOrg';
import { shouldLeaveOrgMode } from '../shared/orgProjectWalk';
import { TrayPanelApp } from './components/TrayPanel/TrayPanelApp';
import { TerminalBottomPanel } from './components/TerminalBottomPanel';
import { SessionLaunchPopup } from './components/UnifiedAI/SessionLaunchPopup';
import { TrackerQuickCreatePopup } from './components/TrackerQuickCreate/TrackerQuickCreatePopup';
import { ProjectRail } from './components/ProjectRail';
import {
  WindowTopBar,
  type WindowTopBarGitActivity,
  type WindowTopBarGitActivityEntry,
  type WindowTopBarPanelControls,
} from './components/WindowTopBar';
import { resolveCreateAction, type CreateKind } from '../shared/createActions';
import { titleBarCreateMenusAtom } from './store/atoms/titleBarCreate';
import { AccountExpiryBanner } from './components/Accounts/AccountExpiryBanner';
import { organizationDirectoryAtom, personalAccountsAtom } from './store/atoms/settingsDomains';
import {
  activeWorkspacePathAtom,
  multiProjectModeAtom,
  openProjectsAtom,
  addOpenProjectAtom as addOpenProjectAction,
} from './store/atoms/openProjects';
import { registerDocumentLinkPlugin } from './plugins/registerDocumentLinkPlugin';
import { registerTrackerLinkPlugin } from './plugins/registerTrackerLinkPlugin';
import { registerAIChatPlugin } from './plugins/registerAIChatPlugin';
import { registerTrackerPlugin } from './plugins/registerTrackerPlugin';
import { registerSearchReplacePlugin } from './plugins/registerSearchReplacePlugin';
import { registerEmbedFrame } from './components/EmbedFrame';
import { registerCodeExcerptHost } from './plugins/registerCodeExcerptHost';
import { registerTransclusionHost } from './plugins/registerTransclusionHost';
import { registerActionButtonHost } from './plugins/registerActionButtonHost';
import { registerPageKnowledgePlugin } from './plugins/registerPageKnowledgePlugin';
import { registerRunSheetHost } from './plugins/registerRunSheetHost';
import { registerExtensionSystem, setExtensionWorkspacePath } from './plugins/registerExtensionSystem';
import { SettingsView } from './components/Settings/SettingsView';
import type { SettingsCategory } from './components/Settings/SettingsSidebar';
import { loadCustomTrackers } from './services/CustomTrackerLoader';
import { ExtensionHostComponents } from './components/ExtensionHostComponents';
// ClaudeCommandsToast removed - commands now provided via extension-based claude plugins
import { UpdateToast } from './components/UpdateToast';
import { ProjectTrustToast } from './components/ProjectTrustToast';
import { StartupSkeleton } from './components/StartupSkeleton';
import { getTextSelection } from './components/UnifiedAI/TextSelectionIndicator';
import { isClaudeCliTerminalSession } from './components/UnifiedAI/claudeCliInputRouting';
// NOTE: FeedbackIntakeDialog now managed by DialogProvider
import { buildFeedbackInitialDraft, type FeedbackIntakeLaunchOptions } from './components/Feedback';
import OnboardingService from './services/OnboardingService';
import { WalkthroughProvider } from './walkthroughs';
import { TipProvider } from './tips';
import {
  initializePanelRegistry,
  getPanelById,
  PanelContainer,
  togglePanelPane,
  useFullscreenPanelPaneControls,
  electronStorageBackend,
  initializeElectronStorageBackend,
} from './extensions/panels';
import { registerBuiltinCustomEditors } from './components/CustomEditors/registerBuiltinCustomEditors';
import { setStorageBackend, getExtensionEditorAPI } from '@nimbalyst/runtime';
import { store } from '@nimbalyst/runtime/store';
import { leaveHostSessionViewAtom, selectedHostSessionAtom } from './store/atoms/hostSessions';
import { isHostSessionKey } from '../shared/hostSessionKey';
import {
  hasUnsavedWindowChanges,
  listWindowEditorTabs,
  runUnsavedCloseFlow,
  saveDirtyWindowTabs,
} from './utils/windowEditedState';
import { useCloseRequestOnce } from './hooks/useCloseRequestOnce';
import { extensionPanelAIContextAtom } from './store/atoms/extensionPanels';
import { setDiffTreeGroupByDirectoryAtom, setAgentFileScopeModeAtom, hydrateFileGutterCollapsedAtom } from './store/atoms/projectState';
import {
  toggleSessionHistoryCollapsedAtom,
  sessionHistoryCollapsedAtom,
  scrollToMessageAtom,
  initAgentModeLayout,
} from './store/atoms/agentMode';
import {
  aiChatCollapsedAtomFamily,
  sidebarCollapsedAtomFamily,
} from './store/atoms/workspaceLayout';
import { gitStatusAtom } from './store/atoms/gitOperations';
import { activeFileRepoPathAtom, workspaceRepoPathsAtom } from './store/atoms/workspaceRepos';
import { repoLabels } from './utils/workspaceRepos';
import { normalizeGitStatus } from './utils/gitStatus';
import { useGitActivity, type GitActivityEntry } from './hooks/useGitActivity';
import {
  GIT_SHOW_OUTPUT_REQUEST_EVENT,
  type GitShowOutputRequestDetail,
} from '@nimbalyst/extension-sdk/git-operation-log';
import {
  defaultAgentModelAtom,
  developerModeAtom,
  setDeveloperFeatureSettingsAtom,
} from './store/atoms/appSettings';
import { resolveProviderFromModel } from './utils/modelUtils';
import {
  buildSelectedCommitPrompt,
  mapSelectedCommitFiles,
  type SelectedCommitFile,
} from '@nimbalyst/runtime/ui/AgentTranscript/utils/commitPromptBuilder';
import {
  agentInsertPlanReferenceRequestAtom,
  closeActiveTabRequestAtom,
  confirmCloseUnsavedRequestAtom,
  extensionMarketplaceInstallRequestAtom,
  navigationGoBackRequestAtom,
  navigationGoForwardRequestAtom,
  reopenLastClosedTabRequestAtom,
  setContentModeRequestAtom,
  showDiscordInvitationRequestAtom,
  showExtensionProjectIntroDialogRequestAtom,
  showFigmaMcpMigrationRequestAtom,
  showProjectSelectionDialogRequestAtom,
  showSessionImportDialogRequestAtom,
  showTrustToastRequestAtom,
  toggleAIChatPanelRequestAtom,
  toggleExpandedTabRequestAtom,
  trackerQuickCreateRequestAtom,
} from './store/atoms/appCommands';
import {
  initTrackerPanelLayout,
  toggleTrackerSidebarCollapsedAtom,
  trackerModeLayoutAtom,
  trackerSidebarCollapsedAtom,
} from './store/atoms/trackers';
import { prNavigateRequestAtom } from './store/atoms/pullRequests';
import {
  terminalPanelVisibleAtom,
  terminalPanelHeightAtom,
  toggleTerminalPanelAtom,
  closeTerminalPanelAtom,
  openTerminalPanelAtom,
  loadTerminalPanelState,
} from './store/atoms/terminals';

interface TitleBarGitActionState {
  busyAction: 'pull' | 'push' | null;
  feedback: { kind: 'success' | 'error'; message: string } | null;
}
const IDLE_TITLE_BAR_GIT_ACTION: TitleBarGitActionState = { busyAction: null, feedback: null };

logger.ui.info('App.tsx loading');
logger.ui.info('About to import NimbalystEditor');
logger.ui.info('NimbalystEditor imported');

// aiChatBridge has been replaced by editorRegistry - no global setup needed

// Logging configuration - control which categories are logged
const LOG_CONFIG = {
  AUTOSAVE: false,  // Set to true to enable autosave logging
  FILE_SYNC: false,  // File sync operations
  FILE_WATCH: false,  // File watcher events
  WORKSPACE_FILE_SELECT: false,  // Workspace file selection
  HMR: false,  // Hot Module Replacement
  AUTO_SNAPSHOT: false,  // Automatic snapshots
  IPC_LISTENERS: false,  // IPC listener setup (very verbose!)
  AI_CHAT_STATE: false,  // AI Chat state save/load
  THEME: false,  // Theme changes
  FILE_OPS: false,  // File open/save operations
  WORKSPACE_OPS: false,  // Workspace open/close operations
};

// Note: FileTreeItem and ElectronAPI interfaces are defined in electron.d.ts

// Register plugins once at module level
// These provide Electron-specific services to the plugins
let pluginsRegistered = false;
if (!pluginsRegistered) {
  registerDocumentLinkPlugin();
  registerTrackerLinkPlugin();
  registerTrackerPlugin(null); // Load built-in trackers now, custom trackers loaded in AppLayout
  registerAIChatPlugin();
  registerSearchReplacePlugin(); // Search/replace bar in fixed tab header
  registerEmbedFrame(); // Inline embeds of extension editors in markdown docs
  registerTransclusionHost(); // Live read-only sections of other pages
  registerCodeExcerptHost(); // Repo reads and open-at-line for code excerpts
  registerActionButtonHost(); // Start-session and new-item buttons in pages
  registerPageKnowledgePlugin(); // Marks list source, citation jumps, mark author
  registerRunSheetHost(); // Live session state in run sheets; answers are written to the file
  pluginsRegistered = true;
}

export default function App() {
  // if (import.meta.env.DEV) console.log('[App] render');

   // IMPORTANT: This state must be declared before the useEffect that uses it
  // and before any conditional early returns (empty, usage-report, etc.)
  const [extensionsReady, setExtensionsReady] = useState(false);

  // Initialize dialog system (must run early, before any dialogs are opened)
  useEffect(() => {
    initializeDialogs();
    logger.ui.info('[Dialogs] Dialog system initialized');
  }, []);

  // Register custom editors and extensions based on settings
  useEffect(() => {
    // Core editors first and synchronously, so a file type owned by the app
    // (`.canvas`) is claimed even while extension discovery is still running.
    registerBuiltinCustomEditors();

    const registerCustomEditors = async () => {
      try {
        // Set up storage backend for extensions BEFORE loading extensions
        setStorageBackend(electronStorageBackend);
        logger.ui.info('[Extensions] Storage backend initialized');

        // Initialize the extension system (discovers and loads extensions)
        // This MUST complete before any editors are mounted so that extension nodes
        // (like DataModelNode) are published into the runtime extension stores
        // and included in the editor's Lexical extension graph.
        await registerExtensionSystem();
        logger.ui.info('[Extensions] Extension system initialized');

        // Initialize panel registry (syncs panels from loaded extensions)
        initializePanelRegistry();
        logger.ui.info('[Extensions] Panel registry initialized');

        // NOTE: MockupLM is now registered via the extension system (com.nimbalyst.mockuplm)
        // The manifest's customEditors contribution handles registration automatically

        logger.ui.info('[CustomEditors] Custom editors registration complete');
      } catch (error) {
        logger.ui.error('[CustomEditors] Failed to register custom editors:', error);
      } finally {
        // Mark extensions as ready even on error - we don't want to block the app
        setExtensionsReady(true);
      }
    };

    registerCustomEditors();
  }, []);

  // Initialize centralized IPC listeners once at app startup
  useEffect(() => {
    // Multi-project rail state — fire-and-forget so legacy single-project
    // startup is not blocked by IPC. The rail consumers re-render when the
    // atoms hydrate. The start page has no rail: running this there would
    // restore and re-save the rail with no project to own it.
    if (!isEmptyWindow) initOpenProjects();
    initWorkspaceStatePruner();

    // Extension-contributed agent provider ids are registered with
    // ModelIdentifier by initializeExtensionAgentProviderSync() (wired in
    // registerExtensionSystem), which re-syncs on every extension load /
    // re-scan / unload rather than only at startup.

    const cleanupActionPrompts = initActionPromptListeners();
    const cleanupAiCommands = initAiCommandListeners();
    const cleanupAppCommands = initAppCommandListeners();
    const cleanupProviderUsage = initProviderUsageListeners();
    const cleanupPromptSuggestion = initPromptSuggestionListeners();
    const cleanupApiRetry = initApiRetryListeners();
    const cleanupClaudeCliTerminal = initClaudeCliTerminalListeners();
    const cleanupWindowFocus = initWindowFocusListeners();
    const cleanupRailProjects = initRailProjectListeners();
    const cleanupProjectMoves = initProjectMoveListeners();
    const cleanupModelCatalog = initModelCatalogListeners();
    const cleanupFileOpen = initFileOpenListeners();
    const cleanupFileChange = initFileChangeListeners();
    const cleanupAgentBrowserTabs = initAgentBrowserTabListeners();
    const cleanupMcp = initMcpListeners();
    const cleanupMenuCommand = initMenuCommandListeners();
    const cleanupNotification = initNotificationListeners();
    const cleanupExtensionPermission = initExtensionPermissionListeners();
    const cleanupPanelGutterBadges = initPanelGutterBadgeListeners();
    const cleanupTerminalReveal = initTerminalRevealListeners();
    const cleanupPermission = initPermissionListeners();
    const cleanupSound = initSoundListeners();
    const cleanupStytchAuth = initStytchAuthListeners();
    const cleanupSync = initSyncListeners();
    const cleanupRemoteHosts = initRemoteHostListeners();
    const cleanupDbMigration = initDbMigrationListeners();
    const cleanupOpenAICodexAuth = initOpenAICodexAuthListeners();
    const cleanupTheme = initThemeListener();
    const cleanupThemeFallback = initThemeFallbackListener();
    const cleanupTrackerSync = initTrackerSyncListeners();
    const cleanupLocalWikiTrackerWriter = installLocalWikiTrackerWriter();
    const cleanupWorktree = initWorktreeListeners();
    const cleanupPullRequest = initPullRequestListeners();
    const cleanupGithubIssue = initGithubIssueListeners();
    const cleanupReadReceipts = initReadReceiptListeners();
    const cleanupBlitz = initBlitzListeners();
    const cleanupUpdate = initUpdateListeners();
    const cleanupWalkthrough = initWalkthroughListeners();
    const cleanupWakeup = initWakeupListeners();
    const cleanupDictation = initDictationListeners();
    const cleanupDictationShortcut = installDictationShortcut(getDictationController);
    const cleanupNetworkAvailability = initNetworkAvailabilityListeners();
    const cleanupTeamInbox = initTeamInboxListeners();
    const cleanupConversations = initConversationListeners();
    const cleanupFeedbackRequests = initFeedbackRequestListeners();
    const cleanupConversationDirectory = initConversationDirectoryListeners();
    const cleanupOrgSettings = initOrgSettingsListeners();
    const cleanupProjectOrg = initProjectOrgListeners();
    const cleanupOrgProjectWalk = initOrgProjectWalkListeners();
    const cleanupCollabScope = initCollabScopeListeners();
    const cleanupCollabReplicas = initCollabReplicaListeners();
    const cleanupCollabConversion = initCollabConversionListeners();
    const cleanupWindowMenu = initWindowMenuListener();
    const cleanupWindowFullScreen = initWindowFullScreenListener();
    const cleanupProjectAppearance = initProjectAppearanceListener();
    const cleanupWorkspaceActivation = initWorkspaceActivationListeners();
    return () => {
      cleanupProjectAppearance();
      cleanupWorkspaceActivation?.();
      cleanupWindowMenu?.();
      cleanupWindowFullScreen?.();
      cleanupActionPrompts?.();
      cleanupAiCommands?.();
      cleanupAppCommands?.();
      cleanupProviderUsage?.();
      cleanupPromptSuggestion?.();
      cleanupApiRetry?.();
      cleanupClaudeCliTerminal?.();
      cleanupWindowFocus?.();
      cleanupRailProjects?.();
      cleanupProjectMoves?.();
      cleanupModelCatalog?.();
      cleanupFileOpen();
      cleanupFileChange?.();
      cleanupAgentBrowserTabs();
      cleanupMcp?.();
      cleanupMenuCommand?.();
      cleanupNotification?.();
      cleanupExtensionPermission?.();
      cleanupPanelGutterBadges();
      cleanupTerminalReveal();
      cleanupPermission?.();
      cleanupSound?.();
      cleanupStytchAuth?.();
      cleanupSync?.();
      cleanupRemoteHosts();
      cleanupDbMigration?.();
      cleanupOpenAICodexAuth?.();
      cleanupTheme?.();
      cleanupThemeFallback?.();
      cleanupTrackerSync?.();
      cleanupLocalWikiTrackerWriter();
      cleanupWorktree?.();
      cleanupPullRequest?.();
      cleanupGithubIssue?.();
      cleanupReadReceipts?.();
      cleanupBlitz?.();
      cleanupUpdate?.();
      cleanupWalkthrough?.();
      cleanupWakeup?.();
      cleanupDictation();
      cleanupDictationShortcut();
      cleanupNetworkAvailability?.();
      cleanupTeamInbox?.();
      cleanupConversations?.();
      cleanupFeedbackRequests?.();
      cleanupConversationDirectory?.();
      cleanupOrgSettings?.();
      cleanupProjectOrg?.();
      cleanupOrgProjectWalk?.();
      cleanupCollabScope?.();
      cleanupCollabReplicas?.();
      cleanupCollabConversion?.();
    };
  }, []);

  // PostHog for analytics

  // Track user activity for sync presence awareness
  useEffect(() => {
    // Throttle activity reports to max once per second
    let lastReportTime = 0;
    const throttleMs = 1000;

    const reportActivity = () => {
      const now = Date.now();
      if (now - lastReportTime > throttleMs) {
        lastReportTime = now;
        window.electronAPI?.reportUserActivity?.();
      }
    };

    // Track keyboard and mouse activity
    document.addEventListener('keydown', reportActivity);
    document.addEventListener('mousedown', reportActivity);
    document.addEventListener('mousemove', reportActivity);
    document.addEventListener('scroll', reportActivity, true);

    return () => {
      document.removeEventListener('keydown', reportActivity);
      document.removeEventListener('mousedown', reportActivity);
      document.removeEventListener('mousemove', reportActivity);
      document.removeEventListener('scroll', reportActivity, true);
    };
  }, []);

  // Check for special window modes
  const urlParams = new URLSearchParams(window.location.search);
  const windowMode = urlParams.get('mode');

  // Apply theme for ALL window modes (must run before early returns)
  const { theme, setTheme } = useTheme();

  // General confirm dialog
  const confirmDialog = useConfirmDialog();

  // Document context hook needs to be after tabs - will declare after special window modes

  // Handle special window modes
  if (windowMode === 'empty') {
    return <EmptyWindowApp />;
  }

  if (windowMode === 'usage-report') {
    // Set window title for AI Usage Report
    React.useEffect(() => {
      if (window.electronAPI) {
        window.electronAPI.setTitle('AI Usage Report - Nimbalyst');
      }
    }, []);
    return <AIUsageReport onClose={() => window.close()} />;
  }

  if (windowMode === 'year-in-review') {
    React.useEffect(() => {
      if (window.electronAPI) {
        window.electronAPI.setTitle('Year in Review - Nimbalyst');
      }
    }, []);
    return <YearInReview onClose={() => window.close()} />;
  }

  if (windowMode === 'database-browser') {
    // Set window title for Database Browser
    React.useEffect(() => {
      if (window.electronAPI) {
        window.electronAPI.setTitle('Database Browser - Nimbalyst');
      }
    }, []);
    return <DatabaseBrowser />;
  }

  if (windowMode === 'developer-dashboard') {
    React.useEffect(() => {
      if (window.electronAPI) {
        window.electronAPI.setTitle('Developer Dashboard - Nimbalyst');
      }
    }, []);
    return <DeveloperDashboard />;
  }

  // Org management is a dedicated window, not a mode inside the project window
  // (2026-07-17 decision-log correction). TeamManagementApp sets its own title.
  if (windowMode === 'team-management') {
    return <TeamManagementApp />;
  }

  // Menu-bar sessions panel. A frameless tray-anchored window with no title.
  if (windowMode === 'tray-panel') {
    return <TrayPanelApp />;
  }

  // IMPORTANT: These are refs, not state, to prevent re-renders when the active file changes.
  // Window title and other side effects are updated imperatively via editorModeRef.
  const currentFilePathRef = useRef<string | null>(null);
  const currentFileNameRef = useRef<string | null>(null);
  // NOTE: isDirty state removed - TabEditor owns dirty state and calls setDocumentEdited directly
  // NOTE: contentVersion removed - EditorContainer doesn't need version bumping for remounts
  // NOTE: tabStatesRef removed - TabEditor tracks its own dirty state
  const tabsRef = useRef<any>(null);  // Reference to current tabs object for use in intervals only
  const [isInitializing, setIsInitializing] = useState(true);
  // NOTE: extensionsReady state moved to top of component (before early returns)
  const [workspaceMode, setWorkspaceMode] = useState(false);
  const [workspacePath, setWorkspacePath] = useState<string | null>(null);
  const [workspaceName, setWorkspaceName] = useState<string | null>(null);
  // Multi-project rail integration: when the user clicks a different
  // project in the rail, the active-path atom changes. Mirror it into the
  // existing `workspacePath` useState so the rest of the App.tsx tree
  // (which is wired to that state) re-renders for the new project.
  const isMultiProjectMode = useAtomValue(multiProjectModeAtom);
  const railActivePath = useAtomValue(activeWorkspacePathAtom);
  const addOpenProject = useSetAtom(addOpenProjectAction);
  const setRailActivePath = useSetAtom(activeWorkspacePathAtom);
  // NOTE: fileTree, sidebarWidth, isNewFileDialogOpen, newFileDirectory, isHistoryDialogOpen moved to EditorMode
  // NOTE: Navigation dialogs (QuickOpen, SessionQuickOpen, PromptQuickOpen, ProjectQuickOpen) are now managed by DialogProvider
  // NOTE: KeyboardShortcutsDialog, DiscordInvitation, FeedbackIntakeDialog, ApiKeyDialog are now managed by DialogProvider
  // Force show trust toast (when user wants to change permission mode)
  const [forceShowTrustToast, setForceShowTrustToast] = useState(false);
  const [sessionToLoad, setSessionToLoad] = useState<{ sessionId: string; workspacePath?: string } | null>(null);
  // NOTE: diffError and projectSelection are now managed by DialogProvider


  // Claude commands install toast state
  // Commands toast removed - commands now provided via extension-based claude plugins

  // Settings deep link state - now using atoms
  const settingsInitialCategory = useAtomValue(settingsInitialCategoryAtom);
  const settingsInitialScope = useAtomValue(settingsInitialScopeAtom);
  const settingsKey = useAtomValue(settingsKeyAtom);
  const settingsDestination = useAtomValue(settingsDestinationAtom);
  const navigateSettingsInPlace = useSetAtom(navigateSettingsInPlaceAtom);
  const setSettingsInitialCategory = useSetAtom(setSettingsInitialCategoryAtom);
  const setSettingsInitialScope = useSetAtom(setSettingsInitialScopeAtom);
  const setSettingsDestination = useSetAtom(setSettingsDestinationAtom);
  const incrementSettingsKey = useSetAtom(incrementSettingsKeyAtom);
  const clearSettingsNavigation = useSetAtom(clearSettingsNavigationAtom);
  const [marketplaceInstallRequest, setMarketplaceInstallRequest] = useState<{
    extensionId: string;
    requestedAt: string;
    token: number;
  } | null>(null);

  const { activeExtensionPanel, setActiveExtensionPanel, activeExtensionBottomPanel, setActiveExtensionBottomPanel } =
    useExtensionPanels(workspacePath, extensionsReady);

  // Extension panel AI context (synced from PanelContainer when aiSupported panels are active)
  const extensionPanelAIContext = useAtomValue(extensionPanelAIContextAtom);

  // Workspace state hydration setters
  const setDiffTreeGroupByDirectory = useSetAtom(setDiffTreeGroupByDirectoryAtom);
  const setAgentFileScopeMode = useSetAtom(setAgentFileScopeModeAtom);
  const hydrateFileGutterCollapsed = useSetAtom(hydrateFileGutterCollapsedAtom);

  // Check if a fullscreen extension panel is active (hides other content modes)
  const activeFullscreenPanel = activeExtensionPanel ? getPanelById(activeExtensionPanel) : null;
  const isFullscreenPanelActive = activeFullscreenPanel?.placement === 'fullscreen';
  const fullscreenPanelPaneControls = useFullscreenPanelPaneControls(isFullscreenPanelActive ? activeExtensionPanel : null);

  // Window mode - which view is active (files, agent, settings)
  const activeMode = useAtomValue(windowModeAtom);
  const developerMode = useAtomValue(developerModeAtom);
  const personalAccounts = useAtomValue(personalAccountsAtom);
  const organizationDirectory = useAtomValue(organizationDirectoryAtom);
  const setActiveMode = useSetAtom(setWindowModeAtom);
  const toggleAgentCollapsed = useSetAtom(toggleSessionHistoryCollapsedAtom);
  const agentHistoryCollapsed = useAtomValue(sessionHistoryCollapsedAtom);
  const toggleTrackerCollapsed = useSetAtom(toggleTrackerSidebarCollapsedAtom);
  const trackerSidebarCollapsed = useAtomValue(trackerSidebarCollapsedAtom);
  const filesSidebarCollapsed = useAtomValue(sidebarCollapsedAtomFamily(workspacePath || ''));
  const filesAIChatCollapsed = useAtomValue(aiChatCollapsedAtomFamily(workspacePath || ''));
  const toggleAIChatPanelVersion = useAtomValue(toggleAIChatPanelRequestAtom);
  const toggleExpandedTabVersion = useAtomValue(toggleExpandedTabRequestAtom);
  const gitStatus = useAtomValue(gitStatusAtom);
  const setGitStatus = useSetAtom(gitStatusAtom);
  // The title bar's own pull/push, per repository: a pull in one repository
  // must not grey out pull and push for the others.
  const [gitActionByRepo, setGitActionByRepo] = useState<Record<string, TitleBarGitActionState>>({});
  const setGitActionForRepo = useCallback((repoPath: string, update: (current: TitleBarGitActionState) => TitleBarGitActionState) => {
    setGitActionByRepo((current) => ({ ...current, [repoPath]: update(current[repoPath] ?? IDLE_TITLE_BAR_GIT_ACTION) }));
  }, []);

  /**
   * Which repository the title-bar indicator reports on.
   *
   * It follows the active file, so editing a file in an attached folder shows
   * that folder's branch. Picking a repo from the menu pins it until the active
   * file moves to a different repo, which is the point at which the pin has
   * clearly stopped describing what the user is looking at.
   *
   * A single-folder project has exactly one repo, so this is the workspace path
   * and nothing about the indicator changes.
   */
  const workspaceRepoPaths = useAtomValue(workspaceRepoPathsAtom);
  const activeFileRepoPath = useAtomValue(activeFileRepoPathAtom);
  const [pinnedGitRepoPath, setPinnedGitRepoPath] = useState<string | null>(null);
  useEffect(() => {
    setPinnedGitRepoPath(null);
  }, [activeFileRepoPath]);
  const gitRepoPath =
    (pinnedGitRepoPath && workspaceRepoPaths.includes(pinnedGitRepoPath) ? pinnedGitRepoPath : null)
    ?? activeFileRepoPath
    ?? workspacePath;
  const gitActionState = (gitRepoPath && gitActionByRepo[gitRepoPath]) || IDLE_TITLE_BAR_GIT_ACTION;

  // Projection of the main-process Git journal, so the title bar shows commands
  // this window did not start (Git panel, agent sessions) as well as its own --
  // in every repository of the workspace, since the journal is kept per repository.
  const gitActivityRepoPaths = useMemo(
    () => (workspacePath ? [workspacePath, ...workspaceRepoPaths] : workspaceRepoPaths),
    [workspacePath, workspaceRepoPaths],
  );
  const gitActivity = useGitActivity(gitActivityRepoPaths);

  // Branch per repo for the git menu's repository rows. Read on menu open
  // rather than kept live: N repos would otherwise mean N `git status` reads
  // on every status event, for a list that is usually not on screen.
  const [gitBranchByRepo, setGitBranchByRepo] = useState<Record<string, string>>({});
  const loadGitRepoBranches = useCallback(() => {
    if (workspaceRepoPaths.length < 2) return;
    void Promise.all(
      workspaceRepoPaths.map(async (repoPath) => {
        try {
          const result = await window.electronAPI?.invoke('git:status', repoPath);
          return [repoPath, normalizeGitStatus(result)?.branch ?? ''] as const;
        } catch {
          return [repoPath, ''] as const;
        }
      }),
    ).then((entries) => {
      setGitBranchByRepo(Object.fromEntries(entries.filter(([, branch]) => branch)));
    });
  }, [workspaceRepoPaths]);

  const gitReposForTopBar = useMemo(() => {
    if (workspaceRepoPaths.length < 2) return [];
    const labels = repoLabels(workspaceRepoPaths);
    const runningIn = new Set(gitActivity.runningEntries.map((entry) => entry.repoPath));
    return workspaceRepoPaths.map((repoPath) => ({
      path: repoPath,
      label: labels[repoPath] ?? repoPath,
      branch: gitBranchByRepo[repoPath],
      busy: runningIn.has(repoPath) || gitActionByRepo[repoPath]?.busyAction != null,
    }));
  }, [workspaceRepoPaths, gitBranchByRepo, gitActivity, gitActionByRepo]);
  const [agentPanelState, setAgentPanelState] = useState<AgentModePanelState>({
    available: false,
    visible: false,
    mode: 'edited-files',
    modes: [],
    extensionPanels: [],
    filesOnRight: false,
  });
  const [collabPanelState, setCollabPanelState] = useState({
    sidebarCollapsed: false,
    chatCollapsed: false,
  });
  const [prPanelState, setPrPanelState] = useState({
    chatCollapsed: false,
  });
  const updateDeveloperSettings = useSetAtom(setDeveloperFeatureSettingsAtom);
  // Keep a ref for use in callbacks that might have stale closures
  const activeModeStateRef = useRef<ContentMode>(activeMode);
  useEffect(() => {
    activeModeStateRef.current = activeMode;
  }, [activeMode]);

  useEffect(() => {
    setCollabPanelState({ sidebarCollapsed: false, chatCollapsed: false });
    setPrPanelState({ chatCollapsed: false });
    setAgentPanelState({ available: false, visible: false, mode: 'edited-files', modes: [], extensionPanels: [], filesOnRight: false });
    setGitActionByRepo({});
  }, [workspacePath]);

  useEffect(() => {
    let cancelled = false;
    setGitStatus(null);
    if (!gitRepoPath) return () => {
      cancelled = true;
    };

    // Two orderings can regress the displayed counts: a `git:status` response
    // landing after a newer one, and a revisioned snapshot arriving out of
    // order. `generation` settles the first, `appliedRevision` the second.
    let generation = 0;
    let appliedGeneration = 0;
    let appliedRevision = -1;

    const applySnapshot = (status: unknown, revision?: number) => {
      if (cancelled) return;
      if (revision !== undefined) {
        if (revision <= appliedRevision) return;
        appliedRevision = revision;
      }
      appliedGeneration = ++generation;
      setGitStatus(normalizeGitStatus(status));
    };

    const refreshGitStatus = async () => {
      const requested = ++generation;
      try {
        const result = await window.electronAPI?.invoke('git:status', gitRepoPath);
        if (cancelled || requested < appliedGeneration) return;
        appliedGeneration = requested;
        setGitStatus(normalizeGitStatus(result));
      } catch (error) {
        if (!cancelled && requested >= appliedGeneration) {
          appliedGeneration = requested;
          setGitStatus(null);
          console.error('[App] Failed to refresh title-bar git status:', error);
        }
      }
    };

    void refreshGitStatus();
    const unsubscribe = window.electronAPI?.git?.onStatusChanged?.((data) => {
      // Multi-root: a move in a repo the indicator is not showing must not
      // repaint it, and must never have its snapshot applied. Payloads without
      // `repoPath` predate multi-root and only ever concern the one repo.
      const eventRepo = data.repoPath ?? data.workspacePath;
      if (eventRepo !== gitRepoPath) return;
      // Main computes the snapshot when it publishes a revision; the index and
      // ref watchers still send the legacy path-only shape, which needs a read.
      if (data.status) {
        applySnapshot(data.status, data.revision);
        return;
      }
      void refreshGitStatus();
    });

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [setGitStatus, gitRepoPath]);

  useEffect(() => {
    if (activeMode === 'pr-review' && !developerMode) {
      setActiveMode('files');
    }
  }, [activeMode, developerMode, setActiveMode]);

  // Org mode is the project's own organization; the standalone org window keeps
  // its own selection. Resolving it here also gates the gutter item, the
  // shortcut and the mount.
  const { org: projectOrg, loading: projectOrgLoading } = useProjectOrg(workspacePath);

  useEffect(() => {
    if (shouldLeaveOrgMode({ activeMode, projectOrg, projectOrgLoading })) {
      setActiveMode('files');
    }
  }, [activeMode, projectOrg, projectOrgLoading, setActiveMode]);

  const openMarketplaceInstallRequest = useCallback((request: { extensionId: string; requestedAt?: string }) => {
    if (!request.extensionId) return;

    setMarketplaceInstallRequest({
      extensionId: request.extensionId,
      requestedAt: request.requestedAt || new Date().toISOString(),
      token: Date.now(),
    });
    navigateSettingsInPlace({ category: 'marketplace', scope: 'application' });
    setTimeout(() => setActiveMode('settings'), 0);
  }, [navigateSettingsInPlace, setActiveMode]);

  const clearMarketplaceInstallRequest = useCallback((token: number) => {
    setMarketplaceInstallRequest((currentRequest) => {
      if (!currentRequest || currentRequest.token !== token) return currentRequest;
      return null;
    });
  }, []);

  // Unified navigation history (cross-mode back/forward)
  // While Pages is shown, Back and Forward step its active tab instead.
  const goBackInWindow = useSetAtom(goBackAtom);
  const goForwardInWindow = useSetAtom(goForwardAtom);
  const goBack = useCallback(() => { if (!navigatePagesHistory(-1)) goBackInWindow(); }, [goBackInWindow]);
  const goForward = useCallback(() => { if (!navigatePagesHistory(1)) goForwardInWindow(); }, [goForwardInWindow]);

  // First-run completion and platform prompts (Rosetta, migration consent)
  useOnboarding({
    workspacePath,
    workspaceMode,
    isInitializing,
    setActiveMode,
  });

  // Expose test helpers for testing
  useEffect(() => {
    // Always expose in development
    if (import.meta.env.DEV) {
      (window as any).__testHelpers = {
        ...(window as any).__testHelpers,
        setActiveMode: (mode: any) => setActiveMode(mode),
        getActiveMode: () => activeMode,
        // Session list refresh (for E2E tests that create sessions via IPC)
        refreshSessions: () => store.set(refreshSessionListAtom),
        // Shows a session on a remote host in Agent mode, as clicking its row in the session list does.
        openHostSessionView: (sessionKey: string) => {
          if (!isHostSessionKey(sessionKey)) throw new Error('Not a remote host session key.');
          const project = store.get(activeWorkspacePathAtom);
          if (!project) throw new Error('No project is open in this window.');
          store.set(selectedHostSessionAtom(project), sessionKey);
        },
        closeHostSessionView: () => { const project = store.get(activeWorkspacePathAtom); if (project) store.set(selectedHostSessionAtom(project), null); },
        // Inject sessions directly into registry (for E2E tests)
        injectSessions: (sessions: any[]) => {
          const registry = new Map(store.get(sessionRegistryAtom));
          for (const s of sessions) {
            registry.set(s.id, s);
          }
          store.set(sessionRegistryAtom, registry);
        },
        // Settings deep link helpers
        openAgentPermissions: () => {
          // In-place nav clears any stale deep-link destination so it can't
          // override this scope/category (settings review finding).
          navigateSettingsInPlace({ category: 'project-agent-permissions', scope: 'project' });
          setTimeout(() => setActiveMode('settings'), 0);
        },
        openSettings: (category?: any, scope?: 'application' | 'account' | 'project') => {
          navigateSettingsInPlace({ category, scope });
          setTimeout(() => setActiveMode('settings'), 0);
        },
        // Expose DocumentModelRegistry for multi-editor coordination tests
        documentModelRegistry: DocumentModelRegistry,
        // Look up an extension editor's imperative API by file path. Replaces
        // the legacy per-extension window globals (e.g.
        // window.__excalidraw_getEditorAPI) that E2E tests used to poke
        // editors directly.
        getExtensionEditorAPI: (filePath: string) => getExtensionEditorAPI(filePath),
        // Open a file in a real AgentMode workstream editor tab (for multi-editor
        // tests). Creates a real session via IPC, selects it as the active
        // workstream, adds the file to openFilePaths, and switches layoutMode
        // to 'split' so WorkstreamEditorTabs mounts and renders a TabEditor
        // for the file. Returns the sessionId / workstreamId.
        openFileInAgentMode: async (workspacePath: string, filePath: string) => {
          const sessionId = crypto.randomUUID();
          const result = await window.electronAPI.invoke('sessions:create', {
            session: {
              id: sessionId,
              provider: 'claude-code',
              model: 'claude-code:sonnet',
              title: 'Multi-editor Test Session',
            },
            workspaceId: workspacePath,
          });
          if (!result?.success || !result.id) {
            throw new Error('Failed to create test agent session');
          }
          store.set(addSessionFullAtom, {
            id: result.id,
            title: 'Multi-editor Test Session',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            provider: 'claude-code',
            model: 'claude-code:sonnet',
            sessionType: 'session',
            messageCount: 0,
            workspaceId: workspacePath,
            isArchived: false,
            isPinned: false,
            parentSessionId: null,
            worktreeId: null,
            childCount: 0,
            uncommittedCount: 0,
          });
          store.set(setSelectedWorkstreamAtom, {
            workspacePath,
            selection: { type: 'session', id: result.id },
          });
          store.set(addWorkstreamFileAtom, { workstreamId: result.id, filePath });
          store.set(revealWorkstreamEditorAtom, result.id);
          return result.id;
        },
      };
      console.log('[App] Test helpers exposed, DEV mode:', import.meta.env.DEV);
    }
  }, [activeMode]);

  // Terminal bottom panel state (Jotai atoms)
  const terminalPanelVisible = useAtomValue(terminalPanelVisibleAtom);
  const terminalPanelHeight = useAtomValue(terminalPanelHeightAtom);
  const toggleTerminalPanel = useSetAtom(toggleTerminalPanelAtom);
  const closeTerminalPanel = useSetAtom(closeTerminalPanelAtom);
  const openTerminalPanel = useSetAtom(openTerminalPanelAtom);

  // Agent panel plan reference (for launching from plan status)
  const [agentPlanReference, setAgentPlanReference] = useState<string | null>(null);

  // NOTE: Onboarding check and handlers moved to useOnboarding hook

  // Load custom trackers when workspace is available
  useEffect(() => {
    if (workspacePath) {
      loadCustomTrackers(workspacePath);
    }
  }, [workspacePath]);

  // Initialize storage backend for extensions when workspace path changes
  useEffect(() => {
    initializeElectronStorageBackend(workspacePath);
  }, [workspacePath]);

  // Load diff tree state from workspace state
  // NOTE: activeMode is restored by initWindowMode() in the initial load effect
  useEffect(() => {
    if (!workspacePath || !window.electronAPI?.invoke) return;

    window.electronAPI.invoke('workspace:get-state', workspacePath)
      .then(state => {
        // Hydrate diff tree grouping state into Jotai atom
        if (state?.diffTreeGroupByDirectory !== undefined) {
          setDiffTreeGroupByDirectory({ groupByDirectory: state.diffTreeGroupByDirectory, workspacePath });
        }
        // Hydrate agent file scope mode into Jotai atom
        if (state?.agentFileScopeMode !== undefined) {
          setAgentFileScopeMode({ fileScopeMode: state.agentFileScopeMode, workspacePath });
        }
        // Gutter icon visibility is now a GLOBAL preference (see
        // appSettings gutterCustomizationAtom, hydrated at startup); the
        // legacy per-project hiddenGutterButtons is only read by the one-shot
        // migration in main. Do not hydrate it here.
        // Hydrate FileGutter collapsed state per type into Jotai atom
        if (state?.fileGutterCollapsed) {
          hydrateFileGutterCollapsed(state.fileGutterCollapsed);
        }
      })
      .catch(error => {
        console.error('[App] Failed to load workspace state:', error);
      });
  }, [workspacePath, setDiffTreeGroupByDirectory, setAgentFileScopeMode, hydrateFileGutterCollapsed]);

  // Initialize tracker panel state from workspace state
  useEffect(() => {
    if (workspacePath) {
      initTrackerPanelLayout(workspacePath);
    }
  }, [workspacePath]);

  // Load terminal panel state from terminal store into Jotai atoms
  useEffect(() => {
    if (!workspacePath) return;
    void loadTerminalPanelState(workspacePath);
  }, [workspacePath]);


  // Register aiToolService methods on aiChatBridge for runtime to use
  useEffect(() => {
    aiToolService.registerBridgeMethods();
  }, []);

  // Debug: Log computed layout dimensions after render
  useEffect(() => {
    // Use setTimeout to ensure DOM has updated
    const timeout = setTimeout(() => {
      const rootContainer = document.querySelector('[data-layout="root-container"]') as HTMLElement;
      const navGutter = document.querySelector('.navigation-gutter') as HTMLElement;
      const mainColumnContainer = document.querySelector('[data-layout="main-column-container"]') as HTMLElement;
      const topContentRow = document.querySelector('[data-layout="top-content-row"]') as HTMLElement;
      const centerContentWrapper = document.querySelector('[data-layout="center-content-wrapper"]') as HTMLElement;
      const filesModeWrapper = document.querySelector('[data-layout="files-mode-wrapper"]') as HTMLElement;
      const agentModeWrapper = document.querySelector('[data-layout="agent-mode-wrapper"]') as HTMLElement;
      const fileTabsContainer = document.querySelector('.file-tabs-container') as HTMLElement;
      const bottomPanelContainer = document.querySelector('.bottom-panel-container') as HTMLElement;

      const logDimensions = (name: string, el: HTMLElement | null) => {
        if (!el) return { found: false };
        const styles = window.getComputedStyle(el);
        return {
          found: true,
          height: el.clientHeight,
          offsetTop: el.offsetTop,
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          flex: styles.flex,
          overflow: styles.overflow,
          minHeight: styles.minHeight,
          position: styles.position,
          top: styles.top,
          transform: styles.transform,
          margin: styles.margin
        };
      };

      // console.log('[App Layout] === FULL LAYOUT DIMENSIONS ===');
      // console.log('[App Layout] Window height:', window.innerHeight);
      // console.log('[App Layout] Active mode:', activeMode, '| Bottom panel:', bottomPanel);
      // console.log('[App Layout] ---');
      // console.log('[App Layout] root-container:', logDimensions('root', rootContainer));
      // console.log('[App Layout] navigation-gutter:', logDimensions('nav', navGutter));
      // console.log('[App Layout] main-column-container:', logDimensions('main-col', mainColumnContainer));
      // console.log('[App Layout] top-content-row:', logDimensions('top-row', topContentRow));
      // console.log('[App Layout] center-content-wrapper:', logDimensions('center', centerContentWrapper));
      // console.log('[App Layout] files-mode-wrapper:', logDimensions('files-wrapper', filesModeWrapper));
      // console.log('[App Layout] agent-mode-wrapper:', logDimensions('agent-wrapper', agentModeWrapper));
      // console.log('[App Layout] file-tabs-container:', logDimensions('tabs', fileTabsContainer));
      // console.log('[App Layout] bottom-panel-container:', logDimensions('bottom', bottomPanelContainer));

      // Calculate totals
      const topRowHeight = topContentRow?.clientHeight || 0;
      const bottomPanelHeight = bottomPanelContainer?.clientHeight || 0;
      const total = topRowHeight + bottomPanelHeight;
      const mainColHeight = mainColumnContainer?.clientHeight || 0;

      // console.log('[App Layout] ---');
      // console.log('[App Layout] MATH CHECK:');
      // console.log('[App Layout]   top-content-row height:', topRowHeight);
      // console.log('[App Layout]   bottom-panel height:', bottomPanelHeight);
      // console.log('[App Layout]   TOTAL:', total);
      // console.log('[App Layout]   main-column-container height:', mainColHeight);
      // console.log('[App Layout]   DIFFERENCE:', total - mainColHeight, (total === mainColHeight ? '✓ OK' : '✗ MISMATCH!'));
      //
      // // Check viewport positions
      // console.log('[App Layout] ---');
      // console.log('[App Layout] VIEWPORT POSITIONS (getBoundingClientRect):');
      if (fileTabsContainer) {
        const rect = fileTabsContainer.getBoundingClientRect();
        // console.log('[App Layout]   file-tabs-container: top=' + rect.top + ', visible=' + (rect.top >= 0));
      }
      if (topContentRow) {
        const rect = topContentRow.getBoundingClientRect();
        // console.log('[App Layout]   top-content-row: top=' + rect.top + ', visible=' + (rect.top >= 0));
      }
      // console.log('[App Layout] ================================');
    }, 100);

    return () => clearTimeout(timeout);
  }, [activeMode]);

  // NOTE: Tab management moved to EditorMode. App.tsx no longer maintains tabs.
  // Current file info is stored in refs to prevent re-renders.

  // Declare refs needed by hooks below
  const getContentRef = useRef<(() => string) | null>(null);

  // Build document context for AI features - reads from refs, stable object reference
  // Components that need to use this should call getLatestContent() to get current state
  const documentContext = useMemo(() => ({
    get filePath() { return currentFilePathRef.current || ''; },
    fileType: 'markdown' as const,
    content: '', // Don't call getContentRef during render - getLatestContent will be called when needed
    cursorPosition: undefined,
    selection: undefined,
    getLatestContent: () => getContentRef.current?.() || '',
    get textSelection() { return getTextSelection() ?? undefined; },
    get textSelectionTimestamp() { return getTextSelection()?.timestamp ?? undefined; }
  }), []); // Empty deps - never recreates, reads from refs

  // Build extension panel context for AI features (when an aiSupported panel is active)
  // This provides extension-specific context (e.g., database name, schema) to the AI chat
  const extensionPanelDocumentContext = useMemo(() => {
    if (!extensionPanelAIContext) return undefined;
    return {
      filePath: `extension:${extensionPanelAIContext.panelId}`,
      fileType: 'extension-panel' as const,
      content: JSON.stringify(extensionPanelAIContext.context, null, 2),
      cursorPosition: undefined,
      selection: undefined,
      getLatestContent: () => JSON.stringify(extensionPanelAIContext.context, null, 2),
      // Extension-specific metadata
      extensionId: extensionPanelAIContext.extensionId,
      panelId: extensionPanelAIContext.panelId,
      panelTitle: extensionPanelAIContext.panelTitle,
    };
  }, [extensionPanelAIContext]);
  const searchCommandRef = useRef<LexicalCommand<undefined> | null>(null);
  const isInitializedRef = useRef<boolean>(false);
  const chatSidebarRef = useRef<ChatSidebarRef>(null);
  const agentModeRef = useRef<AgentModeRef>(null);
  const editorModeRef = useRef<EditorModeRef>(null);
  const collabModeRef = useRef<CollabModeRef | null>(null);
  const orgModeRef = useRef<OrgModeHostRef | null>(null);
  const pullRequestModeRef = useRef<PullRequestModeRef | null>(null);

  const toggleActiveLeftPane = useCallback(() => {
    if (isFullscreenPanelActive) return void togglePanelPane(activeExtensionPanel!, 'left');
    if (activeMode === 'files') {
      editorModeRef.current?.toggleSidebarCollapsed();
    } else if (activeMode === 'agent') {
      toggleAgentCollapsed();
    } else if (activeMode === 'collab') {
      collabModeRef.current?.toggleSidebarCollapsed();
    } else if (activeMode === 'tracker') {
      toggleTrackerCollapsed();
    } else if (activeMode === 'org') {
      orgModeRef.current?.toggleSidebarCollapsed();
    }
  }, [activeMode, activeExtensionPanel, isFullscreenPanelActive, toggleAgentCollapsed, toggleTrackerCollapsed]);

  const toggleActiveRightPane = useCallback(() => {
    if (isFullscreenPanelActive) return void togglePanelPane(activeExtensionPanel!, 'right');
    if (activeMode === 'files') {
      editorModeRef.current?.toggleAIChatCollapsed();
    } else if (activeMode === 'agent') {
      agentModeRef.current?.toggleRightPanel();
    } else if (activeMode === 'collab') {
      collabModeRef.current?.toggleChatCollapsed();
    } else if (activeMode === 'pr-review') {
      pullRequestModeRef.current?.toggleChatCollapsed();
    }
  }, [activeMode, activeExtensionPanel, isFullscreenPanelActive]);

  // Expand the active tab to fill the window — the menu/shortcut equivalent of
  // double-clicking a tab. Only the modes that own editor tabs implement it.
  const toggleActiveEditorMaximized = useCallback(() => {
    if (isFullscreenPanelActive) return;
    if (activeMode === 'files') {
      editorModeRef.current?.toggleEditorMaximized();
    } else if (activeMode === 'agent') {
      agentModeRef.current?.toggleEditorMaximized();
    } else if (activeMode === 'collab') {
      collabModeRef.current?.toggleEditorMaximized();
    }
  }, [activeMode, isFullscreenPanelActive]);

  // Route the ApplicationMenu command through the same mode-owned pane action
  // used by WindowTopBar. Track the request version so React effect replays
  // cannot toggle the pane twice.
  const handledAIChatToggleVersionRef = useRef(toggleAIChatPanelVersion);
  useEffect(() => {
    if (toggleAIChatPanelVersion === handledAIChatToggleVersionRef.current) return;
    handledAIChatToggleVersionRef.current = toggleAIChatPanelVersion;
    toggleActiveRightPane();
  }, [toggleAIChatPanelVersion, toggleActiveRightPane]);

  const handledExpandedTabVersionRef = useRef(toggleExpandedTabVersion);
  useEffect(() => {
    if (toggleExpandedTabVersion === handledExpandedTabVersionRef.current) return;
    handledExpandedTabVersionRef.current = toggleExpandedTabVersion;
    toggleActiveEditorMaximized();
  }, [toggleExpandedTabVersion, toggleActiveEditorMaximized]);

  const windowTopBarPanelControls = useMemo<WindowTopBarPanelControls | undefined>(() => {
    if (isFullscreenPanelActive) return fullscreenPanelPaneControls;
    if (activeMode === 'files') {
      return {
        left: {
          label: 'Files sidebar',
          collapsed: filesSidebarCollapsed,
          onToggle: toggleActiveLeftPane,
        },
        right: {
          label: 'AI chat',
          collapsed: filesAIChatCollapsed,
          onToggle: toggleActiveRightPane,
        },
      };
    }
    if (activeMode === 'agent') {
      return {
        left: {
          label: 'Session history',
          collapsed: agentHistoryCollapsed,
          onToggle: toggleActiveLeftPane,
        },
        right: agentPanelState.available ? {
          label: 'Agent right panel',
          collapsed: !agentPanelState.visible,
          onToggle: toggleActiveRightPane,
          // No 'Hidden' entry: the split button's toggle half hides the panel,
          // and the selection stays marked while hidden so re-showing restores
          // the last-used mode.
          options: agentRightPanelOptions(
            agentPanelState.modes,
            agentPanelState.mode,
            (mode) => agentModeRef.current?.showRightPanel(mode),
            { filesOnRight: agentPanelState.filesOnRight, extensionPanels: agentPanelState.extensionPanels },
          ),
        } : undefined,
      };
    }
    if (activeMode === 'collab') {
      return {
        left: {
          label: 'Shared documents sidebar',
          collapsed: collabPanelState.sidebarCollapsed,
          onToggle: toggleActiveLeftPane,
        },
        right: {
          label: 'Shared documents chat',
          collapsed: collabPanelState.chatCollapsed,
          onToggle: toggleActiveRightPane,
        },
      };
    }
    if (activeMode === 'tracker') {
      // Tracker Mode has no title-bar right pane; its detail panel is owned by
      // the main view.
      return {
        left: {
          label: 'Tracker sidebar',
          collapsed: trackerSidebarCollapsed,
          onToggle: toggleActiveLeftPane,
        },
      };
    }
    if (activeMode === 'pr-review') {
      // The PR list remains visible; this mode currently exposes only its
      // persisted right-side AI pane through the title-bar controls.
      return {
        right: {
          label: 'Pull request chat',
          collapsed: prPanelState.chatCollapsed,
          onToggle: toggleActiveRightPane,
        },
      };
    }
    return undefined;
  }, [
    activeMode,
    agentHistoryCollapsed,
    agentPanelState,
    collabPanelState,
    filesAIChatCollapsed,
    filesSidebarCollapsed,
    fullscreenPanelPaneControls,
    isFullscreenPanelActive,
    prPanelState,
    toggleActiveLeftPane,
    toggleActiveRightPane,
    trackerSidebarCollapsed,
  ]);

  /**
   * The right end of the title bar. Always present, always a session — the
   * button's value is that it has no exceptions, so there is deliberately no
   * `return undefined` branch here. Each mode routes to whichever surface owns
   * its chat rail; modes with no rail switch to Agent first, which is what
   * "new session" means from a tracker or the org view anyway.
   */
  const windowTopBarNewSessionControl = useMemo(() => {
    // Agent mode is the one place the left control already means "new session",
    // and its menu carries the variants. A second identical button on the right
    // would be pure duplication, so that mode gets one create control, on the
    // left, where the session list it fills lives.
    if (activeMode === 'agent') return undefined;

    const startSession = () => {
      if (isFullscreenPanelActive && activeFullscreenPanel?.aiSupported) {
        void chatSidebarRef.current?.createNewSession();
        return;
      }
      switch (activeMode) {
        case 'files':
          void editorModeRef.current?.createNewChatSession();
          return;
        case 'collab':
          void collabModeRef.current?.createNewChatSession();
          return;
        case 'pr-review':
          void pullRequestModeRef.current?.createNewChatSession();
          return;
        default:
          // Tracker, Organization and Settings have no chat rail of their own.
          setActiveMode('agent');
          setTimeout(() => void agentModeRef.current?.createNewSession(), 0);
      }
    };

    return { label: 'New session', onCreate: startSession, primaryIcon: 'forum' };
  }, [activeFullscreenPanel?.aiSupported, activeMode, isFullscreenPanelActive, setActiveMode]);

  /**
   * The left end of the title bar, sitting over the tree column. What it makes
   * is whatever that tree is made of; `resolveCreateAction` is the single place
   * that decides, shared with the Cmd+N accelerator so the two cannot drift.
   */
  const titleBarCreateMenus = useAtomValue(titleBarCreateMenusAtom);
  const setTrackerQuickCreateRequest = useSetAtom(trackerQuickCreateRequestAtom);

  const runCreateInTree = useCallback((kind: CreateKind, anchor?: HTMLElement | null) => {
    switch (kind) {
      case 'file':
        editorModeRef.current?.createNewFile();
        return;
      case 'sharedDoc':
        collabModeRef.current?.createNewDocument();
        return;
      case 'session':
        void agentModeRef.current?.createNewSession();
        return;
      case 'trackerItem':
        // Bumping the request atom is what the IPC listener for
        // `tracker-quick-create-open` does. Dispatching a window event of that
        // name looks equivalent and is not — that channel is IPC-only.
        setTrackerQuickCreateRequest((value) => value + 1);
    }
  }, []);

  const windowTopBarNewInTreeControl = useMemo(() => {
    const action = resolveCreateAction(activeMode);
    if (!action) return undefined;

    const menu = titleBarCreateMenus[activeMode] ?? null;

    return {
      label: action.label,
      primaryIcon: action.kind === 'session' ? 'forum' : 'description',
      destination: menu?.destination ?? null,
      menuHeading: menu?.heading,
      menuItems: menu?.items,
      menuTestId: menu?.menuTestId,
      primaryTrailing: menu?.primaryTrailing,
      onCreate: (anchor?: HTMLElement | null) =>
        menu?.onPrimary ? menu.onPrimary() : runCreateInTree(action.kind, anchor),
    };
  }, [activeMode, runCreateInTree, titleBarCreateMenus]);

  // Cmd+N for the modes whose noun is neither a local file nor a session. Main
  // resolves the kind with the same function the button uses.
  useEffect(() => {
    if (!window.electronAPI?.onCreateInTree) return undefined;
    return window.electronAPI.onCreateInTree((kind) => runCreateInTree(kind as CreateKind));
  }, [runCreateInTree]);

  const activeModeLabel = useMemo(() => {
    const labels: Record<ContentMode, string> = {
      files: 'Files',
      agent: 'Agent',
      tracker: 'Tracker',
      collab: 'Wiki',
      org: 'Organization',
      'pr-review': 'PR Review',
      settings: 'Settings',
    };
    return labels[activeMode];
  }, [activeMode]);

  /**
   * `busyAction` is now only a re-entrancy guard and a label for the menu the
   * user clicked; the running command itself is shown from the shared activity
   * projection. Notably there is no status re-read here any more -- main
   * publishes a revisioned snapshot when the operation settles, which is what
   * keeps this bar and the Git panel on the same counts. Re-reading here raced
   * that broadcast and could put the older answer on screen.
   */
  const runTitleBarGitAction = useCallback(async (action: 'pull' | 'push') => {
    // The repository is fixed at the click: the result lands on it even when
    // the user has moved the indicator to another repository meanwhile.
    const repoPath = gitRepoPath;
    if (!repoPath || gitActionByRepo[repoPath]?.busyAction) return;
    setGitActionForRepo(repoPath, () => ({ busyAction: action, feedback: null }));
    try {
      const result = await window.electronAPI.invoke(`git:${action}`, repoPath);
      if (!result?.success) {
        throw new Error(result?.error || `Git ${action} failed`);
      }
      setGitActionForRepo(repoPath, () => ({
        busyAction: null,
        feedback: {
          kind: 'success',
          message: action === 'pull' ? 'Pull completed' : 'Push completed',
        },
      }));
    } catch (error) {
      setGitActionForRepo(repoPath, () => ({
        busyAction: null,
        feedback: {
          kind: 'error',
          message: error instanceof Error ? error.message : String(error),
        },
      }));
    }
  }, [gitActionByRepo, gitRepoPath, setGitActionForRepo]);

  const handleOpenGitLog = useCallback((options?: { showOutput?: boolean }) => {
    const panelId = 'com.nimbalyst.git.git-log';
    const panel = getPanelById(panelId);
    if (!panel || panel.placement !== 'bottom') {
      if (gitRepoPath) {
        setGitActionForRepo(gitRepoPath, (current) => ({
          ...current,
          feedback: {
            kind: 'error',
            message: 'Git Log is not available. Enable the Git extension to open it.',
          },
        }));
      }
      return;
    }
    setActiveExtensionBottomPanel(panelId);
    closeTerminalPanel();
    if (options?.showOutput && workspacePath) {
      // Which tab is showing is the panel's own state; ask for Output rather
      // than reaching into the extension bundle to set it.
      window.dispatchEvent(
        new CustomEvent<GitShowOutputRequestDetail>(GIT_SHOW_OUTPUT_REQUEST_EVENT, {
          detail: { workspacePath },
        }),
      );
    }
  }, [closeTerminalPanel, workspacePath, gitRepoPath, setGitActionForRepo]);

  const handleOpenGitActivity = useCallback(() => {
    handleOpenGitLog({ showOutput: true });
  }, [handleOpenGitLog]);

  const gitActivityForTopBar = useMemo<WindowTopBarGitActivity>(() => {
    const labels = workspaceRepoPaths.length > 1 ? repoLabels(workspaceRepoPaths) : null;
    const toIndicatorEntry = (entry: GitActivityEntry): WindowTopBarGitActivityEntry => ({
      id: entry.id,
      command: entry.command,
      source: entry.source ?? 'nimbalyst',
      sessionId: entry.sessionId,
      repoLabel: labels ? labels[entry.repoPath] : undefined,
    });
    return {
      running: gitActivity.runningEntries.map(toIndicatorEntry),
      latest: gitActivity.latestRunningEntry
        ? toIndicatorEntry(gitActivity.latestRunningEntry)
        : null,
    };
  }, [gitActivity, workspaceRepoPaths]);

  const handleOpenGitExtensionSettings = useCallback(() => {
    if (gitRepoPath) setGitActionForRepo(gitRepoPath, (current) => ({ ...current, feedback: null }));
    store.set(openSettingsCommandAtom, {
      category: 'installed-extensions',
      scope: 'application',
      anchor: 'installed-extension-com.nimbalyst.git',
      timestamp: Date.now(),
    });
  }, [gitRepoPath, setGitActionForRepo]);

  const openHistoryForCurrentDocument = useCallback(() => {
    const mode = activeModeStateRef.current;
    const documentPath = resolveHistoryDocumentPath({
      activeMode: mode,
      localDocumentPath: (window as unknown as { __currentDocumentPath?: string | null }).__currentDocumentPath,
      collabDocumentPath: mode === 'collab'
        ? collabModeRef.current?.getActiveDocumentPath() ?? null
        : null,
    });

    if (documentPath) {
      store.set(historyDialogFileAtom, documentPath);
    }
  }, []);

  // NOTE: autoSaveIntervalRef and autoSaveCancellationRef removed - EditorContainer handles autosave now
  const activeSavesRef = useRef<Set<string>>(new Set());
  const lastSavePathRef = useRef<string | null>(null);
  const lastChangeTimeRef = useRef<number>(0);  // Track when content last changed for debouncing
  // NOTE: sidebarRef and isResizingRef moved to EditorMode

  // Window lifecycle hook - handles mount/unmount and beforeunload
  useWindowLifecycle({
    tabsRef,
    getContentRef,
    currentFilePathRef,
  });

  useEffect(() => {
    if (!window.electronAPI?.setDocumentEdited) return;

    const syncWindowEditedState = () => {
      // Every mounted editor set, not only Files mode: an Agent or Pages
      // editor with unsaved edits keeps the window marked edited.
      window.electronAPI?.setDocumentEdited(hasUnsavedWindowChanges());
    };

    syncWindowEditedState();
    const interval = setInterval(syncWindowEditedState, 500);
    return () => clearInterval(interval);
  }, []);

  // NOTE: useHMRStateRestoration removed - no longer needed now that TabEditor
  // manages all editor state and useTabs persists tabs to localStorage. During HMR, tabs will
  // be restored from localStorage and editors recreated from tab content.

  // NOTE: Sidebar width loading moved to EditorMode

  // Expose workspacePath and currentFilePath globally for plugins
  useEffect(() => {
    if (typeof window !== 'undefined') {
      (window as any).workspacePath = workspacePath;
    }
    // Update extension system with workspace path for MCP tool registration
    setExtensionWorkspacePath(workspacePath);
  }, [workspacePath]);

  // NOTE: currentFilePath is now exposed to window via EditorMode's imperative updates
  // The ref is updated when tabs change, and EditorMode handles the window exposure

  // NOTE: Sidebar resize handlers moved to EditorMode


  // Handle new file (legacy - used in single-file mode)
  const handleNew = useCallback(() => {
    // Reset refs for new file
    currentFilePathRef.current = null;
    currentFileNameRef.current = null;

    // Note: In workspace mode, this is handled by EditorMode via 'file-new-in-workspace' event
  }, []);

  // Handle open file - delegate to EditorMode in workspace mode
  const handleOpen = useCallback(async () => {
    if (workspaceMode && editorModeRef.current) {
      await editorModeRef.current.handleOpen();
    } else {
      // TODO: Handle single-file mode if needed
      console.warn('handleOpen called but not in workspace mode');
    }
  }, [workspaceMode]);

  // Handle save as - delegate to EditorMode in workspace mode
  const handleSaveAs = useCallback(async () => {
    if (workspaceMode && editorModeRef.current) {
      await editorModeRef.current.handleSaveAs();
    } else {
      // TODO: Handle single-file mode if needed
      console.warn('handleSaveAs called but not in workspace mode');
    }
  }, [workspaceMode]);

  // Manual save function provided by EditorContainer
  const handleSaveRef = useRef<(() => Promise<void>) | null>(null);

  // Handle close workspace
  const handleCloseWorkspace = useCallback(async () => {
    // NOTE: EditorContainer handles saving dirty files automatically
    // Close the window
    window.close();
  }, []);

  // Handle switch to agent mode - extracted to useCallback to prevent EditorMode re-renders
  const handleSwitchToAgentMode = useCallback((planDocumentPath?: string, sessionId?: string) => {
    console.log('[App] handleSwitchToAgentMode called:', { planDocumentPath, sessionId, workspacePath });
    // Switch to agent mode first
    setActiveMode('agent');

    // Wait for next tick to ensure AgentMode is mounted/visible
    setTimeout(() => {
      if (planDocumentPath) {
        // Create new session with @ file reference to the document
        if (agentModeRef.current?.createNewSession) {
          const relativePath = workspacePath && planDocumentPath.startsWith(workspacePath + '/')
            ? planDocumentPath.slice(workspacePath.length + 1)
            : planDocumentPath;
          console.log('[App] Creating session with draft:', `@${relativePath} `);
          agentModeRef.current.createNewSession(`@${relativePath} `);
        } else {
          console.warn('[App] agentModeRef.current?.createNewSession not available');
        }
      } else if (sessionId && agentModeRef.current) {
        // Load existing session
        console.log('Load session:', sessionId);
        agentModeRef.current.openSessionInTab(sessionId);
      }
    }, 100);
  }, [workspacePath]);

  // Open the feedback intake dialog. Shared by the gutter button, the Help menu,
  // and any future entry points (e.g. error toasts that say "Report this").
  const handleOpenFeedback = useCallback(() => {
    if (!dialogRef.current) return;
    dialogRef.current.open(DIALOG_IDS.FEEDBACK_INTAKE, {
      onLaunch: ({ kind, mayGatherLogs, shouldCreateMockup }: FeedbackIntakeLaunchOptions) => {
        const draft = `${buildFeedbackInitialDraft(kind, {
          mayGatherLogs,
          shouldCreateMockup,
        })}\n`;

        setActiveMode('agent');
        setTimeout(() => {
          agentModeRef.current?.createNewSession?.(draft);
        }, 100);
      },
    });
  }, []);

  // Wrapper for workspace file selection - delegates to EditorMode
  const handleWorkspaceFileSelect = useCallback(async (filePath: string, location?: EditorRevealPosition) => {
    // CRITICAL: If workspacePath is null, something is very wrong
    if (!workspacePath) {
      console.error('[App.handleWorkspaceFileSelect] ERROR: workspacePath is null/undefined! Cannot open file.');
      return;
    }

    // Agent-opened browser tabs (issue #1728) route to the calling agent's own
    // workstream tab strip (when a session id is attached) or open in the
    // background in Files without stealing the user's mode or active tab.
    const agentBrowserTab = parseAgentBrowserTabPath(filePath);
    if (agentBrowserTab) {
      if (agentBrowserTab.agentSessionId) {
        const registry = store.get(sessionRegistryAtom);
        const workstreamId = registry.has(agentBrowserTab.agentSessionId)
          ? sessionTreeRootId(agentBrowserTab.agentSessionId, registry)
          : agentBrowserTab.agentSessionId;
        // Main names the owning workstream and project; this is the fallback.
        await routeAgentBrowserTab(filePath, workstreamId);
        return;
      }
      if (agentBrowserTab.foreground) {
        setActiveMode('files');
      }
      if (editorModeRef.current) {
        await editorModeRef.current.selectFile(filePath, {
          switchToTab: agentBrowserTab.foreground,
        });
      }
      return;
    }

    // Reveal Files even when it was already selected behind an extension panel.
    setActiveMode('files');

    // Delegate to EditorMode
    if (editorModeRef.current) {
      await editorModeRef.current.selectFile(filePath);
    } else {
      console.error('[App.handleWorkspaceFileSelect] editorModeRef.current is null! This should never happen if workspacePath is set.');
      return;
    }

    // Queued rather than applied: the tab may still be mounting. The registry
    // replays it once the editor for this path registers.
    if (location) {
      revealEditorPosition(filePath, location);
    }
  }, [workspacePath, setActiveMode]);

  // A transcript link: a Local wiki page opens in Pages, anything else in Files.
  const handleFileLinkOpen = useCallback(async (filePath: string, location?: EditorRevealPosition) => {
    if (workspacePath && await openFileAsWikiPage(filePath, workspacePath, 'agent_tool')) {
      if (location) revealEditorPosition(filePath, location);
      return;
    }
    await handleWorkspaceFileSelect(filePath, location);
  }, [workspacePath, handleWorkspaceFileSelect]);

  // Configure aiToolService with handleWorkspaceFileSelect
  useEffect(() => {
    aiToolService.setHandleWorkspaceFileSelectFunction(handleWorkspaceFileSelect);
  }, [handleWorkspaceFileSelect]);

  // Expose for E2E tests
  useEffect(() => {
    (window as any).__handleWorkspaceFileSelect = handleWorkspaceFileSelect;
    (window as any).__workspacePath = workspacePath;
    (window as any).__editorRegistry = editorRegistry;
    return () => {
      delete (window as any).__handleWorkspaceFileSelect;
      delete (window as any).__workspacePath;
      delete (window as any).__editorRegistry;
    };
  }, [handleWorkspaceFileSelect, workspacePath]);

  // Subscribe to openFileRequestAtom (breadcrumb clicks from any mode)
  useEffect(() => {
    const unsub = store.sub(openFileRequestAtom, () => {
      const req = store.get(openFileRequestAtom);
      if (req) {
        handleWorkspaceFileSelect(req.path);
        store.set(openFileRequestAtom, null);
      }
    });
    return unsub;
  }, [handleWorkspaceFileSelect]);

  // File opener - delegates to EditorMode in workspace mode
  useEffect(() => {
    const fileOpener = async (filePath: string, content: string, switchToTab: boolean) => {
      if (workspaceMode && editorModeRef.current && switchToTab) {
        await editorModeRef.current.selectFile(filePath);
      }
    };
    editorRegistry.setFileOpener(fileOpener);
  }, [workspaceMode]);

  // Welcome tab - no-op in workspace mode (workspace always shows file tree)
  const openWelcomeTab = useCallback(async () => {
    // No-op: workspace mode doesn't use welcome tabs, always shows file tree
  }, []);

  // Register unified navigation restore callbacks
  // These are called when goBack/goForward restores a navigation entry
  useEffect(() => {
    registerNavigationRestoreCallbacks({
      setMode: (mode) => {
        setActiveMode(mode);
      },
      restoreFiles: (state) => {
        // Switch to files mode and select the tab
        if (editorModeRef.current) {
          editorModeRef.current.selectFile(state.filePath);
        }
      },
      restoreAgent: (state) => {
        // Switch to agent mode and select the session
        if (agentModeRef.current) {
          agentModeRef.current.openSessionInTab(state.workstreamId);
        }
      },
      restoreTracker: (state) => {
        // Restore tracker mode view state
        store.set(trackerModeLayoutAtom, (current) => ({
          ...current,
          selectedType: state.selectedType,
          viewMode: state.viewMode,
        }));
      },
      restoreSettings: (state) => {
        // Restore the selected project too; it may differ from the active one.
        navigateSettingsInPlace({
          category: state.category as any,
          destination: state.scope === 'project' && state.target
            ? { scope: 'project', category: state.category as any, target: state.target }
            : undefined,
          scope: state.scope === 'user' || state.scope === 'organization'
            ? 'application'
            : state.scope === 'personal'
              ? 'account'
              : state.scope,
        });
      },
    });
  }, []);

  // React to openSettingsCommandAtom (used by tips to navigate to settings).
  // anchor: optional data-testid the consumer wants scrolled into view once the
  // selected panel renders. We poll briefly because the panel mounts on a
  // separate React commit and may not be in the DOM on the first frame.
  const openSettingsCommand = useAtomValue(openSettingsCommandAtom);
  const openSettingsCommandProcessedRef = useRef<number | null>(null);
  useEffect(() => {
    if (!openSettingsCommand || openSettingsCommand.timestamp === openSettingsCommandProcessedRef.current) return;
    openSettingsCommandProcessedRef.current = openSettingsCommand.timestamp;

    const destination = openSettingsCommand.destination;
    setSettingsDestination(destination);
    setSettingsInitialCategory(destination?.category ?? openSettingsCommand.category);
    if (destination?.scope ?? openSettingsCommand.scope) {
      setSettingsInitialScope(destination?.scope ?? openSettingsCommand.scope);
    }
    incrementSettingsKey();
    setTimeout(() => setActiveMode('settings'), 0);

    const anchor = openSettingsCommand.anchor;
    if (anchor) {
      let attempts = 0;
      const tryScroll = () => {
        const el = document.querySelector(`[data-testid="${anchor}"]`);
        if (el instanceof HTMLElement) {
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
          return;
        }
        if (attempts++ < 20) setTimeout(tryScroll, 50);
      };
      setTimeout(tryScroll, 50);
    }
  }, [openSettingsCommand, setSettingsDestination, setSettingsInitialCategory, setSettingsInitialScope, incrementSettingsKey]);

  // Custom event dispatched by the runtime-side CodexAuthRequiredWidget. Lives
  // in renderer because the widget cannot reach the renderer's jotai store
  // directly across the package boundary.
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ anchor?: string }>).detail;
      store.set(openSettingsCommandAtom, {
        category: 'openai-codex',
        scope: 'application',
        anchor: detail?.anchor ?? 'codex-auth-section',
        timestamp: Date.now(),
      });
    };
    window.addEventListener('nimbalyst:open-codex-auth-settings', handler);
    return () => window.removeEventListener('nimbalyst:open-codex-auth-settings', handler);
  }, []);

  // React to unified navigation back/forward commands. The IPC subscriptions
  // live in store/listeners/appCommandListeners.ts.
  const navigationGoBackVersion = useAtomValue(navigationGoBackRequestAtom);
  const navigationGoForwardVersion = useAtomValue(navigationGoForwardRequestAtom);
  const navigationGoBackInitialRef = useRef(navigationGoBackVersion);
  const navigationGoForwardInitialRef = useRef(navigationGoForwardVersion);
  useEffect(() => {
    if (navigationGoBackVersion === navigationGoBackInitialRef.current) return;
    console.log('[App] navigation:go-back received, using unified navigation');
    goBack();
  }, [navigationGoBackVersion, goBack]);
  useEffect(() => {
    if (navigationGoForwardVersion === navigationGoForwardInitialRef.current) return;
    console.log('[App] navigation:go-forward received, using unified navigation');
    goForward();
  }, [navigationGoForwardVersion, goForward]);

  // Listen for mouse back/forward button clicks (unified navigation)
  useEffect(() => {
    const handleMouseButton = (event: MouseEvent) => {
      // Mouse button 3 = back, button 4 = forward (side buttons on mice)
      // See: https://developer.mozilla.org/en-US/docs/Web/API/MouseEvent/button
      if (event.button === 3) {
        event.preventDefault();
        event.stopPropagation();
        goBack();
      } else if (event.button === 4) {
        event.preventDefault();
        event.stopPropagation();
        goForward();
      }
    };

    // Use auxclick which is specifically designed for non-primary mouse buttons
    document.addEventListener('auxclick', handleMouseButton);

    return () => {
      document.removeEventListener('auxclick', handleMouseButton);
    };
  }, [goBack, goForward]);

  // React to extension marketplace install requests. The IPC subscription
  // lives in store/listeners/appCommandListeners.ts. On startup, also drain
  // any request the main process queued before the listener was ready.
  const extensionMarketplaceRequest = useAtomValue(extensionMarketplaceInstallRequestAtom);
  useEffect(() => {
    if (!extensionMarketplaceRequest) return;
    openMarketplaceInstallRequest(extensionMarketplaceRequest.request);
  }, [extensionMarketplaceRequest, openMarketplaceInstallRequest]);
  useEffect(() => {
    void window.electronAPI.invoke('extension-marketplace:consume-pending-install-request').then((result) => {
      if (result?.success && result.data?.extensionId) {
        openMarketplaceInstallRequest(result.data);
      }
    }).catch((error) => {
      console.warn('[App] Failed to consume pending marketplace install request:', error);
    });
  }, [openMarketplaceInstallRequest]);

  // React to menu IPC commands. The subscriptions live in
  // store/listeners/appCommandListeners.ts.
  const setContentModeRequest = useAtomValue(setContentModeRequestAtom);
  useEffect(() => {
    if (!setContentModeRequest) return;
    setActiveMode(setContentModeRequest.mode as ContentMode);
  }, [setContentModeRequest]);

  const agentInsertPlanReferenceRequest = useAtomValue(agentInsertPlanReferenceRequestAtom);
  useEffect(() => {
    if (!agentInsertPlanReferenceRequest) return;
    console.log('[App] handleInsertPlanReference called with path:', agentInsertPlanReferenceRequest.planPath);
    setAgentPlanReference(agentInsertPlanReferenceRequest.planPath);
  }, [agentInsertPlanReferenceRequest]);

  const showProjectSelectionDialogRequest = useAtomValue(showProjectSelectionDialogRequestAtom);
  useEffect(() => {
    if (!showProjectSelectionDialogRequest) return;
    const { data } = showProjectSelectionDialogRequest;
    console.log('[App] handleShowProjectSelectionDialog called with data:', data);
    if (!dialogRef.current) return;
    dialogRef.current.open<ProjectSelectionData>(DIALOG_IDS.PROJECT_SELECTION, {
      filePath: data.filePath,
      fileName: data.fileName,
      suggestedWorkspace: data.suggestedWorkspace,
      onSelectProject: async (selectedWorkspacePath) => {
        await window.electronAPI.invoke('project-selected', {
          filePath: data.filePath,
          workspacePath: selectedWorkspacePath
        });
      },
      onCancel: () => {
        window.electronAPI.invoke('project-selection-cancelled', {
          filePath: data.filePath
        });
      }
    });
  }, [showProjectSelectionDialogRequest]);

  // Listen for agent-new-session IPC event (Cmd+N in agent mode)
  useEffect(() => {
    // console.log('[App] Setting up IPC listener for agent-new-session');
    if (!window.electronAPI?.onAgentNewSession) {
      console.log('[App] electronAPI.onAgentNewSession not available');
      return;
    }

    const handleAgentNewSession = () => {
      console.log('[App] Received agent-new-session event');
      if (agentModeRef.current) {
        agentModeRef.current.createNewSession();
      } else {
        console.warn('[App] agentModeRef not available');
      }
    };

    const cleanup = window.electronAPI.onAgentNewSession(handleAgentNewSession);

    return () => {
      // console.log('[App] Cleaning up agent-new-session listener');
      cleanup();
    };
  }, []);

  // React to "show Discord invitation" command. The IPC subscription lives
  // in store/listeners/appCommandListeners.ts.
  const showDiscordInvitationVersion = useAtomValue(showDiscordInvitationRequestAtom);
  const showDiscordInvitationInitialRef = useRef(showDiscordInvitationVersion);
  useEffect(() => {
    if (showDiscordInvitationVersion === showDiscordInvitationInitialRef.current) return;
    console.log('[App] Received show-discord-invitation event');
    if (!dialogRef.current) return;
    dialogRef.current.open(DIALOG_IDS.DISCORD_INVITATION, {
      onDismiss: () => {
        // No additional action needed - dialog will close automatically
      }
    });
  }, [showDiscordInvitationVersion]);

  // NOTE: Windows Claude Code warning and onboarding IPC listeners moved to useOnboarding hook
  // NOTE: show-commands-toast IPC listener removed - commands now via extension-based plugins

  // React to "show trust toast" command (Developer menu). The IPC subscription
  // lives in store/listeners/appCommandListeners.ts.
  const showTrustToastVersion = useAtomValue(showTrustToastRequestAtom);
  const showTrustToastInitialRef = useRef(showTrustToastVersion);
  useEffect(() => {
    if (showTrustToastVersion === showTrustToastInitialRef.current) return;
    setForceShowTrustToast(true);
  }, [showTrustToastVersion]);

  // React to "show session import dialog" command (Developer menu). The IPC
  // subscription lives in store/listeners/appCommandListeners.ts.
  const showSessionImportDialogVersion = useAtomValue(showSessionImportDialogRequestAtom);
  // Fires once per increment, deferred until a workspace is ready. Consuming the
  // version on fire stops the dialog re-opening on every workspace switch (#480);
  // the previous inline effect never updated its ref and depended on
  // workspacePath, so each folder change re-ran it and re-opened the dialog.
  useDialogRequestTrigger(
    showSessionImportDialogVersion,
    Boolean(workspacePath),
    useCallback(() => {
      if (!workspacePath) return;
      dialogRef.current?.open(DIALOG_IDS.SESSION_IMPORT, { workspacePath });
    }, [workspacePath]),
  );

  // React to "show extension project intro dialog" requests. The IPC
  // subscription lives in store/listeners/appCommandListeners.ts. The
  // request carries a requestId we use to send the response back.
  const showExtensionProjectIntroDialogRequest = useAtomValue(showExtensionProjectIntroDialogRequestAtom);
  useEffect(() => {
    if (!showExtensionProjectIntroDialogRequest) return;
    const { requestId } = showExtensionProjectIntroDialogRequest;
    const channel = `extension-project-intro-dialog-response:${requestId}`;

    if (!dialogRef.current) {
      window.electronAPI?.send?.(channel, { action: 'cancel' });
      return;
    }

    dialogRef.current.open<ExtensionProjectIntroData>(DIALOG_IDS.EXTENSION_PROJECT_INTRO, {
      onContinue: () => {
        window.electronAPI?.send?.(channel, { action: 'continue' });
      },
      onDontShowAgain: () => {
        window.electronAPI?.send?.(channel, { action: 'dont-show-again' });
      },
      onCancel: () => {
        window.electronAPI?.send?.(channel, { action: 'cancel' });
      },
    });
  }, [showExtensionProjectIntroDialogRequest]);

  // NOTE: Commands toast check removed - commands now via extension-based plugins

  // Show Figma MCP migration warning toast.
  // Figma restricts OAuth client registration to approved clients, so mcp-remote gets 403.
  // Users need to reconfigure using the PAT-based template instead.
  const showFigmaMcpMigrationToast = useCallback((force = false) => {
    const show = () => {
      errorNotificationService.showWarning(
        'Figma MCP Server Needs Reconfiguration',
        'Your current Figma MCP configuration will not work in Nimbalyst. Figma does not allow OAuth based MCP in certain apps.\n\nTo fix it, open the MCP settings and do the following:\n\n1. Remove the existing OAuth Figma MCP configuration.\n2. Add a new Figma MCP config from the Nimbalyst MCP template.\n3. Add your Personal Access Token to the MCP config.',
        {
          duration: 0,
          action: {
            label: 'Open MCP Settings',
            onClick: () => {
              store.set(openSettingsCommandAtom, { category: 'mcp-servers', timestamp: Date.now() });
            },
          },
        }
      );
    };

    if (force) {
      show();
      return;
    }

    // On startup, only show if user has a broken Figma OAuth config
    window.electronAPI.invoke('mcp-config:read-user').then((config: any) => {
      const servers = config?.mcpServers || {};
      const hasBrokenFigma = Object.values(servers).some((server: any) => {
        const args: string[] = server.args || [];
        const hasInArgs = args.some((arg: string) => arg.includes('mcp.figma.com'));
        const hasInUrl = typeof server.url === 'string' && server.url.includes('mcp.figma.com');
        return hasInArgs || hasInUrl;
      });
      if (hasBrokenFigma) show();
    }).catch(() => {
      // Silently ignore - not critical
    });
  }, []);

  // Check on startup
  useEffect(() => {
    if (!window.electronAPI?.invoke) return;
    showFigmaMcpMigrationToast();
  }, [showFigmaMcpMigrationToast]);

  // React to "show figma mcp migration" command (Developer menu). The IPC
  // subscription lives in store/listeners/appCommandListeners.ts.
  const showFigmaMcpMigrationVersion = useAtomValue(showFigmaMcpMigrationRequestAtom);
  const showFigmaMcpMigrationInitialRef = useRef(showFigmaMcpMigrationVersion);
  useEffect(() => {
    if (showFigmaMcpMigrationVersion === showFigmaMcpMigrationInitialRef.current) return;
    showFigmaMcpMigrationToast(true);
  }, [showFigmaMcpMigrationVersion, showFigmaMcpMigrationToast]);

  // Update window title to reflect the active workspace.
  // The agent-mode early-return that used to live here was a holdover from
  // when AgenticPanel set the title itself; nothing does that today, and
  // the multi-project rail can switch the active workspace while the user
  // is in agent mode, leaving the title bar stuck on the previous
  // project's name.
  useEffect(() => {
    if (!window.electronAPI) return;

    let title = 'Nimbalyst';
    if (workspaceMode && workspaceName) {
      title = `${workspaceName} - Nimbalyst`;
    }

    window.electronAPI.setTitle(title);
  }, [workspaceMode, workspaceName, activeMode]);

  // Keyboard shortcuts (Cmd+E, Cmd+K, Cmd+Y, bottom panel shortcuts, terminal toggle, Cmd+Alt+W)
  useKeyboardShortcuts({
    activeMode,
    workspaceMode,
    setActiveMode,
    activeModeStateRef,
    editorModeRef,
    toggleAgentCollapsed,
    toggleActiveLeftPane,
    openHistoryForCurrentDocument,
    isFullscreenPanelActive,
    exitFullscreenPanel: () => setActiveExtensionPanel(null),
    orgModeAvailable: !!projectOrg,
  });

  // Extension-contributed keybindings (reads from manifests, fires commands via registry)
  useExtensionKeybindings();

  // Listen for extension panel toggle commands (dispatched by ExtensionCommandRegistry)
  useEffect(() => {
    const handleTogglePanel = (e: Event) => {
      const panelId = (e as CustomEvent).detail?.panelId;
      if (typeof panelId === 'string') {
        setActiveExtensionBottomPanel(prev => prev === panelId ? null : panelId);
      }
    };

    window.addEventListener('nimbalyst:toggle-panel', handleTogglePanel);
    return () => window.removeEventListener('nimbalyst:toggle-panel', handleTogglePanel);
  }, []);

  // Listen for terminal:show events (from worktree terminal button)
  useEffect(() => {
    const handleTerminalShow = () => {
      openTerminalPanel();
    };

    window.addEventListener('terminal:show', handleTerminalShow);
    return () => window.removeEventListener('terminal:show', handleTerminalShow);
  }, [openTerminalPanel]);

  // Listen for tracker item navigation events (from TrackerToolWidget in transcript)
  useEffect(() => {
    const handleNavigateTrackerItem = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      const itemId = detail?.itemId;
      if (typeof itemId !== 'string') return;

      // A reference in a page shown in Pages opens the typed page there, like
      // any page link: the current tab, or a new one on Cmd/Ctrl.
      if (activeModeStateRef.current === 'collab' && detail.fromPage && workspacePath) {
        void openAgentEditedPage(`tracker://${itemId}`, workspacePath, { source: 'embedded_document', options: { newTab: Boolean(detail.newTab) } });
        return;
      }

      // Contextual navigation: in Agent Mode with a workstream selected, open
      // the tracker as a workstream resource tab (statefully attached to the
      // workstream) instead of switching the whole window to Tracker Mode.
      const currentMode = activeModeStateRef.current;
      const selection = workspacePath
        ? store.get(selectedWorkstreamAtom(workspacePath))
        : null;
      if (currentMode === 'agent' && selection?.id) {
        setActiveMode('agent');
        // The person asked to see the tracker item: a host session shown in place of the workstream gives way.
        store.set(leaveHostSessionViewAtom, workspacePath!);
        const workstreamId = selection.id;
        const event = new CustomEvent('nimbalyst:workstream-open-tracker', {
          detail: { workstreamId, trackerItemId: itemId }, cancelable: true,
        });
        window.dispatchEvent(event);
        if (!event.defaultPrevented) {
          store.set(addWorkstreamTrackerAtom, { workstreamId, trackerItemId: itemId });
        }
        store.set(revealWorkstreamEditorAtom, workstreamId);
        return;
      }

      // Default: switch to Tracker Mode and select the item.
      setActiveMode('tracker');
      store.set(trackerModeLayoutAtom, (current) => ({
        ...current,
        selectedItemId: itemId,
      }));
    };

    window.addEventListener('nimbalyst:navigate-tracker-item', handleNavigateTrackerItem);
    return () => window.removeEventListener('nimbalyst:navigate-tracker-item', handleNavigateTrackerItem);
  }, [setActiveMode, workspacePath]);

  // Listen for PR navigation events (from tracker detail / session panels) —
  // the PR-view leg of the PR ↔ tracker ↔ session navigation triangle.
  useEffect(() => {
    const handleNavigatePr = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (typeof detail?.remote === 'string' && typeof detail?.prNumber === 'number') {
        setActiveMode('pr-review');
        store.set(prNavigateRequestAtom, {
          remote: detail.remote,
          prNumber: detail.prNumber,
          version: detail.version ?? Date.now(),
        });
      }
    };

    window.addEventListener('nimbalyst:navigate-pr', handleNavigatePr);
    return () => window.removeEventListener('nimbalyst:navigate-pr', handleNavigatePr);
  }, [setActiveMode]);

  // Host hook for converting a legacy inline tracker embed into a real tracked
  // item. The runtime TrackerPlugin (platform-agnostic) calls this to create
  // the canonical item, then replaces the inline node with a reference chip.
  // Mirrors the quick-add creation path in TrackerMainView.
  useEffect(() => {
    if (!workspacePath) {
      delete (window as any).__nimbalystCreateTrackerItem;
      return;
    }
    (window as any).__nimbalystCreateTrackerItem = async (item: {
      type: string;
      title: string;
      status?: string;
      priority?: string;
      description?: string;
      owner?: string;
      tags?: string[];
    }): Promise<{ id: string; issueKey?: string } | null> => {
      try {
        const prefix = (item.type || 'itm').substring(0, 3);
        const id = `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).substring(2, 8)}`;
        // A wiki type's item is a file in the Local wiki; any other stays in the app database.
        const result = await createTrackerItem({
          id,
          type: item.type,
          title: item.title || `New ${item.type}`,
          status: item.status || 'to-do',
          priority: item.priority || 'medium',
          description: item.description,
          owner: item.owner,
          tags: item.tags,
          workspace: workspacePath,
        });
        if (!result.success || !result.item) return null;
        return { id: result.item.id ?? id, issueKey: result.item.issueKey };
      } catch (error) {
        console.error('[App] Convert inline tracker -> create failed:', error);
        return null;
      }
    };
    return () => {
      delete (window as any).__nimbalystCreateTrackerItem;
    };
  }, [workspacePath]);

  // Listen for open-ai-session events from flows that create and focus AI sessions.
  useEffect(() => {
    const handleOpenAiSession = async (event: CustomEvent<{ sessionId: string; workspacePath: string; draftInput?: string }>) => {
      const { sessionId, workspacePath: eventWorkspacePath, draftInput } = event.detail;

      // Set the draft input BEFORE navigating so it's ready when the session mounts
      // This is the canonical pattern for creating sessions with initial prompts
      if (draftInput) {
        store.set(setSessionDraftInputAtom, {
          sessionId,
          draftInput,
          workspacePath: eventWorkspacePath,
          persist: true,
        });
      }

      // A session from another project must open in that project, not under
      // whichever project is active: in another rail project, or with the
      // rail off, in that project's own window.
      if (eventWorkspacePath && eventWorkspacePath !== store.get(activeWorkspacePathAtom)) {
        await openSessionInOwningProject({ sessionId, workspacePath: eventWorkspacePath, sourceLabel: '' });
        return;
      }

      setActiveMode('agent');

      // Open the session using the AgentMode ref
      if (agentModeRef.current) {
        await agentModeRef.current.openSessionInTab(sessionId);
      }
    };

    window.addEventListener('open-ai-session', handleOpenAiSession as unknown as EventListener);
    return () => window.removeEventListener('open-ai-session', handleOpenAiSession as unknown as EventListener);
  }, [setActiveMode]);

  // #1959: the Git panel's branch switcher asks to open the worktree session
  // that already has a branch checked out, instead of switching to it.
  useEffect(() => {
    const handleOpenWorktreeSession = async (event: CustomEvent<{ worktreeId?: string }>) => {
      const worktreeId = event.detail?.worktreeId;
      if (!worktreeId) return;
      try {
        const sessionId = await store.set(openWorktreeSessionActionAtom, worktreeId);
        if (sessionId) setActiveMode('agent');
      } catch (error) {
        console.error('[App] Failed to open worktree session:', error);
      }
    };
    window.addEventListener('nimbalyst:open-worktree-session', handleOpenWorktreeSession as unknown as EventListener);
    return () => window.removeEventListener('nimbalyst:open-worktree-session', handleOpenWorktreeSession as unknown as EventListener);
  }, [setActiveMode]);

  // Receive explicit git-extension selections and seed a new standalone commit session.
  useEffect(() => {
    const handleCommitWithAi = async (event: CustomEvent<{
      workspacePath: string;
      /** The repo the git panel's picker selected, when it sent one. */
      repoPath?: string;
      files: SelectedCommitFile[];
    }>) => {
      const { repoPath: commitRepoPath, files } = event.detail ?? {};
      if (!Array.isArray(files) || files.length === 0) return;

      // The session is created against the active workspace (see
      // createNewSessionActionAtom), so it must be addressed by that path too.
      // The event's `workspacePath` cannot be trusted for this: a git panel
      // scoped to a nested repo reports the repo, and main rejects a session
      // addressed by any path other than the one it was created in.
      const sessionWorkspacePath = store.get(activeWorkspacePathAtom);
      if (!sessionWorkspacePath) return;

      const commitFiles = mapSelectedCommitFiles(files);
      if (commitFiles.length === 0) {
        errorNotificationService.showWarning(
          'Nothing to commit',
          'The selected files cannot be committed (conflicted files are excluded).',
        );
        return;
      }

      try {
        const model = store.get(defaultAgentModelAtom);
        const provider = resolveProviderFromModel(model);
        const sessionId = await dispatchCreateNewSession({
          title: `Commit: ${commitFiles.length} ${commitFiles.length === 1 ? 'file' : 'files'}`,
          mode: 'agent',
          launchSource: 'commit_flow',
        });

        if (!sessionId) {
          throw new Error('Failed to create commit session');
        }

        // The atom selects the session but does not switch modes or open a tab.
        window.dispatchEvent(new CustomEvent('open-ai-session', {
          detail: { sessionId, workspacePath: sessionWorkspacePath },
        }));

        const message = buildSelectedCommitPrompt(commitFiles, commitRepoPath);
        const docContext = {
          filePath: undefined,
          content: undefined,
          fileType: undefined,
          attachments: undefined,
          mode: 'agent',
          inputType: 'user' as const,
        };

        if (isClaudeCliTerminalSession(provider)) {
          await window.electronAPI.invoke('ai:createQueuedPrompt', sessionId, message, [], docContext);
        } else {
          await window.electronAPI.invoke('ai:sendMessage', message, docContext, sessionId, sessionWorkspacePath);
        }
      } catch (error) {
        console.error('[App] Commit with AI failed:', error);
        errorNotificationService.showError(
          'Commit with AI failed',
          error instanceof Error ? error.message : String(error),
        );
      }
    };

    window.addEventListener('nimbalyst:commit-with-ai', handleCommitWithAi as unknown as EventListener);
    return () => window.removeEventListener('nimbalyst:commit-with-ai', handleCommitWithAi as unknown as EventListener);
  }, []);

  // AI chat layout persistence is owned by EditorMode's workspace-keyed atoms.
  // Do not mirror the legacy App-local values here: they are not reset on rail
  // switches and can overwrite the newly active project's persisted layout.

  // Handle QuickOpen file selection - delegates to EditorMode and switches mode if needed
  const handleQuickOpenFileSelect = useCallback(async (filePath: string) => {
    if (workspacePath && await openFileAsWikiPage(filePath, workspacePath, 'quick_open')) return;
    setActiveMode('files');

    // Delegate to EditorMode's file selection handler
    if (editorModeRef.current) {
      await editorModeRef.current.selectFile(filePath);
    }
  }, [workspacePath, setActiveMode]);

  // Handle QuickOpen folder selection - switches to files mode so the file tree is visible
  const handleQuickOpenFolderSelect = useCallback(() => {
    setActiveMode('files');
  }, [setActiveMode]);

  // Handle SessionQuickOpen session selection - switches to agent mode and opens session
  const handleSessionQuickOpenSelect = useCallback(async (sessionId: string) => {
    setActiveMode('agent');

    // Open session in AgentMode (kanban exit is handled globally by
    // onWorkstreamSelectedCallbackAtom in setSelectedWorkstreamAtom)
    if (agentModeRef.current) {
      await agentModeRef.current.openSessionInTab(sessionId);
    }
  }, [setActiveMode]);

  useEffect(() => {
    const open = async (event: Event) => {
      const { call, resultText } = (event as CustomEvent<{ call: McpAppCall; resultText: string | null }>).detail;
      if (!workspacePath) return;
      const before = store.get(selectedWorkstreamAtom(workspacePath));
      if (activeModeStateRef.current !== 'agent' || !before || store.get(selectedActiveSessionIdAtom(before.id)) !== call.sessionId) {
        await handleSessionQuickOpenSelect(call.sessionId);
      }
      const selection = store.get(selectedWorkstreamAtom(workspacePath));
      if (store.get(activeWorkspacePathAtom) !== workspacePath || !selection ||
          store.get(selectedActiveSessionIdAtom(selection.id)) !== call.sessionId) return;
      // The app opens in the local workstream's tabs, so a host session shown in its place gives way.
      store.set(leaveHostSessionViewAtom, workspacePath);
      const serverName = moveMcpAppToTab(call, resultText);
      if (serverName === null) return;
      const workstreamId = selection.id;
      const resource = mcpAppResource(call);
      const openTab = new CustomEvent<McpAppTabOpenDetail>(MCP_APP_TAB_OPEN, {
        detail: { workstreamId, resourceId: resource.resourceId, serverName }, cancelable: true,
      });
      if (window.dispatchEvent(openTab)) store.set(openWorkstreamResourceAtom, { workstreamId, resource });
      store.set(revealWorkstreamEditorAtom, workstreamId);
    };
    window.addEventListener(MCP_APP_TAB_NAVIGATE, open);
    return () => window.removeEventListener(MCP_APP_TAB_NAVIGATE, open);
  }, [handleSessionQuickOpenSelect, workspacePath]);

  // Handle PromptQuickOpen session selection - opens session and scrolls to the selected prompt
  const handlePromptQuickOpenSelect = useCallback(async (sessionId: string, messageTimestamp?: number) => {
    setActiveMode('agent');

    // Set scroll target before opening the session so the transcript picks it up once loaded
    if (messageTimestamp) {
      store.set(scrollToMessageAtom, { sessionId, timestamp: messageTimestamp });
    }

    // Open session in AgentMode
    if (agentModeRef.current) {
      await agentModeRef.current.openSessionInTab(sessionId);
    }
  }, [setActiveMode]);

  // NOTE: handleCreateNewFile and handleRestoreFromHistory moved to EditorMode

  // NOTE: File path sync with backend is now handled imperatively by EditorMode
  // when the active tab changes. See EditorMode's subscription to tabsActions.

  // NOTE: EditorContainer now handles all autosave functionality with per-editor timers
  // Old autosave useEffects removed - see EditorContainer.tsx lines 218-281

  // NOTE: Periodic snapshot functionality moved to EditorContainer

  // NOTE: EditorContainer handles all content loading for tabs
  // This useEffect is no longer needed - removed to avoid conflicts

  // Load initial state on mount
  useEffect(() => {
    const loadInitialState = async () => {
      try {
        // Load window initial state
        if (window.electronAPI?.getInitialState) {
          const initialState = await window.electronAPI.getInitialState();
          if (initialState && initialState.mode === 'workspace') {
            // Set workspace state immediately
            setWorkspaceMode(true);
            setWorkspacePath(initialState.workspacePath ?? null);
            setWorkspaceName(initialState.workspaceName ?? null);
            // NOTE: fileTree loading moved to EditorMode

            // Initialize window mode from workspace state (await to prevent flash of wrong mode)
            if (initialState.workspacePath) {
              await initWindowMode(initialState.workspacePath);
              // Initialize unified navigation history
              await initNavigationHistory(initialState.workspacePath, { setActive: false });

              // Preserve the restored selection if the primary is already
              // present. Adding it again would activate it after these awaits.
              if (!store.get(openProjectsAtom).some(project => project.path === initialState.workspacePath)) {
                addOpenProject({
                  path: initialState.workspacePath,
                  name: initialState.workspaceName ?? initialState.workspacePath,
                  openedAt: Date.now(),
                });
              }
            }
          }
        }
      } catch (error) {
        console.error('[INIT] Failed to load initial state:', error);
      } finally {
        setIsInitializing(false);
      }
    };

    loadInitialState();
  }, [addOpenProject]);

  // Multi-project rail switch: when the rail's active path changes, mirror
  // it into the legacy `workspacePath` useState so the rest of the App
  // tree re-renders for the new project. Only fires when the user
  // explicitly clicks a different project — initial load is handled above.
  useEffect(() => {
    if (!isMultiProjectMode) return;
    if (!railActivePath) return;
    if (railActivePath === workspacePath) return;

    setWorkspacePath(railActivePath);
    setWorkspaceName(railActivePath.split(/[\\/]/).filter(Boolean).pop() ?? railActivePath);

    // `activeSessionIdAtom` is cleared automatically on every flip of
    // `activeWorkspacePathAtom` by the subscriber attached in
    // `initOpenProjects` (`attachWorkspaceSwitchCleanup`). AgentMode's
    // mount effect repopulates the global from the new workspace's
    // `selectedWorkstreamAtom` if it has a selection.

    // Re-init navigation history for the newly visible project.
    initNavigationHistory(railActivePath).catch((err) => {
      console.error('[INIT] Failed to init navigation history on rail switch:', err);
    });
    initWindowMode(railActivePath).catch((err) => {
      console.error('[INIT] Failed to init window mode on rail switch:', err);
    });
    // Pre-warm the agent layout family and session registry for the new
    // path so AgentMode's mount effect isn't the only initializer. Both
    // helpers are idempotent — running them again from AgentMode is safe.
    initAgentModeLayout(railActivePath).catch((err) => {
      console.error('[INIT] Failed to init agent layout on rail switch:', err);
    });
    initSessionList(railActivePath).catch((err) => {
      console.error('[INIT] Failed to init session list on rail switch:', err);
    });
  }, [isMultiProjectMode, railActivePath, workspacePath]);


  // Set up IPC listeners
  // IPC handlers hook - sets up all IPC communication with main process
  useIPCHandlers({
    // Handlers
    handleNew,
    handleOpen,
    handleSave: async () => {
      // Delegate to TabEditor's manual save via TabContent
      if (handleSaveRef.current) {
        await handleSaveRef.current();
      }
    },
    handleSaveAs,
    handleWorkspaceFileSelect,
    openWelcomeTab,
    openFeedback: handleOpenFeedback,
    // State
    activeMode,

    // State setters
    setIsApiKeyDialogOpen: () => {}, // Unused - ApiKeyDialog now managed by DialogProvider
    setWorkspaceMode,
    setWorkspacePath,
    setWorkspaceName,
    setSessionToLoad,
    setIsKeyboardShortcutsDialogOpen: () => {}, // Unused - KeyboardShortcutsDialog now managed by DialogProvider
    setTheme,

    // Refs
    isInitializedRef,
    getContentRef,
    searchCommandRef,
    editorModeRef,
    collabModeRef,
    currentFilePathRef,
    currentFileNameRef,

    // State values
    workspaceMode,
    workspacePath,
    sessionToLoad,

    // Config
    LOG_CONFIG,
  });

  // Handle AI tool createDocument requests
  useEffect(() => {
    const handleCreateDocument = async (event: CustomEvent) => {
      const { correlationId, filePath, initialContent, switchToFile } = event.detail;
      console.log('[AI Tool] createDocument request received:', { correlationId, filePath, switchToFile });

      try {
        if (!window.electronAPI) {
          throw new Error('Electron API not available');
        }

        // Create the document via IPC
        console.log('[AI Tool] Invoking IPC create-document with:', filePath);
        const result = await window.electronAPI.invoke('create-document', filePath, initialContent);
        console.log('[AI Tool] IPC result:', result);

        if (result.success) {
          // Switch to the new file if requested
          if (switchToFile && result.filePath) {
            console.log('[AI Tool] Switching to new file:', result.filePath);
            await handleWorkspaceFileSelect(result.filePath);
          }

          // Send success response
          console.log('[AI Tool] Sending success response');
          window.dispatchEvent(new CustomEvent('aiToolResponse:createDocument', {
            detail: {
              correlationId,
              success: true,
              filePath: result.filePath
            }
          }));
        } else {
          throw new Error(result.error || 'Failed to create document');
        }
      } catch (error) {
        console.error('[AI Tool] Error creating document:', error);
        // Send error response
        window.dispatchEvent(new CustomEvent('aiToolResponse:createDocument', {
          detail: {
            correlationId,
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
          }
        }));
      }
    };

    window.addEventListener('aiToolRequest:createDocument', handleCreateDocument as unknown as EventListener);

    return () => {
      window.removeEventListener('aiToolRequest:createDocument', handleCreateDocument as unknown as EventListener);
    };
  }, [handleWorkspaceFileSelect]);

  logger.ui.info('Rendering App with config:', {
    currentFilePath: currentFilePathRef.current,
    currentFileName: currentFileNameRef.current,
    theme
  });

  logger.ui.info('About to render NimbalystEditor');

  // Debug: expose values for testing (in useEffect to run after state updates)
  // NOTE: These are set imperatively and may not update on every render
  useEffect(() => {
    if (typeof window !== 'undefined') {
      (window as any).__tabPreferencesEnabled__ = true;
      (window as any).__currentFilePath__ = currentFilePathRef.current;
      (window as any).__currentFileName__ = currentFileNameRef.current;
      (window as any).__workspaceMode__ = workspaceMode;
    }
  }, [workspaceMode]); // Only re-run when workspaceMode changes

  // React to "confirm close (unsaved)" command. The IPC subscription lives
  // in store/listeners/appCommandListeners.ts.
  const confirmCloseUnsavedVersion = useAtomValue(confirmCloseUnsavedRequestAtom);
  useCloseRequestOnce(confirmCloseUnsavedVersion, async () => {
    if (!window.electronAPI) return;
    console.log('[WINDOW CLOSE] Has unsaved changes');
    const action = await runUnsavedCloseFlow({
      getTabs: listWindowEditorTabs,
      askUnsaved: async () => {
        const choice = await confirmDialog.choose({
          title: 'Unsaved Changes',
          message: 'Do you want to save the changes you made? Your changes will be lost if you don\'t save them.',
          confirmLabel: 'Save',
          alternateLabel: 'Don\'t Save',
          cancelLabel: 'Cancel',
          destructive: false
        });
        return choice === 'confirm' ? 'save' : choice === 'alternate' ? 'discard' : 'cancel';
      },
      askUnsynced: (status) => confirmDialog.confirm({
        title: 'Unsynced Collaborative Changes',
        message: status === 'replaying'
          ? 'A collaborative document is still replaying local changes to the server. Closing now may delay recovery until you reopen it.'
          : 'A collaborative document has local changes that have not been confirmed by the server yet. Closing now will keep them queued locally, but they will not sync until you reopen the document and reconnect.',
        confirmLabel: 'Close Anyway',
        cancelLabel: 'Keep Editing',
        destructive: true
      }),
      saveDirtyTabs: saveDirtyWindowTabs,
    });
    if (action) window.electronAPI?.send?.(action);
  });

  // React to close-active-tab from the menu. IPC subscription lives in
  // store/listeners/appCommandListeners.ts.
  // Guard against duplicate IPC calls (React StrictMode can cause double-mounting).
  const closeTabInProgressRef = useRef(false);
  const closeActiveTabVersion = useAtomValue(closeActiveTabRequestAtom);
  const closeActiveTabInitialRef = useRef(closeActiveTabVersion);
  useEffect(() => {
    if (closeActiveTabVersion === closeActiveTabInitialRef.current) return;
    if (closeTabInProgressRef.current) {
      console.log('[App] handleCloseActiveTab: ignoring duplicate call');
      return;
    }
    closeTabInProgressRef.current = true;
    setTimeout(() => { closeTabInProgressRef.current = false; }, 100);

    console.log('[App] handleCloseActiveTab IPC received, activeMode:', activeModeStateRef.current);
    if (activeModeStateRef.current === 'agent') {
      console.log('[App] Routing to agentModeRef.closeActiveTab()');
      agentModeRef.current?.closeActiveTab();
    } else if (activeModeStateRef.current === 'files') {
      console.log('[App] Routing to editorModeRef.closeActiveTab()');
      editorModeRef.current?.closeActiveTab();
    } else if (activeModeStateRef.current === 'collab') {
      console.log('[App] Routing to collabModeRef.closeActiveTab()');
      collabModeRef.current?.closeActiveTab();
    }
  }, [closeActiveTabVersion]);

  // React to reopen-last-closed-tab from the menu.
  const reopenLastClosedTabVersion = useAtomValue(reopenLastClosedTabRequestAtom);
  const reopenLastClosedTabInitialRef = useRef(reopenLastClosedTabVersion);
  useEffect(() => {
    if (reopenLastClosedTabVersion === reopenLastClosedTabInitialRef.current) return;
    if (activeModeStateRef.current === 'agent') {
      agentModeRef.current?.reopenLastClosedSession?.();
    } else if (activeModeStateRef.current === 'files') {
      editorModeRef.current?.reopenLastClosedTab?.();
    } else if (activeModeStateRef.current === 'collab') {
      collabModeRef.current?.reopenLastClosedTab?.();
    }
  }, [reopenLastClosedTabVersion]);

  // view-history IPC fires when the user picks Edit > View Local History (Cmd+Y).
  // On macOS, the menu accelerator preempts the renderer keydown event, so the
  // IPC path is the canonical one. Open the global history dialog for whichever
  // document is currently active. Shared Documents resolves its active
  // collab:// URI through CollabMode instead of the filesystem-path global.
  useEffect(() => {
    if (!window.electronAPI?.onViewHistory) return undefined;
    return window.electronAPI.onViewHistory(openHistoryForCurrentDocument);
  }, [openHistoryForCurrentDocument]);

  // Intercept external link clicks and open in default browser
  useEffect(() => {
    const handleClick = (event: MouseEvent) => {
      // Find if we clicked on a link or inside a link
      let target = event.target as HTMLElement | null;
      while (target && target !== document.body) {
        if (target.tagName === 'A') {
          const anchor = target as HTMLAnchorElement;
          const href = anchor.getAttribute('href');

          // `nimbalyst://install/<extensionId>` -- the affordance /planning:nimbalyst-coach
          // uses to recommend an extension. The OS-level deep-link handler
          // already routes this scheme when it arrives from outside the app;
          // a click on the same link *inside* the renderer had no branch here
          // and silently did nothing. Opens Settings > Marketplace at that
          // extension; it never installs on its own.
          const installExtensionId = parseExtensionInstallLink(href);
          if (installExtensionId) {
            event.preventDefault();
            event.stopPropagation();
            openMarketplaceInstallRequest({ extensionId: installExtensionId });
            return;
          }

          if (href?.startsWith('nimbalyst://conversation/')) {
            event.preventDefault();
            event.stopPropagation();
            void window.electronAPI.invoke('deep-link:open-inbox-source', href)
              .then((opened: boolean) => {
                if (!opened) logger.ui.warn('Conversation link could not be opened:', href);
              })
              .catch((error: unknown) => {
                logger.ui.error('Failed to open conversation link:', error);
              });
            return;
          }

          // Check if it's an external link (http:// or https://)
          if (href && (href.startsWith('http://') || href.startsWith('https://'))) {
            event.preventDefault();
            event.stopPropagation();

            // A console link in a page shown in Pages navigates like any page
            // link there (the current tab, or a new one on Cmd/Ctrl).
            if (anchor.closest('.collab-mode .tab-content') && openConsoleLinkInWindow(href, { newTab: event.metaKey || event.ctrlKey })) return;

            // Open in default browser
            window.electronAPI.openExternal(href).catch((error) => {
              logger.ui.error('Failed to open external link:', error);
            });
            return;
          }

          // In-document anchor link: scroll to the matching id inside the
          // active editor scroll container, NOT the whole document. Multiple
          // files can be open; we want the heading inside the same editor.
          if (href && href.startsWith('#') && href.length > 1) {
            let targetId: string;
            try {
              targetId = decodeURIComponent(href.slice(1));
            } catch {
              targetId = href.slice(1);
            }
            const scrollContainer = anchor.closest('.editor-scroller');
            const scope: ParentNode = scrollContainer ?? document;
            const escapedId =
              typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
                ? CSS.escape(targetId)
                : targetId.replace(/([\]"\\().:;'#[])/g, '\\$1');
            const targetElement = scope.querySelector(`#${escapedId}`);
            if (targetElement) {
              event.preventDefault();
              event.stopPropagation();
              targetElement.scrollIntoView({ block: 'start', behavior: 'smooth' });
              return;
            }
          }
          break;
        }
        target = target.parentElement;
      }
    };

    document.addEventListener('click', handleClick, true);

    return () => {
      document.removeEventListener('click', handleClick, true);
    };
    // openMarketplaceInstallRequest is declared here rather than relying on it
    // being incidentally stable -- an empty dep array would freeze the first
    // closure, which is the stale-listener trap in docs/IPC_LISTENERS.md.
  }, [openMarketplaceInstallRequest]);

  // Wait for both initial state and extensions to be ready before rendering editors
  // This ensures extension nodes (like DataModelNode) are published into the runtime extension stores.
  // Extension registration takes seconds on a machine with several extensions,
  // so show placeholder chrome rather than an empty window for that whole time.
  if (isInitializing || !extensionsReady) {
    return <StartupSkeleton workspaceMode={workspaceMode} />;
  }

  return (
    <DialogProvider workspacePath={workspacePath || undefined}>
    <DatabaseMaintenanceNotice />
    {/* Navigation dialog keyboard shortcuts - must be inside DialogProvider */}
    <NavigationDialogKeyboardHandler
      workspaceMode={workspaceMode}
      workspacePath={workspacePath}
      currentFilePath={currentFilePathRef.current}
      onFileSelect={handleQuickOpenFileSelect}
      onFolderSelect={handleQuickOpenFolderSelect}
      onSessionSelect={handleSessionQuickOpenSelect}
      onPromptSelect={handlePromptQuickOpenSelect}
      documentContext={{
        content: getContentRef.current ? getContentRef.current() : '',
        filePath: currentFilePathRef.current || undefined
      }}
    />
    <WalkthroughProvider currentMode={activeMode}>
    <TipProvider currentMode={activeMode} workspacePath={workspacePath || undefined}>
    <div data-layout="root-container" className="h-screen flex flex-col">
      {workspaceMode && (
        <WindowTopBar
          workspaceName={workspaceName || 'Nimbalyst'}
          activeModeLabel={activeModeLabel}
          gitStatus={gitStatus}
          gitActions={{
            onPull: () => {
              void runTitleBarGitAction('pull');
            },
            onPush: () => {
              void runTitleBarGitAction('push');
            },
            onOpenLog: () => handleOpenGitLog(),
            onOpenActivity: handleOpenGitActivity,
            onOpenExtensionSettings: handleOpenGitExtensionSettings,
            repos: gitReposForTopBar,
            activeRepoPath: gitRepoPath,
            onSelectRepo: setPinnedGitRepoPath,
            onMenuOpen: loadGitRepoBranches,
            gitLogAvailable:
              getPanelById('com.nimbalyst.git.git-log')?.placement === 'bottom',
            busyAction: gitActionState.busyAction,
            activity: gitActivityForTopBar,
            feedback: gitActionState.feedback,
          }}
          panelControls={windowTopBarPanelControls}
          newSessionControl={windowTopBarNewSessionControl}
          newInTreeControl={windowTopBarNewInTreeControl}
        />
      )}
      <div data-layout="workspace-row" className="flex flex-row flex-1 min-h-0">
      {/* Far-left: project rail (Discord-style) — visible only when
          multi-project mode is enabled in settings. */}
      <ProjectRail />
      {/* Left: Navigation Gutter - full height */}
      <NavigationGutter
        contentMode={activeMode}
        onContentModeChange={setActiveMode}
        onOpenHistory={() => {
          // Switch to agent mode instead of opening old session manager
          setActiveMode('agent');
        }}
        onToggleTerminalPanel={() => {
          toggleTerminalPanel();
          if (!terminalPanelVisible) {
            setActiveExtensionBottomPanel(null); // Close extension bottom panel when opening terminal
          }
        }}
        terminalPanelVisible={terminalPanelVisible}
        workspacePath={workspacePath}
        onOpenSettings={() => {
          setActiveMode('settings');
        }}
        onNavigateSettings={(scope, category) => {
          // In-place nav clears any stale deep-link destination so it can't
          // override this scope/category (settings review finding).
          navigateSettingsInPlace({ category, scope });
          setTimeout(() => setActiveMode('settings'), 0);
        }}
        onOpenPermissions={() => {
          // Deep link to agent permissions settings
          navigateSettingsInPlace({ category: 'project-agent-permissions', scope: 'project' });
          setTimeout(() => setActiveMode('settings'), 0);
        }}
        onOpenFeedback={handleOpenFeedback}
        onChangeTrustMode={() => {
          // Show the trust toast so user can pick a new mode
          setForceShowTrustToast(true);
        }}
        activeExtensionPanel={activeExtensionPanel}
        onExtensionPanelChange={setActiveExtensionPanel}
        activeExtensionBottomPanel={activeExtensionBottomPanel}
        onExtensionBottomPanelChange={(panelId) => {
          setActiveExtensionBottomPanel(panelId);
          if (panelId) {
            // Close other bottom panels for mutual exclusivity
            closeTerminalPanel();
          }
        }}
        onToggleFilesCollapsed={() => {
          editorModeRef.current?.toggleSidebarCollapsed();
        }}
        onToggleAgentCollapsed={() => {
          toggleAgentCollapsed();
        }}
        onToggleCollabCollapsed={() => {
          collabModeRef.current?.toggleSidebarCollapsed();
        }}
        onToggleTrackerCollapsed={() => {
          toggleTrackerCollapsed();
        }}
        onToggleOrgCollapsed={() => {
          orgModeRef.current?.toggleSidebarCollapsed();
        }}
      />

      {/* Right: Main content area + Bottom Panel */}
      <div data-layout="main-column-container" className="flex-1 flex flex-col overflow-hidden">
        <AccountExpiryBanner
          accounts={personalAccounts}
          organizations={organizationDirectory}
          onReconnect={(account) => dialogRef.current?.open(DIALOG_IDS.ACCOUNT_LOGIN, { mode: 'reauth', account })}
        />
        {/* Top: Main content (sidebar + editor/agent + AI chat) */}
        <div data-layout="top-content-row" className="flex-1 flex flex-row min-h-0">
          {/* Center: Editor/Agent/Settings area */}
          <div data-layout="center-content-wrapper" className="flex-1 flex flex-col overflow-hidden min-h-0">
            {/* Files Mode - always mounted, visibility controlled by display */}
            <div
              data-layout="files-mode-wrapper"
              className={`flex-1 flex-row overflow-hidden min-h-0 ${
                activeMode === 'files' && !isFullscreenPanelActive ? 'flex' : 'hidden'
              }`}
            >
              {/* Extension Sidebar Panel (when active) */}
              {activeExtensionPanel && (() => {
                const panel = getPanelById(activeExtensionPanel);
                if (panel && panel.placement === 'sidebar' && workspacePath) {
                  return (
                    <div
                      data-layout="extension-panel-sidebar"
                      className="w-[280px] min-w-[200px] max-w-[400px] flex flex-col border-r border-nim overflow-hidden"
                    >
                      <PanelContainer
                        panel={panel}
                        workspacePath={workspacePath}
                        onOpenFile={handleWorkspaceFileSelect}
                        onOpenPanel={(panelId) => setActiveExtensionPanel(panelId)}
                        onClose={() => setActiveExtensionPanel(null)}
                      />
                    </div>
                  );
                }
                return null;
              })()}

              {/* Main content (file tree + editor) */}
              {workspacePath ? (
                <TabsProvider
                  workspacePath={workspacePath}
                >
                  <EditorMode
                    ref={editorModeRef}
                    workspacePath={workspacePath}
                    workspaceName={workspaceName}
                    theme={theme}
                    isActive={activeMode === 'files'}
                    onModeChange={setActiveMode as (mode: string) => void}
                    onGetContentReady={(getContentFn) => {
                      getContentRef.current = getContentFn;
                    }}
                    onCloseWorkspace={handleCloseWorkspace}
                    onOpenQuickSearch={() => {
                      if (dialogRef.current && workspacePath) {
                        dialogRef.current.open(DIALOG_IDS.UNIFIED_QUICK_OPEN, {
                          workspacePath,
                          currentFilePath: currentFilePathRef.current,
                          initialTab: 'files',
                          onFileSelect: handleQuickOpenFileSelect,
                          onFolderSelect: handleQuickOpenFolderSelect,
                          onSessionSelect: handleSessionQuickOpenSelect,
                          onPromptSelect: handlePromptQuickOpenSelect,
                        });
                      }
                    }}
                    onSwitchToAgentMode={handleSwitchToAgentMode}
                  />
                </TabsProvider>
              ) : (
                <WorkspaceWelcome
                  workspaceName="Open a workspace to get started"
                  hasWorkspace={false}
                />
              )}
            </div>

            {/* Agent Mode - always mounted, visibility controlled by display */}
            <div
              data-layout="agent-mode-wrapper"
              className={`flex-1 flex-col overflow-hidden min-h-0 ${
                activeMode === 'agent' && !isFullscreenPanelActive ? 'flex' : 'hidden'
              }`}
            >
              {workspacePath ? (
                <AgentMode
                  ref={agentModeRef}
                  workspacePath={workspacePath}
                  workspaceName={workspaceName || ''}
                  isActive={activeMode === 'agent'}
                  onFileOpen={handleWorkspaceFileSelect}
                  onOpenQuickSearch={() => {
                    if (dialogRef.current && workspacePath) {
                      dialogRef.current.open(DIALOG_IDS.UNIFIED_QUICK_OPEN, {
                        workspacePath,
                        currentFilePath: currentFilePathRef.current,
                        initialTab: 'sessions',
                        onFileSelect: handleQuickOpenFileSelect,
                        onFolderSelect: handleQuickOpenFolderSelect,
                        onSessionSelect: handleSessionQuickOpenSelect,
                        onPromptSelect: handlePromptQuickOpenSelect,
                      });
                    }
                  }}
                  onSwitchToAgentMode={handleSwitchToAgentMode}
                  onPanelStateChange={setAgentPanelState}
                />
              ) : (
                <div className="flex-1 flex items-center justify-center text-nim-muted">
                  <div className="text-center">
                    <p>Agent mode requires a workspace</p>
                    <p className="mt-2 text-sm">Open a workspace to use agent features</p>
                  </div>
                </div>
              )}
            </div>

            {/* Tracker Mode - always mounted, visibility controlled by display */}
            <div
              data-layout="tracker-mode-wrapper"
              className={`flex-1 flex-col overflow-hidden min-h-0 ${
                activeMode === 'tracker' && !isFullscreenPanelActive ? 'flex' : 'hidden'
              }`}
            >
              {/* Activity defers hidden-tree updates to background priority and
                  unmounts effects while hidden; React state and DOM (scroll,
                  selection) are preserved. The wrapper div's hidden class still
                  controls layout. */}
              <Activity mode={activeMode === 'tracker' && !isFullscreenPanelActive ? 'visible' : 'hidden'}>
                {workspacePath && (
                  <TrackerMode
                    workspacePath={workspacePath}
                    workspaceName={workspaceName || ''}
                    isActive={activeMode === 'tracker'}
                    onSwitchToFilesMode={() => setActiveMode('files')}
                  />
                )}
              </Activity>
            </div>

            {/* PR Review Mode - always mounted, visibility controlled by display */}
            <div
              data-layout="pr-review-mode-wrapper"
              className={`flex-1 flex-col overflow-hidden min-h-0 ${
                activeMode === 'pr-review' && developerMode && !isFullscreenPanelActive
                  ? 'flex'
                  : 'hidden'
              }`}
            >
              <Activity
                mode={activeMode === 'pr-review' && developerMode && !isFullscreenPanelActive ? 'visible' : 'hidden'}
              >
                {workspacePath && developerMode && (
                  <PullRequestMode
                    ref={pullRequestModeRef}
                    workspacePath={workspacePath}
                    workspaceName={workspaceName || ''}
                    isActive={activeMode === 'pr-review'}
                    onFileOpen={handleWorkspaceFileSelect}
                    onPanelStateChange={setPrPanelState}
                  />
                )}
              </Activity>
            </div>

            {/* Collab Mode - always mounted, visibility controlled by display */}
            <div
              data-layout="collab-mode-wrapper"
              className={`flex-1 flex-col overflow-hidden min-h-0 ${
                activeMode === 'collab' && !isFullscreenPanelActive ? 'flex' : 'hidden'
              }`}
            >
              {workspacePath && (
                <CollabMode
                  ref={collabModeRef}
                  workspacePath={workspacePath}
                  isActive={activeMode === 'collab'}
                  onFileOpen={handleFileLinkOpen}
                  onPanelStateChange={setCollabPanelState}
                />
              )}
            </div>

            {/* Org Mode - the project's organization inbox, rooms and DMs */}
            <div
              data-layout="org-mode-wrapper"
              className={`flex-1 flex-col overflow-hidden min-h-0 ${
                activeMode === 'org' && !isFullscreenPanelActive ? 'flex' : 'hidden'
              }`}
            >
              {/* Activity: the surface holds a live room view and an inbox list,
                  so hidden updates belong at background priority. */}
              <Activity mode={activeMode === 'org' && !isFullscreenPanelActive ? 'visible' : 'hidden'}>
                {projectOrg && (
                  <OrgModeHost
                    ref={orgModeRef}
                    orgId={projectOrg.orgId}
                    workspacePath={workspacePath || undefined}
                    // Distinct from the standalone window's surface id, so the
                    // two surfaces cannot navigate each other.
                    surfaceId={PROJECT_ORG_MODE_SURFACE_ID}
                    chrome="mode"
                    isActive={activeMode === 'org'}
                  />
                )}
              </Activity>
            </div>

            {/* Extension Fullscreen Panel Mode */}
            {activeExtensionPanel && (() => {
              const panel = getPanelById(activeExtensionPanel);
              if (panel && panel.placement === 'fullscreen' && workspacePath) {
                return (
                  <div
                    data-layout="extension-panel-fullscreen"
                    className="flex-1 flex flex-row overflow-hidden min-h-0"
                  >
                    {/* Extension panel content */}
                    <div className="flex-1 flex flex-col overflow-hidden min-h-0">
                      <PanelContainer
                        panel={panel}
                        workspacePath={workspacePath}
                        onOpenFile={handleWorkspaceFileSelect}
                        onOpenPanel={(panelId) => setActiveExtensionPanel(panelId)}
                        onClose={() => setActiveExtensionPanel(null)}
                      />
                    </div>
                    {/* AI Chat Panel (for aiSupported panels) */}
                    {panel.aiSupported && (
                      <div
                        data-layout="extension-ai-chat"
                        className="w-[400px] min-w-[320px] max-w-[600px] flex flex-col border-l border-nim overflow-hidden"
                      >
                        <ChatSidebar
                          ref={chatSidebarRef}
                          workspacePath={workspacePath}
                          documentContext={extensionPanelDocumentContext}
                          onFileOpen={handleFileLinkOpen}
                        />
                      </div>
                    )}
                  </div>
                );
              }
              return null;
            })()}

            {/* Settings Mode - conditionally rendered for now */}
            {activeMode === 'settings' && !isFullscreenPanelActive && (
              <div className="flex-1 flex flex-col overflow-hidden min-h-0">
                <SettingsView
                  key={settingsKey}
                  workspacePath={workspacePath}
                  workspaceName={workspaceName}
                  initialCategory={settingsInitialCategory}
                  initialScope={settingsInitialScope}
                  initialDestination={settingsDestination}
                  marketplaceInstallRequest={marketplaceInstallRequest}
                  onMarketplaceInstallRequestHandled={clearMarketplaceInstallRequest}
                  onClose={() => {
                    setActiveMode('files');
                    // Clear initial settings state so next open uses defaults
                    clearSettingsNavigation();
                  }}
                />
              </div>
            )}
          </div>
        </div>

        {/* Bottom: Terminal Bottom Panel - spans width after nav gutter */}
        {workspacePath && (
          <TerminalBottomPanel
            workspacePath={workspacePath}
          />
        )}

        {/* Bottom: Extension Bottom Panel - spans width after nav gutter */}
        {activeExtensionBottomPanel && workspacePath && (() => {
          const panel = getPanelById(activeExtensionBottomPanel);
          if (panel && panel.placement === 'bottom') {
            return (
              <div
                className="bottom-panel-container overflow-hidden"
              >
                <PanelContainer
                  panel={panel}
                  workspacePath={workspacePath}
                  onOpenFile={handleWorkspaceFileSelect}
                  onOpenPanel={(panelId) => setActiveExtensionPanel(panelId)}
                  onClose={() => setActiveExtensionBottomPanel(null)}
                />
              </div>
            );
          }
          return null;
        })()}
      </div>
      </div>

      {/* Navigation dialogs (QuickOpen, SessionQuickOpen, PromptQuickOpen, ProjectQuickOpen) */}
      {/* are now managed by DialogProvider and rendered automatically */}

      {/* KeyboardShortcutsDialog, ApiKeyDialog, ProjectSelectionDialog, ErrorDialog are now managed by DialogProvider */}
      <GlobalHistoryDialog theme={theme === 'auto' ? 'dark' : theme} workspacePath={workspacePath || undefined} />
      <SessionLaunchPopup workspacePath={workspacePath} />
      <TrackerQuickCreatePopup workspacePath={workspacePath} />
      <ConfirmDialog
        isOpen={confirmDialog.isOpen}
        title={confirmDialog.options.title}
        message={confirmDialog.options.message}
        confirmLabel={confirmDialog.options.confirmLabel}
        cancelLabel={confirmDialog.options.cancelLabel}
        alternateLabel={confirmDialog.options.alternateLabel}
        destructive={confirmDialog.options.destructive}
        onConfirm={confirmDialog.handleConfirm}
        onCancel={confirmDialog.handleCancel}
        onAlternate={confirmDialog.handleAlternate}
      />
      {/* DiscordInvitation is now managed by DialogProvider */}
      {/* ClaudeCommandsToast removed - commands now via extension-based plugins */}
      <ErrorToastContainer />
      <DictationPendingOverlay />
      <ExtensionHostComponents />
      <ExtensionPermissionPrompt />
      <UpdateToast />
      {/* Development builds only: a remote host session opened through __testHelpers. */}
      <ProjectTrustToast
        workspacePath={workspacePath}
        onOpenSettings={() => {
          navigateSettingsInPlace({ category: 'project-agent-permissions', scope: 'project' });
          setTimeout(() => setActiveMode('settings'), 0);
        }}
        forceShow={forceShowTrustToast}
        onDismiss={() => setForceShowTrustToast(false)}
      />
      {/* FeedbackIntakeDialog is now managed by DialogProvider */}
    </div>
    </TipProvider>
    </WalkthroughProvider>
    </DialogProvider>
  );
}
