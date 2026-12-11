import { useSyncExternalStore } from 'react';
import {
  getModelEffortLevelsVersion,
  subscribeModelEffortLevels,
} from '@nimbalyst/runtime/ai/server/effortLevels';

/**
 * Re-render when a model catalog registers effort levels. The composer decides
 * whether to show the effort selector before the catalog has loaded; Gemini
 * CLI families only report their levels once `ai:getModels` returns, so a
 * component that reads `supportsEffortLevel` must recompute at that point.
 */
export function useModelEffortLevelsVersion(): number {
  return useSyncExternalStore(subscribeModelEffortLevels, getModelEffortLevelsVersion);
}
