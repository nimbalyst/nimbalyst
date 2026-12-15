/**
 * Conversation history in the role/content shape a history-replaying provider
 * renders into its prompt.
 *
 * The host passes `session.messages` to `sendMessage`, and `loadSession` fills
 * that with projected transcript rows (`type`/`text`, see
 * `TranscriptViewMessage`), not `Message` objects. A provider that filters on
 * `role` sees no history at all, which is how the Antigravity desktop path lost
 * every earlier turn. Rows already in role/content shape (tests, older callers)
 * pass through unchanged.
 */

export interface ProviderHistoryMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  toolCall?: { name: string; result?: unknown };
}

type LooseRow = {
  role?: unknown;
  content?: unknown;
  type?: unknown;
  text?: unknown;
  subagentId?: unknown;
  toolCall?: { toolName?: unknown; name?: unknown; result?: unknown };
};

export function providerHistoryFromMessages(messages: readonly unknown[] | undefined | null): ProviderHistoryMessage[] {
  const history: ProviderHistoryMessage[] = [];
  for (const raw of messages ?? []) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as LooseRow;
    if (row.role === 'user' || row.role === 'assistant' || row.role === 'tool') {
      const content = typeof row.content === 'string' ? row.content : '';
      const name = typeof row.toolCall?.name === 'string' ? row.toolCall.name : undefined;
      history.push({
        role: row.role,
        content,
        ...(row.role === 'tool' && name ? { toolCall: { name, result: row.toolCall?.result } } : {}),
      });
      continue;
    }
    // A subagent's own rows belong to its parent tool call, not the conversation.
    if (row.subagentId) continue;
    const text = typeof row.text === 'string' ? row.text : '';
    if (row.type === 'user_message' && text.trim()) {
      history.push({ role: 'user', content: text });
    } else if (row.type === 'assistant_message' && text.trim()) {
      history.push({ role: 'assistant', content: text });
    } else if (row.type === 'tool_call' && typeof row.toolCall?.toolName === 'string') {
      const result = row.toolCall.result;
      history.push({
        role: 'tool',
        content: typeof result === 'string' ? result : '',
        toolCall: { name: row.toolCall.toolName, result },
      });
    }
  }
  return history;
}
