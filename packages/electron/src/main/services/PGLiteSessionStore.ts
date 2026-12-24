import { sessionMetadataMergeSql } from './sessionMetadataMerge';
/**
 * PGLite implementation of SessionStore interface from runtime package
 */

import type { ClaudeInstructionPreferences } from '@nimbalyst/runtime/ai/claudeInstructions';
import { toMillis } from '../utils/timestampUtils';
import { parseJsonObjectColumn } from '../utils/jsonColumn';
import { assertSessionCreation, SESSION_DESCENDANTS_CTE, computeDescendantStats, publishSubtreeArchive, wrapSessionHierarchyWrites, deleteSessionAndLiftChildren, type HierarchyStatement } from './sessionHierarchy';
import {
  OWNER_METADATA_KEY,
  SESSION_OWNER_KEY,
  readSessionOwner,
  stripOwnerControlledMetadata,
} from './extensionSessions/sessionOwnership';
import {
  computeSessionPhaseTransition,
  normalizeSessionPhaseMetadataUpdate,
} from './session/sessionPhaseTransition';

import type {
  SessionStore,
  SessionMeta,
  SessionListOptions,
  SessionSearchOptions,
  CreateSessionPayload,
  UpdateSessionMetadataPayload,
  ChatSession,
  AgentMessage
} from '@nimbalyst/runtime';
import { filterSessionsForPersonalSync } from '@nimbalyst/runtime/sync';
import { readSessionContextUsage } from '@nimbalyst/runtime/ai/sessionContextUsage';

type PGliteLike = {
  query<T = any>(sql: string, params?: any[]): Promise<{ rows: T[] }>;
  runTransaction?(statements: HierarchyStatement[]): Promise<void>;
  searchTranscriptEventSessions?(
    query: string,
    opts?: {
      limit?: number;
      sessionIds?: string[];
      eventType?: 'user_message' | 'assistant_message' | null;
      cutoffDate?: Date | null;
    },
  ): Promise<Array<{ session_id: string; rank: number }>>;
  searchSessionTitles?(
    workspaceId: string,
    query: string,
    opts?: { includeArchived?: boolean },
  ): Promise<Array<{ session_id: string; rank: number }>>;
};

type EnsureReadyFn = () => Promise<void>;

function buildSessionArchiveFilter(includeArchived: boolean, sessionAlias = 's', worktreeAlias = 'w'): string {
  if (includeArchived) {
    return '';
  }

  return `AND (${sessionAlias}.is_archived = FALSE OR ${sessionAlias}.is_archived IS NULL)
          AND (${sessionAlias}.worktree_id IS NULL OR ${worktreeAlias}.is_archived = FALSE OR ${worktreeAlias}.is_archived IS NULL)`;
}

// Shared with other JSON-typed column readers; see ../utils/jsonColumn.ts
// for the metadata-corruption postmortem.
const normalizeJsonObject = parseJsonObjectColumn;

/**
 * The metadata keys the session list reads, projected in SQL. Selecting the
 * whole column moved every session's blob (one row reached 993KB of task
 * history) out of the database worker and through JSON.parse on each list
 * refresh, which grew main to an out-of-memory abort. On SQLite this becomes
 * `json_object(...)`; `->` keeps nested values as JSON on both backends.
 * SQLite's `->` raises on malformed JSON text where the old JS parse yielded
 * `{}`; every writer stores JSON.stringify or SQL JSON-function output.
 */
const SESSION_LIST_METADATA_KEYS = [
  'hasUnread', 'hasPendingPrompt', 'externalSource', 'externalLastActivityAt',
  'phase', 'tags', 'linkedTrackerItemIds', 'tokenUsage', 'userWorkstream',
] as const;
function sessionListMetadataSql(): string {
  return `${buildMetadataProjectionSql('s.metadata', SESSION_LIST_METADATA_KEYS, [`'nestedHasUnread', s.metadata->'metadata'->'hasUnread'`])} AS metadata`;
}
/** Search reads only token usage from metadata. */
function sessionSearchMetadataSql(): string {
  return `${buildMetadataProjectionSql('s.metadata', ['tokenUsage'])} AS metadata`;
}

/** A metadata column SQL can merge into: absent, or a stored JSON object (not a string or array). */
function isStoredJsonObject(value: unknown): boolean {
  if (value == null) return true;
  let parsed = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { return false; }
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
}

/**
 * Parse a TEXT column that's supposed to hold JSON back into the value the
 * runtime expects. Under PGLite (JSONB) reads return parsed values directly,
 * under SQLite (TEXT) reads return raw strings. Without this normalization
 * any caller doing `{ ...session.metadata }` or `session.documentContext.foo`
 * silently iterates the string character by character (metadata) or returns
 * `undefined` for every field access (documentContext / providerConfig /
 * lastDocumentState). The metadata case is especially nasty because the
 * spread output gets re-serialized and written back, growing the row ~9x
 * per cycle until a single session metadata column hits hundreds of MB.
 * See `updateSessionTokenUsage` in SessionManager and the
 * `feedback_local_state_vs_server_state` memory.
 */
function parseJsonColumn(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (value.length === 0) return null;
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value;
}


// Module-level reference for standalone functions
let moduleDb: PGliteLike | null = null;
let moduleEnsureReady: EnsureReadyFn | null = null;

/**
 * Get the database instance for direct queries (e.g., migrations)
 */
export function getDatabase(): PGliteLike | null {
  return moduleDb;
}

// Use AgentMessage from runtime for sync compatibility
type SyncedMessage = AgentMessage;

/**
 * Get all sessions for sync (no workspace filter)
 * Uses the module-level db reference set by createPGLiteSessionStore
 */
/**
 * Metadata keys the personal-sync wire actually consumes:
 * `tutorial` gates eligibility (`filterSessionsForPersonalSync`), `hostDeviceId`
 * is copied onto the index entry (`buildSyncedSessionIndexFields`), and the rest
 * feed the encrypted client metadata (`buildClientMetadataFromRaw`). Everything
 * else in the blob -- transcript summaries, provider scratch state -- is dead
 * weight this query used to carry for every session in the database.
 */
const SYNCED_METADATA_KEYS = [
  'tutorial',
  'hostDeviceId',
  'tokenUsage',
  'phase',
  'tags',
  'draftInput',
  'draftUpdatedAt',
] as const;

/**
 * Projects the consumed keys in SQL, so a session's full metadata blob
 * (transcript summaries, provider scratch state) never crosses the database
 * boundary for every row in the account.
 *
 * One string serves both backends: `dialectTranslator` rewrites
 * `jsonb_build_object` to `json_object`, and `->` is a JSON accessor on both
 * PGLite and SQLite (>= 3.38), preserving nested objects/arrays as JSON rather
 * than re-quoting them as strings.
 *
 * Nulls are stripped in JS afterwards, not here: `jsonb_strip_nulls` has no
 * safe SQLite translation, and an absent key must stay absent -- `draftInput`
 * distinguishes "" (explicit clear) from "not set".
 */
/** `jsonb_build_object` of the named top-level metadata keys; `json_object` on SQLite. */
function buildMetadataProjectionSql(column: string, keys: readonly string[], extraPairs: readonly string[] = []): string {
  const pairs = [...keys.map((key) => `'${key}', ${column}->'${key}'`), ...extraPairs].join(', ');
  return `jsonb_build_object(${pairs})`;
}

export function buildSyncedMetadataProjectionSql(column: string): string {
  return buildMetadataProjectionSql(column, SYNCED_METADATA_KEYS);
}

function projectSyncedMetadata(metadata: Record<string, any> | undefined): Record<string, any> | undefined {
  if (!metadata) return metadata;
  const projected: Record<string, any> = {};
  for (const key of SYNCED_METADATA_KEYS) {
    const value = metadata[key];
    // SQL always emits every key; a key the row never had comes back null and
    // must not become a present-but-null field on the wire.
    if (value !== undefined && value !== null) projected[key] = value;
  }
  return projected;
}

export interface AllSessionsForSyncOptions {
  /**
   * Called once per DISTINCT local workspace path, not once per session. The
   * caller owns worktree-to-project resolution (`resolveProjectPath`), which
   * touches the disk; keeping it out here also keeps this module dialect- and
   * filesystem-independent. Omit to load every project.
   */
  isProjectEnabled?: (workspaceId: string) => boolean;
}

/**
 * Distinct workspace paths with a session updated at or after `sinceMs`. Used
 * to bound "all projects" sync work (project config publish and transcript
 * backfill holds) to projects with activity inside the session index window,
 * rather than every path this computer has ever opened.
 */
export async function getRecentSessionWorkspaceIds(sinceMs: number): Promise<string[]> {
  if (!moduleDb) {
    throw new Error('Session store not initialized');
  }
  if (moduleEnsureReady) {
    await moduleEnsureReady();
  }
  // No DISTINCT in SQL: with it SQLite plans a scan of the workspace index
  // instead of a range on idx_ai_sessions_updated. One short row per recent
  // session, de-duplicated here.
  const { rows } = await moduleDb.query<any>(
    `SELECT workspace_id FROM ai_sessions WHERE updated_at >= $1`,
    [new Date(sinceMs)]
  );
  return [...new Set(rows.map((row: any) => row.workspace_id as string | null).filter((id: string | null): id is string => !!id))];
}

export async function getAllSessionsForSync(
  includeMessages = false,
  options?: AllSessionsForSyncOptions,
): Promise<Array<{
  id: string;
  title: string;
  provider: string;
  model?: string;
  mode?: string;
  sessionType?: string;
  parentSessionId?: string;
  agentRole?: string;
  createdBySessionId?: string | null;
  worktreeId?: string;
  isArchived?: boolean;
  isPinned?: boolean;
  branchedFromSessionId?: string;
  branchPointMessageId?: number;
  branchedAt?: number;
  workspaceId?: string;
  workspacePath?: string;
  messageCount: number;
  /** False: this query deliberately does not count messages -- see the mapper. */
  messageCountKnown?: boolean;
  updatedAt: number;
  createdAt: number;
  metadata?: Record<string, any>;
  messages?: SyncedMessage[];
}>> {
  // Log stack trace to identify callers
  // const stack = new Error().stack?.split('\n').slice(1, 5).join('\n') || 'no stack';
  // console.log('[PGLiteSessionStore] getAllSessionsForSync called from:\n' + stack);

  const startTime = performance.now();
  if (!moduleDb) {
    throw new Error('Session store not initialized');
  }
  if (moduleEnsureReady) {
    await moduleEnsureReady();
  }
  const ensureTime = performance.now() - startTime;

  // Resolve the enabled-project filter against the DISTINCT workspace paths
  // first, so the session scan below never materializes rows the caller is
  // going to discard. `IN (...)` with expanded placeholders works on both
  // PGLite and SQLite; `= ANY($1)` would be Postgres-only.
  let projectFilterSql = '';
  let projectFilterParams: string[] = [];
  if (options?.isProjectEnabled) {
    const { rows: projectRows } = await moduleDb.query<any>(
      `SELECT DISTINCT workspace_id FROM ai_sessions WHERE workspace_id IS NOT NULL`
    );
    projectFilterParams = projectRows
      .map((row: any) => row.workspace_id as string)
      .filter((workspaceId: string) => options.isProjectEnabled!(workspaceId));
    if (projectFilterParams.length === 0) {
      // No enabled project has any local session. Scanning would return rows
      // that are all filtered out anyway.
      return [];
    }
    const placeholders = projectFilterParams.map((_, i) => `$${i + 1}`).join(', ');
    projectFilterSql = `WHERE s.workspace_id IN (${placeholders})`;
  }

  const queryStart = performance.now();
  // The COUNT(m.id) projection used to live here, but the mapper below hardcodes
  // messageCount: 0, so the LEFT JOIN + GROUP BY produced ~2.4s of wasted work
  // on databases with ~1k sessions. Stripped down to an indexed SELECT.
  // s.draft_input is deliberately absent: the mapper drops it (drafts sync on
  // change, not in bulk), so selecting it only widened every row. s.metadata is
  // projected down to the keys the sync wire reads, in SQL, for the same reason.
  const { rows } = await moduleDb.query<any>(
    `SELECT s.id, s.provider, s.model, s.mode, s.session_type, s.parent_session_id, s.agent_role, s.created_by_session_id, s.title, s.workspace_id,
            s.worktree_id, s.is_archived, s.is_pinned, s.branched_from_session_id, s.branch_point_message_id, s.branched_at,
            s.created_at, s.updated_at, ${buildSyncedMetadataProjectionSql('s.metadata')} AS metadata
     FROM ai_sessions s
     ${projectFilterSql}
     ORDER BY s.updated_at DESC`,
    projectFilterParams.length > 0 ? projectFilterParams : undefined
  );
  const queryTime = performance.now() - queryStart;

  // Filter out sessions without workspace_id - they are legacy data that cannot be routed correctly
  // Do NOT fall back to 'default' as that masks the real issue (missing workspace tracking)
  const validRows = rows.filter((row: any) => {
    if (!row.workspace_id) {
      console.warn(`[PGLiteSessionStore] Skipping session ${row.id} - missing workspace_id (legacy data)`);
      return false;
    }
    return true;
  });

  const sessions = filterSessionsForPersonalSync(validRows.map((row: any) => {
    return {
      id: row.id,
      title: row.title || 'Untitled',
      provider: row.provider || 'unknown',
      model: row.model,
      mode: row.mode,
      sessionType: row.session_type || 'session',
      parentSessionId: row.parent_session_id ?? null,
      agentRole: row.agent_role || 'standard',
      createdBySessionId: row.created_by_session_id ?? null,
      worktreeId: row.worktree_id || undefined,
      isArchived: !!row.is_archived,
      isPinned: !!row.is_pinned,
      branchedFromSessionId: row.branched_from_session_id || undefined,
      branchPointMessageId: row.branch_point_message_id || undefined,
      branchedAt: toMillis(row.branched_at) ?? undefined,
      // workspace_id is required - we filtered out sessions without it above
      workspaceId: row.workspace_id,
      workspacePath: row.workspace_id, // workspace_id is the path in this system
      // NOTE: Do NOT include draftInput in bulk sync - it should only sync when actually changed
      // Including it here causes spurious metadata_updated events for all sessions on startup
      //
      // No COUNT join here: it cost seconds on a large database. The zero is a
      // placeholder, and `messageCountKnown: false` is what stops the sync
      // producer from publishing it over the server's real count.
      messageCount: 0,
      messageCountKnown: false,
      updatedAt: toMillis(row.updated_at)!,
      createdAt: toMillis(row.created_at)!,
      // Sync clients (mobile, peer devices) expect a parsed object here.
      // See `parseJsonColumn` for the SQLite/PGLite shape difference; the
      // projection then keeps only what the wire reads.
      metadata: projectSyncedMetadata(normalizeJsonObject(row.metadata)),
      messages: undefined as SyncedMessage[] | undefined,
    };
  }));

  // Optionally fetch messages for each session (include hidden - mobile filters client-side)
  if (includeMessages) {
    for (const session of sessions) {
      const { rows: msgRows } = await moduleDb.query<any>(
        `SELECT id, session_id, created_at, source, direction, content, metadata, hidden
         FROM ai_agent_messages
         WHERE session_id = $1
         ORDER BY created_at ASC`,
        [session.id]
      );
      session.messages = msgRows.map((m: any): AgentMessage => ({
        id: m.id,
        sessionId: m.session_id,
        createdAt: m.created_at instanceof Date ? m.created_at : new Date(toMillis(m.created_at)!),
        source: m.source,
        direction: m.direction,
        content: m.content,
        metadata: m.metadata,
        hidden: m.hidden ?? false,
      }));
    }
  }

  // const totalTime = performance.now() - startTime;
  // console.log(`[PGLiteSessionStore] getAllSessionsForSync() - ensureReady: ${ensureTime.toFixed(1)}ms, query: ${queryTime.toFixed(1)}ms, total: ${totalTime.toFixed(1)}ms, rows: ${rows.length}`);
  return sessions;
}

/**
 * Get messages for a session created after a given timestamp.
 * Used for delta sync - only fetch messages newer than the server's last sync.
 *
 * @param sessionId The session ID
 * @param sinceTimestamp Epoch milliseconds - only return messages created AFTER this time (0 = all)
 */
export async function getSessionMessagesForSync(
  sessionId: string,
  sinceTimestamp: number = 0
): Promise<SyncedMessage[]> {
  if (!moduleDb) {
    throw new Error('Session store not initialized');
  }
  if (moduleEnsureReady) {
    await moduleEnsureReady();
  }

  // Convert milliseconds to Date for PostgreSQL comparison
  const sinceDate = new Date(sinceTimestamp);

  const { rows: msgRows } = await moduleDb.query<any>(
    `SELECT id, session_id, created_at, source, direction, content, metadata, hidden
     FROM ai_agent_messages
     WHERE session_id = $1 AND created_at > $2
     ORDER BY created_at ASC`,
    [sessionId, sinceDate]
  );

  return msgRows.map((m: any): AgentMessage => ({
    id: m.id,
    sessionId: m.session_id,
    createdAt: m.created_at instanceof Date ? m.created_at : new Date(toMillis(m.created_at)!),
    source: m.source,
    direction: m.direction,
    content: m.content,
    metadata: m.metadata,
    hidden: m.hidden ?? false,
  }));
}

/**
 * Batch-fetch messages for multiple sessions, each with its own sinceTimestamp.
 * Replaces the N+1 pattern of calling getSessionMessagesForSync() per session.
 * Returns a Map from sessionId -> messages.
 */
export async function getSessionMessagesForSyncBatch(
  requests: Array<{ sessionId: string; sinceTimestamp: number }>
): Promise<Map<string, SyncedMessage[]>> {
  const result = new Map<string, SyncedMessage[]>();
  if (requests.length === 0) return result;

  if (!moduleDb) {
    throw new Error('Session store not initialized');
  }
  if (moduleEnsureReady) {
    await moduleEnsureReady();
  }

  // Use the earliest sinceTimestamp across all requests as a lower bound,
  // then filter per-session in JS. This avoids building a complex SQL query
  // with per-session timestamps, while still doing only ONE database query.
  const earliestSince = Math.min(...requests.map(r => r.sinceTimestamp));
  const sinceDate = new Date(earliestSince);

  const sessionIds = requests.map(r => r.sessionId);
  const placeholders = sessionIds.map((_, i) => `$${i + 2}`).join(', ');

  const { rows: msgRows } = await moduleDb.query<any>(
    `SELECT id, session_id, created_at, source, direction, content, metadata, hidden
     FROM ai_agent_messages
     WHERE session_id IN (${placeholders}) AND created_at > $1
     ORDER BY created_at ASC, id ASC`,
    [sinceDate, ...sessionIds]
  );

  // Build a per-session sinceTimestamp lookup for JS-side filtering
  const sinceMap = new Map<string, number>();
  for (const req of requests) {
    sinceMap.set(req.sessionId, req.sinceTimestamp);
    result.set(req.sessionId, []);
  }

  for (const m of msgRows) {
    const sessionSince = sinceMap.get(m.session_id) ?? 0;
    const createdAt = m.created_at instanceof Date ? m.created_at : new Date(toMillis(m.created_at)!);
    // Filter: only include messages newer than this session's sinceTimestamp
    if (createdAt.getTime() > sessionSince) {
      const arr = result.get(m.session_id);
      if (arr) {
        arr.push({
          id: m.id,
          sessionId: m.session_id,
          createdAt,
          source: m.source,
          direction: m.direction,
          content: m.content,
          metadata: m.metadata,
          hidden: m.hidden ?? false,
        });
      }
    }
  }

  return result;
}

/** Provider variants use the same on-disk resume identity. */
export function providerSessionAliases(provider: string): [string, string] {
  if (provider === 'claude-code' || provider === 'claude-code-cli') return ['claude-code', 'claude-code-cli'];
  if (provider === 'openai-codex' || provider === 'openai-codex-acp') return ['openai-codex', 'openai-codex-acp'];
  return [provider, provider];
}

/** Resolve only within the provider and workspace; never guess between resume handles. */
export async function resolveProviderSessionId(
  db: PGliteLike,
  provider: string,
  providerSessionId: string,
  workspaceId: string,
  sourceWorkspacePath = workspaceId,
): Promise<string | null> {
  const [canonicalProvider, alias] = providerSessionAliases(provider);
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM ai_sessions
     WHERE provider IN ($1, $4) AND provider_session_id = $2 AND workspace_id IN ($3, $5)
     UNION ALL
     SELECT id FROM ai_sessions
     WHERE id = $2 AND provider IN ($1, $4) AND workspace_id IN ($3, $5) AND provider_session_id IS NULL
     LIMIT 2`,
    [canonicalProvider, providerSessionId, workspaceId, alias, sourceWorkspacePath],
  );
  if (rows.length > 1) throw new Error('Ambiguous external provider session identity');
  return rows[0]?.id ?? null;
}

export function createPGLiteSessionStore(
  db: PGliteLike,
  ensureDbReady?: EnsureReadyFn,
  readClaudePreferences?: () => ClaudeInstructionPreferences,
): SessionStore {
  // Store db reference for module-level functions
  moduleDb = db;
  moduleEnsureReady = ensureDbReady ?? null;
  const ensureReady = async () => {
    if (ensureDbReady) {
      await ensureDbReady();
    }
  };

  const store: SessionStore = {
    async ensureReady(): Promise<void> {
      await ensureReady();
    },

    async create(payload: CreateSessionPayload): Promise<void> {
      await ensureReady();
      const now = Date.now();
      const createdAtMs = payload.createdAt ?? now;
      const updatedAtMs = payload.updatedAt ?? now;

      // Convert epoch milliseconds to Date objects
      // TIMESTAMPTZ columns handle Date objects correctly
      const createdAt = new Date(createdAtMs);
      const updatedAt = new Date(updatedAtMs);

      const branchedAt = payload.branchedAt ? new Date(payload.branchedAt) : null;

      // The insert below upserts. Re-creating an existing extension-owned row
      // (e.g. a renderer re-issuing sessions:create) must not wipe its owner or
      // the owner's bag: ownership is immutable once assigned.
      let createMetadata: Record<string, unknown> = payload.metadata ?? {};
      const { rows: existingRows } = await db.query<{ metadata: unknown; workspace_id?: string }>(
        `SELECT metadata, workspace_id FROM ai_sessions WHERE id = $1`,
        [payload.id],
      );
      const createdBySessionId = await assertSessionCreation(db, payload, existingRows[0]);
      const existingMetadata = existingRows[0] ? normalizeJsonObject(existingRows[0].metadata) : null;
      // A retried create must reuse the original choice, including the implicit default on older rows.
      // Keep unsent custom text from a disabled preference out of the session.
      createMetadata = { ...createMetadata };
      delete createMetadata.claudeInstructionPreferences;
      if (existingMetadata) {
        if (existingMetadata.claudeInstructionPreferences) {
          createMetadata.claudeInstructionPreferences = existingMetadata.claudeInstructionPreferences;
        }
      } else if (payload.agentRole !== 'meta-agent' && readClaudePreferences) {
        // Empty chats can switch agents before their first send, even when created with another provider.
        const preferences = readClaudePreferences();
        const snapshot: ClaudeInstructionPreferences = {};
        for (const provider of ['claude-code', 'claude-code-cli'] as const) {
          const preference = preferences[provider];
          if (preference && (!preference.enabled || preference.customText !== undefined)) {
            snapshot[provider] = preference.enabled ? preference : { enabled: false };
          }
        }
        if (Object.keys(snapshot).length) createMetadata.claudeInstructionPreferences = snapshot;
      }
      if (existingMetadata && readSessionOwner(existingMetadata)) {
        createMetadata = {
          ...stripOwnerControlledMetadata(createMetadata),
          [SESSION_OWNER_KEY]: existingMetadata[SESSION_OWNER_KEY],
          [OWNER_METADATA_KEY]: existingMetadata[OWNER_METADATA_KEY] ?? {},
        };
      }

      await db.query(
        `INSERT INTO ai_sessions (
          id, workspace_id, file_path, worktree_id, parent_session_id, provider, model, title, session_type, mode,
          agent_role, created_by_session_id,
          document_context, provider_config, provider_session_id, draft_input, metadata,
          has_been_named, created_at, updated_at,
          branched_from_session_id, branch_point_message_id, branched_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
          $11, $12,
          $13, $14, $15, $16, $17,
          $18, $19, $20,
          $21, $22, $23
        )
        ON CONFLICT (id) DO UPDATE SET
          workspace_id = EXCLUDED.workspace_id,
          file_path = EXCLUDED.file_path,
          worktree_id = EXCLUDED.worktree_id,
          parent_session_id = EXCLUDED.parent_session_id,
          provider = EXCLUDED.provider,
          model = EXCLUDED.model,
          title = EXCLUDED.title,
          session_type = EXCLUDED.session_type,
          mode = EXCLUDED.mode,
          agent_role = EXCLUDED.agent_role,
          created_by_session_id = EXCLUDED.created_by_session_id,
          document_context = EXCLUDED.document_context,
          provider_config = EXCLUDED.provider_config,
          provider_session_id = EXCLUDED.provider_session_id,
          draft_input = EXCLUDED.draft_input,
          metadata = EXCLUDED.metadata,
          has_been_named = EXCLUDED.has_been_named,
          updated_at = EXCLUDED.updated_at,
          branched_from_session_id = EXCLUDED.branched_from_session_id,
          branch_point_message_id = EXCLUDED.branch_point_message_id,
          branched_at = EXCLUDED.branched_at
      `,
        [
          payload.id,
          payload.workspaceId,
          payload.filePath ?? null,
          payload.worktreeId ?? null,
          payload.parentSessionId ?? null,  // Parent session ID for hierarchical workstreams
          payload.provider,
          payload.model ?? null,
          payload.title ?? 'New conversation',
          payload.sessionType ?? 'session',
          payload.mode ?? 'agent',
          payload.agentRole ?? 'standard',
          createdBySessionId,
          payload.documentContext ?? null,
          payload.providerConfig ?? null,
          payload.providerSessionId ?? null,
          null,
          createMetadata,
          payload.hasBeenNamed ?? false,
          createdAt,
          updatedAt,
          payload.branchedFromSessionId ?? null,  // Branch tracking - separate from parent
          payload.branchPointMessageId ?? null,
          branchedAt,
        ]
      );

      // TODO: Debug logging - uncomment if needed
      // console.log('[PGLiteSessionStore] Session created successfully in database');
    },


    async updateMetadata(sessionId: string, metadata: UpdateSessionMetadataPayload): Promise<void> {
      await ensureReady();
      const updates: string[] = [];
      const values: any[] = [sessionId];

      const pushUpdate = (clause: string, value: any) => {
        updates.push(`${clause} $${values.length + 1}`);
        values.push(value);
      };

      if (metadata.provider !== undefined) pushUpdate('provider =', metadata.provider);
      if (metadata.model !== undefined) pushUpdate('model =', metadata.model);
      if (metadata.title !== undefined) pushUpdate('title =', metadata.title ?? 'New conversation');
      if (metadata.sessionType !== undefined) pushUpdate('session_type =', metadata.sessionType);
      if (metadata.mode !== undefined) pushUpdate('mode =', metadata.mode);
      if (metadata.agentRole !== undefined) pushUpdate('agent_role =', metadata.agentRole);
      if (metadata.createdBySessionId !== undefined) pushUpdate('created_by_session_id =', metadata.createdBySessionId ?? null);
      if (metadata.worktreeId !== undefined) pushUpdate('worktree_id =', metadata.worktreeId ?? null);
      if (metadata.workspaceId !== undefined) pushUpdate('workspace_id =', metadata.workspaceId);
      if (metadata.filePath !== undefined) pushUpdate('file_path =', metadata.filePath ?? null);
      if (metadata.providerConfig !== undefined) pushUpdate('provider_config =', metadata.providerConfig ?? null);
      if (metadata.providerSessionId !== undefined) pushUpdate('provider_session_id =', metadata.providerSessionId ?? null);
      if (metadata.documentContext !== undefined) pushUpdate('document_context =', metadata.documentContext ?? null);
      if (metadata.draftInput !== undefined) pushUpdate('draft_input =', metadata.draftInput ?? null);
      // NOTE: tokenUsage removed - it's derived from ai_agent_messages /context responses
      // NOTE: queuedPrompts removed - now uses separate queued_prompts table for atomic operations
      // Handle metadata field (the JSON blob) - do a shallow merge.
      //
      // Defense-in-depth: refuse any payload that isn't a plain object.
      // A caller passing a string here (e.g. a SQLite read that returned
      // the raw JSON text and got threaded back into update unchanged)
      // would otherwise spread to char-by-char numeric keys, get JSON-
      // stringified, written back, and re-corrupted on the next read.
      // We saw a single session's metadata column grow to 216 MB this
      // way before catching it. Drop the update on the floor and log
      // loudly so the upstream caller surfaces in main.log instead of
      // silently amplifying corruption.
      if (metadata.metadata !== undefined) {
        // Owner keys are assigned at creation and edited only by the owning
        // extension's broker; drop them from every ordinary write. Non-objects
        // pass through untouched to be refused below.
        const raw = metadata.metadata as unknown;
        const incoming =
          raw && typeof raw === 'object' && !Array.isArray(raw)
            ? stripOwnerControlledMetadata(raw as Record<string, unknown>)
            : metadata.metadata;
        if (
          incoming === null ||
          typeof incoming !== 'object' ||
          Array.isArray(incoming)
        ) {
          console.warn(
            `[PGLiteSessionStore] updateMetadata refused non-object metadata for session ${sessionId}: type=${typeof incoming}, isArray=${Array.isArray(incoming)}`,
          );
        } else {
          const normalizedIncoming = normalizeSessionPhaseMetadataUpdate(incoming);
          const { rows } = await db.query<{ metadata: unknown }>(
            `SELECT metadata FROM ai_sessions WHERE id = $1`,
            [sessionId],
          );
          const existingMetadata = normalizeJsonObject(rows[0]?.metadata);
          // Only the incoming keys are written, merged in SQL. Writing back the whole
          // blob read above let two overlapping updates each drop the other's keys: a
          // question's `hasPendingPrompt` vanished when a token-usage write raced it.
          const patch: Record<string, any> = { ...normalizedIncoming };
          delete patch.claudeInstructionPreferences;
          // Record workflow-phase transitions into metadata.activity[] so the
          // session's lifecycle history is self-contained and renderable on the
          // project-graph timeline (see session/sessionPhaseTransition.ts). This
          // is the single chokepoint for every phase change -- the
          // update_session_meta MCP tool and the kanban UI both land here. Only
          // the workflow `phase` is tracked; operational status flips too often
          // for the bounded log.
          const incomingPhase = normalizedIncoming.phase;
          if (typeof incomingPhase === 'string') {
            const transition = computeSessionPhaseTransition(
              existingMetadata as Record<string, any>,
              incomingPhase,
              null,
              Date.now(),
            );
            if (transition.changed) patch.activity = transition.metadata.activity;
          }
          if (isStoredJsonObject(rows[0]?.metadata)) {
            updates.push(`metadata = ${sessionMetadataMergeSql("COALESCE(metadata, '{}'::jsonb)", values.length + 1, patch)}`);
            values.push(JSON.stringify(patch));
          } else {
            // A malformed column cannot be merged into; replace it with the repaired object.
            updates.push(`metadata = $${values.length + 1}`);
            values.push(JSON.stringify({ ...existingMetadata, ...patch }));
          }
        }
      }
      if ((metadata as any).hasBeenNamed !== undefined) pushUpdate('has_been_named =', (metadata as any).hasBeenNamed);
      if (metadata.isArchived !== undefined) pushUpdate('is_archived =', metadata.isArchived);
      if ((metadata as any).isPinned !== undefined) pushUpdate('is_pinned =', (metadata as any).isPinned);
      if (metadata.parentSessionId !== undefined) pushUpdate('parent_session_id =', metadata.parentSessionId);
      if (metadata.lastDocumentState !== undefined) pushUpdate('last_document_state =', metadata.lastDocumentState);
      // Canonical transcript transform status columns
      if (metadata.canonicalTransformVersion !== undefined) pushUpdate('canonical_transform_version =', metadata.canonicalTransformVersion);
      if (metadata.canonicalTransformStatus !== undefined) pushUpdate('canonical_transform_status =', metadata.canonicalTransformStatus);
      if (metadata.canonicalLastTransformedAt !== undefined) pushUpdate('canonical_last_transformed_at =', metadata.canonicalLastTransformedAt);
      if (metadata.canonicalLastRawMessageId !== undefined) pushUpdate('canonical_last_raw_message_id =', metadata.canonicalLastRawMessageId);

      // NOTE: We intentionally do NOT update updated_at here. The updated_at timestamp
      // should only change when messages are added (via PGLiteAgentMessagesStore.create),
      // so that session history sorting accurately reflects the last message time.
      if (!updates.length) {
        // Nothing to update - no-op
        return;
      }

      if (metadata.hierarchySync && !metadata.hierarchySync.isCurrent()) throw new Error('Superseded hierarchy update');
      const setClause = updates.join(', ');
      if (metadata.isArchived !== undefined) {
        const { rows: subtree } = await db.query<{ id: string }>(`${SESSION_DESCENDANTS_CTE} SELECT id FROM session_subtree`, [sessionId]);
        const statements = [
          { sql: `UPDATE ai_sessions SET ${setClause} WHERE id=$1`, params: values },
          { sql: `${SESSION_DESCENDANTS_CTE} UPDATE ai_sessions SET is_archived=$2 WHERE id IN (SELECT id FROM session_subtree)`, params: [sessionId, metadata.isArchived] },
        ];
        if (db.runTransaction) await db.runTransaction(statements);
        else for (const statement of statements) await db.query(statement.sql, statement.params);
        await publishSubtreeArchive(subtree.map(row => row.id), metadata.isArchived);
      } else {
        await db.query(`UPDATE ai_sessions SET ${setClause} WHERE id=$1`, values);
      }
    },

    async findByProviderSessionId(provider: string, providerSessionId: string, workspaceId: string): Promise<ChatSession | null> {
      await ensureReady();
      const id = await resolveProviderSessionId(db, provider, providerSessionId, workspaceId);
      return id ? this.get(id) : null;
    },

    async get(sessionId: string): Promise<ChatSession | null> {
      await ensureReady();
      const { rows } = await db.query<any>(
        `SELECT s.*,
         EXTRACT(EPOCH FROM s.last_read_timestamp) * 1000 AS last_read_ms,
         w.path AS worktree_path,
         w.workspace_id AS worktree_project_path,
         branched_from.provider_session_id AS branched_from_provider_session_id
         FROM ai_sessions s
         LEFT JOIN worktrees w ON s.worktree_id = w.id
         LEFT JOIN ai_sessions branched_from ON s.branched_from_session_id = branched_from.id
         WHERE s.id=$1 LIMIT 1`,
        [sessionId]
      );
      const row = rows[0];
      if (!row) return null;

      // NOTE: tokenUsage is no longer stored in ai_sessions
      // It's derived from ai_agent_messages /context responses when loading sessions
      // Parse JSON columns at the boundary so downstream callers (e.g.
      // SessionManager.updateSessionTokenUsage) can safely spread them.
      // See `parseJsonColumn` for the SQLite-vs-PGLite read-shape mismatch.
      const metadata = normalizeJsonObject(row.metadata);

      return {
        id: row.id,
        provider: row.provider,
        model: row.model ?? undefined,
        sessionType: row.session_type ?? undefined,
        mode: row.mode ?? undefined,
        agentRole: row.agent_role ?? 'standard',
        title: row.title ?? undefined,
        draftInput: row.draft_input ?? undefined,
        messages: [], // Messages are now stored in ai_agent_messages table
        workspacePath: row.workspace_id,
        worktreeId: row.worktree_id ?? undefined,
        worktreePath: row.worktree_path ?? undefined,
        worktreeProjectPath: row.worktree_project_path ?? undefined,
        parentSessionId: row.parent_session_id ?? null,  // Hierarchical workstream support
        createdBySessionId: row.created_by_session_id ?? null,
        createdAt: toMillis(row.created_at)!,
        updatedAt: toMillis(row.updated_at)!,
        metadata,
        documentContext: parseJsonColumn(row.document_context) ?? undefined,
        providerConfig: parseJsonColumn(row.provider_config) ?? undefined,
        providerSessionId: row.provider_session_id ?? undefined,
        lastReadMessageTimestamp: row.last_read_ms ? Number(row.last_read_ms) : undefined,
        hasBeenNamed: !!row.has_been_named,
        isArchived: !!row.is_archived,
        isPinned: !!row.is_pinned,
        // Branch tracking fields - SEPARATE from hierarchical parentSessionId
        branchedFromSessionId: row.branched_from_session_id ?? undefined,
        branchPointMessageId: row.branch_point_message_id ? parseInt(row.branch_point_message_id) : undefined,
        branchedAt: toMillis(row.branched_at) ?? undefined,
        branchedFromProviderSessionId: row.branched_from_provider_session_id ?? undefined,
        // Document context service state for transition detection
        lastDocumentState:
          (parseJsonColumn(row.last_document_state) as
            | { filePath: string; contentHash: string }
            | undefined) ?? undefined,
      } satisfies ChatSession;
    },

    async getMany(sessionIds: string[]): Promise<ChatSession[]> {
      if (sessionIds.length === 0) return [];
      await ensureReady();

      // Use ANY($1::text[]) for batch query - much more efficient than N individual queries
      const { rows } = await db.query<any>(
        `SELECT s.*,
         EXTRACT(EPOCH FROM s.last_read_timestamp) * 1000 AS last_read_ms,
         w.path AS worktree_path,
         w.workspace_id AS worktree_project_path,
         branched_from.provider_session_id AS branched_from_provider_session_id
         FROM ai_sessions s
         LEFT JOIN worktrees w ON s.worktree_id = w.id
         LEFT JOIN ai_sessions branched_from ON s.branched_from_session_id = branched_from.id
         WHERE s.id = ANY($1::text[])`,
        [sessionIds]
      );

      return rows.map((row: any) => {
        // Parse JSON columns at the boundary -- see `parseJsonColumn`.
        const metadata = normalizeJsonObject(row.metadata);
        return {
          id: row.id,
          provider: row.provider,
          model: row.model ?? undefined,
          sessionType: row.session_type ?? undefined,
          mode: row.mode ?? undefined,
          agentRole: row.agent_role ?? 'standard',
          title: row.title ?? undefined,
          draftInput: row.draft_input ?? undefined,
          messages: [],
          workspacePath: row.workspace_id,
          worktreeId: row.worktree_id ?? undefined,
          worktreePath: row.worktree_path ?? undefined,
          worktreeProjectPath: row.worktree_project_path ?? undefined,
          parentSessionId: row.parent_session_id ?? null,
          createdBySessionId: row.created_by_session_id ?? null,
          createdAt: toMillis(row.created_at)!,
          updatedAt: toMillis(row.updated_at)!,
          metadata,
          documentContext: parseJsonColumn(row.document_context) ?? undefined,
          providerConfig: parseJsonColumn(row.provider_config) ?? undefined,
          providerSessionId: row.provider_session_id ?? undefined,
          lastReadMessageTimestamp: row.last_read_ms ? Number(row.last_read_ms) : undefined,
          hasBeenNamed: !!row.has_been_named,
          isArchived: !!row.is_archived,
          isPinned: !!row.is_pinned,
          branchedFromSessionId: row.branched_from_session_id ?? undefined,
          branchPointMessageId: row.branch_point_message_id ? parseInt(row.branch_point_message_id) : undefined,
          branchedAt: toMillis(row.branched_at) ?? undefined,
          branchedFromProviderSessionId: row.branched_from_provider_session_id ?? undefined,
        } satisfies ChatSession;
      });
    },

    async list(workspaceId: string, options?: SessionListOptions): Promise<SessionMeta[]> {
      const startTime = performance.now();
      await ensureReady();
      const ensureTime = performance.now() - startTime;
      const includeArchived = options?.includeArchived ?? false;
      const archiveFilter = buildSessionArchiveFilter(includeArchived);

      const queryStart = performance.now();
      // Direct counts in SQL; recursive counts and subtree activity in JS (see
      // computeDescendantStats). Message counts load lazily to keep the history
      // query off the raw log.
      const { rows } = await db.query<any>(
        `SELECT s.id, s.provider, s.model, s.session_type, s.mode, s.agent_role, s.created_by_session_id, s.title, s.workspace_id,
                s.worktree_id, s.parent_session_id, s.created_at, s.updated_at, s.is_archived, s.is_pinned,
                s.branched_from_session_id, s.branch_point_message_id, s.branched_at, ${sessionListMetadataSql()},
                COALESCE(child_stats.child_count, 0) as child_count
         FROM ai_sessions s
         LEFT JOIN worktrees w ON s.worktree_id = w.id
         LEFT JOIN (
           SELECT parent_session_id, COUNT(*) AS child_count
           FROM ai_sessions
           WHERE parent_session_id IS NOT NULL
             AND workspace_id = $1
           GROUP BY parent_session_id
         ) child_stats ON child_stats.parent_session_id = s.id
         WHERE s.workspace_id=$1 ${archiveFilter}`,
        [workspaceId]
      );
      // Archived descendants still count toward their ancestors.
      const { rows: graph } = await db.query<any>(
        'SELECT id, parent_session_id, updated_at FROM ai_sessions WHERE workspace_id = $1',
        [workspaceId]
      );
      const descendants = computeDescendantStats(graph.map(row => ({ id: row.id, parentId: row.parent_session_id, updatedAt: toMillis(row.updated_at) ?? 0 })));
      const queryTime = performance.now() - queryStart;
      const totalTime = performance.now() - startTime;
      // console.log(`[PGLiteSessionStore] list() - ensureReady: ${ensureTime.toFixed(1)}ms, query: ${queryTime.toFixed(1)}ms, total: ${totalTime.toFixed(1)}ms, rows: ${rows.length}`);
      const sessions = rows.map(row => {
        const createdAt = toMillis(row.created_at)!;
        // For workstream parents, use the effective timestamp that includes child activity
        const updatedAt = Math.max(toMillis(row.updated_at)!, descendants.get(row.id)?.maxUpdatedAt ?? 0);
        const branchedAt = toMillis(row.branched_at) ?? undefined;
        const childCount = parseInt(row.child_count) || 0;
        // SQLite returns JSON text; PGLite returns a parsed object.
        const metadata = normalizeJsonObject(row.metadata);
        return {
          id: row.id,
          provider: row.provider,
          model: row.model ?? undefined,
          sessionType: row.session_type || 'session',
          mode: row.mode ?? undefined,
          agentRole: row.agent_role ?? 'standard',
          title: row.title || 'Untitled Session',
          workspaceId: row.workspace_id,
          worktreeId: row.worktree_id ?? null,
          parentSessionId: row.parent_session_id ?? null,
          createdBySessionId: row.created_by_session_id ?? null,
          childCount,
          descendantCount: descendants.get(row.id)?.count ?? 0,
          uncommittedCount: 0,
          createdAt,
          updatedAt,
          messageCount: 0,  // Not computed in list query for performance - loaded lazily if needed
          isArchived: !!row.is_archived,
          isPinned: !!row.is_pinned,
          // Branch tracking - SEPARATE from hierarchical parentSessionId
          branchedFromSessionId: row.branched_from_session_id ?? undefined,
          branchPointMessageId: row.branch_point_message_id ? parseInt(row.branch_point_message_id) : undefined,
          branchedAt,
          hasUnread: metadata.nestedHasUnread ?? metadata.hasUnread ?? false,
          // Authoritative pending-interactive-prompt bit. Written by
          // setSessionPendingPrompt() on every prompt open/resolve so the
          // sidebar indicator survives renderer reloads and reaches mobile.
          // Replaces the legacy `metadata.pendingAskUserQuestion` flag,
          // which nothing was writing.
          hasPendingInteractivePrompt: !!metadata.hasPendingPrompt,
          externalSource: metadata.externalSource === 'claude-code' || metadata.externalSource === 'openai-codex'
            ? metadata.externalSource : undefined,
          externalLastActivityAt: typeof metadata.externalLastActivityAt === 'number' && Number.isFinite(metadata.externalLastActivityAt)
            ? metadata.externalLastActivityAt : undefined,
          ...(metadata.userWorkstream === true && { userWorkstream: true }),
          // Kanban board phase and tags from metadata JSONB
          phase: metadata.phase ?? undefined,
          tags: Array.isArray(metadata.tags) ? metadata.tags : undefined,
          // Linked tracker item IDs from metadata JSONB
          linkedTrackerItemIds: Array.isArray(metadata.linkedTrackerItemIds) ? metadata.linkedTrackerItemIds : undefined,
          contextUsage: readSessionContextUsage(metadata.tokenUsage),
        } satisfies SessionMeta & { hasPendingInteractivePrompt?: boolean; phase?: string; tags?: string[]; linkedTrackerItemIds?: string[] };
      });
      return sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    },

    async search(workspaceId: string, query: string, options?: SessionSearchOptions): Promise<SessionMeta[]> {
      await ensureReady();

      // If query is empty, return all sessions (same as list)
      if (!query || query.trim().length === 0) {
        return this.list(workspaceId, options);
      }

      const includeArchived = options?.includeArchived ?? false;
      const archiveFilter = buildSessionArchiveFilter(includeArchived);

      // Default to 30 days to reduce database load
      const timeRange = options?.timeRange ?? '30d';
      const direction = options?.direction ?? 'all';

      const searchTerms = query.trim();
      // Keep balanced phrases and their FTS5 prefix marker intact. Punctuation
      // immediately after the closing quote separates the phrase from the next term.
      // Opening grouping punctuation may enclose a phrase without splitting it.
      const termPattern = /(?:[([{]+)?("((?:[^"]|"")*)"\*?)(?=\s|$|(?!["*])\p{P})(?:(?!["*])\p{P})*|\S+/gu;
      const terms = [...searchTerms.matchAll(termPattern)]
        .map(([token, quoted, phrase]) => ({ token: quoted ?? token, phrase }));

      // Calculate cutoff date for time range filter
      let cutoffDate: Date | null = null;
      if (timeRange !== 'all') {
        const daysMap = { '7d': 7, '30d': 30, '90d': 90 };
        const days = daysMap[timeRange];
        cutoffDate = new Date();
        cutoffDate.setDate(cutoffDate.getDate() - days);
      }

      // Hydrate ai_sessions rows for a set of session IDs. Used by both backends.
      const hydrateSessions = async (sessionIds: string[]): Promise<any[]> => {
        if (sessionIds.length === 0) return [];
        const { rows } = await db.query<any>(
          `SELECT
            s.id,
            s.provider,
            s.model,
            s.session_type,
            s.mode,
            s.agent_role,
            s.created_by_session_id,
            s.title,
            s.workspace_id,
            s.worktree_id,
            s.parent_session_id,
            s.created_at,
            s.updated_at,
            s.is_archived,
            s.is_pinned,
            s.branched_from_session_id,
            s.branch_point_message_id,
            s.branched_at,
            ${sessionSearchMetadataSql()},
            COALESCE(child_stats.child_count, 0) as child_count
          FROM ai_sessions s
          LEFT JOIN worktrees w ON s.worktree_id = w.id
          LEFT JOIN (
            SELECT parent_session_id, COUNT(*) AS child_count
            FROM ai_sessions
            WHERE parent_session_id IS NOT NULL AND workspace_id = $2
            GROUP BY parent_session_id
          ) child_stats ON child_stats.parent_session_id = s.id
          WHERE s.id = ANY($1)
            AND s.workspace_id = $2
            ${archiveFilter}`,
          [sessionIds, workspaceId]
        );
        return rows;
      };

      // Build a map of session ID -> best rank from both sources
      const sessionRanks = new Map<string, number>();
      const sessionRows = new Map<string, any>();

      if (db.searchTranscriptEventSessions) {
        // SQLite path: use FTS5 helpers, then hydrate session rows.
        // bm25 returns lower-is-better; invert into "higher is better" rank
        // so the sort order below matches the PG ts_rank_cd semantics.
        const bm25ToRank = (bm25: number) => (bm25 === 0 ? 1 : 1 / (1 + bm25));

        // Quote punctuation in bare terms and preserve phrases and prefix operators.
        const ftsTerms = terms.map(({ token: term, phrase }) => {
          if (phrase !== undefined) return term;
          const prefix = term.endsWith('*') ? '*' : '';
          const word = prefix ? term.slice(0, -1) : term;
          return /^[\p{L}\p{N}_]+$/u.test(word)
            ? word + prefix
            : `"${word.replace(/"/g, '""')}"${prefix}`;
        }).join(' ');
        // Title matching uses the original substring, with only the phrase
        // delimiters normalized to match the equivalent spaced query.
        const titleTerms = searchTerms.replace(termPattern, (term: string, phrase: string | undefined, _text: string | undefined, start: number) => {
          if (!phrase || term === phrase) return term;
          const next = searchTerms[start + term.length];
          return phrase + (next && !/\s/u.test(next) ? ' ' : '');
        });
        const [titleHits, contentHits] = await Promise.all([
          db.searchSessionTitles!(workspaceId, titleTerms, { includeArchived }),
          db.searchTranscriptEventSessions(ftsTerms, {
            cutoffDate,
            eventType: direction === 'input' ? 'user_message' : direction === 'output' ? 'assistant_message' : null,
          }),
        ]);

        // Title matches outweigh content matches, mirroring the PG `* 2` boost.
        const titleRanks = new Map<string, number>();
        for (const hit of titleHits) {
          titleRanks.set(hit.session_id, bm25ToRank(hit.rank) * 2);
        }
        const contentRanks = new Map<string, number>();
        for (const hit of contentHits) {
          contentRanks.set(hit.session_id, bm25ToRank(hit.rank));
        }

        const allIds = Array.from(new Set([...titleRanks.keys(), ...contentRanks.keys()]));
        const hydrated = await hydrateSessions(allIds);
        for (const row of hydrated) {
          const t = titleRanks.get(row.id) ?? 0;
          const c = contentRanks.get(row.id) ?? 0;
          const rank = Math.max(t, c);
          sessionRanks.set(row.id, rank);
          sessionRows.set(row.id, { ...row, rank });
        }
      } else {
        // Plain input keeps its existing tokenization. Explicit phrases require
        // positional matching, and mixed input joins the separate terms with AND.
        const parts = terms.some(({ phrase }) => phrase !== undefined)
          ? terms.map(({ token: term, phrase }) => ({
            parser: phrase === undefined ? 'plainto_tsquery' : 'phraseto_tsquery',
            text: phrase === undefined ? term : phrase.replace(/""/g, '"'),
          }))
          : [{ parser: 'plainto_tsquery', text: searchTerms }];
        const querySql = (first: number) => '(' + parts.map(({ parser }, index) =>
          parser + "('english', $" + (first + index) + ')',
        ).join(' && ') + ')';
        const values = parts.map(({ text }) => text);
        const titleSearch = querySql(2);
        const contentSearch = querySql(1);
        const titleQuery = db.query<any>(
        `SELECT
          s.id,
          s.provider,
          s.model,
          s.session_type,
          s.mode,
          s.agent_role,
          s.created_by_session_id,
          s.title,
          s.workspace_id,
          s.worktree_id,
          s.parent_session_id,
          s.created_at,
          s.updated_at,
          s.is_archived,
          s.is_pinned,
          s.branched_from_session_id,
          s.branch_point_message_id,
          s.branched_at,
          ${sessionSearchMetadataSql()},
          ts_rank_cd(to_tsvector('english', COALESCE(s.title, '')), ${titleSearch}) * 2 as rank,
          COALESCE(child_stats.child_count, 0) as child_count
        FROM ai_sessions s
        LEFT JOIN worktrees w ON s.worktree_id = w.id
        LEFT JOIN (
          SELECT parent_session_id, COUNT(*) AS child_count
          FROM ai_sessions
          WHERE parent_session_id IS NOT NULL AND workspace_id = $1
          GROUP BY parent_session_id
        ) child_stats ON child_stats.parent_session_id = s.id
        WHERE s.workspace_id = $1
          AND to_tsvector('english', COALESCE(s.title, '')) @@ ${titleSearch}
          ${archiveFilter}`,
        [workspaceId, ...values]
      );

      const contentQuery = (() => {
        const contentQueryParams: (string | Date)[] = [...values];
        // Phase 2 of canonical-transcript-deprecation: search the raw
        // ai_agent_messages.searchable_text column directly. The legacy
        // ai_transcript_events index is being retired in Phase 4.
        let contentQuerySql = `SELECT DISTINCT t.session_id,
            MAX(ts_rank_cd(to_tsvector('english', COALESCE(t.searchable_text, '')), ${contentSearch})) as rank
          FROM ai_agent_messages t
          WHERE t.searchable_text IS NOT NULL
            AND t.message_kind IN ('user', 'assistant', 'system')
            AND to_tsvector('english', COALESCE(t.searchable_text, '')) @@ ${contentSearch}`;

        if (cutoffDate) {
          contentQueryParams.push(cutoffDate);
          contentQuerySql += ` AND t.created_at >= $${contentQueryParams.length}`;
        }

        if (direction === 'input') {
          contentQuerySql += ` AND t.message_kind = 'user'`;
        } else if (direction === 'output') {
          contentQuerySql += ` AND t.message_kind = 'assistant'`;
        }

        contentQuerySql += ' GROUP BY t.session_id';
        return db.query<any>(contentQuerySql, contentQueryParams);
      })();

      const [titleResult, contentResult] = await Promise.all([titleQuery, contentQuery]);

      // Add title matches
      for (const row of titleResult.rows) {
        sessionRanks.set(row.id, row.rank);
        sessionRows.set(row.id, row);
      }

      // Get content match session IDs that aren't already in title results
      const contentSessionIds = contentResult.rows
        .map((r: any) => r.session_id)
        .filter((id: string) => !sessionRows.has(id));

      // If we have content matches not in title results, fetch their session data
      if (contentSessionIds.length > 0) {
        const contentSessions = await hydrateSessions(contentSessionIds);

        // Add content matches with their ranks
        const contentRankMap = new Map<string, number>(
          contentResult.rows.map((r: any) => [r.session_id, Number(r.rank ?? 0)]),
        );
        for (const row of contentSessions) {
          const contentRank = contentRankMap.get(row.id) || 0;
          const existingRank = sessionRanks.get(row.id) || 0;
          sessionRanks.set(row.id, Math.max(existingRank, contentRank));
          if (!sessionRows.has(row.id)) {
            sessionRows.set(row.id, { ...row, rank: contentRank });
          }
        }
      }

      // Also update ranks for sessions found in both title and content
      for (const contentRow of contentResult.rows) {
        if (sessionRows.has(contentRow.session_id)) {
          const existingRank = sessionRanks.get(contentRow.session_id) || 0;
          sessionRanks.set(contentRow.session_id, Math.max(existingRank, contentRow.rank));
        }
      }
      } // end PGLite branch

      // Convert to array and sort by rank DESC, updated_at DESC
      const rows = Array.from(sessionRows.values())
        .map(row => ({ ...row, max_rank: sessionRanks.get(row.id) || row.rank }))
        .sort((a, b) => {
          if (b.max_rank !== a.max_rank) return b.max_rank - a.max_rank;
          return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();
        });

      return rows.map(row => {
        const createdAt = toMillis(row.created_at)!;
        const updatedAt = toMillis(row.updated_at)!;
        const branchedAt = toMillis(row.branched_at) ?? undefined;
        const childCount = parseInt(row.child_count) || 0;
        return {
          id: row.id,
          provider: row.provider,
          model: row.model ?? undefined,
          sessionType: row.session_type || 'session',
          mode: row.mode ?? undefined,
          agentRole: row.agent_role ?? 'standard',
          title: row.title || 'Untitled Session',
          workspaceId: row.workspace_id,
          worktreeId: row.worktree_id ?? null,
          parentSessionId: row.parent_session_id ?? null,
          createdBySessionId: row.created_by_session_id ?? null,
          childCount,
          uncommittedCount: 0,
          createdAt,
          updatedAt,
          messageCount: 0,  // Not computed in search query for performance
          isArchived: !!row.is_archived,
          isPinned: !!row.is_pinned,
          branchedFromSessionId: row.branched_from_session_id ?? undefined,
          branchPointMessageId: row.branch_point_message_id ? parseInt(row.branch_point_message_id) : undefined,
          branchedAt,
          contextUsage: readSessionContextUsage(normalizeJsonObject(row.metadata).tokenUsage),
        } satisfies SessionMeta;
      });
    },

    async getBranches(sessionId: string): Promise<SessionMeta[]> {
      await ensureReady();
      // Find all sessions that were branched FROM this session (not hierarchical children)
      const { rows } = await db.query<any>(
        `SELECT s.id, s.provider, s.model, s.session_type, s.mode, s.agent_role, s.created_by_session_id, s.title, s.workspace_id,
                s.worktree_id, s.parent_session_id, s.created_at, s.updated_at, s.is_archived, s.is_pinned,
                s.branched_from_session_id, s.branch_point_message_id, s.branched_at
         FROM ai_sessions s
         WHERE s.branched_from_session_id=$1
         ORDER BY s.branched_at DESC`,
        [sessionId]
      );
      return rows.map(row => {
        const createdAt = toMillis(row.created_at)!;
        const updatedAt = toMillis(row.updated_at)!;
        const branchedAt = toMillis(row.branched_at) ?? undefined;
        return {
          id: row.id,
          provider: row.provider,
          model: row.model ?? undefined,
          sessionType: row.session_type || 'session',
          mode: row.mode ?? undefined,
          agentRole: row.agent_role ?? 'standard',
          title: row.title || 'Untitled Session',
          workspaceId: row.workspace_id,
          worktreeId: row.worktree_id ?? null,
          parentSessionId: row.parent_session_id ?? null,
          createdBySessionId: row.created_by_session_id ?? null,
          childCount: 0,  // Not computed in branch query
          uncommittedCount: 0,
          createdAt,
          updatedAt,
          messageCount: 0,
          isArchived: !!row.is_archived,
          isPinned: !!row.is_pinned,
          branchedFromSessionId: row.branched_from_session_id ?? undefined,
          branchPointMessageId: row.branch_point_message_id ? parseInt(row.branch_point_message_id) : undefined,
          branchedAt,
        } satisfies SessionMeta;
      });
    },

    async delete(sessionId: string): Promise<void> {
      await ensureReady();
      await deleteSessionAndLiftChildren(db, sessionId);
    },

    async updateTitleIfNotNamed(sessionId: string, title: string): Promise<boolean> {
      await ensureReady();
      // NOTE: We intentionally do NOT update updated_at here. The updated_at timestamp
      // should only change when messages are added, so session history sorting
      // accurately reflects the last message time.
      const { rows } = await db.query<{ affected_rows: number }>(
        `UPDATE ai_sessions
         SET title = $2, has_been_named = true
         WHERE id = $1 AND (has_been_named = false OR has_been_named IS NULL)
         RETURNING 1 as affected_rows`,
        [sessionId, title]
      );
      return rows.length > 0;
    },

    // Note: claimQueuedPrompt has been moved to the new queued_prompts table
    // See PGLiteQueuedPromptsStore.ts for the new implementation
  };
  return wrapSessionHierarchyWrites(store, db, ensureReady);
}
