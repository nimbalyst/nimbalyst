/**
 * Descriptor processor -- maps CanonicalEventDescriptor values to TranscriptWriter
 * calls and maintains the tool/subagent ID tracking maps.
 *
 * Shared between TranscriptTransformer (server-side, DB-backed) and
 * projectRawMessages (client-side, in-memory) so both paths produce
 * identical canonical events.
 */

import type { TranscriptWriter } from './TranscriptWriter';
import type { ITranscriptEventStore, TranscriptEvent } from './types';
import type { CanonicalEventDescriptor, UserMessageDescriptor } from './parsers/IRawMessageParser';
import type { RawMessage } from './TranscriptTransformer';
import { reconcileClaudeCommitProposal, reconcileCodexCommitProposal } from './reconcileCodexCommitProposal';
import { extensionPanelPromptPrefix, extensionWidgetPromptPrefix, getAgentSessionPromptSource, getExtensionPanelPromptSource, getExtensionWidgetPromptSource, getMcpAppPromptSource, mcpAppPromptPrefix } from '../promptAttribution';
import {
  CODEX_UNBOUND_EXTENSION_HOST_ALIAS_PREFIX, codexExtensionToolTurnAlias, extensionToolWaitAlias,
  type ExtensionToolInteraction,
} from './parsers/extensionToolRows';

const PROMPT_ACTORS = new Set(['human', 'agent', 'system']);

/**
 * Copy who sent a prompt from its raw row onto the user_message descriptors it
 * produced. Done here rather than in each parser so every provider carries it:
 * the transcript uses it to tell a human turn from an agent send or the answer
 * auto-resume, which must not close open questions.
 */
function stampPromptSource(desc: UserMessageDescriptor, msg: RawMessage): void {
  // The input row's id is the fork point when the user forks from this prompt (#2117).
  if (msg.id > 0) desc.rawMessageId = msg.id;
  if (!msg.metadata) return;
  const app = getMcpAppPromptSource(msg.metadata.promptProvenance);
  if (app) {
    desc.promptActor = app.actor;
    desc.promptOrigin = app.origin;
    desc.mcpApp = { serverName: app.serverName, toolCallId: app.toolCallId };
    const prefix = `${mcpAppPromptPrefix(app.serverName)}\n`;
    if (desc.text.startsWith(prefix)) desc.text = desc.text.slice(prefix.length);
    return;
  }
  const panel = getExtensionPanelPromptSource(msg.metadata.promptProvenance);
  if (panel) {
    desc.promptActor = panel.actor;
    desc.promptOrigin = panel.origin;
    desc.extensionPanel = { extensionId: panel.extensionId, panelId: panel.panelId };
    const prefix = `${extensionPanelPromptPrefix(panel.extensionId, panel.panelId)}\n`;
    if (desc.text.startsWith(prefix)) desc.text = desc.text.slice(prefix.length);
    return;
  }
  const widget = getExtensionWidgetPromptSource(msg.metadata.promptProvenance);
  if (widget) {
    desc.promptActor = widget.actor;
    desc.promptOrigin = widget.origin;
    desc.extensionWidget = { extensionId: widget.extensionId, toolCallId: widget.toolCallId };
    const prefix = `${extensionWidgetPromptPrefix(widget.extensionId)}\n`;
    if (desc.text.startsWith(prefix)) desc.text = desc.text.slice(prefix.length);
    return;
  }
  const actor = (msg.metadata.promptProvenance as { actor?: unknown } | undefined)?.actor;
  if (typeof actor === 'string' && PROMPT_ACTORS.has(actor)) {
    desc.promptActor = actor as 'human' | 'agent' | 'system';
  }
  const agentSession = getAgentSessionPromptSource(msg.metadata.promptProvenance);
  if (agentSession) desc.agentSession = agentSession;
  const origin = msg.metadata.promptOrigin;
  if (typeof origin === 'string' && origin) desc.promptOrigin = origin;
  else if (msg.metadata.deliveredMidTurn === true) desc.promptOrigin = 'steer';
}

export function stampDescriptorSources(descriptors: CanonicalEventDescriptor[], msg: RawMessage): void {
  // Count calls independently of text and thinking descriptors, which can
  // disappear when an older raw row is slimmed.
  let ordinal = 0;
  for (const desc of descriptors) {
    if (desc.type === 'user_message') stampPromptSource(desc, msg);
    if (msg.id > 0 && (desc.type === 'extension_tool_interaction' ||
        (desc.type === 'tool_call_started' && desc.toolName.startsWith('mcp__')))) {
      desc.rawReference = { messageId: msg.id, ordinal: ordinal++ };
    }
  }
}

function isActiveToolCallEvent(event: TranscriptEvent): boolean {
  const payload = event.payload as Record<string, unknown>;
  const status = payload.status;
  return status === 'running' || status === 'pending' || status == null;
}

function isDuplicateToolStart(
  existing: TranscriptEvent,
  toolName: string,
): boolean {
  const existingToolName = (existing.payload as Record<string, unknown>).toolName;
  return existingToolName === toolName && (isActiveToolCallEvent(existing) || !!existing.payload.extensionInteraction);
}

/**
 * Synthetic edit-group IDs minted by CodexRawParser / CodexAppServerRawParser
 * (`nimtc|<rawItemId>|<ts>|<idx>`) are per-MCP-call, not per-turn. If two raw
 * messages -- one SDK-shape, one app-server-shape -- both resolve to the same
 * synthetic ID for a single MCP call (we've seen this happen for
 * developer_git_commit_proposal when auto-commit runs in a session that has
 * been resumed across SDK/app-server transport boundaries), the second
 * tool_call_started must NOT create a second canonical event even if the
 * first has already completed. The toolName-and-active dedup above only
 * suppresses while the first event is still running.
 */
function isSyntheticCodexLookupId(id: string): boolean {
  return id.startsWith('nimtc|');
}

async function recordProviderAliases(store: ITranscriptEventStore, event: TranscriptEvent, aliases?: string[]): Promise<void> {
  if (!aliases?.length) return;
  const previous = event.payload.providerToolCallAliases;
  const existing = Array.isArray(previous) ? previous : [];
  const retained = existing.filter(alias => typeof alias === 'string' && !alias.startsWith(CODEX_UNBOUND_EXTENSION_HOST_ALIAS_PREFIX));
  if (retained.length !== existing.length || aliases.some(alias => !retained.includes(alias))) {
    await store.mergeEventPayload(event.id, { providerToolCallAliases: [...new Set([...retained, ...aliases])] });
  }
}

export async function processDescriptor(
  writer: TranscriptWriter,
  store: ITranscriptEventStore,
  sessionId: string,
  desc: CanonicalEventDescriptor,
  toolEventIds: Map<string, number>,
  subagentEventIds: Map<string, number>,
): Promise<TranscriptEvent | null> {
  switch (desc.type) {
    case 'extension_tool_interaction': {
      const { row } = desc;
      const waitAlias = extensionToolWaitAlias(row.waitId);
      const byWait = await store.findByProviderToolCallId(waitAlias, sessionId);
      if (row.type === 'extension_tool_response') {
        const previous = byWait?.payload.extensionInteraction as ExtensionToolInteraction | undefined;
        if (!byWait || !previous || previous.answer || previous.identity.waitId !== row.waitId ||
          previous.identity.extensionId !== row.extensionId || previous.identity.toolName !== row.toolName ||
          previous.identity.callId !== row.callId) return null;
        const answer = row.status === 'submitted' ? { status: row.status, value: row.value } :
          { status: row.status, ...(row.reason !== undefined && { reason: row.reason }) };
        await writer.updateExtensionToolInteraction(byWait, { ...previous, answer });
        return store.getEventById(byWait.id);
      }
      if (byWait) return null;
      const { version, callId, waitId, extensionId, toolName, codexEditGroupId, codexTurnId } = row;
      const turnAlias = codexTurnId && codexExtensionToolTurnAlias(callId, codexTurnId);
      const scoped = (codexEditGroupId ? await store.findByProviderToolCallId(codexEditGroupId, sessionId) : null)
        ?? (turnAlias ? await store.findByProviderToolCallId(turnAlias, sessionId) : null)
      const active = !codexEditGroupId && !turnAlias ? await store.findActiveToolCallByRawProviderId(callId, sessionId) : null;
      // An active native card with another wait belongs to an earlier
      // generation. A new Codex publication can still enter the binding queue.
      const existing = scoped ?? (writer.provider === 'openai-codex' && active?.payload.extensionInteraction ? null : active);
      if (existing && (existing.payload.toolName !== toolName || existing.payload.extensionInteraction)) return null;
      const extensionInteraction: ExtensionToolInteraction = {
        identity: { version, callId, waitId, extensionId, toolName,
          ...(codexTurnId && { codexTurnId }), ...(codexEditGroupId && { codexEditGroupId }) }, presented: row.presented,
      };
      if (existing) {
        await writer.updateExtensionToolInteraction(existing, extensionInteraction);
        toolEventIds.set(writer.provider === 'openai-codex' ? waitAlias : callId, existing.id);
        return store.getEventById(existing.id);
      }
      const event = await writer.createToolCall(sessionId, {
        toolName, toolDisplayName: toolName, arguments: row.arguments, providerToolCallId: codexEditGroupId || turnAlias || callId,
        createdAt: desc.createdAt, extensionInteraction, rawReference: desc.rawReference,
      });
      toolEventIds.set(event.providerToolCallId ?? callId, event.id);
      return event;
    }

    case 'user_message': {
      return writer.appendUserMessage(sessionId, desc.text, {
        mode: desc.mode,
        attachments: desc.attachments,
        createdAt: desc.createdAt,
        promptActor: desc.promptActor,
        promptOrigin: desc.promptOrigin,
        extensionWidget: desc.extensionWidget,
        extensionPanel: desc.extensionPanel,
        mcpApp: desc.mcpApp,
        agentSession: desc.agentSession,
        rawMessageId: desc.rawMessageId,
      });
    }

    case 'assistant_message': {
      return writer.appendAssistantMessage(sessionId, desc.text, {
        mode: desc.mode,
        subagentId: desc.subagentId,
        createdAt: desc.createdAt,
        thinking: desc.thinking,
        progressUpdate: desc.progressUpdate,
        thinkingSignature: desc.thinkingSignature,
        model: desc.model,
      });
    }

    case 'system_message': {
      return writer.appendSystemMessage(sessionId, desc.text, {
        systemType: desc.systemType,
        searchable: desc.searchable,
        createdAt: desc.createdAt,
        isAuthError: desc.isAuthError,
        reminderKind: desc.reminderKind,
        deniedToolName: desc.deniedToolName,
        deniedReason: desc.deniedReason,
        deniedReasonType: desc.deniedReasonType,
        deniedInput: desc.deniedInput,
        isAttachmentStagingDenied: desc.isAttachmentStagingDenied,
        attachmentPath: desc.attachmentPath,
        attachmentFilename: desc.attachmentFilename,
        attachmentStagingMode: desc.attachmentStagingMode,
        attachmentDenyRule: desc.attachmentDenyRule,
        attachmentDetection: desc.attachmentDetection,
      });
    }

    case 'tool_call_started': {
      const reconciled = await reconcileCodexCommitProposal(store, sessionId, desc)
        ?? await reconcileClaudeCommitProposal(store, sessionId, desc);
      if (reconciled && desc.providerToolCallId) {
        toolEventIds.set(desc.providerToolCallId, reconciled.id);
        return reconciled;
      }
      if (desc.providerToolCallId) {
        const isSynthetic = isSyntheticCodexLookupId(desc.providerToolCallId);
        // In-memory dedup: same provider id, same toolName, and still-active
        // existing event means the parser saw this tool call twice in one
        // batch (genuine duplicate). Once the older event is completed or
        // errored, the same id/toolName pair may legitimately refer to a new
        // later-turn Codex tool call and must create a fresh event/card.
        //
        // Exception: synthetic `nimtc|...` IDs encode rawItemId + msg
        // timestamp + msg row id, so a collision means two raw messages
        // resolved to the same edit-group for the *same* MCP call (typically
        // SDK and app-server shapes of the same item.completed during a
        // transport upgrade). Suppress the second start even if the first
        // event is already completed.
        const existingId = toolEventIds.get(desc.providerToolCallId);
        if (existingId !== undefined) {
          const existing = await store.getEventById(existingId);
          if (existing && (isDuplicateToolStart(existing, desc.toolName) || isSynthetic)) {
            await recordProviderAliases(store, existing, desc.providerToolCallAliases);
            return null;
          }
        } else {
          // DB fallback for the desktop incremental path: the in-memory map
          // is fresh per batch but the DB may already hold this id from an
          // earlier batch.
          const existing = await store.findByProviderToolCallId(desc.providerToolCallId, sessionId);
          if (existing && (isDuplicateToolStart(existing, desc.toolName) || isSynthetic)) {
            await recordProviderAliases(store, existing, desc.providerToolCallAliases);
            toolEventIds.set(desc.providerToolCallId, existing.id);
            return null;
          }
        }
      }
      const event = await writer.createToolCall(sessionId, {
        toolName: desc.toolName,
        toolDisplayName: desc.toolDisplayName,
        arguments: desc.arguments,
        targetFilePath: desc.targetFilePath,
        mcpServer: desc.mcpServer,
        mcpTool: desc.mcpTool,
        providerToolCallId: desc.providerToolCallId,
        providerToolCallAliases: desc.providerToolCallAliases,
        rawReference: desc.rawReference,
        subagentId: desc.subagentId,
        createdAt: desc.createdAt,
      });
      if (desc.providerToolCallId) {
        toolEventIds.set(desc.providerToolCallId, event.id);
      }
      return event;
    }

    case 'tool_call_completed': {
      let eventId = toolEventIds.get(desc.providerToolCallId);
      if (!eventId) {
        const existing = await store.findByProviderToolCallId(desc.providerToolCallId, sessionId);
        if (existing) {
          eventId = existing.id;
          toolEventIds.set(desc.providerToolCallId, eventId);
        }
      }
      if (!eventId) return null;

      await writer.updateToolCall(eventId, {
        status: desc.status,
        result: desc.result,
        isError: desc.isError,
        exitCode: desc.exitCode,
        durationMs: desc.durationMs,
      });
      return store.getEventById(eventId);
    }

    case 'tool_progress': {
      const parentEventId = toolEventIds.get(desc.providerToolCallId);
      if (!parentEventId) return null;

      return writer.appendToolProgress(sessionId, {
        parentEventId,
        toolName: desc.toolName,
        elapsedSeconds: desc.elapsedSeconds,
        progressContent: desc.progressContent,
        subagentId: desc.subagentId,
        createdAt: desc.createdAt,
      });
    }

    case 'subagent_started': {
      const event = await writer.createSubagent(sessionId, {
        subagentId: desc.subagentId,
        agentType: desc.agentType,
        teammateName: desc.teammateName,
        teamName: desc.teamName,
        teammateMode: desc.teammateMode,
        model: desc.model,
        reasoningEffort: desc.reasoningEffort,
        isBackground: desc.isBackground,
        prompt: desc.prompt,
        createdAt: desc.createdAt,
      });
      subagentEventIds.set(desc.subagentId, event.id);
      toolEventIds.set(desc.subagentId, event.id);
      return event;
    }

    case 'subagent_completed': {
      const eventId = subagentEventIds.get(desc.subagentId);
      if (!eventId) return null;

      await writer.updateSubagent(eventId, {
        status: desc.status,
        resultSummary: desc.resultSummary,
        model: desc.model,
        reasoningEffort: desc.reasoningEffort,
      });
      return store.getEventById(eventId);
    }

    case 'interactive_prompt_created': {
      return writer.createInteractivePrompt(sessionId, desc.payload, {
        subagentId: desc.subagentId,
        createdAt: desc.createdAt,
      });
    }

    case 'interactive_prompt_updated': {
      return null;
    }

    case 'turn_ended': {
      return writer.recordTurnEnded(sessionId, {
        contextFill: desc.contextFill,
        contextWindow: desc.contextWindow,
        cumulativeUsage: desc.cumulativeUsage,
        contextCompacted: desc.contextCompacted,
        subagentId: desc.subagentId,
      });
    }

    default:
      return null;
  }
}

export function selectRawParser(
  provider: string,
): 'codex' | 'codex-acp' | 'copilot' | 'claude-code' | 'opencode' | 'voice' | 'grok-build' | 'cursor-agent' | 'gemini-antigravity' {
  if (provider === 'copilot-cli') {
    return 'copilot';
  }
  if (provider === 'openai-codex') {
    return 'codex';
  }
  if (provider === 'openai-codex-acp') {
    return 'codex-acp';
  }
  if (provider === 'opencode') {
    return 'opencode';
  }
  if (provider === 'grok-build') {
    return 'grok-build';
  }
  if (provider === 'cursor-agent') {
    return 'cursor-agent';
  }
  if (provider === 'antigravity-gemini-agent') {
    return 'gemini-antigravity';
  }
  if (provider === 'openai-realtime') {
    return 'voice';
  }
  // `claude-code` and `claude-code-cli` (genuine CLI on subscription) both drive
  // the same Claude agent and emit the same raw message shape, so both
  // deliberately reuse ClaudeCodeRawParser via this default branch.
  return 'claude-code';
}
