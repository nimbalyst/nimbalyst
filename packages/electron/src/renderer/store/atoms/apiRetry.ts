import { atom } from 'jotai';
import { atomFamily } from 'jotai/utils';
import type { ApiRetryStatus } from '@nimbalyst/runtime/ai/server/providers/claudeCode/apiRetry';

/**
 * The API retry the session's current turn is waiting on (#1911), shown in the
 * transcript's waiting indicator. Set and cleared by main for each turn;
 * live-only, never persisted.
 */
export const sessionApiRetryAtom = atomFamily((_sessionId: string) =>
  atom<ApiRetryStatus | null>(null)
);
