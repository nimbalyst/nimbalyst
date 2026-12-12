/**
 * promptImageRetentionPass -- remove saved bytes of images attached to prompts.
 *
 * Worker-side driver for one bounded request of the prompt image pass. The
 * row rewrite is pure and lives in `@nimbalyst/runtime/storage/promptImageRetention`;
 * the main-process controller (`services/promptImageRetentionController.ts`)
 * owns the preview scope, the backup gate, serialization, the scheduled
 * cursor and cache eviction. This file owns row selection, chunking and lane
 * discipline, following `toolOutputRetentionPass.ts`.
 *
 * ## Reads are bounded on both sides of SQLite
 *
 * Three steps per row, each cheaper than the next is expensive:
 *
 *   1. Window query (`windowSql`): ids in an id window, filtered on columns
 *      stored before `content` (`direction`, `source`, `created_at`) plus the
 *      payload sizes from `octet_length`, which SQLite answers from the record
 *      header. No payload or overflow page is read. One window per lane turn,
 *      then the lane yields, so a long run of rows that cannot qualify never
 *      holds the lane.
 *   2. Probe (`PROMPT_IMAGE_PROBE_SQL`): one row at a time, a token scan in
 *      SQL. This does read the payload, so it is budgeted by the sizes from
 *      step 1: a lane turn stops probing once it has read `lanePayloadBudget`
 *      bytes (always at least one row). Tool-result rows, screenshots
 *      included, are rejected here and never reach JavaScript.
 *   3. Load: only probe hits are loaded into the worker and parsed, one row
 *      at a time, and counted against the same budget.
 *
 * Each request also ends at `maxRows` ids or `maxPayloadBytes`, so it finishes
 * well inside the proxy's 60s request timeout; the controller issues the next.
 *
 * Manual walks (no deferral) skip rows inside the retention window in step 1
 * by `created_at`, so recent rows -- typically the large ones -- are never
 * probed. The scheduled walk must look at them to defer the ones that hold
 * images, so it probes them once; the cursor then moves past them.
 *
 * `mode: 'preview'` runs the same selection and the same pure rewrite but
 * never writes, so the preview counts exactly what a run would remove. Rows in
 * a running or waiting session are never rewritten.
 *
 * ## Categories
 *
 * `category` picks the window filter, the probe and the pure rewrite, and
 * nothing else changes between them:
 *
 *   - `promptImages` (default): `@nimbalyst/runtime/storage/promptImageRetention`.
 *   - `outputImages`, `toolOutputs`: `@nimbalyst/runtime/storage/outputRetention`.
 *   - `toolMetadata`: `@nimbalyst/runtime/storage/toolMetadataRetention`.
 *     A request for one category never calls another category's rewrite, so
 *     a run cannot remove anything its preview did not count. Rows whose
 *     `content` is under `MIN_OUTPUT_CONTENT_BYTES` are left out in the window
 *     query (from the record header). A row is rewritten only if it actually
 *     shrinks, and only positive per-payload savings are counted.
 *
 * Deferral is the scheduled prompt pass's alone; output categories are
 * manual-only.
 */
import type { Database as SqliteDatabase, Statement as SqliteStatement } from 'better-sqlite3';
import {
  PROMPT_IMAGE_PROBE_SQL,
  PROMPT_IMAGE_WINDOW_FILTER,
  stripPromptImagesFromRow,
} from '@nimbalyst/runtime/storage/promptImageRetention';
import {
  OUTPUT_IMAGE_PROBE_SQL,
  OUTPUT_WINDOW_FILTER,
  TOOL_OUTPUT_PROBE_SQL,
  isOutputImageKey,
  stripSavedOutputFromRow,
} from '@nimbalyst/runtime/storage/outputRetention';
import {
  TOOL_METADATA_PROBE_SQL,
  TOOL_METADATA_WINDOW_FILTER,
  stripToolMetadataFromRow,
} from '@nimbalyst/runtime/storage/toolMetadataRetention';
import type {
  PromptImageChunkRequest,
  PromptImageChunkResult,
  PromptImageRowAnchor,
  StorageCleanupCategory,
} from '../services/promptImageRetentionController';

/** Ids per window; one window per lane turn. */
const WINDOW_IDS = 500;
/** Payload bytes one lane turn may read before yielding (at least one row is always read). */
const DEFAULT_LANE_PAYLOAD_BUDGET = 4 * 1024 * 1024;
/** Payload bytes one request may read before handing back to the controller. */
const DEFAULT_REQUEST_PAYLOAD_BUDGET = 64 * 1024 * 1024;

/**
 * Output rows smaller than this cannot hold a payload the category removes,
 * so the window query leaves them out from the record header. The values are
 * the floors of the runtime's own probes (`OUTPUT_IMAGE_PROBE_SQL`,
 * `TOOL_OUTPUT_PROBE_SQL`); filtering here only saves the per-row probe.
 */
export const MIN_OUTPUT_CONTENT_BYTES: Readonly<Record<'outputImages' | 'toolOutputs', number>> = {
  outputImages: 256,
  toolOutputs: 512,
};

/** The window query for a category; `aged` adds the manual walk's age filter. */
function windowSql(filter: string, extra: string, aged: boolean): string {
  return `
  SELECT m.id, octet_length(m.content) AS clen, COALESCE(octet_length(m.metadata), 0) AS mlen
  FROM ai_agent_messages m
  WHERE m.id > ?
    AND m.id <= ?
    ${aged ? 'AND m.created_at < ?' : ''}
    AND (${filter})
    ${extra}
  ORDER BY m.id ASC
`;
}

const sizeFilter = (category: 'outputImages' | 'toolOutputs') =>
  `AND octet_length(m.content) >= ${MIN_OUTPUT_CONTENT_BYTES[category]}`;

interface StrippedRow {
  content: string;
  metadata: string | null;
  removed: { key: string; bytes: number }[];
}

interface CategoryPlan {
  /** Range-walk window query, without and with the age filter. */
  windowSql: string;
  windowAgedSql: string;
  probeSql: string;
  /** Whether a removed key names a picture, for `imageCount`. */
  isImageKey: (key: string) => boolean;
  strip: (row: { source: string; direction: string; messageKind: string | null; content: string; metadata: string | null }, stampIso: string) => StrippedRow | null;
}

const CATEGORY_PLANS: Record<StorageCleanupCategory, CategoryPlan> = {
  promptImages: {
    windowSql: windowSql(PROMPT_IMAGE_WINDOW_FILTER, '', false),
    windowAgedSql: windowSql(PROMPT_IMAGE_WINDOW_FILTER, '', true),
    probeSql: PROMPT_IMAGE_PROBE_SQL,
    isImageKey: () => true,
    strip: (row, stampIso) => stripPromptImagesFromRow(row, stampIso),
  },
  outputImages: {
    windowSql: windowSql(OUTPUT_WINDOW_FILTER, sizeFilter('outputImages'), false),
    windowAgedSql: windowSql(OUTPUT_WINDOW_FILTER, sizeFilter('outputImages'), true),
    probeSql: OUTPUT_IMAGE_PROBE_SQL,
    isImageKey: isOutputImageKey,
    strip: (row, stampIso) => stripSavedOutputFromRow(row, stampIso, 'outputImages'),
  },
  toolOutputs: {
    windowSql: windowSql(OUTPUT_WINDOW_FILTER, sizeFilter('toolOutputs'), false),
    windowAgedSql: windowSql(OUTPUT_WINDOW_FILTER, sizeFilter('toolOutputs'), true),
    probeSql: TOOL_OUTPUT_PROBE_SQL,
    isImageKey: isOutputImageKey,
    strip: (row, stampIso) => stripSavedOutputFromRow(row, stampIso, 'toolOutputs'),
  },
  toolMetadata: {
    windowSql: windowSql(TOOL_METADATA_WINDOW_FILTER, '', false),
    windowAgedSql: windowSql(TOOL_METADATA_WINDOW_FILTER, '', true),
    probeSql: TOOL_METADATA_PROBE_SQL,
    // Every removal is a tool list or an input copy, never a picture.
    isImageKey: () => false,
    strip: (row, stampIso) => stripToolMetadataFromRow(row, stampIso),
  },
};

function utf8Bytes(text: string | null): number {
  return text === null ? 0 : Buffer.byteLength(text, 'utf8');
}

const ROW_SQL = `
  SELECT m.id, m.session_id, m.source, m.direction, m.message_kind, m.created_at,
         m.content, m.metadata, s.status AS session_status
  FROM ai_agent_messages m
  LEFT JOIN ai_sessions s ON s.id = m.session_id
  WHERE m.id = ?
`;

const IDS_SIZE_SQL = `
  SELECT octet_length(m.content) AS clen, COALESCE(octet_length(m.metadata), 0) AS mlen
  FROM ai_agent_messages m
  WHERE m.id = ?
`;

const ANCHOR_SQL = `
  SELECT id, created_at, session_id FROM ai_agent_messages WHERE id <= ? ORDER BY id DESC LIMIT 1
`;

interface WindowRow {
  id: number;
  clen: number;
  mlen: number;
}

interface PayloadRow {
  id: number;
  session_id: string;
  source: string;
  direction: string;
  message_kind: string | null;
  created_at: string;
  content: string;
  metadata: string | null;
  session_status: string | null;
}

const ACTIVE_SESSION_STATUSES = new Set(['running', 'waiting_for_input']);

export interface PromptImageWorkOptions extends PromptImageChunkRequest {
  log?: (level: 'info' | 'warn', msg: string) => void;
}

type Statement = SqliteStatement<unknown[], unknown>;

/**
 * The statements one request runs, prepared once on first use. A request
 * visits up to tens of thousands of rows, and `db.prepare` compiles the SQL
 * every call (better-sqlite3 has no statement cache), so preparing per row
 * cost about 2.5 compiles per row visited. Bound to the handle they were
 * prepared on; a different handle gets its own set.
 */
interface StatementSet {
  db: SqliteDatabase;
  window?: Statement;
  size?: Statement;
  probe?: Statement;
  row?: Statement;
  update?: Statement;
  anchor?: Statement;
  maxId?: Statement;
}

function readAnchor(stmts: StatementSet, atOrBelow: number): PromptImageRowAnchor | null {
  if (!(atOrBelow > 0)) return null;
  stmts.anchor ??= stmts.db.prepare(ANCHOR_SQL);
  const row = stmts.anchor.get(atOrBelow) as { id: number; created_at: string; session_id: string } | undefined;
  return row ? { id: row.id, createdAt: row.created_at, sessionId: row.session_id } : null;
}

export function createPromptImageRetentionWork(
  options: PromptImageWorkOptions,
  onDone: (result: PromptImageChunkResult) => void,
) {
  const log = options.log ?? (() => {});
  const category: StorageCleanupCategory = options.category ?? 'promptImages';
  const plan = CATEGORY_PLANS[category];
  if (!plan) throw new Error(`unknown storage cleanup category: ${String(category)}`);
  if (category !== 'promptImages' && options.deferIneligible) {
    // Only the scheduled prompt pass defers; output cleanup is manual-only.
    throw new Error(`deferral is not supported for ${category}`);
  }
  const isOutput = category !== 'promptImages';
  const apply = options.mode === 'apply';
  const idsMode = Array.isArray(options.ids);
  const laneBudget = Math.max(1, options.lanePayloadBudget ?? DEFAULT_LANE_PAYLOAD_BUDGET);
  const requestBudget = Math.max(1, options.maxPayloadBytes ?? DEFAULT_REQUEST_PAYLOAD_BUDGET);
  const maxDeferred = options.maxDeferred ?? Number.POSITIVE_INFINITY;
  const requestEnd = options.startAfterId + Math.max(1, options.maxRows);
  // Manual walks never defer, so rows inside the window are left out up front.
  const rangeSql = options.deferIneligible ? plan.windowSql : plan.windowAgedSql;

  let maxId = idsMode ? 0 : options.maxId;
  /** Range mode: every id <= lastId is finished. Ids mode: last id handled. */
  let lastId = options.startAfterId;
  /** Range mode: the end of the window `pending` came from. */
  let windowEnd = lastId;
  /** Rows still to probe, ascending, from `pendingAt`. In ids mode sizes are read when reached. */
  let pending: WindowRow[] = idsMode
    ? [...options.ids!].sort((a, b) => a - b).map((id) => ({ id, clen: -1, mlen: 0 }))
    : [];
  let pendingAt = 0;
  let stmts: StatementSet | null = null;
  const statementsFor = (db: SqliteDatabase): StatementSet => {
    if (!stmts || stmts.db !== db) stmts = { db };
    return stmts;
  };
  let requestBytes = 0;
  let turnBytes = 0;
  let finished = false;

  const sessions = new Set<string>();
  const result: PromptImageChunkResult = {
    scannedRows: 0,
    rowsRewritten: 0,
    payloadCopies: 0,
    payloadBytes: 0,
    imageKeys: [],
    sessionIds: [],
    deferredIds: [],
    deferralFull: false,
    rowsProbed: 0,
    rowsLoaded: 0,
    matchedIds: [],
    anchor: null,
    lastId,
    maxId: maxId ?? 0,
    done: false,
  };

  const finish = (st: StatementSet, done: boolean) => {
    finished = true;
    if (!idsMode) result.scannedRows = Math.max(0, lastId - options.startAfterId);
    result.lastId = lastId;
    result.maxId = maxId ?? 0;
    result.done = done;
    result.sessionIds = [...sessions];
    result.anchor = readAnchor(st, options.anchorAtOrBelow ?? (idsMode ? 0 : lastId));
    if (done || result.rowsRewritten > 0) {
      log(
        'info',
        `[PromptImageRetention] ${category} ${options.mode}${idsMode ? ' revisit' : ''} request: through id ${lastId} of ${maxId}, `
          + `probed=${result.rowsProbed} loaded=${result.rowsLoaded} copies=${result.payloadCopies} `
          + `bytes=${result.payloadBytes} rows=${result.rowsRewritten} deferred=${result.deferredIds.length} done=${done}`,
      );
    }
    onDone(result);
    return { done: true };
  };

  /**
   * Probe, then (on a hit) load, judge and in apply mode rewrite one row.
   * Returns false when deferral is full.
   */
  const handle = (st: StatementSet, row: WindowRow): boolean => {
    let size = row.clen + row.mlen;
    if (row.clen < 0) {
      st.size ??= st.db.prepare(IDS_SIZE_SQL);
      const sized = st.size.get(row.id) as { clen: number; mlen: number } | undefined;
      if (!sized) return true; // deleted since it was deferred
      size = sized.clen + sized.mlen;
    }
    requestBytes += size;
    turnBytes += size;
    if (idsMode) result.scannedRows++;
    result.rowsProbed++;
    st.probe ??= st.db.prepare(plan.probeSql);
    const probe = st.probe.get(row.id) as { hit: number } | undefined;
    if (!probe?.hit) return true;

    st.row ??= st.db.prepare(ROW_SQL);
    const full = st.row.get(row.id) as PayloadRow | undefined;
    if (!full) return true;
    result.rowsLoaded++;
    requestBytes += size;
    turnBytes += size;

    const stripped = plan.strip(
      {
        source: full.source,
        direction: full.direction,
        messageKind: full.message_kind,
        content: full.content,
        metadata: full.metadata,
      },
      options.stampIso,
    );
    if (!stripped) return true;
    // Output rewrites count only positive savings and must shrink the row:
    // a rewrite that saves nothing is not worth a write or a backup.
    const removed = isOutput ? stripped.removed.filter((r) => r.bytes > 0) : stripped.removed;
    if (isOutput) {
      if (removed.length === 0) return true;
      const before = utf8Bytes(full.content) + utf8Bytes(full.metadata);
      const after = utf8Bytes(stripped.content) + utf8Bytes(stripped.metadata);
      if (after >= before) return true;
    }

    const futureDated = full.created_at > options.stampIso;
    const young = full.created_at >= options.cutoffIso;
    const active = full.session_status !== null && ACTIVE_SESSION_STATUSES.has(full.session_status);
    if (futureDated || young || active) {
      if (!options.deferIneligible) return true;
      if (result.deferredIds.length >= maxDeferred) {
        result.deferralFull = true;
        return false;
      }
      result.deferredIds.push(full.id);
      return true;
    }

    if (apply) {
      st.update ??= st.db.prepare('UPDATE ai_agent_messages SET content = ?, metadata = ? WHERE id = ?');
      st.update.run(stripped.content, stripped.metadata, full.id);
      result.rowsRewritten++;
    }
    sessions.add(full.session_id);
    result.matchedIds.push(full.id);
    for (const r of removed) {
      result.payloadCopies++;
      result.payloadBytes += r.bytes;
      // `imageKeys` feeds `imageCount`; text bodies are counted in copies only.
      if (plan.isImageKey(r.key)) result.imageKeys.push(r.key);
    }
    return true;
  };

  return {
    name: category === 'promptImages' ? 'prompt-image-retention' : `storage-cleanup-${category}`,
    chunk(db: SqliteDatabase): { done: boolean } {
      if (finished) return { done: true };
      turnBytes = 0;
      const st = statementsFor(db);

      if (!idsMode && maxId === undefined) {
        // Fixed once per walk; rows written after this are out of scope.
        st.maxId ??= db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM ai_agent_messages');
        maxId = Number((st.maxId.get() as { m: number }).m);
      }

      for (;;) {
        if (pendingAt >= pending.length) {
          if (idsMode) return finish(st, true);
          // The window is fully handled; everything up to its end is done.
          lastId = Math.max(lastId, windowEnd);
          if (lastId >= maxId!) return finish(st, true);
          if (lastId >= requestEnd) return finish(st, false);
          windowEnd = Math.min(lastId + WINDOW_IDS, maxId!, requestEnd);
          const params: unknown[] = [lastId, windowEnd];
          if (!options.deferIneligible) params.push(options.cutoffIso);
          st.window ??= db.prepare(rangeSql);
          pending = st.window.all(...params) as WindowRow[];
          pendingAt = 0;
          // One window per lane turn: give the lane back before probing it.
          return { done: false };
        }

        // Budgets are checked before reading, so a turn always reads one row.
        const next = pending[pendingAt];
        const nextSize = next.clen < 0 ? 0 : next.clen + next.mlen;
        if (turnBytes > 0 && turnBytes + nextSize > laneBudget) return { done: false };
        if (requestBytes > 0 && requestBytes + nextSize > requestBudget) {
          // Range mode: `lastId` sits just before the next unread candidate.
          if (!idsMode) lastId = next.id - 1;
          return finish(st, false);
        }

        pendingAt++;
        if (!handle(st, next)) {
          // Deferral is full: stop before this row so it is examined again.
          lastId = next.id - 1;
          return finish(st, true);
        }
        lastId = next.id;
      }
    },
  };
}
