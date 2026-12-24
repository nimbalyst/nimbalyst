import { parseExtensionToolRow } from './extensionToolRows';

/**
 * ClaudeCodeRawParser -- parses Claude Code SDK raw messages into
 * canonical event descriptors.
 *
 * Extracted from TranscriptTransformer.transformInputMessage() and
 * transformOutputMessage(). Handles text, assistant, tool_use, tool_result,
 * subagent, nimbalyst_tool_use/result message types.
 *
 * Internal state (processedTextMessageIds) is scoped to the parser instance
 * and resets per batch. Cross-batch state (tool ID maps) is managed by
 * the transformer via ParseContext.
 */

import { readRemovedImageBlock } from '../../../../storage/promptImageRetention';
import type { UserMessagePayload } from '../types';
import { parseGitCommitProposalResponse, parseQuestionResponse } from './interactivePromptRows';
import type { RawMessage } from '../TranscriptTransformer';
import { parseMcpToolName } from '../utils';
import type {
  IRawMessageParser,
  ParseContext,
  CanonicalEventDescriptor,
} from './IRawMessageParser';
import { stagedAttachmentRegistry } from '../../attachments/stagedAttachmentRegistry';
import { isBackgroundedToolAck, isInteractiveWidgetTool } from '../../interactivePromptTools';

const ATTACHMENT_DENY_MESSAGE = 'File is in a directory that is denied by your permission settings.';

// Tool names that represent sub-agent spawns
const SUBAGENT_TOOLS = new Set(['Task', 'Agent']);

// Matches the sync layer's whole-message elision marker (see
// makeWholeMessageMarker in syncContentTruncator.ts), e.g.
// "[Full claude-code message elided from mobile sync: 29.2 KB raw. View on
// desktop for the full content.]". Such a marker arrives only on mobile (the
// sync truncator replaced an oversized message); it is a sync artifact, not
// model output, and must not render as an assistant bubble.
const WHOLE_MESSAGE_ELISION_MARKER = /^\[Full .+ message elided from mobile sync:.*\]$/;

export class ClaudeCodeRawParser implements IRawMessageParser {
  private readonly toolInputsById = new Map<string, { toolName: string; input: Record<string, unknown> }>();
  /**
   * Track API message IDs that have had text content processed.
   * Prevents duplicate text from streaming + accumulated echo chunks.
   * Scoped to this parser instance (one per batch).
   */
  private processedTextMessageIds = new Set<string>();

  /**
   * API message id of the most recent thinking block. Opus 5.5 and Fable 5
   * return text written between tool calls as a second thinking block in the
   * same message, holding a summary of that text (a "progress update",
   * #1801). The transformer carries this across incremental batches because
   * the two blocks usually arrive as separate rows.
   */
  private lastThinkingMessageId: string | undefined;

  setLastThinkingMessageId(messageId: string | undefined): void {
    this.lastThinkingMessageId = messageId;
  }

  getLastThinkingMessageId(): string | undefined {
    return this.lastThinkingMessageId;
  }

  /**
   * When true, result chunk text is always suppressed.
   * Set by the transformer when this parser handles a resume batch
   * (afterId > 0), because prior batches may have already produced
   * assistant_message events from assistant chunks. The result chunk
   * echoes the same text and would create duplicates.
   */
  private suppressResultChunkText = false;

  setSuppressResultChunkText(suppress: boolean): void {
    this.suppressResultChunkText = suppress;
  }

  async parseMessage(
    msg: RawMessage,
    context: ParseContext,
  ): Promise<CanonicalEventDescriptor[]> {
    const extensionTool = parseExtensionToolRow(msg);
    if (extensionTool) return extensionTool;
    if (msg.hidden) return [];

    if (msg.direction === 'input') {
      return this.parseInputMessage(msg, context);
    } else if (msg.direction === 'output') {
      return this.parseOutputMessage(msg, context);
    }

    return [];
  }

  // ---------------------------------------------------------------------------
  // Input message parsing
  // ---------------------------------------------------------------------------

  private async parseInputMessage(
    msg: RawMessage,
    context: ParseContext,
  ): Promise<CanonicalEventDescriptor[]> {
    const descriptors: CanonicalEventDescriptor[] = [];

    try {
      const parsed = JSON.parse(msg.content);

      if (parsed.prompt) {
        if (parsed.prompt.startsWith('[System:')) {
          descriptors.push({
            type: 'system_message',
            text: parsed.prompt,
            systemType: 'status',
            searchable: false,
            createdAt: msg.createdAt,
          });
        } else if (this.isSystemReminderContent(parsed.prompt, msg.metadata)) {
          descriptors.push({
            type: 'system_message',
            text: parsed.prompt,
            systemType: 'status',
            reminderKind: this.extractReminderKind(msg.metadata),
            createdAt: msg.createdAt,
          });
        } else if (msg.metadata?.promptOrigin === 'wakeup_resume') {
          descriptors.push({
            type: 'system_message',
            text: parsed.prompt,
            systemType: 'status',
            reminderKind: 'wakeup_resume',
            searchable: false,
            createdAt: msg.createdAt,
          });
        } else {
          const mode = (msg.metadata?.mode as 'agent' | 'planning' | 'auto') ?? 'agent';
          descriptors.push({
            type: 'user_message',
            text: parsed.prompt,
            mode,
            attachments: msg.metadata?.attachments as any,
            createdAt: msg.createdAt,
          });
        }
      } else if (
        parsed.prompt === ''
        && Array.isArray(msg.metadata?.attachments)
        && (msg.metadata.attachments as unknown[]).length > 0
      ) {
        // An attachment-only turn, such as a pasted image sent with no text.
        // The `parsed.prompt` truthiness test above skipped it, so the turn
        // rendered nothing; render the user message with its attachment chips.
        descriptors.push({
          type: 'user_message',
          text: '',
          mode: (msg.metadata?.mode as 'agent' | 'planning' | 'auto') ?? 'agent',
          attachments: msg.metadata.attachments as any,
          createdAt: msg.createdAt,
        });
      } else if (parsed.type === 'user' && parsed.message) {
        const content = parsed.message.content;

        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'tool_result') {
              descriptors.push(...await this.parseToolResult(block, context));
            }
          }
        } else if (typeof content === 'string') {
          if (this.isSystemReminderContent(content, msg.metadata)) {
            descriptors.push({
              type: 'system_message',
              text: content,
              systemType: 'status',
              reminderKind: this.extractReminderKind(msg.metadata),
              createdAt: msg.createdAt,
            });
          } else {
            descriptors.push({
              type: 'user_message',
              text: content,
              createdAt: msg.createdAt,
            });
          }
        }
      }
    } catch {
      // Not JSON -- treat as plain text user message
      const content = String(msg.content ?? '');
      if (content.trim()) {
        if (this.isSystemReminderContent(content, msg.metadata)) {
          descriptors.push({
            type: 'system_message',
            text: content,
            systemType: 'status',
            reminderKind: this.extractReminderKind(msg.metadata),
            createdAt: msg.createdAt,
          });
        } else {
          descriptors.push({
            type: 'user_message',
            text: content,
            createdAt: msg.createdAt,
          });
        }
      }
    }

    return descriptors;
  }

  // ---------------------------------------------------------------------------
  // Output message parsing
  // ---------------------------------------------------------------------------

  private async parseOutputMessage(
    msg: RawMessage,
    context: ParseContext,
  ): Promise<CanonicalEventDescriptor[]> {
    const descriptors: CanonicalEventDescriptor[] = [];

    try {
      const parsed = JSON.parse(msg.content);

      if (parsed.type === 'text' && parsed.content !== undefined) {
        descriptors.push({
          type: 'assistant_message',
          text: String(parsed.content),
          createdAt: msg.createdAt,
        });
      } else if (parsed.type === 'assistant' && parsed.message) {
        // Skip synthetic assistant messages that echo an error (model: "<synthetic>",
        // top-level error field). The real error arrives as a separate type: "error"
        // message, so processing both creates duplicate widgets.
        if (parsed.error) {
          return descriptors;
        }
        const parentToolUseId: string | undefined = parsed.parent_tool_use_id;
        const subagentId = parentToolUseId && context.hasSubagent(parentToolUseId) ? parentToolUseId : undefined;
        const messageId: string | undefined = parsed.message.id;
        // Per-turn model id (Claude Code 2.1.x). Threaded into every
        // descriptor we emit for this turn so the renderer can label each
        // assistant chunk with the model that produced it.
        const turnModel: string | undefined =
          typeof parsed.message.model === 'string' ? parsed.message.model : undefined;

        if (Array.isArray(parsed.message.content)) {
          for (const block of parsed.message.content) {
            if (block.type === 'text' && block.text) {
              // Deduplicate text:
              // 1. If we've seen this message ID before, skip (repeated streaming chunk)
              // 2. If no message ID AND we've already processed text, skip (accumulated echo)
              if (messageId && this.processedTextMessageIds.has(messageId)) {
                continue;
              }
              if (!messageId && this.processedTextMessageIds.size > 0) {
                continue;
              }
              if (messageId) this.processedTextMessageIds.add(messageId);
              descriptors.push({
                type: 'assistant_message',
                text: block.text,
                subagentId,
                createdAt: msg.createdAt,
                ...(turnModel ? { model: turnModel } : {}),
              });
            } else if (block.type === 'thinking') {
              // Extended-thinking output. Persist as an assistant_message
              // with empty text and the thinking content on the side-channel
              // so we don't have to migrate the event_type CHECK constraint.
              const thinkingText: string =
                typeof block.thinking === 'string'
                  ? block.thinking
                  : typeof block.text === 'string'
                    ? block.text
                    : '';
              const progressUpdate = !!messageId && this.lastThinkingMessageId === messageId;
              if (messageId) this.lastThinkingMessageId = messageId;
              if (!thinkingText) continue;
              const thinkingSignature: string | undefined =
                typeof block.signature === 'string' ? block.signature : undefined;
              descriptors.push({
                type: 'assistant_message',
                text: '',
                thinking: thinkingText,
                subagentId,
                ...(progressUpdate ? { progressUpdate: true } : {}),
                ...(thinkingSignature ? { thinkingSignature } : {}),
                ...(turnModel ? { model: turnModel } : {}),
                createdAt: msg.createdAt,
              });
            } else if (block.type === 'tool_use') {
              const toolDescriptors = await this.parseToolUse(
                msg,
                block,
                context,
                parentToolUseId,
              );
              descriptors.push(...toolDescriptors);
            } else if (block.type === 'tool_result') {
              descriptors.push(...await this.parseToolResult(block, context));
            }
          }
        }
      } else if (parsed.type === 'attachment' && parsed.attachment) {
        // Mid-session context delta (deferred_tools_delta, mcp_instructions_delta,
        // skill_listing). Render as a status system_message with a deterministic
        // summary so the transcript faithfully shows when context changed.
        const summary = summariseAttachment(parsed.attachment);
        if (summary) {
          descriptors.push({
            type: 'system_message',
            text: summary,
            systemType: 'status',
            searchable: false,
            createdAt: msg.createdAt,
          });
        }
      } else if (parsed.type === 'system' && parsed.subtype === 'informational') {
        // SDKInformationalMessage (SDK 0.3.283+): hook feedback such as a
        // UserPromptSubmit block reason, and CLI warnings. The SDK renders
        // `info` only in a verbose transcript mode, so we keep it out.
        const content = typeof parsed.content === 'string' ? parsed.content.trim() : '';
        if (content && parsed.level !== 'info') {
          descriptors.push({
            type: 'system_message',
            text: content,
            systemType: parsed.level === 'warning' ? 'error' : 'status',
            searchable: false,
            createdAt: msg.createdAt,
          });
        }
      } else if (parsed.type === 'system' && parsed.subtype === 'permission_denied') {
        // SDK auto-denied a tool call WITHOUT showing an interactive prompt.
        // Sources: SDK deny rule, `dontAsk` mode, headless-agent auto-deny,
        // or (rarely) the auto-mode classifier on something it is confident
        // should be blocked. Note: the common auto-mode path for destructive
        // tools is escalation to the normal permission prompt via
        // can_use_tool, NOT this deny short-circuit -- those still surface as
        // an interactive_prompt event, not here. We render this so the user
        // sees why a tool was blocked instead of only an is_error tool_result.
        // See @anthropic-ai/claude-agent-sdk
        // SDKPermissionDeniedMessage.
        const deniedToolName: string =
          typeof parsed.tool_name === 'string' ? parsed.tool_name : 'unknown';
        const deniedReason: string | undefined =
          typeof parsed.decision_reason === 'string' ? parsed.decision_reason : undefined;
        const deniedReasonType: string | undefined =
          typeof parsed.decision_reason_type === 'string' ? parsed.decision_reason_type : undefined;
        const deniedInput: Record<string, unknown> | undefined =
          parsed.tool_input && typeof parsed.tool_input === 'object'
            ? (parsed.tool_input as Record<string, unknown>)
            : undefined;
        const messageText: string =
          typeof parsed.message === 'string'
            ? parsed.message
            : deniedReason
              ? `${deniedToolName} was denied: ${deniedReason}`
              : `${deniedToolName} was denied`;
        descriptors.push({
          type: 'system_message',
          text: messageText,
          systemType: 'permission_denied',
          deniedToolName,
          ...(deniedReason ? { deniedReason } : {}),
          ...(deniedReasonType ? { deniedReasonType } : {}),
          ...(deniedInput ? { deniedInput } : {}),
          ...(parsed.is_attachment_staging_denied === true ? {
            isAttachmentStagingDenied: true,
            attachmentPath: typeof parsed.attachment_path === 'string' ? parsed.attachment_path : undefined,
            attachmentFilename: typeof parsed.attachment_filename === 'string' ? parsed.attachment_filename : undefined,
            attachmentStagingMode: parsed.attachment_staging_mode,
            attachmentDenyRule: typeof parsed.attachment_deny_rule === 'string' ? parsed.attachment_deny_rule : undefined,
            attachmentDetection: parsed.attachment_detection === 'preflight' ? 'preflight' : 'reactive',
          } : {}),
          createdAt: msg.createdAt,
        });
      } else if (parsed.type === 'error' && parsed.error) {
        const errorContent =
          typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error);
        const isAuthError =
          parsed.is_auth_error === true || msg.metadata?.isAuthError === true;
        descriptors.push({
          type: 'system_message',
          text: errorContent,
          systemType: 'error',
          createdAt: msg.createdAt,
          ...(isAuthError ? { isAuthError: true } : {}),
        });
      } else if (
        parsed.type === 'result'
        && typeof parsed.result === 'string'
        && parsed.result.trim().length > 0
        && (
          parsed.num_turns === 0
          || (this.processedTextMessageIds.size === 0 && !this.suppressResultChunkText)
        )
      ) {
        // Slash command turns (e.g. unknown /foo) can produce ONLY a result chunk
        // with the final text. For regular assistant turns the result chunk
        // duplicates text already emitted via `type: 'assistant'` messages, so
        // only backfill when no assistant text was seen IN THIS BATCH and no
        // prior batch produced assistant text (suppressResultChunkText).
        //
        // Why num_turns===0 short-circuits both gates: a turn with num_turns===0
        // means the SDK ran ZERO assistant turns this invocation -- the result
        // chunk is the entire output of the turn (e.g. "Unknown command: /foo")
        // and cannot duplicate text from anywhere. The processedTextMessageIds
        // check is too coarse here: in a full-session reparse it accumulates
        // across earlier turns, so by the time we reach a later turn's result
        // chunk it's already non-empty. Likewise, suppressResultChunkText is
        // set globally for resume batches. Without the num_turns===0 carve-out,
        // unknown-slash-command turns render as a completely blank turn,
        // hiding the failure.
        descriptors.push({
          type: 'assistant_message',
          text: parsed.result,
          createdAt: msg.createdAt,
        });
      } else if (parsed.type === 'nimbalyst_tool_use') {
        const nimbalystDescriptors = await this.parseNimbalystToolUse(msg, parsed, context);
        descriptors.push(...nimbalystDescriptors);
      } else if (parsed.type === 'git_commit_proposal_response' && parsed.proposalId) {
        const responseDescriptors = await parseGitCommitProposalResponse(parsed, context);
        descriptors.push(...responseDescriptors);
      } else if (
        (parsed.type === 'ask_user_question_response' && typeof parsed.questionId === 'string')
        || (parsed.type === 'request_user_input_response' && typeof parsed.promptId === 'string')
      ) {
        descriptors.push(...await parseQuestionResponse(parsed, context));
      } else if (parsed.type === 'nimbalyst_tool_result') {
        const results = await this.parseToolResult({
          tool_use_id: parsed.tool_use_id || parsed.id,
          content: parsed.result,
          is_error: parsed.is_error,
        }, context);
        descriptors.push(...results);
      } else if (parsed.type === 'user' && parsed.message) {
        if (Array.isArray(parsed.message.content)) {
          for (const block of parsed.message.content) {
            if (block.type === 'tool_result') {
              descriptors.push(...await this.parseToolResult(block, context));
            }
          }
          const prompt = imagePromptFromUserRow(parsed, msg.id);
          if (prompt) {
            descriptors.push({
              type: 'user_message',
              text: prompt.text,
              mode: 'agent',
              attachments: prompt.attachments,
              createdAt: msg.createdAt,
            });
          }
        } else if (typeof parsed.message.content === 'string' && parsed.message.content.trim()) {
          descriptors.push({
            type: 'system_message',
            text: parsed.message.content,
            systemType: 'status',
            createdAt: msg.createdAt,
          });
        }
      }
    } catch {
      // Not JSON -- treat as plain text assistant message.
      const content = String(msg.content ?? '');
      // ...unless it's the sync layer's whole-message elision marker. The sync
      // truncator (syncContentTruncator.ts) replaces an oversized claude-code
      // message with a bare "[Full claude-code message elided from mobile sync:
      // N raw. View on desktop...]" string. That string is not JSON, so it lands
      // here and -- before this guard -- rendered as a stray assistant bubble on
      // mobile that desktop never shows. Desktop builds its transcript from the
      // full local raw and shows nothing (or the tool widget) for these, so drop
      // the marker to match.
      if (content.trim() && !WHOLE_MESSAGE_ELISION_MARKER.test(content.trim())) {
        descriptors.push({
          type: 'assistant_message',
          text: content,
          createdAt: msg.createdAt,
        });
      }
    }

    return descriptors;
  }

  // ---------------------------------------------------------------------------
  // Tool handling helpers
  // ---------------------------------------------------------------------------

  private async parseToolUse(
    msg: RawMessage,
    block: any,
    context: ParseContext,
    parentToolUseId?: string,
  ): Promise<CanonicalEventDescriptor[]> {
    const descriptors: CanonicalEventDescriptor[] = [];
    const toolName = block.name ?? 'unknown';
    const toolId: string | undefined = block.id;
    const args = block.input ?? block.arguments ?? {};

    // Detect subagent spawn (Agent/Task tools)
    if (SUBAGENT_TOOLS.has(toolName) && toolId) {
      // Deduplicate
      if (context.hasSubagent(toolId)) return [];

      const prompt = typeof args.prompt === 'string' ? args.prompt : JSON.stringify(args);
      const teammateName = typeof args.name === 'string' ? args.name : null;
      const teamName = typeof args.team_name === 'string' ? args.team_name : null;
      const teammateMode = typeof args.mode === 'string' ? args.mode : null;
      const isBackground = args.run_in_background === true;
      // Claude Code 2.1.x carries the actual agent type on the `subagent_type`
      // arg (e.g. "Explore", "general-purpose"). Fall back to the tool name
      // ("Agent"/"Task") when it's missing for older runs.
      const agentType =
        typeof args.subagent_type === 'string' && args.subagent_type
          ? args.subagent_type
          : toolName;

      descriptors.push({
        type: 'subagent_started',
        subagentId: toolId,
        agentType,
        teammateName,
        teamName,
        teammateMode,
        isBackground,
        prompt,
        createdAt: msg.createdAt,
      });
      return descriptors;
    }

    const isMcpTool = toolName.startsWith('mcp__');
    let mcpServer: string | null = null;
    let mcpTool: string | null = null;

    if (isMcpTool) {
      const parts = toolName.split('__');
      if (parts.length >= 3) {
        mcpServer = parts[1];
        mcpTool = parts.slice(2).join('__');
      }
    }

    // Deduplicate: SDK sends streaming + accumulated chunks with the same tool_use
    if (toolId && context.hasToolCall(toolId)) return [];

    // Cross-batch dedup: a prior batch (or a synthetic nimbalyst_tool_use row
    // written by an MCP handler such as developer_git_commit_proposal) may
    // already have produced a canonical event for this provider tool-call id.
    // Without this check the SDK's later assistant chunk for the same tool_use
    // would create a duplicate. Parity with `parseNimbalystToolUse`.
    if (toolId) {
      const existing = await context.findByProviderToolCallId(toolId);
      if (existing) return [];
    }

    // Resolve parent subagent for nested tool calls
    const resolvedParent = parentToolUseId ?? block.parent_tool_use_id;
    const subagentId = resolvedParent && context.hasSubagent(resolvedParent) ? resolvedParent : undefined;

    descriptors.push({
      type: 'tool_call_started',
      toolName,
      toolDisplayName: toolName,
      arguments: args,
      mcpServer,
      mcpTool,
      providerToolCallId: toolId ?? null,
      subagentId: subagentId ?? null,
      createdAt: msg.createdAt,
    });
    if (toolId) {
      this.toolInputsById.set(toolId, { toolName, input: args });
    }

    return descriptors;
  }

  private async parseToolResult(
    block: any,
    context: ParseContext,
  ): Promise<CanonicalEventDescriptor[]> {
    const toolUseId = block.tool_use_id || block.id;
    if (!toolUseId) return [];

    // Check if this completes a subagent
    if (context.hasSubagent(toolUseId)) {
      const resultText = typeof block.content === 'string'
        ? block.content
        : JSON.stringify(block.content);
      return [{
        type: 'subagent_completed',
        subagentId: toolUseId,
        status: 'completed',
        resultSummary: resultText?.substring(0, 500),
      }];
    }

    let resultText = '';
    if (typeof block.content === 'string') {
      resultText = block.content;
    } else if (Array.isArray(block.content)) {
      const hasNonText = block.content.some((inner: any) => inner.type !== 'text');
      if (hasNonText) {
        resultText = JSON.stringify(block.content);
      } else {
        for (const inner of block.content) {
          if (inner.type === 'text' && inner.text) {
            resultText += inner.text;
          }
        }
      }
    } else if (block.content != null) {
      resultText = JSON.stringify(block.content);
    }

    // #1341: the harness parks a slow MCP call at 120s and puts an
    // acknowledgement here. The call is still running and the user can still
    // answer, so completing an interactive prompt on it retires the widget and
    // leaves the question unanswerable. Drop the descriptor and let the prompt
    // stay pending until it really settles. Non-interactive tools keep showing
    // their acknowledgement -- for those it is the useful, honest status.
    if (isBackgroundedToolAck(resultText)) {
      const backgroundedToolName =
        this.toolInputsById.get(toolUseId)?.toolName
        ?? ((await context.findByProviderToolCallId(toolUseId))?.payload as Record<string, any> | undefined)?.toolName;
      if (isInteractiveWidgetTool(backgroundedToolName)) {
        return [];
      }
    }

    const completed: CanonicalEventDescriptor = {
      type: 'tool_call_completed',
      providerToolCallId: toolUseId,
      status: block.is_error ? 'error' : 'completed',
      result: resultText,
      isError: block.is_error ?? false,
    };

    if (!block.is_error || !resultText.includes(ATTACHMENT_DENY_MESSAGE)) {
      return [completed];
    }

    const localTool = this.toolInputsById.get(toolUseId);
    const existing = localTool ? null : await context.findByProviderToolCallId(toolUseId);
    const existingPayload = existing?.payload as Record<string, any> | undefined;
    const toolName = localTool?.toolName ?? existingPayload?.toolName;
    const input = localTool?.input ?? existingPayload?.arguments;
    if (!['Read', 'Edit', 'Write'].includes(toolName) || !input) {
      return [completed];
    }

    const filePath = typeof input.file_path === 'string'
      ? input.file_path
      : typeof input.filePath === 'string'
        ? input.filePath
        : typeof input.path === 'string'
          ? input.path
          : undefined;
    const staged = stagedAttachmentRegistry.find(context.sessionId, filePath);
    if (!staged) return [completed];

    return [completed, {
      type: 'system_message',
      text: `${toolName} could not access staged attachment ${staged.filename}.`,
      systemType: 'permission_denied',
      deniedToolName: toolName,
      deniedReason: ATTACHMENT_DENY_MESSAGE,
      deniedReasonType: 'rule',
      deniedInput: input,
      isAttachmentStagingDenied: true,
      attachmentPath: staged.path,
      attachmentFilename: staged.filename,
      attachmentStagingMode: staged.mode,
      attachmentDetection: 'reactive',
    }];
  }

  private async parseNimbalystToolUse(
    msg: RawMessage,
    parsed: any,
    context: ParseContext,
  ): Promise<CanonicalEventDescriptor[]> {
    // Deduplicate: the assistant message may already contain a tool_use block
    // with the same ID that was processed before this nimbalyst_tool_use message.
    // Check in-memory map first, then fall back to DB lookup (covers the case
    // where the assistant tool_use was processed in a prior incremental batch).
    // Exception (#1890): the commit proposal's host row carries arguments the
    // SDK row lacks (targetWorktree, repoPath); processDescriptor merges them
    // into the existing event instead of creating a second one.
    if (parsed.id && parsed.name !== 'developer_git_commit_proposal') {
      if (context.hasToolCall(parsed.id)) return [];
      const existing = await context.findByProviderToolCallId(parsed.id);
      if (existing) return [];
    }

    const toolName = parsed.name ?? 'unknown';
    const args = parsed.input ?? {};

    return [{
      type: 'tool_call_started',
      toolName,
      toolDisplayName: toolName,
      arguments: args,
      providerToolCallId: parsed.id ?? null,
      createdAt: msg.createdAt,
    }];
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private isSystemReminderContent(
    content: string,
    metadata?: Record<string, unknown>,
  ): boolean {
    return (
      metadata?.promptType === 'system_reminder' ||
      /<SYSTEM_REMINDER>[\s\S]*<\/SYSTEM_REMINDER>/.test(content)
    );
  }

  private extractReminderKind(metadata?: Record<string, unknown>): string | undefined {
    const kind = metadata?.reminderKind;
    return typeof kind === 'string' ? kind : undefined;
  }
}

/**
 * Render a Claude Code 2.1.x `attachment` payload as a one-line status
 * message. Each attachment subtype has a deterministic summary so the
 * transcript can be diffed reliably across imports.
 */
function summariseAttachment(attachment: any): string | null {
  if (!attachment || typeof attachment !== 'object') return null;
  switch (attachment.type) {
    case 'deferred_tools_delta': {
      const added = Array.isArray(attachment.addedNames) ? attachment.addedNames : [];
      const removed = Array.isArray(attachment.removedNames) ? attachment.removedNames : [];
      const parts: string[] = [];
      if (added.length) parts.push(`Tools added: ${added.join(', ')}`);
      if (removed.length) parts.push(`Tools removed: ${removed.join(', ')}`);
      return parts.length ? parts.join(' · ') : null;
    }
    case 'mcp_instructions_delta': {
      const added = Array.isArray(attachment.addedNames) ? attachment.addedNames : [];
      return added.length ? `MCP instructions added: ${added.join(', ')}` : null;
    }
    case 'skill_listing':
      return 'Skills list refreshed';
    default:
      return null;
  }
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

type PromptAttachment = NonNullable<UserMessagePayload['attachments']>[number];

/**
 * A user prompt that carried pictures, stored as an output `type:'user'` row.
 * The Claude Code session importer writes a prompt this way whenever it is not
 * plain text, so without this the whole turn (its text included) rendered
 * nothing. Each base64 image block becomes an attachment whose `filepath` is a
 * data URL; each block prompt image retention replaced becomes a removed-image
 * attachment.
 *
 * Only rows that carry such a block qualify. Text-only arrays stay suppressed:
 * those are SDK echoes and CLI notices such as "[Request interrupted by user]",
 * and the live prompt is already rendered from its input row. Rows with a
 * tool_result, and rows the CLI marks synthetic, replayed or meta, never
 * qualify.
 */
function imagePromptFromUserRow(
  parsed: { message: { content: unknown[] }; isSynthetic?: unknown; isReplay?: unknown; isMeta?: unknown },
  rowId: number | undefined,
): { text: string; attachments: PromptAttachment[] } | null {
  if (parsed.isSynthetic === true || parsed.isReplay === true || parsed.isMeta === true) return null;
  const blocks = parsed.message.content;
  if (blocks.some((b) => (b as { type?: unknown } | null)?.type === 'tool_result')) return null;

  const texts: string[] = [];
  const attachments: PromptAttachment[] = [];
  blocks.forEach((raw, index) => {
    const block = raw as { type?: unknown; text?: unknown; source?: { type?: unknown; media_type?: unknown; data?: unknown } } | null;
    if (!block) return;
    const removed = readRemovedImageBlock(block);
    const id = `${rowId ?? 'row'}-image-${index}`;
    if (removed) {
      attachments.push({
        id,
        filename: `image-${attachments.length + 1}.${IMAGE_EXTENSIONS[removed.mediaType] ?? 'png'}`,
        filepath: '',
        mimeType: removed.mediaType,
        size: removed.size,
        type: 'image',
        imageBytesRemovedAt: removed.removedAt,
      });
    } else if (block.type === 'image' && block.source?.type === 'base64' && typeof block.source.data === 'string') {
      const mediaType = typeof block.source.media_type === 'string' ? block.source.media_type : 'image/png';
      attachments.push({
        id,
        filename: `image-${attachments.length + 1}.${IMAGE_EXTENSIONS[mediaType] ?? 'png'}`,
        filepath: `data:${mediaType};base64,${block.source.data}`,
        mimeType: mediaType,
        size: Math.floor((block.source.data.length * 3) / 4),
        type: 'image',
      });
    } else if (block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text);
    }
  });
  if (attachments.length === 0) return null;
  return { text: texts.join('\n\n'), attachments };
}
