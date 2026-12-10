/**
 * A user Stop per session, as a count and an interval (#1744).
 *
 * The count changes when a Stop begins. Work that read it before a Stop sees
 * it change and does not send. The interval covers the rest: a Stop runs
 * across awaits (sweep, wakeup cancellation, abort), and work that reads the
 * count while one is running sees a count that never changes again. So queue
 * dispatch, the CLI queue flush and the wakeup scheduler refuse to claim or
 * fire while `isSessionStopping`, and capture the count at that same moment.
 * From then on `stoppedSince(capture)` is the whole check.
 *
 * Work that declined because a Stop was running registers a retry with
 * `runWhenSessionStopEnds`; it runs once the last overlapping Stop ends, so a
 * prompt queued during the Stop (after its sweep) is not left pending with
 * nobody to drive it. A wakeup that comes due during a Stop is cancelled
 * instead.
 *
 * Event order for each dispatch path: see sessionStopEventOrder.md next to
 * this file, which the table-driven test in
 * ipc/__tests__/registerTurnControlHandlers.stop.test.ts follows row by row.
 */
const generations = new Map<string, number>();
const inProgress = new Map<string, number>();
const afterStop = new Map<string, Map<string, () => unknown>>();

/**
 * Begin a Stop. Call before the Stop's first await, and call the returned
 * `end` in a `finally` so a Stop that throws part-way never leaves the session
 * unable to dispatch. Overlapping Stops nest; `end` is idempotent.
 */
export function beginSessionStop(sessionId: string): () => void {
  generations.set(sessionId, (generations.get(sessionId) ?? 0) + 1);
  inProgress.set(sessionId, (inProgress.get(sessionId) ?? 0) + 1);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const remaining = (inProgress.get(sessionId) ?? 1) - 1;
    if (remaining > 0) {
      inProgress.set(sessionId, remaining);
      return;
    }
    inProgress.delete(sessionId);
    const retries = afterStop.get(sessionId);
    afterStop.delete(sessionId);
    for (const retry of retries?.values() ?? []) {
      // After the Stop's own finally has returned, never inside it.
      setImmediate(() => {
        void Promise.resolve().then(retry).catch(() => {});
      });
    }
  };
}

export function isSessionStopping(sessionId: string): boolean {
  return (inProgress.get(sessionId) ?? 0) > 0;
}

export function sessionStopGeneration(sessionId: string): number {
  return generations.get(sessionId) ?? 0;
}

/**
 * True when a Stop began, or is running, since `generation` was captured.
 * Capture only when `isSessionStopping` is false, at the same synchronous
 * point as the check.
 */
export function stoppedSince(sessionId: string, generation: number): boolean {
  return sessionStopGeneration(sessionId) !== generation || isSessionStopping(sessionId);
}

/**
 * Run `retry` once the session's running Stop ends (immediately when none is
 * running). One retry per `key`, so repeated declines from the same path do
 * not pile up. Errors are the retry's own to log.
 */
export function runWhenSessionStopEnds(sessionId: string, key: string, retry: () => unknown): void {
  if (!isSessionStopping(sessionId)) {
    setImmediate(() => {
      void Promise.resolve().then(retry).catch(() => {});
    });
    return;
  }
  let retries = afterStop.get(sessionId);
  if (!retries) {
    retries = new Map();
    afterStop.set(sessionId, retries);
  }
  retries.set(key, retry);
}
