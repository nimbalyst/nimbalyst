import type { RawMessage } from '../TranscriptTransformer';
import type { CanonicalEventDescriptor, ParseContext } from './IRawMessageParser';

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
