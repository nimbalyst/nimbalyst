/**
 * Fork from a message (#2117, #1904): the main-process half.
 *
 * The user clicks one of their own prompts. One boundary is computed here,
 * and both the provider conversation and the fork's shown history derive
 * from it, so what the fork shows above the divider is what the forked
 * provider conversation contains:
 *
 * - The cut is the newest main-chain entry (an assistant chunk or a user
 *   tool-result echo, each stored with its SDK uuid) before the clicked
 *   prompt. The SDK's `forkSession` copies the conversation up to it,
 *   inclusive, when the user clicks; the fork stores the new id as its own.
 * - The shown history ends at the first prompt row after that entry, or at
 *   the clicked prompt when none sits between. `branchPointMessageId` stores
 *   that row's id: the fork shows the parent's rows with a lower id. A prompt
 *   that produced no entry (interrupted, or steered and not yet echoed) sits
 *   after the cut, so it is not shown either.
 *
 * A cut after a tool call whose result is not in the copy is kept as is: the
 * Claude Code CLI fills such a call on resume with a "result not in this
 * copy" tool result. That repair has not been exercised against a live
 * session from here.
 *
 * Any case that cannot be resolved is thrown with a reason the user sees,
 * before any session is created; nothing falls back to forking from the end
 * or to a fresh conversation.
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

const SCAN_PAGE_SIZE = 200;
/**
 * How many rows below the click the scan reads looking for the cut. Rows
 * between the cut and the click are prompts and bookkeeping rows only, so a
 * real conversation never comes near this; beyond it the fork fails.
 */
const SCAN_MAX_PAGES = 10;

export class ForkFromMessageError extends Error {}

export interface ProviderForkPoint {
  /** The Claude session file that holds the entry. */
  providerSessionId: string;
  /** Inclusive: the last chain entry the fork keeps. */
  upToMessageId: string;
  /** Project directory the session file lives under (the session's cwd). */
  dir: string;
}

/**
 * Where a fork at a clicked prompt is cut. `empty`: no row at all precedes
 * the prompt anywhere in the ancestry, so the fork starts a new provider
 * conversation and shows no history. `cut`: the provider point, and the
 * `branchPointMessageId` the fork stores so its shown history ends there too.
 */
export type ForkBoundary =
  | { kind: 'empty' }
  | { kind: 'cut'; point: ProviderForkPoint; branchPointMessageId: number };

interface ScannedRow {
  id: number | string;
  direction: string;
  content: string;
  provider_message_id: string | null;
}

interface ChainEntry {
  uuid?: string;
  providerSessionId?: string;
}

/** A main-chain conversation entry, or null for any other output row. */
function parseChainEntry(row: ScannedRow): ChainEntry | null {
  let chunk: any;
  try {
    chunk = JSON.parse(row.content);
  } catch {
    return null;
  }
  // Only main-chain entries: subagent messages live in their own files.
  if (!chunk || (chunk.type !== 'assistant' && chunk.type !== 'user') || chunk.parent_tool_use_id) return null;
  // provider_message_id is the chunk's uuid; rows saved before it was stamped still carry it in the chunk.
  const uuid = row.provider_message_id || (typeof chunk.uuid === 'string' && chunk.uuid ? chunk.uuid : undefined);
  return {
    uuid,
    providerSessionId: typeof chunk.session_id === 'string' && chunk.session_id ? chunk.session_id : undefined,
  };
}

type SessionScan =
  /** `endBefore`: the row right after the entry (or the scan's upper bound), the first row not shown. */
  | { kind: 'entry'; entry: ChainEntry & { uuid: string }; endBefore: number }
  /** No entry before `before`. `oldestRowId` is the session's first row there, if it has any. */
  | { kind: 'none'; oldestRowId: number | null };

/**
 * The newest main-chain entry of `sessionId` below `before`, read newest first
 * through the (session_id, id) index, and the row right after it. Rows after
 * the entry (a turn's result row, an answer recorded in the app before the
 * agent echoed it) are not in the provider copy, so they are not shown either.
 */
export async function scanSessionForCut(db: ForkQueryDb, sessionId: string, before: number): Promise<SessionScan> {
  let cursor = before;
  let rowAfter: number | null = null;
  let oldest: number | null = null;
  for (let page = 0; page < SCAN_MAX_PAGES; page++) {
    const { rows } = await db.query<ScannedRow>(
      `SELECT id, direction, content, provider_message_id
         FROM ai_agent_messages
        WHERE session_id = $1 AND id < $2
        ORDER BY id DESC
        LIMIT $3`,
      [sessionId, cursor, SCAN_PAGE_SIZE],
    );
    for (const row of rows) {
      const id = Number(row.id);
      oldest = id;
      const entry = row.direction === 'output' ? parseChainEntry(row) : null;
      if (!entry) {
        rowAfter = id;
        continue;
      }
      if (!entry.uuid) {
        throw new ForkFromMessageError(
          'The agent reply before this message was saved without the id needed to fork it. Fork from a later message.',
        );
      }
      return { kind: 'entry', entry: { ...entry, uuid: entry.uuid }, endBefore: rowAfter ?? before };
    }
    if (rows.length < SCAN_PAGE_SIZE) return { kind: 'none', oldestRowId: oldest };
    cursor = oldest!;
  }
  throw new ForkFromMessageError(
    'The agent reply before this message is too far back to find. Fork from a later message.',
  );
}

const MISALIGNED =
  'This conversation was forked at a point that does not line up with the agent\'s saved conversation, so it cannot be forked here. Fork from a later message.';

/**
 * Resolve the one boundary for a fork at the prompt whose input row is
 * `clickedRowId` in `parent`. Walks into the ancestry while nothing of a
 * session's own conversation precedes the point. Throws ForkFromMessageError
 * for every case it cannot resolve.
 */
export async function resolveForkBoundary(
  db: ForkQueryDb,
  getSession: GetForkSession,
  parent: ForkSessionRecord,
  clickedRowId: number,
): Promise<ForkBoundary> {
  let session: ForkSessionRecord = parent;
  let before = clickedRowId;
  // The new fork's stored boundary when the cut lands in an ancestor: the
  // parent's first row, so nothing of the parent after the cut is shown.
  let storedBoundary = clickedRowId;
  let sawRows = false;
  // Depth d is the new fork's ancestor d + 1; the display reads MAX_FORK_DEPTH of them.
  for (let depth = 0; depth < MAX_FORK_DEPTH; depth++) {
    const scan = await scanSessionForCut(db, session.id, before);
    if (scan.kind === 'entry') {
      // An ancestor's rows below its descendant's boundary are all shown, so
      // the cut must be the last thing among them.
      if (depth > 0 && scan.endBefore !== before) throw new ForkFromMessageError(MISALIGNED);
      const providerSessionId = scan.entry.providerSessionId ?? session.providerSessionId;
      const dir = session.worktreePath || session.workspacePath;
      if (!providerSessionId || !dir) {
        throw new ForkFromMessageError('This conversation has no saved agent session to fork from.');
      }
      return {
        kind: 'cut',
        point: { providerSessionId, upToMessageId: scan.entry.uuid, dir },
        branchPointMessageId: depth === 0 ? scan.endBefore : storedBoundary,
      };
    }
    if (scan.oldestRowId != null) {
      sawRows = true;
      // Rows here would show after a cut in an ancestor. The new fork hides
      // the parent's; an ancestor's are already fixed by its descendant.
      if (depth === 0) storedBoundary = scan.oldestRowId;
      else throw new ForkFromMessageError(MISALIGNED);
    }
    if (!session.branchedFromSessionId) {
      if (sawRows) {
        throw new ForkFromMessageError(
          'The agent has no saved reply before this message, so its conversation cannot be cut here. Fork from a later message.',
        );
      }
      return { kind: 'empty' };
    }
    if (session.branchPointMessageId == null) {
      // A Branch from the end: its agent conversation carries its parent's
      // history, which its own rows do not show.
      throw new ForkFromMessageError(
        'This conversation was branched from another one and has no agent reply of its own before this message. Fork from a later message.',
      );
    }
    before = session.branchPointMessageId;
    const ancestor = await getSession(session.branchedFromSessionId);
    if (!ancestor) {
      throw new ForkFromMessageError('The conversation this one was forked from no longer exists, so it cannot be forked here.');
    }
    session = ancestor;
  }
  throw new ForkFromMessageError('This conversation is forked too many times over to fork from this message.');
}

/**
 * A fork of `parent` shows its ancestors through `loadForkHistory`, which
 * reads MAX_FORK_DEPTH of them. One more and the oldest history would be in
 * the provider copy but not shown, so the fork is refused.
 */
export async function assertShownAncestryFits(getSession: GetForkSession, parent: ForkSessionRecord): Promise<void> {
  let ancestors = 1;
  let current: ForkSessionRecord = parent;
  while (current.branchedFromSessionId && current.branchPointMessageId != null) {
    const next = await getSession(current.branchedFromSessionId);
    if (!next) return;
    if (++ancestors > MAX_FORK_DEPTH) {
      throw new ForkFromMessageError('This conversation is forked too many times over to fork from this message.');
    }
    current = next;
  }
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

/** One operation per parent session and message while it runs (#1904). */
const inFlightForks = new Map<string, Promise<unknown>>();

/**
 * Create a session forked from `parentSessionId` just before the prompt whose
 * input row is `branchPointMessageId`. A second request for the same session
 * and message while the first runs gets the first one's result, so a double
 * click makes one fork. A later request, after it settled, makes a new one.
 */
export function forkSessionFromMessage<T extends { id: string }>(
  deps: Omit<ForkFromMessageDeps, 'branchSession'> & { branchSession: (...args: Parameters<ForkFromMessageDeps['branchSession']>) => Promise<T> },
  args: { parentSessionId: string; branchPointMessageId: number; workspacePath?: string },
): Promise<T> {
  const key = `${args.parentSessionId}\u0000${args.branchPointMessageId}`;
  const running = inFlightForks.get(key);
  if (running) return running as Promise<T>;
  const operation = runForkFromMessage(deps, args).finally(() => inFlightForks.delete(key));
  inFlightForks.set(key, operation);
  return operation;
}

async function runForkFromMessage<T extends { id: string }>(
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
  const boundary = await resolveForkBoundary(deps.db, deps.getSession, parent, args.branchPointMessageId);
  if (boundary.kind === 'empty') {
    return deps.branchSession(parent.id, args.branchPointMessageId, args.workspacePath, { providerSessionId: undefined });
  }
  await assertShownAncestryFits(deps.getSession, parent);
  const providerSessionId = await deps.forkProviderSession(boundary.point);
  return deps.branchSession(parent.id, boundary.branchPointMessageId, args.workspacePath, { providerSessionId });
}
