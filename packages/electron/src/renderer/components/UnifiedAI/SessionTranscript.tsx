import { track } from '../../analytics/track';
import { RemoteSessionTranscript } from './RemoteSessionTranscript';
import { HostSessionTranscript } from './HostSessionTranscript';
import { isHostSessionKey } from '../../../shared/hostSessionKey';
/**
 * SessionTranscript - Encapsulated transcript + input for a single session
 *
 * This component is designed to be swapped in/out based on which session tab is active.
 * It manages all session-specific state via Jotai atoms:
 * - Draft input text
 * - Draft attachments
 * - Queued prompts
 * - Todos
 *
 * It does NOT manage:
 * - Layout (sidebar, editor area)
 * - Session switching/tabs
 * - File edits aggregation (parent handles this)
 */

import React, { useCallback, useRef, useImperativeHandle, forwardRef, useEffect, useState, useMemo } from 'react';
import { effortDefaultsAfterChange, getPinnedEffortForModel, resolveDefaultEffortForModel, resolveSessionEffortLevel, sessionEffortChange } from '@nimbalyst/runtime/ai/server/effortLevels';
import { useModelEffortLevelsVersion } from '../../hooks/useModelEffortLevelsVersion';
import { useAtom, useSetAtom, useAtomValue } from 'jotai';
import { store, registerInteractiveWidgetHost, unregisterInteractiveWidgetHost } from '@nimbalyst/runtime/store';
import type { SessionData, ChatAttachment, TranscriptViewMessage } from '@nimbalyst/runtime/ai/server/types';
import type { ExitPlanModeDeferral } from '@nimbalyst/runtime/ai/exitPlanModeDeferral';
import { agentCapabilitiesForProviderType } from '@nimbalyst/runtime/ai/server/agentCapabilities';
import type { ToolCallDiffLoadResult } from '@nimbalyst/runtime/ai/server/transcript';
import { AgentTranscriptPanel } from '@nimbalyst/runtime/ui/AgentTranscript/components/AgentTranscriptPanel';
import { McpAppToolCardContext } from '@nimbalyst/runtime/ui/AgentTranscript/contributions/McpAppToolCardContext';
import { McpAppCard } from '../McpApps/McpAppCard';
import type { TranscriptFileLocation } from '@nimbalyst/runtime/ui/AgentTranscript/components/MarkdownRenderer';
import { ClaudeCliTerminalStrip } from './ClaudeCliTerminalStrip';
import { ClaudeCliNotInstalledNotice } from './ClaudeCliNotInstalledNotice';
import { AskedByProjectNotice } from './AskedByProjectNotice';
import { AgyRequiredNotice } from './AgyRequiredNotice';
import type { HunkSelection, InteractiveWidgetHost, PermissionScope } from '@nimbalyst/runtime/ui/AgentTranscript/components/CustomToolWidgets/InteractiveWidgetHost';
import { throwUnlessAnswerAccepted } from '@nimbalyst/runtime/ui/AgentTranscript/components/CustomToolWidgets/InteractiveWidgetHost';
import type { TodoItem } from '@nimbalyst/runtime/ui/AgentTranscript/types';
import { isToolLikeMessage } from '@nimbalyst/runtime/ui/AgentTranscript/utils/messageTypeHelpers';
import type { AIInputRef } from './AIInput';
import { SessionAIInput } from './SessionAIInput';
import { PromptQueueList } from './PromptQueueList';
import { TranscriptEmbeddedFileCard } from './TranscriptEmbeddedFileCard';
import { getDiffPeekSizeForInteractiveWidgetHost } from './interactiveWidgetHostProxy';
import { createFeedbackComposeHost } from '../FeedbackRequest/createFeedbackComposeHost';
import { askFeedbackDestination } from '../FeedbackRequest/askFeedbackDestination';
import { renderComposeArtifactPreview } from '../FeedbackRequest/lazyFeedbackOptionPreview';
import { renderComposeArtifactPopover } from '../FeedbackRequest/composeArtifactPopover';
import { customEditorRegistry } from '../CustomEditors/registry';
import { useDialog } from '../../contexts/DialogContext';
import { FileGutter } from '../AIChat/FileGutter';
import { recordProviderUsageActivity } from '../../store/listeners/providerUsageListeners';
import { revealOwnedTerminal } from '../../store/listeners/terminalRevealListeners';
import { PendingReviewBanner } from '../AIChat/PendingReviewBanner';
import { WakeupBanner } from '../AIChat/WakeupBanner';
import { AgentReadinessStrip } from '../AgentReadiness/AgentReadinessStrip';
import { ensureTrustBeforeSend } from '../ProjectTrustToast/trustGate';
import { ClaudeSignInDialogHost } from '../AgentReadiness/ClaudeSignInDialog';
import { FIRST_SESSION_FALLBACK_MODELS, agentReadinessByIdAtom, otherReadyAgents, startClaudeSignInAtom } from '../../store/atoms/agentReadiness';
import { LoginRequiredActionsContext, type LoginRequiredActions } from '@nimbalyst/runtime/ui/AgentTranscript/components/LoginRequiredWidget';
import { McpLockdownBanner } from '../AIChat/McpLockdownBanner';
import type { AIMode } from './ModeTag';
// Note: ExitPlanMode, AskUserQuestion, and ToolPermission use inline widgets via InteractiveWidgetHost (in runtime package)
import { SlashCommandSuggestions } from './SlashCommandSuggestions';
import { InlineTipDisplay } from '../../tips/InlineTipDisplay';
import { activeTipIdAtom } from '../../tips/atoms';
import { supportsWorkspaceSlashCommands } from '../Typeahead/slashCommandAutocomplete';
import type { TextSelection } from './TextSelectionIndicator';
import { type SerializableDocumentContext } from '../../hooks/useDocumentContext';
import { serializeEditorContextItemsForIpc } from './editorContextSerialization';
import { isClaudeCliTerminalSession } from './claudeCliInputRouting';
import { expandSessionMentions } from './sessionMentions';
import { BUSY_SEND_PLACEHOLDERS, resolveBusySendAction, steerDelivery, submitWhileBusy } from './busySendRouting';
import { diffTreeGroupByDirectoryAtom, setDiffTreeGroupByDirectoryAtom } from '../../store/atoms/projectState';
import { openSettingsCommandAtom } from '../../store/atoms/settingsNavigation';
import {
  sessionDraftInputAtom,
  sessionDraftAttachmentsAtom,
  sessionStoreAtom,
  sessionRemoteHostAtom,
  sessionLoadedAtom,
  sessionMessagesAtom,
  sessionProviderAtom,
  sessionTokenUsageAtom,
  sessionStatusAtom,
  sessionCurrentTeammatesAtom,
  sessionCurrentTodosAtom,
  sessionWorktreePathAtom,
  sessionDocumentContextAtom,
  sessionEffortLevelRawAtom,
  sessionThinkingModeRawAtom,
  sessionOpenCodeRoleAtom,
  sessionLoadingAtom,
  sessionLoadErrorAtom,
  sessionModeAtom,
  sessionModelAtom,
  sessionArchivedAtom,
  sessionProcessingAtom,
  sessionHasPendingInteractivePromptAtom,
  sessionWorktreeIdAtom,
  sessionPhaseAtom,
  sessionRegistryAtom,
  loadSessionDataAtom,
  reloadSessionDataAtom,
  updateSessionStoreAtom,
  navigateSessionHistoryAtom,
  resetSessionHistoryAtom,
  createChildSessionAtom,
  sessionChildrenAtom,
  sessionParentIdAtom,
  // DB-derived atoms for durable prompts
  sessionPendingPromptsAtom,
  // Note: ExitPlanMode, AskUserQuestion, and ToolPermission use inline widgets, no atom needed
  refreshPendingPromptsAtom,
  respondToPromptAtom,
  // Centralized transcript state atoms
  sessionErrorAtom,
  sessionQueuedPromptsAtom,
  sessionPendingReviewFilesAtom,
  clearSessionError,
  loadInitialQueuedPrompts,
} from '../../store';
import { streamCompletionSignalAtom, sessionStoppedPromptsAtom, sessionUnconfirmedSteersAtom } from '../../store/atoms/sessionTranscript';
import { askSideQuestionAtom, handlesSideQuestionsInHost, parseSideQuestionCommand } from '../../store/atoms/sideQuestion';
import { SideQuestionCard } from './SideQuestionCard';
import { sessionBackgroundTasksAtom } from '../../store/atoms/sessionBackgroundTasks';
import { sessionPromptAdditionsAtom, sessionLastSubmitAtAtom, sessionDraftLocalModifiedAtAtom, sessionHostTurnIdAtom, nextOptimisticId } from '../../store/atoms/sessions';
import { sessionApiRetryAtom } from '../../store/atoms/apiRetry';
import { sessionViewRetention } from '../../store/sessionViewRetention';
import { clearAIInputHistoryAtom } from '../../store/atoms/aiInputUndo';
import {
  cliTerminalExpandedAtom,
  cliTerminalFocusNonceAtom,
  cliTerminalUserCollapsedAtom,
  toggleCliTerminalDrawerAtom,
  cliTerminalHeightAtom,
  DEFAULT_CLI_TERMINAL_HEIGHT,
  MIN_CLI_TERMINAL_HEIGHT,
  MAX_CLI_TERMINAL_HEIGHT,
} from '../../store/atoms/terminals';
import { scrollToTeammateAtom, scrollToMessageAtom, requestOpenSessionAtom } from '../../store/atoms/agentMode';
import { createNewSessionActionAtom, forkSessionFromMessageActionAtom } from '../../store/actions/sessionHistoryActions';
import { FORK_FROM_MESSAGE_PROVIDERS } from '@nimbalyst/runtime/ai/server/forkFromMessageProviders';
import { trackSendWallEvent } from '../../utils/sendWallAnalytics';
import {
  bucketPromptLength,
  toStableAnalyticsCategory,
  type ComposerDisabledReason,
  type SendBlockedReason,
} from '../../../shared/analytics/sendOutcomes';
import { setAgentModeSettingsAtom, showPromptAdditionsAtom, hasExternalEditorAtom, externalEditorNameAtom, openInExternalEditorAtom, defaultAgentModelAtom, effortDefaultsAtom, recordEffortChoiceAtom, defaultThinkingModeAtom, chatShowToolCallsAtom, developerModeAtom } from '../../store/atoms/appSettings';
import { persistSessionMetadataUpdate, supportsEffortLevel, supportsThinkingToggle, parseEffortLevel, resolveThinkingMode, type EffortLevel, type ThinkingMode } from '../../utils/modelUtils';
import { buildPlanImplementationPrompt, resolvePlanFilePath } from '../../utils/pathUtils';
import { openTranscriptFile } from '../../utils/resolveTranscriptClickPath';
import { openAgentEditedPage } from '../../utils/agentEditedPage';
import { saveSessionArchived } from '../../utils/saveSessionArchived';
import { autoCommitEnabledAtom, setAutoCommitEnabledAtom } from '../../store/atoms/autoCommitAtoms';
import { settingAtom } from '../../store/atoms/settingAtomFamily';
import { diffPeekSizeAtom, setDiffPeekSizeAtom } from '../../store/atoms/diffPeekSizeAtoms';
import { registerSessionWorkspace, loadInitialSessionFileState } from '../../store/listeners/fileStateListeners';
import { openProjectsAtom } from '../../store/atoms/openProjects';
import { sessionFileEditsAtom } from '../../store/atoms/sessionFiles';
import { SESSION_PHASE_COLUMNS, setSessionPhaseAtom, type SessionPhase } from '../../store/atoms/sessionKanban';
import { mergeRestoredPromptIntoDraft } from '../../../shared/restoredDraft';

const activeMcpApps = { Card: McpAppCard, enabled: true };
const archivedMcpApps = { Card: McpAppCard, enabled: false };

/**
 * Detect a metadata value that's the artifact of `{...stringValue, ...}` -
 * the spread treats each character of the string as a numeric-keyed
 * property, producing objects with millions of `"0"`, `"1"`, ... entries.
 * Spreading such an object via `...metadata` later in the render path
 * throws V8's "RangeError: Too many properties to enumerate" and crashes
 * the session view. Two known sessions in production hit this state via
 * a legacy bad write upstream; the row should be cleaned DB-side, but
 * the UI must not crash before that runs.
 *
 * Heuristic uses only the `in` operator (O(1) property lookups) so we
 * never trigger the same enumeration that would re-throw the RangeError.
 * If keys "0","1","2" all exist as own properties AND none of the real
 * metadata field names do, treat as the spread-of-string artifact.
 */
function isCorruptedSpreadOfString(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (!('0' in obj) || !('1' in obj) || !('2' in obj)) return false;
  // Known real metadata fields. Any one of them present means the object
  // has at least some legitimate structure even if it also has stray
  // numeric keys (which we'd rather keep than wipe).
  const realKeys = ['tags', 'phase', 'metadata', 'tokenUsage', 'hasUnread', 'effortLevel', 'linkedTrackerItemIds'];
  for (const k of realKeys) {
    if (k in obj) return false;
  }
  return true;
}

function makeOptimisticError(text: string, extra?: Partial<TranscriptViewMessage>): TranscriptViewMessage {
  return {
    id: nextOptimisticId(),
    sequence: -1,
    createdAt: new Date(),
    type: 'system_message',
    text,
    subagentId: null,
    isError: true,
    systemMessage: { systemType: 'error' },
    ...extra,
  };
}

function summarizeTeammates(
  teammates: Array<{ agentId: string; status: 'running' | 'completed' | 'errored' | 'idle' }> | undefined
): string {
  if (!teammates || teammates.length === 0) return 'none';
  return teammates.map(tm => `${tm.agentId}:${tm.status}`).join(', ');
}

function emitSessionRenderTrace(event: string, payload: Record<string, unknown>): void {
  // console.info(`[RenderTrace][SessionTranscript] ${event} ${JSON.stringify(payload)}`);
}

function makeOptimisticUserMessage(
  text: string,
  mode?: 'agent' | 'planning',
  attachments?: ChatAttachment[],
): TranscriptViewMessage {
  return {
    id: nextOptimisticId(),
    sequence: -1,
    createdAt: new Date(),
    type: 'user_message',
    text,
    subagentId: null,
    mode,
    attachments,
    optimistic: true,
  };
}

interface Todo {
  status: 'pending' | 'in_progress' | 'completed';
  content: string;
  activeForm: string;
}

export interface SessionTranscriptRef {
  focusInput: () => void;
  insertPrompt: (text: string) => void;
}

export interface SessionTranscriptProps {
  sessionId: string;
  workspacePath: string;

  // UI mode affects placeholder text and features
  mode: 'chat' | 'agent';

  // Whether to hide the internal sidebar (parent may render an external one)
  hideSidebar?: boolean;

  // Whether to collapse the transcript (hide messages, show only input and dialogs)
  // Used when editor is maximized but we still want to show the AI input
  collapseTranscript?: boolean;

  // Click handlers
  /** `location` is set when the clicked link carried a `:line[:col]` suffix. */
  onFileClick?: (filePath: string, location?: TranscriptFileLocation) => void;
  onTodoClick?: (todo: TodoItem) => void;

  // Archive callbacks
  onCloseAndArchive?: (sessionId: string) => void;
  onSessionTitleChanged?: (sessionId: string, title: string) => void;

  // Clear session callback (for files mode - creates new standalone session)
  onClearSession?: () => void;

  // Clear agent session callback (for agent mode - creates new session in worktree or workstream)
  onClearAgentSession?: () => void;

  // Create new session in worktree callback (returns new session ID)
  // Used by handleExitPlanModeStartNewSession when in a worktree
  onCreateWorktreeSession?: (worktreeId: string) => Promise<string | null>;

  // Document context (for chat mode where parent provides it)
  documentContext?: SerializableDocumentContext;

  // On-demand getter for document context (preferred over static documentContext)
  // Async because it reads file content from disk for consistency across all editor types
  getDocumentContext?: () => Promise<SerializableDocumentContext>;

  // Optional: additional active workers to merge into transcript teammate status.
  // Used by meta-agent mode to surface delegated child sessions.
  additionalTeammates?: Array<{ agentId: string; status: 'running' | 'completed' | 'errored' | 'idle' }>;

  // Optional: noun used in waiting text when other workers are still running.
  waitingForNoun?: string;
}

/**
 * Serialize document context for IPC calls.
 * Always sends full content - backend handles diff optimization.
 */
function serializeDocumentContext(
  documentContext: SerializableDocumentContext | undefined
): SerializableDocumentContext | undefined {
  if (!documentContext) return undefined;
  return {
    filePath: documentContext.filePath,
    content: documentContext.content,
    fileType: documentContext.fileType,
    textSelection: documentContext.textSelection,
    textSelectionTimestamp: documentContext.textSelectionTimestamp,
    mockupSelection: documentContext.mockupSelection,
    mockupDrawing: documentContext.mockupDrawing,
    editorContextItems: serializeEditorContextItemsForIpc(documentContext.editorContextItems),
  };
}

// Read transcript-linked files through the main process so file widgets can
// open persisted outputs and generated artifacts consistently.
const readFile = async (filePath: string): Promise<{ success: boolean; content?: string; error?: string }> => {
  try {
    const result = await window.electronAPI.readFileContent(filePath);
    if (!result) {
      return { success: false, error: `File not found: ${filePath}` };
    }
    if (!result.success) {
      return { success: false, error: result.error || 'Failed to read file' };
    }
    return { success: true, content: result.content };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Failed to read file'
    };
  }
};

/**
 * Helper to persist or clear a metadata field on a session.
 * Handles both the IPC call and local store update.
 * Uses store.get() to fetch current sessionData, so callers don't need to pass it.
 */
async function updateSessionMetadataField<T>(
  sessionId: string,
  field: string,
  value: T | null,
  _sessionData: SessionData | null,  // Deprecated - kept for backwards compatibility, not used
  updateSessionStore: (params: { sessionId: string; updates: Partial<SessionData> }) => void
): Promise<void> {
  try {
    // Update local store FIRST (before async IPC) to ensure immediate availability
    const currentSessionData = store.get(sessionStoreAtom(sessionId));

    if (currentSessionData) {
      const newMetadata = {
        ...(currentSessionData.metadata as Record<string, unknown> || {}),
        [field]: value
      };
      updateSessionStore({
        sessionId,
        updates: {
          metadata: newMetadata
        }
      });
    }

    // Then persist to database
    await window.electronAPI.invoke('sessions:update-metadata', sessionId, {
      metadata: { [field]: value }
    });
  } catch (error) {
    console.error(`[SessionTranscript] Failed to update ${field} metadata:`, error);
  }
}


/**
 * SessionTranscript - Fully encapsulated transcript + input for one session
 */
const LocalSessionTranscript = forwardRef<SessionTranscriptRef, SessionTranscriptProps>(({
  sessionId,
  workspacePath,
  mode,
  hideSidebar = false,
  collapseTranscript = false,
  onFileClick,
  onTodoClick,
  onCloseAndArchive,
  onSessionTitleChanged,
  onClearSession,
  onClearAgentSession,
  onCreateWorktreeSession,
  documentContext,
  getDocumentContext,
  additionalTeammates,
  waitingForNoun,
}, ref) => {
  const inputRef = useRef<AIInputRef>(null);
  // Guards the await between Enter and the composer clearing against a second send.
  const submittingRef = useRef(false);
  const transcriptPanelRef = useRef<{ scrollToMessage: (index: number) => void; scrollToTop: () => void }>(null);
  const loadToolCallDiffs = useCallback(
    (toolCallItemId: string, toolCallTimestamp?: number): Promise<ToolCallDiffLoadResult> =>
      window.electronAPI.invoke(
        'session-files:get-tool-call-diffs',
        workspacePath,
        sessionId,
        toolCallItemId,
        toolCallTimestamp,
      ),
    [sessionId, workspacePath],
  );

  // Get effective document context - prefer getter for fresh data (reads from disk at call time)
  const getEffectiveDocumentContext = useCallback(async () => {
    return getDocumentContext ? await getDocumentContext() : documentContext;
  }, [getDocumentContext, documentContext]);

  // Get current file path for selection indicator - use static prop only
  // (getDocumentContext is async so can't be used in render - it's called on-demand when sending messages)
  const currentFilePath = documentContext?.filePath;

  // ============================================================
  // Session state via Jotai atoms - component owns its own data
  // Use derived atoms to avoid re-rendering on unrelated changes
  // ============================================================
  const messages = useAtomValue(sessionMessagesAtom(sessionId));
  const provider = useAtomValue(sessionProviderAtom(sessionId));
  // Declared, not guessed: 'unsupported' hides the Compact affordance instead
  // of offering a button that silently does nothing (#1252).
  const compactionSupport = agentCapabilitiesForProviderType(provider).compaction;
  // #1978: what Enter does while a turn runs. Defaults to queue.
  const busySendBehavior = useAtomValue(settingAtom('ai.busySendBehavior'));
  const providerTakesMidTurnInput = agentCapabilitiesForProviderType(provider).midTurnInput;
  const steerIsTurnBound = agentCapabilitiesForProviderType(provider).midTurnInputTurnBound === true;
  const tokenUsage = useAtomValue(sessionTokenUsageAtom(sessionId));
  const isDataLoading = useAtomValue(sessionLoadingAtom(sessionId));
  const loadError = useAtomValue(sessionLoadErrorAtom(sessionId));
  const chatShowToolCalls = useAtomValue(chatShowToolCallsAtom);
  const chatShowMessageTimes = useAtomValue(settingAtom('ai.chatShowMessageTimes')) as boolean;
  const [aiMode, setAiMode] = useAtom(sessionModeAtom(sessionId));
  const [currentModel, setCurrentModel] = useAtom(sessionModelAtom(sessionId));
  const [isArchived, setIsArchived] = useAtom(sessionArchivedAtom(sessionId));
  const [isProcessing, setIsProcessing] = useAtom(sessionProcessingAtom(sessionId));
  const openProjects = useAtomValue(openProjectsAtom);
  const ownsExtensionToolTurn = openProjects.some(project => project.path === workspacePath);
  const hasPendingInteractivePrompt = useAtomValue(sessionHasPendingInteractivePromptAtom(sessionId));
  const backgroundTasks = useAtomValue(sessionBackgroundTasksAtom(sessionId));
  const worktreeId = useAtomValue(sessionWorktreeIdAtom(sessionId));
  const hasSessionData = useAtomValue(sessionLoadedAtom(sessionId));
  // NOTE: deliberately NOT subscribing to sessionUpdatedAtAtom. updatedAt churns
  // ~10 Hz during streaming, and nothing downstream actually depends on it
  // for rendering — AgentTranscriptPanel/RichTranscriptView ignore it in their
  // memo comparators. Subscribing here was repainting the input/queue/banners
  // every few ms and breaking text selection.
  const sessionStatus = useAtomValue(sessionStatusAtom(sessionId));
  const metadataTeammates = useAtomValue(sessionCurrentTeammatesAtom(sessionId));
  const currentTodos = useAtomValue(sessionCurrentTodosAtom(sessionId)) as Todo[];
  const sessionWorktreePath = useAtomValue(sessionWorktreePathAtom(sessionId));
  const sessionDocumentContext = useAtomValue(sessionDocumentContextAtom(sessionId));
  const rawEffortLevel = useAtomValue(sessionEffortLevelRawAtom(sessionId));
  const rawThinkingMode = useAtomValue(sessionThinkingModeRawAtom(sessionId));
  const openCodeRole = useAtomValue(sessionOpenCodeRoleAtom(sessionId));
  const loadSessionData = useSetAtom(loadSessionDataAtom);
  const reloadSessionData = useSetAtom(reloadSessionDataAtom);
  const updateSessionStore = useSetAtom(updateSessionStoreAtom);

  // Child session creation for "start new session" option
  const createChildSession = useSetAtom(createChildSessionAtom);
  const sessionChildren = useAtomValue(sessionChildrenAtom(sessionId));
  const sessionParentId = useAtomValue(sessionParentIdAtom(sessionId));
  const defaultModel = useAtomValue(defaultAgentModelAtom);
  const effortDefaults = useAtomValue(effortDefaultsAtom);
  const recordEffortChoice = useSetAtom(recordEffortChoiceAtom);
  const defaultThinkingMode = useAtomValue(defaultThinkingModeAtom);

  const sessionData = useMemo(() => {
    if (!hasSessionData) return null;
    const snapshot = store.get(sessionStoreAtom(sessionId));
    // Guard against corrupted metadata: some legacy rows have a metadata
    // value that's the result of `{...stringValue, ...}`, producing an
    // object with millions of numeric-string keys (each char of the
    // original JSON as its own property). Spreading that into the
    // memoized object below throws "RangeError: Too many properties to
    // enumerate" and crashes the transcript. Sniff for the spread-of-
    // string shape and fall back to an empty object rather than crashing.
    // The underlying row should also be repaired DB-side, but this keeps
    // the UI usable until then.
    const rawMetadata = snapshot?.metadata;
    const safeMetadata = isCorruptedSpreadOfString(rawMetadata)
      ? {}
      : (rawMetadata ?? {});
    return {
      ...(snapshot ?? {}),
      id: snapshot?.id ?? sessionId,
      workspacePath: snapshot?.workspacePath ?? workspacePath,
      worktreePath: sessionWorktreePath ?? snapshot?.worktreePath ?? undefined,
      messages,
      provider,
      tokenUsage,
      documentContext: sessionDocumentContext ?? snapshot?.documentContext,
      // Read updatedAt imperatively from the snapshot — see note above on why
      // we don't subscribe to it.
      updatedAt: snapshot?.updatedAt ?? 0,
      metadata: {
        ...safeMetadata,
        effortLevel: rawEffortLevel ?? (safeMetadata as Record<string, unknown> | undefined)?.effortLevel ?? null,
        thinkingMode: rawThinkingMode ?? (safeMetadata as Record<string, unknown> | undefined)?.thinkingMode ?? null,
        sessionStatus,
        currentTeammates: metadataTeammates,
        currentTodos,
      },
    } as SessionData;
  }, [
    hasSessionData,
    sessionId,
    workspacePath,
    messages,
    provider,
    tokenUsage,
    sessionDocumentContext,
    sessionWorktreePath,
    rawEffortLevel,
    rawThinkingMode,
    sessionStatus,
    metadataTeammates,
    currentTodos,
  ]);

  // Effort level: read from session metadata, fall back to global default
  // Gemini CLI families report their levels with the model catalog, which can
  // load after this transcript mounts; the version makes the memo recompute.
  const effortCatalogVersion = useModelEffortLevelsVersion();
  const showEffortLevel = useMemo(() => supportsEffortLevel(currentModel), [currentModel, effortCatalogVersion]);
  const effortLevel = useMemo(() => {
    // The same rule the main process applies to the turn, so the selector
    // shows what runs: a Gemini CLI session saved with a combined id
    // (`agy/gemini-4-neon-low`) runs at that suffix until the user picks one.
    // With no explicit effort, the model's own default applies: its pin from
    // settings, else the effort last used with it, else the last used anywhere.
    const modelDefault = resolveDefaultEffortForModel(currentModel, effortDefaults);
    return resolveSessionEffortLevel(rawEffortLevel, currentModel, modelDefault) ?? parseEffortLevel(rawEffortLevel);
  }, [rawEffortLevel, effortDefaults, currentModel]);
  // Extended-thinking is a power-user control: only surface the selector in
  // developer mode. When hidden, thinkingMode is never set, so the default
  // (adaptive/enabled) applies.
  const developerMode = useAtomValue(developerModeAtom);
  const showThinkingToggle = useMemo(() => developerMode && supportsThinkingToggle(currentModel), [developerMode, currentModel]);
  const thinkingMode = useMemo(
    () => resolveThinkingMode(rawThinkingMode, defaultThinkingMode),
    [rawThinkingMode, defaultThinkingMode]
  );

  // Memoize the teammate list passed to AgentTranscriptPanel so its memo
  // comparison doesn't see a new array reference on every keystroke. Without
  // this, typing in the AI input re-rendered SessionTranscript (intended),
  // which created a fresh `transcriptTeammates` array (regression), which
  // tripped AgentTranscriptPanel's `currentTeammates` reference check and
  // re-rendered the entire transcript per character typed.
  const transcriptTeammates = useMemo(() => [
    ...(metadataTeammates ?? []),
    ...(additionalTeammates ?? []),
  ], [metadataTeammates, additionalTeammates]);

  const previousRenderRef = useRef<{
    messageCount: number;
    messageRef: TranscriptViewMessage[] | undefined;
    tokenUsageRef: unknown;
    tokenUsageSummary: string;
    provider: unknown;
    isProcessing: boolean;
    hasPendingInteractivePrompt: boolean;
    aiMode: unknown;
    currentModel: unknown;
    isArchived: boolean;
    pendingReviewFilesRef: unknown;
    pendingReviewFilesSummary: string;
    pendingPromptsCount: number;
    queuedPromptsCount: number;
    todosRef: unknown;
    todosSummary: string;
    sessionErrorRef: unknown;
    promptAdditionsRef: unknown;
    currentPhase: unknown;
    appStartTime: number | null;
    scrollToTeammateTarget: string | null;
    scrollToMessageTarget: string | null;
    sessionStatus: unknown;
    metadataTeammatesRef: unknown;
    metadataTeammatesSummary: string;
    additionalTeammatesRef: unknown;
    additionalTeammatesSummary: string;
    mergedTeammatesRef: unknown;
    mergedTeammatesSummary: string;
    updatedAt: unknown;
  } | null>(null);

  // Draft input setters only — the actual draftInput / draftAttachments
  // subscriptions live inside <SessionAIInput>. Subscribing here would
  // re-render the entire transcript on every keystroke and break text
  // selection in the messages area. Code paths that need the current value
  // (handleSend, handleQueue, openSessionWithDraft callers) read it
  // imperatively via store.get().
  const setDraftInputRaw = useSetAtom(sessionDraftInputAtom(sessionId));
  const setDraftAttachments = useSetAtom(sessionDraftAttachmentsAtom(sessionId));
  const setLastSubmitAt = useSetAtom(sessionLastSubmitAtAtom(sessionId));
  const setDraftLocalModifiedAt = useSetAtom(sessionDraftLocalModifiedAtAtom(sessionId));
  const clearAIInputHistory = useSetAtom(clearAIInputHistoryAtom);

  // Wrap setDraftInput to track local modification time for sync echo rejection
  const setDraftInput = useCallback((value: string | ((prev: string) => string)) => {
    setDraftInputRaw(value);
    setDraftLocalModifiedAt(Date.now());
  }, [setDraftInputRaw, setDraftLocalModifiedAt]);

  // Prompt history navigation via Jotai atoms
  const navigateHistory = useSetAtom(navigateSessionHistoryAtom);
  const resetHistory = useSetAtom(resetSessionHistoryAtom);

  // Show prompt additions setting (dev mode only)
  const showPromptAdditions = useAtomValue(showPromptAdditionsAtom);
  const isDevelopment = import.meta.env.DEV;

  // App start time for restart indicator (dev mode only)
  const [appStartTime, setAppStartTime] = useState<number | null>(null);
  useEffect(() => {
    if (!isDevelopment) return;
    window.electronAPI.extensionDevTools.getProcessInfo()
      .then(info => setAppStartTime(info.startTime))
      .catch(() => {}); // Silently ignore if not available
  }, [isDevelopment]);

  // File action atoms
  const hasExternalEditor = useAtomValue(hasExternalEditorAtom);
  const externalEditorName = useAtomValue(externalEditorNameAtom);
  const openInExternalEditor = useSetAtom(openInExternalEditorAtom);

  // Local state
  const todos = currentTodos;
  const pendingReviewFiles = useAtomValue(sessionPendingReviewFilesAtom(sessionId));
  // Prompt additions state (dev mode) - uses Jotai atom for persistence across navigation
  const [promptAdditions, setPromptAdditions] = useAtom(sessionPromptAdditionsAtom(sessionId));
  // Queued prompts - centralized in atom, updated by sessionTranscriptListeners
  const [queuedPrompts, setQueuedPrompts] = useAtom(sessionQueuedPromptsAtom(sessionId));
  // Prompts a Stop took out of the queue (#1744); listed, never run.
  const [stoppedPrompts, setStoppedPrompts] = useAtom(sessionStoppedPromptsAtom(sessionId));
  const [unconfirmedSteers, setUnconfirmedSteers] = useAtom(sessionUnconfirmedSteersAtom(sessionId));
  const askSideQuestion = useSetAtom(askSideQuestionAtom);

  // ============================================================
  // DB-derived pending prompts (durable across session switches/restarts)
  // ============================================================
  const pendingPrompts = useAtomValue(sessionPendingPromptsAtom(sessionId));
  // #1911: an API retry in progress, for the waiting indicator.
  const apiRetry = useAtomValue(sessionApiRetryAtom(sessionId));
  const refreshPendingPrompts = useSetAtom(refreshPendingPromptsAtom);
  const respondToPrompt = useSetAtom(respondToPromptAtom);

  // Note: ExitPlanMode, AskUserQuestion, and ToolPermission use inline widgets via InteractiveWidgetHost
  // Note: GitCommitProposal widget renders directly from tool call data
  // No atom sync needed - widget uses toolCall.id as proposalId

  // Error state - centralized in atom, updated by sessionTranscriptListeners
  const sessionError = useAtomValue(sessionErrorAtom(sessionId));

  // Track mode at last message send to detect mode transitions via toggle button

  // Track if we're currently queueing a message (prevents double-submission)
  const [isQueueing, setIsQueueing] = useState(false);

  // claude-code-cli (NIM-806, Phase 3): the rich transcript is primary; the
  // genuine TUI lives in a collapsible "raw terminal" drawer. Default EXPANDED so
  // the strip's IntersectionObserver fires and the CLI actually spawns; once
  // launched, TerminalPanel latches, so collapsing afterward is safe.
  // State is a per-session atom (NIM-810) so the central reveal listener can
  // auto-expand + focus the drawer when the CLI opens a native picker (/model …).
  const [cliTerminalExpanded, setCliTerminalExpanded] = useAtom(cliTerminalExpandedAtom(sessionId));
  const cliTerminalFocusNonce = useAtomValue(cliTerminalFocusNonceAtom(sessionId));
  const setCliTerminalUserCollapsed = useSetAtom(cliTerminalUserCollapsedAtom(sessionId));
  const toggleCliTerminalDrawer = useSetAtom(toggleCliTerminalDrawerAtom);

  // NIM-812: the raw-terminal drawer is vertically resizable; its height +
  // collapsed state persist per-session in session metadata
  // (cliRawTerminalHeight / cliRawTerminalCollapsed).
  const [cliTerminalHeight, setCliTerminalHeight] = useAtom(cliTerminalHeightAtom(sessionId));
  // Observed by ClaudeCliTerminalStrip so the CLI still spawns while collapsed
  // (the body is display:none when collapsed and would never intersect).
  const cliTerminalDrawerRef = useRef<HTMLDivElement>(null);
  const [cliTerminalResizing, setCliTerminalResizing] = useState(false);
  // NIM-852: whether the genuine `claude` CLI is installed. null until checked.
  // When false we render an install notice instead of spawning the terminal strip.
  const [claudeCliInstalled, setClaudeCliInstalled] = useState<boolean | null>(null);
  const cliResizeStartY = useRef(0);
  const cliResizeStartHeight = useRef(0);
  // Hydrate height + collapsed from session metadata once per session, before the
  // user interacts, so we don't clobber a fresh drag/toggle.
  const cliTerminalHydratedRef = useRef<string | null>(null);
  useEffect(() => {
    if (cliTerminalHydratedRef.current === sessionId) return;
    const meta = store.get(sessionStoreAtom(sessionId))?.metadata as
      | Record<string, unknown>
      | undefined;
    if (!meta) return; // session data not loaded yet; retry on next render
    cliTerminalHydratedRef.current = sessionId;
    const savedHeight = meta.cliRawTerminalHeight;
    if (typeof savedHeight === 'number' && Number.isFinite(savedHeight)) {
      setCliTerminalHeight(
        Math.min(Math.max(savedHeight, MIN_CLI_TERMINAL_HEIGHT), MAX_CLI_TERMINAL_HEIGHT)
      );
    }
    const savedCollapsed = meta.cliRawTerminalCollapsed;
    if (typeof savedCollapsed === 'boolean') {
      setCliTerminalExpanded(!savedCollapsed);
      // A persisted collapse was a user decision — keep it sticky against
      // output-sourced auto-reveals (NIM-820).
      setCliTerminalUserCollapsed(savedCollapsed);
    }
  }, [sessionId, hasSessionData, setCliTerminalHeight, setCliTerminalExpanded, setCliTerminalUserCollapsed]);

  const handleCliTerminalResizeMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setCliTerminalResizing(true);
    cliResizeStartY.current = e.clientY;
    cliResizeStartHeight.current = cliTerminalHeight;
  }, [cliTerminalHeight]);

  useEffect(() => {
    if (!cliTerminalResizing) return undefined;
    const handleMouseMove = (e: MouseEvent) => {
      // The drawer sits below the transcript, so dragging the top handle UP grows it.
      const deltaY = cliResizeStartY.current - e.clientY;
      const next = Math.min(
        Math.max(cliResizeStartHeight.current + deltaY, MIN_CLI_TERMINAL_HEIGHT),
        MAX_CLI_TERMINAL_HEIGHT
      );
      setCliTerminalHeight(next);
    };
    const handleMouseUp = () => {
      setCliTerminalResizing(false);
      void updateSessionMetadataField(
        sessionId,
        'cliRawTerminalHeight',
        store.get(cliTerminalHeightAtom(sessionId)),
        null,
        updateSessionStore
      );
    };
    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    document.body.style.cursor = 'ns-resize';
    document.body.style.userSelect = 'none';
    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [cliTerminalResizing, sessionId, setCliTerminalHeight, updateSessionStore]);

  const handleToggleCliTerminal = useCallback(() => {
    // Shared toggle (NIM-820): flips the drawer, marks/clears the sticky
    // user-collapsed flag, clears auto-reveal, and persists the metadata —
    // same action the keyboard shortcut dispatches.
    toggleCliTerminalDrawer(sessionId);
    // Keep the in-memory session store's metadata in sync so a remount's
    // hydration doesn't restore a stale collapsed state.
    const isNowCollapsed = !store.get(cliTerminalExpandedAtom(sessionId));
    const currentSessionData = store.get(sessionStoreAtom(sessionId));
    if (currentSessionData) {
      updateSessionStore({
        sessionId,
        updates: {
          metadata: {
            ...((currentSessionData.metadata as Record<string, unknown>) || {}),
            cliRawTerminalCollapsed: isNowCollapsed,
          },
        },
      });
    }
  }, [sessionId, toggleCliTerminalDrawer, updateSessionStore]);

  // claude-code-cli (NIM-806): a brand-new, empty CLI session DEFERS spawning the
  // genuine `claude` CLI until the user commits by sending the first prompt — so an
  // empty session still shows the model/provider picker and the user can switch
  // provider before any billed process spawns. We track the committed session by id
  // (not a bare boolean) so the flag can't leak across sessions if this component
  // instance is reused for a different sessionId.
  const [startedCliSessionId, setStartedCliSessionId] = useState<string | null>(null);

  // Diff tree grouping state
  const [groupByDirectory] = useAtom(diffTreeGroupByDirectoryAtom);
  const setDiffTreeGroupByDirectory = useSetAtom(setDiffTreeGroupByDirectoryAtom);

  // Agent mode settings (for persisting default model)
  const setAgentModeSettings = useSetAtom(setAgentModeSettingsAtom);

  // Auto-commit setting
  const autoCommitEnabled = useAtomValue(autoCommitEnabledAtom);
  const setAutoCommitEnabled = useSetAtom(setAutoCommitEnabledAtom);
  const usageLimitAutoResumeEnabled = useAtomValue(settingAtom('ai.usageLimitAutoResumeEnabled'));

  // Diff peek popover size (shared with git extension)
  const diffPeekSize = useAtomValue(diffPeekSizeAtom);
  const setDiffPeekSize = useSetAtom(setDiffPeekSizeAtom);

  // Session phase for kanban board
  const currentPhase = useAtomValue(sessionPhaseAtom(sessionId));
  const setSessionPhase = useSetAtom(setSessionPhaseAtom);
  const handleSetPhase = useCallback((phase: string | null) => {
    setSessionPhase({ sessionId, phase: phase as SessionPhase | null });
  }, [sessionId, setSessionPhase]);

  const setGroupByDirectory = useCallback((value: boolean) => {
    if (workspacePath) {
      setDiffTreeGroupByDirectory({ groupByDirectory: value, workspacePath });
    }
  }, [workspacePath, setDiffTreeGroupByDirectory]);

  // ============================================================
  // Load session data on mount
  // ============================================================
  // Keep this session's messages resident while it is shown.
  useEffect(() => (sessionId && workspacePath ? sessionViewRetention.acquire(sessionId, workspacePath) : undefined), [sessionId, workspacePath]);

  useEffect(() => {
    if (!sessionId || !workspacePath) return;
    if (!hasSessionData) {
      loadSessionData({ sessionId, workspacePath });
    } else if (!isProcessing) {
      // Session data exists but session is idle/completed -- reload from DB
      // to pick up any messages that arrived after the cached snapshot
      // (e.g., the user navigated away during streaming and came back after completion)
      reloadSessionData({ sessionId, workspacePath });
    }
  }, [sessionId, workspacePath, hasSessionData, isProcessing, loadSessionData, reloadSessionData]);

  // Ensure centralized file/pending atoms are initialized for this session in Files mode.
  useEffect(() => {
    if (!sessionId || !workspacePath) return;
    registerSessionWorkspace(sessionId, workspacePath);
    loadInitialSessionFileState(sessionId, workspacePath).catch((error) => {
      console.error('[SessionTranscript] Failed to load initial session file state:', error);
    });
  }, [sessionId, workspacePath]);

  // Edited files for the transcript's Files sidebar. The atom above is kept
  // current by fileStateListeners; the panel takes this as a prop rather than
  // running its own IPC subscription (docs/IPC_LISTENERS.md).
  const sessionFileEdits = useAtomValue(sessionFileEditsAtom(sessionId));

  // ============================================================
  // Auto-focus input when session data loads
  // ============================================================
  const hasFocusedRef = useRef(false);
  const visibilityObserverRef = useRef<IntersectionObserver | null>(null);
  useEffect(() => {
    if (!hasSessionData || hasFocusedRef.current) return;

    // Defer to next tick so the DOM is ready after render
    const timerId = setTimeout(() => {
      const el = inputRef.current?.textarea ?? inputRef.current as unknown as HTMLElement;
      // If the element is inside a hidden container (display:none), focus()
      // silently fails (especially on Windows). Use an IntersectionObserver
      // to retry when the element becomes visible.
      if (el && el.offsetParent === null) {
        visibilityObserverRef.current?.disconnect();
        visibilityObserverRef.current = new IntersectionObserver((entries) => {
          if (entries[0]?.isIntersecting && !hasFocusedRef.current) {
            hasFocusedRef.current = true;
            inputRef.current?.focus();
            visibilityObserverRef.current?.disconnect();
            visibilityObserverRef.current = null;
          }
        });
        visibilityObserverRef.current.observe(el);
        return;
      }

      inputRef.current?.focus();
      hasFocusedRef.current = true;
    }, 0);

    return () => {
      clearTimeout(timerId);
      visibilityObserverRef.current?.disconnect();
      visibilityObserverRef.current = null;
    };
  }, [hasSessionData]);

  // ============================================================
  // IPC events handled by centralized listeners (sessionStateListeners.ts, sessionTranscriptListeners.ts)
  // - ai:message-logged → sessionStateListeners reloads session data
  // - session:title-updated → sessionStateListeners updates sessionStoreAtom
  // - ai:tokenUsageUpdated → sessionTranscriptListeners updates sessionStoreAtom
  // - ai:error → sessionTranscriptListeners updates sessionErrorAtom
  // ============================================================
  const { confirm } = useDialog();

  // Handle errors from centralized atom
  useEffect(() => {
    if (!sessionError) return;

    const handleError = async () => {
      // For tool search errors (common with alternative AI providers like Bedrock)
      if (sessionError.isBedrockToolError) {
        const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
        const settingsShortcut = isMac ? 'Cmd+,' : 'Ctrl+,';
        await confirm({
          title: 'MCP Tool Configuration Required',
          message: [
            'Some alternative AI providers don\'t fully support deferred tool loading (tool search).',
            '',
            'To fix this:',
            `1. Open Settings (${settingsShortcut})`,
            '2. Go to "Claude Code" panel',
            '3. In the "Environment Variables" section, add:',
            '   ENABLE_TOOL_SEARCH = false',
            '4. Save and retry your request'
          ].join('\n'),
          confirmLabel: 'OK',
          cancelLabel: ''
        });
      }

      // For Codex sessions, OpenAI auth errors are already displayed by the
      // canonical transcript events (via the persisted raw event). Skip creating a
      // duplicate in-memory error message that would show two auth widgets.
      const isCodexOpenAIAuthError = provider === 'openai-codex' &&
        sessionError.message.toLowerCase().includes('api.openai.com') &&
        (sessionError.message.toLowerCase().includes('401 unauthorized') ||
         (sessionError.message.toLowerCase().includes('401') && sessionError.message.toLowerCase().includes('authentication')));

      // A usage-limit block is already saved as the rate-limit card, which
      // carries the auto-resume switch; a local copy would show it twice.
      if (!isCodexOpenAIAuthError && !sessionError.isUsageLimit) {
        // Add error as an assistant message so user can see what went wrong.
        // isCodexAuthRequired short-circuits the rendered text to a CTA widget
        // that opens the Codex auth section in settings; the raw error string
        // becomes the widget's fallback subtitle.
        const extra: Partial<TranscriptViewMessage> = {};
        // An agy sign-in error is not a Claude login: AgyRequiredNotice offers
        // the Gemini sign-in, so the Claude login widget must not render.
        if (sessionError.isAuthError && !sessionError.isAgyLoginRequired) extra.isAuthError = true;
        if (sessionError.isCodexAuthRequired) extra.isCodexAuthRequired = true;
        const errorMessage = makeOptimisticError(
          `Error: ${sessionError.message}`,
          Object.keys(extra).length > 0 ? extra : undefined,
        );
        updateSessionStore({
          sessionId,
          updates: {
            messages: [...messages, errorMessage],
          },
        });
      }
      setIsProcessing(false);

      // Clear the error from the atom after handling
      clearSessionError(sessionId);
    };

    handleError();
  }, [sessionError, sessionId, provider, messages, updateSessionStore, setIsProcessing, confirm]);

  // Derived values
  const isLoading = isProcessing;
  const sessionHasMessages = messages.length > 0;

  // claude-code-cli (NIM-806): "committed" = the user has started this CLI session.
  // True once it has any transcript message (a turn has run / a prompt was logged)
  // or the user just sent the first prompt this render-cycle. Until committed, we
  // keep the model/provider picker visible and do NOT mount the terminal strip, so
  // an empty new CLI session can switch provider without eagerly spawning the
  // genuine `claude` process. Mirrors the backend's own "started session" gate
  // (shouldBlockStartedSessionProviderSwitch keys off messages.length > 0).
  const cliSessionCommitted = sessionHasMessages || startedCliSessionId === sessionId;

  // NIM-852: for a claude-code-cli session, detect whether the genuine `claude`
  // CLI is installed. Re-check when the session commits (a fresh install between
  // mount and first prompt is then reflected). When not installed we show an
  // install notice and skip mounting the terminal strip (which would otherwise
  // spawn a bare `claude` → cryptic `command not found`).
  useEffect(() => {
    if (provider !== 'claude-code-cli') {
      setClaudeCliInstalled(null);
      return;
    }
    // Guard: an older preload (e.g. before an app restart picks up the new IPC)
    // won't expose this function. Assume installed so we never block a working CLI.
    const check = window.electronAPI.terminal.isClaudeCliInstalled;
    if (typeof check !== 'function') {
      setClaudeCliInstalled(true);
      return;
    }
    let cancelled = false;
    void check()
      .then((installed) => {
        if (!cancelled) setClaudeCliInstalled(installed);
      })
      .catch(() => {
        // On a detection failure, assume installed so we don't block a working CLI.
        if (!cancelled) setClaudeCliInstalled(true);
      });
    return () => {
      cancelled = true;
    };
  }, [provider, cliSessionCommitted]);

  // ============================================================
  // Confirmation dialogs (ExitPlanMode, AskUserQuestion, ToolPermission)
  // All prompts are DB-backed and derived from sessionPendingPromptsAtom
  // ============================================================

  // Refresh pending prompts when session loads
  // Note: AskUserQuestion now uses inline widget, no need to register in global store
  useEffect(() => {
    if (sessionId) {
      refreshPendingPrompts(sessionId);
    }
  }, [sessionId, refreshPendingPrompts]);

  // Note: ai:askUserQuestionAnswered handled by sessionStateListeners.ts
  // Note: ai:promptAdditions handled by sessionTranscriptListeners.ts

  // Clear prompt additions when dev mode is disabled
  useEffect(() => {
    if (!showPromptAdditions) {
      setPromptAdditions(null);
    }
  }, [showPromptAdditions, setPromptAdditions]);

  // ============================================================
  // Queued prompts - centralized in sessionTranscriptListeners.ts
  // ============================================================
  // Load initial queued prompts when session loads
  useEffect(() => {
    if (sessionId) {
      loadInitialQueuedPrompts(sessionId);
    }
  }, [sessionId]);

  // Reload queued prompts when AI finishes processing (in case any were added)
  const prevIsLoadingRef = useRef(isLoading);
  useEffect(() => {
    if (prevIsLoadingRef.current && !isLoading) {
      loadInitialQueuedPrompts(sessionId);
    }
    prevIsLoadingRef.current = isLoading;
  }, [isLoading, sessionId]);

  // Trigger queue processing when queuedPrompts change and AI is idle.
  // claude-code-cli is excluded: its queue is flushed to the PTY by the
  // main-process PID-idle flusher (claudeCliQueueFlush), not the SDK send loop
  // (ai:triggerQueueProcessing → ai:sendMessage, which throws for the CLI).
  useEffect(() => {
    if (
      queuedPrompts.length > 0 &&
      !isLoading &&
      workspacePath &&
      !isClaudeCliTerminalSession(provider)
    ) {
      window.electronAPI.invoke('ai:triggerQueueProcessing', sessionId, workspacePath)
        .catch(error => {
          console.error('[SessionTranscript] Failed to trigger queue processing:', error);
        });
    }
  }, [queuedPrompts.length, isLoading, sessionId, workspacePath, provider]);

  // ============================================================
  // Expose ref methods
  // ============================================================
  useImperativeHandle(ref, () => ({
    focusInput: () => inputRef.current?.focus(),
    insertPrompt: (text: string) => {
      setDraftInput(text);
      inputRef.current?.focus();
    },
  }), [setDraftInput]);

  // ============================================================
  // Handlers
  // ============================================================
  const handleAttachmentAdd = useCallback((attachment: ChatAttachment) => {
    setDraftAttachments(prev => [...prev, attachment]);
  }, [setDraftAttachments]);

  const handleAttachmentRemove = useCallback((attachmentId: string) => {
    setDraftAttachments(prev => prev.filter(a => a.id !== attachmentId));
  }, [setDraftAttachments]);

  const handleQueue = useCallback(async (message: string, steerDraft?: string): Promise<boolean> => {
    if (!message.trim() || isQueueing) return false;
    setIsQueueing(true);

    try {
      // Get fresh document context at queue time (reads from disk)
      const effectiveContext = await getEffectiveDocumentContext();
      const serializableContext = serializeDocumentContext(effectiveContext);

      // Read attachments imperatively — we don't subscribe to keep typing
      // from re-rendering the entire transcript.
      // A steer awaiting its acknowledgement had no attachments. Any added
      // since then belong to the next draft, even if this one was refused.
      const currentAttachments = steerDraft === undefined ? store.get(sessionDraftAttachmentsAtom(sessionId)) ?? [] : [];

      // Keep each submission's authorship/context and stable queue position.
      // Delete-and-recreate merging can race a claim or absorb an agent report.
      const result = await window.electronAPI.invoke(
        'ai:createQueuedPrompt',
        sessionId,
        message.trim(),
        currentAttachments,
        serializableContext
      ) as { id: string; prompt: string; timestamp: number };

      setQueuedPrompts(prev => [...prev.filter(p => p.id !== result.id), {
        ...result,
        documentContext: serializableContext,
        attachments: currentAttachments
      }]);

      setLastSubmitAt(Date.now());
      if (steerDraft !== undefined && store.get(sessionDraftInputAtom(sessionId)) !== steerDraft) return true;
      setDraftInput('');
      if (steerDraft === undefined) setDraftAttachments([]);
      clearAIInputHistory(sessionId);
      return true;
    } catch (error) {
      console.error('[SessionTranscript] Failed to queue prompt:', error);
      return false;
    } finally {
      setIsQueueing(false);
    }
  }, [sessionId, getEffectiveDocumentContext, setDraftInput, setDraftAttachments, setLastSubmitAt, isQueueing, clearAIInputHistory]);

  // Send now: interrupt the running turn and run the queue. Shared by the
  // queue list's Send now and the interrupt choice for Enter while busy (#1978).
  const sendQueuedNow = useCallback(async () => {
    try {
      // Two-step send-now: (1) interrupt the current turn (graceful for
      // Claude Code, hard abort for other providers via the BaseAIProvider
      // default); (2) explicitly trigger queue processing. The natural
      // completion-handler path also triggers it, and the server's
      // sessionsProcessingQueue guard de-dupes, so this is safe to call.
      // We don't rely on the isLoading auto-effect because session:completed
      // may race or, in some edge cases, may not fire cleanly after abort.
      await window.electronAPI.invoke('ai:interruptCurrentTurn', sessionId);
      if (workspacePath) {
        await window.electronAPI.invoke('ai:triggerQueueProcessing', sessionId, workspacePath, 'send-now');
      }
    } catch (error) {
      console.error('[SessionTranscript] Failed to interrupt for send-now:', error);
    }
  }, [sessionId, workspacePath]);

  // What the composer looked like when this session opened. Once per session,
  // not per render: we are trying to explain why people do not act on a screen,
  // and today we do not record what the screen offered them.
  const composerStateReportedFor = useRef<string | null>(null);
  useEffect(() => {
    if (composerStateReportedFor.current === sessionId) return;
    composerStateReportedFor.current = sessionId;
    const providerSelected = !!provider;
    const modelSelected = !!currentModel;
    const disabledReason: ComposerDisabledReason = !providerSelected
      ? 'no_provider_selected'
      : !modelSelected
        ? 'no_models_available'
        : 'none';
    trackSendWallEvent('composer_state_reported', {
      surface: 'transcript',
      sendEnabled: disabledReason === 'none',
      disabledReason,
      providerSelected,
      modelSelected,
      provider: toStableAnalyticsCategory(provider),
    });
  }, [sessionId, provider, currentModel]);

  const handleSend = useCallback(async () => {
    // Read draft state imperatively — we deliberately don't subscribe to
    // these atoms in SessionTranscript (see SessionAIInput).
    let currentDraftInput = store.get(sessionDraftInputAtom(sessionId)) ?? '';
    // Capture with the draft, before any await. Looking up the current turn
    // at IPC entry could redirect a correction to the next queued prompt.
    const steerTarget = steerIsTurnBound ? [store.get(sessionHostTurnIdAtom(sessionId))] : [];

    // The send wall: this event is the denominator, so it fires before every
    // guard below, including the CLI branch that returns without ever reaching
    // `ai:sendMessage`. Every path out of this function that is not a send must
    // emit `ai_send_blocked` with a reason, or the funnel silently loses the
    // attempt — which is the exact ambiguity this instrumentation removes.
    const blocked = (reason: SendBlockedReason) =>
      trackSendWallEvent('ai_send_blocked', {
        surface: 'transcript',
        reason,
        provider: toStableAnalyticsCategory(provider),
      });

    trackSendWallEvent('ai_message_submit_attempted', {
      surface: 'transcript',
      provider: toStableAnalyticsCategory(provider),
      promptLengthBucket: bucketPromptLength(currentDraftInput.trim().length),
      isFirstMessageInSession: !sessionHasMessages,
      sessionMode: toStableAnalyticsCategory(aiMode),
    });

    if (!currentDraftInput.trim()) {
      blocked('empty_draft');
      return;
    }
    if (!sessionData) {
      blocked('no_session_data');
      return;
    }

    // Trust (plan section 4): a never-configured folder with its own
    // configuration, or an agent without a checker on default-sourced trust,
    // waits for one click in the bottom notice. The draft stays in the
    // composer and the message goes once the user clicks. A running turn has
    // already passed this gate.
    if (!isLoading && workspacePath) {
      const proceed = await ensureTrustBeforeSend(workspacePath, typeof provider === 'string' ? provider : null);
      if (!proceed) {
        blocked('trust_not_confirmed');
        return;
      }
      // The user may have edited the draft while the notice waited.
      currentDraftInput = store.get(sessionDraftInputAtom(sessionId)) ?? '';
      if (!currentDraftInput.trim()) {
        blocked('empty_draft');
        return;
      }
    }

    // claude-code-cli (subscription, NIM-806): the genuine `claude` CLI runs in
    // the terminal strip and is driven by its PTY, not the Agent SDK loop. The
    // main-process `claude-cli:submit-prompt` IPC composes the PTY line (prompt +
    // inline attachment paths), writes it to the terminal, and logs the clean
    // typed prompt (+ attachment chips) as the transcript user row. We bypass the
    // SDK send path (ai:sendMessage throws for this provider) and the
    // /plan//implement//clear interception (the CLI owns its own slash commands).
    if (isClaudeCliTerminalSession(provider)) {
      const cliMessage = currentDraftInput.trim();
      // Commit the session on first send: mounting the terminal strip (gated on
      // cliSessionCommitted) is what spawns the genuine CLI. We DEFER that spawn
      // until now so an empty new session still shows the model/provider picker.
      if (startedCliSessionId !== sessionId) {
        setStartedCliSessionId(sessionId);
      }
      // Route through the Nimbalyst queue when the CLI isn't ready for a direct
      // PTY write — before its first turn has run (the strip is still spawning) or
      // while a turn is in flight. The main-process PID-idle flusher drains the
      // queue to the PTY once the CLI is idle (same store + UI as the SDK path;
      // handleQueue reads attachments imperatively). Only a committed, idle session
      // that already has a prior turn writes keystrokes directly.
      if (!sessionHasMessages || isLoading) {
        handleQueue(cliMessage);
        blocked('queued_cli_not_ready');
        return;
      }
      const attachments = store.get(sessionDraftAttachmentsAtom(sessionId)) ?? [];
      setDraftInput('');
      setDraftAttachments([]);
      clearAIInputHistory(sessionId);
      resetHistory(sessionId);
      try {
        if (workspacePath) {
          // NIM-818: capture the active-doc/selection context at send time —
          // the composer appends a compact context block to the PTY line so
          // the CLI knows what "this doc" / "this selection" refers to.
          // (The queued path already carries it via ai:createQueuedPrompt.)
          let documentContext: unknown;
          try {
            documentContext = serializeDocumentContext(await getEffectiveDocumentContext());
          } catch (contextError) {
            console.warn('[SessionTranscript] Failed to capture document context for CLI submit:', contextError);
          }
          await window.electronAPI.terminal.submitClaudeCliPrompt({
            sessionId,
            workspacePath,
            prompt: cliMessage,
            attachments,
            documentContext,
          });
        }
        recordProviderUsageActivity('claude');
      } catch (error) {
        console.error('[SessionTranscript] Failed to submit claude-cli prompt:', error);
        blocked('cli_submit_failed');
      }
      return;
    }

    // `/btw <question>`: a side question answered in a card above the
    // composer. Checked before the busy branch because asking while the agent
    // works is the point; it never queues, steers or interrupts the turn.
    // Attachments stay in the draft for the next real message.
    const sideQuestion = handlesSideQuestionsInHost(provider) ? parseSideQuestionCommand(currentDraftInput) : null;
    if (sideQuestion) {
      setDraftInput('');
      blocked('slash_command_btw');
      void askSideQuestion({ sessionId, question: sideQuestion.question });
      return;
    }

    if (isLoading) {
      const busyMessage = currentDraftInput.trim();
      // #1978: queue (default), interrupt and send, or steer into the running
      // turn. Only a definite refusal is safe to queue for Codex.
      const action = resolveBusySendAction(busySendBehavior, {
        midTurnInput: providerTakesMidTurnInput,
        hasAttachments: (store.get(sessionDraftAttachmentsAtom(sessionId)) ?? []).length > 0,
      });
      await submitWhileBusy({
        action,
        submitting: submittingRef,
        steer: async () => {
          const steerMessage = expandSessionMentions(busyMessage, store.get(sessionRegistryAtom));
          const result = await window.electronAPI
            .invoke('ai:steerCurrentTurn', sessionId, steerMessage, ...steerTarget)
            .catch((error: unknown) => {
              console.error('[SessionTranscript] Failed to steer the running turn:', error);
              return null;
            });
          return steerDelivery(result, steerIsTurnBound);
        },
        queue: () => handleQueue(busyMessage, action === 'steer' && steerIsTurnBound ? currentDraftInput : undefined),
        sendQueuedNow,
        onUnconfirmed: () => {
          // Leave the persisted draft alone. Keep the original selectable
          // even when the user continued editing during the RPC.
          setUnconfirmedSteers(prev => [...prev, busyMessage]);
        },
        onSteered: () => {
          setLastSubmitAt(Date.now());
          if (steerIsTurnBound && store.get(sessionDraftInputAtom(sessionId)) !== currentDraftInput) return;
          setDraftInput('');
          clearAIInputHistory(sessionId);
          resetHistory(sessionId);
        },
        blocked,
      });
      return;
    }

    let message = currentDraftInput.trim();
    const attachments = store.get(sessionDraftAttachmentsAtom(sessionId)) ?? [];

    // Intercept /plan command - strip it and switch to planning mode
    // Match "/plan" only when followed by whitespace or end of string (not "/planning" or "/planify")
    let overrideMode = aiMode;
    const planCommandMatch = message.match(/^\/plan(?:\s|$)/);

    if (planCommandMatch) {
      overrideMode = 'planning';
      // Remove /plan from the message, keeping the rest
      message = message.slice(planCommandMatch[0].length).trim();

      // Update mode in atom and session metadata - must succeed before proceeding
      setAiMode('planning');
      try {
        await window.electronAPI.invoke('sessions:update-metadata', sessionId, { mode: 'planning' });
      } catch (error) {
        console.error('[SessionTranscript] Failed to update session mode:', error);
        // Revert local state since persistence failed
        setAiMode(aiMode as AIMode);
        // Show error to user
        const errorMessage = makeOptimisticError('Failed to switch to planning mode. Please try again.');
        updateSessionStore({
          sessionId,
          updates: {
            messages: [...messages, errorMessage],
          },
        });
        blocked('mode_switch_failed');
        return;
      }

      // If no message after /plan, don't send (just switched mode)
      if (!message) {
        setDraftInput('');
        setDraftAttachments([]);
        clearAIInputHistory(sessionId);
        blocked('slash_command_only');
        return;
      }
    }

    // Intercept /implement command - switch to agent mode if in planning mode
    // This allows the /implement command (or planning:implement) to actually code
    // Match "/implement", "/planning:implement", and the legacy "/nimbalyst-planning:implement" form
    const implementCommandMatch = message.match(/^\/(?:nimbalyst-planning:|planning:)?implement(?:\s|$)/);
    if (implementCommandMatch && overrideMode === 'planning') {
      // Switch to agent mode for implementation
      overrideMode = 'agent';
      setAiMode('agent');
      try {
        await window.electronAPI.invoke('sessions:update-metadata', sessionId, { mode: 'agent' });
      } catch (error) {
        console.error('[SessionTranscript] Failed to update session mode for implement:', error);
        // Continue anyway - the command should still work even if mode update fails
      }
    }

    // Intercept /clear command - create new session attached to current
    const clearCommandMatch = message.match(/^\/clear(?:\s|$)/);
    if (clearCommandMatch) {
      // Clear the draft input immediately
      setDraftInput('');
      setDraftAttachments([]);
      clearAIInputHistory(sessionId);

      if (mode === 'chat') {
        // Files mode: Create a new standalone session (same as +new button)
        onClearSession?.();
      } else {
        // Agent mode: Let parent component handle session creation
        // (handles worktree sessions, workstreams, and single sessions properly)
        onClearAgentSession?.();
      }
      blocked('slash_command_clear');
      return; // Don't send the /clear message to the AI
    }

    // Expand @@[name](shortId) -> @@[name](fullUuid) for agent consumption
    const sessionRegistry = store.get(sessionRegistryAtom);
    message = expandSessionMentions(message, sessionRegistry);

    // Record the prompt durably before the composer and its persisted draft
    // are cleared. Setup before the provider logs the prompt can stall, and a
    // quit during that stall used to lose the text. If this write fails, the
    // draft is left alone and nothing is sent.
    if (submittingRef.current) {
      blocked('duplicate_prompt');
      return;
    }
    submittingRef.current = true;
    let submissionId: string;
    try {
      ({ submissionId } = await window.electronAPI.invoke('ai:recordPendingSubmission', sessionId, message) as { submissionId: string });
    } catch (error) {
      console.error('[SessionTranscript] Failed to record submission:', error);
      updateSessionStore({
        sessionId,
        updates: { messages: [...messages, makeOptimisticError('Could not save your message, so it was not sent. Your text is still in the composer.')] },
      });
      blocked('submission_record_failed');
      return;
    } finally {
      submittingRef.current = false;
    }

    setLastSubmitAt(Date.now());
    setDraftInput('');
    setDraftAttachments([]);
    clearAIInputHistory(sessionId);
    resetHistory(sessionId); // Reset prompt history navigation
    // Optimistically set processing state - will be confirmed by session:started event
    setIsProcessing(true);

    const userMessage = makeOptimisticUserMessage(
      message,
      overrideMode as 'agent' | 'planning' | undefined,
      attachments.length > 0 ? attachments : undefined,
    );
    updateSessionStore({
      sessionId,
      updates: {
        messages: [...messages, userMessage],
      },
    });

    try {
      // Get fresh document context at send time (reads from disk)
      const effectiveContext = await getEffectiveDocumentContext();

      // Always send full document content - backend handles diff optimization
      const docContext = {
        ...serializeDocumentContext(effectiveContext),
        attachments: attachments.length > 0 ? attachments : undefined,
        mode: overrideMode,
        inputType: 'user' as const,
        submissionId,
      };

      await window.electronAPI.invoke('ai:sendMessage', message, docContext, sessionId, workspacePath);

      // Record activity for usage tracking (wake up polling if sleeping)
      if (provider?.startsWith('claude')) {
        recordProviderUsageActivity('claude');
      } else if (provider === 'openai-codex') {
        recordProviderUsageActivity('codex');
      }
    } catch (error) {
      console.error('[SessionTranscript] Failed to send message:', error);
      // Show error in transcript so user knows what went wrong
      const errorMessage = makeOptimisticError(
        `Error: ${error instanceof Error ? error.message : 'Failed to send message'}`,
      );
      updateSessionStore({
        sessionId,
        updates: {
          messages: [...messages, userMessage, errorMessage],
        },
      });
      // Give the text back so a failed send can be retried, keeping anything
      // typed since. The `prev` form reads the live draft, not the one above.
      setDraftInput(prev => mergeRestoredPromptIntoDraft(prev, message));
      if (attachments.length > 0) {
        setDraftAttachments(prev => (prev && prev.length > 0 ? prev : attachments));
      }
      setIsProcessing(false);
    }
  }, [sessionId, sessionData, isLoading, getEffectiveDocumentContext, aiMode, workspacePath, setDraftInput, setDraftAttachments, setLastSubmitAt, resetHistory, updateSessionStore, handleQueue, setIsProcessing, messages, sessionHasMessages, startedCliSessionId, mode, onClearSession, onClearAgentSession, clearAIInputHistory, provider, recordProviderUsageActivity, busySendBehavior, providerTakesMidTurnInput, sendQueuedNow, setUnconfirmedSteers, askSideQuestion]);

  // Launch a sibling session from a `launch: new-session` action prompt.
  // Builds the originating-session mention prefix here (in the renderer) so the
  // main process doesn't have to know about session titles or shortIds, and
  // delegates the spawn + draft/focus orchestration to the action-prompts IPC.
  const handleLaunchActionInNewSession = useCallback(
    async (action: import('../../store/atoms/actionPrompts').ActionPrompt) => {
      if (!workspacePath) return;
      if (!action?.config || action.config.launch !== 'new-session') return;

      const registry = store.get(sessionRegistryAtom);
      const parentMeta = registry.get(sessionId);
      const parentTitle = (parentMeta?.title || 'Session').trim();
      // Action body comes first so slash commands like /implement and /review
      // remain at character 0 of the prompt (Claude Code only recognizes them
      // when they lead the message).
      //
      // Append the full UUID (not the 5-char short ID used in the composer)
      // for two reasons:
      //   1. The receiving session's MarkdownRenderer only treats a link as a
      //      session reference when the href matches the full UUID format
      //      (SESSION_UUID_RE in runtime/MarkdownRenderer.tsx). A short ID
      //      renders as plain text.
      //   2. The receiving agent's session-context MCP tools
      //      (get_session_summary, etc.) take a full UUID; a 5-char prefix
      //      isn't resolvable on the server side and we don't run the
      //      composer-side expandSessionMentions() pass on this path.
      const prompt = `${action.body}\n\nOriginating session: @@[${parentTitle}](${sessionId})`;

      try {
        await window.electronAPI.invoke('action-prompts:launch-new-session', {
          workspacePath,
          parentSessionId: sessionId,
          prompt,
          actionLabel: action.label,
          config: {
            model: action.config.model,
            effort: action.config.effort,
            foreground: action.config.foreground,
            autoSubmit: action.config.autoSubmit,
            worktree: action.config.worktree,
          },
        });
      } catch (err) {
        console.error('[SessionTranscript] Failed to launch action in new session:', err);
      }
    },
    [workspacePath, sessionId]
  );

  const handleCancel = useCallback(async () => {
    try {
      if (isClaudeCliTerminalSession(provider)) {
        // Escalating stop (NIM-814): Ctrl-C → Ctrl-C → SIGINT in the main
        // process. Fire-and-forget — escalation can take a few seconds and the
        // button must stay responsive to repeat presses.
        void window.electronAPI.terminal.interruptClaudeCli(sessionId).catch((err) => {
          console.error('[SessionTranscript] Failed to interrupt Claude CLI:', err);
        });
        recordProviderUsageActivity('claude');
        return;
      }

      await window.electronAPI.invoke('ai:cancelRequest', sessionId);
      // Note: session:interrupted event will also set this to false via sessionStateListeners
      setIsProcessing(false);
    } catch (error) {
      console.error('[SessionTranscript] Failed to cancel request:', error);
    }
  }, [provider, sessionId, setIsProcessing, recordProviderUsageActivity]);

  const handleFileClick = useCallback((filePath: string, location?: TranscriptFileLocation) => {
    openTranscriptFile(filePath, location, sessionWorktreePath ?? workspacePath, {
      onFileClick,
      openInWorkspace: (absolutePath) => {
        window.electronAPI.invoke('workspace:open-file', { workspacePath, filePath: absolutePath })
          .catch((error: unknown) => console.error('[SessionTranscript] Failed to open file:', absolutePath, error));
      },
    });
  }, [onFileClick, sessionWorktreePath, workspacePath]);

  const setRequestOpenSession = useSetAtom(requestOpenSessionAtom);
  const handleOpenSession = useCallback((targetSessionId: string) => {
    setRequestOpenSession(targetSessionId);
  }, [setRequestOpenSession]);

  // "Fork from here" on user messages: Claude Agent sessions only (#2117).
  const forkFromMessage = useSetAtom(forkSessionFromMessageActionAtom);
  const canForkFromMessage = !!provider && FORK_FROM_MESSAGE_PROVIDERS.has(provider);
  const handleForkFromMessage = useCallback((message: TranscriptViewMessage) => {
    void forkFromMessage({ sessionId, message });
  }, [forkFromMessage, sessionId]);

  const handleOpenInExternalEditor = useCallback((filePath: string) => {
    openInExternalEditor(filePath);
  }, [openInExternalEditor]);

  const renderEmbeddedFile = useCallback(({ filePath, defaultExpanded }: { filePath: string; defaultExpanded?: boolean }) => {
    return (
      <TranscriptEmbeddedFileCard
        filePath={filePath}
        onOpenFile={handleFileClick}
        defaultExpanded={defaultExpanded}
      />
    );
  }, [handleFileClick]);

  const canEmbedFile = useCallback((filePath: string) => {
    const registration = customEditorRegistry.findRegistrationForFile(filePath);
    return !!registration?.supportsTranscriptEmbed;
  }, []);

  // Read through a ref so handleCompact keeps its identity across message
  // updates; it is threaded down to every transcript row, and a new identity
  // per streamed frame would defeat the row memoization.
  const compactStateRef = useRef({ sessionData, messages });
  compactStateRef.current = { sessionData, messages };

  const handleCompact = useCallback(async () => {
    const { sessionData, messages } = compactStateRef.current;
    if (!sessionData) return;

    // Phase 4: the provider's declared capability chooses the mechanism. This
    // used to read `provider === 'openai-codex'`, which is fine until the next
    // provider grows a compaction RPC and nobody remembers this line exists.
    if (compactionSupport === 'rpc') {
      try {
        const result = await window.electronAPI.invoke('ai:compactSession', sessionId) as
          { success: boolean; error?: string };
        if (!result?.success) {
          console.error('[SessionTranscript] Compaction failed:', result?.error);
        }
      } catch (error) {
        console.error('[SessionTranscript] Compaction failed:', error);
      }
      return;
    }

    // #1252: sending "/compact" as a user turn only compacts anything when the
    // agent itself interprets slash commands. For every other provider it
    // reaches the model as literal prompt text and does nothing, which is why
    // the affordance is hidden entirely rather than offered as a no-op.
    const message = '/compact';
    const userMessage = makeOptimisticUserMessage(
      message,
      aiMode as 'agent' | 'planning' | undefined,
    );
    updateSessionStore({
      sessionId,
      updates: {
        messages: [...messages, userMessage],
      },
    });

    try {
      // Get fresh document context at compact time (reads from disk)
      const effectiveContext = await getEffectiveDocumentContext();
      const docContext = {
        ...serializeDocumentContext(effectiveContext),
        mode: aiMode,
        inputType: 'user' as const,
      };

      await window.electronAPI.invoke('ai:sendMessage', message, docContext, sessionId, workspacePath);
    } catch (error) {
      console.error('[SessionTranscript] Failed to send /compact command:', error);
    }
  }, [sessionId, getEffectiveDocumentContext, aiMode, workspacePath, updateSessionStore, compactionSupport]);

  const handleTodoClick = useCallback((todo: TodoItem) => {
    onTodoClick?.(todo);
  }, [onTodoClick]);

  const handleNavigateHistory = useCallback((direction: 'up' | 'down') => {
    navigateHistory({ sessionId, direction });
  }, [sessionId, navigateHistory]);

  const handleCancelQueuedPrompt = useCallback(async (id: string) => {
    try {
      await window.electronAPI.invoke('ai:deleteQueuedPrompt', id);
      setQueuedPrompts(prev => prev.filter(p => p.id !== id));
    } catch (error) {
      console.error('[SessionTranscript] Failed to cancel queued prompt:', error);
    }
  }, []);

  const handleEditQueuedPrompt = useCallback(async (id: string, prompt: string) => {
    try {
      await window.electronAPI.invoke('ai:deleteQueuedPrompt', id);
      setQueuedPrompts(prev => prev.filter(p => p.id !== id));
      // Append to any existing draft so editing multiple queued items doesn't
      // clobber prior text; matches how handleQueue bundles consecutive
      // queued prompts with a blank-line separator.
      setDraftInput(prev => prev.trim().length > 0 ? `${prev}\n\n${prompt}` : prompt);
      inputRef.current?.focus();
    } catch (error) {
      console.error('[SessionTranscript] Failed to edit queued prompt:', error);
    }
  }, [setDraftInput]);

  // A stopped prompt's row stays in the database as stopped; dismissing only
  // takes it off the list (#1744).
  const handleDismissStoppedPrompt = useCallback((id: string) => {
    setStoppedPrompts(prev => prev.filter(p => p.id !== id));
  }, [setStoppedPrompts]);

  const handleEditStoppedPrompt = useCallback((id: string, prompt: string) => {
    setStoppedPrompts(prev => prev.filter(p => p.id !== id));
    setDraftInput(prev => prev.trim().length > 0 ? `${prev}\n\n${prompt}` : prompt);
    inputRef.current?.focus();
  }, [setStoppedPrompts, setDraftInput]);

  const handleSendNowQueuedPrompt = useCallback(async (_id: string, _prompt: string) => {
    await sendQueuedNow();
  }, [sendQueuedNow]);

  const handleCloseAndArchive = useCallback(async () => {
    // The helper shows an error message itself if the save fails. Stop here so the screen never says "archived" when it was not saved.
    if (!(await saveSessionArchived(sessionId, true))) return;
    setIsArchived(true);
    onCloseAndArchive?.(sessionId);
  }, [sessionId, setIsArchived, onCloseAndArchive]);

  const handleUnarchive = useCallback(async () => {
    // Same rule as above: if the save fails, the helper shows the error and we change nothing on screen.
    if (!(await saveSessionArchived(sessionId, false))) return;
    setIsArchived(false);
  }, [sessionId, setIsArchived]);

  const handleAIModeChange = useCallback(async (newMode: AIMode) => {
    setAiMode(newMode);
    try {
      await window.electronAPI.invoke('sessions:update-metadata', sessionId, { mode: newMode });
    } catch (error) {
      console.error('[SessionTranscript] Failed to update mode:', error);
    }
  }, [sessionId, setAiMode]);

  const handleModelChange = useCallback(async (modelId: string) => {
    const previousModel = currentModel;
    setCurrentModel(modelId);
    // Save as the default model for new sessions
    setAgentModeSettings({ defaultModel: modelId });
    try {
      // claude-code-cli (NIM-806): a RUNNING CLI session retunes via the
      // genuine CLI's `/model` slash command typed into its PTY (main-process
      // IPC) — no respawn. Must happen before the metadata update so a failed
      // PTY switch rolls everything back. The picker is disabled while a turn
      // is running (readOnlyModel below), so this only fires on idle sessions.
      if (isClaudeCliTerminalSession(provider) && cliSessionCommitted) {
        await window.electronAPI.terminal.setClaudeCliModel(sessionId, modelId);
      }
      await window.electronAPI.invoke('sessions:update-metadata', sessionId, { model: modelId });
    } catch (error) {
      console.error('[SessionTranscript] Failed to update model:', error);
      setCurrentModel(previousModel);
      setAgentModeSettings({ defaultModel: previousModel });
      return;
    }
    // A model with a pinned default effort brings it along, even when the
    // session already had an effort; a model without one keeps the current
    // effort.
    const pinned = getPinnedEffortForModel(modelId, effortDefaults.pinned);
    if (pinned && pinned !== effortLevel) {
      try {
        await updateSessionMetadataField(sessionId, 'effortLevel', pinned, null, updateSessionStore);
      } catch (error) {
        console.error('[SessionTranscript] Failed to apply pinned effort for model:', error);
      }
    }
  }, [currentModel, sessionId, setCurrentModel, setAgentModeSettings, provider, cliSessionCommitted, effortDefaults, effortLevel, updateSessionStore]);

  const handleEffortLevelChange = useCallback(async (level: EffortLevel) => {
    const previousLevel = effortLevel;
    const update = sessionEffortChange(currentModel, level);
    if (update.model) {
      // A Gemini CLI session saved with a combined id runs at the id's suffix.
      // The family id and the chosen effort are written in one update, and the
      // renderer follows only once it lands; a failure leaves the suffix in force.
      if (!await persistSessionMetadataUpdate(window.electronAPI.invoke, sessionId, update)) {
        console.error('[SessionTranscript] Failed to apply effort to legacy Gemini model', { sessionId, model: update.model });
        return;
      }
      setCurrentModel(update.model);
      const stored = store.get(sessionStoreAtom(sessionId));
      if (stored) {
        updateSessionStore({
          sessionId,
          updates: { metadata: { ...(stored.metadata as Record<string, unknown> || {}), ...update.metadata } },
        });
      }
    } else {
      await updateSessionMetadataField(sessionId, 'effortLevel', level, null, updateSessionStore);
    }
    setAgentModeSettings(effortDefaultsAfterChange(level, defaultModel));
    recordEffortChoice({ level, model: update.model ?? currentModel });
    track('ai_effort_level_changed', {
      effort_level: level,
      previous_level: previousLevel,
    });
  }, [sessionId, updateSessionStore, setAgentModeSettings, recordEffortChoice, effortLevel, currentModel, setCurrentModel, defaultModel]);

  const handleThinkingModeChange = useCallback(async (mode: ThinkingMode) => {
    const previousMode = thinkingMode;
    await updateSessionMetadataField(sessionId, 'thinkingMode', mode, null, updateSessionStore);
    // Sticky across sessions: without this the selector reset to "Extended: On"
    // at the start of every new session (GitHub #1034).
    setAgentModeSettings({ defaultThinkingMode: mode });
    track('ai_thinking_mode_changed', {
      thinking_mode: mode,
      previous_mode: previousMode,
      model: currentModel,
    });
  }, [sessionId, updateSessionStore, thinkingMode, currentModel]);

  // OpenCode session role. Persisted per session under the metadata key PR #624
  // introduced, so a session that already carries one keeps it.
  const handleOpenCodeRoleChange = useCallback(async (role: string | null) => {
    await updateSessionMetadataField(sessionId, 'opencodeAgent', role, null, updateSessionStore);
  }, [sessionId, updateSessionStore]);

  const handleCommandSelect = useCallback((command: string) => {
    setDraftInput(command);
    inputRef.current?.focus();
  }, [setDraftInput]);

  // Confirmation handlers
  const handleExitPlanModeApprove = useCallback(async (requestId: string, confirmSessionId: string) => {
    try {
      // Use the unified respondToPromptAtom which persists to DB and notifies provider
      const success = await respondToPrompt({
        sessionId: confirmSessionId,
        promptId: requestId,
        promptType: 'exit_plan_mode_request',
        response: { approved: true },
      });

      if (success) {
        setAiMode('agent');

        // Track exit plan mode response
        track('exit_plan_mode_response', {
          decision: 'approved',
        });
      }
    } catch (error) {
      console.error('[SessionTranscript] Failed to send ExitPlanMode approval:', error);
    }
  }, [respondToPrompt, setAiMode]);

  const handleExitPlanModeDeny = useCallback(async (requestId: string, confirmSessionId: string, feedback?: string) => {
    try {
      // Use the unified respondToPromptAtom which persists to DB and notifies provider
      await respondToPrompt({
        sessionId: confirmSessionId,
        promptId: requestId,
        promptType: 'exit_plan_mode_request',
        response: { approved: false, feedback },
      });

      // Track exit plan mode response
      track('exit_plan_mode_response', {
        decision: 'denied',
        has_feedback: !!feedback,
      });
    } catch (error) {
      console.error('[SessionTranscript] Failed to send ExitPlanMode denial:', error);
    }
  }, [respondToPrompt]);

  const openSessionWithDraft = useCallback((targetSessionId: string, draftInput: string) => {
    if (!workspacePath) {
      console.error('[SessionTranscript] Cannot open session with draft without workspacePath');
      return;
    }

    window.dispatchEvent(new CustomEvent('open-ai-session', {
      detail: {
        sessionId: targetSessionId,
        workspacePath,
        draftInput,
      }
    }));
  }, [workspacePath]);

  // deferredTo is set when the plan is implemented in another session; the
  // provider records it in the tool result so the plan card says so.
  const stopExitPlanModeSession = useCallback(async (requestId: string, confirmSessionId: string, deferredTo?: ExitPlanModeDeferral) => {
    // Mark the prompt as cancelled in DB so it doesn't reappear
    await respondToPrompt({
      sessionId: confirmSessionId,
      promptId: requestId,
      promptType: 'exit_plan_mode_request',
      response: { approved: false, cancelled: true, deferredTo },
    });

    // Cancel the entire agent session - this will abort the waiting ExitPlanMode request
    await window.electronAPI.invoke('ai:cancelRequest', confirmSessionId);
  }, [respondToPrompt]);

  // Handler for "Start new session to implement" option
  // Creates a new session and opens it with a populated draft before stopping the current plan session.
  // The implementation session stays under the planning session in the same container.
  const handleExitPlanModeStartNewSession = useCallback(async (requestId: string, confirmSessionId: string, planFilePath: string) => {
    try {
      const newSessionId = await createChildSession({
        parentSessionId: confirmSessionId,
        workspacePath: workspacePath || '',
        provider: 'claude-code',
        model: defaultModel,
      });

      if (!newSessionId) {
        console.error('[SessionTranscript] Failed to create new implementation session');
        return;
      }

      const basePath = sessionWorktreePath || workspacePath;
      const absolutePlanPath = resolvePlanFilePath(planFilePath, basePath);
      if (!absolutePlanPath && planFilePath) {
        console.warn('[SessionTranscript] Could not resolve plan file path, using raw path in draft:', planFilePath);
      }

      const implementationPrompt = buildPlanImplementationPrompt({
        planFilePath,
        basePath,
      });

      openSessionWithDraft(newSessionId, implementationPrompt);
      await stopExitPlanModeSession(requestId, confirmSessionId, { kind: 'session' });

      track('exit_plan_mode_response', {
        decision: 'start_new_session',
        is_worktree: !!worktreeId,
      });

      console.log('[SessionTranscript] Created new session for implementation:', newSessionId, 'with draft prompt:', implementationPrompt);
    } catch (error) {
      console.error('[SessionTranscript] Failed to start new session for implementation:', error);
    }
  }, [sessionChildren, sessionParentId, workspacePath, worktreeId, onCreateWorktreeSession, createChildSession, sessionWorktreePath, defaultModel, openSessionWithDraft, stopExitPlanModeSession]);

  const handleExitPlanModeCancel = useCallback(async (requestId: string, confirmSessionId: string) => {
    try {
      await stopExitPlanModeSession(requestId, confirmSessionId);

      // Track cancellation
      track('exit_plan_mode_response', {
        decision: 'cancelled',
      });
    } catch (error) {
      console.error('[SessionTranscript] Failed to cancel ExitPlanMode:', error);
    }
  }, [stopExitPlanModeSession]);

  // Note: AskUserQuestion, ToolPermission handlers removed - now handled by inline widgets via InteractiveWidgetHost

  // Set the interactive widget host in the atom - widgets read from here.
  // This provides methods for widgets to call that have access to atoms, callbacks, and analytics.
  //
  // We use a *stable proxy* whose methods read from `liveHostRef` (refreshed
  // every render), and a multi-owner registry (`registerInteractiveWidgetHost`)
  // so two SessionTranscripts displaying the same session -- e.g. one in
  // Files-mode ChatSidebar and one in Agent mode -- can coexist without
  // clobbering each other's host. Without multi-owner, the chat sidebar's
  // host effect unmount/cleanup would null the atom even though the
  // agent-mode transcript is still mounted, leaving the AskUserQuestion
  // widget stuck with no host (header visible, options blank) until the
  // user switched sessions.
  const liveHostRef = useRef<InteractiveWidgetHost | null>(null);
  // Build the live host on every render so its closures stay current.
  const liveHost: InteractiveWidgetHost = {
      sessionId,
      workspacePath: workspacePath || '',
      worktreeId,

      // AskUserQuestion operations
      askUserQuestionSubmit: async (questionId: string, answers: Record<string, string>) => {
        throwUnlessAnswerAccepted(await window.electronAPI.invoke('claude-code:answer-question', { questionId, answers, sessionId }));
        track('ask_user_question_answered', {
          numQuestions: Object.keys(answers).length,
        });
      },
      askUserQuestionCancel: async (questionId: string) => {
        throwUnlessAnswerAccepted(await window.electronAPI.invoke('claude-code:cancel-question', { questionId, sessionId }));
        track('ask_user_question_cancelled');
      },

      // RequestUserInput operations - durable prompt path
      requestUserInputSubmit: async (promptId: string, answers) => {
        throwUnlessAnswerAccepted(await window.electronAPI.invoke('messages:respond-to-prompt', {
          sessionId,
          promptId,
          promptType: 'request_user_input_request' as const,
          response: { answers, cancelled: false },
          respondedBy: 'desktop' as const,
        }));
        // Counts of each field type, no PII.
        const fieldTypeCounts: Record<string, number> = {};
        for (const a of Object.values(answers)) {
          fieldTypeCounts[a.type] = (fieldTypeCounts[a.type] ?? 0) + 1;
        }
        track('request_user_input_answered', {
          numFields: Object.keys(answers).length,
          fieldTypeCounts,
        });
        refreshPendingPrompts(sessionId, { promptType: 'request_user_input_request', promptId });
      },
      requestUserInputCancel: async (promptId: string) => {
        throwUnlessAnswerAccepted(await window.electronAPI.invoke('messages:respond-to-prompt', {
          sessionId,
          promptId,
          promptType: 'request_user_input_request' as const,
          response: { answers: {}, cancelled: true },
          respondedBy: 'desktop' as const,
        }));
        track('request_user_input_cancelled');
        refreshPendingPrompts(sessionId, { promptType: 'request_user_input_request', promptId });
      },

      // ExitPlanMode operations
      exitPlanModeApprove: async (requestId: string) => {
        await handleExitPlanModeApprove(requestId, sessionId);
      },
      exitPlanModeStartNewSession: async (requestId: string, planFilePath: string) => {
        await handleExitPlanModeStartNewSession(requestId, sessionId, planFilePath);
      },
      exitPlanModeDeny: async (requestId: string, feedback?: string) => {
        await handleExitPlanModeDeny(requestId, sessionId, feedback);
      },
      exitPlanModeCancel: async (requestId: string) => {
        await handleExitPlanModeCancel(requestId, sessionId);
      },

      // Tool permission operations
      toolPermissionSubmit: async (requestId: string, response: { decision: 'allow' | 'deny'; scope: 'once' | 'session' | 'always' | 'always-all' }) => {
        await window.electronAPI.invoke('claude-code:answer-tool-permission', {
          requestId,
          sessionId,
          response,
        });

        track('tool_permission_responded', {
          decision: response.decision,
          scope: response.scope,
        });

        // Refresh pending prompts from DB
        refreshPendingPrompts(sessionId);
      },
      toolPermissionCancel: async (requestId: string) => {
        // Try SDK cancel (might fail for old/inactive sessions - that's OK)
        try {
          await window.electronAPI.invoke('claude-code:cancel-tool-permission', {
            requestId,
            sessionId,
          });
        } catch (error) {
          // Debug logging - uncomment if needed
          // console.log('[SessionTranscript] SDK cancel failed (session may be inactive):', error);
        }

        // Always mark as cancelled in DB so it doesn't reappear
        await respondToPrompt({
          sessionId,
          promptId: requestId,
          promptType: 'permission_request',
          response: { decision: 'deny', scope: 'once', cancelled: true },
        });

        // Refresh pending prompts from DB
        refreshPendingPrompts(sessionId);
      },

      // Feedback request operations. Fire-and-forget: send publishes the
      // subjects the author confirmed, creates the request, and returns. The
      // turn does not wait for a recipient.
      feedbackRequestSend: async (payload) =>
        createFeedbackComposeHost({
          workspacePath: workspacePath || '',
          sessionId,
        }).send(payload),
      feedbackRequestCancel: async (draftId: string) =>
        createFeedbackComposeHost({
          workspacePath: workspacePath || '',
          sessionId,
        }).cancel(draftId),

      // The folder every confirmed file subject lands in, chosen before the
      // author commits to sending rather than in a modal afterwards.
      pickFeedbackDestination: (current) => askFeedbackDestination(current),

      // Lets the author see the mockups they are about to send. A draft's
      // artifacts are always unpublished `file` refs -- nothing leaves the
      // machine before approval -- so this is the local-file path, not the
      // collaborative one.
      renderFeedbackArtifactPreview: (entry, artifact) =>
        renderComposeArtifactPreview(entry, artifact, workspacePath || null),
      renderFeedbackArtifactPopover: (popoverProps) =>
        renderComposeArtifactPopover(popoverProps, workspacePath || null),

      // Auto-commit
      autoCommitEnabled,
      setAutoCommitEnabled: (enabled: boolean) => {
        setAutoCommitEnabled(enabled);
      },

      // Usage-limit auto-resume (the rate-limit card's switch)
      usageLimitAutoResumeEnabled,
      setUsageLimitAutoResume: async (enabled: boolean, resetsAtMs: number | null) => {
        const current = workspacePath && resetsAtMs != null ? { sessionId, workspacePath, resetsAtMs } : undefined;
        await window.electronAPI.invoke('wakeup:set-usage-limit-auto-resume', enabled, current);
      },

      // Git commit operations
      gitCommit: async (
        proposalId: string,
        files: string[],
        message: string,
        hunkSelections?: HunkSelection[]
      ) => {
        try {
          // Execute the git commit via IPC
          // Use worktree path for git operations when in a worktree session
          const gitWorkspacePath = sessionWorktreePath || workspacePath;
          const result = await window.electronAPI.invoke(
            'git:commit',
            gitWorkspacePath,
            message,
            files,
            sessionId,
            hunkSelections,
            undefined,
            proposalId
          ) as {
            success: boolean;
            commitHash?: string;
            commitDate?: string;
            error?: string;
            committedFiles?: string[];
            uncommittableFiles?: string[];
            repoResults?: Array<{ repoPath: string; success: boolean; commitHash?: string; error?: string }>;
          };

          // Send response via unified IPC channel for the durable prompt.
          // A real failure (success=false with an error) maps to action='error',
          // not 'cancelled'. 'cancelled' is reserved for the explicit user-cancel
          // path; collapsing failures into 'cancelled' makes the widget render
          // the cancelled state instead of surfacing the error to the user.
          await window.electronAPI.invoke('messages:respond-to-prompt', {
            sessionId,
            promptId: proposalId,
            promptType: 'git_commit_proposal_request' as const,
            response: {
              action: result.success ? 'committed' : 'error',
              commitHash: result.commitHash,
              commitDate: result.commitDate,
              error: result.error,
              // `committedFiles` is what actually landed. Reporting the full
              // input instead tells the agent that a file belonging to no repo
              // -- never staged anywhere -- is committed.
              filesCommitted: result.success ? (result.committedFiles ?? files) : undefined,
              uncommittableFiles: result.uncommittableFiles,
              // A selection spanning repos makes one commit per repo, and
              // `commitHash` is only the first. Without this the rest are
              // invisible to both the widget and the agent.
              repoResults: result.repoResults,
              commitMessage: result.success ? message : undefined,
            },
            respondedBy: 'desktop' as const,
          });

          return result;
        } catch (error) {
          const errorResult = {
            success: false,
            error: error instanceof Error ? error.message : String(error),
          };

          // IPC threw outright. Surface as action='error' for the same reason
          // as above: the user needs to see the failure, not a cancelled state.
          await window.electronAPI.invoke('messages:respond-to-prompt', {
            sessionId,
            promptId: proposalId,
            promptType: 'git_commit_proposal_request' as const,
            response: {
              action: 'error',
              error: errorResult.error,
            },
            respondedBy: 'desktop' as const,
          });

          return errorResult;
        }
      },
      gitCommitCancel: async (proposalId: string) => {
        // Send cancel response via unified IPC
        await window.electronAPI.invoke('messages:respond-to-prompt', {
          sessionId,
          promptId: proposalId,
          promptType: 'git_commit_proposal_request' as const,
          response: {
            action: 'cancelled',
          },
          respondedBy: 'desktop' as const,
        });
      },

      gitFileDiff: async (filePath: string) => {
        try {
          const gitWorkspacePath = sessionWorktreePath || workspacePath;
          const result = await window.electronAPI.invoke(
            'git:file-diff',
            gitWorkspacePath,
            { path: filePath, group: 'working' as const }
          ) as { unifiedDiff: string; isBinary: boolean };
          return { unifiedDiff: result.unifiedDiff, isBinary: result.isBinary };
        } catch (err) {
          console.error('[SessionTranscript] gitFileDiff failed:', err);
          throw err;
        }
      },

      sessionFileDiff: async (filePath: string) => {
        try {
          const gitWorkspacePath = sessionWorktreePath || workspacePath;
          const result = await window.electronAPI.invoke(
            'session:file-diff',
            gitWorkspacePath,
            sessionId,
            filePath
          ) as { unifiedDiff: string; source: string };
          // `source: 'none'` means no pre-edit baseline for this session, so
          // there is nothing to attribute and every hunk stays checked.
          return result?.unifiedDiff ? { unifiedDiff: result.unifiedDiff } : null;
        } catch (err) {
          console.error('[SessionTranscript] sessionFileDiff failed:', err);
          return null;
        }
      },

      // Diff peek popover size (persisted via AI settings)
      diffPeekSize,
      setDiffPeekSize: (size: { width: number; height: number }) => {
        setDiffPeekSize(size);
      },

      // Super Loop blocked feedback
      superLoopBlockedFeedback: async (feedback: string) => {
        try {
          // 1. Look up the super loop ID for this session
          const iterationResult = await window.electronAPI.invoke(
            'super-loop:get-iteration-by-session',
            sessionId
          ) as { success: boolean; iteration?: { superLoopId: string } | null };

          if (!iterationResult?.success || !iterationResult.iteration) {
            return { success: false, error: 'Could not find Super Loop for this session' };
          }

          const superLoopId = iterationResult.iteration.superLoopId;

          // 2. Send feedback message to the same session
          const feedbackMessage = `The user has provided feedback to help overcome the blockers:\n\n${feedback}\n\nProcess this feedback. Then call the super_loop_progress_update tool with status "running" to clear the blocked state and include a learning entry summarizing the user's feedback.`;

          // 3. Set up stream completion listener using centralized atom signal
          // (avoids dynamic IPC subscriptions which cause memory leaks)
          const signalAtom = streamCompletionSignalAtom(sessionId);
          const initialSignal = store.get(signalAtom);
          const streamComplete = new Promise<void>((resolve) => {
            // Check if signal already advanced (unlikely but safe)
            if (store.get(signalAtom) !== initialSignal) {
              resolve();
              return;
            }
            const unsub = store.sub(signalAtom, () => {
              unsub();
              resolve();
            });
          });

          // 4. Send the message
          await window.electronAPI.invoke(
            'ai:sendMessage',
            feedbackMessage,
            { inputType: 'user' },
            sessionId,
            workspacePath
          );

          // 5. Wait for Claude to finish processing
          await streamComplete;

          // 6. Continue the blocked loop
          await window.electronAPI.invoke(
            'super-loop:continue-blocked',
            superLoopId,
            feedback
          );

          track('super_loop_blocked_feedback_submitted', {
            superLoopId,
            feedbackLength: feedback.length,
          });

          return { success: true };
        } catch (error) {
          console.error('[SessionTranscript] superLoopBlockedFeedback failed:', error);
          return {
            success: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },

      getAttachmentStagingGitignoreStatus: async () => {
        return window.electronAPI.invoke(
          'attachment:workspace-staging-status',
          workspacePath,
        );
      },
      retryAttachmentStaging: async (prompt, blockedAttachments, addGitignore) => {
        try {
          const result = await window.electronAPI.invoke('attachment:retry-in-workspace', {
            workspacePath,
            sessionId,
            attachments: blockedAttachments,
            addGitignore,
          }) as { success: boolean; attachments?: ChatAttachment[]; error?: string };
          if (!result.success || !result.attachments) {
            return { success: false, error: result.error ?? 'Failed to re-stage attachments' };
          }

          setDraftInput(prompt);
          setDraftAttachments(result.attachments);
          await Promise.resolve();
          await handleSend();
          return { success: true };
        } catch (error) {
          return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
      openAttachmentSettings: () => {
        store.set(openSettingsCommandAtom, {
          category: 'agent-features',
          scope: 'application',
          anchor: 'attachment-staging-settings',
          timestamp: Date.now(),
        });
      },

      // Common operations
      ownsExtensionToolWindow: () => window.electronAPI.invoke(
        'extensions:owns-tool-window', workspacePath, sessionWorktreePath ?? undefined,
      ),
      openFile: async (filePath: string) => {
        if (onFileClick) {
          onFileClick(filePath);
        } else {
          await window.electronAPI.invoke('workspace:open-file', { workspacePath, filePath });
        }
      },
      openPage: (uri: string) => openAgentEditedPage(uri, workspacePath || ''),
      revealCommandTerminal: (owner) => revealOwnedTerminal({ workspacePath: workspacePath || '', ...owner }),
      trackEvent: (eventName: string, properties?: Record<string, unknown>) => {
        track(eventName, properties);
      },
  };
  liveHostRef.current = liveHost;

  useEffect(() => {
    // Stable proxy: identity is fixed for the lifetime of this {sessionId,
    // workspacePath, worktreeId} tuple. Methods delegate to the live ref so
    // closures stay current without re-registering the host on every render.
    const proxy: InteractiveWidgetHost = {
      get sessionId() { return liveHostRef.current?.sessionId ?? sessionId; },
      get workspacePath() { return liveHostRef.current?.workspacePath ?? (workspacePath || ''); },
      get worktreeId() { return liveHostRef.current?.worktreeId ?? worktreeId; },
      get autoCommitEnabled() { return liveHostRef.current?.autoCommitEnabled ?? false; },
      get usageLimitAutoResumeEnabled() { return liveHostRef.current?.usageLimitAutoResumeEnabled ?? false; },
      get diffPeekSize() { return getDiffPeekSizeForInteractiveWidgetHost(liveHostRef.current); },
      askUserQuestionSubmit: (...args) => liveHostRef.current!.askUserQuestionSubmit(...args),
      askUserQuestionCancel: (...args) => liveHostRef.current!.askUserQuestionCancel(...args),
      requestUserInputSubmit: (...args) => liveHostRef.current!.requestUserInputSubmit(...args),
      requestUserInputCancel: (...args) => liveHostRef.current!.requestUserInputCancel(...args),
      exitPlanModeApprove: (...args) => liveHostRef.current!.exitPlanModeApprove(...args),
      exitPlanModeStartNewSession: (...args) => liveHostRef.current!.exitPlanModeStartNewSession(...args),
      exitPlanModeDeny: (...args) => liveHostRef.current!.exitPlanModeDeny(...args),
      exitPlanModeCancel: (...args) => liveHostRef.current!.exitPlanModeCancel(...args),
      toolPermissionSubmit: (...args) => liveHostRef.current!.toolPermissionSubmit(...args),
      toolPermissionCancel: (...args) => liveHostRef.current!.toolPermissionCancel(...args),
      feedbackRequestSend: (...args) => liveHostRef.current!.feedbackRequestSend!(...args),
      feedbackRequestCancel: (...args) => liveHostRef.current!.feedbackRequestCancel!(...args),
      pickFeedbackDestination: (...args) => liveHostRef.current!.pickFeedbackDestination!(...args),
      renderFeedbackArtifactPreview: (...args) => liveHostRef.current!.renderFeedbackArtifactPreview!(...args),
      renderFeedbackArtifactPopover: (...args) => liveHostRef.current!.renderFeedbackArtifactPopover!(...args),
      setAutoCommitEnabled: (...args) => liveHostRef.current!.setAutoCommitEnabled(...args),
      setUsageLimitAutoResume: (...args) => liveHostRef.current!.setUsageLimitAutoResume!(...args),
      gitCommit: (...args) => liveHostRef.current!.gitCommit(...args),
      gitCommitCancel: (...args) => liveHostRef.current!.gitCommitCancel(...args),
      gitFileDiff: (...args) => liveHostRef.current!.gitFileDiff!(...args),
      setDiffPeekSize: (...args) => liveHostRef.current!.setDiffPeekSize!(...args),
      superLoopBlockedFeedback: (...args) => liveHostRef.current!.superLoopBlockedFeedback(...args),
      getAttachmentStagingGitignoreStatus: (...args) => liveHostRef.current!.getAttachmentStagingGitignoreStatus!(...args),
      retryAttachmentStaging: (...args) => liveHostRef.current!.retryAttachmentStaging!(...args),
      openAttachmentSettings: (...args) => liveHostRef.current!.openAttachmentSettings!(...args),
      ownsExtensionToolWindow: () => liveHostRef.current!.ownsExtensionToolWindow!(),
      openFile: (...args) => liveHostRef.current!.openFile(...args),
      openPage: (...args) => liveHostRef.current!.openPage!(...args),
      revealCommandTerminal: (...args) => liveHostRef.current!.revealCommandTerminal!(...args),
      trackEvent: (...args) => liveHostRef.current!.trackEvent(...args),
    };

    registerInteractiveWidgetHost(sessionId, proxy);
    return () => {
      unregisterInteractiveWidgetHost(sessionId, proxy);
    };
  }, [sessionId, workspacePath, worktreeId, sessionWorktreePath]);

  // Feature flags
  const enableSlashCommands = supportsWorkspaceSlashCommands(provider);
  const enableAttachments = true;
  const enableHistoryNavigation = true;

  // Extra content rendered in the empty-session panel: an inline contextual
  // tip (any provider) above the slash command suggestions (claude-code
  // only). InlineTipDisplay registers itself with TipProvider so tips only
  // activate while this surface is mounted.
  const renderEmptyExtra = React.useCallback(() => {
    if (messages.length > 0) return null;
    return (
      <div className="rich-transcript-empty-extras w-full max-w-[640px] flex flex-col items-center gap-6">
        <InlineTipDisplay
          onInsertPrompt={handleCommandSelect}
          slashCommands={provider === 'claude-code'}
          surfaceKey={sessionId}
        />
        {provider === 'claude-code' && (
          <SlashCommandSuggestions
            provider={provider}
            hasMessages={false}
            workspacePath={workspacePath}
            sessionId={sessionId}
            onCommandSelect={handleCommandSelect}
          />
        )}
      </div>
    );
  }, [provider, messages.length, workspacePath, sessionId, handleCommandSelect]);

  // When a tip is being shown in the empty panel, hide the generic
  // "ready to assist with" help block so the tip is the focal point.
  const activeTipId = useAtomValue(activeTipIdAtom);
  const hideEmptyHelp = activeTipId !== null && messages.length === 0;

  // Scroll-to-teammate: when the atom fires for this session, find the spawn
  // message and scroll the transcript to it.
  const scrollToTeammate = useAtomValue(scrollToTeammateAtom);
  const setScrollToTeammate = useSetAtom(scrollToTeammateAtom);
  useEffect(() => {
    if (!scrollToTeammate || scrollToTeammate.sessionId !== sessionId) return;
    const { agentId } = scrollToTeammate;

    // Find the Task tool call that spawned this agent and map to the visible row index.
    // In RichTranscriptView, tool messages are rendered with the NEXT assistant message.
    const findVisibleSpawnIndex = (): number | null => {
      const msgs = messages;
      for (let i = 0; i < msgs.length; i++) {
        const msg = msgs[i];
        if (msg.type !== 'subagent') {
          continue;
        }

        const resultText = msg.subagent?.resultSummary ?? '';
        const agentIdFromResult = resultText.match(/\bagent_id:\s*([^\s,;]+)/i)?.[1]?.replace(/^[`"'([{]+|[`"',.;:)\]}]+$/g, '');

        const isMatch =
          msg.subagentId === agentId ||
          agentIdFromResult === agentId ||
          resultText.includes(`agent_id: ${agentId}`);
        if (!isMatch) {
          continue;
        }

        // Tool rows are hidden when followed by an assistant row; scroll to that visible assistant.
        let targetIdx = i + 1;
        while (targetIdx < msgs.length && isToolLikeMessage(msgs[targetIdx])) {
          targetIdx++;
        }
        if (targetIdx < msgs.length && msgs[targetIdx].type === 'assistant_message') {
          return targetIdx;
        }

        // Orphaned tool messages render at their own index.
        return i;
      }

      return null;
    };

    const targetIdx = findVisibleSpawnIndex();
    if (targetIdx === null) {
      // Keep pending request so it can resolve when messages update.
      return;
    }

    transcriptPanelRef.current?.scrollToMessage(targetIdx);
    setScrollToTeammate(null);
  }, [scrollToTeammate, setScrollToTeammate, sessionId, messages]);

  // Scroll-to-message: when PromptQuickOpen selects a prompt, scroll to the
  // matching user message by timestamp.
  const scrollToMessage = useAtomValue(scrollToMessageAtom);
  const setScrollToMessage = useSetAtom(scrollToMessageAtom);
  useEffect(() => {
    if (!scrollToMessage || scrollToMessage.sessionId !== sessionId) return;
    const { timestamp } = scrollToMessage;

    // Find the user message whose timestamp matches the prompt's createdAt.
    const targetIdx = messages.findIndex(msg =>
      msg.type === 'user_message' && Math.abs((msg.createdAt?.getTime() || 0) - timestamp) < 1000
    );

    if (targetIdx === -1) {
      // Messages may not be loaded yet; keep the request pending.
      return;
    }

    // Use double-RAF to run AFTER the auto-scroll-to-bottom effect in
    // RichTranscriptView (which uses a single RAF on messages change).
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        transcriptPanelRef.current?.scrollToMessage(targetIdx);
      });
    });
    setScrollToMessage(null);
  }, [scrollToMessage, setScrollToMessage, sessionId, messages]);

  useEffect(() => {
    if (!import.meta.env.DEV || !sessionData) return;

    const nextState = {
      messageCount: sessionData.messages?.length ?? 0,
      messageRef: sessionData.messages,
      tokenUsageRef: tokenUsage,
      tokenUsageSummary: JSON.stringify(tokenUsage ?? null),
      provider,
      isProcessing,
      hasPendingInteractivePrompt,
      aiMode,
      currentModel,
      isArchived,
      pendingReviewFilesRef: pendingReviewFiles,
      pendingReviewFilesSummary: JSON.stringify(Array.from(pendingReviewFiles).sort()),
      pendingPromptsCount: pendingPrompts.length,
      queuedPromptsCount: queuedPrompts.length,
      todosRef: todos,
      todosSummary: JSON.stringify(todos),
      sessionErrorRef: sessionError,
      promptAdditionsRef: promptAdditions,
      currentPhase,
      appStartTime,
      scrollToTeammateTarget: scrollToTeammate ? `${scrollToTeammate.sessionId}:${scrollToTeammate.agentId}` : null,
      scrollToMessageTarget: scrollToMessage ? `${scrollToMessage.sessionId}:${scrollToMessage.timestamp}` : null,
      sessionStatus: sessionData.metadata?.sessionStatus,
      metadataTeammatesRef: metadataTeammates,
      metadataTeammatesSummary: summarizeTeammates(metadataTeammates),
      additionalTeammatesRef: additionalTeammates,
      additionalTeammatesSummary: summarizeTeammates(additionalTeammates),
      mergedTeammatesRef: transcriptTeammates,
      mergedTeammatesSummary: summarizeTeammates(transcriptTeammates),
      updatedAt: sessionData.updatedAt,
    };

    const previous = previousRenderRef.current;
    if (!previous) {
      emitSessionRenderTrace('initial', {
        sessionId,
        messageCount: nextState.messageCount,
        tokenUsage: nextState.tokenUsageSummary,
        provider: nextState.provider,
        isProcessing: nextState.isProcessing,
        hasPendingInteractivePrompt: nextState.hasPendingInteractivePrompt,
        aiMode: nextState.aiMode,
        currentModel: nextState.currentModel,
        isArchived: nextState.isArchived,
        pendingReviewFiles: nextState.pendingReviewFilesSummary,
        pendingPromptsCount: nextState.pendingPromptsCount,
        queuedPromptsCount: nextState.queuedPromptsCount,
        todos: nextState.todosSummary,
        hasSessionError: Boolean(nextState.sessionErrorRef),
        hasPromptAdditions: Boolean(nextState.promptAdditionsRef),
        currentPhase: nextState.currentPhase,
        appStartTime: nextState.appStartTime,
        scrollToTeammateTarget: nextState.scrollToTeammateTarget,
        scrollToMessageTarget: nextState.scrollToMessageTarget,
        sessionStatus: nextState.sessionStatus,
        metadataTeammates: nextState.metadataTeammatesSummary,
        additionalTeammates: nextState.additionalTeammatesSummary,
        mergedTeammates: nextState.mergedTeammatesSummary,
        updatedAt: nextState.updatedAt,
      });
    } else {
      const reasons: string[] = [];
      if (previous.messageRef !== nextState.messageRef) reasons.push(`messages-ref ${previous.messageCount}->${nextState.messageCount}`);
      if (previous.tokenUsageRef !== nextState.tokenUsageRef) reasons.push(`tokenUsage ${previous.tokenUsageSummary}->${nextState.tokenUsageSummary}`);
      if (previous.provider !== nextState.provider) reasons.push(`provider ${String(previous.provider)}->${String(nextState.provider)}`);
      if (previous.isProcessing !== nextState.isProcessing) reasons.push(`isProcessing ${String(previous.isProcessing)}->${String(nextState.isProcessing)}`);
      if (previous.hasPendingInteractivePrompt !== nextState.hasPendingInteractivePrompt) reasons.push(`pendingInteractivePrompt ${String(previous.hasPendingInteractivePrompt)}->${String(nextState.hasPendingInteractivePrompt)}`);
      if (previous.aiMode !== nextState.aiMode) reasons.push(`aiMode ${String(previous.aiMode)}->${String(nextState.aiMode)}`);
      if (previous.currentModel !== nextState.currentModel) reasons.push(`currentModel ${String(previous.currentModel)}->${String(nextState.currentModel)}`);
      if (previous.isArchived !== nextState.isArchived) reasons.push(`isArchived ${String(previous.isArchived)}->${String(nextState.isArchived)}`);
      if (previous.pendingReviewFilesRef !== nextState.pendingReviewFilesRef) reasons.push(`pendingReviewFiles ${previous.pendingReviewFilesSummary}->${nextState.pendingReviewFilesSummary}`);
      if (previous.pendingPromptsCount !== nextState.pendingPromptsCount) reasons.push(`pendingPrompts ${previous.pendingPromptsCount}->${nextState.pendingPromptsCount}`);
      if (previous.queuedPromptsCount !== nextState.queuedPromptsCount) reasons.push(`queuedPrompts ${previous.queuedPromptsCount}->${nextState.queuedPromptsCount}`);
      if (previous.todosRef !== nextState.todosRef) reasons.push(`todos ${previous.todosSummary}->${nextState.todosSummary}`);
      if (previous.sessionErrorRef !== nextState.sessionErrorRef) reasons.push(`sessionError ${String(Boolean(previous.sessionErrorRef))}->${String(Boolean(nextState.sessionErrorRef))}`);
      if (previous.promptAdditionsRef !== nextState.promptAdditionsRef) reasons.push(`promptAdditions ${String(Boolean(previous.promptAdditionsRef))}->${String(Boolean(nextState.promptAdditionsRef))}`);
      if (previous.currentPhase !== nextState.currentPhase) reasons.push(`currentPhase ${String(previous.currentPhase)}->${String(nextState.currentPhase)}`);
      if (previous.appStartTime !== nextState.appStartTime) reasons.push(`appStartTime ${String(previous.appStartTime)}->${String(nextState.appStartTime)}`);
      if (previous.scrollToTeammateTarget !== nextState.scrollToTeammateTarget) reasons.push(`scrollToTeammate ${String(previous.scrollToTeammateTarget)}->${String(nextState.scrollToTeammateTarget)}`);
      if (previous.scrollToMessageTarget !== nextState.scrollToMessageTarget) reasons.push(`scrollToMessage ${String(previous.scrollToMessageTarget)}->${String(nextState.scrollToMessageTarget)}`);
      if (previous.sessionStatus !== nextState.sessionStatus) reasons.push(`sessionStatus ${String(previous.sessionStatus)}->${String(nextState.sessionStatus)}`);
      if (previous.metadataTeammatesRef !== nextState.metadataTeammatesRef) reasons.push(`metadata-teammates ${previous.metadataTeammatesSummary}->${nextState.metadataTeammatesSummary}`);
      if (previous.additionalTeammatesRef !== nextState.additionalTeammatesRef) reasons.push(`additional-teammates ${previous.additionalTeammatesSummary}->${nextState.additionalTeammatesSummary}`);
      if (previous.mergedTeammatesRef !== nextState.mergedTeammatesRef) reasons.push(`merged-teammates ${previous.mergedTeammatesSummary}->${nextState.mergedTeammatesSummary}`);
      if (previous.updatedAt !== nextState.updatedAt) reasons.push(`updatedAt ${String(previous.updatedAt)}->${String(nextState.updatedAt)}`);
      emitSessionRenderTrace('render', {
        sessionId,
        reasons,
        messageCount: nextState.messageCount,
        tokenUsage: nextState.tokenUsageSummary,
        provider: nextState.provider,
        isProcessing: nextState.isProcessing,
        hasPendingInteractivePrompt: nextState.hasPendingInteractivePrompt,
        aiMode: nextState.aiMode,
        currentModel: nextState.currentModel,
        isArchived: nextState.isArchived,
        pendingReviewFiles: nextState.pendingReviewFilesSummary,
        pendingPromptsCount: nextState.pendingPromptsCount,
        queuedPromptsCount: nextState.queuedPromptsCount,
        todos: nextState.todosSummary,
        hasSessionError: Boolean(nextState.sessionErrorRef),
        hasPromptAdditions: Boolean(nextState.promptAdditionsRef),
        currentPhase: nextState.currentPhase,
        appStartTime: nextState.appStartTime,
        scrollToTeammateTarget: nextState.scrollToTeammateTarget,
        scrollToMessageTarget: nextState.scrollToMessageTarget,
        sessionStatus: nextState.sessionStatus,
        metadataTeammates: nextState.metadataTeammatesSummary,
        additionalTeammates: nextState.additionalTeammatesSummary,
        mergedTeammates: nextState.mergedTeammatesSummary,
        updatedAt: nextState.updatedAt,
      });
    }

    previousRenderRef.current = nextState;
  }, [
    sessionId,
    sessionData,
    tokenUsage,
    provider,
    isProcessing,
    hasPendingInteractivePrompt,
    aiMode,
    currentModel,
    isArchived,
    pendingReviewFiles,
    pendingPrompts,
    queuedPrompts,
    todos,
    sessionError,
    promptAdditions,
    currentPhase,
    appStartTime,
    scrollToTeammate,
    scrollToMessage,
    metadataTeammates,
    additionalTeammates,
    transcriptTeammates,
  ]);

  // Sign-in actions for the transcript's login widget. The runtime widget
  // takes them as props (through this context) and never reads Electron atoms.
  const startClaudeSignIn = useSetAtom(startClaudeSignInAtom);
  const createNewSessionForAgent = useSetAtom(createNewSessionActionAtom);
  const readinessById = useAtomValue(agentReadinessByIdAtom);
  const loginRequiredActions = useMemo<LoginRequiredActions>(() => ({
    onSignIn: () => { void startClaudeSignIn('transcript_login_widget'); },
    // A started session cannot change agent, so "use another agent" opens a
    // new session on it. Only in Agent mode, where sessions are first-class.
    readyAgents: mode === 'agent'
      ? otherReadyAgents(readinessById, 'claude-code')
        .filter((agent) => FIRST_SESSION_FALLBACK_MODELS[agent.id])
        .map((agent) => ({
          id: agent.id,
          label: agent.label,
          onUse: () => { void createNewSessionForAgent({ model: FIRST_SESSION_FALLBACK_MODELS[agent.id] }); },
        }))
      : [],
  }), [mode, readinessById, startClaudeSignIn, createNewSessionForAgent]);

  // Loading state
  if (!sessionData) {
    if (!isDataLoading && loadError) {
      return (
        <div
          className="session-load-error flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-[var(--nim-text-muted)]"
          data-session-id={sessionId}
        >
          <div className="session-load-error-title text-[var(--nim-text)]">Couldn't load this session</div>
          <div className="session-load-error-detail max-w-[560px] break-words text-xs select-text">{loadError}</div>
          <button
            type="button"
            className="session-load-error-retry nim-btn-secondary px-3 py-1.5 rounded text-sm"
            onClick={() => {
              if (workspacePath) loadSessionData({ sessionId, workspacePath });
            }}
          >
            Try again
          </button>
        </div>
      );
    }
    return (
      <div
        style={{
          flex: 1,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--nim-text-muted)',
        }}
        data-session-id={sessionId}
      >
        {isDataLoading ? 'Loading session...' : 'Session not found'}
      </div>
    );
  }

  return (
    <LoginRequiredActionsContext.Provider value={loginRequiredActions}>
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: 1, overflow: 'hidden', minHeight: 0 }}
      data-session-id={sessionId}
    >
      <AskedByProjectNotice sessionId={sessionId} />

      {/* NIM-852: install notice at the top of the transcript when the genuine
          `claude` CLI isn't installed. Shown in every layout (outside the
          collapse gate); the raw-terminal drawer below is replaced with the
          panel variant. */}
      {provider === 'claude-code-cli' && claudeCliInstalled === false && (
        <ClaudeCliNotInstalledNotice variant="banner" />
      )}

      {/* Gemini turn blocked on the Antigravity CLI: install or sign in. */}
      {provider === 'antigravity-gemini-agent' && (
        <AgyRequiredNotice sessionId={sessionId} workspacePath={workspacePath} />
      )}

      {/* Main transcript area - hidden when collapsed.
          claude-code-cli (NIM-806, Phase 3 / B3): the rich transcript renders
          HERE too — proxy-observed assistant turns + user prompts flow into
          `sessionMessagesAtom` and durable-prompt widgets render inline (the
          synthetic interactive-prompt rows project the same way the SDK path's
          tool_use blocks do). The genuine TUI sits in the collapsible drawer
          below. */}
      {!collapseTranscript && (
        <div
          style={{
            flex: 1,
            overflow: 'hidden',
            // NIM-824: when the CLI drawer is expanded below, keep a usable
            // transcript floor — the drawer's fixed-height band used to
            // flex-starve the transcript to ~0px in small Split-mode layouts.
            minHeight:
              provider === 'claude-code-cli' && cliSessionCommitted && cliTerminalExpanded
                ? 120
                : 0,
          }}
        >
          <McpAppToolCardContext.Provider value={isArchived ? archivedMcpApps : activeMcpApps}>
          <AgentTranscriptPanel
            ref={transcriptPanelRef}
            sessionId={sessionId}
            sessionData={sessionData}
            todos={todos}
            isProcessing={isLoading}
            ownsExtensionToolTurn={ownsExtensionToolTurn}
            hasPendingInteractivePrompt={hasPendingInteractivePrompt}
            pendingQuestionPrompts={pendingPrompts}
            apiRetry={apiRetry}
            onFileClick={handleFileClick}
            onOpenSession={handleOpenSession}
            onForkFromMessage={canForkFromMessage ? handleForkFromMessage : undefined}
            hideSidebar={hideSidebar || mode === 'chat'}
            showFloatingActions={mode === 'agent'}
            workspacePath={workspacePath}
            initialSettings={{
              showToolCalls: chatShowToolCalls,
              showMessageTimes: chatShowMessageTimes,
              compactMode: false,
              collapseTools: false,
              showThinking: true,
              showSessionInit: false
            }}
            renderEmptyExtra={renderEmptyExtra}
            hideEmptyHelp={hideEmptyHelp}
            isArchived={isArchived}
            onCloseAndArchive={handleCloseAndArchive}
            onUnarchive={handleUnarchive}
            readFile={readFile}
            fileEdits={sessionFileEdits}
            renderFilesHeader={mode === 'agent' ? () => (
              <>
                <WakeupBanner sessionId={sessionId} />
                <PendingReviewBanner workspacePath={workspacePath} sessionId={sessionId} />
              </>
            ) : undefined}
            pendingReviewFiles={pendingReviewFiles}
            groupByDirectory={groupByDirectory}
            onGroupByDirectoryChange={setGroupByDirectory}
            onOpenInExternalEditor={hasExternalEditor ? handleOpenInExternalEditor : undefined}
            externalEditorName={externalEditorName}
            onCompact={compactionSupport === 'unsupported' ? undefined : handleCompact}
            promptAdditions={showPromptAdditions ? promptAdditions : null}
            currentTeammates={transcriptTeammates}
            waitingForNoun={waitingForNoun}
            backgroundTasks={isProcessing && backgroundTasks?.length ? backgroundTasks : undefined}
            appStartTime={appStartTime ?? undefined}
            renderEmbeddedFile={renderEmbeddedFile}
            canEmbedFile={canEmbedFile}
            loadToolCallDiffs={loadToolCallDiffs}
            currentPhase={currentPhase}
            phaseColumns={SESSION_PHASE_COLUMNS}
            onSetPhase={handleSetPhase}
          />
          </McpAppToolCardContext.Provider>
        </div>
      )}

      {/* claude-code-cli (NIM-806, Phase 3): collapsible "raw terminal" drawer
          hosting the genuine interactive TUI. It stays mounted whether expanded
          or collapsed (so the PTY survives a collapse) — only its height toggles.
          Default expanded so the strip's IntersectionObserver fires and the CLI
          spawns; TerminalPanel latches, so collapsing afterward keeps it alive.
          The input box still routes keystrokes to this PTY.
          Gated on cliSessionCommitted: a brand-new empty CLI session defers the
          spawn (and keeps the model picker visible) until the user sends the
          first prompt, so they can still switch provider beforehand.
          NOT gated on collapseTranscript (NIM-824): Files layout mode collapses
          the transcript but must keep the terminal reachable — previously the
          whole drawer unmounted and there was no way to get to the TUI. */}
      {provider === 'claude-code-cli' && cliSessionCommitted && claudeCliInstalled === false && (
        // NIM-852: not installed — render the panel notice in place of the drawer
        // so the terminal strip never mounts (no spawn / `command not found`).
        <div
          className="claude-cli-terminal-drawer claude-cli-terminal-drawer--not-installed"
          style={{
            display: 'flex',
            flexDirection: 'column',
            flex: '0 0 auto',
            minHeight: 120,
            borderTop: '1px solid var(--nim-border)',
          }}
        >
          <ClaudeCliNotInstalledNotice variant="panel" />
        </div>
      )}
      {provider === 'claude-code-cli' && cliSessionCommitted && claudeCliInstalled !== false && (
        <div
          ref={cliTerminalDrawerRef}
          className="claude-cli-terminal-drawer"
          style={{
            position: 'relative',
            display: 'flex',
            flexDirection: 'column',
            borderTop: '1px solid var(--nim-border)',
            // Expanded: resizable, persisted px height — but shrinkable and
            // capped (NIM-824) so a small session area can't be fully consumed
            // by the drawer (it flex-starved the transcript to ~0px in Split
            // mode). Collapsed: just the header bar.
            flex: cliTerminalExpanded ? `0 1 ${cliTerminalHeight}px` : '0 0 auto',
            maxHeight: cliTerminalExpanded ? `min(${cliTerminalHeight}px, 70%)` : undefined,
            minHeight: 0,
            overflow: 'hidden',
          }}
        >
          {/* Vertical resize handle (NIM-812). Sits on the top border; drag up to
              grow. Only interactive while expanded. */}
          {cliTerminalExpanded && (
            <div
              className="claude-cli-terminal-drawer-resize-handle"
              onMouseDown={handleCliTerminalResizeMouseDown}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                height: 4,
                cursor: 'ns-resize',
                zIndex: 10,
                background: cliTerminalResizing ? 'var(--nim-primary)' : 'transparent',
              }}
            />
          )}
          <button
            type="button"
            className="claude-cli-terminal-drawer-toggle"
            onClick={handleToggleCliTerminal}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '4px 8px',
              background: 'var(--nim-bg-secondary)',
              border: 'none',
              borderBottom: cliTerminalExpanded ? '1px solid var(--nim-border)' : 'none',
              color: 'var(--nim-text-muted)',
              fontSize: 11,
              cursor: 'pointer',
              textAlign: 'left',
              flex: '0 0 auto',
            }}
            title={cliTerminalExpanded ? 'Collapse raw terminal' : 'Expand raw terminal'}
          >
            <span style={{ transform: cliTerminalExpanded ? 'rotate(90deg)' : 'none', transition: 'transform 0.1s' }}>
              ▶
            </span>
            <span>Raw terminal</span>
          </button>
          {/* Keep the strip mounted always (PTY lifecycle); hide only its body when
              collapsed. The strip observes the always-on-screen drawer root
              (cliTerminalDrawerRef), so the CLI still spawns while collapsed. */}
          <div
            style={{
              flex: 1,
              minHeight: 0,
              overflow: 'hidden',
              display: cliTerminalExpanded ? 'flex' : 'none',
              flexDirection: 'column',
            }}
          >
            <ClaudeCliTerminalStrip
              sessionId={sessionId}
              workspacePath={workspacePath}
              model={currentModel ?? undefined}
              focusNonce={cliTerminalFocusNonce}
              observeRef={cliTerminalDrawerRef}
            />
          </div>
        </div>
      )}

      {/* Wakeup + pending review banners - only in chat mode, hidden when collapsed */}
      {mode === 'chat' && !collapseTranscript && (
        <>
          <McpLockdownBanner provider={typeof provider === 'string' ? provider : undefined} />
          <WakeupBanner sessionId={sessionId} />
          <PendingReviewBanner workspacePath={workspacePath} sessionId={sessionId} />
        </>
      )}

      {/* Edited files gutter at bottom - only in chat mode, hidden when collapsed */}
      {mode === 'chat' && !collapseTranscript && (
        <FileGutter
          sessionId={sessionId}
          workspacePath={workspacePath}
          type="edited"
          onFileClick={handleFileClick}
          pendingReviewFiles={pendingReviewFiles}
        />
      )}

      {/* Queue display */}
      {unconfirmedSteers.length > 0 && (
        <div role="alert" className="unconfirmed-steers px-3 py-2 text-sm text-nim-primary bg-nim-secondary">
          Codex may have received the following text. It was not queued. Check before resending.
          <div className="select-text whitespace-pre-wrap break-words max-h-[20vh] overflow-y-auto">
            {unconfirmedSteers.map((text, i) => <p key={i}>{text}</p>)}
          </div>
          <button type="button" className="text-nim-accent" onClick={() => setUnconfirmedSteers([])}>Dismiss</button>
        </div>
      )}
      <SideQuestionCard sessionId={sessionId} />
      <PromptQueueList
        queue={queuedPrompts}
        onCancel={handleCancelQueuedPrompt}
        onEdit={handleEditQueuedPrompt}
        onSendNow={isLoading && !isClaudeCliTerminalSession(provider) ? handleSendNowQueuedPrompt : undefined}
        stopped={stoppedPrompts}
        onDismissStopped={handleDismissStoppedPrompt}
        onEditStopped={handleEditStoppedPrompt}
      />

      {/* Note: All interactive prompts (ToolPermission, ExitPlanMode, AskUserQuestion) use inline widgets in transcript */}

      {/* Agent sign-in strip: only when the selected agent is known signed
          out (never on 'unknown'). The agent can be swapped only before the
          session has started. */}
      {!isArchived && (
        <AgentReadinessStrip
          model={typeof currentModel === 'string' ? currentModel : null}
          surface={mode === 'chat' ? 'files_chat' : 'agent_session'}
          onSwitchModel={sessionHasMessages ? undefined : handleModelChange}
        />
      )}

      {/* Input area — wrapped so the draftInput subscription doesn't
          re-render the entire SessionTranscript on every keystroke. */}
      <SessionAIInput
        ref={inputRef}
        testId={mode === 'chat' ? 'files-mode-chat-input' : 'agent-mode-chat-input'}
        analyticsPlacement={mode === 'chat' ? 'files_chat' : 'agent_session'}
        onSend={handleSend}
        onCancel={handleCancel}
        isLoading={isLoading}
        workspacePath={workspacePath}
        sessionId={sessionId}
        enableAttachments={enableAttachments}
        onAttachmentAdd={handleAttachmentAdd}
        onAttachmentRemove={handleAttachmentRemove}
        enableSlashCommands={enableSlashCommands}
        onNavigateHistory={enableHistoryNavigation ? handleNavigateHistory : undefined}
        placeholder={
          // Undefined lets AIInput build the default, which names the configured send key.
          mode === 'chat'
            ? "Ask a question. @ for files, @@ for sessions, / for commands"
            : isLoading && !isClaudeCliTerminalSession(provider)
              && resolveBusySendAction(busySendBehavior, { midTurnInput: providerTakesMidTurnInput, hasAttachments: false }) !== 'queue'
              // #1978: name what Enter does when the user chose something other than queueing.
              ? BUSY_SEND_PLACEHOLDERS[resolveBusySendAction(busySendBehavior, { midTurnInput: providerTakesMidTurnInput, hasAttachments: false })]
              : undefined
        }
        mode={aiMode as AIMode}
        onModeChange={handleAIModeChange}
        currentModel={currentModel}
        // claude-code-cli (NIM-806): the genuine CLI supports `/model <alias>`
        // as a direct setter, so the picker now RETUNES a committed CLI session
        // (handleModelChange routes through `claude-cli:set-model` → PTY).
        // Switching is idle-only: while a turn is running the picker goes
        // read-only — injecting `/model` mid-turn would rely on the TUI's
        // queued-input behavior, which is unverified under programmatic writes.
        // Provider switching for a committed session stays blocked via
        // sessionHasMessages. The effort selector is still hidden outright (the
        // CLI has no effort flag). ModeTag is already gated to `claude-code` in
        // AIInput.
        onModelChange={handleModelChange}
        readOnlyModel={isClaudeCliTerminalSession(provider) && cliSessionCommitted && isLoading}
        readOnlyModelTitle="Wait for the current turn to finish before switching models"
        sessionHasMessages={sessionHasMessages}
        currentProvider={provider ?? null}
        effortLevel={effortLevel}
        onEffortLevelChange={handleEffortLevelChange}
        showEffortLevel={isClaudeCliTerminalSession(provider) && cliSessionCommitted ? false : showEffortLevel}
        thinkingMode={thinkingMode}
        onThinkingModeChange={handleThinkingModeChange}
        showThinkingToggle={isClaudeCliTerminalSession(provider) && cliSessionCommitted ? false : showThinkingToggle}
        openCodeRole={openCodeRole}
        onOpenCodeRoleChange={provider === 'opencode' ? handleOpenCodeRoleChange : undefined}
        tokenUsage={tokenUsage}
        provider={provider}
        onQueue={message => {
          // A queued `/btw` would reach the agent as a turn; answer it now instead.
          const sideQuestion = handlesSideQuestionsInHost(provider) ? parseSideQuestionCommand(message) : null;
          if (sideQuestion) {
            void askSideQuestion({ sessionId, question: sideQuestion.question });
            return;
          }
          if (steerIsTurnBound && busySendBehavior === 'steer' && submittingRef.current) return;
          void handleQueue(message);
        }}
        queueCount={queuedPrompts.length}
        currentFilePath={currentFilePath}
        currentFileName={documentContext?.fileName}
        onLaunchActionInNewSession={handleLaunchActionInNewSession}
      />
      <ClaudeSignInDialogHost />
    </div>
    </LoginRequiredActionsContext.Provider>
  );
});

LocalSessionTranscript.displayName = 'LocalSessionTranscript';

export const SessionTranscript = forwardRef<SessionTranscriptRef, SessionTranscriptProps>((props, ref) => {
  const remoteHost = useAtomValue(sessionRemoteHostAtom(props.sessionId));
  // A session on a remote host (`host:` key) is never in the sessions
  // database or the registry; its own view reads the host's snapshots.
  if (isHostSessionKey(props.sessionId)) return <HostSessionTranscript key={props.sessionId} {...props} ref={ref} />;
  return remoteHost
    ? <RemoteSessionTranscript key={props.sessionId} {...props} ref={ref} />
    : <LocalSessionTranscript {...props} ref={ref} />;
});
SessionTranscript.displayName = 'SessionTranscript';
