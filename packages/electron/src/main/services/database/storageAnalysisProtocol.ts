/**
 * Shared shapes between `storageAnalysis.ts` (main) and
 * `storageAnalysisWorker.ts` (the analysis thread). Types and constants only,
 * so both bundles can import it without dragging the other side in.
 */
import type { AnalysisStage, LabeledBytes } from './storageAnalysisCore';

/** Filename of the analysis worker bundle, shipped beside the other worker bundles. */
export const STORAGE_ANALYSIS_WORKER_FILENAME = 'sqlite-storage-analysis-worker.bundle.js';

/** Layout of the shared progress buffer (BigInt64Array). */
export const PROGRESS_SLOTS = { stage: 0, processed: 1, total: 2 } as const;
export const PROGRESS_LENGTH = 3;

export const STAGE_CODES: Record<AnalysisStage, number> = { idle: 0, pages: 1, messages: 2 };
export const STAGES_BY_CODE: AnalysisStage[] = ['idle', 'pages', 'messages'];

export interface StorageAnalysisWorkerData {
  dbPath: string;
  /** SharedArrayBuffer of PROGRESS_LENGTH BigInt64 slots. */
  progress: SharedArrayBuffer;
  /** SharedArrayBuffer of one Int32; non-zero asks the worker to stop. */
  cancel: SharedArrayBuffer;
}

export interface StorageAnalysisResultBody {
  databaseBytes: number;
  groups: LabeledBytes[];
  groupsUnavailable?: boolean;
  messages: LabeledBytes[];
  messageCount: number;
  /** Rows over the parse ceiling, classified by stored kind only. Bytes are already in `messages`. */
  unclassifiedCount: number;
  unclassifiedBytes: number;
}

export type StorageAnalysisWorkerReply =
  | { ok: true; result: StorageAnalysisResultBody }
  | { ok: false; error: string; cancelled?: boolean };
