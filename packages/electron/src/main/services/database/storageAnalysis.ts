/**
 * storageAnalysis -- main-process entry points for the exact database content
 * breakdown (`database:storageAnalysis`, `database:storageAnalysisProgress`).
 *
 *   analyzeStorage(proxy)            run (or join) the analysis
 *   storageAnalysisProgress(proxy)   where the running analysis is
 *
 * The work runs on a short-lived worker thread in this process
 * (`storageAnalysisWorker.ts`) with its own READ-ONLY connection to the live
 * file the proxy owns. Nothing is queued on the live SQLite worker, so the
 * app's reads and writes never wait behind the scan, and no other process
 * opens the database. No work happens until someone asks: there is no startup
 * pass and no cache to warm.
 *
 * Single flight: concurrent callers share one run. Progress lives in a
 * SharedArrayBuffer the worker writes and main reads, so polling it costs no
 * message round trip and works while the worker is inside a long statement.
 *
 * See `storageAnalysisCore.ts` for what is measured and how.
 */
import { Worker } from 'worker_threads';
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import { getPackageRoot } from '../../utils/appPaths';
import { logger } from '../../utils/logger';
import type { AnalysisStage, LabeledBytes } from './storageAnalysisCore';
import {
  PROGRESS_LENGTH,
  PROGRESS_SLOTS,
  STAGE_CODES,
  STAGES_BY_CODE,
  STORAGE_ANALYSIS_WORKER_FILENAME,
  type StorageAnalysisWorkerData,
  type StorageAnalysisWorkerReply,
} from './storageAnalysisProtocol';

export interface StorageAnalysisError {
  success: false;
  error: string;
  unsupported?: boolean;
}

export type StorageAnalysisResponse =
  | {
      success: true;
      databaseBytes: number;
      groups: LabeledBytes[];
      messages: LabeledBytes[];
      messageCount: number;
      /** Rows too large to parse, classified by stored kind only. Informational: bytes already in `messages`. */
      unclassifiedCount: number;
      unclassifiedBytes: number;
      analyzedAt: string;
      groupsUnavailable?: boolean;
    }
  | StorageAnalysisError;

export type StorageAnalysisProgressResponse =
  | { success: true; stage: AnalysisStage; processed: number; total: number }
  | StorageAnalysisError;

/** The proxy surface this module needs. */
export interface StorageAnalysisProxy {
  isInitialized(): boolean;
  getDatabaseFilePath(): string;
}

export interface AnalyzeStorageOptions {
  /** Absolute path of the worker bundle. Defaults to the shipped location. */
  workerPath?: string;
  /** Whole-run ceiling; the run is cancelled, then terminated. Default 60 min. */
  timeoutMs?: number;
  /** After cancel, how long the worker gets to stop at a row boundary before it is terminated. Default 1 s. */
  cancelGraceMs?: number;
  /** Where failure details go. Default: the main process log. */
  log?: Log;
}

const UNSUPPORTED: StorageAnalysisError = {
  success: false,
  unsupported: true,
  error: 'Storage details need the SQLite database backend, which this install is not using.',
};

const DEFAULT_TIMEOUT_MS = 60 * 60_000;
const CANCEL_GRACE_MS = 1_000;
/**
 * Heap ceiling for the analysis thread. Rows over the parse ceiling (32 MB) are
 * never handed to JS, so this bounds a run comfortably; an out-of-memory death
 * ends only this thread and reports as a failed analysis.
 */
const WORKER_HEAP_MB = 1024;

interface Run {
  stop: () => void;
  promise: Promise<StorageAnalysisResponse>;
  /** Resolves when the worker thread is gone, which can be after `promise` settles (timeout). */
  exited: Promise<void>;
  progress: BigInt64Array;
}

let current: Run | null = null;

/** Wait for the read handle to close before checkpointing or replacing the database. */
export function cancelStorageAnalysis(): Promise<void> | undefined {
  const run = current;
  run?.stop();
  return run?.exited;
}

export function storageAnalysisRunning(): boolean {
  return current !== null;
}

function defaultWorkerPath(): string {
  const dir = app?.isPackaged ? process.resourcesPath : path.join(getPackageRoot(), 'out');
  return path.join(dir, STORAGE_ANALYSIS_WORKER_FILENAME);
}

type Log = (msg: string, meta?: unknown) => void;

/**
 * Renderer-facing failure text. Fixed strings only: worker and SQLite error
 * messages can carry file paths or fragments of stored rows, so those go to the
 * main log and never into a response.
 */
const FAILED = 'Storage analysis failed. Details are in the app log.';

function startRun(dbPath: string, workerPath: string, timeoutMs: number, cancelGraceMs: number, log: Log): Run {
  const progressBuf = new SharedArrayBuffer(PROGRESS_LENGTH * BigInt64Array.BYTES_PER_ELEMENT);
  const cancelBuf = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const progress = new BigInt64Array(progressBuf);
  const cancel = new Int32Array(cancelBuf);
  // Reads as the first stage, indeterminate, until the worker reports.
  Atomics.store(progress, PROGRESS_SLOTS.stage, BigInt(STAGE_CODES.pages));
  let markExited!: () => void;
  const exited = new Promise<void>((r) => { markExited = r; });

  let stop: () => void = () => {};
  const promise = new Promise<StorageAnalysisResponse>((resolve) => {
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | null = null;
    // Owned by the thread's lifetime, not the answer's: a timeout answers the
    // caller at once, and this timer must still terminate a worker that
    // ignores the cancel flag (stuck inside one long statement).
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (r: StorageAnalysisResponse) => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      resolve(r);
    };

    let worker: Worker;
    try {
      const data: StorageAnalysisWorkerData = { dbPath, progress: progressBuf, cancel: cancelBuf };
      worker = new Worker(workerPath, {
        workerData: data,
        resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
      });
    } catch (err) {
      log('[StorageAnalysis] could not start worker', err);
      finish({ success: false, error: FAILED });
      markExited();
      return;
    }

    stop = () => {
      if (Atomics.exchange(cancel, 0, 1)) return;
      killTimer = setTimeout(() => {
        log('[StorageAnalysis] worker did not stop after cancel; terminating');
        void worker.terminate();
      }, cancelGraceMs);
    };
    deadline = setTimeout(() => {
      log('[StorageAnalysis] run exceeded its time limit; cancelling', { timeoutMs });
      stop();
      const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
      finish({ success: false, error: `Storage analysis did not finish within ${minutes} minute${minutes === 1 ? '' : 's'}.` });
    }, timeoutMs);

    worker.on('message', (reply: StorageAnalysisWorkerReply) => {
      if (reply.ok) {
        finish({ success: true, ...reply.result, analyzedAt: new Date().toISOString() });
        return;
      }
      log('[StorageAnalysis] worker reported failure', { error: reply.error, cancelled: reply.cancelled ?? false });
      finish({ success: false, error: reply.cancelled ? 'Storage analysis was cancelled.' : FAILED });
    });
    worker.on('error', (err) => {
      log('[StorageAnalysis] worker error', err);
      finish({ success: false, error: FAILED });
    });
    worker.on('exit', (code) => {
      if (killTimer) clearTimeout(killTimer);
      if (Atomics.load(cancel, 0)) finish({ success: false, error: 'Storage analysis was cancelled.' });
      if (!settled) log('[StorageAnalysis] worker exited without a result', { code });
      // A worker that exits after posting its reply has already settled this.
      finish({ success: false, error: FAILED });
      markExited();
    });
  });

  return { promise, exited, progress, stop };
}

/**
 * Run the exact storage analysis, or join the one already running. Never
 * rejects: every failure is a `{ success: false }` response.
 */
export function analyzeStorage(
  proxy: StorageAnalysisProxy | null | undefined,
  opts: AnalyzeStorageOptions = {},
): Promise<StorageAnalysisResponse> {
  if (!proxy) return Promise.resolve(UNSUPPORTED);
  if (!proxy.isInitialized()) {
    return Promise.resolve({ success: false, error: 'The database is not open yet. Try again in a moment.' });
  }
  if (current) return current.promise;

  const log = opts.log ?? ((msg: string, meta?: unknown) => logger.main.warn(msg, meta));
  let workerPath: string;
  try {
    workerPath = opts.workerPath ?? defaultWorkerPath();
  } catch (err) {
    log('[StorageAnalysis] could not resolve worker path', err);
    return Promise.resolve({ success: false, error: FAILED });
  }
  if (!fs.existsSync(workerPath)) {
    // Never fall back to running inline: on main that freezes the app for the
    // whole scan, and on the live worker it stalls every query behind it.
    log('[StorageAnalysis] worker bundle missing', { workerPath });
    return Promise.resolve({ success: false, error: `Storage analysis is unavailable: ${STORAGE_ANALYSIS_WORKER_FILENAME} is missing from this build.` });
  }

  const run = startRun(
    proxy.getDatabaseFilePath(),
    workerPath,
    opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    opts.cancelGraceMs ?? CANCEL_GRACE_MS,
    log,
  );
  current = run;
  // Cleared when the thread is gone, not when the answer arrives: after a
  // timeout the cancelled worker may still be finishing a row, and a second
  // scan must not start beside it.
  void run.exited.then(() => {
    if (current === run) current = null;
  });
  return run.promise;
}

/** Progress of the running analysis, or `idle` when none is running. */
export function storageAnalysisProgress(
  proxy: StorageAnalysisProxy | null | undefined,
): StorageAnalysisProgressResponse {
  if (!proxy) return UNSUPPORTED;
  const run = current;
  if (!run) return { success: true, stage: 'idle', processed: 0, total: 0 };
  const stage = STAGES_BY_CODE[Number(Atomics.load(run.progress, PROGRESS_SLOTS.stage))] ?? 'idle';
  return {
    success: true,
    stage,
    processed: Number(Atomics.load(run.progress, PROGRESS_SLOTS.processed)),
    total: Number(Atomics.load(run.progress, PROGRESS_SLOTS.total)),
  };
}
