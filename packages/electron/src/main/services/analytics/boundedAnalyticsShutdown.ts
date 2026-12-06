/** Telemetry delivery must never hold quit or installation indefinitely. */
export const ANALYTICS_SHUTDOWN_TIMEOUT_MS = 5_000;
export type AnalyticsShutdownOutcome = 'complete' | 'failed' | 'timed-out';

export async function boundedAnalyticsShutdown(shutdown: () => unknown): Promise<AnalyticsShutdownOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(shutdown).then(
        (): AnalyticsShutdownOutcome => 'complete',
        (): AnalyticsShutdownOutcome => 'failed',
      ),
      new Promise<AnalyticsShutdownOutcome>(resolve => {
        timer = setTimeout(() => resolve('timed-out'), ANALYTICS_SHUTDOWN_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
