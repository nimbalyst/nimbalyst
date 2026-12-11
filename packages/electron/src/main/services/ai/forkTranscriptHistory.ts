/**
 * Fork from a message (#2117): the fork's earlier history, for display only.
 *
 * A fork stores only its own messages. Its transcript shows each ancestor's
 * rows up to that ancestor's fork point, read from the ancestor and projected
 * in memory, never copied. Only the `ai:loadSession` handler calls this, and
 * the result travels as `forkHistory`, apart from `messages`, so every other
 * reader of a session's rows (export, share, search, sync, summaries, tool
 * matching, usage) sees only the fork's own rows.
 *
 * Per ancestor: one paged range read through the (session_id, id) index,
 * bounded by the fork point, on either database backend. A deleted ancestor
 * ends the walk; the fork then shows only what it has.
 */

import { projectRawMessagesToViewMessages } from '@nimbalyst/runtime/ai/server/transcript/projectRawMessages';
import type { RawMessage } from '@nimbalyst/runtime/ai/server/transcript/TranscriptTransformer';
import type { TranscriptViewMessage } from '@nimbalyst/runtime/ai/server/transcript/TranscriptProjector';
import { MAX_FORK_DEPTH, type ForkQueryDb, type GetForkSession } from './forkFromMessage';

const PAGE_SIZE = 500;
const MAX_ROWS = 50000;

/**
 * Inherited rows get ids far above any id the live transcript runtime mints,
 * one band per ancestor, so rows from different sessions never share an id.
 */
const INHERITED_ID_BASE = 2 ** 50;
const ID_BAND = 2 ** 32;

/** Rows below a fork point do not change, so a projection can be reused. */
const CACHE_LIMIT = 8;
const cache = new Map<string, TranscriptViewMessage[]>();

function remember(key: string, messages: TranscriptViewMessage[]): void {
  cache.delete(key);
  cache.set(key, messages);
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
}

/** Test-only. */
export function clearForkHistoryCache(): void {
  cache.clear();
}

async function readRowsBefore(db: ForkQueryDb, sessionId: string, beforeRowId: number): Promise<RawMessage[]> {
  const out: RawMessage[] = [];
  let after = 0;
  while (out.length < MAX_ROWS) {
    const { rows } = await db.query<any>(
      `SELECT id, session_id, source, direction, content, created_at, metadata, hidden
         FROM ai_agent_messages
        WHERE session_id = $1 AND id > $2 AND id < $3
        ORDER BY id ASC
        LIMIT $4`,
      [sessionId, after, beforeRowId, PAGE_SIZE],
    );
    for (const row of rows) {
      let metadata = row.metadata;
      if (typeof metadata === 'string') {
        try { metadata = JSON.parse(metadata); } catch { metadata = undefined; }
      }
      out.push({
        id: Number(row.id),
        sessionId: row.session_id,
        source: row.source,
        direction: row.direction,
        content: row.content,
        createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
        metadata: metadata ?? undefined,
        hidden: Boolean(row.hidden),
      });
    }
    if (rows.length < PAGE_SIZE) break;
    after = Number(rows[rows.length - 1].id);
  }
  return out;
}

function tagInherited(message: TranscriptViewMessage, ownerId: string, band: number): TranscriptViewMessage {
  const tagged: TranscriptViewMessage = { ...message, id: band + message.id, inheritedFrom: ownerId };
  if (message.subagent) {
    tagged.subagent = {
      ...message.subagent,
      childEvents: message.subagent.childEvents.map(child => tagInherited(child, ownerId, band)),
    };
  }
  return tagged;
}

async function projectAncestor(
  db: ForkQueryDb,
  ancestor: { id: string; provider: string },
  beforeRowId: number,
  depth: number,
): Promise<TranscriptViewMessage[]> {
  const key = `${ancestor.id}:${beforeRowId}:${depth}`;
  const cached = cache.get(key);
  if (cached) {
    remember(key, cached);
    return cached;
  }
  const rows = await readRowsBefore(db, ancestor.id, beforeRowId);
  const band = INHERITED_ID_BASE + depth * ID_BAND;
  const messages = (await projectRawMessagesToViewMessages(rows, ancestor.provider))
    .map(message => tagInherited(message, ancestor.id, band));
  remember(key, messages);
  return messages;
}

/**
 * Each ancestor's rows up to its fork point, oldest ancestor first, each
 * segment followed by a divider row naming the session it was forked from.
 * Empty for a session that is not a fork from a message.
 */
export async function loadForkHistory(
  db: ForkQueryDb,
  getSession: GetForkSession,
  session: { branchedFromSessionId?: string; branchPointMessageId?: number },
): Promise<TranscriptViewMessage[]> {
  const segments: TranscriptViewMessage[][] = [];
  let current = session;
  for (let depth = 0; depth < MAX_FORK_DEPTH; depth++) {
    if (!current.branchedFromSessionId || current.branchPointMessageId == null) break;
    const ancestor = await getSession(current.branchedFromSessionId);
    if (!ancestor) break;
    const messages = await projectAncestor(db, ancestor, current.branchPointMessageId, depth);
    if (messages.length > 0) {
      const last = messages[messages.length - 1];
      const divider: TranscriptViewMessage = {
        id: INHERITED_ID_BASE + depth * ID_BAND + ID_BAND / 2,
        sequence: last.sequence,
        createdAt: last.createdAt,
        type: 'system_message',
        text: '',
        subagentId: null,
        inheritedFrom: ancestor.id,
        forkDivider: { sessionId: ancestor.id, title: ancestor.title },
      };
      segments.unshift([...messages, divider]);
    }
    current = ancestor;
  }
  return segments.flat();
}
