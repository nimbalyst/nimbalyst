/**
 * PGLite implementation of QueuedPromptsStore
 *
 * Stores prompts queued from any device for execution.
 * Uses simple row-level atomic updates instead of JSONB array manipulation.
 */

import { toMillis } from '../utils/timestampUtils';
import { automaticChildUpdateFilter } from './ai/automaticChildUpdates';
import type {
  AgentWakePromptOrigin,
  PromptProvenance,
} from '@nimbalyst/runtime/ai/server/types';

/**
 * `error_message` of a row the user's Stop took out of the queue (#1744).
 *
 * Stored as status 'failed' with this exact message, and read back as status
 * 'stopped'. Both database schemas pin `status` with a CHECK constraint, and
 * widening it in SQLite means rebuilding the table, so the marker lives in the
 * column that already describes why a row ended. Like 'failed', a stopped row
 * is never claimed again and is pruned by `cleanup`.
 */
export const QUEUED_PROMPT_STOPPED_MESSAGE = 'Stopped by the user before it ran';

export interface QueuedPrompt {
  id: string;
  sessionId: string;
  prompt: string;
  /** 'stopped': taken out of the queue by a user Stop, never run (#1744). */
  status: 'pending' | 'executing' | 'completed' | 'failed' | 'stopped';
  attachments?: any[];
  documentContext?: {
    filePath?: string;
    content?: string;
    fileType?: string;
    /** Identifies the origin of this queued prompt (e.g. 'wakeup_resume' for ScheduleWakeup). */
    promptOrigin?: string;
    promptProvenance?: PromptProvenance;
    agentWakeOrigin?: AgentWakePromptOrigin;
  };
  createdAt: number;  // epoch ms
  claimedAt?: number; // epoch ms
  completedAt?: number; // epoch ms
  errorMessage?: string;
}

export interface CreateQueuedPromptInput {
  id: string;
  sessionId: string;
  prompt: string;
  attachments?: any[];
  documentContext?: {
    filePath?: string;
    content?: string;
    fileType?: string;
    /** Identifies the origin of this queued prompt (e.g. 'wakeup_resume' for ScheduleWakeup). */
    promptOrigin?: string;
    promptProvenance?: PromptProvenance;
    agentWakeOrigin?: AgentWakePromptOrigin;
  };
}

export interface QueuedPromptsStore {
  /** Create a new queued prompt */
  create(input: CreateQueuedPromptInput, assertAdmission?: () => void): Promise<QueuedPrompt>;

  /** Get a specific queued prompt by ID */
  get(id: string): Promise<QueuedPrompt | null>;

  /** List all queued prompts for a session */
  listForSession(sessionId: string, options?: { includeCompleted?: boolean }): Promise<QueuedPrompt[]>;

  /** List pending prompts for a session (ready to execute) */
  listPending(sessionId: string): Promise<QueuedPrompt[]>;

  /**
   * Distinct session ids that currently have at least one `pending` row.
   * Boot recovery uses this to re-drive every stranded queue: the boot sweep
   * buckets `executing` rows back to `pending` and, before this existed,
   * nothing ever claimed them (#962).
   */
  listSessionIdsWithPending(): Promise<string[]>;

  /**
   * Mark every pending row for a session failed. Used when delivery is
   * terminally impossible (the project folder is gone), where deferring
   * forever would leave the prompt silently stuck.
   * Returns the number of rows failed.
   */
  failAllPendingForSession(sessionId: string, errorMessage: string): Promise<number>;

  /**
   * Mark every pending row for a session stopped (#1744): a user Stop ends
   * the queue along with the running turn. Rows are kept, not deleted, so the
   * user can see what was dropped. Returns the stopped rows, oldest first.
   */
  stopAllPendingForSession(sessionId: string): Promise<QueuedPrompt[]>;

  /**
   * Atomically claim a pending prompt for execution.
   * Returns the prompt if successfully claimed, null if already claimed or not found.
   * This is the key atomic operation that prevents duplicate execution.
   */
  claim(id: string): Promise<QueuedPrompt | null>;

  /** Return one undelivered claim to the pending queue without touching other turns. */
  releaseClaim?(id: string): Promise<void>;

  /** Mark a prompt as completed */
  complete(id: string): Promise<void>;

  /** Mark a prompt as failed with an error message */
  fail(id: string, errorMessage: string): Promise<void>;

  /** Delete a queued prompt */
  delete(id: string): Promise<void>;

  /**
   * Mark every still-pending scheduled-wakeup row for a session failed with
   * `reason`, so a newly fired wakeup is the only one left (NIM-7822). A
   * wakeup that fires while its session is busy waits in the queue; without
   * this, a session that keeps scheduling heartbeats collects one stale
   * "continue" row per heartbeat. Returns the superseded row ids.
   */
  supersedePendingWakeups(sessionId: string, reason: string): Promise<string[]>;

  /**
   * Append `text` to the newest pending report or status row that
   * `originSessionId` queued for `sessionId`, and return the updated row, or
   * null when there is none. Lets repeat reports from one sender collect
   * in one row while the recipient is busy (NIM-7822).
   */
  appendToPendingReport(sessionId: string, originSessionId: string, text: string): Promise<QueuedPrompt | null>;

  /**
   * Reset any rows stuck in 'executing' back to 'pending' for the given
   * session. Used on interrupt/cancel and at app startup so a hang or
   * crash mid-execute can't leave a prompt permanently invisible to
   * listPending. Returns the number of rows that were rolled back. Pass
   * sessionId='*' (or use rollbackAllExecuting) to sweep every session.
   */
  rollbackExecuting(sessionId: string): Promise<number>;

  /**
   * Reset every row stuck in 'executing' back to 'pending'. Intended for
   * the one-shot recovery sweep at app startup.
   */
  rollbackAllExecuting(): Promise<number>;

  /**
   * Boot-time sweep over `executing` rows that distinguishes "delivered but
   * agent was still paused at quit" from "crashed before delivery."
   *
   * Why: a queued prompt is in `executing` for the entire duration of an
   * agent turn, including while the agent is paused on AskUserQuestion /
   * ExitPlanMode / permission requests. A naive rollback to `pending`
   * causes the prompt to be re-claimed and re-sent on the next session
   * activation, duplicating the original user input. We instead check
   * whether the prompt was already injected into the conversation by
   * looking for an `ai_agent_messages` input row in the same session
   * dated at or after `claimed_at`, AND whether the agent produced any
   * output row after the claim. Delivered and answered -> `completed`.
   * Delivered but never answered (input row only, e.g. the provider was
   * SIGTERM'd mid-turn at quit, #783) -> `failed` with an error message,
   * a visible terminal state; never `pending`, because a re-claim would
   * re-send the already-delivered input (NIM-615). Not delivered ->
   * roll back to `pending` so a retry can pick it up (genuine crash
   * before send).
   *
   * Returns the count of rows in each bucket.
   */
  sweepExecutingOnBoot(): Promise<{ completed: number; failed: number; rolledBack: number }>;

  /**
   * Delivery-aware single-session variant of the boot sweep. Used by
   * the cancel / interrupt / mobile-sync paths instead of the bare
   * `rollbackExecuting`. Same rationale: clicking cancel mid-turn does
   * not undo the user message that has already landed in
   * `ai_agent_messages`. Rolling such a row back to `pending` causes
   * the queue trigger that follows the abort to immediately re-claim
   * and re-send it, duplicating the input. Mark answered rows
   * `completed`, delivered-but-unanswered rows `failed` (#790: an
   * interrupt sweep used to mark those completed and the session looked
   * silently answered); roll back only rows that never made it to the
   * conversation.
   */
  sweepExecutingForSession(sessionId: string): Promise<{ completed: number; failed: number; rolledBack: number }>;

  /** Delete all completed/failed prompts older than a certain age */
  cleanup(olderThanMs: number): Promise<number>;
}

type PGliteLike = {
  query<T = any>(sql: string, params?: any[]): Promise<{ rows: T[] }>;
};

type EnsureReadyFn = () => Promise<void>;

/**
 * error_message written by the sweep passes for prompts that were
 * delivered (input row logged) but got no agent output before the turn
 * died (app quit / provider interrupt). Deliberately phrased so a user
 * reading the row knows the recovery action.
 */
const SWEEP_UNANSWERED_ERROR =
  'Prompt was delivered but the turn was interrupted before a response was recorded. Send it again to retry.';

function rowToQueuedPrompt(row: any): QueuedPrompt {
  // Parse JSONB fields
  let attachments = row.attachments;
  if (typeof attachments === 'string') {
    try {
      attachments = JSON.parse(attachments);
    } catch {
      attachments = undefined;
    }
  }

  let documentContext = row.document_context;
  if (typeof documentContext === 'string') {
    try {
      documentContext = JSON.parse(documentContext);
    } catch {
      documentContext = undefined;
    }
  }

  return {
    id: row.id,
    sessionId: row.session_id,
    prompt: row.prompt,
    status: row.status === 'failed' && row.error_message === QUEUED_PROMPT_STOPPED_MESSAGE ? 'stopped' : row.status,
    attachments,
    documentContext,
    createdAt: toMillis(row.created_at)!,
    claimedAt: toMillis(row.claimed_at) ?? undefined,
    completedAt: toMillis(row.completed_at) ?? undefined,
    errorMessage: row.error_message || undefined,
  };
}

/** Rows deleted per statement in `cleanup`, so a first prune of a large backlog never holds the worker. */
const CLEANUP_BATCH_ROWS = 1000;

export function createPGLiteQueuedPromptsStore(
  db: PGliteLike,
  ensureDbReady?: EnsureReadyFn,
  automaticChildReporting: () => boolean = () => true,
): QueuedPromptsStore {
  // A frame can retire while the worker is writing its row. Keep that row
  // invisible to queue consumers until main has acknowledged its admission.
  const admitting = new Set<string>();
  const ensureReady = async () => {
    if (ensureDbReady) {
      await ensureDbReady();
    }
  };

  return {
    async create(input: CreateQueuedPromptInput, assertAdmission?: () => void): Promise<QueuedPrompt> {
      await ensureReady();
      assertAdmission?.();

      // Every queue route (composer, voice, phone, agents) lands here. A
      // workstream container only groups sessions and has no agent, so a
      // prompt queued for it would never run.
      const { rows: target } = await db.query<{ session_type: string | null }>(
        `SELECT session_type FROM ai_sessions WHERE id = $1`,
        [input.sessionId]
      );
      if (target[0]?.session_type === 'workstream') {
        throw new Error(`Cannot queue a prompt for workstream ${input.sessionId}; start a session inside it instead`);
      }
      assertAdmission?.();
      if (assertAdmission) admitting.add(input.id);

      try {
        // An interrupted enqueue leaves a terminal row on disk, including
        // when the app exits before main can acknowledge the insert.
        const { rows } = await db.query<any>(
          `INSERT INTO queued_prompts (id, session_id, prompt, attachments, document_context, status, error_message)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING *`,
          [
            input.id,
            input.sessionId,
            input.prompt,
            input.attachments ? JSON.stringify(input.attachments) : null,
            input.documentContext ? JSON.stringify(input.documentContext) : null,
            assertAdmission ? 'failed' : 'pending',
            assertAdmission ? QUEUED_PROMPT_STOPPED_MESSAGE : null,
          ]
        );

        if (rows.length === 0) throw new Error('Failed to create queued prompt');
        let created = rows[0];
        if (assertAdmission) {
          assertAdmission();
          const published = await db.query(`UPDATE queued_prompts SET status = 'pending', error_message = NULL
                                            WHERE id = $1 AND status = 'failed' AND error_message = $2
                                            RETURNING *`, [input.id, QUEUED_PROMPT_STOPPED_MESSAGE]);
          if (!published.rows.length) throw new Error('MCP App message could not be queued');
          try {
            assertAdmission();
          } catch (error) {
            await db.query(`UPDATE queued_prompts
                            SET status = 'failed', completed_at = CURRENT_TIMESTAMP, error_message = $2
                            WHERE id = $1 AND status = 'pending'`, [input.id, QUEUED_PROMPT_STOPPED_MESSAGE]);
            throw error;
          }
          created = published.rows[0];
        }
        console.log(`[QueuedPromptsStore] Created prompt ${input.id} for session ${input.sessionId}`);
        return rowToQueuedPrompt(created);
      } finally {
        admitting.delete(input.id);
      }
    },

    async get(id: string): Promise<QueuedPrompt | null> {
      await ensureReady();

      const { rows } = await db.query<any>(
        `SELECT * FROM queued_prompts WHERE id = $1`,
        [id]
      );

      return rows.length > 0 ? rowToQueuedPrompt(rows[0]) : null;
    },

    async listForSession(
      sessionId: string,
      options?: { includeCompleted?: boolean }
    ): Promise<QueuedPrompt[]> {
      await ensureReady();

      const includeCompleted = options?.includeCompleted ?? false;

      let query = `SELECT * FROM queued_prompts WHERE session_id = $1`;
      if (!includeCompleted) {
        query += ` AND status NOT IN ('completed', 'failed')${automaticChildUpdateFilter(automaticChildReporting())}`;
      }
      query += ` ORDER BY created_at ASC, id ASC`;

      const { rows } = await db.query<any>(query, [sessionId]);
      return rows.filter(row => !admitting.has(row.id)).map(rowToQueuedPrompt);
    },

    async listPending(sessionId: string): Promise<QueuedPrompt[]> {
      await ensureReady();

      const { rows } = await db.query<any>(
        `SELECT * FROM queued_prompts
         WHERE session_id = $1 AND status = 'pending'${automaticChildUpdateFilter(automaticChildReporting())}
         ORDER BY created_at ASC, id ASC`,
        [sessionId]
      );

      return rows.filter(row => !admitting.has(row.id)).map(rowToQueuedPrompt);
    },

    async listSessionIdsWithPending(): Promise<string[]> {
      await ensureReady();

      const { rows } = await db.query<{ session_id: string }>(
        `SELECT DISTINCT session_id FROM queued_prompts WHERE status = 'pending'${automaticChildUpdateFilter(automaticChildReporting())}`
      );

      return rows.map((row) => row.session_id);
    },

    async failAllPendingForSession(sessionId: string, errorMessage: string): Promise<number> {
      await ensureReady();

      const { rows } = await db.query<any>(
        `UPDATE queued_prompts
         SET status = 'failed', completed_at = CURRENT_TIMESTAMP, error_message = $2
         WHERE session_id = $1 AND status = 'pending'
         RETURNING id`,
        [sessionId, errorMessage]
      );

      if (rows.length > 0) {
        console.log(
          `[QueuedPromptsStore] Marked ${rows.length} pending prompt(s) for session ${sessionId} as failed: ${errorMessage}`
        );
      }

      return rows.length;
    },

    async stopAllPendingForSession(sessionId: string): Promise<QueuedPrompt[]> {
      await ensureReady();

      const { rows } = await db.query<any>(
        `UPDATE queued_prompts
         SET status = 'failed', completed_at = CURRENT_TIMESTAMP, error_message = $2
         WHERE session_id = $1 AND status = 'pending'
         RETURNING *`,
        [sessionId, QUEUED_PROMPT_STOPPED_MESSAGE]
      );

      return rows
        .map(rowToQueuedPrompt)
        .sort((a, b) => a.createdAt - b.createdAt);
    },

    async claim(id: string): Promise<QueuedPrompt | null> {
      await ensureReady();
      if (admitting.has(id)) return null;

      // ATOMIC: Only update if status is still 'pending'
      // This is the key operation that prevents duplicate execution
      const { rows } = await db.query<any>(
        `UPDATE queued_prompts
         SET status = 'executing', claimed_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND status = 'pending'${automaticChildUpdateFilter(automaticChildReporting())}
         RETURNING *`,
        [id]
      );

      if (rows.length === 0) {
        console.log(`[QueuedPromptsStore] claim: prompt ${id} not found or already claimed`);
        return null;
      }

      console.log(`[QueuedPromptsStore] claim: successfully claimed prompt ${id}`);
      return rowToQueuedPrompt(rows[0]);
    },

    async releaseClaim(id: string): Promise<void> {
      await ensureReady();
      await db.query(
        `UPDATE queued_prompts SET status = 'pending', claimed_at = NULL
         WHERE id = $1 AND status = 'executing' AND document_context->'inboxDelivery' IS NULL`,
        [id],
      );
    },

    async complete(id: string): Promise<void> {
      await ensureReady();

      // error_message = NULL: a turn that resolves normally after a sweep
      // provisionally failed the row (buffered output landing late) must
      // not keep the stale sweep error alongside status 'completed'.
      await db.query(
        `UPDATE queued_prompts
         SET status = 'completed', completed_at = CURRENT_TIMESTAMP, error_message = NULL
         WHERE id = $1 AND document_context->'inboxDelivery' IS NULL`,
        [id]
      );

      // console.log(`[QueuedPromptsStore] Marked prompt ${id} as completed`);
    },

    async fail(id: string, errorMessage: string): Promise<void> {
      await ensureReady();

      await db.query(
        `UPDATE queued_prompts
         SET status = 'failed', completed_at = CURRENT_TIMESTAMP, error_message = $2
         WHERE id = $1 AND document_context->'inboxDelivery' IS NULL`,
        [id, errorMessage]
      );

      console.log(`[QueuedPromptsStore] Marked prompt ${id} as failed: ${errorMessage}`);
    },

    async delete(id: string): Promise<void> {
      await ensureReady();

      const deleted = await db.query(
        `DELETE FROM queued_prompts WHERE id = $1 AND status = 'pending' RETURNING id`,
        [id]
      );

      if (!deleted.rows.length) throw new Error('Queued prompt was already claimed or removed; refresh the queue before editing it');
      console.log(`[QueuedPromptsStore] Deleted prompt ${id}`);
    },

    async supersedePendingWakeups(sessionId: string, reason: string): Promise<string[]> {
      await ensureReady();
      // Marked failed rather than deleted so the superseded prompt text stays
      // inspectable in the queue history.
      const { rows } = await db.query<{ id: string }>(
        `UPDATE queued_prompts
         SET status = 'failed', completed_at = CURRENT_TIMESTAMP, error_message = $2
         WHERE session_id = $1 AND status = 'pending'
           AND document_context->>'promptOrigin' = 'wakeup_resume'
         RETURNING id`,
        [sessionId, reason]
      );
      return rows.map((row) => row.id);
    },

    async appendToPendingReport(sessionId: string, originSessionId: string, text: string): Promise<QueuedPrompt | null> {
      await ensureReady();
      const { rows: candidates } = await db.query<{ id: string; prompt: string }>(
        `SELECT id, prompt FROM queued_prompts
         WHERE session_id = $1 AND status = 'pending'
           AND document_context->'promptProvenance'->>'originSessionId' = $2
           AND document_context->'promptProvenance'->>'messageKind' IN ('report', 'status')
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [sessionId, originSessionId]
      );
      const current = candidates[0];
      if (!current) return null;
      // Concatenated here, not in SQL: the SQLite dialect translator rewrites
      // every `||` into json_patch. Conditional on the row still being pending
      // with the text just read: a drive that claimed it, or a concurrent
      // append, wins and the caller queues a fresh row instead.
      const { rows } = await db.query<any>(
        `UPDATE queued_prompts SET prompt = $2
         WHERE id = $1 AND status = 'pending' AND prompt = $3
         RETURNING *`,
        [current.id, current.prompt + text, current.prompt]
      );
      return rows[0] ? rowToQueuedPrompt(rows[0]) : null;
    },

    async rollbackExecuting(sessionId: string): Promise<number> {
      await ensureReady();

      const { rows } = await db.query<{ id: string }>(
        `UPDATE queued_prompts
         SET status = 'pending', claimed_at = NULL
         WHERE session_id = $1 AND status = 'executing' AND document_context->'inboxDelivery' IS NULL
         RETURNING id`,
        [sessionId]
      );

      if (rows.length > 0) {
        console.log(`[QueuedPromptsStore] Rolled back ${rows.length} executing prompt(s) for session ${sessionId}`);
      }
      return rows.length;
    },

    async rollbackAllExecuting(): Promise<number> {
      await ensureReady();

      const { rows } = await db.query<{ id: string }>(
        `UPDATE queued_prompts
         SET status = 'pending', claimed_at = NULL
         WHERE status = 'executing' AND document_context->'inboxDelivery' IS NULL
         RETURNING id`
      );

      if (rows.length > 0) {
        console.log(`[QueuedPromptsStore] Boot sweep: rolled back ${rows.length} executing prompt(s) across all sessions`);
      }
      return rows.length;
    },

    async sweepExecutingOnBoot(): Promise<{ completed: number; failed: number; rolledBack: number }> {
      await ensureReady();
      const inboxResult = await db.query(
        `UPDATE queued_prompts SET status = 'failed', completed_at = CURRENT_TIMESTAMP, error_message = $1
         WHERE status = 'executing' AND document_context->'inboxDelivery' IS NOT NULL RETURNING id`,
        ['Inbox reports were recorded during an interrupted turn; delivery is uncertain and will not be replayed automatically.'],
      );


      // Pass 1: rows whose user message was already logged to
      // ai_agent_messages AND that have agent output after the claim --
      // the prompt was delivered and the agent responded (or was paused
      // on an interactive prompt, which also persists as an output row)
      // when the app quit. Mark completed so the next session activation
      // doesn't re-claim and re-send the original prompt.
      //
      // Three branches join in this update:
      //
      // (a) `executing` rows whose input arrived after `claimed_at` AND
      //     that have at least one output row after `claimed_at` --
      //     "delivered then answered/paused". The input row alone does
      //     NOT prove the agent ever responded: a provider SIGTERM'd at
      //     quit leaves the input logged and nothing else, and marking
      //     that completed makes the session look silently answered
      //     (#783). Those rows fall through to pass 2 instead.
      // (b) `pending` rows whose prompt text appears in a later input
      //     for the same session -- leftover corruption from older
      //     builds that ran the blanket `rollbackAllExecuting` sweep on
      //     boot. POSITION > 0 implies the text is already in the
      //     conversation, so the row must not be re-delivered.
      // (c) `pending` rows older than 24h -- abandoned. Catches the
      //     long-tail of (b) where the content match misses because
      //     JSON escaping (newlines, quotes, pasted attachments)
      //     differs between the queued prompt and the logged input. A
      //     legitimately-queued prompt is processed within seconds of
      //     creation; a row sitting >24h pending is effectively
      //     abandoned regardless of whether it was technically
      //     delivered.
      const completedResult = await db.query<{ id: string }>(
        `UPDATE queued_prompts
         SET status = 'completed', completed_at = CURRENT_TIMESTAMP
         WHERE document_context->'inboxDelivery' IS NULL AND (
           (status = 'executing' AND claimed_at IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM ai_agent_messages m
              WHERE m.session_id = queued_prompts.session_id
                AND m.direction = 'input'
                AND m.created_at >= queued_prompts.claimed_at
            )
            AND EXISTS (
              SELECT 1 FROM ai_agent_messages m
              WHERE m.session_id = queued_prompts.session_id
                AND m.direction = 'output'
                AND m.created_at >= queued_prompts.claimed_at
            ))
           OR
           (status = 'pending' AND document_context->'promptProvenance'->>'messageKind' IS NULL
            AND EXISTS (
              SELECT 1 FROM ai_agent_messages m
              WHERE m.session_id = queued_prompts.session_id
                AND m.direction = 'input'
                AND m.created_at >= queued_prompts.created_at
                AND POSITION(queued_prompts.prompt IN m.content) > 0
            ))
           OR
           (status = 'pending' AND document_context->'promptProvenance'->>'messageKind' IS NULL
            AND created_at < NOW() - INTERVAL '1 day')
         )
         RETURNING id`
      );

      // Pass 2: still-executing rows whose input WAS delivered but that
      // have no output evidence. The turn died between delivery and any
      // response. Mark failed with a visible error, NOT completed (silent
      // fake success, #783) and NOT pending (a re-claim would re-send the
      // delivered input, regressing NIM-615). The NOT EXISTS makes this
      // pass independently correct rather than relying on pass 1 having
      // consumed the answered rows first (an output row committed between
      // the two statements must not produce a failed-but-answered row).
      const failedResult = await db.query<{ id: string }>(
        `UPDATE queued_prompts
         SET status = 'failed', completed_at = CURRENT_TIMESTAMP, error_message = $1
         WHERE status = 'executing' AND claimed_at IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM ai_agent_messages m
             WHERE m.session_id = queued_prompts.session_id
               AND m.direction = 'input'
               AND m.created_at >= queued_prompts.claimed_at
           )
           AND NOT EXISTS (
             SELECT 1 FROM ai_agent_messages m
             WHERE m.session_id = queued_prompts.session_id
               AND m.direction = 'output'
               AND m.created_at >= queued_prompts.claimed_at
           )
         RETURNING id`,
        [SWEEP_UNANSWERED_ERROR]
      );

      // Pass 3: anything still executing crashed before its input was
      // ever logged. Roll back to pending so it can be retried.
      const rolledBackResult = await db.query<{ id: string }>(
        `UPDATE queued_prompts
         SET status = 'pending', claimed_at = NULL
         WHERE status = 'executing' AND document_context->'inboxDelivery' IS NULL
         RETURNING id`
      );

      const completed = completedResult.rows.length;
      const failed = failedResult.rows.length + inboxResult.rows.length;
      const rolledBack = rolledBackResult.rows.length;

      if (completed > 0 || failed > 0 || rolledBack > 0) {
        console.log(
          `[QueuedPromptsStore] Boot sweep: marked ${completed} answered prompt(s) completed, ${failed} delivered-but-unanswered prompt(s) failed, rolled back ${rolledBack} undelivered prompt(s)`
        );
      }

      return { completed, failed, rolledBack };
    },

    async sweepExecutingForSession(sessionId: string): Promise<{ completed: number; failed: number; rolledBack: number }> {
      await ensureReady();
      const inboxResult = await db.query(
        `UPDATE queued_prompts SET status = 'failed', completed_at = CURRENT_TIMESTAMP, error_message = $1
         WHERE status = 'executing' AND document_context->'inboxDelivery' IS NOT NULL AND session_id = $2 RETURNING id`,
        ['Inbox reports were recorded during an interrupted turn; delivery is uncertain and will not be replayed automatically.', sessionId],
      );


      // Pass 1: same delivery + output-evidence check as
      // sweepExecutingOnBoot, but scoped to a single session. Used on
      // cancel/interrupt to avoid the immediate re-claim that follows
      // when an already-delivered prompt is rolled back to pending.
      const completedResult = await db.query<{ id: string }>(
        `UPDATE queued_prompts
         SET status = 'completed', completed_at = CURRENT_TIMESTAMP
         WHERE status = 'executing' AND document_context->'inboxDelivery' IS NULL
           AND session_id = $1
           AND claimed_at IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM ai_agent_messages m
             WHERE m.session_id = queued_prompts.session_id
               AND m.direction = 'input'
               AND m.created_at >= queued_prompts.claimed_at
           )
           AND EXISTS (
             SELECT 1 FROM ai_agent_messages m
             WHERE m.session_id = queued_prompts.session_id
               AND m.direction = 'output'
               AND m.created_at >= queued_prompts.claimed_at
           )
         RETURNING id`,
        [sessionId]
      );

      // Pass 2: delivered but no output before the interrupt -- the
      // exact #790 shape ("why did you stop?" was claimed, never
      // answered, and the interrupt sweep marked it completed). Fail it
      // visibly instead; never roll back to pending (re-claim would
      // re-send the delivered input, NIM-615). NOT EXISTS keeps this
      // pass independently correct if an output row commits between the
      // two statements; and if the turn later resolves normally anyway,
      // complete() overwrites the provisional failed and clears the error.
      const failedResult = await db.query<{ id: string }>(
        `UPDATE queued_prompts
         SET status = 'failed', completed_at = CURRENT_TIMESTAMP, error_message = $2
         WHERE status = 'executing' AND document_context->'inboxDelivery' IS NULL
           AND session_id = $1
           AND claimed_at IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM ai_agent_messages m
             WHERE m.session_id = queued_prompts.session_id
               AND m.direction = 'input'
               AND m.created_at >= queued_prompts.claimed_at
           )
           AND NOT EXISTS (
             SELECT 1 FROM ai_agent_messages m
             WHERE m.session_id = queued_prompts.session_id
               AND m.direction = 'output'
               AND m.created_at >= queued_prompts.claimed_at
           )
         RETURNING id`,
        [sessionId, SWEEP_UNANSWERED_ERROR]
      );

      // Pass 3: roll back anything still executing for this session that
      // never made it to the conversation.
      const rolledBackResult = await db.query<{ id: string }>(
        `UPDATE queued_prompts
         SET status = 'pending', claimed_at = NULL
         WHERE status = 'executing' AND session_id = $1 AND document_context->'inboxDelivery' IS NULL
         RETURNING id`,
        [sessionId]
      );

      const completed = completedResult.rows.length;
      const failed = failedResult.rows.length + inboxResult.rows.length;
      const rolledBack = rolledBackResult.rows.length;

      if (completed > 0 || failed > 0 || rolledBack > 0) {
        console.log(
          `[QueuedPromptsStore] Session sweep (${sessionId}): marked ${completed} answered prompt(s) completed, ${failed} delivered-but-unanswered prompt(s) failed, rolled back ${rolledBack} undelivered prompt(s)`
        );
      }

      return { completed, failed, rolledBack };
    },

    async cleanup(olderThanMs: number): Promise<number> {
      await ensureReady();

      const cutoffDate = new Date(Date.now() - olderThanMs);

      // Bounded batches of plain DELETE ... RETURNING, which both PGLite and
      // SQLite accept (a data-modifying CTE is Postgres-only). Only terminal
      // rows are eligible; pending and executing prompts are never touched.
      let count = 0;
      for (;;) {
        const { rows } = await db.query<{ id: string }>(
          `DELETE FROM queued_prompts
           WHERE id IN (
             SELECT id FROM queued_prompts
             WHERE status IN ('completed', 'failed')
               AND completed_at < $1
             LIMIT $2
           )
           RETURNING id`,
          [cutoffDate, CLEANUP_BATCH_ROWS]
        );
        count += rows.length;
        if (rows.length < CLEANUP_BATCH_ROWS) break;
      }

      if (count > 0) {
        console.log(`[QueuedPromptsStore] Cleaned up ${count} old prompts`);
      }

      return count;
    },
  };
}
