/**
 * Reads one turn out of an asked session: which rows belong to the question,
 * and what the agent's final response in them says.
 *
 * Bounds come from the session's input rows, never from a page of recent
 * messages, so text is only ever read out of a turn known to be the question's.
 */
import type { RawMessage } from '@nimbalyst/runtime/ai/server/transcript/TranscriptTransformer';
import { projectRawMessagesToViewMessages } from '@nimbalyst/runtime/ai/server/transcript/projectRawMessages';

export interface InputRow {
  id: number;
  metadata?: Record<string, unknown> | null;
}

/** The rows strictly between two inputs; no end while the turn is the latest. */
export interface TurnRange {
  afterId: number;
  beforeId: number | null;
}

/** Inputs a running turn takes in. Any other input, even an unlabelled one, starts a new turn. */
function continuesTurn({ metadata }: InputRow): boolean {
  return metadata?.deliveredMidTurn === true
    || metadata?.promptType === 'system_reminder'
    || metadata?.messageType === 'teammate_message_injected';
}

/** The turn a queued prompt started, or null when no input row names that prompt. */
export function findTurn(inputs: InputRow[], queuedPromptId: string): TurnRange | null {
  const start = inputs.findIndex(({ metadata }) =>
    (metadata?.promptProvenance as { queuedPromptId?: string } | undefined)?.queuedPromptId === queuedPromptId);
  if (start === -1) return null;
  const next = inputs.slice(start + 1).find((input) => !continuesTurn(input));
  // A completion boundary is itself the final output, so include that row.
  return { afterId: inputs[start].id, beforeId: next ? next.id + (next.metadata?.claudeCliTurnBoundary === 'completed' ? 1 : 0) : null };
}

function parseObject(content: string): Record<string, any> | null {
  try {
    const parsed = JSON.parse(content);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Codex ACP and OpenCode stream reasoning in rows the transcript shows as
 * ordinary text. Other providers' parsers already keep it apart.
 */
function reasoningTest(rows: RawMessage[], provider: string): (row: RawMessage) => boolean {
  if (provider === 'openai-codex-acp') {
    return (row) => ['agent_thought_chunk', 'plan'].includes(parseObject(row.content)?.update?.sessionUpdate);
  }
  if (provider === 'opencode') {
    const parts = new Set<unknown>();
    for (const row of rows) {
      const part = parseObject(row.content)?.properties?.part;
      if (part?.type === 'reasoning') parts.add(part.id);
    }
    return (row) => {
      const event = parseObject(row.content);
      return event?.type === 'message.part.delta' && parts.has(event.properties?.partID);
    };
  }
  return () => false;
}

/**
 * The last thing the agent said in these rows, using the transcript's own
 * parsers, which know every provider's stored shape and join streamed chunks.
 * `reachesStart`: the text begins with the first row, so more may precede it.
 */
export async function finalResponse(rows: RawMessage[], provider: string): Promise<{ text: string; reachesStart: boolean } | null> {
  const isReasoning = reasoningTest(rows, provider);
  const segments: RawMessage[][] = [[]];
  for (const row of rows) {
    // The CLI proxy tags subagent rows as hidden without a parent tool id.
    if (provider === 'claude-code-cli' && row.hidden) continue;
    if (row.metadata?.promptType === 'system_reminder') continue;
    if (isReasoning(row)) segments.push([]);
    else segments[segments.length - 1].push(row);
  }
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    if (segments[index].length === 0) continue;
    const messages = await projectRawMessagesToViewMessages(segments[index], provider);
    for (let at = messages.length - 1; at >= 0; at -= 1) {
      const { type, subagentId, text } = messages[at];
      if (type === 'assistant_message' && !subagentId && text?.trim()) {
        return { text: text.trim(), reachesStart: index === 0 && at === 0 };
      }
    }
  }
  return null;
}

export interface TurnQueryDb {
  query<T = any>(sql: string, params?: any[]): Promise<{ rows: T[] }>;
}

function parseMetadata(metadata: unknown): Record<string, unknown> | undefined {
  const value = typeof metadata === 'string' ? parseObject(metadata) : metadata;
  return (value as Record<string, unknown> | null) ?? undefined;
}

/** Inputs and CLI completion boundaries, oldest first, without their content. */
export async function readInputs(db: TurnQueryDb, sessionId: string): Promise<InputRow[]> {
  const { rows } = await db.query(
    `SELECT id, metadata FROM ai_agent_messages WHERE session_id = $1
      AND (direction = 'input' OR metadata->>'claudeCliTurnBoundary' = 'completed') ORDER BY id ASC`,
    [sessionId],
  );
  return rows.map((row) => ({ id: Number(row.id), metadata: parseMetadata(row.metadata) }));
}

/** The newest `limit` outputs of a turn, oldest first. Hidden ones too: OpenCode stores all of its text that way. */
export async function readOutputs(db: TurnQueryDb, sessionId: string, turn: TurnRange, limit: number): Promise<RawMessage[]> {
  const { rows } = await db.query(
    `SELECT id, source, content, created_at, metadata, hidden FROM ai_agent_messages
      WHERE session_id = $1 AND direction = 'output' AND id > $2 AND id < $3
      ORDER BY id DESC LIMIT $4`,
    [sessionId, turn.afterId, turn.beforeId ?? Number.MAX_SAFE_INTEGER, limit],
  );
  return rows.reverse().map((row) => ({
    id: Number(row.id),
    sessionId,
    source: row.source,
    direction: 'output' as const,
    content: row.content,
    createdAt: new Date(row.created_at),
    metadata: parseMetadata(row.metadata),
    hidden: Boolean(row.hidden),
  }));
}
