/**
 * Storage analysis worker: one run of `storageAnalysisCore` on its own thread
 * and its own read-only connection, then exit.
 *
 * Why a thread of its own: the analysis reads every page of the database
 * (twice, for the page and message stages). better-sqlite3 is synchronous, so
 * on the live SQLite worker it would stop that thread's message loop for the
 * whole run, and on main it would freeze the app. Here it costs one core and
 * disk bandwidth, and nothing waits behind it.
 *
 * Read-only on purpose: the handle is opened `readonly`, so this thread cannot
 * write, checkpoint or change the journal mode of the live file. Progress and
 * cancel go through shared memory, so main reads progress without a message
 * round trip and can stop the run between rows.
 *
 * Protocol: workerData `{ dbPath, progress, cancel }`; posts exactly one
 * `{ ok: true, result }` or `{ ok: false, error, cancelled? }` and returns.
 */
import { parentPort, workerData } from 'worker_threads';
import { loadBetterSqlite, nativeBindingOverride } from '../../database/sqlite/betterSqliteLoader';
import {
  analyzeMessages,
  analyzePages,
  AnalysisCancelledError,
  type ProgressSink,
} from './storageAnalysisCore';
import { STAGE_CODES, PROGRESS_SLOTS, type StorageAnalysisWorkerData, type StorageAnalysisWorkerReply } from './storageAnalysisProtocol';

function run(data: StorageAnalysisWorkerData): StorageAnalysisWorkerReply {
  const progress = new BigInt64Array(data.progress);
  const cancel = new Int32Array(data.cancel);
  const sink: ProgressSink = {
    set(stage, processed, total) {
      Atomics.store(progress, PROGRESS_SLOTS.processed, BigInt(processed));
      Atomics.store(progress, PROGRESS_SLOTS.total, BigInt(total));
      Atomics.store(progress, PROGRESS_SLOTS.stage, BigInt(STAGE_CODES[stage]));
    },
    cancelled: () => Atomics.load(cancel, 0) !== 0,
  };

  const Sqlite = loadBetterSqlite();
  const nativeBinding = nativeBindingOverride();
  let db;
  try {
    db = new Sqlite(data.dbPath, {
      readonly: true,
      fileMustExist: true,
      ...(nativeBinding ? { nativeBinding } : {}),
    });
  } catch (err) {
    return { ok: false, error: `Could not open the database for analysis: ${(err as Error).message}` };
  }
  try {
    db.pragma('busy_timeout = 5000');
    // A small page cache: every page is read once, so a large cache would only
    // hold memory without saving reads.
    db.pragma('cache_size = -8000');
    const pages = analyzePages(db, sink);
    const messages = analyzeMessages(db, sink);
    return {
      ok: true,
      result: {
        databaseBytes: pages.databaseBytes,
        groups: pages.groups,
        ...(pages.groupsUnavailable ? { groupsUnavailable: true } : {}),
        messages: messages.messages,
        messageCount: messages.messageCount,
        unclassifiedCount: messages.unclassifiedCount,
        unclassifiedBytes: messages.unclassifiedBytes,
      },
    };
  } catch (err) {
    if (err instanceof AnalysisCancelledError) return { ok: false, error: err.message, cancelled: true };
    return { ok: false, error: (err as Error)?.message ?? String(err) };
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}

if (!parentPort) {
  throw new Error('storageAnalysisWorker must run as a worker_threads Worker');
}
parentPort.postMessage(run(workerData as StorageAnalysisWorkerData));
