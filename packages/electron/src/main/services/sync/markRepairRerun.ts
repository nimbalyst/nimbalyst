/**
 * One more reconcile pass when the provider left withheld-mark changes unsent
 * or unconfirmed (NIM-7951). The provider keeps no timer of its own: it says
 * in each bulk outcome what it sent and deferred and when the next pass can
 * send, and this module schedules exactly one rerun of the ordinary
 * incremental sync for the earliest such time. That pass carries every
 * existing check (sync on, current provider, other-device gate, write gate)
 * and reads the server before deciding anything.
 *
 * Cancelled by `shutdownSync`, which every sync-off and account switch goes
 * through.
 */
import type { IndexPublishOutcome } from '@nimbalyst/runtime/sync/types';

type Run = () => Promise<unknown>;

// Loaded on use: SyncManager imports the reconciliation that imports this module.
const defaultRun: Run = async () => (await import('../SyncManager')).triggerIncrementalSync({ force: true });

export function createMarkRepairRerun(run: Run = defaultRun, now: () => number = () => Date.now()) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let at = Infinity;
  return {
    /** Read a bulk outcome; schedule one rerun if it sent or left mark changes. */
    note(outcome: IndexPublishOutcome | void | undefined): void {
      const marks = outcome?.markRepair;
      if (!marks || marks.sent + marks.deferred === 0 || marks.retryAt >= at) return;
      if (timer) clearTimeout(timer);
      at = marks.retryAt;
      timer = setTimeout(() => {
        timer = undefined;
        at = Infinity;
        void run().catch(error => console.warn('[SyncManager] Withheld-mark rerun failed; the next ordinary pass repairs the rest:', error));
      }, Math.max(0, marks.retryAt - now()));
    },
    cancel(): void {
      if (timer) clearTimeout(timer);
      timer = undefined;
      at = Infinity;
    },
    isScheduled(): boolean {
      return timer !== undefined;
    },
  };
}

export const markRepairRerun = createMarkRepairRerun();
