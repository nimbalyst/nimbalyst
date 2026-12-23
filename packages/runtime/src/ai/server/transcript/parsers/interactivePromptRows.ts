import { HOST_CONFIRMATION_ID_PREFIX, isBackgroundedToolAck, isHostConfirmationId, stripMcpPrefix } from '../../interactivePromptTools';
import type { RawMessage } from '../TranscriptTransformer';
import type { CanonicalEventDescriptor, IRawMessageParser, ParseContext } from './IRawMessageParser';

/**
 * Contract mirrors `ClaudeCodeRawParser.parseNimbalystToolUse` and
 * `interactivePromptTranscript.ts`: `name` -> toolName, `input` -> arguments,
 * `id` -> providerToolCallId. The widget answers on `providerToolCallId`, so
 * that id must survive verbatim.
 */
export async function parseNimbalystToolUse(
  record: Record<string, unknown>,
  msg: RawMessage,
  context: ParseContext,
): Promise<CanonicalEventDescriptor[]> {
  const id = typeof record.id === 'string' ? record.id : null;
  if (id) {
    if (context.hasToolCall(id)) return [];
    if (await context.findByProviderToolCallId(id)) return [];
  }

  const args = record.input;
  return [{
    type: 'tool_call_started',
    toolName: typeof record.name === 'string' ? record.name : 'unknown',
    toolDisplayName: typeof record.name === 'string' ? record.name : 'unknown',
    arguments: (args && typeof args === 'object' ? args : {}) as Record<string, unknown>,
    providerToolCallId: id,
    createdAt: msg.createdAt,
  }];
}

export function parseNimbalystToolResult(
  record: Record<string, unknown>,
): CanonicalEventDescriptor[] {
  const id = typeof record.tool_use_id === 'string'
    ? record.tool_use_id
    : typeof record.id === 'string' ? record.id : null;
  if (!id) return [];

  const isError = record.is_error === true;
  return [{
    type: 'tool_call_completed',
    providerToolCallId: id,
    status: isError ? 'error' : 'completed',
    isError,
    result: typeof record.result === 'string' ? record.result : JSON.stringify(record.result) ?? '',
  }];
}

/**
 * Parse one raw row, taking the host's own confirmation cards first. Most
 * provider parsers drop `nimbalyst_tool_use` rows, because their agents render
 * prompts from their own tool calls. A host confirmation has no such call, so
 * dropping its row would leave the user with nothing to answer.
 */
export async function parseRawMessage(
  parser: IRawMessageParser,
  msg: RawMessage,
  context: ParseContext,
): Promise<CanonicalEventDescriptor[]> {
  if (!msg.hidden && msg.direction === 'output' && msg.content.includes(HOST_CONFIRMATION_ID_PREFIX)) {
    let record: Record<string, unknown> | null = null;
    try {
      record = JSON.parse(msg.content);
    } catch {
      // Plain text that mentions the prefix: the provider's own row.
    }
    if (record?.type === 'nimbalyst_tool_use' && isHostConfirmationId(record.id as string)) {
      return parseNimbalystToolUse(record, msg, context);
    }
    if (record?.type === 'nimbalyst_tool_result' && isHostConfirmationId(record.tool_use_id as string)) {
      return parseNimbalystToolResult(record);
    }
  }
  return parser.parseMessage(msg, context);
}

// Persisted by SessionHandlers when the user resolves the commit proposal
// widget. Without this branch the canonical tool_call event for
// developer_git_commit_proposal never receives a completion descriptor, so
// the widget keeps rendering "pending" after a successful commit. A later
// error response (e.g. duplicate click after the file is already committed)
// must not clobber the prior "committed" outcome.
export async function parseGitCommitProposalResponse(
  parsed: any,
  context: ParseContext,
): Promise<CanonicalEventDescriptor[]> {
  const proposalId: string = parsed.proposalId;
  const isCommitted = parsed.action === 'committed';

  if (!isCommitted) {
    const existing = await context.findByProviderToolCallId(proposalId);
    const existingResult = (existing?.payload as any)?.result;
    if (typeof existingResult === 'string') {
      try {
        const parsedExisting = JSON.parse(existingResult);
        if (parsedExisting && parsedExisting.action === 'committed') {
          return [];
        }
      } catch {
        // existing result not JSON -- fall through and overwrite
      }
    }
  }

  const resultPayload = {
    action: parsed.action,
    ...(parsed.commitHash ? { commitHash: parsed.commitHash } : {}),
    ...(parsed.commitDate ? { commitDate: parsed.commitDate } : {}),
    ...(parsed.commitMessage ? { commitMessage: parsed.commitMessage } : {}),
    ...(parsed.filesCommitted ? { filesCommitted: parsed.filesCommitted } : {}),
    ...(parsed.error ? { error: parsed.error } : {}),
  };

  return [{
    type: 'tool_call_completed',
    providerToolCallId: proposalId,
    status: isCommitted ? 'completed' : 'error',
    result: JSON.stringify(resultPayload),
    isError: !isCommitted,
  }];
}

// Persisted when the user answers an AskUserQuestion / PromptForUserInput
// card, keyed by that card's own id. Normally the waiting MCP call also
// writes a tool_result, but when no live waiter took the answer (stale card,
// interrupted turn, app restart) the response row is the only record and the
// answered card would reopen on every reload. Complete only the card the row
// names, only if it is the matching question tool, and only while it has no
// result yet: a real tool_result always wins, whichever arrives first.
export async function parseQuestionResponse(
  parsed: any,
  context: ParseContext,
): Promise<CanonicalEventDescriptor[]> {
  const isForm = parsed.type === 'request_user_input_response';
  const cardId: string = isForm ? parsed.promptId : parsed.questionId;
  const existing = await context.findByProviderToolCallId(cardId);
  const payload = existing?.payload as Record<string, any> | undefined;
  if (!payload) return [];

  const bareName = typeof payload.toolName === 'string' ? stripMcpPrefix(payload.toolName) : '';
  const matchesTool = isForm
    ? bareName === 'PromptForUserInput' || bareName === 'RequestUserInput'
    : bareName === 'AskUserQuestion';
  if (!matchesTool) return [];
  // A backgrounded (#1341) acknowledgement is not a result: the projector
  // blanks it and the card stays answerable, so the answer still closes it.
  const hasResult = payload.result !== undefined && payload.result !== null && payload.result !== '';
  if (hasResult && !isBackgroundedToolAck(payload.result)) return [];

  const cancelled = parsed.cancelled === true;
  const answers = parsed.answers && typeof parsed.answers === 'object' ? parsed.answers : {};
  return [{
    type: 'tool_call_completed',
    providerToolCallId: cardId,
    status: cancelled ? 'error' : 'completed',
    result: JSON.stringify({
      answers: cancelled ? {} : answers,
      cancelled,
      ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
      ...(typeof parsed.respondedBy === 'string' ? { respondedBy: parsed.respondedBy } : {}),
      ...(typeof parsed.respondedAt === 'number' ? { respondedAt: parsed.respondedAt } : {}),
    }),
    isError: cancelled,
  }];
}
