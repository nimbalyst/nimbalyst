/**
 * Keyset paging over a session's committed transcript rows, and the anchor
 * check that tells a client its cached range no longer matches the host.
 *
 * `seq` is `ai_agent_messages.id`: monotonic and sparse. A page's cursors are
 * the highest and lowest row ids it SCANNED, not the ids it delivered, because
 * serve-time filtering drops some rows (hidden, transient frames) and the
 * client must still advance past them or it would pull the same rows forever.
 *
 * The source is synchronous on purpose. The handoff from pages to live (see
 * hostResponder.ts) needs "query the final page and register the live cursor"
 * to be one section with no await in between, so a row committed during the
 * pull lands either in that page or in the first live frame.
 */

import {
  HOST_MAX_ENTRY_BYTES,
  HOST_MAX_PAGE_BYTES,
  HOST_MAX_PAGE_MESSAGES,
  type HostTranscriptEntry,
} from '@nimbalyst/collab-protocol';
import {
  shouldSyncMessageForSessionRoom,
  truncateContentForSync,
  wholeRowElisionMarker,
} from '../syncContentTruncator';
import { frameByteLength } from './pipe';

export interface TranscriptRow {
  seq: number;
  createdAt: number;
  source: string;
  direction: string;
  content: string;
  metadata?: Record<string, unknown>;
  hidden: boolean;
}

/** Committed rows only. Every read is a keyset query on `id`. */
export interface TranscriptSource {
  /** Highest row id in the session, 0 when it has none. */
  headSeq(sessionId: string): number;
  /** Up to `limit` rows with `seq > afterSeq`, ascending. */
  readAfter(sessionId: string, afterSeq: number, limit: number): TranscriptRow[];
  /** The `limit` rows immediately below `beforeSeq`, ascending. */
  readBefore(sessionId: string, beforeSeq: number, limit: number): TranscriptRow[];
  /** Whether row `seq` exists in this session with exactly this `createdAt`. */
  hasRow(sessionId: string, seq: number, createdAt: number): boolean;
}

/**
 * The serve-time projection the session room applies, so a host client sees
 * what a phone sees. Returns null for a row that is never shown.
 */
export function projectTranscriptRow(row: TranscriptRow): HostTranscriptEntry | null {
  if (!shouldSyncMessageForSessionRoom(row.source, row.metadata ?? null, row.content, row.hidden)) return null;
  const { content } = truncateContentForSync(row.content, row.source);
  const entry: HostTranscriptEntry = {
    seq: row.seq,
    createdAt: row.createdAt,
    source: row.source,
    direction: row.direction,
    content,
    ...(row.metadata ? { metadata: row.metadata } : {}),
    hidden: row.hidden,
  };
  if (frameByteLength(entry) <= HOST_MAX_ENTRY_BYTES) return entry;
  // Metadata can carry the size the content clamp did not see. One row must
  // never need a frame above the cap, so it goes out as the marker alone.
  const { metadata: _dropped, ...rest } = entry;
  return { ...rest, content: wholeRowElisionMarker(row.source, frameByteLength(row)) };
}

export function clampLimit(limit: number | undefined): number {
  if (!Number.isFinite(limit) || !limit || limit < 1) return HOST_MAX_PAGE_MESSAGES;
  return Math.min(Math.floor(limit), HOST_MAX_PAGE_MESSAGES);
}

export function clampBytes(maxBytes: number | undefined): number {
  if (!Number.isFinite(maxBytes) || !maxBytes || maxBytes < 1) return HOST_MAX_PAGE_BYTES;
  return Math.min(Math.floor(maxBytes), HOST_MAX_PAGE_BYTES);
}

/**
 * A page in the host's FILTERED order: every seq here (`oldestSeq`,
 * `newestSeq`, `prevSeq`) is a row the client is or was sent, so a client's
 * head is always a row it holds and a run of filtered rows never shows up as a
 * gap. `headSeq` is the session's highest row id, filtered or not, and is
 * informational only.
 */
export interface PageBody {
  messages: HostTranscriptEntry[];
  oldestSeq: number;
  newestSeq: number;
  prevSeq: number;
  hasOlder: boolean;
  hasNewer: boolean;
  headSeq: number;
}

/** A page plus the host-internal raw scan position, which never goes on the wire. */
export interface ScannedPage {
  body: PageBody;
  /** Highest raw row id examined. When `hasNewer` is false every row up to it was either sent or filtered. */
  scanEnd: number;
}

/** Rows read per keyset query while scanning past filtered rows. */
const SCAN_BATCH = 200;

function* scanForward(source: TranscriptSource, sessionId: string, afterSeq: number): Generator<TranscriptRow> {
  let cursor = afterSeq;
  for (;;) {
    const batch = source.readAfter(sessionId, cursor, SCAN_BATCH);
    for (const row of batch) yield row;
    if (batch.length < SCAN_BATCH) return;
    cursor = batch[batch.length - 1].seq;
  }
}

function* scanBackward(source: TranscriptSource, sessionId: string, beforeSeq: number): Generator<TranscriptRow> {
  let cursor = beforeSeq;
  for (;;) {
    const batch = source.readBefore(sessionId, cursor, SCAN_BATCH);
    for (let i = batch.length - 1; i >= 0; i--) yield batch[i];
    if (batch.length < SCAN_BATCH) return;
    cursor = batch[0].seq;
  }
}

/** The newest visible row strictly below `seq`, or 0. */
function visibleBelow(source: TranscriptSource, sessionId: string, seq: number): number {
  for (const row of scanBackward(source, sessionId, seq)) if (projectTranscriptRow(row)) return row.seq;
  return 0;
}

/** Whether any visible row lies strictly above `seq`. */
function visibleAbove(source: TranscriptSource, sessionId: string, seq: number): boolean {
  for (const row of scanForward(source, sessionId, seq)) if (projectTranscriptRow(row)) return true;
  return false;
}

function entrySize(entry: HostTranscriptEntry): number {
  return frameByteLength(entry) + 1;
}

/**
 * Visible rows after `cursor`, oldest first, scanning past filtered rows until
 * the page is full or the head is reached. Used for `open` with a valid
 * anchor, `pull newer` and live delivery. `hasNewer` is exact: true only when a
 * visible row was left out, so a client never pulls into an empty page.
 */
export function readNewerPage(source: TranscriptSource, sessionId: string, cursor: number, limit: number, maxBytes: number): ScannedPage {
  const messages: HostTranscriptEntry[] = [];
  let bytes = 0;
  let scanEnd = cursor;
  let hasNewer = false;
  for (const row of scanForward(source, sessionId, cursor)) {
    const entry = projectTranscriptRow(row);
    if (entry) {
      const size = entrySize(entry);
      // Always at least one, so a single large row still makes progress.
      if (messages.length >= limit || (messages.length > 0 && bytes + size > maxBytes)) { hasNewer = true; break; }
      messages.push(entry);
      bytes += size;
    }
    scanEnd = row.seq;
  }
  const oldestSeq = messages[0]?.seq ?? cursor;
  return {
    body: {
      messages,
      oldestSeq,
      newestSeq: messages.at(-1)?.seq ?? cursor,
      prevSeq: cursor,
      hasOlder: visibleBelow(source, sessionId, messages[0]?.seq ?? cursor + 1) > 0,
      hasNewer,
      headSeq: source.headSeq(sessionId),
    },
    scanEnd,
  };
}

/** Visible rows below `beforeSeq` (or the newest ones when it is null), oldest first. */
export function readOlderPage(source: TranscriptSource, sessionId: string, beforeSeq: number | null, limit: number, maxBytes: number): ScannedPage {
  const headSeq = source.headSeq(sessionId);
  const upper = beforeSeq ?? headSeq + 1;
  const newestFirst: HostTranscriptEntry[] = [];
  let bytes = 0;
  let prevSeq = 0;
  for (const row of scanBackward(source, sessionId, upper)) {
    const entry = projectTranscriptRow(row);
    if (!entry) continue;
    const size = entrySize(entry);
    // Keep the rows nearest the cursor when the budget runs out; the first
    // visible row left out is the page's `prevSeq`.
    if (newestFirst.length >= limit || (newestFirst.length > 0 && bytes + size > maxBytes)) { prevSeq = row.seq; break; }
    newestFirst.push(entry);
    bytes += size;
  }
  const messages = newestFirst.reverse();
  const newestSeq = messages.at(-1)?.seq ?? 0;
  return {
    body: {
      messages,
      oldestSeq: messages[0]?.seq ?? 0,
      newestSeq,
      prevSeq,
      hasOlder: prevSeq > 0,
      hasNewer: beforeSeq === null ? false : visibleAbove(source, sessionId, newestSeq || upper - 1),
      headSeq,
    },
    // Only meaningful for the newest page, where every row up to the head was scanned or is newer than any visible one.
    scanEnd: beforeSeq === null ? headSeq : newestSeq,
  };
}
