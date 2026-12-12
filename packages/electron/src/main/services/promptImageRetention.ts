/**
 * Wiring for prompt image retention: one controller per process, bound to the
 * live SQLite proxy, the worker's backup service and the transcript cache.
 * The logic lives in `promptImageRetentionController` (main side) and
 * `database/promptImageRetentionPass` (worker side).
 *
 * Until `configurePromptImageRetention` binds a proxy -- and for good on
 * PGLite -- the controller answers `unsupported` with zero counts.
 */
import { BrowserWindow } from 'electron';
import { TranscriptMigrationRepository } from '@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository';
import { logger } from '../utils/logger';
import {
  getDatabaseMaintenanceSettings,
  getPromptImageRetentionProgress,
  setPromptImageRetentionProgress,
} from '../utils/store';
import {
  createPromptImageRetentionController,
  ensureVerifiedBackupWith,
  hasVerifiedBackupSinceWith,
  type PromptImageRetentionController,
  type PromptImageRetentionRunner,
  type StorageCleanupCategory,
} from './promptImageRetentionController';

/** The slice of `SQLiteDatabaseProxy` this feature uses. */
export interface PromptImageRetentionProxy extends PromptImageRetentionRunner {
  createBackup(): Promise<{ success: boolean; error?: string }>;
  getBackupStatusAsync(): Promise<unknown>;
}

let proxy: PromptImageRetentionProxy | null = null;
let controller: PromptImageRetentionController | null = null;

/**
 * Evict each session from the in-memory transcript cache and tell open
 * windows to reload it, so nobody keeps seeing the image from cache.
 */
async function invalidateSessions(sessionIds: string[]): Promise<void> {
  if (TranscriptMigrationRepository.hasService()) {
    const service = TranscriptMigrationRepository.getService();
    for (const sessionId of sessionIds) {
      await service.forceReparseSession(sessionId, 'unknown');
    }
  }
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    for (const sessionId of sessionIds) {
      // The renderer resolves the workspace from its own session registry.
      window.webContents.send('transcript:session-reparsed', { sessionId });
    }
  }
}

export function configurePromptImageRetention(live: PromptImageRetentionProxy | null): void {
  proxy = live;
}

export function getPromptImageRetentionController(): PromptImageRetentionController {
  if (!controller) {
    controller = createPromptImageRetentionController({
      getRunner: () => proxy,
      ensureVerifiedBackup: (notBefore) => {
        const live = proxy;
        if (!live) return Promise.resolve({ ok: false as const, error: 'the database is not available' });
        return ensureVerifiedBackupWith(
          { createBackup: () => live.createBackup(), getBackupStatus: () => live.getBackupStatusAsync() },
          notBefore,
        );
      },
      // The scheduled pass waits for ordinary backups; it only reads status.
      hasVerifiedBackupSince: (notBefore) => {
        const live = proxy;
        if (!live) return Promise.resolve(false);
        return hasVerifiedBackupSinceWith(() => live.getBackupStatusAsync(), notBefore);
      },
      invalidateSessions,
      log: (level, msg) => (level === 'warn' ? logger.main.warn(msg) : logger.main.info(msg)),
    });
  }
  return controller;
}

/** Manual preview of one cleanup category (default `promptImages`). */
export async function previewPromptImageRetention(opts: { retentionDays: number; category?: StorageCleanupCategory }) {
  return getPromptImageRetentionController().preview(opts);
}

export async function runPromptImageRetention(opts: { previewId: string }) {
  return getPromptImageRetentionController().run(opts);
}

/**
 * The daily task. A no-op at the default (Forever) and on PGLite. The policy
 * is re-read before every request: switching to Forever or to a longer window
 * stops the walk where it is, with its progress already persisted. It never
 * makes a backup; see `runScheduled`.
 */
export async function runScheduledPromptImageRetention(): Promise<void> {
  const retentionDays = getDatabaseMaintenanceSettings().promptImageRetentionDays;
  if (!(retentionDays > 0) || !proxy) return;
  const state = getPromptImageRetentionProgress();
  const res = await getPromptImageRetentionController().runScheduled({
    retentionDays,
    state,
    persist: (s) => setPromptImageRetentionProgress(s),
    shouldContinue: () => {
      const current = getDatabaseMaintenanceSettings().promptImageRetentionDays;
      // A shorter window only widens what qualifies, so the running walk's
      // cutoff stays safe; a longer one or Forever means stop.
      return current > 0 && current <= retentionDays;
    },
  });
  // Throwing keeps the scheduler from recording the day as done, so a pass a
  // manual cleanup held off is retried at the next hourly due-check (cheap: it
  // starts with a status read). Waiting for a backup is not a failure: the
  // scope is saved and the next daily run checks again, with no backup made.
  if (!res.ran && res.reason === 'busy') {
    throw new Error('prompt image retention skipped: a manual cleanup is running');
  }
}
