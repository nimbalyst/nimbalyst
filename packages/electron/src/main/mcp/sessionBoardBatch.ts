/**
 * `update_session_boards`: apply phase / tag / archive / pin changes to many
 * sessions in one tool call. Each update is validated and applied on its own,
 * so one bad entry reports an error without failing the rest.
 *
 * Semantics match `update_session_board` per entry: phase and tags are not
 * workspace-scoped (same as the single tool), archive / pin go through
 * `applySessionArchivePin`, which carries the workspace check (#1931, #1940).
 * `addTags` / `removeTags` are applied against the stored tags so a caller does
 * not have to read and merge them first.
 */

import { applySessionArchivePin, type SessionArchivePinDeps } from './sessionBoardArchivePin';

export const SESSION_BOARD_BATCH_MAX = 500;
const VALID_PHASES = ['backlog', 'planning', 'implementing', 'validating', 'complete'];

export interface SessionBoardUpdate {
  sessionId: string;
  phase?: string | null;
  tags?: string[];
  addTags?: string[];
  removeTags?: string[];
  archived?: boolean;
  pinned?: boolean;
}

export interface SessionBoardBatchDeps extends SessionArchivePinDeps {
  getMany(sessionIds: string[]): Promise<Array<{ id: string; title?: string; metadata?: Record<string, unknown> | null }>>;
  updateBoardMetadata(sessionId: string, metadata: Record<string, unknown>): Promise<void>;
}

export interface SessionBoardBatchResult {
  sessionId: string;
  ok: boolean;
  title?: string;
  /** Short phrases on success ("phase=complete", "archived"), the reason on failure. */
  detail: string;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

function validate(update: SessionBoardUpdate): string | null {
  const { phase, tags, addTags, removeTags, archived, pinned } = update;
  if (phase === undefined && tags === undefined && addTags === undefined && removeTags === undefined
    && archived === undefined && pinned === undefined) {
    return 'at least one of phase, tags, addTags, removeTags, archived or pinned must be provided';
  }
  if (phase !== undefined && phase !== null && !VALID_PHASES.includes(phase)) {
    return `invalid phase "${phase}"; valid phases: ${VALID_PHASES.join(', ')}`;
  }
  for (const [name, value] of [['tags', tags], ['addTags', addTags], ['removeTags', removeTags]] as const) {
    if (value !== undefined && !isStringArray(value)) return `${name} must be an array of strings`;
  }
  if (tags !== undefined && (addTags !== undefined || removeTags !== undefined)) {
    return 'tags replaces the whole list; use it or addTags/removeTags, not both';
  }
  if ((archived !== undefined && typeof archived !== 'boolean') || (pinned !== undefined && typeof pinned !== 'boolean')) {
    return 'archived and pinned must be booleans';
  }
  return null;
}

export async function applySessionBoardBatch(
  deps: SessionBoardBatchDeps,
  request: { updates: SessionBoardUpdate[]; callerSessionId: string; workspaceId: string },
): Promise<SessionBoardBatchResult[]> {
  const { updates, callerSessionId, workspaceId } = request;
  if (!Array.isArray(updates) || updates.length === 0) {
    throw new Error('updates must be a non-empty array');
  }
  if (updates.length > SESSION_BOARD_BATCH_MAX) {
    throw new Error(`at most ${SESSION_BOARD_BATCH_MAX} updates per call; got ${updates.length}`);
  }

  const ids = [...new Set(updates.map((u) => u?.sessionId).filter((id): id is string => typeof id === 'string' && id.length > 0))];
  const sessions = new Map((await deps.getMany(ids)).map((s) => [s.id, s]));
  const seen = new Set<string>();
  const results: SessionBoardBatchResult[] = [];

  for (const update of updates) {
    const sessionId = update?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) {
      results.push({ sessionId: String(sessionId ?? ''), ok: false, detail: 'sessionId is required' });
      continue;
    }
    if (seen.has(sessionId)) {
      results.push({ sessionId, ok: false, detail: 'duplicate sessionId in this batch; combine the changes into one entry' });
      continue;
    }
    seen.add(sessionId);

    const session = sessions.get(sessionId);
    if (!session) {
      results.push({ sessionId, ok: false, detail: 'session not found' });
      continue;
    }
    const invalid = validate(update);
    if (invalid) {
      results.push({ sessionId, ok: false, title: session.title, detail: invalid });
      continue;
    }

    const { phase, addTags, removeTags, archived, pinned } = update;
    try {
      const flagParts: string[] = [];
      if (archived !== undefined || pinned !== undefined) {
        flagParts.push(...await applySessionArchivePin(deps, { sessionId, callerSessionId, workspaceId, archived, pinned }));
      }

      let tags = update.tags;
      if (addTags !== undefined || removeTags !== undefined) {
        const current = isStringArray(session.metadata?.tags) ? session.metadata.tags : [];
        const remove = new Set(removeTags ?? []);
        tags = [...new Set([...current, ...(addTags ?? [])])].filter((t) => !remove.has(t));
      }

      const metadata: Record<string, unknown> = {};
      if (phase !== undefined) metadata.phase = phase ?? undefined;
      if (tags !== undefined) metadata.tags = tags;
      if (Object.keys(metadata).length > 0) {
        await deps.updateBoardMetadata(sessionId, metadata);
        const rendererUpdate: Record<string, unknown> = {};
        if (phase !== undefined) rendererUpdate.phase = phase;
        if (tags !== undefined) rendererUpdate.tags = tags;
        deps.broadcast(sessionId, rendererUpdate);
      }

      const parts: string[] = [];
      if (phase !== undefined) parts.push(phase ? `phase=${phase}` : 'removed from board');
      if (tags !== undefined) parts.push(tags.length > 0 ? `tags=[${tags.join(', ')}]` : 'tags cleared');
      parts.push(...flagParts);
      results.push({ sessionId, ok: true, title: session.title, detail: parts.join(', ') });
    } catch (error) {
      results.push({ sessionId, ok: false, title: session.title, detail: error instanceof Error ? error.message : String(error) });
    }
  }
  return results;
}

export function formatSessionBoardBatchResults(results: SessionBoardBatchResult[]): string {
  const ok = results.filter((r) => r.ok).length;
  const lines = [`Updated ${ok} of ${results.length} sessions${ok < results.length ? `; ${results.length - ok} failed` : ''}.`];
  for (const r of results) {
    lines.push(`${r.ok ? 'ok' : 'FAILED'} ${r.sessionId}${r.title ? ` "${r.title}"` : ''}: ${r.detail}`);
  }
  return lines.join('\n');
}
