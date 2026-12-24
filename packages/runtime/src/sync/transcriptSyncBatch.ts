import type { IndexTranscriptSyncBatchMessage, IndexTranscriptSyncUpdate, MAX_TRANSCRIPT_SYNC_BATCH } from '@nimbalyst/collab-protocol';

/**
 * The contract's frame limit, held locally: a Node-condition consumer of a
 * stale collab-protocol `dist/` sees the runtime import as undefined. Typed as
 * the contract's literal, so a change there fails the typecheck here.
 */
const FRAME_LIMIT: typeof MAX_TRANSCRIPT_SYNC_BATCH = 500;

/**
 * Mark-only publication of the "transcript not synced" mark (NIM-7951).
 *
 * The mark is a plaintext server column, set in bulk by `indexTranscriptSyncBatch`
 * without reading or writing the encrypted client-metadata blob. This module
 * coalesces the updates one task makes (a project exclusion, 900 settlements
 * reported in one loop) into frames of at most MAX_TRANSCRIPT_SYNC_BATCH rows,
 * and remembers which frames the server has not acknowledged yet.
 *
 * There is no timer here, by decision: an Effort 3 rerun timer looped a sync
 * pass every 5 seconds. A frame that is never acknowledged is not retried on
 * its own. Its rows are handed back when the socket closes and re-evaluated
 * once, against the server mirror, after the reconnected socket has caught up
 * (`onCaughtUp`); only rows whose server mark still differs from local policy
 * are sent again. A refusal leaves the rows divergent for the next ordinary
 * sync pass, which recomputes the same divergence from the mirror. Every send
 * therefore happens in response to an event that exists without the mark.
 *
 * An explicit request (`request`) is not pruned by the mirror, which trails
 * this desktop's own writes; each comes from an existing caller (R8).
 *
 * Bounds: at most one unacknowledged record per session (a newer frame for a
 * session takes it out of the older record, R6), so a connection that never
 * acknowledges holds at most one id per session; a handed-back row is
 * re-evaluated once per caught-up connection.
 */

export interface TranscriptSyncBatchDeps {
  /** Hands a frame to the socket. False when there is no open socket to send on. */
  send(frame: IndexTranscriptSyncBatchMessage): boolean;
  newRequestId(): string;
  /**
   * After a reconnect has caught up: the mark this device would send for the
   * session now, or undefined when it no longer would (another host, no row).
   */
  desiredMark(sessionId: string): boolean | undefined;
  /**
   * After a reconnect has caught up: the server's marks from the complete
   * mirror, or undefined when the mirror is not complete yet. A session absent
   * from the map has no server row.
   */
  serverMarks(): ReadonlyMap<string, boolean> | undefined;
  maxPerFrame?: number;
}

export interface TranscriptSyncBatch {
  /** Queue updates; sent together at the end of the current task. Later values for a session win. */
  enqueue(updates: readonly IndexTranscriptSyncUpdate[]): void;
  /** The server applied a frame. */
  onAck(requestId: string): boolean;
  /** The server refused a frame, or with no id every unacknowledged frame (a rate-limit window). Rows stay divergent until the next sync pass. */
  onRefused(requestId?: string): boolean;
  /** The socket closed: unsent and unacknowledged rows wait for `onCaughtUp`. */
  onSocketClose(): void;
  /** A connection has read the server's current rows. Re-sends rows handed back at close that still differ. */
  onCaughtUp(): void;
  /** Hand rows to the next `onCaughtUp` as recovery, as a close does: re-sent only if the mirror still differs. */
  reconsider(sessionIds: Iterable<string>): void;
  /**
   * An explicit mark request (settlement, opted-out selection): held until the
   * next `onCaughtUp`, then sent at its current desired value even when the
   * mirror already agrees, because the mirror trails this desktop's own writes (R8).
   */
  request(sessionIds: Iterable<string>): void;
  /** Sign-out or account switch: forget everything. */
  reset(): void;
  /** For tests and logs. */
  state(): { queued: number; inFlight: number; unconfirmed: number };
}

export function createTranscriptSyncBatch(deps: TranscriptSyncBatchDeps): TranscriptSyncBatch {
  const maxPerFrame = Math.max(1, Math.min(deps.maxPerFrame ?? FRAME_LIMIT, FRAME_LIMIT));
  let queued = new Map<string, boolean>();
  let flushScheduled = false;
  let epoch = 0;
  const inFlight = new Map<string, Set<string>>();
  /** The one unacknowledged record each session is in. */
  const owner = new Map<string, string>();
  const unconfirmed = new Set<string>();
  /** Explicit requests awaiting a caught-up connection; kept across a close, cleared by reset. */
  const requested = new Set<string>();

  function settle(requestId: string): boolean {
    const ids = inFlight.get(requestId);
    if (!ids) return false;
    for (const id of ids) owner.delete(id);
    return inFlight.delete(requestId);
  }

  function flush(): void {
    flushScheduled = false;
    const updates = [...queued].map(([sessionId, transcriptSyncDisabled]) => ({ sessionId, transcriptSyncDisabled }));
    queued = new Map();
    for (let i = 0; i < updates.length; i += maxPerFrame) {
      const chunk = updates.slice(i, i + maxPerFrame);
      const requestId = deps.newRequestId();
      if (!deps.send({ type: 'indexTranscriptSyncBatch', requestId, updates: chunk })) {
        // No socket: the reconnect re-evaluates these instead.
        for (const update of chunk) unconfirmed.add(update.sessionId);
        continue;
      }
      console.log('[CollabV3] Sending transcript-sync mark batch:', chunk.length, 'rows, requestId', requestId);
      for (const { sessionId } of chunk) {
        const older = owner.get(sessionId);
        const olderIds = older === undefined ? undefined : inFlight.get(older);
        olderIds?.delete(sessionId);
        if (olderIds?.size === 0) inFlight.delete(older!);
        owner.set(sessionId, requestId);
      }
      inFlight.set(requestId, new Set(chunk.map(update => update.sessionId)));
    }
  }

  return {
    enqueue(updates) {
      if (updates.length === 0) return;
      for (const update of updates) queued.set(update.sessionId, update.transcriptSyncDisabled);
      if (flushScheduled) return;
      flushScheduled = true;
      const scheduledIn = epoch;
      queueMicrotask(() => { if (scheduledIn === epoch) flush(); });
    },
    onAck(requestId) {
      return settle(requestId);
    },
    onRefused(requestId) {
      if (requestId !== undefined) return settle(requestId);
      const had = inFlight.size > 0;
      inFlight.clear();
      owner.clear();
      return had;
    },
    onSocketClose() {
      for (const ids of inFlight.values()) for (const id of ids) unconfirmed.add(id);
      for (const id of queued.keys()) unconfirmed.add(id);
      inFlight.clear();
      owner.clear();
      queued = new Map();
      flushScheduled = false;
      epoch++;
    },
    onCaughtUp() {
      if (unconfirmed.size === 0 && requested.size === 0) return;
      const server = deps.serverMarks();
      if (!server) return; // Not caught up yet; the next completed read tries again.
      const resend: IndexTranscriptSyncUpdate[] = [];
      for (const sessionId of new Set([...requested, ...unconfirmed])) {
        // Both kinds drop rows the server lacks and rows this device does not host.
        const desired = deps.desiredMark(sessionId);
        if (desired === undefined || !server.has(sessionId)) continue;
        // Only recovery is pruned by the mirror; an explicit request states its value.
        if (requested.has(sessionId) || (server.get(sessionId) === true) !== desired) resend.push({ sessionId, transcriptSyncDisabled: desired });
      }
      // Each row is evaluated once per caught-up connection.
      unconfirmed.clear();
      requested.clear();
      this.enqueue(resend);
    },
    reconsider(sessionIds) {
      for (const id of sessionIds) unconfirmed.add(id);
    },
    request(sessionIds) {
      for (const id of sessionIds) requested.add(id);
    },
    reset() {
      queued = new Map();
      flushScheduled = false;
      epoch++;
      inFlight.clear();
      owner.clear();
      unconfirmed.clear();
      requested.clear();
    },
    state() {
      return { queued: queued.size, inFlight: inFlight.size, unconfirmed: unconfirmed.size };
    },
  };
}
