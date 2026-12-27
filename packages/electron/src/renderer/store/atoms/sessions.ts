import { buildSessionTree, sessionTreeRootId } from '../../components/AgenticCoding/sessionTreeModel';
import {selectedMachineAtom, machineSessionSelectionsAtom} from './remoteMachines';
/**
 * AI Session Atoms
 *
 * Per-session state using atom families keyed by session ID.
 * Allows efficient updates where only the affected session's UI re-renders.
 *
 * Key principle: Session service WRITES to these atoms via IPC handlers,
 * UI components (SessionListItem, badge) READ via subscriptions.
 *
 * Session list loading pattern:
 * 1. Call initSessionList(workspacePath) at app startup
 * 2. Components use useAtomValue(sessionListAtom) to read sessions
 * 3. Use refreshSessionListAtom to refresh from database
 * 4. Use addSessionAtom/removeSessionAtom for optimistic updates
 */

import { atom, type Getter, type SetStateAction, type Setter } from 'jotai';
import { atomFamily } from '../debug/atomFamilyRegistry';
import { store } from '@nimbalyst/runtime/store';
import { ModelIdentifier, type ChatAttachment, type SessionData } from '@nimbalyst/runtime/ai/server/types';
import { stripMcpPrefix } from '@nimbalyst/runtime/ai/server/interactivePromptTools';
import { parseCodexToolLookupId } from '@nimbalyst/runtime/ai/server/toolLookupIds';
import type { SessionMeta } from '@nimbalyst/runtime';
import deepEqual from 'fast-deep-equal';
import { captureTranscriptMessages, preserveTranscriptMessageIdentity, reconcileTranscriptMessages, warnOnDuplicateUserPrompt } from '../transcriptReconciliation';
import { sessionLaunchCountsAtom } from './sessionLaunchCounts';
import { sessionListMetadata } from './sessionListMetadata';
import { isWorkstreamContainer, unreadSessionIdsInScope, type SessionListScope } from './sessionListFilter';
import { workstreamStateAtom, setWorkstreamActiveChildAtom } from './workstreamState';
import { clearSessionUnreadAtom, markSessionUnreadAtom } from './sessionActivity';
import { aiInputHistoryAtom } from './aiInputUndo';
import { hostSessionShownAtom, hostSessionShownIn, selectedHostSessionAtom } from './hostSessions';
import { activeWorkspacePathAtom } from './openProjects';

// SessionMeta is imported from @nimbalyst/runtime (canonical type).
// Re-export for consumers that import from the store.
export type { SessionMeta };

/** @deprecated Use SessionMeta directly */
export type SessionListItem = SessionMeta;

// Monotonically decreasing counter for optimistic message IDs.
// Avoids collisions from -Date.now() when multiple messages are created
// in the same millisecond.
let optimisticIdCounter = -1;
export function nextOptimisticId(): number {
  return optimisticIdCounter--;
}

/**
 * @deprecated Use SessionMeta and sessionRegistryAtom instead
 */
export interface    SessionInfo {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  workspaceId: string;
}

/**
 * Session registry - lightweight Map for O(1) lookups and efficient updates.
 * This is populated during initSessionList() and kept in sync with all session changes.
 * Single source of truth for session metadata used in lists.
 */
export const sessionRegistryAtom = atom<Map<string, SessionMeta>>(new Map());

/**
 * Derived: Sorted array of all sessions from registry.
 * For use by components that need the full session list.
 */
export const sessionListFromRegistryAtom = atom((get) => {
  const registry = get(sessionRegistryAtom);
  return Array.from(registry.values())
    .sort((a, b) => b.updatedAt - a.updatedAt);
});

/**
 * Derived: Root sessions only from registry (no parent).
 * These are the sessions that should show in the main session history list.
 */
export const sessionListRootFromRegistryAtom = atom((get) => {
  const registry = get(sessionRegistryAtom);
  return Array.from(registry.values())
    .filter(s => {
      if (!s.parentSessionId) return true;
      // Include blitz children (their parent has sessionType='blitz')
      const parent = registry.get(s.parentSessionId);
      return parent?.sessionType === 'blitz';
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
});

/**
 * Legacy session list - writable atom for backward compatibility.
 * @deprecated Use sessionRegistryAtom and derived atoms instead
 */
export const sessionListAtom = atom<SessionInfo[]>([]);

/** The local session last made active, whether or not it is the one shown. */
const localActiveSessionIdAtom = atom<string | null>(null);

/**
 * Currently active session ID.
 * Used to determine which session panel is shown and
 * whether new messages should mark a session as unread.
 *
 * Reads as null while this window's project shows a remote host session
 * (`hostSessionShownAtom`): no local session is the active one then, so
 * voice, notifications, shortcuts and row highlights act on none. Writes
 * keep the local value, which reads again once a local session is shown.
 * Not persisted.
 */
export const activeSessionIdAtom = atom(
  (get) => (get(hostSessionShownAtom) ? null : get(localActiveSessionIdAtom)),
  // The same write type as the primitive it replaced: a value or a functional update.
  (_get, set, next: SetStateAction<string | null>) => set(localActiveSessionIdAtom, next),
);

/** Last host turn observed in this window. A processing flag alone cannot identify it. */
export const sessionHostTurnIdAtom = atomFamily((_sessionId: string) => atom<string | null>(null));

/**
 * Per-session processing state.
 * Set when AI is actively generating a response.
 * SessionListItem subscribes to show processing indicator.
 */
// Each write gets a fresh identity, including same-value lifecycle writes.
// Async reconciliation uses it to avoid overwriting newer turn/composer state.
export const sessionProcessingStateAtom = atomFamily((_sessionId: string) =>
  atom<Readonly<{ processing: boolean; hasLocalWrite: boolean }>>({ processing: false, hasLocalWrite: false })
);

export const sessionProcessingAtom = atomFamily((sessionId: string) => {
  const state = sessionProcessingStateAtom(sessionId);
  return atom(
    get => get(state).processing,
    (get, set, update: boolean | ((previous: boolean) => boolean)) => {
      const processing = typeof update === 'function' ? update(get(state).processing) : update;
      set(state, { processing, hasLocalWrite: true });
    },
  );
});

/**
 * Per-session unread state.
 * Set when new messages arrive while session is not active.
 * SessionListItem subscribes to show unread indicator.
 */
export const sessionUnreadAtom = atomFamily((_sessionId: string) =>
  atom(false)
);

/**
 * Per-session "last activity" timestamp.
 *
 * Bumped on every `ai:message-logged` IPC event. SessionListItem (and the
 * group rows that render a relative-time label) subscribes to this so its
 * "5m ago" label can tick during streaming without forcing a re-render of
 * `SessionHistory` or the 705 other sessions in the registry.
 *
 * Initial value `0` means "no activity recorded this session" — the
 * displayed timestamp falls back to the registry's `updatedAt` from the
 * last DB refresh.
 */
export const sessionLastActivityAtom = atomFamily((_sessionId: string) =>
  atom(0)
);

/**
 * Per-session pending prompt state.
 * Set when there's a queued prompt waiting to be processed.
 * SessionListItem subscribes to show pending indicator.
 */
export const sessionPendingPromptAtom = atomFamily((_sessionId: string) =>
  atom(false)
);

/**
 * Per-session active scheduled wakeup.
 * Holds the most recent active wakeup row (pending / waiting_for_workspace / overdue)
 * for a session, or null if there is none. Updated by `wakeupListener.ts` in response
 * to `wakeup:changed` IPC events.
 */
export interface SessionWakeupView {
  id: string;
  sessionId: string;
  workspaceId: string;
  prompt: string;
  reason: string | null;
  fireAt: number;
  status: 'pending' | 'firing' | 'fired' | 'waiting_for_workspace' | 'overdue' | 'cancelled' | 'failed';
  createdAt: number;
  firedAt: number | null;
  error: string | null;
}

export const sessionWakeupAtom = atomFamily((_sessionId: string) =>
  atom<SessionWakeupView | null>(null)
);

/**
 * Per-session pending interactive prompt state.
 * Set when any interactive tool is waiting for user input:
 * - AskUserQuestion
 * - ExitPlanMode
 * - ToolPermission
 * - GitCommitProposal
 *
 * Shows a "waiting for input" icon in the sidebar.
 * This is a simple boolean - widgets render the actual prompt from toolCall data.
 */
export const sessionHasPendingInteractivePromptAtom = atomFamily((_sessionId: string) =>
  atom(false)
);

export type AgentBubbleColor = 'orange' | 'green' | 'blue';

export interface AgentSessionAttentionGroups {
  awaitingInput: SessionMeta[];
  running: SessionMeta[];
  unread: SessionMeta[];
}

/**
 * Active-workspace sessions that currently need attention, classified by
 * their highest-priority state so a session appears in exactly one group.
 *
 * `phase` is self-reported by the agent, and an agent sets `complete` before
 * it emits its closing output -- the very output that flags the session
 * unread. Filtering `complete` out up front therefore hid the sessions that
 * had *just* finished, which is the opposite of what the popover is for. Only
 * the running bucket honours the phase; unread and awaiting-input outrank it.
 */
export const agentSessionAttentionAtom = atom<AgentSessionAttentionGroups>((get) => {
  const registry = get(sessionRegistryAtom);
  const workspacePath = get(sessionListWorkspaceAtom);
  const sessions = Array.from(registry.values())
    .filter((session) =>
      !session.isArchived &&
      (!workspacePath || session.workspaceId === workspacePath)
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);

  const groups: AgentSessionAttentionGroups = {
    awaitingInput: [],
    running: [],
    unread: [],
  };

  for (const session of sessions) {
    if (get(sessionHasPendingInteractivePromptAtom(session.id))) {
      groups.awaitingInput.push(session);
    } else if (get(sessionProcessingAtom(session.id))) {
      if (session.phase !== 'complete') {
        groups.running.push(session);
      }
    } else if (get(sessionUnreadAtom(session.id))) {
      groups.unread.push(session);
    }
  }

  return groups;
});

/** Highest-priority Agent gutter bubble state. The count matches its color. */
export const agentBubbleStateAtom = atom<{ color: AgentBubbleColor | null; count: number }>((get) => {
  const groups = get(agentSessionAttentionAtom);
  if (groups.awaitingInput.length > 0) {
    return { color: 'orange', count: groups.awaitingInput.length };
  }
  if (groups.running.length > 0) {
    return { color: 'green', count: groups.running.length };
  }
  if (groups.unread.length > 0) {
    return { color: 'blue', count: groups.unread.length };
  }
  return { color: null, count: 0 };
});

/**
 * Last read timestamp per session.
 * Used to calculate unread message count.
 */
export const sessionLastReadAtom = atomFamily((_sessionId: string) =>
  atom<number>(0)
);

/**
 * Latest prompt additions reported by the provider.
 * Shows what was added to the prompt: system additions, user message additions,
 * and attachments.
 * Persists across navigation so the widget remains visible.
 */
export interface PromptAdditionsData {
  systemPromptAddition: string | null;
  userMessageAddition: string | null;
  attachments?: Array<{ type: string; filename: string; mimeType?: string; filepath?: string }>;
  timestamp: number;
}

export const sessionPromptAdditionsAtom = atomFamily((_sessionId: string) =>
  atom<PromptAdditionsData | null>(null)
);

// ============================================================
// Durable Interactive Prompts
// These atoms derive state from the database, making prompts
// survive session switches and app restarts.
// ============================================================

/**
 * Pending interactive prompt from the database.
 * Represents one of: permission_request, ask_user_question_request,
 * exit_plan_mode_request, git_commit_proposal_request, or request_user_input_request.
 */
export interface PendingPrompt {
  id: string;
  sessionId: string;
  promptType:
    | 'permission_request'
    | 'ask_user_question_request'
    | 'exit_plan_mode_request'
    | 'git_commit_proposal_request'
    | 'request_user_input_request';
  promptId: string;  // requestId or questionId
  data: any;         // The full prompt content
  createdAt: number;
}

/**
 * Per-session pending prompts loaded from the database.
 * This is the source of truth for all pending AI-to-user interactions.
 */
export const sessionPendingPromptsAtom = atomFamily((_sessionId: string) =>
  atom<PendingPrompt[]>([])
);

/**
 * Trigger to refresh pending prompts from the database.
 * Increment this to cause a re-fetch.
 */
export const sessionPendingPromptsRefreshAtom = atomFamily((_sessionId: string) =>
  atom<number>(0)
);

/**
 * Action atom to refresh pending prompts for a session.
 * Pending prompts are now derived from canonical transcript events, not ai_agent_messages.
 */
const INTERACTIVE_PROMPT_TOOLS = new Set([
  'AskUserQuestion',
  'ToolPermission',
  'ExitPlanMode',
  'GitCommitProposal',
  // Wire-name for the generic structured-input prompt. NOT `RequestUserInput` --
  // that snake_cases to Codex's built-in `request_user_input`, which is gated to
  // Plan mode and gets refused in Default mode. `RequestUserInput` is kept here
  // so older recorded sessions still detect the pending state.
  'PromptForUserInput',
  'RequestUserInput',
]);

// MCP tools arrive as `mcp__<server>__<toolName>` (server name may contain dashes).
// Match the bare name first; if not found, peel off the MCP prefix and recheck.
export function isInteractivePromptTool(toolName: string): boolean {
  return INTERACTIVE_PROMPT_TOOLS.has(toolName) || INTERACTIVE_PROMPT_TOOLS.has(stripMcpPrefix(toolName));
}

/**
 * Whether any interactive prompt in this transcript is still answerable.
 *
 * "No result yet" is not sufficient on its own. Typing a new prompt while a
 * prompt widget is up aborts the turn, and the abort leaves the tool_use
 * permanently unmatched -- no tool_result is ever written for it. Deriving
 * pending purely from the missing result pinned the amber "waiting for your
 * response" indicator on sessions that were actively running, because the
 * derivation re-runs from message history on every transcript mount and kept
 * rediscovering the dead prompt. (#871 fixed the same symptom on the persisted
 * `hasPendingPrompt` bit; this is the message-derived twin.)
 *
 * A `user_message` after the prompt is the abandonment signal: the user chose
 * to type instead of answering, so the prompt can never be resolved. Nothing
 * else is treated as abandonment -- notably not `turn_ended`, because a prompt
 * backgrounded at the harness's 120s tool timeout outlives its turn and stays
 * answerable (see #1341 and `isStrandedPromptAck` in TranscriptProjector).
 */
export function hasUnansweredInteractivePrompt(
  messages: Array<{
    type?: string;
    createdAt?: Date;
    interactivePrompt?: { status?: string; promptType?: string; requestId?: string };
    toolCall?: { toolName?: string; result?: unknown; arguments?: Record<string, unknown>; providerToolCallId?: string | null };
  }>,
  resolved: readonly string[] = [],
  livePromptAt = 0,
): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    // Everything before the last user message was superseded by it.
    if (msg.type === 'user_message') {
      return !!msg.createdAt && livePromptAt > new Date(msg.createdAt).getTime();
    }
    // A canonical permission can also carry a synthetic ToolPermission call.
    // Skip the entire row, and use the same fallback ID as ToolPermissionWidget.
    const tool = msg.toolCall?.toolName && stripMcpPrefix(msg.toolCall.toolName);
    const requestId = msg.interactivePrompt?.promptType === 'permission_request'
      ? msg.interactivePrompt.requestId
      : tool === 'ToolPermission'
        ? msg.toolCall?.arguments?.requestId || msg.toolCall?.providerToolCallId
        : undefined;
    if (typeof requestId === 'string' && resolved.includes(`permission_request:${requestId}`)) continue;
    // Use the widget's exact card id. Two Codex turns can share the same raw waiter id.
    if ((tool === 'PromptForUserInput' || tool === 'RequestUserInput') && msg.toolCall?.providerToolCallId
      && resolved.includes(`request_user_input_request:${msg.toolCall.providerToolCallId}`)) continue;
    // Interactive prompts projected from canonical events
    if (msg.type === 'interactive_prompt' && msg.interactivePrompt?.status === 'pending') return true;
    // Interactive tools stored as tool_calls (from TranscriptTransformer)
    if (msg.toolCall?.toolName && isInteractivePromptTool(msg.toolCall.toolName) && !msg.toolCall.result) return true;
  }
  return livePromptAt > 0;
}

// A resolve event can beat the transcript update by several refreshes.
// Keep a bounded history per session across transcript remounts.
export const recentPromptAnswersAtom = atomFamily((_sessionId: string) => atom<string[]>([]));

// With a single fallback waiter, the card id can arrive first and bear no
// relation to the transport id. Only its subsequent settle can use this hint.
// It never marks the card answered on refresh or outlives the live prompt.
const settlingFormCards = new WeakMap<PendingPrompt, string>();

function transientFormCardId(
  messages: SessionData['messages'], pending: PendingPrompt[], answered: string[], promptId: string,
): string | undefined {
  const forms = pending.filter(p => p.promptType === 'request_user_input_request');
  const waiter = forms.find(p => p.promptId === promptId);
  const pairedId = waiter && settlingFormCards.get(waiter);
  const rawMatch = (id: string) => parseCodexToolLookupId(id)?.itemId === promptId;
  // A duplicate without a live waiter must not hide a new card reusing a raw id.
  const prefix = 'request_user_input_request:';
  if (!waiter && answered.some(k => k.startsWith(prefix) && rawMatch(k.slice(prefix.length)))) return;
  if (pairedId && rawMatch(pairedId)) return pairedId;
  // Other windows may get only a raw Codex id. Match forms in this turn only.
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].type === 'user_message') break;
    const call = messages[i].toolCall;
    if (!call?.providerToolCallId || !call.toolName) continue;
    const name = stripMcpPrefix(call.toolName);
    if (name !== 'PromptForUserInput' && name !== 'RequestUserInput') continue;
    if (call.providerToolCallId === promptId) {
      if (!waiter && forms.length === 1) settlingFormCards.set(forms[0], promptId);
      return;
    }
    if (rawMatch(call.providerToolCallId)) return call.providerToolCallId;
  }
  return pairedId;
}

// Only the badge disregards earlier live events. Voice mode still uses the
// original prompt list, and the transcript can still show durable questions.
export const promptsAtTurnEndAtom = atomFamily((_sessionId: string) =>
  atom<WeakSet<PendingPrompt> | null>(null)
);

export const refreshPendingPromptsAtom = atom(
  null,
  (get, set, sessionId: string, resolution?: {
    promptType: 'permission_request' | 'request_user_input_request';
    promptId: string;
    transient?: boolean;
  }) => {
    const answers = recentPromptAnswersAtom(sessionId);
    const pending = sessionPendingPromptsAtom(sessionId);
    const messages = get(sessionMessagesAtom(sessionId));
    let resolved = get(answers);
    const badge = sessionHasPendingInteractivePromptAtom(sessionId);
    if (resolution?.promptId) {
      const { promptType, promptId } = resolution;
      const key = `${promptType}:${promptId}`;
      resolved = [...resolved.filter(id => id !== key), key];
      if (!resolution.transient) set(answers, resolved.slice(-64));
      const current = get(pending);
      set(pending, current.filter(p => p.promptType !== promptType || p.promptId !== promptId));
      if (resolution.transient && promptType === 'request_user_input_request') {
        // A waiter can abort after Stop. Remove it above, but never relight the badge.
        if (!get(badge)) return;
        const cardId = transientFormCardId(messages, current, get(answers), promptId);
        if (cardId) resolved.push(`${promptType}:${cardId}`);
      }
    }
    const prompts = get(pending);
    // A parallel prompt can arrive via IPC before its row. Do not resurrect
    // an abandoned prompt after a terminal event or a newer user message.
    const latest = prompts[prompts.length - 1];
    const livePromptAt = latest && get(badge) && !get(promptsAtTurnEndAtom(sessionId))?.has(latest)
      && (resolved.length || prompts.some(p => p.promptType === 'permission_request' || p.promptType === 'request_user_input_request'))
      ? latest.createdAt
      : undefined;
    set(badge, hasUnansweredInteractivePrompt(messages, resolved, livePromptAt));
  }
);

// ============================================================
// Interactive Prompt Widgets (Durable Prompts Architecture)
// ============================================================
// All interactive prompts render from message data directly via widgets:
// - AskUserQuestion: AskUserQuestionWidget renders from nimbalyst_tool_use messages
// - ExitPlanMode: ExitPlanModeWidget renders from tool_use messages
// - GitCommitProposal: GitCommitConfirmationWidget renders from MCP tool_use messages
// - ToolPermission: ToolPermissionWidget renders from nimbalyst_tool_use messages
//
// No atoms needed - widgets use toolCall.id as promptId and toolCall.arguments for data
// See packages/runtime/src/ui/AgentTranscript/components/CustomToolWidgets/

/**
 * Action atom to respond to an interactive prompt.
 * Creates a response message in the database and notifies the provider.
 */
export const respondToPromptAtom = atom(
  null,
  async (get, set, params: {
    sessionId: string;
    promptId: string;
    promptType: 'permission_request' | 'ask_user_question_request' | 'exit_plan_mode_request' | 'request_user_input_request';
    response: any;
  }) => {
    const { sessionId, promptId, promptType, response } = params;

    try {
      // 1. Persist response to database
      const result = await window.electronAPI.invoke('messages:respond-to-prompt', {
        sessionId,
        promptId,
        promptType,
        response,
        respondedBy: 'desktop',
      });

      if (!result.success) {
        console.error('[respondToPromptAtom] Failed to persist response:', result.error);
        return false;
      }

      // 2. Notify provider directly for immediate resolution
      if (promptType === 'ask_user_question_request') {
        await window.electronAPI.invoke('claude-code:answer-question', {
          questionId: promptId,
          answers: response.answers || response,
          sessionId,
        });
      } else if (promptType === 'permission_request') {
        await window.electronAPI.invoke('claude-code:answer-tool-permission', {
          requestId: promptId,
          sessionId,
          response,
        });
      } else if (promptType === 'exit_plan_mode_request') {
        await window.electronAPI.invoke('ai:exitPlanModeConfirmResponse', promptId, sessionId, response);
      }

      // 3. Refresh pending prompts to remove the answered one
      await set(refreshPendingPromptsAtom, sessionId);

      return true;
    } catch (error) {
      console.error('[respondToPromptAtom] Error:', error);
      return false;
    }
  }
);

// ============================================================
// Per-session draft input state
// These atoms encapsulate input state within AISessionView,
// eliminating the need for AgenticPanel to manage draft state.
// ============================================================

/**
 * Per-session draft input text.
 * AIInput subscribes directly - no props needed from parent.
 * Typing only causes AIInput to re-render, not the entire tree.
 */
export const sessionDraftInputAtom = atomFamily((_sessionId: string) =>
  atom<string>('')
);

/**
 * Whether the initial persisted draft has been resolved for this session.
 * The input persistence effect must not mirror the default empty atom before
 * this flips true. Local edits are allowed to persist while hydration is in
 * flight and are protected from being overwritten by the eventual response.
 */
export const sessionDraftHydratedAtom = atomFamily((_sessionId: string) =>
  atom<boolean>(false)
);

export function canPersistSessionDraft(hydrated: boolean, localModifiedAt: number): boolean {
  return hydrated || localModifiedAt > 0;
}

/**
 * Per-session draft attachments.
 * File attachments being composed before sending.
 */
export const sessionDraftAttachmentsAtom = atomFamily((_sessionId: string) =>
  atom<ChatAttachment[]>([])
);

/**
 * Per-session timestamp of last prompt submit (epoch ms).
 * Used to reject stale draft echoes from cross-device sync.
 * When a user submits a prompt, we record the timestamp. If a remote device
 * echoes back a non-empty draft with draftUpdatedAt <= lastSubmitAt, we ignore it.
 */
export const sessionLastSubmitAtAtom = atomFamily((_sessionId: string) =>
  atom<number>(0)
);

/**
 * Per-session timestamp of last local draft modification (epoch ms).
 * Tracks when the user last typed in the AIInput on this device.
 * Used to reject stale sync echoes: if a remote draft has draftUpdatedAt
 * older than our local modification time, the remote draft is stale.
 */
export const sessionDraftLocalModifiedAtAtom = atomFamily((_sessionId: string) =>
  atom<number>(0)
);

/**
 * Set draft input for a session.
 *
 * This is the canonical way to set a session's initial prompt when creating
 * or navigating to a session. It:
 * 1. Sets the Jotai atom for immediate display when the session mounts
 * 2. Optionally persists to the database for durability
 *
 * IMPORTANT: Always use this instead of manually setting sessionDraftInputAtom
 * when you need the draft to persist and display correctly.
 *
 * @example
 * // After creating a new session, set its draft prompt:
 * store.set(setSessionDraftInputAtom, {
 *   sessionId: newSessionId,
 *   draftInput: 'Your prompt here',
 *   workspacePath,
 *   persist: true, // Saves to database
 * });
 */
export const setSessionDraftInputAtom = atom(
  null,
  async (_get, set, { sessionId, draftInput, workspacePath, persist = true }: {
    sessionId: string;
    draftInput: string;
    workspacePath?: string;
    persist?: boolean;
  }) => {
    // 1. Set the atom for immediate display
    set(sessionDraftInputAtom(sessionId), draftInput);
    set(sessionDraftHydratedAtom(sessionId), true);

    // 2. Persist to database if requested and workspacePath is provided
    if (persist && workspacePath && window.electronAPI) {
      window.electronAPI.invoke('ai:saveDraftInput', sessionId, draftInput, workspacePath)
        .catch((err: Error) => console.error('[setSessionDraftInputAtom] Failed to persist draft input:', err));
    }
  }
);

// ============================================================
// Per-session prompt history navigation
// Allows arrow key navigation through previous user prompts.
// ============================================================

/**
 * Per-session history index for prompt navigation.
 * -1 means at current input (default), 0+ means navigating through history.
 */
export const sessionHistoryIndexAtom = atomFamily((_sessionId: string) =>
  atom<number>(-1)
);

/**
 * Per-session temporary input storage.
 * Stores the current draft when user navigates away to history.
 * Restored when they return to index -1.
 */
export const sessionTempInputAtom = atomFamily((_sessionId: string) =>
  atom<string>('')
);

/**
 * Strip system message additions from a user message for display in history recall.
 * These are internal instructions wrapped in <NIMBALYST_SYSTEM_MESSAGE> tags
 * that should not be shown to the user when navigating prompt history.
 */
function stripSystemMessageAdditions(content: string): string {
  // Remove all <NIMBALYST_SYSTEM_MESSAGE>...</NIMBALYST_SYSTEM_MESSAGE> blocks
  // Including any whitespace before the tag (e.g., newlines)
  return content.replace(/\s*<NIMBALYST_SYSTEM_MESSAGE>[\s\S]*?<\/NIMBALYST_SYSTEM_MESSAGE>/g, '').trim();
}

/**
 * Navigate through prompt history for a session.
 * Uses messages from sessionStoreAtom to find user prompts.
 */
export const navigateSessionHistoryAtom = atom(
  null,
  (get, set, params: { sessionId: string; direction: 'up' | 'down' }) => {
    const { sessionId, direction } = params;

    // Get session data to access user messages
    const sessionData = get(sessionStoreAtom(sessionId));
    if (!sessionData?.messages) return;

    const userMessages = sessionData.messages.filter(m => m.type === 'user_message');
    if (userMessages.length === 0) return;

    const currentIndex = get(sessionHistoryIndexAtom(sessionId));
    const draftInput = get(sessionDraftInputAtom(sessionId));
    let newIndex = currentIndex;

    if (direction === 'up') {
      // Going back in history
      if (currentIndex === -1) {
        // First time pressing up, save current input
        set(sessionTempInputAtom(sessionId), draftInput);
        newIndex = userMessages.length - 1;
      } else if (currentIndex > 0) {
        newIndex = currentIndex - 1;
      }
      // else: already at oldest message, do nothing
    } else {
      // Going forward in history
      if (currentIndex === -1) {
        // Already at current input, do nothing
        return;
      } else if (currentIndex < userMessages.length - 1) {
        newIndex = currentIndex + 1;
      } else if (currentIndex === userMessages.length - 1) {
        // Return to current input
        const tempInput = get(sessionTempInputAtom(sessionId));
        set(sessionDraftInputAtom(sessionId), tempInput);
        set(sessionHistoryIndexAtom(sessionId), -1);
        return;
      }
    }

    if (newIndex >= 0 && newIndex < userMessages.length) {
      set(sessionHistoryIndexAtom(sessionId), newIndex);
      // Strip system message additions when recalling history
      // so user only sees what they originally typed
      const cleanContent = stripSystemMessageAdditions(userMessages[newIndex].text ?? '');
      set(sessionDraftInputAtom(sessionId), cleanContent);
    }
  }
);

/**
 * Reset prompt history state when a message is sent.
 * Called when user sends a message to clear navigation state.
 */
export const resetSessionHistoryAtom = atom(
  null,
  (get, set, sessionId: string) => {
    set(sessionHistoryIndexAtom(sessionId), -1);
    set(sessionTempInputAtom(sessionId), '');
  }
);

// ============================================================
// Per-session full data state
// AISessionView subscribes to this and loads/manages its own data.
// This eliminates the need for AgenticPanel to hold session state.
// ============================================================

import type { AIMode } from '../../components/UnifiedAI/ModeTag';

/**
 * Session tab state - the minimal data AgenticPanel needs for an open session.
 * This replaces the old SessionTab interface with just what's needed for tabs.
 */
export interface OpenSession {
  id: string;
  title: string;
  isPinned?: boolean;
}

/**
 * Per-session full data store.
 * Single source of truth for all session fields including messages, metadata, and state.
 * AISessionView subscribes directly - loads its own data, saves changes.
 * This allows the component to be fully self-contained.
 *
 * Initial value is null - AISessionView loads data on mount.
 * Updates to this atom should go through updateSessionStoreAtom to keep registry in sync.
 */
export const sessionStoreAtom = atomFamily((_sessionId: string) =>
  atom<SessionData | null>(null)
);

export const sessionRemoteHostAtom = atomFamily((sessionId: string) => atom(get =>
  get(sessionRegistryAtom).get(sessionId)?.remoteHostDeviceId ?? get(sessionStoreAtom(sessionId))?.metadata?.remoteHostDeviceId
));

/**
 * @deprecated Use sessionStoreAtom instead
 */
export const sessionDataAtom = sessionStoreAtom;

/**
 * Extended session update fields.
 * Includes SessionData fields plus electron-specific metadata fields.
 */
interface SessionUpdateFields extends Partial<SessionData> {
  createdBySessionId?: string | null;
  childCount?: number;
  descendantCount?: number;
  uncommittedCount?: number;  // From SessionMeta, not in SessionData
}

const EMPTY_SESSION_TODOS: unknown[] = [];

/** Update fields mirrored into sessionRegistryAtom by updateSessionStoreAtom. */
const REGISTRY_UPDATE_FIELDS = [
  'title', 'updatedAt', 'isArchived', 'isPinned', 'parentSessionId', 'worktreeId',
  'provider', 'model', 'sessionType', 'uncommittedCount', 'createdBySessionId', 'childCount', 'descendantCount',
] as const satisfies ReadonlyArray<keyof SessionUpdateFields>;

/**
 * Unified session update atom.
 * SINGLE update point for all session metadata changes.
 * Automatically syncs both sessionStoreAtom and sessionRegistryAtom.
 *
 * This is the ONLY way to update session state - replaces updateSessionDataAtom and updateSessionFullAtom.
 */
export const updateSessionStoreAtom = atom(
  null,
  (get, set, update: { sessionId: string; updates: SessionUpdateFields }) => {
    const { sessionId, updates } = update;

    // 1. Update full session data if loaded
    // Note: Derived atoms (sessionModeAtom, sessionModelAtom, sessionArchivedAtom) automatically sync
    const current = get(sessionStoreAtom(sessionId));
    if (current) {
      const normalizedUpdates = { ...updates };
      if (updates.tokenUsage !== undefined && deepEqual(current.tokenUsage, updates.tokenUsage)) {
        normalizedUpdates.tokenUsage = current.tokenUsage;
      }
      if (updates.messages) warnOnDuplicateUserPrompt(sessionId, 'update', updates.messages);
      set(sessionStoreAtom(sessionId), { ...current, ...normalizedUpdates });
    }

    // 2. Update registry with metadata fields. Skip updates that carry none
    // (tokenUsage arrives every assistant step): a new registry Map re-renders
    // the session list and every session reference in open transcripts.
    if (!REGISTRY_UPDATE_FIELDS.some(field => updates[field] !== undefined)) return;
    const registry = new Map(get(sessionRegistryAtom));
    const meta = registry.get(sessionId);
    if (meta) {
      registry.set(sessionId, {
        ...meta,
        // Sync fields that exist in both SessionData and SessionMeta
        ...(updates.title !== undefined && { title: updates.title }),
        ...(updates.updatedAt !== undefined && { updatedAt: updates.updatedAt }),
        ...(updates.isArchived !== undefined && { isArchived: updates.isArchived }),
        ...(updates.isPinned !== undefined && { isPinned: updates.isPinned }),
        ...(updates.parentSessionId !== undefined && { parentSessionId: updates.parentSessionId }),
        ...(updates.createdBySessionId !== undefined && { createdBySessionId: updates.createdBySessionId }),
        ...(updates.childCount !== undefined && { childCount: updates.childCount }),
        ...(updates.descendantCount !== undefined && { descendantCount: updates.descendantCount }),
        ...(updates.worktreeId !== undefined && { worktreeId: updates.worktreeId }),
        ...(updates.provider !== undefined && { provider: updates.provider }),
        ...(updates.model !== undefined && { model: updates.model }),
        ...(updates.sessionType !== undefined && { sessionType: updates.sessionType }),
        ...(updates.uncommittedCount !== undefined && { uncommittedCount: updates.uncommittedCount }),
        // Note: messageCount is not in SessionData, only in SessionListItem
        // It gets updated via updateSessionFullAtom for now (Phase 1 backward compat)
      });
      set(sessionRegistryAtom, registry);
    }
  }
);

/**
 * Per-session loading state.
 * True while session data is being fetched from database.
 */
export const sessionLoadingAtom = atomFamily((_sessionId: string) =>
  atom<boolean>(true)
);

/**
 * Per-session load failure: why the last load threw, or null. Lets the view
 * tell a session that failed to load apart from one that does not exist
 * (#1812).
 */
export const sessionLoadErrorAtom = atomFamily((_sessionId: string) =>
  atom<string | null>(null)
);

/**
 * Per-session AI mode (plan vs agent).
 * This is a read-write derived atom that reads from sessionStoreAtom and writes through it.
 * This ensures the mode stays in sync with session data during reloads.
 */
export const sessionModeAtom = atomFamily((sessionId: string) =>
  atom(
    (get) => get(sessionStoreAtom(sessionId))?.mode || 'agent',
    (get, set, newMode: AIMode) => {
      const current = get(sessionStoreAtom(sessionId));
      if (current) {
        set(sessionStoreAtom(sessionId), { ...current, mode: newMode });
      }
    }
  )
);

/**
 * Derived atom for session parent ID.
 * Returns only the parentSessionId field, avoiding rerenders when other fields change.
 */
export const sessionParentIdDerivedAtom = atomFamily((sessionId: string) =>
  atom((get) => get(sessionStoreAtom(sessionId))?.parentSessionId ?? null)
);

/**
 * Derived atom for session worktree ID.
 * Returns only the worktreeId field, avoiding rerenders when other fields change.
 */
export const sessionWorktreeIdAtom = atomFamily((sessionId: string) =>
  atom((get) => get(sessionStoreAtom(sessionId))?.worktreeId ?? null)
);

/**
 * Per-session current model ID.
 * This is a read-write derived atom that reads from sessionStoreAtom and writes through it.
 * This ensures the model stays in sync with session data during reloads.
 */
export const sessionModelAtom = atomFamily((sessionId: string) =>
  atom(
    (get) => get(sessionStoreAtom(sessionId))?.model || 'claude-code:sonnet',
    (get, set, newModel: string) => {
      const current = get(sessionStoreAtom(sessionId));
      if (current) {
        // Extract provider from model ID so provider stays in sync
        const parsed = ModelIdentifier.tryParse(newModel);
        const updates: Partial<SessionData> = { model: newModel };
        if (parsed) {
          updates.provider = parsed.provider;
        }
        set(sessionStoreAtom(sessionId), { ...current, ...updates });

        // Also update registry so sidebar list item updates immediately
        // (don't wait for the IPC roundtrip broadcast)
        const registry = new Map(get(sessionRegistryAtom));
        const meta = registry.get(sessionId);
        if (meta) {
          registry.set(sessionId, {
            ...meta,
            model: newModel,
            ...(parsed && { provider: parsed.provider }),
          });
          set(sessionRegistryAtom, registry);
        }
      }
    }
  )
);

/**
 * Per-session archived state.
 * This is a read-write derived atom that reads from sessionStoreAtom and writes through it.
 * This ensures the archived state stays in sync with session data during reloads.
 */
export const sessionArchivedAtom = atomFamily((sessionId: string) =>
  atom(
    (get) => get(sessionStoreAtom(sessionId))?.isArchived || false,
    (get, set, isArchived: boolean) => {
      const current = get(sessionStoreAtom(sessionId));
      if (current) {
        set(sessionStoreAtom(sessionId), { ...current, isArchived });
      }
    }
  )
);

/**
 * Per-session active/visible state.
 * Components subscribe to this instead of receiving isActive as a prop.
 * This prevents parent re-renders from cascading to children.
 */
export const sessionActiveAtom = atomFamily((_sessionId: string) =>
  atom<boolean>(false)
);

/**
 * Derived: Session title from sessionData.
 * For use in tabs and lists where only the title is needed.
 * Falls back to sessionRegistryAtom when sessionStoreAtom hasn't been loaded yet
 * (e.g., after app restart before the session tab is opened).
 */
export const sessionTitleAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    const data = get(sessionStoreAtom(sessionId));
    if (data?.title) {
      return data.title;
    }
    // Fall back to registry for sessions that haven't been fully loaded yet
    const registry = get(sessionRegistryAtom);
    const meta = registry.get(sessionId);
    return meta?.title || 'Untitled';
  })
);

/**
 * Derived: Session title for normalized list surfaces.
 *
 * Targeted `sessions:session-updated` metadata events patch the registry
 * without reloading an already-open session store. List rows therefore read
 * the registry first so a loaded store cannot mask a newer external rename.
 */
export const sessionListTitleAtom = atomFamily((sessionId: string) =>
  atom((get) => get(sessionRegistryAtom).get(sessionId)?.title)
);

/**
 * Derived: Session provider from sessionData.
 * For use in tabs and lists where the provider icon is needed.
 * Falls back to sessionRegistryAtom when sessionStoreAtom hasn't been loaded yet.
 */
export const sessionProviderAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    const data = get(sessionStoreAtom(sessionId));
    if (data?.provider) {
      return data.provider;
    }
    // Fall back to registry for sessions that haven't been fully loaded yet
    const registry = get(sessionRegistryAtom);
    const meta = registry.get(sessionId);
    return meta?.provider || 'claude';
  })
);

/**
 * Derived: Session agent role from registry metadata.
 * Lets consumers subscribe to one session's role without re-rendering on
 * unrelated registry updates.
 */
export const sessionAgentRoleAtom = atomFamily((sessionId: string) =>
  atom((get) => get(sessionRegistryAtom).get(sessionId)?.agentRole ?? 'standard')
);

/**
 * Derived: Session kanban phase from registry metadata.
 * Allows transcript consumers to subscribe only to one session's phase.
 */
export const sessionPhaseAtom = atomFamily((sessionId: string) =>
  atom((get) => get(sessionRegistryAtom).get(sessionId)?.phase ?? null)
);

/**
 * Derived: Session messages from sessionData.
 * Allows components to subscribe only to messages without re-rendering on other field changes.
 */
export const sessionMessagesAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    const data = get(sessionStoreAtom(sessionId));
    return data?.messages || [];
  })
);

/**
 * Derived: Session token usage from sessionData.
 * Allows components to subscribe only to token usage without re-rendering on other field changes.
 */
export const sessionTokenUsageAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    const data = get(sessionStoreAtom(sessionId));
    return data?.tokenUsage;
  })
);

export const sessionLoadedAtom = atomFamily((sessionId: string) =>
  atom((get) => isSessionDataResident(get(sessionStoreAtom(sessionId))))
);

/** Messages are in memory: the store is loaded and has not been evicted. */
export function isSessionDataResident(data: SessionData | null): boolean {
  return data !== null && !data.messagesEvicted;
}

export const sessionUpdatedAtAtom = atomFamily((sessionId: string) =>
  atom((get) => get(sessionStoreAtom(sessionId))?.updatedAt ?? null)
);

export const sessionStatusAtom = atomFamily((sessionId: string) =>
  atom((get) => get(sessionStoreAtom(sessionId))?.metadata?.sessionStatus)
);

export const sessionCurrentTeammatesAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    const raw = get(sessionStoreAtom(sessionId))?.metadata?.currentTeammates;
    return Array.isArray(raw) ? raw as Array<{ agentId: string; status: 'running' | 'completed' | 'errored' | 'idle' }> : undefined;
  })
);

export const sessionCurrentTodosAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    const raw = get(sessionStoreAtom(sessionId))?.metadata?.currentTodos;
    return Array.isArray(raw) ? raw : EMPTY_SESSION_TODOS;
  })
);

/** For a session another project's agent started with ask_project: that project's name. */
export const sessionAskedByProjectAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    const ask = get(sessionStoreAtom(sessionId))?.metadata?.projectAsk as { sourceProjectName?: unknown } | undefined;
    return typeof ask?.sourceProjectName === 'string' ? ask.sourceProjectName : null;
  })
);

export const sessionWorktreePathAtom = atomFamily((sessionId: string) =>
  atom((get) => get(sessionStoreAtom(sessionId))?.worktreePath ?? null)
);

export const sessionDocumentContextAtom = atomFamily((sessionId: string) =>
  atom((get) => get(sessionStoreAtom(sessionId))?.documentContext)
);

export const sessionEffortLevelRawAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    const metadata = get(sessionStoreAtom(sessionId))?.metadata as Record<string, unknown> | undefined;
    return metadata?.effortLevel ?? null;
  })
);

/** OpenCode session role (an `app.agents` primary agent), or null for its default. */
export const sessionOpenCodeRoleAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    const metadata = get(sessionStoreAtom(sessionId))?.metadata as Record<string, unknown> | undefined;
    const role = metadata?.opencodeAgent;
    return typeof role === 'string' && role.trim().length > 0 ? role : null;
  })
);

export const sessionThinkingModeRawAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    const metadata = get(sessionStoreAtom(sessionId))?.metadata as Record<string, unknown> | undefined;
    return metadata?.thinkingMode ?? null;
  })
);

// ============================================================
// Hierarchical session support (workstreams)
// These atoms enable parent-child session relationships for grouping
// related sessions without requiring git worktrees.
// ============================================================

/**
 * Per-session child IDs.
 * Populated when loading parent sessions that have children.
 * AISessionView uses this to render session tabs.
 */
export const sessionChildrenAtom = atomFamily((_sessionId: string) =>
  atom<string[]>([])
);

/**
 * Currently active child session within a parent.
 * Used for tab selection within a parent session view.
 * null means the parent session itself is active.
 */
export const sessionActiveChildAtom = atomFamily((_sessionId: string) =>
  atom<string | null>(null)
);

// Note: activeSessionInWorkstreamAtom has been moved to workstreamState.ts
// Use workstreamActiveChildAtom from workstreamState instead

/**
 * Derived: whether a session is a workstream (has type 'workstream' or 'worktree').
 * Uses the explicit type from workstreamState instead of counting children.
 */
export const sessionHasChildrenAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    const state = get(workstreamStateAtom(sessionId));
    return state.type === 'workstream' || state.type === 'worktree';
  })
);

/**
 * Derived: index mapping parentSessionId -> child session IDs.
 * Computed once when the registry changes, so child lookups are O(1) instead of
 * scanning the entire registry per session (which was O(N^2) for N sessions).
 */
const parentToChildIdsAtom = atom((get) => {
  const registry = get(sessionRegistryAtom);
  const map = new Map<string, string[]>();
  for (const [id, meta] of registry) {
    if (meta.parentSessionId) {
      const children = map.get(meta.parentSessionId);
      if (children) {
        children.push(id);
      } else {
        map.set(meta.parentSessionId, [id]);
      }
    }
  }
  return map;
});

/**
 * Derived: whether a session OR any of its children is processing.
 * For workstreams, the parent header should show processing if ANY child is running.
 * This atom provides that aggregated view - subscribe to this instead of sessionProcessingAtom
 * when displaying processing state for a session that might be a workstream parent.
 *
 * Checks children from TWO sources:
 * 1. sessionChildrenAtom - populated when workstream is opened (has exact child IDs)
 * 2. parentToChildIdsAtom - pre-computed index from registry (O(1) lookup)
 */
export const sessionOrChildProcessingAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    // Check if this session itself is processing
    if (get(sessionProcessingAtom(sessionId))) {
      return true;
    }

    // Check children from sessionChildrenAtom (populated when workstream is opened)
    const loadedChildren = get(sessionChildrenAtom(sessionId));
    for (const childId of loadedChildren) {
      if (get(sessionProcessingAtom(childId))) {
        return true;
      }
    }

    const index = get(parentToChildIdsAtom);
    const visited = new Set([sessionId]);
    const pending = [...(index.get(sessionId) ?? [])];
    while (pending.length) {
      const childId = pending.pop()!;
      if (visited.has(childId)) continue;
      visited.add(childId);
      if (get(sessionProcessingAtom(childId))) return true;
      pending.push(...(index.get(childId) ?? []));
    }

    return false;
  })
);

/**
 * Aggregated status for a group of sessions.
 * Used by GroupCardStatus to show worktree/workstream status without violating hooks rules.
 *
 * The key is a JSON-serialized array of session IDs for stable atom identity.
 * Returns { hasPendingInteractivePrompt, hasProcessing, hasPendingPrompt, hasUnread } for the group.
 */
export const groupSessionStatusAtom = atomFamily((sessionIdsKey: string) =>
  atom((get) => {
    const sessionIds: string[] = JSON.parse(sessionIdsKey);

    let hasPendingInteractivePrompt = false;
    let hasProcessing = false;
    let hasPendingPrompt = false;
    let hasUnread = false;

    for (const sessionId of sessionIds) {
      if (get(sessionHasPendingInteractivePromptAtom(sessionId))) {
        hasPendingInteractivePrompt = true;
      }
      // Use sessionOrChildProcessingAtom to include children of workstreams
      if (get(sessionOrChildProcessingAtom(sessionId))) {
        hasProcessing = true;
      }
      if (get(sessionPendingPromptAtom(sessionId))) {
        hasPendingPrompt = true;
      }
      if (get(sessionUnreadAtom(sessionId))) {
        hasUnread = true;
      }
      // Early exit if all flags are true
      if (hasPendingInteractivePrompt && hasProcessing && hasPendingPrompt && hasUnread) {
        break;
      }
    }

    return { hasPendingInteractivePrompt, hasProcessing, hasPendingPrompt, hasUnread };
  })
);

/**
 * Per-session parent ID.
 * null for root sessions, set for child sessions.
 * Used to determine if session should be shown in main list or as a tab.
 */
export const sessionParentIdAtom = atomFamily((_sessionId: string) =>
  atom<string | null>(null)
);

/**
 * Load child sessions for a parent session.
 * Called when opening a parent session that has children.
 */
export const loadSessionChildrenAtom = atom(
  null,
  async (get, set, { parentSessionId, workspacePath }: { parentSessionId: string; workspacePath: string }) => {
    // console.log('[loadSessionChildrenAtom] Called with:', { parentSessionId, workspacePath });
    if (!parentSessionId || !workspacePath || !window.electronAPI) {
      // console.log('[loadSessionChildrenAtom] Early return - missing params');
      return [];
    }

    try {
      const result = await window.electronAPI.invoke(
        'sessions:list-children',
        parentSessionId,
        workspacePath,
        { includeArchived: false, includeUncommittedCounts: false }
      );
      // console.log('[loadSessionChildrenAtom] IPC result:', result);
      // The window may have switched projects while this was in flight.
      const listWorkspace = get(sessionListWorkspaceAtom);
      if (listWorkspace && listWorkspace !== workspacePath) return [];
      if (result.success && Array.isArray(result.children)) {
        const childIds = result.children.map((c: any) => c.id);
        // console.log('[loadSessionChildrenAtom] Setting children:', childIds);
        set(sessionChildrenAtom(parentSessionId), childIds);

        // list-children returns a complete flat subtree; preserve each direct edge.
        const registry = new Map(get(sessionRegistryAtom));
        for (const child of result.children) {
          set(sessionParentIdAtom(child.id), child.parentSessionId ?? null);
          const metadata = sessionListMetadata(child, workspacePath);
          if (!metadata.remoteHostDeviceId) metadata.uncommittedCount = registry.get(child.id)?.uncommittedCount ?? 0;
          registry.set(child.id, { ...registry.get(child.id), ...metadata });
        }
        set(sessionRegistryAtom, registry);

        // Update the unified workstream state with children
        // This is critical for workstreamHasChildrenAtom to work
        const currentState = store.get(workstreamStateAtom(parentSessionId));
        const currentActive = currentState.activeChildId;
        // console.log('[loadSessionChildrenAtom] Current workstream state:', currentState);
        // console.log('[loadSessionChildrenAtom] Current active child:', currentActive, 'childIds:', childIds);

        // Determine the active child:
        // - If has children: use current active if valid, else first child
        // - If no children (single session): use the parent session itself
        const isWrapper = registry.get(parentSessionId)?.sessionType === 'workstream';
        const tabIds = isWrapper ? childIds : [parentSessionId, ...childIds];
        // A workstream container is never a transcript: with no visible sessions it has no active tab.
        const newActiveChild = currentActive && tabIds.includes(currentActive) ? currentActive : tabIds[0] ?? (isWrapper ? null : parentSessionId);
        // console.log('[loadSessionChildrenAtom] Setting activeChildId to:', newActiveChild);

        set(workstreamStateAtom(parentSessionId), {
          type: childIds.length > 0 || isWrapper ? 'workstream' : registry.get(parentSessionId)?.worktreeId ? 'worktree' : 'single',
          worktreeId: registry.get(parentSessionId)?.worktreeId ?? null,
          childSessionIds: childIds,
          activeChildId: newActiveChild,
        });

        return childIds;
      }
    } catch (error) {
      console.error(`[sessions] Failed to load children for session ${parentSessionId}:`, error);
    }

    return [];
  }
);

/**
 * Set the active child session within a parent.
 * Marks the child as active and clears unread state.
 */
export const setActiveChildSessionAtom = atom(
  null,
  (get, set, { parentSessionId, childSessionId }: { parentSessionId: string; childSessionId: string | null }) => {
    set(sessionActiveChildAtom(parentSessionId), childSessionId);
    if (childSessionId) {
      set(markSessionReadAtom, childSessionId);
    }
  }
);

/**
 * Create a child session under a parent.
 * Returns the new session ID.
 */
export const createChildSessionAtom = atom(
  null,
  async (get, set, { parentSessionId, workspacePath, provider, model }: {
    parentSessionId: string;
    workspacePath: string;
    provider?: string;
    model?: string;
  }) => {
    console.log(`[sessions:createChildSessionAtom] Creating child for parent ${parentSessionId} with model: ${model}`);
    if (!parentSessionId || !workspacePath || !window.electronAPI) {
      console.error(`[sessions:createChildSessionAtom] Missing required params: parentSessionId=${parentSessionId}, workspacePath=${workspacePath}, electronAPI=${!!window.electronAPI}`);
      return null;
    }

    try {
      // Get parent session to inherit worktree_id
      const parentData = get(sessionStoreAtom(parentSessionId));
      const worktreeId = parentData?.worktreeId ?? get(sessionRegistryAtom).get(parentSessionId)?.worktreeId;
      console.log(`[sessions:createChildSessionAtom] Parent data: worktreeId=${worktreeId}, hasMessages=${!!parentData?.messages?.length}`);

      // Derive provider from model ID to prevent provider/model mismatches
      // (e.g., codex provider with opus model when default model differs from parent's provider)
      let resolvedProvider = provider || 'claude-code';
      if (model) {
        const modelId = ModelIdentifier.tryParse(model);
        if (modelId) {
          resolvedProvider = modelId.provider;
        }
      }

      console.log(`[sessions:createChildSessionAtom] Invoking sessions:create-child IPC with provider: ${resolvedProvider}, model: ${model}...`);
      const result = await window.electronAPI.invoke('sessions:create-child', {
        parentSessionId,
        workspacePath,
        worktreeId,
        provider: resolvedProvider,
        model,
      });
      console.log(`[sessions:createChildSessionAtom] IPC result:`, result);

      if (result.success && result.sessionId) {
        // Add to children list
        const children = get(sessionChildrenAtom(parentSessionId));
        const newChildren = [...children, result.sessionId];
        set(sessionChildrenAtom(parentSessionId), newChildren);

        // Set parent ID for the new child
        set(sessionParentIdAtom(result.sessionId), parentSessionId);

        // Initialize sessionStoreAtom with minimal data so derived atoms (mode, model) work
        // This prevents showing default values before loadSessionDataAtom runs
        set(sessionStoreAtom(result.sessionId), {
          id: result.sessionId,
          ...(result.remoteHostDeviceId ? {metadata: {remoteHostDeviceId: result.remoteHostDeviceId}} : {}),
          title: 'New Session',
          provider: resolvedProvider,
          model: model || 'claude-code:sonnet',
          mode: 'agent',
          messages: [],
          parentSessionId,
          worktreeId: worktreeId || undefined,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } as SessionData);

        await set(refreshSessionListAtom);
        const rootId = sessionTreeRootId(parentSessionId, get(sessionRegistryAtom));
        await set(loadSessionChildrenAtom, { parentSessionId: rootId, workspacePath });
        set(setActiveSessionInWorkstreamAtom, {workstreamId: rootId, sessionId: result.sessionId});
        set(setSelectedWorkstreamAtom, {workspacePath, selection: {type: 'workstream', id: rootId}});

        return result.sessionId;
      }
    } catch (error) {
      console.error(`[sessions] Failed to create child session for ${parentSessionId}:`, error);
    }

    return null;
  }
);

/**
 * Reparent a session by changing its parent_session_id.
 * Used for drag-and-drop to move sessions between workstreams.
 *
 * @param sessionId - The session to reparent
 * @param oldParentId - Current parent ID (null if orphan)
 * @param newParentId - New parent ID (null to make orphan)
 * @param workspacePath - Workspace path for validation
 * @returns true if successful, false otherwise
 */
export const reparentSessionAtom = atom(
  null,
  async (get, set, {
    sessionId,
    oldParentId,
    newParentId,
    workspacePath,
    restoreManagerId,
    onMoved,
  }: {
    sessionId: string;
    oldParentId: string | null;
    newParentId: string | null;
    workspacePath: string;
    restoreManagerId?: string | null;
    onMoved?: (previous: { parentId: string | null; managerId: string | null }) => void;
  }) => {
    if (!sessionId || !workspacePath || !window.electronAPI) {
      return false;
    }

    try {
      // Call IPC to update database
      const result = await window.electronAPI.invoke(
        'sessions:set-parent',
        {
          sessionId,
          newParentId,
          workspacePath,
          ...(restoreManagerId !== undefined ? { restoreManagerId } : {}),
        }
      );

      if (!result.success) {
        console.error('[sessions] Failed to reparent session:', result.error);
        return false;
      }

      // Reconcile navigation synchronously after acknowledgement, before the list
      // refresh yields. Read the current selection so a user navigation during the
      // request is preserved rather than restoring the selection at drag start.
      const registry = get(sessionRegistryAtom);
      const affectedIds = new Set([sessionId]);
      const collectAncestors = (id: string | null) => {
        const seen = new Set<string>();
        while (id && !seen.has(id)) {
          seen.add(id);
          affectedIds.add(id);
          id = registry.get(id)?.parentSessionId ?? null;
        }
      };
      collectAncestors(result.previousParentId === undefined ? oldParentId : result.previousParentId);
      collectAncestors(newParentId);
      const selection = get(selectedWorkstreamAtom(workspacePath));
      const activeId = selection && get(workstreamStateAtom(selection.id)).activeChildId;
      set(sessionParentIdAtom(sessionId), newParentId);
      // Mirrors the store's move rule (#1858): the manager survives only while it is
      // still an ancestor at the new position; an undo restores it explicitly.
      const currentManagerId = registry.get(sessionId)?.createdBySessionId ?? null;
      let keepsManager = false;
      for (let id = newParentId, seen = new Set<string>(); id && !seen.has(id); id = registry.get(id)?.parentSessionId ?? null) {
        seen.add(id);
        if (id === currentManagerId) keepsManager = true;
      }
      const managerId = restoreManagerId !== undefined ? restoreManagerId : keepsManager ? currentManagerId : null;
      set(updateSessionStoreAtom, { sessionId, updates: { parentSessionId: newParentId, createdBySessionId: managerId } });
      const updatedRegistry = get(sessionRegistryAtom);
      const nodes = buildSessionTree([...updatedRegistry.values()]);
      const reconcile = (node: typeof nodes[number]) => {
        if (affectedIds.has(node.session.id)) {
          const id = node.session.id;
          const childIds = node.ids.filter(childId => childId !== id);
          const tabIds = node.session.sessionType === 'workstream' ? childIds : node.ids;
          const previousActive = get(workstreamStateAtom(id)).activeChildId;
          set(sessionChildrenAtom(id), childIds);
          set(workstreamStateAtom(id), {
            childSessionIds: childIds,
            type: childIds.length ? 'workstream' : node.session.worktreeId ? 'worktree' : 'single',
            worktreeId: node.session.worktreeId ?? null,
            activeChildId: previousActive && tabIds.includes(previousActive) ? previousActive : tabIds[0] ?? null,
          });
        }
        node.children.forEach(reconcile);
      };
      nodes.forEach(reconcile);
      if (selection && affectedIds.has(selection.id) && activeId && updatedRegistry.has(activeId)) {
        const rootId = sessionTreeRootId(activeId, updatedRegistry);
        if (rootId !== selection.id) {
          const state = get(workstreamStateAtom(rootId));
          set(setActiveSessionInWorkstreamAtom, { workstreamId: rootId, sessionId: activeId });
          set(setSelectedWorkstreamAtom, {
            workspacePath,
            selection: { id: rootId, type: state.type === 'workstream' ? 'workstream' : state.type === 'worktree' ? 'worktree' : 'session' },
          });
        }
      }
      await set(refreshSessionListAtom);
      onMoved?.({ parentId: result.previousParentId === undefined ? oldParentId : result.previousParentId, managerId: result.previousManagerId ?? null });
      return true;
    } catch (error) {
      console.error(`[sessions] Failed to reparent session ${sessionId}:`, error);
      return false;
    }
  }
);

/**
 * Row that should open its inline title editor once it renders. Set when the
 * user creates a workstream from the + menu so the default name is easy to change.
 */
export const pendingSessionRenameAtom = atom<string | null>(null);

/**
 * Create a user-made workstream: an empty `workstream` container row marked
 * `userWorkstream` so the sidebar never merges it into a single session, then
 * move `sessionIds` into it. Moves go through `reparentSessionAtom`, which never
 * assigns a manager, so the sessions inside stay peers.
 *
 * Returns the new workstream id, or null when the row could not be created.
 * Sessions that fail to move stay where they were and are counted in `failed`.
 */
export const createWorkstreamAtom = atom(
  null,
  async (get, set, { workspacePath, title, sessionIds = [], select = false, rename = false }: {
    workspacePath: string;
    title?: string;
    sessionIds?: readonly string[];
    /** Select the new workstream in Agent mode (shows its empty state when it has no sessions). */
    select?: boolean;
    /** Open the inline title editor on the new row. */
    rename?: boolean;
  }): Promise<{ id: string; failed: number } | null> => {
    if (!workspacePath) throw new Error('createWorkstreamAtom requires workspacePath');
    if (!window.electronAPI) return null;
    const id = crypto.randomUUID();
    const name = title?.trim() || 'New Workstream';
    const result = await window.electronAPI.invoke('sessions:create', {
      session: {
        id,
        provider: 'claude-code',
        title: name,
        sessionType: 'workstream',
        metadata: { isWorkstreamRoot: true, userWorkstream: true },
      },
      workspaceId: workspacePath,
      // A container is not a session anybody asked to run; count it as app-made.
      launchSource: 'workstream_convert',
    });
    if (!result?.success) {
      console.error('[sessions] Failed to create workstream:', result?.error);
      return null;
    }
    // Show the row now; the list refresh below replaces it with the stored one.
    const now = Date.now();
    set(sessionRegistryAtom, new Map(get(sessionRegistryAtom)).set(id, {
      id, title: name, provider: 'claude-code', sessionType: 'workstream', userWorkstream: true,
      workspaceId: workspacePath, worktreeId: null, parentSessionId: null, childCount: 0, uncommittedCount: 0,
      createdAt: now, updatedAt: now, messageCount: 0, isArchived: false, isPinned: false,
    }));
    await set(refreshSessionListAtom);
    let failed = 0;
    for (const sessionId of sessionIds) {
      const oldParentId = get(sessionRegistryAtom).get(sessionId)?.parentSessionId ?? null;
      const moved = await set(reparentSessionAtom, { sessionId, oldParentId, newParentId: id, workspacePath });
      if (!moved) failed++;
    }
    if (rename) set(pendingSessionRenameAtom, id);
    if (select) set(setSelectedWorkstreamAtom, { workspacePath, selection: { type: 'workstream', id } });
    return { id, failed };
  }
);

/**
 * Open sessions list - just IDs and names for tab display.
 * AgenticPanel manages this list (open/close tabs).
 * AISessionView instances manage their own full session data.
 */
export const openSessionsAtom = atom<OpenSession[]>([]);

/**
 * Track in-flight load promises to deduplicate concurrent loads for the same session.
 * Multiple components (SessionTranscript, AgentWorkstreamPanel) may call loadSessionDataAtom
 * simultaneously for the same session. Without deduplication, each triggers a separate
 * IPC round-trip + DB query (2+ seconds each for large sessions).
 */
const loadSessionPromises = new Map<string, Promise<SessionData | null>>();
const loadSessionWorkspaces = new Map<string, string>();

export function isSessionLoadInFlight(sessionId: string): boolean {
  return loadSessionPromises.has(sessionId);
}
/** Non-atom transcript caches release their references at the same boundary. */
export const sessionDataReleaseListenersAtom = atom<ReadonlySet<(sessionId: string) => void>>(new Set<(sessionId: string) => void>());
const closedSessionWorkspacesAtom = atom<Set<string>>(new Set<string>());
const sessionWorkspaceGenerationsAtom = atom<Map<string, object>>(new Map());

function canReleaseSessionData(get: Getter, sessionId: string): boolean {
  return !get(sessionProcessingAtom(sessionId)) && !get(sessionHasPendingInteractivePromptAtom(sessionId));
}

function releaseSessionData(get: Getter, set: Setter, sessionId: string, next: SessionData | null): void {
  set(sessionStoreAtom(sessionId), next);
  for (const release of get(sessionDataReleaseListenersAtom)) release(sessionId);
  // Unmounted derived atoms can otherwise keep their last large value cached.
  for (const family of [sessionMessagesAtom, sessionCurrentTeammatesAtom, sessionCurrentTodosAtom, sessionDocumentContextAtom]) {
    for (const id of family.getParams()) {
      if (id === sessionId) { get<unknown>(family(sessionId)); break; }
    }
  }
}

/** Drop full history only. Drafts and atom identities survive close/reopen. */
export const pruneClosedSessionDataAtom = atom(null, (get, set) => {
  const closed = get(closedSessionWorkspacesAtom);
  if (closed.size === 0) return;
  for (const sessionId of sessionStoreAtom.getParams()) {
    const data = get(sessionStoreAtom(sessionId));
    if (!data?.workspacePath || !closed.has(data.workspacePath) || !canReleaseSessionData(get, sessionId)) continue;
    releaseSessionData(get, set, sessionId, null);
  }
});

/**
 * Drop a session's messages but keep its metadata (title, archived, worktree,
 * token usage), which the workstream tabs and panels read without a viewer.
 * Returns false when the session is busy and must stay resident.
 */
export const evictSessionMessagesAtom = atom(null, (get, set, sessionId: string): boolean => {
  if (!canReleaseSessionData(get, sessionId)) return false;
  const data = get(sessionStoreAtom(sessionId));
  if (!isSessionDataResident(data) || isSessionLoadInFlight(sessionId)) return true;
  releaseSessionData(get, set, sessionId, { ...data!, messages: [], messagesEvicted: true });
  return true;
});

export const setSessionWorkspaceOpenAtom = atom(
  null,
  (get, set, { workspacePath, isOpen }: { workspacePath: string; isOpen: boolean }) => {
    const closed = new Set(get(closedSessionWorkspacesAtom));
    if (isOpen) {
      closed.delete(workspacePath);
    } else {
      closed.add(workspacePath);
      sessionListCache.delete(workspacePath);
      const generations = new Map(get(sessionWorkspaceGenerationsAtom));
      generations.set(workspacePath, {});
      set(sessionWorkspaceGenerationsAtom, generations);
      for (const [id, path] of loadSessionWorkspaces) {
        if (path === workspacePath) {
          loadSessionPromises.delete(id);
          loadSessionWorkspaces.delete(id);
          set(sessionLoadingAtom(id), false);
        }
      }
      for (const [id, reload] of pendingReloads) {
        if (reload.workspacePath === workspacePath) {
          reload.aborted = true;
          pendingReloads.delete(id);
        }
      }
    }
    set(closedSessionWorkspacesAtom, closed);
    set(pruneClosedSessionDataAtom);
  }
);


/** The thrown reason, without Electron's "Error invoking remote method" wrapper. */
function describeSessionLoadError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']*': /, '');
}

/**
 * Load session data into the atom.
 * Called by AISessionView on mount.
 */
export const loadSessionDataAtom = atom(
  null,
  async (get, set, { sessionId, workspacePath }: { sessionId: string; workspacePath: string }) => {
    if (!sessionId || !workspacePath || !window.electronAPI) {
      return null;
    }

    if (get(closedSessionWorkspacesAtom).has(workspacePath) && canReleaseSessionData(get, sessionId)) return null;
    const generation = get(sessionWorkspaceGenerationsAtom).get(workspacePath);
    loadSessionWorkspaces.set(sessionId, workspacePath);

    // Deduplicate: if a load is already in-flight for this session, reuse its promise
    const existing = loadSessionPromises.get(sessionId);
    if (existing) {
      const result = await existing;
      return result;
    }

    set(sessionLoadingAtom(sessionId), true);
    set(sessionLoadErrorAtom(sessionId), null);
    const draftWasHydrated = get(sessionDraftHydratedAtom(sessionId));
    const draftModifiedAtStart = get(sessionDraftLocalModifiedAtAtom(sessionId));

    const messagesAtStart = captureTranscriptMessages(get(sessionStoreAtom(sessionId))?.messages ?? []);
    const loadPromise = (async () => {
    try {
      const sessionData = await window.electronAPI.aiLoadSession(sessionId, workspacePath);
      if (get(sessionWorkspaceGenerationsAtom).get(workspacePath) !== generation ||
          (get(closedSessionWorkspacesAtom).has(workspacePath) && canReleaseSessionData(get, sessionId))) return null;
      if (sessionData) {
        // Validate model field (for debugging)
        const model = sessionData.model;
        if (!model || !model.includes(':')) {
          console.warn(`[sessions] Session ${sessionId} has invalid model "${model}" - this indicates a bug in session creation`);
        }

        sessionData.messages = reconcileTranscriptMessages(
          get(sessionStoreAtom(sessionId))?.messages ?? [], sessionData.messages ?? [],
          { startedWith: messagesAtStart },
        );
        warnOnDuplicateUserPrompt(sessionId, 'load', sessionData.messages);
        // Set sessionStoreAtom - derived atoms (mode, model, archived) will automatically sync
        set(sessionStoreAtom(sessionId), sessionData);

        // Seed the persisted draft only if no authoritative local/programmatic
        // value existed and the user did not type while the load was in flight.
        if (
          !draftWasHydrated &&
          get(sessionDraftLocalModifiedAtAtom(sessionId)) === draftModifiedAtStart
        ) {
          set(sessionDraftInputAtom(sessionId), sessionData.draftInput ?? '');
        }
        set(sessionDraftHydratedAtom(sessionId), true);

        // Initialize workstream state if this is a worktree session
        // This ensures type='worktree' is set even when loading from DB
        if (sessionData.worktreeId) {
          const currentState = store.get(workstreamStateAtom(sessionId));
          if (currentState.type !== 'worktree') {
            set(workstreamStateAtom(sessionId), {
              type: 'worktree',
              worktreeId: sessionData.worktreeId,
            });
          }
        }

        return sessionData;
      }
    } catch (error) {
      console.error(`[sessions] Failed to load session ${sessionId}:`, error);
      if (get(sessionWorkspaceGenerationsAtom).get(workspacePath) === generation) {
        set(sessionLoadErrorAtom(sessionId), describeSessionLoadError(error));
      }
    } finally {
      if (get(sessionWorkspaceGenerationsAtom).get(workspacePath) === generation) {
        set(sessionLoadingAtom(sessionId), false);
      }
    }

    return null;
    })();

    loadSessionPromises.set(sessionId, loadPromise);
    try {
      return await loadPromise;
    } finally {
      if (loadSessionPromises.get(sessionId) === loadPromise) {
        loadSessionPromises.delete(sessionId);
        loadSessionWorkspaces.delete(sessionId);
      }
    }
  }
);

/**
 * Update session data in the atom (after streaming updates, etc.).
 * @deprecated Use updateSessionStoreAtom instead - it syncs both stores
 */
export const updateSessionDataAtom = atom(
  null,
  (get, set, { sessionId, updates }: { sessionId: string; updates: Partial<SessionData> }) => {
    if (process.env.NODE_ENV === 'development') {
      console.warn('[DEPRECATED] updateSessionDataAtom is deprecated. Use updateSessionStoreAtom instead.');
    }
    const current = get(sessionStoreAtom(sessionId));
    if (current) {
      set(sessionStoreAtom(sessionId), { ...current, ...updates });
    }
  }
);

/**
 * Track pending reloads per session to prevent concurrent race conditions.
 * When multiple reload requests come in rapidly (e.g., multiple message-logged events),
 * only the latest fetch should update the state to avoid stale data overwrites.
 */
const pendingReloads = new Map<string, { version: number; aborted: boolean; workspacePath: string }>();

function preserveEquivalentValue<T>(current: T | undefined, next: T | undefined): T | undefined {
  if (current === undefined || next === undefined) return next;
  return deepEqual(current, next) ? current : next;
}

export function preserveReloadIdentity(current: SessionData, next: SessionData): SessionData {
  const normalizedMessages = preserveTranscriptMessageIdentity(current.messages, next.messages);
  const currentTeammates = Array.isArray(current.metadata?.currentTeammates)
    ? current.metadata.currentTeammates
    : undefined;
  const nextTeammates = Array.isArray(next.metadata?.currentTeammates)
    ? next.metadata.currentTeammates
    : undefined;
  const currentTodos = Array.isArray(current.metadata?.currentTodos)
    ? current.metadata.currentTodos
    : undefined;
  const nextTodos = Array.isArray(next.metadata?.currentTodos)
    ? next.metadata.currentTodos
    : undefined;

  let metadata = next.metadata;
  if (currentTeammates && nextTeammates && deepEqual(currentTeammates, nextTeammates)) {
    metadata = {
      ...(metadata ?? {}),
      currentTeammates,
    };
  }
  if (currentTodos && nextTodos && deepEqual(currentTodos, nextTodos)) {
    metadata = {
      ...(metadata ?? {}),
      currentTodos,
    };
  }

  const tokenUsage = preserveEquivalentValue(current.tokenUsage, next.tokenUsage);

  return {
    ...next,
    messages: normalizedMessages ?? next.messages,
    ...(tokenUsage !== next.tokenUsage ? { tokenUsage } : {}),
    ...(metadata !== next.metadata ? { metadata } : {}),
  };
}

/**
 * Reload session data from database.
 * Called after message-logged events, etc.
 *
 * Uses version tracking to prevent race conditions when multiple reloads
 * are triggered in rapid succession (e.g., from multiple message-logged events).
 * Only the most recent reload will update the atom state.
 */
export const reloadSessionDataAtom = atom(
  null,
  async (get, set, { sessionId, workspacePath }: { sessionId: string; workspacePath: string }) => {
    if (!sessionId || !workspacePath || !window.electronAPI) {
      return;
    }

    if (get(closedSessionWorkspacesAtom).has(workspacePath) && canReleaseSessionData(get, sessionId)) return;
    // Background triggers (message-logged, completion) refresh a session this
    // window holds; they must not load the full history of one nobody is
    // viewing. A viewer mounting calls loadSessionDataAtom instead.
    if (!isSessionDataResident(get(sessionStoreAtom(sessionId))) && !isSessionLoadInFlight(sessionId)) return;

    // Create a new version for this reload request
    const existingPending = pendingReloads.get(sessionId);
    if (existingPending) {
      // Mark the existing reload as aborted - it should not update state
      existingPending.aborted = true;
    }

    const currentVersion = (existingPending?.version || 0) + 1;
    const thisReload = { version: currentVersion, aborted: false, workspacePath };
    pendingReloads.set(sessionId, thisReload);
    const messagesAtStart = captureTranscriptMessages(get(sessionStoreAtom(sessionId))?.messages ?? []);

    try {
      const sessionData = await window.electronAPI.aiLoadSession(sessionId, workspacePath);

      // Check if this reload was superseded by a newer one
      if (thisReload.aborted ||
          (get(closedSessionWorkspacesAtom).has(workspacePath) && canReleaseSessionData(get, sessionId))) {
        return;
      }

      if (sessionData) {
        const current = get(sessionStoreAtom(sessionId));

        sessionData.messages = reconcileTranscriptMessages(
          current?.messages ?? [], sessionData.messages ?? [], { startedWith: messagesAtStart },
        );
        warnOnDuplicateUserPrompt(sessionId, 'reload', sessionData.messages);
        if (current) {
          // Preserve read state
          const preservedTimestamp = current.lastReadMessageTimestamp || 0;
          const dbTimestamp = sessionData.lastReadMessageTimestamp || 0;
          sessionData.lastReadMessageTimestamp = Math.max(preservedTimestamp, dbTimestamp);

          // Token usage comes from IPC more often than the DB, so preserve the
          // existing reference whenever the DB payload hasn't materially changed.
          if (current.tokenUsage && deepEqual(current.tokenUsage, sessionData.tokenUsage)) {
            sessionData.tokenUsage = current.tokenUsage;
          }
        }

          const normalizedSessionData = preserveReloadIdentity(current ?? sessionData, sessionData);

          // Final check before updating state - ensure we weren't superseded
          if (!thisReload.aborted) {
            // console.log(`[TRANSCRIPT-DEBUG] reloadSessionDataAtom: setting ${sessionData.messages?.length ?? 0} messages from DB for session ${sessionId}`);
            set(sessionStoreAtom(sessionId), normalizedSessionData);
            // Note: sessionModeAtom, sessionModelAtom, and sessionArchivedAtom are derived from sessionStoreAtom,
            // so they automatically stay in sync when sessionStoreAtom is updated
          }
      }
    } catch (error) {
      console.error(`[sessions] Failed to reload session ${sessionId}:`, error);
    } finally {
      // Clean up if this was the latest reload
      const currentPending = pendingReloads.get(sessionId);
      if (currentPending === thisReload) {
        pendingReloads.delete(sessionId);
      }
    }
  }
);

/**
 * Clean up session atoms when closing a session tab.
 */
export const cleanupSessionAtom = atom(null, (get, set, sessionId: string) => {
  // Remove all per-session atoms
  sessionStoreAtom.remove(sessionId);
  sessionLoadingAtom.remove(sessionId);
  sessionLoadErrorAtom.remove(sessionId);
  sessionModeAtom.remove(sessionId);
  sessionModelAtom.remove(sessionId);
  sessionArchivedAtom.remove(sessionId);
  sessionProcessingAtom.remove(sessionId);
  sessionProcessingStateAtom.remove(sessionId);
  sessionHostTurnIdAtom.remove(sessionId);
  sessionUnreadAtom.remove(sessionId);
  sessionPendingPromptAtom.remove(sessionId);
  sessionPendingPromptsAtom.remove(sessionId);
  promptsAtTurnEndAtom.remove(sessionId);
  recentPromptAnswersAtom.remove(sessionId);
  sessionHasPendingInteractivePromptAtom.remove(sessionId);
  sessionLastReadAtom.remove(sessionId);
  sessionDraftInputAtom.remove(sessionId);
  sessionDraftHydratedAtom.remove(sessionId);
  sessionDraftAttachmentsAtom.remove(sessionId);
  sessionLastSubmitAtAtom.remove(sessionId);
  sessionDraftLocalModifiedAtAtom.remove(sessionId);
  aiInputHistoryAtom.remove(sessionId);
  // Hierarchical session atoms
  sessionChildrenAtom.remove(sessionId);
  sessionActiveChildAtom.remove(sessionId);
  sessionParentIdAtom.remove(sessionId);
});

/**
 * Derived: total unread session count.
 * Badge component subscribes to show count in sidebar.
 */
export const totalUnreadCountAtom = atom((get) => {
  const sessions = get(sessionListAtom);
  return sessions.filter((s) => get(sessionUnreadAtom(s.id))).length;
});

/**
 * Derived: unread session ids in one session list's scope (#1307). The key is a
 * JSON-encoded `SessionListScope`. Returns the previous array while the set is
 * unchanged, so the list re-renders only when an unread flag in scope flips.
 */
export const sessionListUnreadIdsAtom = atomFamily((scopeKey: string) => {
  const scope = JSON.parse(scopeKey) as SessionListScope;
  let previous: string[] = [];
  return atom((get) => {
    const next = unreadSessionIdsInScope(get(sessionRegistryAtom), scope, (id) => get(sessionUnreadAtom(id)));
    if (next.length === previous.length && next.every((id, i) => id === previous[i])) return previous;
    previous = next;
    return next;
  });
});

/**
 * Derived: any session processing.
 * Useful for global processing indicator.
 */
export const anySessionProcessingAtom = atom((get) => {
  const sessions = get(sessionListAtom);
  return sessions.some((s) => get(sessionProcessingAtom(s.id)));
});

/**
 * Derived: any session with pending interactive prompt.
 * Useful for global attention indicator.
 */
export const anyPendingInteractivePromptAtom = atom((get) => {
  const sessions = get(sessionListAtom);
  return sessions.some((s) => get(sessionHasPendingInteractivePromptAtom(s.id)));
});

/**
 * Actions for managing sessions.
 */

/**
 * Mark a session as read (clear unread).
 * Called when user views the session.
 * Persists to database metadata for cross-device sync.
 */
export const markSessionReadAtom = atom(null, (get, set, sessionId: string) => {
  const wasUnread = get(sessionUnreadAtom(sessionId));

  const now = Date.now();
  set(sessionUnreadAtom(sessionId), false);
  set(sessionLastReadAtom(sessionId), now);
  set(clearSessionUnreadAtom, { sessionId });

  // Always push lastReadAt through sync for cross-device read state.
  // Even if this device didn't consider the session "unread", another device
  // (e.g. iOS) may show it as unread because it tracks read state independently
  // via lastReadAt vs lastMessageAt. We must always sync the read timestamp
  // so other devices can clear their unread indicators.
  window.electronAPI?.invoke('ai:updateSessionMetadata', sessionId, {
    metadata: { hasUnread: false, lastReadAt: now },
  }).catch((err: Error) => {
    console.error('[sessions] Failed to persist read state:', err);
  });
});

/**
 * Mark several sessions as read at once (e.g. a whole workstream).
 * Deduplicates so a parent id that also appears in its child list is only sent once.
 */
export const markSessionsReadAtom = atom(null, (get, set, sessionIds: string[]) => {
  for (const sessionId of new Set(sessionIds)) {
    set(markSessionReadAtom, sessionId);
  }
});

/**
 * Mark sessions as unread by hand (#1201). Sets the same state new output sets
 * in the background (sessionStateListeners `markBackgroundSessionUnread`), so the
 * dot, the workspace activity and the phone all show it; opening clears it.
 */
export const markSessionsUnreadAtom = atom(null, (get, set, sessionIds: string[]) => {
  const registry = get(sessionRegistryAtom);
  for (const sessionId of new Set(sessionIds)) {
    const sessionType = registry.get(sessionId)?.sessionType;
    // Containers have no conversation of their own to read.
    if (sessionType === 'workstream' || sessionType === 'blitz') continue;
    set(sessionUnreadAtom(sessionId), true);
    const workspacePath = registry.get(sessionId)?.workspaceId;
    if (workspacePath) set(markSessionUnreadAtom, { sessionId, workspacePath });
    window.electronAPI?.invoke('ai:updateSessionMetadata', sessionId, {
      metadata: { hasUnread: true },
    }).catch((err: Error) => {
      console.error('[sessions] Failed to persist unread state:', err);
    });
  }
});

/**
 * Set session as active.
 * Also marks it as read.
 */
export const setActiveSessionAtom = atom(
  null,
  (get, set, sessionId: string | null) => {
    set(activeSessionIdAtom, sessionId);
    if (sessionId) {
      set(markSessionReadAtom, sessionId);
    }
  }
);

/**
 * Remove a session and clean up its atoms.
 */
// ============================================================
// Session list loading and refresh
// ============================================================

// SessionListItem interface and sessionMetaToListItem conversion deleted.
// SessionMeta IS the list item type now. See SessionListItem type alias above.

/**
 * Derived: Root sessions only (no parent).
 * These are the sessions that should show in the main session history list.
 * Child sessions are displayed as tabs within their parent.
 * Filters by showArchivedSessionsAtom to hide/show archived sessions.
 * Now derives from sessionRegistryAtom instead of sessionListFullAtom.
 */
export const sessionListRootAtom = atom<SessionListItem[]>((get) => {
  const registry = get(sessionRegistryAtom);
  const workspacePath = get(sessionListWorkspaceAtom) || '';
  const showArchived = get(showArchivedSessionsAtom);
  const host = get(selectedMachineAtom(workspacePath));

  return Array.from(registry.values())
    .filter(s => {
      // GitHub #1887: the send path rejects a session whose workspace_id is not
      // this workspace, so never list one (the registry is shared per window).
      if (workspacePath && s.workspaceId && s.workspaceId !== workspacePath) return false;
      if ((s.remoteHostDeviceId ?? "") !== host) return false;
      if (!showArchived && s.isArchived) return false;
      // Root sessions (no parent) are always included
      if (!s.parentSessionId) return true;
      // Blitz child sessions must also be included so they appear in worktreeGroupsData
      // and can be grouped into BlitzGroup via their parentSessionId
      const parent = registry.get(s.parentSessionId);
      return parent?.sessionType === 'blitz';
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
});

/**
 * Derived: Sessions for chat mode dropdown.
 * Includes standalone sessions and workstream children, but excludes:
 * - Workstream containers (parents with no conversation of their own)
 * - Worktree sessions (they're against different directories)
 * Now derives from sessionRegistryAtom instead of sessionListFullAtom.
 */
export const sessionListChatAtom = atom<SessionMeta[]>((get) => {
  const registry = get(sessionRegistryAtom);

  return Array.from(registry.values())
    .filter(s => {
      if (s.agentRole === 'meta-agent') return false;
      // Exclude worktree sessions
      if (s.worktreeId) return false;
      if (isWorkstreamContainer(s)) return false;
      return true;
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
});

/**
 * Whether the session list is currently loading.
 */
export const sessionListLoadingAtom = atom<boolean>(false);

/**
 * Current workspace path for session list.
 * Used to know when to refresh.
 */
export const sessionListWorkspaceAtom = atom<string | null>(null);

/**
 * The project whose session list the registry last loaded successfully.
 * `sessionListLoadingAtom` is false before the first load and after a failed
 * one, so "the registry is empty" alone does not mean the project has no
 * sessions; this does, together with an empty registry.
 */
export const sessionListLoadedWorkspaceAtom = atom<string | null>(null);

/** True when the registry holds no sessions. */
export const sessionRegistryEmptyAtom = atom((get) => get(sessionRegistryAtom).size === 0);

/**
 * Show archived sessions toggle.
 */
export const showArchivedSessionsAtom = atom<boolean>(false);

/**
 * Refresh the session list from the database.
 * This is an action atom that fetches from IPC and updates the list.
 * @param includeArchivedOverride - Optional explicit value for includeArchived.
 *   If provided, uses this value instead of reading from showArchivedSessionsAtom.
 *   This avoids race conditions when the atom is updated but not yet committed.
 */
let sessionListRefreshVersion = 0;
let countsRequestVersion = 0;

export const refreshSessionCountsAtom = atom(null, async (get, set, workspacePath: string) => {
  if (get(sessionListWorkspaceAtom) !== workspacePath) return;
  const version = ++countsRequestVersion;
  try {
    const result = await window.electronAPI.invoke('sessions:get-uncommitted-counts', workspacePath);
    if (!result?.success || !result.counts || version !== countsRequestVersion ||
        get(sessionListWorkspaceAtom) !== workspacePath) return;
    const current = get(sessionRegistryAtom);
    let updated: Map<string, SessionMeta> | undefined;
    for (const [id, session] of current) {
      const count = result.counts[id] ?? 0;
      if (session.remoteHostDeviceId || session.uncommittedCount === count) continue;
      updated ??= new Map(current);
      updated.set(id, { ...session, uncommittedCount: count });
    }
    if (updated) set(sessionRegistryAtom, updated);
  } catch (error) {
    console.error('[sessions] Failed to refresh uncommitted counts:', error);
  }
});

export const refreshSessionListAtom = atom(
  null,
  async (get, set, includeArchivedOverride?: boolean) => {
    const workspacePath = get(sessionListWorkspaceAtom);
    if (!workspacePath || !window.electronAPI) {
      return;
    }

    const refreshVersion = ++sessionListRefreshVersion;
    const showArchived = includeArchivedOverride ?? get(showArchivedSessionsAtom);

    try {
      set(sessionListLoadingAtom, true);
      const result = await window.electronAPI.invoke('sessions:list', workspacePath, {
        includeArchived: showArchived,
        includeUncommittedCounts: false,
      });

      if (get(sessionListWorkspaceAtom) !== workspacePath || refreshVersion !== sessionListRefreshVersion) return;

      if (result.success && Array.isArray(result.sessions)) {
        // Map IPC results directly into registry (single pass, no intermediate type)
        const registry = new Map<string, SessionMeta>();
        const previous = get(sessionRegistryAtom);
        for (const s of result.sessions) {
          const metadata = sessionListMetadata(s, workspacePath);
          if (!metadata.remoteHostDeviceId) metadata.uncommittedCount = previous.get(s.id)?.uncommittedCount ?? 0;
          registry.set(s.id, metadata);

          // Initialize unread state from database metadata (for cross-device sync)
          if (s.hasUnread) {
            set(sessionUnreadAtom(s.id), true);
          }
          // Rehydrate the pending-interactive-prompt indicator from the
          // authoritative DB field. Write BOTH directions so a stuck-true
          // atom (e.g. from a missed resolve event after a renderer reload)
          // gets corrected on the next session-list refresh. Persisted by
          // main-process setSessionPendingPrompt on every prompt open/resolve.
          set(sessionHasPendingInteractivePromptAtom(s.id), !!s.hasPendingInteractivePrompt);
        }

        set(sessionRegistryAtom, registry);
        set(sessionLaunchCountsAtom, result.launchedSessionCounts ?? {});
        set(sessionListLoadedWorkspaceAtom, workspacePath);

        // Navigation only needs the hierarchy. Update badges once Git finishes.
        void set(refreshSessionCountsAtom, workspacePath);
      }
    } catch (error) {
      console.error('[sessions] Failed to refresh session list:', error);
    } finally {
      if (refreshVersion === sessionListRefreshVersion) set(sessionListLoadingAtom, false);
    }
  }
);

/**
 * Initialize the session list for a workspace.
 * Call this when the workspace is opened.
 *
 * This function is deduplicated - if called multiple times for the same workspace,
 * subsequent calls will return immediately (if already initialized) or return the
 * existing promise (if initialization is in progress).
 * This prevents redundant database queries when multiple components mount simultaneously.
 */
let initInProgress: Promise<void> | null = null;
let lastInitWorkspacePath: string | null = null;
/** Session list of each project this window switched away from, by workspace path. */
const sessionListCache = new Map<string, { registry: Map<string, SessionMeta>; launchCounts: Record<string, number> }>();
let initializedWorkspacePath: string | null = null;

export async function initSessionList(workspacePath: string): Promise<void> {
  // If already initialized for this workspace, return immediately. A rail
  // switch away and back before the other project's load finished leaves
  // initializedWorkspacePath on this project while the list points at the
  // other one, so the list's workspace must match too.
  if (initializedWorkspacePath === workspacePath && store.get(sessionListWorkspaceAtom) === workspacePath) {
    return;
  }

  // If same workspace init is already in progress, return existing promise
  if (initInProgress && lastInitWorkspacePath === workspacePath) {
    return initInProgress;
  }

  lastInitWorkspacePath = workspacePath;
  const previousWorkspacePath = store.get(sessionListWorkspaceAtom);
  if (previousWorkspacePath !== workspacePath) {
    // The registry holds one project's sessions. Keep the outgoing project's
    // list and show the incoming one's cached list while it refetches, so a
    // rail switch back to a project does not blank the list for the round trip.
    // A switch can land before the outgoing project's first refresh did, when
    // the registry still holds an older project; cache only matching rows.
    const outgoing = [...store.get(sessionRegistryAtom)].filter(([, s]) => s.workspaceId === previousWorkspacePath);
    if (previousWorkspacePath && outgoing.length > 0) {
      sessionListCache.set(previousWorkspacePath, {
        registry: new Map(outgoing),
        launchCounts: store.get(sessionLaunchCountsAtom),
      });
    }
    const cached = sessionListCache.get(workspacePath);
    store.set(sessionLaunchCountsAtom, cached?.launchCounts ?? {});
    if (cached) store.set(sessionRegistryAtom, cached.registry);
  }
  store.set(sessionListWorkspaceAtom, workspacePath);

  // Trigger initial load and track the promise
  const load = store.set(refreshSessionListAtom);
  initInProgress = load;
  try {
    await load;
    // Mark as initialized only after successful completion, and only if the
    // list still shows this project: a switch during the load discards it.
    if (store.get(sessionListWorkspaceAtom) === workspacePath) initializedWorkspacePath = workspacePath;
  } finally {
    if (initInProgress === load) initInProgress = null;
  }
}

/**
 * Reset session list initialization state.
 * Call this when changing workspaces or when a full refresh is needed.
 */
export function resetSessionListInit(): void {
  initializedWorkspacePath = null;
  initInProgress = null;
  lastInitWorkspacePath = null;
}

/**
 * Add a new session to the full list (optimistic update).
 */
export const addSessionFullAtom = atom(
  null,
  (get, set, session: SessionListItem) => {
    // Update registry (single source of truth)
    const registry = new Map(get(sessionRegistryAtom));
    // Avoid duplicates
    if (registry.has(session.id)) {
      return;
    }
    registry.set(session.id, session);
    set(sessionRegistryAtom, registry);

    // Initialize sessionStoreAtom with minimal data so derived atoms (mode, model) work
    // This prevents showing default values before loadSessionDataAtom runs
    const existingStore = get(sessionStoreAtom(session.id));
    if (!existingStore) {
      set(sessionStoreAtom(session.id), {
        id: session.id,
        title: session.title || 'Untitled Session',
        provider: session.provider || 'claude-code',
        model: session.model || 'claude-code:sonnet',
        mode: 'agent',
        messages: [],
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        worktreeId: session.worktreeId || null,
        parentSessionId: session.parentSessionId || null,
      } as SessionData);
    }

    // File state is loaded lazily when FilesEditedSidebar mounts
  }
);

/**
 * Update a session in the registry.
 * @deprecated Use updateSessionStoreAtom instead for full sync
 */
export const updateSessionFullAtom = atom(
  null,
  (get, set, update: Partial<SessionListItem> & { id: string }) => {
    if (process.env.NODE_ENV === 'development') {
      console.warn('[DEPRECATED] updateSessionFullAtom is deprecated. Use updateSessionStoreAtom instead.');
    }

    // Update registry (single source of truth)
    const registry = new Map(get(sessionRegistryAtom));
    const meta = registry.get(update.id);
    if (meta) {
      registry.set(update.id, {
        ...meta,
        ...(update.title !== undefined && { title: update.title }),
        ...(update.updatedAt !== undefined && { updatedAt: update.updatedAt }),
        ...(update.isArchived !== undefined && { isArchived: update.isArchived }),
        ...(update.isPinned !== undefined && { isPinned: update.isPinned }),
        ...(update.parentSessionId !== undefined && { parentSessionId: update.parentSessionId }),
        ...(update.worktreeId !== undefined && { worktreeId: update.worktreeId }),
        ...(update.childCount !== undefined && { childCount: update.childCount }),
        ...(update.descendantCount !== undefined && { descendantCount: update.descendantCount }),
        ...(update.createdBySessionId !== undefined && { createdBySessionId: update.createdBySessionId }),
        ...(update.uncommittedCount !== undefined && { uncommittedCount: update.uncommittedCount }),
        ...(update.messageCount !== undefined && { messageCount: update.messageCount }),
        ...(update.provider !== undefined && { provider: update.provider }),
        ...(update.sessionType !== undefined && { sessionType: update.sessionType }),
        ...(update.phase !== undefined && { phase: update.phase }),
        ...(update.tags !== undefined && { tags: update.tags }),
      });
      set(sessionRegistryAtom, registry);
    }
  }
);

/**
 * Remove a session from the registry.
 */
export const removeSessionFullAtom = atom(null, (get, set, sessionId: string) => {
  // Remove from registry (single source of truth)
  const registry = new Map(get(sessionRegistryAtom));
  registry.delete(sessionId);
  set(sessionRegistryAtom, registry);
});

// ============================================================
// Workstream atoms for AgentMode rewrite
// A "workstream" represents whatever is selected in the left sidebar:
// - A single session (no children)
// - A workstream set (parent + child sessions)
// - A worktree set (worktree + associated sessions)
// ============================================================

/**
 * Type of workstream currently selected.
 */
export type WorkstreamType = 'session' | 'workstream' | 'worktree';

/**
 * Selection state for the workstream list.
 * Keyed by workspace path - each workspace has its own selection.
 */
export const selectedWorkstreamAtom = atomFamily((_workspacePath: string) =>
  atom<{ type: WorkstreamType; id: string } | null>(null)
);

/**
 * The local workstream the person is looking at: the stored selection, or
 * null while that project shows a remote host session in its place. Read this,
 * not `selectedWorkstreamAtom`, for anything that acts on "the workstream on
 * screen" (a new session's parent, the workstream panel's actions). The stored
 * selection, its restore and the selection fallback are untouched.
 */
export const viewedWorkstreamAtom = atomFamily((workspacePath: string) =>
  atom((get) => (hostSessionShownIn(get, workspacePath) ? null : get(selectedWorkstreamAtom(workspacePath))))
);

// Persist helper for selected workstream - called inline (no debounce needed,
// selection only changes on user click, not on rapid programmatic events).
// Using a standalone function avoids stale-closure issues after Vite HMR
// where a debounce timer callback would capture a stale module scope.
function persistSelectedWorkstream(workspacePath: string, selection: { type: WorkstreamType; id: string } | null): void {
  // console.log('[sessions] persistSelectedWorkstream:', selection?.type, selection?.id);
  window.electronAPI.invoke('workspace:update-state', workspacePath, {
    agenticCodingWindowState: {
      selectedWorkstream: selection,
    },
  }).catch((err: unknown) => {
    console.error('[sessions] Failed to persist selected workstream:', err);
  });
}

/**
 * Plain module-level callback invoked whenever a workstream is selected.
 * NOT a Jotai atom -- avoids Provider/store mismatch issues where the
 * atom getter inside setSelectedWorkstreamAtom reads from a different
 * store than the one used to register the callback.
 *
 * Used to trigger side effects (like exiting kanban view) without
 * creating circular dependencies between atom modules.
 * agentMode.ts imports from sessions.ts, so sessions.ts cannot import
 * agentMode atoms directly -- this callback breaks the cycle.
 */
let _workstreamSelectedHook: (() => void) | null = null;

export function registerWorkstreamSelectedHook(hook: (() => void) | null): void {
  _workstreamSelectedHook = hook;
}

/**
 * Set the selected workstream.
 * Handles marking the session as active/read.
 * Persists to workspace state for restore on reload.
 */
export const setSelectedWorkstreamAtom = atom(
  null,
  (get, set, { workspacePath, selection }: {
    workspacePath: string;
    selection: { type: WorkstreamType; id: string } | null;
  }) => {
    const prev = get(selectedWorkstreamAtom(workspacePath));
    set(selectedWorkstreamAtom(workspacePath), selection);
    // A local selection replaces a remote host session shown in its place (memory only).
    if (selection) set(selectedHostSessionAtom(workspacePath), null);
    if (selection) {
      const session = get(sessionRegistryAtom).get(selection.id);
      if (session) {
        const host = session.remoteHostDeviceId ?? '';
        set(selectedMachineAtom(workspacePath), host);
        set(machineSessionSelectionsAtom(workspacePath), previous => ({...previous, [host]: selection.id}));
      }
    }

    // Fire the selection hook (e.g., exit kanban view).
    // This fires on EVERY selection, including re-selecting the same session,
    // which is intentional -- the user explicitly navigated to a session.
    if (selection) {
      _workstreamSelectedHook?.();
    }

    // If selecting a single session OR a worktree session, set it as active immediately.
    // Worktree selections use a session ID as the selection ID, and may not go through
    // loadSessionChildrenAtom (e.g. blitz children), so we must initialize active child here.
    if (selection?.type === 'session' || selection?.type === 'worktree') {
      set(setActiveSessionAtom, selection.id);
      // For session/worktree selections, the selected session is both the workstream root
      // and the active session tab.
      set(setWorkstreamActiveChildAtom, { workstreamId: selection.id, childId: selection.id });
    }
    // For workstream parents, do NOT set activeChildId here.
    // Let loadSessionChildren or persisted state handle it.

    // Persist to workspace state immediately (fire-and-forget).
    // No debounce needed: selection only changes on explicit user navigation.
    persistSelectedWorkstream(workspacePath, selection);
  }
);

/**
 * Session IDs belonging to a workstream.
 * For single sessions: [sessionId]
 * For workstreams: [childIds] (parent is just a container, not displayed)
 * For worktrees: [sessionId1, sessionId2, ...]
 *
 * This is a derived atom that reads from existing session state.
 */
export const workstreamSessionsAtom = atomFamily((workstreamId: string) =>
  atom((get) => {
    const registry = get(sessionRegistryAtom);
    // Archived per the loaded transcript or the list row; an unloaded child only has the row.
    const filterArchived = (sessionIds: string[]) =>
      sessionIds.filter(id => !get(sessionArchivedAtom(id)) && !registry.get(id)?.isArchived);

    const meta = registry.get(workstreamId);
    const subtree = buildSessionTree([...registry.values()]).find(node => node.session.id === workstreamId);
    const loadedChildren = get(sessionChildrenAtom(workstreamId));
    if (subtree && subtree.ids.length > 1) {
      return filterArchived(meta?.sessionType === 'workstream' ? subtree.ids.slice(1) : subtree.ids);
    }
    if (loadedChildren.length) return filterArchived(meta?.sessionType === 'workstream' ? loadedChildren : [workstreamId, ...loadedChildren]);
    // A container with no visible sessions has no tabs; it is never its own tab.
    if (meta?.sessionType === 'workstream') return [];
    const worktreeId = meta?.worktreeId ?? get(sessionStoreAtom(workstreamId))?.worktreeId;
    if (worktreeId && registry.get(meta?.parentSessionId ?? '')?.sessionType === 'blitz') {
      const sessions = [...registry.values()].filter(row => row.worktreeId === worktreeId).sort((a,b) => a.createdAt-b.createdAt).map(row=>row.id);
      return filterArchived(sessions.length ? sessions : [workstreamId]);
    }
    return filterArchived([workstreamId]);
  })
);

/**
 * Set the active session within a workstream.
 * Handles marking the session as read.
 * Note: This wraps setWorkstreamActiveChildAtom from workstreamState.ts
 */
export const setActiveSessionInWorkstreamAtom = atom(
  null,
  (get, set, { workstreamId, sessionId }: { workstreamId: string; sessionId: string }) => {
    // A workstream container has no transcript and must never be the active session.
    if (get(sessionRegistryAtom).get(sessionId)?.sessionType === 'workstream') return;
    set(setWorkstreamActiveChildAtom, { workstreamId, childId: sessionId });
    // Opening a local session replaces a remote host session shown in its place (memory only).
    const shownWorkspace = get(activeWorkspacePathAtom);
    if (shownWorkspace) set(selectedHostSessionAtom(shownWorkspace), null);
    set(markSessionReadAtom, sessionId);
    // Also set the global active session so components like VoiceModeButton
    // (which live outside of the workstream context) can read it.
    set(activeSessionIdAtom, sessionId);
  }
);

/**
 * The session Agent mode publishes as active for a selection: its active tab,
 * else the selected row itself. A workstream container is never the answer, so
 * voice and other global consumers cannot address a prompt to it.
 */
export const selectedActiveSessionIdAtom = atomFamily((selectedId: string) =>
  atom((get) => {
    const registry = get(sessionRegistryAtom);
    const candidate = get(workstreamStateAtom(selectedId)).activeChildId || selectedId;
    return registry.get(candidate)?.sessionType === 'workstream' ? null : candidate;
  })
);

/**
 * Derived: Is any session in this workstream processing?
 */
export const workstreamProcessingAtom = atomFamily((workstreamId: string) =>
  atom((get) => {
    const sessions = get(workstreamSessionsAtom(workstreamId));
    return sessions.some(id => get(sessionProcessingAtom(id)));
  })
);

/**
 * Derived: Unique tags across all sessions in this workstream (parent + children).
 * Returns a deduplicated, sorted array of tag strings.
 */
export const workstreamTagsAtom = atomFamily((workstreamId: string) =>
  atom((get) => {
    const sessions = get(workstreamSessionsAtom(workstreamId));
    const registry = get(sessionRegistryAtom);
    const tagSet = new Set<string>();

    // Collect tags from the workstream root itself
    const rootMeta = registry.get(workstreamId);
    if (rootMeta?.tags) {
      for (const tag of rootMeta.tags) tagSet.add(tag);
    }

    // Collect tags from all child sessions
    for (const sessionId of sessions) {
      const meta = registry.get(sessionId);
      if (meta?.tags) {
        for (const tag of meta.tags) tagSet.add(tag);
      }
    }

    return Array.from(tagSet).sort();
  })
);

/**
 * Derived: Does any session in this workstream have unread messages?
 */
export const workstreamUnreadAtom = atomFamily((workstreamId: string) =>
  atom((get) => {
    const sessions = get(workstreamSessionsAtom(workstreamId));
    return sessions.some(id => get(sessionUnreadAtom(id)));
  })
);

/**
 * Derived: Does any session in this workstream have a pending prompt?
 */
export const workstreamPendingPromptAtom = atomFamily((workstreamId: string) =>
  atom((get) => {
    const sessions = get(workstreamSessionsAtom(workstreamId));
    return sessions.some(id => get(sessionPendingPromptAtom(id)));
  })
);

/**
 * Derived: Does any session in this workstream have a pending interactive prompt?
 */
export const workstreamPendingInteractivePromptAtom = atomFamily((workstreamId: string) =>
  atom((get) => {
    const sessions = get(workstreamSessionsAtom(workstreamId));
    return sessions.some(id => get(sessionHasPendingInteractivePromptAtom(id)));
  })
);

/**
 * Workstream title - derived from the root session or worktree name.
 * Falls back to registry if session data hasn't been loaded yet.
 */
export const workstreamTitleAtom = atomFamily((workstreamId: string) =>
  atom((get) => {
    const sessionData = get(sessionStoreAtom(workstreamId));
    if (sessionData?.title) {
      return sessionData.title;
    }
    // Fallback to registry if session data not loaded yet
    const registry = get(sessionRegistryAtom);
    const meta = registry.get(workstreamId);
    return meta?.title || 'Untitled';
  })
);

/**
 * Latest session pin toggle, published by whichever surface performed it.
 *
 * The session sidebar keeps its rendered list in local React state, so a pin
 * toggled from another surface (the Agent mode header) has no way to reach it.
 * Request-atom shape: each publish bumps `version`; consumers use the
 * skip-initial-mount idiom and patch their own copy.
 */
export interface SessionPinnedUpdate {
  version: number;
  payload: { sessionId: string; isPinned: boolean };
}

export const sessionPinnedUpdateAtom = atom<SessionPinnedUpdate | null>(null);

export const publishSessionPinnedUpdateAtom = atom(
  null,
  (get, set, payload: { sessionId: string; isPinned: boolean }) => {
    const previous = get(sessionPinnedUpdateAtom);
    set(sessionPinnedUpdateAtom, { version: (previous?.version ?? 0) + 1, payload });
  }
);
