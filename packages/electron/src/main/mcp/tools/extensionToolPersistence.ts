import {
  EXTENSION_TOOL_PRESENTED_SOURCE, EXTENSION_TOOL_RESPONSE_SOURCE, readExtensionToolRow,
  type ExtensionToolPresented, type ExtensionToolResponse,
} from '@nimbalyst/runtime/ai/server/transcript/parsers/extensionToolRows';
import { appendAgentMessagePreservingArchive } from '../../services/PGLiteAgentMessagesStore';
import { findFreshInteractiveResponse } from './interactiveResponsePolling';

type MessageDb = Parameters<typeof appendAgentMessagePreservingArchive>[0];

// The literal predicate lets SQLite and PGLite prove the partial index applies.
// The session pending bit can be absent if a crash lands after the raw append.
export const EXTENSION_TOOL_ORPHANS_SQL = `
  SELECT p.id, p.session_id, s.workspace_id, p.content FROM ai_agent_messages p
  JOIN ai_sessions s ON s.id = p.session_id
  WHERE p.source = '${EXTENSION_TOOL_PRESENTED_SOURCE}' AND p.direction = 'output' AND p.id > $2
    AND NOT EXISTS (
      SELECT 1 FROM ai_agent_messages r WHERE r.session_id = p.session_id
        AND r.source = $1 AND r.direction = 'output' AND r.provider_message_id = p.provider_message_id
    ) ORDER BY p.id LIMIT 50`;

export async function appendExtensionToolRow(
  db: MessageDb, sessionId: string, row: ExtensionToolPresented | ExtensionToolResponse,
): Promise<void> {
  // These desktop-only rows are read on transcript load, including in another
  // window. This append bypasses sync and ordinary activity/unarchive effects.
  const message = {
    sessionId, providerMessageId: row.waitId, createdAt: new Date(), direction: 'output' as const,
    source: row.type === 'extension_tool_presented' ? EXTENSION_TOOL_PRESENTED_SOURCE : EXTENSION_TOOL_RESPONSE_SOURCE,
    content: JSON.stringify(row),
  };
  try {
    await appendAgentMessagePreservingArchive(db, message);
  } catch {
    await appendAgentMessagePreservingArchive(db, message);
  }
}

export async function readExtensionToolResponse(
  db: MessageDb, sessionId: string, waitId: string, notBefore: number,
): Promise<ExtensionToolResponse | undefined> {
  const { rows } = await db.query<{ content: string; created_at: string | Date }>(
    `SELECT content, created_at FROM ai_agent_messages
     WHERE session_id = $1 AND source = $2 AND direction = 'output' AND provider_message_id = $3`,
    [sessionId, EXTENSION_TOOL_RESPONSE_SOURCE, waitId],
  );
  const response = readExtensionToolRow(findFreshInteractiveResponse(
    rows.map(row => ({ content: row.content, createdAt: row.created_at })), {
      expectedType: 'extension_tool_response', idFields: ['waitId'], acceptedIds: new Set([waitId]), notBefore,
    },
  ));
  return response?.type === 'extension_tool_response' ? response : undefined;
}

export async function reconcileExtensionToolRows(
  db: MessageDb,
  reconcile: (sessionId: string, row: ExtensionToolPresented) => Promise<boolean>,
  changed: (sessionId: string, workspacePath: string) => void,
  onError: (error: unknown) => void,
): Promise<void> {
  let afterId = 0;
  while (true) {
    const { rows } = await db.query<{ id: number; session_id: string; workspace_id: string; content: string }>(
      EXTENSION_TOOL_ORPHANS_SQL, [EXTENSION_TOOL_RESPONSE_SOURCE, afterId],
    );
    for (const row of rows) {
      afterId = Number(row.id);
      try {
        const presented = readExtensionToolRow(JSON.parse(row.content));
        if (presented?.type === 'extension_tool_presented' && await reconcile(row.session_id, presented)) {
          changed(row.session_id, row.workspace_id);
        }
      } catch (error) {
        onError(error);
      }
    }
    if (rows.length < 50) return;
  }
}
