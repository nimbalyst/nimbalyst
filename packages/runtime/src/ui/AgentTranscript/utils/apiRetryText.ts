import type { ApiRetryInfo } from '../../../ai/server/providers/claudeCode/apiRetry';

/**
 * Waiting-indicator text while the SDK retries a failed API request (#1911),
 * e.g. "Retrying after API error 529 (attempt 2 of 10, 8s delay)".
 */
export function formatApiRetryText(retry: ApiRetryInfo): string {
  const cause = retry.errorStatus != null ? `API error ${retry.errorStatus}` : 'no response from the API';
  const parts = [`attempt ${retry.attempt} of ${retry.maxRetries}`];
  if (retry.retryDelayMs > 0) parts.push(`${formatDelay(retry.retryDelayMs)} delay`);
  return `Retrying after ${cause} (${parts.join(', ')})`;
}

function formatDelay(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}
