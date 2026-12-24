import { extensionToolAnswerText, type ExtensionToolInteraction } from './parsers/extensionToolRows';

/**
 * TranscriptProjector -- pure function that reads canonical transcript events
 * and produces UI view models.
 *
 * No side effects, no DB access. Expects events pre-sorted by sequence.
 */

import type {
  TranscriptEvent,
  TranscriptEventType,
  UserMessagePayload,
  SystemMessagePayload,
  ToolCallPayload,
  ToolProgressPayload,
  InteractivePromptPayload,
  SubagentPayload,
  TurnEndedPayload,
  AssistantMessagePayload,
} from './types';
import { isBackgroundedToolAck, isInteractiveWidgetTool } from '../interactivePromptTools';

// ---------------------------------------------------------------------------
// View model types
// ---------------------------------------------------------------------------

export interface TranscriptViewModel {
  messages: TranscriptViewMessage[];
}

export interface ToolCallDiffResult {
  filePath: string;
  operation: string; // 'create' | 'edit' | 'delete' | 'bash'
  diffs: Array<{ oldString: string; newString: string }>;
  content?: string; // full content for create operations
  linesAdded?: number;
  linesRemoved?: number;
  debugInfo?: string; // how this file was linked to the tool call
  historySource?: 'history-post-edit' | 'history-disk-fallback';
}

export type ToolCallDiffOmissionReason =
  | 'input-too-large'
  | 'time-limit'
  | 'edit-distance-limit';

export interface ToolCallDiffLoadResult {
  state: 'ready' | 'partial' | 'none' | 'failed';
  diffs: ToolCallDiffResult[];
  omissions: Array<{
    filePath: string;
    reason: ToolCallDiffOmissionReason;
    inputBytes?: { before: number; after: number };
    limitBytes?: number;
  }>;
  errorCode?: 'snapshot-read-failed' | 'worker-failed' | 'queue-full';
}

export interface TranscriptViewMessage {
  id: number;
  /** Matches the canonical event's ephemeral runtime store generation. */
  transcriptGeneration?: number;
  sequence: number;
  createdAt: Date;
  type: TranscriptEventType;
  text?: string;
  /** Event boundaries for a coalesced reply, including its first event. */
  textParts?: { id: number; length: number }[];
  mode?: 'agent' | 'planning' | 'auto';
  attachments?: UserMessagePayload['attachments'];
  /** user_message only: who sent the prompt, when the raw row recorded it. */
  promptActor?: UserMessagePayload['promptActor'];
  /** user_message only: automated origin such as `interactive-question`. */
  promptOrigin?: string;
  extensionWidget?: UserMessagePayload['extensionWidget'];
  extensionPanel?: UserMessagePayload['extensionPanel'];
  mcpApp?: UserMessagePayload['mcpApp'];
  agentSession?: UserMessagePayload['agentSession'];
  /** user_message only: id of the prompt's `ai_agent_messages` input row (in memory, #2117). */
  rawMessageId?: number;
  /** Set on rows read from an ancestor session into a fork's transcript: that session's id. */
  inheritedFrom?: string;
  /** A divider row after an ancestor's rows in a fork: the ancestor the session was forked from. */
  forkDivider?: { sessionId: string; title?: string };
  /**
   * user_message only: shown before main persisted it. A send that then fails
   * leaves this row behind, so it must not close open questions.
   */
  optimistic?: boolean;
  toolCall?: {
    toolName: string;
    rawReference?: ToolCallPayload['rawReference'];
    toolDisplayName: string;
    status: 'running' | 'completed' | 'error';
    description: string | null;
    arguments: Record<string, unknown>;
    targetFilePath: string | null;
    mcpServer: string | null;
    mcpTool: string | null;
    result?: string;
    isError?: boolean;
    exitCode?: number;
    durationMs?: number;
    changes?: Array<{ path: string; patch: string }>;
    fileDiffs?: ToolCallDiffResult[];
    providerToolCallId: string | null;
    extensionInteraction?: ExtensionToolInteraction;
    progress: Array<{
      elapsedSeconds: number;
      progressContent: string;
    }>;
  };
  interactivePrompt?: InteractivePromptPayload;
  subagent?: SubagentPayload & {
    childEvents: TranscriptViewMessage[];
  };
  turnEnded?: TurnEndedPayload;
  systemMessage?: SystemMessagePayload;
  subagentId: string | null;

  /** Extended-thinking content rendered by the assistant message UI as a collapsed-by-default block. */
  thinking?: string;
  /** `thinking` is an API progress update; rendered visibly, not collapsed (#1801). */
  progressUpdate?: boolean;
  /** Per-turn model id (Claude Code 2.1.x). */
  model?: string;

  // -- Optimistic/live UI state (not from database) --
  /** True when this message represents an error (auth failure, API error, etc.) */
  isError?: boolean;
  /** True when the error is an authentication failure */
  isAuthError?: boolean;
  /** True when this is a Codex app-server "user not signed in" pre-flight error -- renders a CTA widget. */
  isCodexAuthRequired?: boolean;
  /** Provider-specific metadata (e.g., Codex raw events) */
  metadata?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Projector
// ---------------------------------------------------------------------------

export class TranscriptProjector {
  /**
   * Project canonical events into a UI view model.
   * Handles:
   * - Grouping tool_progress under parent tool_call
   * - Grouping events by subagent_id into subagent hierarchies
   * - Merging stateful event data (already in payload)
   * - Surfacing stable tool IDs for diff rendering
   */
  static project(events: TranscriptEvent[], snapshot: readonly TranscriptViewMessage[] = []): TranscriptViewModel {
    if (events.length === 0) {
      return { messages: [] };
    }

    // Index tool_progress events by parentEventId for grouping
    const progressByParent = new Map<number, TranscriptEvent[]>();
    for (const event of events) {
      if (event.eventType === 'tool_progress' && event.parentEventId != null) {
        const list = progressByParent.get(event.parentEventId) ?? [];
        list.push(event);
        progressByParent.set(event.parentEventId, list);
      }
    }

    // Build view messages for non-progress, non-turn-ended events
    const allMessages: TranscriptViewMessage[] = [];
    for (const event of events) {
      if (event.eventType === 'tool_progress' || event.eventType === 'turn_ended') {
        continue; // progress grouped under parent tool_call; turn_ended is metadata-only
      }
      allMessages.push(projectEvent(event, progressByParent));
    }

    // Separate subagent child events from top-level
    const subagentEvents = new Map<string, TranscriptViewMessage[]>();
    const subagentParents = new Map<string, TranscriptViewMessage>();
    const topLevel: TranscriptViewMessage[] = [];

    // First pass: identify subagent parent events
    for (const msg of allMessages) {
      if (msg.type === 'subagent' && msg.subagent && msg.subagentId) {
        subagentParents.set(msg.subagentId, msg);
        if (!subagentEvents.has(msg.subagentId)) {
          subagentEvents.set(msg.subagentId, []);
        }
      }
    }

    // Second pass: group events by subagent ownership
    // A window can start receiving events after it loaded the agent card.
    // Borrow that card only when this batch has one of its children.
    const snapshotParents = new Map<string, TranscriptViewMessage>();
    let borrowedParent = false;
    const owners = new Map<string, string>();
    function indexCards(rows: readonly TranscriptViewMessage[], owner?: string) {
      for (const row of rows) {
        if (!row.subagent || !row.subagentId) continue;
        snapshotParents.set(row.subagentId, row);
        if (owner) owners.set(row.subagentId, owner);
        indexCards(row.subagent.childEvents, row.subagentId);
      }
    }
    indexCards(snapshot);

    // Copy the path to a changed card, leaving all other branches intact.
    function childrenOf(id: string): TranscriptViewMessage[] | undefined {
      if (subagentEvents.has(id)) return subagentEvents.get(id);
      const row = snapshotParents.get(id);
      if (!row?.subagent) return;
      const parent = { ...row, subagent: { ...row.subagent } };
      subagentParents.set(id, parent);
      const children: TranscriptViewMessage[] = [];
      subagentEvents.set(id, children);
      borrowedParent = true;
      const owner = owners.get(id);
      (owner ? childrenOf(owner) ?? topLevel : topLevel).push(parent);
      return children;
    }
    for (const msg of allMessages) {
      const owner = msg.type === 'subagent' && msg.subagentId ? owners.get(msg.subagentId) : msg.subagentId;
      (owner ? childrenOf(owner) ?? topLevel : topLevel).push(msg);
    }

    // Attach child events to subagent parents
    for (const [subagentId, parent] of subagentParents) {
      if (parent.subagent) {
        const children = subagentEvents.get(subagentId) ?? [];
        const previous = snapshotParents.get(subagentId)?.subagent?.childEvents;
        if (previous?.length) {
          const byId = new Map(previous.map(child => [child.id, child]));
          for (const child of children) byId.set(child.id, child);
          parent.subagent.childEvents = [...byId.values()].sort((a, b) => a.sequence - b.sequence || a.id - b.id);
        } else {
          parent.subagent.childEvents = children;
        }
      }
    }

    if (borrowedParent) topLevel.sort((a, b) => a.sequence - b.sequence || a.id - b.id);
    return { messages: coalesceAdjacentAssistantMessages(topLevel) };
  }

  /**
   * Project events for a specific subagent only.
   */
  static projectSubagent(events: TranscriptEvent[], subagentId: string): TranscriptViewMessage[] {
    const filtered = events.filter((e) => e.subagentId === subagentId);
    const vm = TranscriptProjector.project(filtered);
    return vm.messages;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function canJoinAssistantText(previous: TranscriptViewMessage, message: TranscriptViewMessage): boolean {
  return previous.type === 'assistant_message' && message.type === 'assistant_message' &&
    previous.subagentId === message.subagentId && previous.mode === message.mode &&
    previous.model === message.model && previous.thinking === undefined && message.thinking === undefined;
}

function coalesceAdjacentAssistantMessages(
  messages: TranscriptViewMessage[],
): TranscriptViewMessage[] {
  const coalesced: TranscriptViewMessage[] = [];

  for (const message of messages) {
    const previous = coalesced[coalesced.length - 1];
    if (previous && canJoinAssistantText(previous, message)) {
      previous.textParts ??= [{ id: previous.id, length: previous.text?.length ?? 0 }];
      previous.textParts.push({ id: message.id, length: message.text?.length ?? 0 });
      previous.text = `${previous.text ?? ''}${message.text ?? ''}`;
      continue;
    }

    coalesced.push(message);
  }

  return coalesced;
}

function projectEvent(
  event: TranscriptEvent,
  progressByParent: Map<number, TranscriptEvent[]>,
): TranscriptViewMessage {
  const base: TranscriptViewMessage = {
    id: event.id,
    ...(event.transcriptGeneration !== undefined ? { transcriptGeneration: event.transcriptGeneration } : {}),
    sequence: event.sequence,
    createdAt: event.createdAt,
    type: event.eventType,
    subagentId: event.subagentId,
  };

  switch (event.eventType) {
    case 'user_message': {
      const p = event.payload as unknown as UserMessagePayload;
      base.text = event.searchableText ?? undefined;
      base.mode = p.mode;
      if (p.attachments) {
        base.attachments = p.attachments;
      }
      if (p.promptActor) base.promptActor = p.promptActor;
      if (p.promptOrigin) base.promptOrigin = p.promptOrigin;
      if (p.extensionWidget) base.extensionWidget = p.extensionWidget;
      if (p.extensionPanel) base.extensionPanel = p.extensionPanel;
      if (p.mcpApp) base.mcpApp = p.mcpApp;
      if (p.agentSession) base.agentSession = p.agentSession;
      if (p.rawMessageId) base.rawMessageId = p.rawMessageId;
      break;
    }
    case 'assistant_message': {
      const p = event.payload as unknown as AssistantMessagePayload;
      base.text = event.searchableText ?? undefined;
      base.mode = p.mode;
      if (p.thinking !== undefined) base.thinking = p.thinking;
      if (p.progressUpdate) base.progressUpdate = true;
      if (p.model !== undefined) base.model = p.model;
      break;
    }
    case 'system_message': {
      const p = event.payload as unknown as SystemMessagePayload;
      base.text = event.searchableText ?? undefined;
      base.systemMessage = p;
      if (p.systemType === 'error') {
        base.isError = true;
      }
      if (p.isAuthError) {
        base.isAuthError = true;
      }
      break;
    }
    case 'tool_call': {
      const p = event.payload as unknown as ToolCallPayload;
      const extensionInteraction = event.payload.extensionInteraction as ExtensionToolInteraction | undefined;
      const answer = extensionInteraction?.answer;
      const progressEvents = progressByParent.get(event.id) ?? [];
      // #1341: the harness's "moved to the background" acknowledgement is not
      // an answer. Every interactive widget reads pending vs answered off this
      // `result`, so suppressing it here keeps a still-waiting prompt
      // answerable no matter which path wrote the acknowledgement -- including
      // transcripts persisted before the parser learned to drop it.
      const isStrandedPromptAck =
        isInteractiveWidgetTool(p.toolName) && isBackgroundedToolAck(p.result);
      base.toolCall = {
        toolName: p.toolName,
        ...(p.rawReference && { rawReference: p.rawReference }),
        toolDisplayName: p.toolDisplayName,
        status: answer ? 'completed' : isStrandedPromptAck ? 'running' : p.status,
        description: p.description,
        arguments: p.arguments,
        targetFilePath: p.targetFilePath,
        mcpServer: p.mcpServer,
        mcpTool: p.mcpTool,
        result: answer ? extensionToolAnswerText(answer) : isStrandedPromptAck ? undefined : p.result,
        isError: answer ? false : p.isError,
        exitCode: p.exitCode,
        durationMs: p.durationMs,
        changes: p.changes,
        providerToolCallId: event.providerToolCallId,
        ...(extensionInteraction && { extensionInteraction }),
        progress: progressEvents.map((pe) => {
          const pp = pe.payload as unknown as ToolProgressPayload;
          return {
            elapsedSeconds: pp.elapsedSeconds,
            progressContent: pp.progressContent,
          };
        }),
      };
      break;
    }
    case 'interactive_prompt': {
      const prompt = event.payload as unknown as InteractivePromptPayload;
      base.interactivePrompt = prompt;
      // Populate a synthetic toolCall so that existing custom widgets
      // (ToolPermissionWidget, AskUserQuestionWidget, etc.) can render
      // without changes -- they access data via message.toolCall.
      base.toolCall = interactivePromptToToolCall(prompt, event.providerToolCallId);
      break;
    }
    case 'subagent': {
      const p = event.payload as unknown as SubagentPayload;
      base.subagent = {
        ...p,
        childEvents: [],
      };
      base.toolCall = {
        toolName: 'Task',
        toolDisplayName: 'Task',
        status: p.status === 'completed' ? 'completed' : 'running',
        description: null,
        arguments: {
          prompt: p.prompt,
          ...(p.isBackground ? { run_in_background: true } : {}),
          ...(p.teammateName ? { name: p.teammateName } : {}),
          ...(p.teamName ? { team_name: p.teamName } : {}),
          ...(p.teammateMode ? { mode: p.teammateMode } : {}),
          ...(p.model ? { model: p.model } : {}),
          ...(p.reasoningEffort ? { reasoningEffort: p.reasoningEffort } : {}),
        },
        targetFilePath: null,
        mcpServer: null,
        mcpTool: null,
        result: p.resultSummary,
        providerToolCallId: event.providerToolCallId ?? event.subagentId,
        progress: [],
      };
      break;
    }
    case 'turn_ended': {
      base.turnEnded = event.payload as unknown as TurnEndedPayload;
      break;
    }
  }

  return base;
}

// ---------------------------------------------------------------------------
// Map an InteractivePromptPayload into a synthetic toolCall so that
// existing custom widgets (which read message.toolCall) keep working.
// ---------------------------------------------------------------------------

const PROMPT_TYPE_TO_TOOL_NAME: Record<string, string> = {
  permission_request: 'ToolPermission',
  ask_user_question: 'AskUserQuestion',
  git_commit_proposal: 'GitCommitProposal',
  exit_plan_mode: 'ExitPlanMode',
};

function interactivePromptToToolCall(
  prompt: InteractivePromptPayload,
  providerToolCallId: string | null,
): TranscriptViewMessage['toolCall'] {
  const toolName = PROMPT_TYPE_TO_TOOL_NAME[prompt.promptType] ?? prompt.promptType;
  const status: 'running' | 'completed' | 'error' =
    prompt.status === 'pending' ? 'running' : 'completed';

  // Build result from prompt resolution data
  let result: string | undefined;
  if (prompt.status !== 'pending') {
    const { promptType: _pt, status: _s, requestId: _r, ...rest } = prompt as unknown as Record<string, unknown>;
    result = JSON.stringify(rest);
  }

  return {
    toolName,
    toolDisplayName: toolName,
    status,
    description: null,
    arguments: prompt as unknown as Record<string, unknown>,
    targetFilePath: null,
    mcpServer: null,
    mcpTool: null,
    result,
    providerToolCallId: providerToolCallId ?? (prompt as any).requestId ?? null,
    progress: [],
  };
}
