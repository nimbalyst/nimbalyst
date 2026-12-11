/**
 * Central IPC listener for API retries during a turn (#1911). Main sends the
 * retry when the SDK reports one and `null` once the next chunk arrives or the
 * turn ends; the transcript reads the per-session atom.
 */

import { store } from '../index';
import { sessionApiRetryAtom } from '../atoms/apiRetry';
import type { ApiRetryStatus } from '@nimbalyst/runtime/ai/server/providers/claudeCode/apiRetry';

export interface ApiRetryPayload {
  sessionId: string;
  retry: ApiRetryStatus | null;
}

export function initApiRetryListeners(): () => void {
  const unsubscribe = window.electronAPI.on('ai:apiRetry', (data: ApiRetryPayload) => {
    if (!data?.sessionId) return;
    store.set(sessionApiRetryAtom(data.sessionId), data.retry ?? null);
  });
  return () => unsubscribe?.();
}
