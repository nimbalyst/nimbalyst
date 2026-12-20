/**
 * Gemini account quota, read from the Antigravity CLI by
 * main/services/GeminiUsageService.ts, and its adapter to the
 * provider-neutral snapshot.
 *
 * Each quota group ("Gemini Models", "Claude and GPT models") has a weekly
 * and a 5-hour bucket with a remaining fraction and a reset time.
 */

import type { UsageWeekRecord } from './usageHistory';
import {
  FIVE_HOUR_MS,
  SEVEN_DAY_MS,
  mostConstrainedMeterId,
  type ProviderUsageSnapshot,
  type UsageMeter,
} from './providerUsage';

export interface GeminiUsageBucket {
  /** `weekly` or `5h`, as agy reports it. */
  window: string;
  name: string;
  /** 0..1 */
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
  /** When the groups were read from agy (0 when never read). */
  lastUpdated: number;
  /** Why the last read produced nothing. Set alongside stale groups when a later read failed. */
  error?: string;
  /** agy is not installed. The indicator stays hidden in this state. */
  notInstalled?: boolean;
  /** Recorded weekly readings, attached by the main process; see shared/usageHistory.ts. */
  weeklyHistory?: UsageWeekRecord[];
}

const WINDOWS: Record<string, { label: string; ms: number }> = {
  weekly: { label: 'Weekly', ms: SEVEN_DAY_MS },
  '5h': { label: '5-hour', ms: FIVE_HOUR_MS },
};

function groupSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/**
 * Adapter to the provider-neutral snapshot. One meter per bucket, history id
 * `gemini:<group-slug>:<window>`; the weekly ids are stored in usage-history
 * and must not change. Stale groups stay alongside the error. The ring shows
 * the most-used bucket.
 */
export function geminiUsageSnapshot(usage: GeminiUsageData): ProviderUsageSnapshot {
  const meters: UsageMeter[] = [];
  const seen = new Set<string>();
  for (const group of usage.groups ?? []) {
    const slug = groupSlug(group.name);
    for (const bucket of group.buckets ?? []) {
      const known = WINDOWS[bucket.window];
      // The history id never changes; a repeated group/window (or two group
      // names with one slug) folds into one record, as before. Only the
      // snapshot id, which the ring and the popover key on, is made unique.
      const historyId = `gemini:${slug}:${bucket.window}`;
      let id = historyId;
      for (let n = 2; seen.has(id); n++) id = `${historyId}#${n}`;
      seen.add(id);
      meters.push({
        id,
        ...(id !== historyId ? { historyId } : {}),
        label: known?.label ?? bucket.name,
        group: { name: group.name, ...(group.description ? { description: group.description } : {}) },
        windowMs: known?.ms ?? null,
        utilization: Math.max(0, Math.min(100, (1 - bucket.remainingFraction) * 100)),
        resetsAt: bucket.resetsAt,
        showRemaining: true,
        ...(historyId === 'gemini:gemini-models:weekly' ? { primary: true } : {}),
      });
    }
  }
  return {
    provider: 'gemini',
    meters,
    ringMeterId: mostConstrainedMeterId(meters),
    lastUpdated: usage.lastUpdated,
    ...(usage.error ? { error: usage.error } : {}),
    ...(usage.notInstalled ? { notInstalled: true } : {}),
    ...(usage.weeklyHistory ? { weeklyHistory: usage.weeklyHistory } : {}),
  };
}
