/**
 * Prompt image retention -- the main-process half.
 *
 * The row rewrite runs inside the SQLite worker on the background lane (see
 * `database/promptImageRetentionPass.ts`); this module owns everything around
 * it that must hold across requests:
 *
 *   - The preview. `preview` walks the table read-only and keeps the ids of
 *     the rows it counted. `run` accepts only that preview's id and revisits
 *     exactly those rows, so the user confirms what is removed rather than
 *     "whatever is old by the time the click lands": a row that was skipped
 *     at preview time (its session was running) stays out even if it has
 *     since become eligible, and a counted row whose session has since become
 *     active is skipped. A preview is single-use, superseded by a newer one,
 *     and expires after `PREVIEW_TTL_MS`.
 *   - Serialization. One walk at a time, manual or scheduled; a second
 *     request is refused rather than queued behind a multi-minute walk.
 *   - The backup gate. Removal is irreversible in the live database, so it
 *     runs only after a verified backup exists (destructive-data-paths rule).
 *     Coverage is judged by scope, not age: the backup must have been taken
 *     after the walk fixed its highest row id, because a session imported with
 *     old dates after the newest backup is old enough to qualify yet is in no
 *     backup. If one cannot be verified, nothing is removed.
 *   - The scheduled pass never makes a backup. It previews first; when
 *     something qualifies it records the scope (when its ceiling was fixed and
 *     the ceiling id) and waits for the app's ordinary backup -- periodic or
 *     on quit -- to be taken after that moment, then applies exactly that
 *     scope. A failed or missing backup costs nothing but a status read the
 *     next day. It re-reads the policy between requests and stops, keeping
 *     its progress, once the user picks Forever or a longer window. Rows it
 *     cannot touch yet (inside the window, or in a running session) are kept
 *     on a bounded deferred list and revisited, so the advancing cursor leaves
 *     no hole. Progress is written at most every `PERSIST_INTERVAL_MS`, and the
 *     cursor carries the identity of the row at it: if that row changed, the
 *     database was restored or replaced and the cursor starts over.
 *   - Bounded requests. Each worker request walks at most
 *     `ROWS_PER_REQUEST` ids and a payload byte budget, so it finishes inside
 *     the proxy's 60s request timeout on a multi-gigabyte database, and the
 *     walk pauses between requests so foreground queries interleave.
 *   - Cache invalidation. Transcripts are projected from raw rows into an
 *     in-memory cache; affected sessions are evicted so the next read shows
 *     the marker instead of the cached image.
 *
 * Counting: `payloadCopies` is every inline copy of image bytes removed (one
 * picture can be saved more than once, e.g. in a prompt row and in the
 * provider's echo of it). `imageCount` is distinct pictures, keyed by a hash of
 * the bytes, which is what a person means by "images".
 */

export const PROMPT_IMAGE_PREVIEW_WINDOWS: readonly number[] = [30, 90, 180];

/** Rows examined per worker request; see the header. */
export const PROMPT_IMAGE_ROWS_PER_REQUEST = 20_000;
/** How long a preview may be confirmed. */
export const PREVIEW_TTL_MS = 15 * 60 * 1000;
const INTER_REQUEST_DELAY_MS = 250;
/**
 * Most rows the scheduled pass keeps deferred. Reaching it stops the cursor
 * before the row that did not fit rather than dropping that row.
 */
export const PROMPT_IMAGE_MAX_DEFERRED = 5000;
/** Least time between progress writes to the settings file during a scheduled walk. */
export const PERSIST_INTERVAL_MS = 30_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface PromptImageChunkRequest {
  /** `preview` counts without writing; `apply` rewrites. */
  mode: 'preview' | 'apply';
  /** Rows created before this are eligible. */
  cutoffIso: string;
  /** Inclusive id ceiling. Omit on the first range request to fix it. */
  maxId?: number;
  startAfterId: number;
  /** Id span one request may walk. */
  maxRows: number;
  /** Date stamped into the marker. */
  stampIso: string;
  /**
   * Revisit exactly these ids (ascending) instead of walking a range. Used for
   * rows an earlier scheduled run deferred.
   */
  ids?: number[];
  /**
   * Scheduled pass: report image rows that do not qualify yet (inside the
   * window, future-dated, or in a running/waiting session) in `deferredIds`,
   * so the cursor can move past them without leaving them behind for good.
   */
  deferIneligible?: boolean;
  /** Cap on `deferredIds` for this request; reaching it ends the request. */
  maxDeferred?: number;
  /** Payload chars (content + metadata) one request may load. */
  maxPayloadBytes?: number;
  /** Payload bytes one lane turn may read (probe or load) before yielding. Tests shrink it. */
  lanePayloadBudget?: number;
  /**
   * Report the identity of the newest row at or below this id in `anchor`.
   * Range requests always report it for their `lastId`.
   */
  anchorAtOrBelow?: number;
}

/**
 * Identity of one row, kept with the scheduled cursor. If the row at or below
 * the cursor id no longer matches, the database was restored or replaced (ids
 * below the cursor may now be different rows), so the cursor starts over.
 */
export interface PromptImageRowAnchor {
  id: number;
  createdAt: string;
  sessionId: string;
}

export interface PromptImageChunkResult {
  scannedRows: number;
  rowsRewritten: number;
  payloadCopies: number;
  payloadBytes: number;
  /** One key per copy; equal keys are the same picture. */
  imageKeys: string[];
  sessionIds: string[];
  /** Image rows seen that do not qualify yet; see `deferIneligible`. */
  deferredIds: number[];
  /** True when `maxDeferred` was reached; the walk must not move past `lastId`. */
  deferralFull: boolean;
  /** Rows whose payload was read in SQL to test for image data. */
  rowsProbed: number;
  /** Rows loaded into the worker and parsed. */
  rowsLoaded: number;
  /**
   * Ids of the rows this request counted (preview) or rewrote (apply). A
   * manual preview keeps them, and Apply touches only those rows.
   */
  matchedIds: number[];
  /** See `anchorAtOrBelow`; null when there is no such row. */
  anchor: PromptImageRowAnchor | null;
  /** Highest id examined (range mode) or last id handled (ids mode). */
  lastId: number;
  /** The ceiling in effect for this request. */
  maxId: number;
  done: boolean;
}

export interface PromptImageRetentionRunner {
  promptImageRetentionChunk(req: PromptImageChunkRequest): Promise<PromptImageChunkResult>;
}

export type BackupCheck = { ok: true } | { ok: false; error: string };

export interface PromptImageRetentionControllerDeps {
  /** Null on a backend without the pass (PGLite). */
  getRunner: () => PromptImageRetentionRunner | null;
  /**
   * Establish a verified backup taken at or after `notBefore` (epoch ms), the
   * moment the walk fixed the rows in scope.
   */
  ensureVerifiedBackup: (notBefore: number) => Promise<BackupCheck>;
  /**
   * Scheduled pass only: whether the newest verified backup was taken at or
   * after `notBefore`. Never makes a backup.
   */
  hasVerifiedBackupSince: (notBefore: number) => Promise<boolean>;
  invalidateSessions: (sessionIds: string[]) => Promise<void>;
  now?: () => number;
  newId?: () => string;
  sleep?: (ms: number) => Promise<void>;
  log?: (level: 'info' | 'warn', msg: string) => void;
}

export interface PromptImagePreviewResponse {
  success: boolean;
  unsupported?: boolean;
  previewId?: string;
  imageCount: number;
  payloadCopies?: number;
  payloadBytes: number;
  retentionDays?: number;
  cutoffIso?: string;
  error?: string;
}

export interface PromptImageRunResponse {
  success: boolean;
  unsupported?: boolean;
  imageCount: number;
  payloadCopies?: number;
  payloadBytes: number;
  rowsRewritten?: number;
  sessionsAffected?: number;
  error?: string;
}

interface StoredPreview {
  id: string;
  retentionDays: number;
  cutoffIso: string;
  maxId: number;
  /**
   * The rows the preview counted. Apply touches only these, so it can never
   * remove more than the user confirmed: a row skipped at preview time (its
   * session was running) stays out even if the session has since gone idle.
   */
  matchedIds: number[];
  /** When the preview fixed `maxId`; the backup must postdate it. */
  scopeFixedAt: number;
  createdAt: number;
}

interface WalkTotals {
  rowsRewritten: number;
  payloadCopies: number;
  payloadBytes: number;
  imageKeys: Set<string>;
  sessionIds: Set<string>;
  deferredIds: number[];
  deferralFull: boolean;
  /** The walk stopped because `shouldContinue` said so. */
  stopped: boolean;
  lastId: number;
  maxId: number;
  /** Anchor reported by the last range request. */
  anchor: PromptImageRowAnchor | null;
  matchedIds: number[];
}

/** A scheduled scope waiting for an ordinary backup to cover it. */
export interface PendingPromptImageScope {
  /** When the preview fixed `maxId`; a covering backup is stamped at or after it. */
  scopeFixedAt: number;
  /** Highest id in scope. */
  maxId: number;
}

/** Persisted state of the scheduled pass. */
export interface ScheduledPromptImageState {
  /** Every id at or below this has been examined. */
  cursor: number;
  /** Image rows examined that did not qualify yet. */
  deferred: number[];
  /** Identity of the newest row at or below `cursor` when it was saved. */
  anchor: PromptImageRowAnchor | null;
  pending: PendingPromptImageScope | null;
}

export interface ScheduledRunResult {
  ran: boolean;
  reason?: 'forever' | 'unsupported' | 'busy' | 'waiting-for-backup' | 'policy-changed';
  payloadCopies?: number;
  payloadBytes?: number;
  /** The cursor was reset because the database no longer matched it. */
  reset?: boolean;
}

function sameAnchor(a: PromptImageRowAnchor | null, b: PromptImageRowAnchor | null): boolean {
  return !!a && !!b && a.id === b.id && a.createdAt === b.createdAt && a.sessionId === b.sessionId;
}

interface WalkOptions {
  onRequestDone?: (res: PromptImageChunkResult, totals: WalkTotals) => void;
  shouldContinue?: () => boolean;
  /** Deferred ids this walk may add (scheduled pass). */
  deferCap?: number;
}

export const UNSUPPORTED_BACKEND_MESSAGE =
  'Removing saved prompt images needs the SQLite database backend, which this install is not using.';

function emptyTotals(startAfterId: number): WalkTotals {
  return {
    rowsRewritten: 0,
    payloadCopies: 0,
    payloadBytes: 0,
    imageKeys: new Set(),
    sessionIds: new Set(),
    deferredIds: [],
    deferralFull: false,
    stopped: false,
    lastId: startAfterId,
    maxId: 0,
    anchor: null,
    matchedIds: [],
  };
}

function addResult(totals: WalkTotals, res: PromptImageChunkResult): void {
  totals.rowsRewritten += res.rowsRewritten;
  totals.payloadCopies += res.payloadCopies;
  totals.payloadBytes += res.payloadBytes;
  for (const k of res.imageKeys) totals.imageKeys.add(k);
  for (const s of res.sessionIds) totals.sessionIds.add(s);
  totals.deferredIds.push(...res.deferredIds);
  if (res.deferralFull) totals.deferralFull = true;
  if (res.anchor !== undefined) totals.anchor = res.anchor;
  if (Array.isArray(res.matchedIds)) totals.matchedIds.push(...res.matchedIds);
}

export function createPromptImageRetentionController(deps: PromptImageRetentionControllerDeps) {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? (() => `piv-${now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = deps.log ?? (() => {});

  let busy = false;
  let preview: StoredPreview | null = null;

  /** Walk an id range in bounded requests. */
  async function walk(
    runner: PromptImageRetentionRunner,
    base: Omit<PromptImageChunkRequest, 'startAfterId' | 'maxRows' | 'ids' | 'maxDeferred'>,
    startAfterId: number,
    opts: WalkOptions = {},
  ): Promise<WalkTotals> {
    const totals = emptyTotals(startAfterId);
    let maxId = base.maxId;
    for (let first = true; ; first = false) {
      if (opts.shouldContinue && !opts.shouldContinue()) {
        totals.stopped = true;
        return totals;
      }
      if (!first) await sleep(INTER_REQUEST_DELAY_MS);
      const res = await runner.promptImageRetentionChunk({
        ...base,
        maxId,
        startAfterId: totals.lastId,
        maxRows: PROMPT_IMAGE_ROWS_PER_REQUEST,
        ...(opts.deferCap !== undefined ? { maxDeferred: Math.max(0, opts.deferCap - totals.deferredIds.length) } : {}),
      });
      maxId = res.maxId;
      totals.maxId = res.maxId;
      addResult(totals, res);
      // A request that examined nothing and is not done would spin forever.
      if (res.lastId <= totals.lastId && !res.done) {
        throw new Error(`prompt image walk made no progress after id ${totals.lastId}`);
      }
      totals.lastId = Math.max(totals.lastId, res.lastId);
      opts.onRequestDone?.(res, totals);
      if (res.done) return totals;
    }
  }

  /** Revisit specific ids (deferred rows) in bounded requests. */
  async function walkIds(
    runner: PromptImageRetentionRunner,
    base: Omit<PromptImageChunkRequest, 'startAfterId' | 'maxRows' | 'ids' | 'maxId'>,
    ids: number[],
    opts: WalkOptions = {},
  ): Promise<WalkTotals> {
    const totals = emptyTotals(0);
    let remaining = [...ids].sort((a, b) => a - b);
    for (let first = true; remaining.length > 0; first = false) {
      if (opts.shouldContinue && !opts.shouldContinue()) {
        totals.stopped = true;
        return totals;
      }
      if (!first) await sleep(INTER_REQUEST_DELAY_MS);
      const res = await runner.promptImageRetentionChunk({
        ...base,
        ids: remaining,
        startAfterId: 0,
        maxRows: remaining.length,
      });
      addResult(totals, res);
      const handledThrough = res.done ? Number.POSITIVE_INFINITY : res.lastId;
      const next = remaining.filter((id) => id > handledThrough);
      if (next.length === remaining.length) {
        throw new Error('prompt image revisit made no progress');
      }
      remaining = next;
      totals.lastId = Math.max(totals.lastId, res.lastId);
      opts.onRequestDone?.(res, totals);
    }
    return totals;
  }

  async function invalidate(sessionIds: Set<string>): Promise<void> {
    if (sessionIds.size === 0) return;
    try {
      await deps.invalidateSessions([...sessionIds]);
    } catch (err) {
      // The rows are already rewritten; a stale cache shows the image until the
      // session is evicted or the app restarts. Worth a warning, not a failure.
      log('warn', `[PromptImageRetention] cache invalidation failed: ${String(err)}`);
    }
  }

  return {
    async preview(opts: { retentionDays: number }): Promise<PromptImagePreviewResponse> {
      const runner = deps.getRunner();
      if (!runner) {
        return { success: false, unsupported: true, imageCount: 0, payloadBytes: 0, error: UNSUPPORTED_BACKEND_MESSAGE };
      }
      const retentionDays = opts?.retentionDays;
      if (!PROMPT_IMAGE_PREVIEW_WINDOWS.includes(retentionDays)) {
        return {
          success: false,
          imageCount: 0,
          payloadBytes: 0,
          error: `retentionDays must be one of ${PROMPT_IMAGE_PREVIEW_WINDOWS.join(', ')}; got ${String(retentionDays)}`,
        };
      }
      if (busy) {
        return { success: false, imageCount: 0, payloadBytes: 0, error: 'A prompt image cleanup is already running.' };
      }
      busy = true;
      // A new preview supersedes any earlier one, even if this one fails.
      preview = null;
      try {
        const startedAt = now();
        const cutoffIso = new Date(startedAt - retentionDays * DAY_MS).toISOString();
        const totals = await walk(runner, { mode: 'preview', cutoffIso, stampIso: new Date(startedAt).toISOString() }, 0);
        const id = newId();
        preview = {
          id,
          retentionDays,
          cutoffIso,
          maxId: totals.maxId,
          matchedIds: totals.matchedIds,
          scopeFixedAt: startedAt,
          createdAt: now(),
        };
        return {
          success: true,
          previewId: id,
          imageCount: totals.imageKeys.size,
          payloadCopies: totals.payloadCopies,
          payloadBytes: totals.payloadBytes,
          retentionDays,
          cutoffIso,
        };
      } catch (err) {
        return { success: false, imageCount: 0, payloadBytes: 0, error: String(err) };
      } finally {
        busy = false;
      }
    },

    async run(opts: { previewId: string }): Promise<PromptImageRunResponse> {
      const runner = deps.getRunner();
      if (!runner) {
        return { success: false, unsupported: true, imageCount: 0, payloadBytes: 0, error: UNSUPPORTED_BACKEND_MESSAGE };
      }
      if (busy) {
        return { success: false, imageCount: 0, payloadBytes: 0, error: 'A prompt image cleanup is already running.' };
      }
      const p = preview;
      if (!p || !opts?.previewId || p.id !== opts.previewId) {
        return { success: false, imageCount: 0, payloadBytes: 0, error: 'This preview is no longer current. Preview again before removing images.' };
      }
      if (now() - p.createdAt > PREVIEW_TTL_MS) {
        preview = null;
        return { success: false, imageCount: 0, payloadBytes: 0, error: 'This preview expired. Preview again before removing images.' };
      }
      busy = true;
      // Single use, consumed before anything is written.
      preview = null;
      try {
        // Nothing was counted, so there is nothing to remove or back up for.
        if (p.matchedIds.length === 0) {
          return { success: true, imageCount: 0, payloadCopies: 0, payloadBytes: 0, rowsRewritten: 0, sessionsAffected: 0 };
        }
        const backup = await deps.ensureVerifiedBackup(p.scopeFixedAt);
        if (!backup.ok) {
          return {
            success: false,
            imageCount: 0,
            payloadBytes: 0,
            error: `No images were removed: a verified backup could not be made first (${backup.error}).`,
          };
        }
        // Only the rows the preview counted, revisited by id at the preview's
        // cutoff. The worker re-checks each one, so a row whose session became
        // active since the preview is skipped, and nothing outside the list is
        // ever read.
        const totals = await walkIds(
          runner,
          { mode: 'apply', cutoffIso: p.cutoffIso, stampIso: new Date(now()).toISOString() },
          p.matchedIds,
        );
        await invalidate(totals.sessionIds);
        log(
          'info',
          `[PromptImageRetention] manual pass removed ${totals.payloadCopies} copies (${totals.imageKeys.size} images, `
            + `${totals.payloadBytes} bytes) from ${totals.rowsRewritten} rows in ${totals.sessionIds.size} sessions`,
        );
        return {
          success: true,
          imageCount: totals.imageKeys.size,
          payloadCopies: totals.payloadCopies,
          payloadBytes: totals.payloadBytes,
          rowsRewritten: totals.rowsRewritten,
          sessionsAffected: totals.sessionIds.size,
        };
      } catch (err) {
        return { success: false, imageCount: 0, payloadBytes: 0, error: String(err) };
      } finally {
        busy = false;
      }
    },

    /**
     * The daily background pass. A no-op at Forever (0), which is the default,
     * so expiration happens only after the user opts in. Never makes a backup.
     *
     * 0. If the row at the saved cursor is not the row saved with it, the
     *    database was restored or replaced: start over from id 0.
     * 1. Without a pending scope, preview (read-only): revisit the deferred
     *    rows and walk from the cursor to a ceiling fixed now. If nothing
     *    qualifies, save the new cursor and deferred list and stop. Otherwise
     *    save the scope as pending.
     * 2. With a pending scope, apply only once the newest verified backup was
     *    taken after the scope was fixed; until then, wait for the next
     *    ordinary backup. Applying never goes past the pending ceiling.
     *
     * `shouldContinue` is consulted before every request; when it says stop
     * (Forever, or a longer window) the walk ends with its progress saved.
     * `state` is updated in place and handed to `persist`, at most every
     * `PERSIST_INTERVAL_MS` during a walk and always when a phase ends.
     */
    async runScheduled(opts: {
      retentionDays: number;
      state: ScheduledPromptImageState;
      persist: (state: ScheduledPromptImageState) => void;
      shouldContinue: () => boolean;
    }): Promise<ScheduledRunResult> {
      if (!(opts.retentionDays > 0)) return { ran: false, reason: 'forever' };
      const runner = deps.getRunner();
      if (!runner) return { ran: false, reason: 'unsupported' };
      if (busy) return { ran: false, reason: 'busy' };
      busy = true;
      const { state } = opts;
      let lastPersist = now();
      const persistNow = () => {
        lastPersist = now();
        opts.persist(state);
      };
      const persistThrottled = () => {
        if (now() - lastPersist >= PERSIST_INTERVAL_MS) persistNow();
      };
      try {
        const startedAt = now();
        const cutoffIso = new Date(startedAt - opts.retentionDays * DAY_MS).toISOString();
        const stampIso = new Date(startedAt).toISOString();
        const common = { cutoffIso, stampIso, deferIneligible: true };
        const walkOpts = { shouldContinue: opts.shouldContinue };

        // 0. Is the cursor still about this database? Deferred ids sit at or
        // below the cursor, so at cursor 0 there is nothing to verify (and a
        // scope recorded from 0 has no anchor yet).
        let reset = false;
        if (state.cursor > 0) {
          let matches = false;
          if (state.anchor) {
            const probe = await runner.promptImageRetentionChunk({
              ...common,
              mode: 'preview',
              ids: [],
              startAfterId: 0,
              maxRows: 1,
              anchorAtOrBelow: state.anchor.id,
            });
            matches = sameAnchor(probe.anchor, state.anchor);
          }
          if (!matches) {
            log('warn', '[PromptImageRetention] database no longer matches the saved cursor; starting over');
            state.cursor = 0;
            state.deferred = [];
            state.anchor = null;
            state.pending = null;
            reset = true;
            persistNow();
          }
        }

        // 1. Preview, unless a scope is already waiting for its backup.
        if (!state.pending) {
          const scopeFixedAt = now();
          const revisit = await walkIds(runner, { ...common, mode: 'preview' }, state.deferred, walkOpts);
          if (revisit.stopped) return { ran: false, reason: 'policy-changed', reset };
          const range = await walk(runner, { ...common, mode: 'preview' }, state.cursor, {
            ...walkOpts,
            deferCap: PROMPT_IMAGE_MAX_DEFERRED - revisit.deferredIds.length,
          });
          if (range.stopped) return { ran: false, reason: 'policy-changed', reset };

          if (revisit.payloadCopies + range.payloadCopies === 0) {
            state.deferred = [...revisit.deferredIds, ...range.deferredIds];
            state.cursor = range.lastId;
            state.anchor = range.anchor;
            persistNow();
            return { ran: true, payloadCopies: 0, payloadBytes: 0, reset };
          }
          state.pending = { scopeFixedAt, maxId: range.lastId };
          persistNow();
        }

        // 2. Apply once an ordinary backup covers the scope.
        const pending = state.pending!;
        if (!(await deps.hasVerifiedBackupSince(pending.scopeFixedAt))) {
          log('info', '[PromptImageRetention] waiting for the next backup to cover the pending scope');
          return { ran: false, reason: 'waiting-for-backup', reset };
        }

        const sessions = new Set<string>();
        let copies = 0;
        let bytes = 0;
        const tally = (t: WalkTotals) => {
          for (const s of t.sessionIds) sessions.add(s);
          copies += t.payloadCopies;
          bytes += t.payloadBytes;
        };
        const finishWith = async (stopped: boolean): Promise<ScheduledRunResult> => {
          persistNow();
          await invalidate(sessions);
          if (copies > 0) log('info', `[PromptImageRetention] scheduled pass removed ${copies} copies (${bytes} bytes)`);
          return {
            ran: true,
            ...(stopped ? { reason: 'policy-changed' as const } : {}),
            payloadCopies: copies,
            payloadBytes: bytes,
            reset,
          };
        };

        // Deferred rows sit at or below the cursor, so the pending ceiling covers them.
        const revisit = await walkIds(runner, { ...common, mode: 'apply' }, state.deferred, walkOpts);
        tally(revisit);
        if (revisit.stopped) return finishWith(true);
        state.deferred = revisit.deferredIds;
        persistNow();

        const deferredBefore = state.deferred.length;
        const range = await walk(runner, { ...common, mode: 'apply', maxId: pending.maxId }, state.cursor, {
          ...walkOpts,
          deferCap: PROMPT_IMAGE_MAX_DEFERRED - deferredBefore,
          onRequestDone: (_res, totals) => {
            state.cursor = totals.lastId;
            state.anchor = totals.anchor;
            state.deferred = [...state.deferred.slice(0, deferredBefore), ...totals.deferredIds];
            persistThrottled();
          },
        });
        tally(range);
        // The scope is spent once the walk reached its ceiling (or deferral filled).
        if (!range.stopped) state.pending = null;
        return finishWith(range.stopped);
      } finally {
        busy = false;
      }
    },
  };
}

export type PromptImageRetentionController = ReturnType<typeof createPromptImageRetentionController>;

/** `SQLiteBackupService` stamps slots as an ISO string with `:` and `.` replaced by `-`. */
export function parseBackupSlotTimestamp(stamp: unknown): number | null {
  if (typeof stamp !== 'string') return null;
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(stamp);
  if (!m) return null;
  const ms = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
  return Number.isFinite(ms) ? ms : null;
}

export interface BackupGateDeps {
  createBackup: () => Promise<{ success: boolean; error?: string }>;
  /** The worker's backup metadata, or null when no backup service is running. */
  getBackupStatus: () => Promise<unknown>;
}

function currentVerifiedBackupAt(status: unknown): number | null {
  const current = (status as { currentBackup?: { timestamp?: unknown; verified?: unknown } } | null)?.currentBackup;
  if (!current || current.verified !== true) return null;
  return parseBackupSlotTimestamp(current.timestamp);
}

/**
 * Establish that a verified backup holding every row in scope exists.
 *
 * `notBefore` is when the walk fixed its highest row id. A backup stamped at or
 * after it holds every row up to that id; one stamped before it may not, however
 * recent, because a session imported with old dates in between qualifies for
 * removal and is in no backup. So the newest backup is reused only when it is
 * verified and postdates `notBefore`; otherwise a new one is made and its own
 * slot stamp must postdate `notBefore`. `createBackup` answers success even
 * when rotation discards the new copy (the shrink guard), so success alone is
 * not taken as evidence. Anything it cannot confirm is a failure, and the
 * caller removes nothing.
 */
export async function ensureVerifiedBackupWith(deps: BackupGateDeps, notBefore: number): Promise<BackupCheck> {
  try {
    const existing = currentVerifiedBackupAt(await deps.getBackupStatus());
    if (existing !== null && existing >= notBefore) return { ok: true };
    const created = await deps.createBackup();
    if (!created.success) return { ok: false, error: created.error ?? 'the backup failed' };
    const fresh = currentVerifiedBackupAt(await deps.getBackupStatus());
    if (fresh === null) return { ok: false, error: 'no verified backup is recorded' };
    if (fresh < notBefore) return { ok: false, error: 'the new backup was not kept' };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

/** Whether the newest verified backup was stamped at or after `notBefore`. Reads status only. */
export async function hasVerifiedBackupSinceWith(
  getBackupStatus: () => Promise<unknown>,
  notBefore: number,
): Promise<boolean> {
  try {
    const at = currentVerifiedBackupAt(await getBackupStatus());
    return at !== null && at >= notBefore;
  } catch {
    return false;
  }
}
