/**
 * Atoms for the Gemini usage meter.
 *
 * The data is account quota from the Antigravity CLI (`agy usage --json`),
 * read by main/services/GeminiUsageService.ts: quota groups, each with a
 * weekly and a 5-hour bucket of remaining fraction and reset time.
 */

import { atom } from 'jotai';
import { formatResetTime } from './claudeUsageAtoms';
import type { UsageWeekRecord } from '../../../shared/usageHistory';

export { formatResetTime };

export interface GeminiUsageBucket {
  window: string;
  name: string;
  remainingFraction: number;
  resetsAt: string | null;
}

export interface GeminiUsageGroup {
  name: string;
  description?: string;
  buckets: GeminiUsageBucket[];
}

export interface GeminiUsageData {
  groups: GeminiUsageGroup[];
  available: boolean;
  lastUpdated: number;
  error?: string;
  notInstalled?: boolean;
  /** Recorded weekly readings, attached by the main process; see shared/usageHistory.ts. */
  weeklyHistory?: UsageWeekRecord[];
}

export const geminiUsageAtom = atom<GeminiUsageData | null>(null);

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

// Rail visibility of the usage indicator is governed by the NavigationGutter
// customization set (the single source of truth). Read it with
// `useAtomValue(hiddenGutterItemsAtom)` and toggle it with
// `useSetAtom(toggleGutterItemHiddenAtom)({ id: 'gemini-usage', hidden })` from
// `store/atoms/appSettings`. (The legacy `ai.showGeminiUsageIndicator` setting
// is inert -- kept only for the one-shot `usageIndicatorsMigratedToGutter`
// migration in main/utils/store.ts.)

/** The most-used bucket across every group, which drives the gutter ring. */
export function mostConstrainedBucket(usage: GeminiUsageData | null): GeminiUsageBucket | null {
  let worst: GeminiUsageBucket | null = null;
  for (const group of usage?.groups ?? []) {
    for (const bucket of group.buckets) {
      if (!worst || bucket.remainingFraction < worst.remainingFraction) worst = bucket;
    }
  }
  return worst;
}

/** Used percentage (0-100) for a bucket. */
export function bucketUtilization(bucket: GeminiUsageBucket | null): number {
  if (!bucket) return 0;
  return Math.max(0, Math.min(100, (1 - bucket.remainingFraction) * 100));
}

export function utilizationColor(utilization: number): 'green' | 'yellow' | 'red' {
  if (utilization >= 80) return 'red';
  if (utilization >= 50) return 'yellow';
  return 'green';
}

/**
 * Show the indicator once agy has reported quota, or when a read failed with
 * agy installed (so the reason is one click away). Hidden without agy.
 */
export const geminiUsageAvailableAtom = atom((get) => {
  const usage = get(geminiUsageAtom);
  if (!usage || usage.notInstalled) return false;
  return usage.groups.some((g) => g.buckets.length > 0) || Boolean(usage.error);
});
