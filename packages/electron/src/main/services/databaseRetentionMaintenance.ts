/**
 * Daily database retention, with no user action.
 *
 * Retention passes existed for tool output, queued prompts and document
 * history, but the first two had no automatic caller and history only ran from
 * an awaited startup step, so the local database grew without bound. Each task
 * here runs after first-usable (never inline at init; see
 * packages/electron/DATABASE.md) when it has not succeeded in the last day,
 * and again each day while the app stays open.
 *
 * VACUUM is deliberately not scheduled: these passes free pages inside the
 * file, and giving them back to the filesystem stays an explicit user step.
 */

import { runWhenFirstUsable as defaultRunWhenFirstUsable } from './startupMaintenanceGate';
import { logger } from '../utils/logger';
import {
  getAppSetting,
  getDatabaseMaintenanceSettings,
  getToolOutputRetentionCursor,
  setAppSetting,
  setToolOutputRetentionCursor,
} from '../utils/store';
import type { RetentionResult } from '../database/toolOutputRetentionPass';
import { runMessageKindBackfill, type MessageKindBackfillDb } from './messageKindBackfill';
import { runScheduledTrackerBodyCacheRetention } from './tracker/trackerBodyCacheRetention';
import { runScheduledPromptImageRetention } from './promptImageRetention';

export const DAILY_MS = 24 * 60 * 60 * 1000;

/** Completed and failed queued prompts older than this are deleted. */
export const QUEUED_PROMPT_RETENTION_MS = 30 * DAILY_MS;

/**
 * Rows examined per retention request. Each request must finish inside the
 * proxy's 60s request timeout, or the result (and its resume cursor) is lost.
 */
export const TOOL_RETENTION_ROWS_PER_RUN = 20_000;

/** Pause between bounded retention requests so foreground queries interleave. */
const TOOL_RETENTION_INTER_RUN_DELAY_MS = 1000;

/** How often a running app checks whether a daily job has come due. */
const DUE_CHECK_MS = 60 * 60 * 1000;

/**
 * App-setting key: `{ [label]: epochMs }` of each daily job's last successful
 * run. Before it, every launch ran every job, so a day of restarts ran them all
 * each time, on the shared SQLite worker while the app was starting. On a cold
 * launch whose gate released on its ceiling, tool-output retention took 8.4s
 * and tracker-body-cache retention 9.5s, mostly queued behind startup work
 * (NIM-7868).
 */
const LAST_RUN_KEY = 'dailyMaintenanceLastRun';

export interface MaintenanceSchedulerDeps {
  runWhenFirstUsable?: (label: string, fn: () => Promise<unknown> | unknown) => void;
  setInterval?: (fn: () => void, ms: number) => { unref?: () => void };
  now?: () => number;
}

function readLastRuns(): Record<string, number> {
  const value = getAppSetting<Record<string, number>>(LAST_RUN_KEY);
  return value && typeof value === 'object' ? value : {};
}

/**
 * Run `fn` after first-usable when it has not succeeded in the last day, then
 * whenever a day has passed since its last success while the app stays open.
 * The last success persists across launches; a failed run is not recorded, so
 * the next launch retries it. Overlapping runs are skipped, and a failure is
 * logged without stopping later runs.
 */
export function scheduleDailyMaintenance(
  label: string,
  fn: () => Promise<unknown>,
  deps: MaintenanceSchedulerDeps = {},
): void {
  const runWhenFirstUsable = deps.runWhenFirstUsable ?? defaultRunWhenFirstUsable;
  const every = deps.setInterval ?? setInterval;
  const now = deps.now ?? Date.now;
  let running = false;
  const due = () => {
    const last = readLastRuns()[label];
    return typeof last !== 'number' || now() - last >= DAILY_MS || last > now();
  };
  const run = async () => {
    if (running || !due()) return;
    running = true;
    try {
      await fn();
      setAppSetting(LAST_RUN_KEY, { ...readLastRuns(), [label]: now() });
    } finally {
      running = false;
    }
  };
  runWhenFirstUsable(label, async () => {
    try {
      await run();
    } finally {
      const timer = every(() => {
        run().catch((err) => logger.main.error(`[DatabaseRetention] '${label}' failed:`, err));
      }, DUE_CHECK_MS);
      timer.unref?.();
    }
  });
}

/** The slice of `SQLiteDatabaseProxy` the tool-output task needs. */
export interface ToolRetentionRunner {
  toolRetentionRun(retentionDays: number, maxRows?: number, startAfterId?: number): Promise<unknown>;
  /** Used by the message-kind backfill that runs before retention. */
  query?: MessageKindBackfillDb['query'];
}

/**
 * Relabel historical rows to the current `message_kind` classification before
 * retention reads them. A no-op once the backfill has drained, and on PGLite.
 */
export async function runMessageKindBackfillStep(
  getRunner: () => ToolRetentionRunner | null,
  backfill: (db: MessageKindBackfillDb) => Promise<unknown> = runMessageKindBackfill,
): Promise<void> {
  const runner = getRunner();
  if (!runner?.query) return;
  const query = runner.query.bind(runner);
  await backfill({ query });
}

/**
 * Tombstone aged tool output in bounded requests, resuming from the persisted
 * cursor. SQLite only: the pass is written against better-sqlite3 and has no
 * PGLite implementation, so `getRunner` returns null on PGLite and this is a
 * no-op there.
 */
export async function runToolOutputRetention(
  getRunner: () => ToolRetentionRunner | null,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<void> {
  const days = getDatabaseMaintenanceSettings().toolOutputRetentionDays;
  if (days <= 0) return;
  const runner = getRunner();
  if (!runner) return;

  let rewritten = 0;
  let bytesSaved = 0;
  for (let first = true; ; first = false) {
    // Re-read the setting between requests. Off, or a longer window, means
    // stop where we are (the cursor is already saved): continuing at this
    // run's cutoff would discard output the user just chose to keep. A
    // shorter window is safe to finish at this run's (older) cutoff; the next
    // daily run picks the new one up.
    if (!first) {
      const current = getDatabaseMaintenanceSettings().toolOutputRetentionDays;
      if (!(current > 0) || current > days) break;
    }
    const result = (await runner.toolRetentionRun(
      days,
      TOOL_RETENTION_ROWS_PER_RUN,
      getToolOutputRetentionCursor(),
    )) as RetentionResult | null;
    if (!result) break;
    setToolOutputRetentionCursor(result.lastId);
    rewritten += result.rewritten;
    bytesSaved += result.bytesSaved;
    if (!result.stoppedEarly) break;
    await sleep(TOOL_RETENTION_INTER_RUN_DELAY_MS);
  }
  if (rewritten > 0) {
    logger.main.info(
      `[DatabaseRetention] Tool output: rewrote ${rewritten} row(s), freed ${(bytesSaved / 1024 / 1024).toFixed(1)}MB of pages`,
    );
  }
}

/**
 * Schedule the tool-output and queued-prompt passes. Document history is
 * scheduled by the history handlers, which own the configured HistoryManager.
 */
export function scheduleDatabaseRetention(
  opts: {
    getToolRetentionRunner: () => ToolRetentionRunner | null;
    queuedPromptsStore: { cleanup(olderThanMs: number): Promise<number> };
  },
  deps: MaintenanceSchedulerDeps = {},
): void {
  scheduleDailyMaintenance('tool-output-retention', async () => {
    // A backfill failure must not cost the day's retention run.
    try {
      await runMessageKindBackfillStep(opts.getToolRetentionRunner);
    } catch (err) {
      logger.main.error('[DatabaseRetention] message-kind backfill failed:', err);
    }
    await runToolOutputRetention(opts.getToolRetentionRunner);
  }, deps);
  scheduleDailyMaintenance(
    'queued-prompts-retention',
    () => opts.queuedPromptsStore.cleanup(QUEUED_PROMPT_RETENTION_MS),
    deps,
  );
  scheduleDailyMaintenance('tracker-body-cache-retention', () => runScheduledTrackerBodyCacheRetention(opts.getToolRetentionRunner), deps);
  // Opt-in: a no-op until the user picks a prompt image window (default Forever).
  scheduleDailyMaintenance('prompt-image-retention', () => runScheduledPromptImageRetention(), deps);
}
