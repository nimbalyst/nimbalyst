/**
 * Changing the withheld-transcript mark (`transcriptSyncDisabled` in the
 * encrypted client-metadata blob) on a session row the server already lists
 * (NIM-7951).
 *
 * Server truth is the provider's replication mirror (or, on a legacy
 * connection, the last full fetch), read at decision time; nothing here
 * keeps a copy of it. What lives here:
 *
 * - The blob a mark change carries: the server's own blob for the row with the
 *   mark set or cleared, plus only local intent known to be newer
 *   (`markChangeClientMetadata`).
 * - The ledger that paces mark changes on one provider, and the rate-limit
 *   block after the server refuses writes.
 * - Which rows have a local blob publish the last read cannot have seen, so a
 *   mark change for them would guess between two blobs (`blobInFlight`).
 *
 * There is no timer. A bulk publish reports what it sent and deferred, and the
 * caller's next reconcile pass (scheduled by the host) repairs the rest
 * against a fresh read.
 */
import type { ClientMessage, ClientMetadata, SessionIndexEntry } from './collabV3WireTypes';
import type { CachedSessionIndex } from './sessionIndexMetadata';
import { buildClientMetadataFromCacheEntry } from './sessionClientMetadata';

/** Mark-change patches per provider per 60 s: a quarter of the server's 1,200 counted writes per socket, leaving the rest for live index, file-index, receipt and tracker writes. */
export const MARK_CHANGES_PER_WINDOW = 300;
export const MARK_WINDOW_MS = 60_000;
/** Earliest rerun when only freshness, not the ledger, held a row back. */
const MIN_RETRY_MS = 5_000;

type BlobFields = Pick<CachedSessionIndex, 'currentContext' | 'hasPendingPrompt' | 'phase' | 'tags' | 'draftInput' | 'draftUpdatedAt' | 'hasBeenNamed'>;
const BLOB_FIELDS: ReadonlyArray<keyof BlobFields> = ['currentContext', 'hasPendingPrompt', 'phase', 'tags', 'draftInput', 'draftUpdatedAt', 'hasBeenNamed'];

/**
 * The blob for a mark change: what the server holds for the row, with local
 * intent that is known to be newer (an unpublished pending update, the live
 * context) on top, and the mark set or cleared. An intent field that is
 * undefined is not a clear; it leaves the server's value. Never undefined:
 * clearing the mark from a row with no other metadata must still send `{}`,
 * because the server keeps its stored blob when none is sent.
 */
export function markChangeClientMetadata(
  server: Partial<BlobFields> | undefined,
  intent: Partial<BlobFields> | undefined,
  mark: boolean | undefined,
): ClientMetadata {
  const merged: Partial<BlobFields> = {};
  for (const field of BLOB_FIELDS) {
    const value = intent?.[field] !== undefined ? intent[field] : server?.[field];
    if (value !== undefined) (merged as Record<string, unknown>)[field] = value;
  }
  const meta = buildClientMetadataFromCacheEntry({ ...merged, transcriptSyncDisabled: mark || undefined }) ?? {};
  for (const key of Object.keys(meta) as Array<keyof ClientMetadata>) if (meta[key] === undefined) delete meta[key];
  return meta;
}

/**
 * One bulk publish: the rows in one batch, or one `indexUpdate` when one row
 * is left, then the admitted mark patches. A row built for a batch carries a
 * blob the server would have dropped; sent alone it would be stored, so a
 * lone survivor of a multi-row input goes without it.
 */
export function bulkIndexPublishMessages(entries: SessionIndexEntry[], patches: ReadonlyArray<ClientMessage>, builtAsBatch: boolean): ClientMessage[] {
  const rows: ClientMessage[] = entries.length > 1 ? [{ type: 'indexBatchUpdate', sessions: entries }]
    : entries.map(session => ({ type: 'indexUpdate', session: builtAsBatch ? { ...session, encryptedClientMetadata: undefined, clientMetadataIv: undefined } : session }));
  return [...rows, ...patches];
}

/** What a bulk publish did about marks, for the host to schedule its next pass. */
export interface MarkRepairOutcome {
  /** Mark patches sent; unconfirmed until a later read (the server may refuse them). */
  sent: number;
  /** Mark changes left for a later pass: no room in the ledger, or a fresher local blob in flight. */
  deferred: number;
  /** When the next pass can send mark changes. */
  retryAt: number;
}

export interface TranscriptMarkRepairDeps {
  /** Forget the gate's "server already holds this" for a row whose write may not have been stored. */
  invalidateGate(sessionId: string): void;
  now?: () => number;
}

export function createTranscriptMarkRepair(deps: TranscriptMarkRepairDeps) {
  const now = deps.now ?? (() => Date.now());
  /** Mark patches sent in the last window, oldest first. */
  let sent: Array<{ at: number; sessionId: string }> = [];
  let blockedUntil = 0;
  /** Blob-carrying sends, numbered; a read settles every send numbered before it started. */
  let sendCount = 0;
  let settledThrough = 0;
  const lastBlobSend = new Map<string, number>();

  const prune = () => {
    const floor = now() - MARK_WINDOW_MS;
    sent = sent.filter(send => send.at > floor);
  };

  return {
    /** Take up to the window's remaining room from `sessionIds`, in order. */
    admit(sessionIds: readonly string[]): string[] {
      prune();
      const room = now() < blockedUntil ? 0 : Math.max(0, MARK_CHANGES_PER_WINDOW - sent.length);
      const admitted = sessionIds.slice(0, room);
      for (const sessionId of admitted) sent.push({ at: now(), sessionId });
      if (sessionIds.length > admitted.length) console.info(`[CollabV3] Withheld-mark changes paced: ${admitted.length} sent, ${sessionIds.length - admitted.length} left for the next pass`);
      return admitted;
    },
    /** When the next pass can send mark changes: after the oldest send leaves the window and any block ends. */
    retryAt(): number {
      prune();
      return Math.max(blockedUntil, sent.length ? sent[0].at + MARK_WINDOW_MS : 0, now() + MIN_RETRY_MS);
    },
    /** The server refused a counted write: nothing sent in this window is known to be stored. */
    rateLimited(): void {
      prune();
      blockedUntil = now() + MARK_WINDOW_MS;
      for (const { sessionId } of sent) deps.invalidateGate(sessionId);
      console.warn(`[CollabV3] Index write budget refused writes; mark changes wait ${MARK_WINDOW_MS / 1000}s, and ${sent.length} sent in this window are unconfirmed until the next pass reads the server`);
    },
    /** A publish that carried this row's blob left the client. */
    noteBlobSent(sessionId: string): void {
      lastBlobSend.set(sessionId, ++sendCount);
    },
    /** Call as a read starts; call the result when it completes. Sends before the start are then reflected in the read, stored or not. */
    beginRead(): () => void {
      const through = sendCount;
      return () => {
        if (through <= settledThrough) return;
        settledThrough = through;
        for (const [sessionId, at] of lastBlobSend) if (at <= settledThrough) lastBlobSend.delete(sessionId);
      };
    },
    /** A local blob for this row went out after the last completed read began: which blob is newer is unknown. */
    blobInFlight(sessionId: string): boolean {
      return (lastBlobSend.get(sessionId) ?? 0) > settledThrough;
    },
    reset(): void {
      sent = [];
      blockedUntil = 0;
      lastBlobSend.clear();
      settledThrough = sendCount;
    },
  };
}

export type TranscriptMarkRepair = ReturnType<typeof createTranscriptMarkRepair>;
