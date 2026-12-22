/**
 * The transcript projection of one watched host session, with a memory bound.
 *
 * The rows come from the client's cached range (bounded by the cache) plus
 * any older rows a window loaded (bounded below). A private
 * `TranscriptRuntime` turns them into view messages. It keeps the events of
 * every row it was given, so a range that keeps appending while its front is
 * trimmed would grow it without limit; the projection is therefore rebuilt
 * from the rows held now once the rows it has dropped since its last build
 * exceed one cache's worth (rows or bytes). Between rebuilds only rows newer
 * than the last pass are processed, and the view keeps showing rows trimmed
 * from the front since the build (real, contiguous history; at most one
 * bound's worth of them).
 *
 * Pure apart from the runtime; no Electron import.
 */

import type { HostTranscriptEntry } from '@nimbalyst/collab-protocol';
import { TranscriptRuntime } from '@nimbalyst/runtime/ai/server/transcript/TranscriptRuntime';
import type { RawMessage } from '@nimbalyst/runtime/ai/server/transcript/TranscriptTransformer';
import type { SessionData } from '@nimbalyst/runtime/ai/server/types';
import { HOST_CACHE_MAX_BYTES, HOST_CACHE_MAX_ROWS } from '@nimbalyst/runtime/sync/hostSession/fileHostClientStore';

export interface HostProjectionBounds {
  /** Rows a view holds at most (cached tail plus loaded older rows); also the rebuild slack. */
  maxRows: number;
  /** Bytes of row content a view holds at most; also the rebuild slack. */
  maxBytes: number;
}

/** The same bounds as the cached tail: a view holds at most one cache's worth. */
export const HOST_VIEW_BOUNDS: HostProjectionBounds = { maxRows: HOST_CACHE_MAX_ROWS, maxBytes: HOST_CACHE_MAX_BYTES };

export interface HostProjectionInput {
  /** The desktop session key; rows are projected under it. */
  key: string;
  provider: string;
  epoch: string;
  /** Older rows (if any) then the cached range, ascending by seq. */
  rows: readonly HostTranscriptEntry[];
  /** Changes whenever the older rows are replaced, so the projection starts over. */
  olderVersion: number;
}

export function rowBytes(row: HostTranscriptEntry): number {
  return row.content.length;
}

interface Built {
  runtime: TranscriptRuntime;
  rows: RawMessage[];
  epoch: string;
  olderVersion: number;
  provider: string;
  /** Oldest seq the runtime was given rows from. */
  from: number;
  /** The oldest row it was built from: it shows every row from here, including rows trimmed since. */
  builtFrom: number;
  /** Newest seq given to the runtime. */
  cursor: number;
  heldBytes: number;
  /** Rows and bytes given to this runtime since it was built. */
  processed: number;
  processedBytes: number;
}

export class HostProjection {
  private built: Built | null = null;
  /** How many times the runtime was built; for tests. */
  builds = 0;

  constructor(private readonly bounds: HostProjectionBounds = HOST_VIEW_BOUNDS) {}

  /** What the runtime holds events for now, against what is shown. For tests and logs. */
  stats(): { held: number; processed: number; heldBytes: number; processedBytes: number; builtFrom: number } {
    const b = this.built;
    return b ? { held: b.rows.length, processed: b.processed, heldBytes: b.heldBytes, processedBytes: b.processedBytes, builtFrom: b.builtFrom } : { held: 0, processed: 0, heldBytes: 0, processedBytes: 0, builtFrom: 0 };
  }

  reset(): void {
    this.built = null;
  }

  async project(input: HostProjectionInput): Promise<SessionData['messages']> {
    const rows = input.rows;
    if (rows.length === 0) { this.built = null; return []; }
    const first = rows[0].seq;
    const newest = rows[rows.length - 1].seq;
    let b = this.built;
    // Rows older than what is held now are dropped from the source first, so
    // the bound below compares against what is held after this pass.
    if (b) {
      let drop = 0;
      while (drop < b.rows.length && b.rows[drop].id < first) { b.heldBytes -= b.rows[drop].content.length; drop++; }
      if (drop > 0) b.rows.splice(0, drop);
    }
    // Rebuilt for a first pass, another epoch, other older rows, another
    // provider, a newest row that went back, rows older than the projected
    // span (they would be skipped), a gap after it (the old span is not this
    // history any more), or more than one cache's worth dropped since the
    // last build (the memory bound). Front trimming within the span, and rows
    // past the cursor, extend it.
    if (
      !b || b.epoch !== input.epoch || b.olderVersion !== input.olderVersion || b.provider !== input.provider
      || newest < b.cursor || first < b.from || first > b.cursor + 1
      || b.processed - b.rows.length > this.bounds.maxRows
      || b.processedBytes - b.heldBytes > this.bounds.maxBytes
    ) {
      const held: RawMessage[] = [];
      const runtime = new TranscriptRuntime({ getMessages: async (_id, afterId) => held.filter((row) => afterId === undefined || row.id > afterId) }, { cacheCap: 1 });
      b = { runtime, rows: held, epoch: input.epoch, olderVersion: input.olderVersion, provider: input.provider, from: first, builtFrom: first, cursor: first - 1, heldBytes: 0, processed: 0, processedBytes: 0 };
      this.built = b;
      this.builds++;
    }
    for (const row of rows) {
      if (row.seq <= b.cursor) continue;
      b.rows.push({ id: row.seq, sessionId: input.key, source: row.source, direction: row.direction as RawMessage['direction'], content: row.content, createdAt: new Date(row.createdAt), ...(row.metadata ? { metadata: row.metadata } : {}), hidden: row.hidden });
      b.cursor = row.seq;
      b.processed++;
      b.processedBytes += rowBytes(row);
      b.heldBytes += rowBytes(row);
    }
    b.from = Math.max(b.from, first);
    return b.runtime.getViewMessages(input.key, b.provider);
  }
}
