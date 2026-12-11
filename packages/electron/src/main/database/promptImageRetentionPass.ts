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
 *   1. Window query (`WINDOW_SQL`): ids in an id window, filtered on columns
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
 */
import type { Database as SqliteDatabase } from 'better-sqlite3';
import {
  PROMPT_IMAGE_PROBE_SQL,
  PROMPT_IMAGE_WINDOW_FILTER,
  stripPromptImagesFromRow,
} from '@nimbalyst/runtime/storage/promptImageRetention';
import type {
  PromptImageChunkRequest,
  PromptImageChunkResult,
  PromptImageRowAnchor,
} from '../services/promptImageRetentionController';

/** Ids per window; one window per lane turn. */
const WINDOW_IDS = 500;
/** Payload bytes one lane turn may read before yielding (at least one row is always read). */
const DEFAULT_LANE_PAYLOAD_BUDGET = 4 * 1024 * 1024;
/** Payload bytes one request may read before handing back to the controller. */
const DEFAULT_REQUEST_PAYLOAD_BUDGET = 64 * 1024 * 1024;

const WINDOW_SQL = `
  SELECT m.id, octet_length(m.content) AS clen, COALESCE(octet_length(m.metadata), 0) AS mlen
  FROM ai_agent_messages m
  WHERE m.id > ?
    AND m.id <= ?
    AND ${PROMPT_IMAGE_WINDOW_FILTER}
  ORDER BY m.id ASC
`;

/** Manual walks also leave rows inside the window out, before any payload read. */
const WINDOW_AGED_SQL = `
  SELECT m.id, octet_length(m.content) AS clen, COALESCE(octet_length(m.metadata), 0) AS mlen
  FROM ai_agent_messages m
  WHERE m.id > ?
    AND m.id <= ?
    AND m.created_at < ?
    AND ${PROMPT_IMAGE_WINDOW_FILTER}
  ORDER BY m.id ASC
`;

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

function readAnchor(db: SqliteDatabase, atOrBelow: number): PromptImageRowAnchor | null {
  if (!(atOrBelow > 0)) return null;
  const row = db.prepare(ANCHOR_SQL).get(atOrBelow) as { id: number; created_at: string; session_id: string } | undefined;
  return row ? { id: row.id, createdAt: row.created_at, sessionId: row.session_id } : null;
}

export function createPromptImageRetentionWork(
  options: PromptImageWorkOptions,
  onDone: (result: PromptImageChunkResult) => void,
) {
  const log = options.log ?? (() => {});
  const apply = options.mode === 'apply';
  const idsMode = Array.isArray(options.ids);
  const laneBudget = Math.max(1, options.lanePayloadBudget ?? DEFAULT_LANE_PAYLOAD_BUDGET);
  const requestBudget = Math.max(1, options.maxPayloadBytes ?? DEFAULT_REQUEST_PAYLOAD_BUDGET);
  const maxDeferred = options.maxDeferred ?? Number.POSITIVE_INFINITY;
  const requestEnd = options.startAfterId + Math.max(1, options.maxRows);
  // Manual walks never defer, so rows inside the window are left out up front.
  const windowSql = options.deferIneligible ? WINDOW_SQL : WINDOW_AGED_SQL;

  let maxId = idsMode ? 0 : options.maxId;
  /** Range mode: every id <= lastId is finished. Ids mode: last id handled. */
  let lastId = options.startAfterId;
  /** Range mode: the end of the window `pending` came from. */
  let windowEnd = lastId;
  /** Rows still to probe, ascending. In ids mode sizes are read when reached. */
  let pending: WindowRow[] = idsMode
    ? [...options.ids!].sort((a, b) => a - b).map((id) => ({ id, clen: -1, mlen: 0 }))
    : [];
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

  const finish = (db: SqliteDatabase, done: boolean) => {
    finished = true;
    if (!idsMode) result.scannedRows = Math.max(0, lastId - options.startAfterId);
    result.lastId = lastId;
    result.maxId = maxId ?? 0;
    result.done = done;
    result.sessionIds = [...sessions];
    result.anchor = readAnchor(db, options.anchorAtOrBelow ?? (idsMode ? 0 : lastId));
    if (done || result.rowsRewritten > 0) {
      log(
        'info',
        `[PromptImageRetention] ${options.mode}${idsMode ? ' revisit' : ''} request: through id ${lastId} of ${maxId}, `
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
  const handle = (
    db: SqliteDatabase,
    row: WindowRow,
    update: { run: (...params: unknown[]) => unknown } | null,
  ): boolean => {
    let size = row.clen + row.mlen;
    if (row.clen < 0) {
      const sized = db.prepare(IDS_SIZE_SQL).get(row.id) as { clen: number; mlen: number } | undefined;
      if (!sized) return true; // deleted since it was deferred
      size = sized.clen + sized.mlen;
    }
    requestBytes += size;
    turnBytes += size;
    if (idsMode) result.scannedRows++;
    result.rowsProbed++;
    const probe = db.prepare(PROMPT_IMAGE_PROBE_SQL).get(row.id) as { hit: number } | undefined;
    if (!probe?.hit) return true;

    const full = db.prepare(ROW_SQL).get(row.id) as PayloadRow | undefined;
    if (!full) return true;
    result.rowsLoaded++;
    requestBytes += size;
    turnBytes += size;

    const stripped = stripPromptImagesFromRow(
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

    if (update) {
      update.run(stripped.content, stripped.metadata, full.id);
      result.rowsRewritten++;
    }
    sessions.add(full.session_id);
    result.matchedIds.push(full.id);
    for (const removed of stripped.removed) {
      result.payloadCopies++;
      result.payloadBytes += removed.bytes;
      result.imageKeys.push(removed.key);
    }
    return true;
  };

  return {
    name: 'prompt-image-retention',
    chunk(db: SqliteDatabase): { done: boolean } {
      if (finished) return { done: true };
      turnBytes = 0;
      const update = apply ? db.prepare('UPDATE ai_agent_messages SET content = ?, metadata = ? WHERE id = ?') : null;

      if (!idsMode && maxId === undefined) {
        // Fixed once per walk; rows written after this are out of scope.
        const row = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM ai_agent_messages').get() as { m: number };
        maxId = Number(row.m);
      }

      for (;;) {
        if (pending.length === 0) {
          if (idsMode) return finish(db, true);
          // The window is fully handled; everything up to its end is done.
          lastId = Math.max(lastId, windowEnd);
          if (lastId >= maxId!) return finish(db, true);
          if (lastId >= requestEnd) return finish(db, false);
          windowEnd = Math.min(lastId + WINDOW_IDS, maxId!, requestEnd);
          const params: unknown[] = [lastId, windowEnd];
          if (!options.deferIneligible) params.push(options.cutoffIso);
          pending = db.prepare(windowSql).all(...params) as WindowRow[];
          // One window per lane turn: give the lane back before probing it.
          return { done: false };
        }

        // Budgets are checked before reading, so a turn always reads one row.
        const next = pending[0];
        const nextSize = next.clen < 0 ? 0 : next.clen + next.mlen;
        if (turnBytes > 0 && turnBytes + nextSize > laneBudget) return { done: false };
        if (requestBytes > 0 && requestBytes + nextSize > requestBudget) {
          // Range mode: `lastId` sits just before the next unread candidate.
          if (!idsMode) lastId = next.id - 1;
          return finish(db, false);
        }

        pending.shift();
        if (!handle(db, next, update)) {
          // Deferral is full: stop before this row so it is examined again.
          lastId = next.id - 1;
          return finish(db, true);
        }
        lastId = next.id;
      }
    },
  };
}
