/**
 * TrackerPGLiteStore
 *
 * Implements `TrackerPersistence` (from `@nimbalyst/runtime/sync`) over
 * the PGLite worker. Owned by the Electron host adapter
 * (`TrackerSyncManager`). One instance per workspace.
 *
 * Scope notes
 * -----------
 * - Projection writes (apply / rollback) hit `tracker_items`.
 * - Queue writes hit `tracker_transactions`.
 * - The store does NOT broadcast IPC events; that's the host adapter's
 *   job. Keeping persistence pure lets the engine's tests use the
 *   in-memory variant without IPC plumbing.
 * - `applyAndEnqueueAtomically` does both writes sequentially; PGLite's
 *   single-connection worker serializes them, and the worker-thread
 *   queue prevents interleaving with other callers. We do not wrap in
 *   BEGIN/COMMIT today because the worker's `transaction()` helper does
 *   not currently produce real SQL transactions -- if a crash lands
 *   between the two writes the next engine startup re-drives the
 *   projection via `applyRemoteItem` after bootstrap, which is correct.
 */

import { randomUUID } from 'crypto';
import type { AppDatabase } from '../../database/PGLiteDatabaseWorker';
import type {
  TrackerItemEnvelope,
  SyncId,
  TrackerItemPayload,
  TrackerTransactionRow,
  TrackerTransactionState,
  TrackerMutationRejectCode,
  TrackerPersistence,
  TrackerRowSnapshot,
  LabelsMap,
} from '@nimbalyst/tracker-engine';
import { mergeLabelMaps, normalizeLegacyLabelValues, projectLabelsToValues } from '@nimbalyst/tracker-engine';
import type { TrackerItem } from '@nimbalyst/runtime';
import { trackerRecordToItem, type TrackerRecord } from '@nimbalyst/runtime/core/TrackerRecord';
import { logger } from '../../utils/logger';
import { fromDbBoolean, toDbBoolean } from './trackerDbValue';
import { mergeActivity } from './trackerActivity';
import {
  ackAndRetireSuperseded,
  causalEnqueuedAt,
  enqueuedAtMillis,
  itemsWithStackedUpdates,
  newestUpdatePayload,
  samePayload,
  serializeOutboxWrite,
  SUPERSEDED_UPDATE,
} from './trackerOutboxCompaction';
import {
  COLUMN_ONLY_IDENTITY_KEYS,
  extractItemCustomFields,
  stripColumnOnlyIdentityKeys,
} from './trackerRowCustomFields';

// ============================================================================
// Local-only field preservation on UPDATE
// ============================================================================
//
// JSONB keys in `tracker_items.data` that the wire payload never carries.
// On UPDATE we strip these from the incoming `data` and lift the existing
// row's values in -- the engine has no authoritative view of them.
//
// Keep in sync with `LOCAL_ONLY_PAYLOAD_FIELDS` in trackerProtocol.ts.
const LOCAL_ONLY_DATA_KEYS = ['linkedSessions'] as const;

/**
 * Normalize a payload timestamp (epoch ms number, ISO string, or Date) into
 * epoch milliseconds. Returns undefined when the value is missing or
 * unparseable so callers can fall back. Used to honor an item's authoritative
 * `updatedAt` when writing the `updated` column (NIM-1559).
 */
function toEpochMs(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isNaN(t) ? undefined : t;
  }
  if (typeof value === 'string') {
    const t = Date.parse(value);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

function toIsoTimestamp(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === 'string') return value;
  const t = toEpochMs(value);
  return t !== undefined ? new Date(t).toISOString() : undefined;
}

/**
 * Build a JSONB expression that merges `newData` with the local-only subset
 * of `existingData`. Inline because PGLite does not support stored
 * procedures and we want this to be a single SQL statement.
 *
 * When existingData doesn't have linkedSessions, the build_object yields
 * `{"linkedSessions": null}` -- we filter that out via `strip_nulls`.
 */
function LOCAL_DATA_MERGE_SQL(newDataExpr: string, existingDataExpr: string): string {
  const stripKeys = LOCAL_ONLY_DATA_KEYS
    .map(k => `- '${k}'`)
    .join(' ');
  const localOnlyArgs = LOCAL_ONLY_DATA_KEYS
    .map(k => `'${k}', ${existingDataExpr}->'${k}'`);
  const buildObjectArgs = localOnlyArgs.join(', ');
  return `(${newDataExpr} ${stripKeys} || jsonb_strip_nulls(jsonb_build_object(${buildObjectArgs})))`;
}

const LEGACY_SYSTEM_COLLECTION_KEYS = ['linkedPullRequests', 'activity', 'comments'] as const;

function readStoredSystemCollection(data: Record<string, unknown>, key: string): unknown {
  if (data[key] !== undefined) return data[key];
  const nested = data.customFields;
  return nested && typeof nested === 'object' && !Array.isArray(nested)
    ? (nested as Record<string, unknown>)[key]
    : undefined;
}

function mergeComments(
  prior: TrackerItemPayload['comments'] | undefined,
  incoming: TrackerItemPayload['comments'],
): TrackerItemPayload['comments'] {
  const merged = new Map<string, TrackerItemPayload['comments'][number]>();
  for (const comment of [...(prior ?? []), ...incoming]) {
    const existing = merged.get(comment.id);
    const existingVersion = existing?.updatedAt ?? existing?.createdAt ?? 0;
    const incomingVersion = comment.updatedAt ?? comment.createdAt ?? 0;
    if (!existing || incomingVersion >= existingVersion) merged.set(comment.id, comment);
  }
  return [...merged.values()].sort((left, right) =>
    (left.serverOrdinal ?? left.createdAt) - (right.serverOrdinal ?? right.createdAt));
}

/**
 * `trackerRecordToItem` carries these system collections through the legacy
 * `customFields` adapter. The database handlers and canonical row converter
 * expect them at the top level of `data`, so lift them back out before the
 * sync projection is written.
 */
function liftSystemCollections(
  dataJson: Record<string, unknown>,
  record: TrackerRecord,
): void {
  const nested = dataJson.customFields;
  const customFields = nested && typeof nested === 'object' && !Array.isArray(nested)
    ? nested as Record<string, unknown>
    : undefined;

  for (const key of LEGACY_SYSTEM_COLLECTION_KEYS) {
    const value = record.system[key];
    if (value !== undefined) dataJson[key] = value;
    if (customFields) delete customFields[key];
  }

  if (customFields && Object.keys(customFields).length === 0) {
    delete dataJson.customFields;
  }
}

// ============================================================================
// Row shapes
// ============================================================================

interface PGLiteTrackerItemRow {
  id: string;
  type: string;
  data: unknown;
  workspace: string;
  document_path: string | null;
  line_number: number | null;
  created: Date | null;
  updated: Date | null;
  last_indexed: Date | null;
  issue_number: number | null;
  issue_key: string | null;
  sync_status: string | null;
  sync_id: string | number | null;
  body_version: string | number | null;
  deleted_at: Date | null;
  archived: boolean | null;
  source: string | null;
  source_ref: string | null;
  type_tags: string[] | null;
}

interface PGLiteTrackerTransactionRow {
  client_mutation_id: string;
  item_id: string;
  workspace_path: string;
  state: TrackerTransactionState;
  kind: 'create' | 'update' | 'delete';
  payload: unknown;
  enqueued_at: Date;
  started_at: Date | null;
  confirmed_sync_id: string | number | null;
  last_rejection: unknown;
  base_sync_id?: string | number | null;
}

// ============================================================================
// Store
// ============================================================================

export class TrackerPGLiteStore implements TrackerPersistence {
  constructor(
    private readonly db: AppDatabase,
    private readonly workspacePath: string,
  ) {}

  // --------------------------------------------------------------------------
  // Watermark
  // --------------------------------------------------------------------------

  /**
   * Read a single PGLite row back as a legacy `TrackerItem`. Used by the
   * host adapter to build `document-service:tracker-items-changed`
   * payloads for the renderer after a remote delta or self-originated ack
   * lands. Returns `null` for tombstoned or missing rows -- callers should
   * emit a `removed` event in that case.
   */
  async getTrackerItem(itemId: string): Promise<TrackerItem | null> {
    const result = await this.db.query<PGLiteTrackerItemRow>(
      `SELECT id, type, type_tags, data, workspace,
              document_path, line_number, issue_number, issue_key,
              sync_status, sync_id, body_version, deleted_at,
              archived, source, source_ref,
              created, updated, last_indexed
         FROM tracker_items
        WHERE id = $1 AND workspace = $2`,
      [itemId, this.workspacePath],
    );
    const row = result.rows[0];
    if (!row || row.deleted_at !== null) return null;
    return pgliteRowToTrackerItem(row, this.workspacePath);
  }

  /**
   * Rows the old issue-key collision branch stranded: `synced`, carrying a
   * `sync_id`, and holding no `issue_key`.
   *
   * `sync_id IS NOT NULL` is what makes them unreachable rather than merely
   * unkeyed -- a row the room has never seen has no cursor to rewind to, and a
   * row the room HAS seen sits below `MAX(sync_id)` and is never re-sent.
   */
  async getStrandedIdentityFacts(): Promise<{ strandedCount: number; minStrandedSyncId: SyncId }> {
    const result = await this.db.query<{ stranded: number | string; min_sync_id: string | number | null }>(
      `SELECT COUNT(*) AS stranded, MIN(sync_id) AS min_sync_id
         FROM tracker_items
        WHERE workspace = $1
          AND issue_key IS NULL
          AND sync_status = 'synced'
          AND sync_id IS NOT NULL
          AND deleted_at IS NULL`,
      [this.workspacePath],
    );
    const row = result.rows[0];
    return {
      strandedCount: Number(row?.stranded ?? 0),
      minStrandedSyncId: row?.min_sync_id == null ? 0 : Number(row.min_sync_id),
    };
  }

  async getMaxSyncId(): Promise<SyncId> {
    const result = await this.db.query<{ max_sync_id: string | number | null }>(
      `SELECT MAX(sync_id) as max_sync_id FROM tracker_items WHERE workspace = $1`,
      [this.workspacePath],
    );
    const raw = result.rows[0]?.max_sync_id;
    if (raw === null || raw === undefined) return 0;
    const n = Number(raw);
    return Number.isFinite(n) ? n : 0;
  }

  // --------------------------------------------------------------------------
  // Projection writes
  // --------------------------------------------------------------------------

  /**
   * Writes a server-confirmed item into the local projection.
   *
   * Args:
   *     envelope (TrackerItemEnvelope): The confirmed envelope; supplies sync id and timestamps.
   *     payload (TrackerItemPayload | null): The decrypted item, or null for a tombstone.
   *     options.restoreSnapshot (boolean): True when a rollback restores a snapshot; the
   *         labels, comments and activity then replace the row's instead of merging with them.
   *
   * Returns:
   *     Promise<void>: Resolves when the row is written.
   */
  async applyRemoteItem(
    envelope: TrackerItemEnvelope,
    payload: TrackerItemPayload | null,
    options: { restoreSnapshot?: boolean } = {},
  ): Promise<void> {
    if (payload === null) {
      // Tombstone: mark deleted_at, drop sync_id-eligible fields.
      await this.db.query(
        `UPDATE tracker_items
           SET sync_id = $2,
               deleted_at = to_timestamp($3 / 1000.0),
               updated = NOW(),
               sync_status = 'synced'
         WHERE id = $1 AND workspace = $4`,
        [envelope.itemId, envelope.syncId, envelope.deletedAt ?? Date.now(), this.workspacePath],
      );
      return;
    }

    // Labels CRDT merge: union the incoming add-wins map with the local
    // map BEFORE projecting back into the legacy `labels` string[]. Read
    // the whole prior data column so both database dialects return a shape
    // we can normalize consistently. The
    // server-confirmed envelope only adds and tombstones; it never deletes
    // entry IDs, so a stale incoming payload with fewer entries does not
    // erase concurrent local additions a peer hasn't ack'd yet.
    const priorRow = await this.db.query<{ data: Record<string, unknown> | string | null }>(
      `SELECT data FROM tracker_items WHERE id = $1`,
      [envelope.itemId],
    );
    // Whole-column JSON is parsed by PGLite and remains a string on SQLite;
    // normalize once before reading labels or backward-compatible system data.
    const rawPriorData = priorRow.rows[0]?.data;
    const priorData: Record<string, unknown> = typeof rawPriorData === 'string'
      ? JSON.parse(rawPriorData)
      : rawPriorData ?? {};
    const rawLabelsMap = priorData.labelsMap as LabelsMap | string | undefined;
    const priorLabelsMap: LabelsMap | undefined =
      typeof rawLabelsMap === 'string' ? safeParseLabelsMap(rawLabelsMap) : rawLabelsMap;
    // A rollback restores the snapshot as it was. Merging it with the current
    // row would keep the labels, comments and activity of the rejected edit.
    const restore = options.restoreSnapshot === true;
    const mergedLabelsMap = restore ? payload.labels : mergeLabelMaps(priorLabelsMap, payload.labels);
    // A legacy snapshot has no labels map, only its own `fields.labels` list;
    // restore keeps that list rather than projecting an empty map over it.
    const legacyRestore = restore && Object.keys(payload.labels ?? {}).length === 0;
    const mergedLabels = legacyRestore && Array.isArray(payload.fields?.labels)
      ? (payload.fields.labels as string[])
      : projectLabelsToValues(mergedLabelsMap);
    // Mutate the payload in place so `payloadToRecord` -> trackerRecordToItem
    // sees the merged projection. payload is freshly decrypted; no shared refs.
    payload.fields = { ...payload.fields, labels: mergedLabels };
    if (!restore) {
      payload.comments = mergeComments(
        readStoredSystemCollection(priorData, 'comments') as TrackerItemPayload['comments'] | undefined,
        payload.comments,
      );
      payload.activity = mergeActivity(
        readStoredSystemCollection(priorData, 'activity') as TrackerItemPayload['activity'],
        payload.activity,
      );
    }
    if (payload.system.linkedPullRequests === undefined) {
      payload.system.linkedPullRequests = readStoredSystemCollection(
        priorData,
        'linkedPullRequests',
      ) as TrackerItemPayload['system']['linkedPullRequests'];
    }

    // Convert TrackerItemPayload (wire shape) into the legacy TrackerItem
    // shape that ElectronDocumentService / kanban already render. We build
    // a minimal TrackerRecord and pipe it through `trackerRecordToItem`
    // to avoid duplicating the field mapping logic.
    const record = payloadToRecord(envelope, payload, this.workspacePath);
    const item = trackerRecordToItem(record);
    item.labelsMap = mergedLabelsMap;

    // Upsert the row. The `data` JSONB carries everything not exposed as
    // a top-level column.
    const dataJson: Record<string, unknown> = { ...item };
    delete dataJson.id;
    delete dataJson.type;
    delete dataJson.workspace;
    delete dataJson.module;
    delete dataJson.lineNumber;
    delete dataJson.lastIndexed;
    delete dataJson.created;
    delete dataJson.updated;
    // The identity keys live in the indexed columns, and only there. Keeping a
    // second copy in the blob gave them two writers with different rules --
    // the columns COALESCE, the blob is replaced wholesale from the server
    // payload -- so they drifted and an item could report a key that was not
    // its own. Every reader goes through the columns, so the blob copy could
    // only ever be a wrong shadow of them.
    stripColumnOnlyIdentityKeys(dataJson);
    liftSystemCollections(dataJson, record);

    // `data` carries device-local keys (e.g. linkedSessions) that the wire
     // payload does not. Preserve those on UPDATE by JSONB-merging the
     // existing row's local-only subset on top of EXCLUDED.data. See
     // LOCAL_ONLY_PAYLOAD_FIELDS in trackerProtocol.ts -- this server-blind
     // merge keeps that contract honest at the storage layer too.
    //
    // Likewise `source`, `source_ref`, `document_path`, `line_number` are
    // local indexer concerns (where the item was discovered on disk); a
    // remote sync write should NOT clobber them with 'native'/null. Use
    // COALESCE-from-EXCLUDED-fallback-to-existing so a brand-new item still
    // gets the engine-provided defaults but an existing inline item keeps
    // its provenance.
    //
    // `content` needs the same treatment for a stronger reason: the body has
    // no wire representation at all. The metadata envelope carries only a
    // `bodyVersion` pointer -- the body itself lives in the separate
    // `tracker-content/<itemId>` DocumentRoom -- so `payloadToRecord` always
    // yields `content: undefined`. Writing the column from a remote payload
    // could therefore only ever write NULL over the user's body: with the
    // room connected, every ordinary metadata sync silently emptied the item.
    //
    // Issue-key conflict resolution: two clients that each had locally
    // assigned NIM-{N} before the new tracker room arbitrated them can
    // legitimately ship items carrying the same key. The partial unique
    // index `idx_tracker_workspace_issue_key` rejects the INSERT in that
    // case, and the engine's bootstrap loop used to silently die there.
    //
    // The incoming row wins, and the local holder gives the key up.
    //
    // That direction is not a coin flip. `TrackerRoom.assignIssueIdentity`
    // is the sole allocator of issue identity and enforces uniqueness
    // across the room; a client hint only raises its high-water mark. So a
    // local row holding a key the room has just vouched for someone else is
    // a legacy client-minted guess from before `LC-###` and the dotted
    // `local_key` existed. This used to resolve the other way, dropping the
    // room's allocation and keeping the guess, which stranded the incoming
    // row with no key at all -- 72 rows across 10 workspaces on the machine
    // where this was found, 21 of them with no addressable key of any kind.
    //
    // The yielding row is NOT renumbered into the room's namespace. It goes
    // to NULL (exempt from the partial index) and picks up a machine-private
    // `local_key` from the next `ensureWorkspaceLocalNumbers` sweep, which
    // already selects rows with `local_key IS NULL`. Per localKeyAllocator:
    // a missing number is an annoyance, a recycled one sends you to the
    // wrong item with no warning.
    //
    // Nothing records that the yielding row once held the key. A `Fixes
    // NIM-42` written before a surrender will close whoever holds NIM-42
    // afterwards. The warning below is the only trail, so it carries both
    // ids and is emitted BEFORE the write.
    const effectiveIssueNumber: number | null = envelope.issueNumber ?? item.issueNumber ?? null;
    const effectiveIssueKey: string | null = envelope.issueKey ?? item.issueKey ?? null;
    if (effectiveIssueKey !== null) {
      const conflict = await this.db.query<{ id: string; issue_number: number | null }>(
        `SELECT id, issue_number FROM tracker_items
         WHERE workspace = $1 AND issue_key = $2 AND id != $3
         LIMIT 1`,
        [this.workspacePath, effectiveIssueKey, envelope.itemId],
      );
      if (conflict.rows.length > 0) {
        const squatter = conflict.rows[0];
        logger.main.warn(
          '[TrackerPGLiteStore] issue key', effectiveIssueKey,
          'arrived for', envelope.itemId,
          'but is held locally by', squatter.id,
          '-- the room is the allocator, so', squatter.id,
          'yields it and keeps only its local key',
        );
        await this.db.query(
          `UPDATE tracker_items
              SET issue_number = NULL, issue_key = NULL
            WHERE id = $1 AND workspace = $2`,
          [squatter.id, this.workspacePath],
        );
      }
    }
    await this.db.query(
      `INSERT INTO tracker_items (
        id, type, type_tags, data, workspace,
        document_path, line_number, issue_number, issue_key,
        sync_status, sync_id, body_version, deleted_at,
        archived, source, source_ref, content,
        created, updated, last_indexed
      ) VALUES (
        $1, $2, $3, $4::jsonb, $5,
        $6, $7, $8, $9,
        'synced', $10, $11, NULL,
        $12, $13, $14, $15::jsonb,
        NOW(), to_timestamp($16 / 1000.0), NOW()
      )
      ON CONFLICT (id) DO UPDATE SET
        type = EXCLUDED.type,
        type_tags = EXCLUDED.type_tags,
        data = ${LOCAL_DATA_MERGE_SQL('EXCLUDED.data', 'tracker_items.data')},
        document_path = COALESCE(tracker_items.document_path, EXCLUDED.document_path),
        line_number = COALESCE(tracker_items.line_number, EXCLUDED.line_number),
        issue_number = COALESCE(EXCLUDED.issue_number, tracker_items.issue_number),
        issue_key = COALESCE(EXCLUDED.issue_key, tracker_items.issue_key),
        sync_status = 'synced',
        sync_id = EXCLUDED.sync_id,
        body_version = EXCLUDED.body_version,
        deleted_at = NULL,
        archived = EXCLUDED.archived,
        source = COALESCE(tracker_items.source, EXCLUDED.source),
        source_ref = COALESCE(tracker_items.source_ref, EXCLUDED.source_ref),
        content = COALESCE(EXCLUDED.content, tracker_items.content),
        updated = EXCLUDED.updated,
        last_indexed = NOW()`,
      [
        item.id,
        item.type,
        item.typeTags ?? [item.type],
        JSON.stringify(dataJson),
        this.workspacePath,
        item.module || null,
        item.lineNumber ?? null,
        effectiveIssueNumber,
        effectiveIssueKey,
        envelope.syncId,
        payload.bodyVersion ?? 0,
        toDbBoolean(item.archived),
        item.source || 'native',
        item.sourceRef ?? null,
        item.content != null ? JSON.stringify(item.content) : null,
        // NIM-1559: honor the sender's authoritative updatedAt instead of
        // stamping NOW() on every accepted delta. A bootstrap/echo re-apply
        // of an unchanged envelope then writes back the SAME timestamp rather
        // than advancing `updated` to the receive time. `last_indexed` still
        // reflects local receive time.
        envelope.updatedAt ?? Date.now(),
      ],
    );
  }

  async applyOptimistic(
    itemId: string,
    payload: TrackerItemPayload | null,
  ): Promise<TrackerRowSnapshot> {
    const snapshot = await this.snapshotRow(itemId);

    if (payload === null) {
      // Local tombstone: don't bump sync_id (server still owns it).
      await this.db.query(
        `UPDATE tracker_items
           SET deleted_at = NOW(),
               sync_status = 'pending',
               updated = NOW()
         WHERE id = $1 AND workspace = $2`,
        [itemId, this.workspacePath],
      );
      return snapshot;
    }

    // Optimistic upsert: reuse the same row-shape build as applyRemoteItem
    // but mark sync_status='pending' and leave sync_id at the existing value.
    const existingSyncId = snapshot.syncId ?? 0;
    const placeholderEnvelope: TrackerItemEnvelope = {
      itemId,
      syncId: existingSyncId,
      encryptedPayload: 'optimistic',
      iv: 'optimistic-iv',
      updatedAt: Date.now(),
      deletedAt: null,
      orgKeyFingerprint: null,
    };
    // The producer (trackerItemToPayload) already diffed the user's
    // string[] into a CRDT map and put it in `payload.labels`. Project
    // back to the legacy string[] view so the kanban/table reflects the
    // optimistic state before the server ack.
    const optimisticLabels = projectLabelsToValues(payload.labels);
    payload.fields = { ...payload.fields, labels: optimisticLabels };
    payload.comments = mergeComments(snapshot.payload?.comments, payload.comments);
    payload.activity = mergeActivity(snapshot.payload?.activity, payload.activity);
    if (payload.system.linkedPullRequests === undefined) {
      payload.system.linkedPullRequests = snapshot.payload?.system.linkedPullRequests;
    }
    const record = payloadToRecord(placeholderEnvelope, payload, this.workspacePath);
    const item = trackerRecordToItem(record);
    item.labelsMap = payload.labels;

    // NIM-1559: honor the payload's authoritative updatedAt instead of
    // stamping NOW(). A pending transaction is re-driven through
    // applyOptimistic on every startup (loadPendingTransactions); the stored
    // payload's `system.updatedAt` is frozen at enqueue time, so re-applying
    // it writes the SAME timestamp each restart rather than advancing
    // `updated` to the restart time. A genuine new edit still carries a fresh
    // updatedAt from the producer.
    const optimisticUpdatedAtMs = toEpochMs(payload.system?.updatedAt) ?? Date.now();

    const dataJson: Record<string, unknown> = { ...item };
    delete dataJson.id;
    delete dataJson.type;
    delete dataJson.workspace;
    delete dataJson.module;
    delete dataJson.lineNumber;
    delete dataJson.lastIndexed;
    delete dataJson.created;
    delete dataJson.updated;
    // See applyRemoteItem: the identity keys are column-only.
    stripColumnOnlyIdentityKeys(dataJson);
    liftSystemCollections(dataJson, record);

    // See applyRemoteItem for why the JSONB-merge + COALESCE pattern is
    // needed: device-local fields (linkedSessions, source provenance) must
    // not be clobbered when the engine optimistically rewrites the row from
    // a wire payload that does not carry them.
    await this.db.query(
      `INSERT INTO tracker_items (
        id, type, type_tags, data, workspace,
        document_path, line_number, issue_number, issue_key,
        sync_status, sync_id, body_version, deleted_at,
        archived, source, source_ref, content,
        created, updated, last_indexed
      ) VALUES (
        $1, $2, $3, $4::jsonb, $5,
        $6, $7, $8, $9,
        'pending', $10, $11, NULL,
        $12, $13, $14, $15::jsonb,
        NOW(), to_timestamp($16 / 1000.0), NOW()
      )
      ON CONFLICT (id) DO UPDATE SET
        type = EXCLUDED.type,
        type_tags = EXCLUDED.type_tags,
        data = ${LOCAL_DATA_MERGE_SQL('EXCLUDED.data', 'tracker_items.data')},
        document_path = COALESCE(tracker_items.document_path, EXCLUDED.document_path),
        line_number = COALESCE(tracker_items.line_number, EXCLUDED.line_number),
        source = COALESCE(tracker_items.source, EXCLUDED.source),
        source_ref = COALESCE(tracker_items.source_ref, EXCLUDED.source_ref),
        sync_status = 'pending',
        deleted_at = NULL,
        archived = EXCLUDED.archived,
        body_version = EXCLUDED.body_version,
        updated = EXCLUDED.updated`,
      [
        item.id,
        item.type,
        item.typeTags ?? [item.type],
        JSON.stringify(dataJson),
        this.workspacePath,
        item.module || null,
        item.lineNumber ?? null,
        item.issueNumber ?? null,
        item.issueKey ?? null,
        existingSyncId,
        payload.bodyVersion ?? 0,
        toDbBoolean(item.archived),
        item.source || 'native',
        item.sourceRef ?? null,
        item.content != null ? JSON.stringify(item.content) : null,
        optimisticUpdatedAtMs,
      ],
    );

    return snapshot;
  }

  async rollbackOptimistic(itemId: string, snapshot: TrackerRowSnapshot): Promise<void> {
    if (snapshot.payload === null && !snapshot.isTombstone && snapshot.syncId === null) {
      // No prior row -- delete the optimistic insert.
      await this.db.query(
        `DELETE FROM tracker_items WHERE id = $1 AND workspace = $2`,
        [itemId, this.workspacePath],
      );
      return;
    }

    if (snapshot.isTombstone) {
      // Restore the tombstone marker.
      await this.db.query(
        `UPDATE tracker_items
           SET deleted_at = NOW(),
               sync_status = 'synced'
         WHERE id = $1 AND workspace = $2`,
        [itemId, this.workspacePath],
      );
      return;
    }

    // Restore the prior payload. Synthesize an envelope at the existing
    // sync_id (the server-confirmed state we want to roll back TO).
    if (snapshot.payload !== null) {
      const restoredUpdatedAt = toEpochMs(snapshot.payload.system?.updatedAt) ?? Date.now();
      const envelope: TrackerItemEnvelope = {
        itemId,
        syncId: snapshot.syncId ?? 0,
        encryptedPayload: 'restored',
        iv: 'restored-iv',
        updatedAt: restoredUpdatedAt,
        deletedAt: null,
        orgKeyFingerprint: null,
      };
      await this.applyRemoteItem(envelope, snapshot.payload, { restoreSnapshot: true });
    }
  }

  private async snapshotRow(itemId: string): Promise<TrackerRowSnapshot> {
    const result = await this.db.query<PGLiteTrackerItemRow>(
      `SELECT id, type, type_tags, data, workspace,
              document_path, line_number, issue_number, issue_key,
              sync_status, sync_id, body_version, deleted_at,
              archived, source, source_ref,
              created, updated, last_indexed
         FROM tracker_items
        WHERE id = $1 AND workspace = $2`,
      [itemId, this.workspacePath],
    );
    const row = result.rows[0];
    if (!row) {
      return { payload: null, syncId: null, isTombstone: false };
    }
    if (row.deleted_at !== null) {
      return {
        payload: null,
        syncId: row.sync_id !== null ? Number(row.sync_id) : null,
        isTombstone: true,
      };
    }
    const payload = pgliteRowToPayload(row);
    return {
      payload,
      syncId: row.sync_id !== null ? Number(row.sync_id) : null,
      isTombstone: false,
    };
  }

  // --------------------------------------------------------------------------
  // Transaction queue
  // --------------------------------------------------------------------------

  async enqueueTransaction(row: TrackerTransactionRow): Promise<void> {
    // `enqueued_at` orders an item's rows for compaction, so it comes from the
    // per-item clock rather than straight from the wall clock.
    const workspacePath = row.workspacePath || this.workspacePath;
    await serializeOutboxWrite(workspacePath, row.itemId, async () => {
      const enqueuedAt = await causalEnqueuedAt(this.db, workspacePath, row.itemId, row.enqueuedAt);
      await this.db.query(
        `INSERT INTO tracker_transactions (
          client_mutation_id, item_id, workspace_path, state, kind, payload, enqueued_at, base_sync_id
        ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::timestamptz, $8)
        ON CONFLICT (client_mutation_id) DO UPDATE SET
          state = EXCLUDED.state,
          kind = EXCLUDED.kind,
          payload = EXCLUDED.payload,
          base_sync_id = EXCLUDED.base_sync_id`,
        [
          row.clientMutationId,
          row.itemId,
          workspacePath,
          row.state,
          row.kind,
          row.payload ? JSON.stringify(row.payload) : null,
          enqueuedAt,
          row.expectedSyncId ?? null,
        ],
      );
    });
  }

  async applyAndEnqueueAtomically(
    itemId: string,
    payload: TrackerItemPayload | null,
    row: TrackerTransactionRow,
  ): Promise<TrackerRowSnapshot> {
    // Crash-safety ordering (NIM-602, SECURITY_REVIEW_ADDENDUM Finding C).
    //
    // Previous implementation applied the projection first, then wrote the
    // queue row. A process crash in the gap left the projection updated
    // and the queue row missing. On next bootstrap, the engine re-synced
    // from the server, which had never seen the mutation, and overwrote
    // the user's optimistic edit. The edit was silently lost.
    //
    // New ordering:
    //   1. Snapshot the current row (so a later rollback can restore it).
    //   2. Write the queue row in state `pendingApply`. If we crash here
    //      the projection is unchanged and the queue row alone signals
    //      bootstrap to replay.
    //   3. Apply the optimistic projection.
    //   4. Promote the queue row to `persistedEnqueue`. If we crash
    //      between 3 and 4 bootstrap still finds `pendingApply` and
    //      re-applies; `applyOptimistic` is idempotent against the
    //      stored payload, so the projection ends up correct.
    //
    // PGLite serializes worker calls so these statements never interleave
    // with another caller. They are not in a single SQL transaction --
    // PGLite's worker `transaction()` helper does not produce real
    // BEGIN/COMMIT -- but the ordering above makes every crash window
    // recoverable.
    const snapshot = await this.snapshotRow(itemId);
    await this.enqueueTransaction({ ...row, expectedSyncId: snapshot.syncId ?? 0, state: 'pendingApply' });
    await this.applyOptimistic(itemId, payload);
    await this.markTransactionState(row.clientMutationId, 'persistedEnqueue');
    return snapshot;
  }

  async markTransactionState(
    clientMutationId: string,
    state: TrackerTransactionState,
    startedAt?: number,
  ): Promise<void> {
    if (startedAt !== undefined) {
      await this.db.query(
        `UPDATE tracker_transactions
           SET state = $1, started_at = to_timestamp($2 / 1000.0)
         WHERE client_mutation_id = $3`,
        [state, startedAt, clientMutationId],
      );
      return;
    }
    await this.db.query(
      `UPDATE tracker_transactions SET state = $1 WHERE client_mutation_id = $2`,
      [state, clientMutationId],
    );
  }

  async ackTransaction(clientMutationId: string, _syncId: SyncId): Promise<void> {
    // The contract is that on ack the projection is up-to-date (advanced
    // via `applyRemoteItem` from the ack's `item` field). We don't keep
    // confirmed rows around -- the local sync_id watermark on `tracker_items`
    // already records the server-assigned version.
    await ackAndRetireSuperseded(this.db, clientMutationId);
  }

  /**
   * For each item with stacked update rows, queue one update rebuilt from the
   * item's local row, which then replays in their place. Only when that row is
   * `pending`: the last write to it was a local edit, so it is the newest local
   * state, which the rows' own timestamps cannot be trusted to say. A row the
   * room has written since (`synced`) is not; its item is left as it is.
   * Deletes nothing. Returns how many updates were queued.
   */
  async consolidatePendingUpdates(): Promise<number> {
    let queued = 0;
    for (const { itemId, rows } of await itemsWithStackedUpdates(this.db, this.workspacePath)) {
      const result = await this.db.query<PGLiteTrackerItemRow>(
        `SELECT id, type, type_tags, data, workspace,
                document_path, line_number, issue_number, issue_key,
                sync_status, sync_id, body_version, deleted_at,
                archived, source, source_ref,
                created, updated, last_indexed
           FROM tracker_items
          WHERE id = $1 AND workspace = $2`,
        [itemId, this.workspacePath],
      );
      const local = result.rows[0];
      if (!local || local.deleted_at !== null || local.sync_status !== 'pending') {
        logger.main.info('[TrackerOutbox]', rows, 'queued updates for item', itemId, 'kept as they are: its local row is not a pending local edit');
        continue;
      }
      const payload = pgliteRowToPayload(local);
      if (samePayload(await newestUpdatePayload(this.db, this.workspacePath, itemId), payload)) continue;
      logger.main.info('[TrackerOutbox] queueing one update rebuilt from the local row of item', itemId, 'in place of', rows, 'queued updates');
      await this.enqueueTransaction({
        clientMutationId: `cm-${randomUUID()}`,
        itemId,
        workspacePath: this.workspacePath,
        state: 'queued',
        kind: 'update',
        payload,
        expectedSyncId: local.sync_id == null ? 0 : Number(local.sync_id),
        enqueuedAt: Date.now(),
      });
      queued += 1;
    }
    return queued;
  }

  async rejectTransaction(
    clientMutationId: string,
    rejection: { code: TrackerMutationRejectCode; message: string; occurredAt: number },
  ): Promise<void> {
    await this.db.query(
      `UPDATE tracker_transactions
         SET last_rejection = $1::jsonb
       WHERE client_mutation_id = $2`,
      [JSON.stringify(rejection), clientMutationId],
    );
  }

  async loadPendingTransactions(): Promise<TrackerTransactionRow[]> {
    // Only the newest update per item: older ones carry stale whole-item
    // snapshots, and loading them all once needed 257 MB (NIM-7336).
    const result = await this.db.query<PGLiteTrackerTransactionRow>(
      `SELECT client_mutation_id, item_id, workspace_path, state, kind, payload,
              enqueued_at, started_at, confirmed_sync_id, last_rejection, base_sync_id
         FROM tracker_transactions
        WHERE workspace_path = $1
          AND confirmed_sync_id IS NULL
          AND NOT ${SUPERSEDED_UPDATE}
        ORDER BY enqueued_at ASC, client_mutation_id ASC`,
      [this.workspacePath],
    );
    return result.rows.map((row) => {
      const out: TrackerTransactionRow = {
        clientMutationId: row.client_mutation_id,
        itemId: row.item_id,
        workspacePath: row.workspace_path,
        state: row.state,
        kind: row.kind,
        enqueuedAt: enqueuedAtMillis(row.enqueued_at),
      };
      if (row.base_sync_id != null) out.expectedSyncId = Number(row.base_sync_id);
      if (row.payload) {
        try {
          out.payload =
            typeof row.payload === 'string'
              ? JSON.parse(row.payload)
              : (row.payload as TrackerItemPayload);
        } catch (err) {
          logger.main.warn('[TrackerPGLiteStore] failed to parse queued payload:', err);
        }
      }
      if (row.started_at instanceof Date) {
        out.startedAt = row.started_at.getTime();
      }
      if (row.confirmed_sync_id !== null) {
        out.confirmedSyncId = Number(row.confirmed_sync_id);
      }
      if (row.last_rejection) {
        try {
          out.lastRejection =
            typeof row.last_rejection === 'string'
              ? JSON.parse(row.last_rejection)
              : (row.last_rejection as TrackerTransactionRow['lastRejection']);
        } catch { /* ignore */ }
      }
      return out;
    });
  }
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Build a TrackerRecord from a wire envelope + decrypted payload. Used by
 * `applyRemoteItem` so we can reuse `trackerRecordToItem` for the
 * field-to-column projection.
 */
export function payloadToRecord(
  envelope: TrackerItemEnvelope,
  payload: TrackerItemPayload,
  workspacePath: string,
): TrackerRecord {
  const now = new Date().toISOString();
  // itemId is AAD-bound, so envelope.itemId == payload.itemId after a
  // successful decrypt. Prefer the payload value so the server cannot
  // remain authoritative for this identifier.
  //
  // issueNumber / issueKey are NOT in AAD: the server allocates them on
  // first write, after the client has encrypted. This is an intentional
  // tradeoff -- to bind them via AAD the client would need a two-phase
  // create-then-rewrap dance.
  //
  // Trust model for these two fields:
  //   - On the FIRST write, payload.* is undefined and we fall through to
  //     envelope.* (the server-allocated value). The server is briefly
  //     authoritative until the client persists the allocation locally.
  //   - On EVERY SUBSEQUENT write, the client puts the values inside the
  //     ciphertext (payload.*), so the server cannot rewrite them without
  //     holding the org key.
  // A malicious server CAN therefore lie about issueNumber/issueKey for
  // freshly-allocated items it serves to a different client (where that
  // client has never seen the real payload). Mitigation requires a
  // post-allocation client-side rewrap; we accept the gap pre-release.
  return {
    id: payload.itemId,
    primaryType: payload.primaryType,
    typeTags: [payload.primaryType],
    issueNumber: payload.issueNumber ?? envelope.issueNumber,
    issueKey: payload.issueKey ?? envelope.issueKey,
    source: 'native',
    archived: payload.archived,
    syncStatus: 'synced',
    content: undefined,
    system: {
      workspace: workspacePath,
      createdAt: payload.system?.createdAt ?? now,
      updatedAt: payload.system?.updatedAt ?? now,
      authorIdentity: payload.system?.authorIdentity ?? null,
      lastModifiedBy: payload.system?.lastModifiedBy ?? null,
      createdByAgent: payload.system?.createdByAgent,
      linkedCommitSha: payload.system?.linkedCommitSha,
      linkedCommits: payload.system?.linkedCommits,
      linkedPullRequests: payload.system?.linkedPullRequests,
      documentId: payload.system?.documentId,
      // Carry external-source provenance back into the record so
      // recordToDbParams persists `data.origin` (and the URN index). Dropping
      // it here is what made imported items lose their origin on first apply.
      origin: payload.system?.origin,
      triagedAt: payload.system?.triagedAt,
      triagedBy: payload.system?.triagedBy,
      comments: payload.comments,
      activity: payload.activity,
    },
    fields: payload.fields,
  };
}

/**
 * Build a TrackerItemPayload from a PGLite row. Used by `snapshotRow`
 * so rollbacks can restore the pre-write state without going through
 * the server.
 */
function pgliteRowToPayload(row: PGLiteTrackerItemRow): TrackerItemPayload {
  const data: Record<string, unknown> =
    typeof row.data === 'string' ? JSON.parse(row.data) : ((row.data as Record<string, unknown>) || {});

  // Carve system/non-field keys out of `fields`.
  //
  // COLUMN_ONLY_IDENTITY_KEYS are listed because rows written before the
  // identity keys became column-only still carry a stale copy in `data`, and
  // that copy is exactly the one that drifted. Reading it back into `fields`
  // would launder a known-wrong key into a payload; the row's own columns are
  // the authority and are read separately below.
  const systemKeys = new Set<string>([
    'authorIdentity', 'lastModifiedBy', 'createdByAgent',
    'linkedSessions', 'linkedCommitSha', 'linkedCommits', 'linkedPullRequests', 'documentId',
    'activity', 'comments', 'created', 'updated', 'origin', 'triagedAt', 'triagedBy',
    ...COLUMN_ONLY_IDENTITY_KEYS,
  ]);
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (systemKeys.has(k)) continue;
    fields[k] = v;
  }

  return {
    itemId: row.id,
    primaryType: row.type,
    archived: fromDbBoolean(row.archived),
    issueNumber: row.issue_number ?? undefined,
    issueKey: row.issue_key ?? undefined,
    bodyVersion: row.body_version !== null ? Number(row.body_version) : 0,
    fields,
    // The CRDT map is the wire-shape `labels`. Legacy rows without a map
    // produce an empty record -- the next upload (via trackerItemToPayload)
    // will mint per-element IDs from the string[] projection.
    labels: (data.labelsMap as TrackerItemPayload['labels']) ?? {},
    comments: (data.comments as TrackerItemPayload['comments']) ?? [],
    activity: data.activity as TrackerItemPayload['activity'],
    system: {
      authorIdentity: (data.authorIdentity as TrackerItemPayload['system']['authorIdentity']) ?? null,
      lastModifiedBy: (data.lastModifiedBy as TrackerItemPayload['system']['lastModifiedBy']) ?? null,
      createdByAgent: data.createdByAgent as boolean | undefined,
      linkedCommitSha: data.linkedCommitSha as string | undefined,
      linkedCommits: data.linkedCommits as TrackerItemPayload['system']['linkedCommits'],
      linkedPullRequests: data.linkedPullRequests as TrackerItemPayload['system']['linkedPullRequests'],
      documentId: data.documentId as string | undefined,
      createdAt:
        typeof data.created === 'string'
          ? data.created
          : toIsoTimestamp(row.created),
      updatedAt:
        typeof data.updated === 'string'
          ? data.updated
          : toIsoTimestamp(row.updated),
      origin: data.origin as TrackerItemPayload['system']['origin'],
      triagedAt: data.triagedAt as string | undefined,
      triagedBy: data.triagedBy as TrackerItemPayload['system']['triagedBy'],
    },
  };
}

/**
 * Build a legacy `TrackerItem` from a PGLite row. Used by `getTrackerItem`
 * so the host adapter can broadcast `document-service:tracker-items-changed`
 * payloads after the engine writes a remote delta. Mirrors
 * `ElectronDocumentService.rowToTrackerItem` but lives here so the host
 * adapter does not need a back-reference into the document service.
 */
export function pgliteRowToTrackerItem(row: PGLiteTrackerItemRow, workspacePath: string): TrackerItem {
  const data: Record<string, unknown> =
    typeof row.data === 'string' ? JSON.parse(row.data) : ((row.data as Record<string, unknown>) || {});
  // type_tags is TEXT[] in PGLite (returns string[]) but TEXT in SQLite
  // (returns a JSON-encoded string). Parse the SQLite shape back into an array.
  const rawTags = row.type_tags;
  const parsedTags: string[] | undefined = Array.isArray(rawTags)
    ? (rawTags as string[])
    : typeof rawTags === 'string'
      ? safeParseStringArray(rawTags)
      : undefined;
  const typeTags: string[] =
    parsedTags && parsedTags.length > 0 ? parsedTags : [row.type];
  // Keys already mapped onto first-class TrackerItem props below; everything
  // else in `data` (incl. the nested `data.customFields` bag: prUrl, prNumber,
  // relationship fields, ...) must be lifted into `customFields`. Omitting this
  // dropped prUrl from the sync read-back broadcast, wiping PR badges and schema
  // columns until a full reload (NIM-1659).
  const knownDataKeys = new Set<string>([
    'title', 'description', 'status', 'priority', 'owner', 'tags',
    'created', 'updated', 'dueDate', 'progress', 'authorIdentity',
    'lastModifiedBy', 'createdByAgent', 'labels', 'labelsMap',
    'linkedSessions', 'linkedCommitSha', 'linkedCommits', 'documentId',
    ...COLUMN_ONLY_IDENTITY_KEYS,
  ]);
  return {
    id: row.id,
    issueNumber: row.issue_number ?? undefined,
    issueKey: row.issue_key ?? undefined,
    type: row.type as TrackerItem['type'],
    typeTags,
    title: (data.title as string) ?? '',
    description: (data.description as string) ?? undefined,
    status: ((data.status as string) ?? 'to-do') as TrackerItem['status'],
    priority: data.priority as TrackerItem['priority'],
    owner: data.owner as string | undefined,
    module: row.document_path ?? '',
    lineNumber: row.line_number ?? undefined,
    workspace: workspacePath,
    tags: data.tags as string[] | undefined,
    created:
      typeof data.created === 'string'
        ? data.created
        : toIsoTimestamp(row.created),
    updated:
      typeof data.updated === 'string'
        ? data.updated
        : toIsoTimestamp(row.updated),
    dueDate: data.dueDate as string | undefined,
    progress: data.progress as number | undefined,
    lastIndexed: row.last_indexed instanceof Date ? row.last_indexed : new Date(),
    customFields: extractItemCustomFields(data, knownDataKeys),
    content: undefined,
    archived: fromDbBoolean(row.archived),
    source: (row.source ?? 'native') as TrackerItem['source'],
    sourceRef: row.source_ref ?? undefined,
    authorIdentity: (data.authorIdentity as TrackerItem['authorIdentity']) ?? null,
    lastModifiedBy: (data.lastModifiedBy as TrackerItem['lastModifiedBy']) ?? null,
    createdByAgent: data.createdByAgent as boolean | undefined,
    labels: normalizeLegacyLabelValues(data.labels),
    labelsMap: data.labelsMap as TrackerItem['labelsMap'],
    linkedSessions: data.linkedSessions as string[] | undefined,
    linkedCommitSha: data.linkedCommitSha as string | undefined,
    linkedCommits: data.linkedCommits as TrackerItem['linkedCommits'],
    documentId: data.documentId as string | undefined,
    syncStatus: (row.sync_status ?? 'synced') as TrackerItem['syncStatus'],
  };
}

function safeParseStringArray(raw: string): string[] | undefined {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as string[]) : undefined;
  } catch {
    return undefined;
  }
}

function safeParseLabelsMap(raw: string): LabelsMap | undefined {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as LabelsMap)
      : undefined;
  } catch {
    return undefined;
  }
}
