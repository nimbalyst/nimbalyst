// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { formatApiRetryText } from '../apiRetryText';

describe('formatApiRetryText (#1911)', () => {
  it.each([
    [{ attempt: 2, maxRetries: 10, retryDelayMs: 8000, errorStatus: 529 }, 'Retrying after API error 529 (attempt 2 of 10, 8s delay)'],
    [{ attempt: 1, maxRetries: 1, retryDelayMs: 0, errorStatus: null }, 'Retrying after no response from the API (attempt 1 of 1)'],
    [{ attempt: 3, maxRetries: 10, retryDelayMs: 500, errorStatus: 500 }, 'Retrying after API error 500 (attempt 3 of 10, 500ms delay)'],
    [{ attempt: 9, maxRetries: 10, retryDelayMs: 95_000, errorStatus: 429 }, 'Retrying after API error 429 (attempt 9 of 10, 1m 35s delay)'],
  ])('%j', (retry, expected) => {
    expect(formatApiRetryText(retry)).toBe(expected);
  });
});
