/**
 * API retry state for the waiting indicator (#1911). The SDK emits a
 * `system/api_retry` frame before each retry of a failed API request; it is
 * shown live and never persisted as a transcript row.
 */

/** Fields of the SDK's SDKAPIRetryMessage that the indicator uses. */
export interface ApiRetryInfo {
  attempt: number;
  maxRetries: number;
  retryDelayMs: number;
  /** HTTP status of the failed attempt; null when there was no response. */
  errorStatus: number | null;
}

/** What the renderer receives: the retry plus when main saw it. */
export interface ApiRetryStatus extends ApiRetryInfo {
  receivedAt: number;
}

/** The retry fields of a `system/api_retry` frame, or null if it lacks them. */
export function apiRetryInfoFromChunk(chunk: any): ApiRetryInfo | null {
  if (typeof chunk?.attempt !== 'number' || typeof chunk?.max_retries !== 'number') return null;
  return {
    attempt: chunk.attempt,
    maxRetries: chunk.max_retries,
    retryDelayMs: typeof chunk.retry_delay_ms === 'number' ? chunk.retry_delay_ms : 0,
    errorStatus: typeof chunk.error_status === 'number' ? chunk.error_status : null,
  };
}

/**
 * Decides what main sends the renderer. Each method returns the new status,
 * `null` to clear it, or `undefined` when nothing changed. A retry clears on
 * the first chunk after it (the retried request answered) or at turn end.
 */
export class ApiRetryTracker {
  private active = false;

  onRetry(retry: ApiRetryInfo, now: number): ApiRetryStatus {
    this.active = true;
    return { ...retry, receivedAt: now };
  }

  onOtherChunk(): null | undefined {
    return this.clear();
  }

  onEnd(): null | undefined {
    return this.clear();
  }

  private clear(): null | undefined {
    if (!this.active) return undefined;
    this.active = false;
    return null;
  }
}
