/**
 * Fork from a message (#2117): the main-process half.
 *
 * The user clicks one of their own prompts. The new session's history ends
 * just before it, on two sides:
 *
 * - Display: the fork shows the parent's rows with `id < branchPointMessageId`
 *   (see forkTranscriptHistory.ts). `branchPointMessageId` is the clicked
 *   prompt's `ai_agent_messages` input row id.
 * - Provider: the agent's memory is the parent's Claude session up to the last
 *   complete chain entry before that prompt. That entry is found here from the
 *   parent's stored output rows (each stores its SDK uuid as
 *   `provider_message_id`), and the SDK's `forkSession` copies the conversation
 *   up to it into a new provider session when the user clicks. The fork stores
 *   that id as its own and resumes it; nothing is resolved later, so the
 *   parent can keep running without moving the fork point.
 *
 * Any failure is thrown with a reason the user sees; nothing falls back to
 * forking from the end.
 */

import { forkSession } from '@anthropic-ai/claude-agent-sdk';
import { FORK_FROM_MESSAGE_PROVIDERS } from '@nimbalyst/runtime/ai/server/forkFromMessageProviders';

export interface ForkQueryDb {
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/** The session fields this module needs, as AISessionsRepository.get returns them. */
export interface ForkSessionRecord {
  id: string;
  provider: string;
  title?: string;
  providerSessionId?: string;
  workspacePath?: string;
  worktreePath?: string;
  branchedFromSessionId?: string;
  branchPointMessageId?: number;
}

export type GetForkSession = (sessionId: string) => Promise<ForkSessionRecord | null | undefined>;


/** Bounds every ancestor walk: a fork of a fork of ... */
export const MAX_FORK_DEPTH = 8;

const POINT_PAGE_SIZE = 200;
const POINT_MAX_PAGES = 10;

export class ForkFromMessageError extends Error {}

export interface ProviderForkPoint {
  /** The Claude session file that holds the entry. */
  providerSessionId: string;
  /** Inclusive: the last chain entry the fork keeps. */
  upToMessageId: string;
  /** Project directory the session file lives under (the session's cwd). */
  dir: string;
}

interface OutputRow {
  id: number | string;
  content: string;
  provider_message_id: string;
}

interface ChainEntry {
  uuid: string;
  providerSessionId?: string;
  toolUseIds: string[];
  toolResultIds: string[];
}

function parseChainEntry(row: OutputRow): ChainEntry | null {
  let chunk: any;
  try {
    chunk = JSON.parse(row.content);
  } catch {
    return null;
  }
  // Only main-chain entries: subagent messages live in their own files.
  if (!chunk || (chunk.type !== 'assistant' && chunk.type !== 'user') || chunk.parent_tool_use_id) return null;
  const blocks: any[] = Array.isArray(chunk.message?.content) ? chunk.message.content : [];
  return {
    uuid: row.provider_message_id,
    providerSessionId: typeof chunk.session_id === 'string' ? chunk.session_id : undefined,
    toolUseIds: blocks.filter(b => b?.type === 'tool_use' && b.id).map(b => String(b.id)),
    toolResultIds: blocks.filter(b => b?.type === 'tool_result' && b.tool_use_id).map(b => String(b.tool_use_id)),
  };
}

/**
 * The newest main-chain entry, in chronological `entries`, after which no
 * tool_use is waiting for its result. Forking at an assistant tool_use whose
 * result is missing would leave the API a dangling tool call, which is what a
 * prompt steered into a running turn or an interrupted tool would produce.
 */
export function pickResolvedEntry(entries: ChainEntry[]): ChainEntry | null {
  const pending = new Set<string>();
  let point: ChainEntry | null = null;
  for (const entry of entries) {
    for (const id of entry.toolUseIds) pending.add(id);
    for (const id of entry.toolResultIds) pending.delete(id);
    if (pending.size === 0) point = entry;
  }
  return point;
}

/**
 * The provider point in one session: the last complete chain entry among its
 * rows below `beforeRowId`. Reads newest first through the (session_id, id)
 * index, a page at a time, and stops at the first page that yields a point.
 */
export async function findProviderPointBefore(
  db: ForkQueryDb,
  sessionId: string,
  beforeRowId: number,
): Promise<{ uuid: string; providerSessionId?: string } | null> {
  const newestFirst: ChainEntry[] = [];
  let cursor = beforeRowId;
  for (let page = 0; page < POINT_MAX_PAGES; page++) {
    const { rows } = await db.query<OutputRow>(
      `SELECT id, content, provider_message_id
         FROM ai_agent_messages
        WHERE session_id = $1 AND id < $2 AND direction = 'output' AND provider_message_id IS NOT NULL
        ORDER BY id DESC
        LIMIT $3`,
      [sessionId, cursor, POINT_PAGE_SIZE],
    );
    for (const row of rows) {
      const entry = parseChainEntry(row);
      if (entry) newestFirst.push(entry);
    }
    const point = pickResolvedEntry([...newestFirst].reverse());
    if (point) return { uuid: point.uuid, providerSessionId: point.providerSessionId };
    if (rows.length < POINT_PAGE_SIZE) return null;
    cursor = Number(rows[rows.length - 1].id);
  }
  return null;
}

/**
 * Resolve where the provider conversation is cut for a fork at
 * `boundaryRowId` in `parentSessionId`. Returns null when nothing comes before
 * the clicked prompt anywhere in the ancestry: the fork has no history.
 */
export async function resolveProviderForkPoint(
  db: ForkQueryDb,
  getSession: GetForkSession,
  parent: ForkSessionRecord,
  boundaryRowId: number,
): Promise<ProviderForkPoint | null> {
  let session: ForkSessionRecord | null | undefined = parent;
  let before = boundaryRowId;
  for (let depth = 0; session && depth <= MAX_FORK_DEPTH; depth++) {
    const point = await findProviderPointBefore(db, session.id, before);
    if (point) {
      const providerSessionId = point.providerSessionId ?? session.providerSessionId;
      const dir = session.worktreePath || session.workspacePath;
      if (!providerSessionId || !dir) {
        throw new ForkFromMessageError('This conversation has no saved agent session to fork from.');
      }
      return { providerSessionId, upToMessageId: point.uuid, dir };
    }
    // Nothing of this session's own comes before the point. If it is itself
    // a fork from a message, its history is its parent's up to its own point.
    if (!session.branchedFromSessionId || session.branchPointMessageId == null) return null;
    before = session.branchPointMessageId;
    session = await getSession(session.branchedFromSessionId);
  }
  return null;
}

/** The SDK's fork, seamed for tests. */
export type ForkProviderSession = (point: ProviderForkPoint) => Promise<string>;

export const forkClaudeProviderSession: ForkProviderSession = async (point) => {
  try {
    const result = await forkSession(point.providerSessionId, { dir: point.dir, upToMessageId: point.upToMessageId });
    return result.sessionId;
  } catch (error) {
    throw new ForkFromMessageError(
      `Could not find this point in the agent's saved conversation: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

export interface ForkFromMessageDeps {
  db: ForkQueryDb;
  getSession: GetForkSession;
  forkProviderSession: ForkProviderSession;
  branchSession: (
    parentSessionId: string,
    branchPointMessageId: number,
    workspacePath: string | undefined,
    options: { providerSessionId?: string },
  ) => Promise<{ id: string }>;
}

/**
 * Create a session forked from `parentSessionId` just before the prompt whose
 * input row is `branchPointMessageId`.
 */
export async function forkSessionFromMessage<T extends { id: string }>(
  deps: Omit<ForkFromMessageDeps, 'branchSession'> & { branchSession: (...args: Parameters<ForkFromMessageDeps['branchSession']>) => Promise<T> },
  args: { parentSessionId: string; branchPointMessageId: number; workspacePath?: string },
): Promise<T> {
  const parent = await deps.getSession(args.parentSessionId);
  if (!parent) throw new ForkFromMessageError('The session to fork from no longer exists.');
  if (!FORK_FROM_MESSAGE_PROVIDERS.has(parent.provider)) {
    throw new ForkFromMessageError('Forking from a message is only available for Claude Agent sessions.');
  }
  const { rows } = await deps.db.query<{ session_id: string; direction: string }>(
    'SELECT session_id, direction FROM ai_agent_messages WHERE id = $1',
    [args.branchPointMessageId],
  );
  const row = rows[0];
  if (!row || row.session_id !== parent.id || row.direction !== 'input') {
    throw new ForkFromMessageError('That message is no longer part of this session.');
  }
  const point = await resolveProviderForkPoint(deps.db, deps.getSession, parent, args.branchPointMessageId);
  const providerSessionId = point ? await deps.forkProviderSession(point) : undefined;
  return deps.branchSession(parent.id, args.branchPointMessageId, args.workspacePath, { providerSessionId });
}
