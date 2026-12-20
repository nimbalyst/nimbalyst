/**
 * Atoms for the Gemini usage meter.
 *
 * The data is account quota from the Antigravity CLI (`agy usage --json`),
 * read by main/services/GeminiUsageService.ts: quota groups, each with a
 * weekly and a 5-hour bucket of remaining fraction and reset time.
 */

import type { GeminiUsageData, GeminiUsageGroup } from '../../../shared/geminiUsage';

export type { GeminiUsageBucket, GeminiUsageData, GeminiUsageGroup } from '../../../shared/geminiUsage';

/**
 * The usage payload main sends, checked before it reaches the atom. A main
 * process older than this renderer (a dev reload before a restart) sends the
 * previous language-server shape with no `groups`; reading that as quota
 * crashed the gutter. Anything without well-formed groups becomes no groups.
 */
export function normalizeGeminiUsage(raw: unknown): GeminiUsageData | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Partial<GeminiUsageData>;
  const groups = (Array.isArray(data.groups) ? data.groups : [])
    .filter((group): group is GeminiUsageGroup => !!group && typeof group.name === 'string' && Array.isArray(group.buckets))
    .map((group) => ({
      ...group,
      buckets: group.buckets.filter((bucket) => !!bucket && typeof bucket.remainingFraction === 'number'),
    }));
  return {
    groups,
    available: data.available === true,
    lastUpdated: typeof data.lastUpdated === 'number' ? data.lastUpdated : 0,
    ...(typeof data.error === 'string' ? { error: data.error } : {}),
    ...(data.notInstalled === true ? { notInstalled: true } : {}),
    ...(Array.isArray(data.weeklyHistory) ? { weeklyHistory: data.weeklyHistory } : {}),
  };
}
