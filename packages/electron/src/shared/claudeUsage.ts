import type { UsageWeekRecord } from './usageHistory';
import { FIVE_HOUR_MS, SEVEN_DAY_MS, usageColor, type ProviderUsageSnapshot, type UsageMeter } from './providerUsage';

export interface ClaudeUsageWindow {
  utilization: number;
  resetsAt: string | null;
}

export interface ClaudeWeeklyModelLimit extends ClaudeUsageWindow {
  model: string;
  /** False when the API says the limit is idle; such a limit is not shown at 0%. Absent when it does not say. */
  isActive?: boolean;
  /** The provider's own level, kept only when it is worse than the percent alone says. */
  severity?: 'yellow' | 'red';
  /** The limit is scoped to a model, but not of the weekly kind, so its window length is unknown. */
  windowUnknown?: true;
}

export interface ClaudeUsageData {
  /** Null when the plan has no 5-hour session limit (the API sends `five_hour: null`). */
  fiveHour: ClaudeUsageWindow | null;
  sevenDay: ClaudeUsageWindow;
  sevenDayOpus?: ClaudeUsageWindow;
  weeklyModelLimits?: ClaudeWeeklyModelLimit[];
  /** Recorded weekly readings, attached by the main process; see shared/usageHistory.ts. */
  weeklyHistory?: UsageWeekRecord[];
  lastUpdated: number;
  error?: string;
}

/** The API payload is untyped: a number, or a numeric string. */
function readNumber(value: unknown): number | null {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) ? number : null;
}

function readResetTime(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}

/**
 * Model quotas are reported by label in `limits`, not in the legacy seven_day_*
 * fields. A limit without a model name or a usable percent is counted in
 * `skipped`; it never fails the read or hides the other limits.
 */
function readModelLimits(limits: unknown): { limits: ClaudeWeeklyModelLimit[]; skipped: number } {
  const result: ClaudeWeeklyModelLimit[] = [];
  let skipped = 0;
  for (const limit of Array.isArray(limits) ? limits : []) {
    if (!limit?.scope) continue;
    const model = limit.scope.model?.display_name;
    const percent = readNumber(limit.percent);
    if (typeof model !== 'string' || !model.trim() || percent === null || percent < 0) {
      skipped += 1;
      continue;
    }
    const utilization = Math.min(100, percent);
    const declared = limit.severity === 'critical' ? 'red' : limit.severity === 'warning' ? 'yellow' : undefined;
    const isWorse = declared === 'red' ? usageColor(utilization) !== 'red' : declared === 'yellow' && usageColor(utilization) === 'green';
    result.push({
      model,
      utilization,
      resetsAt: readResetTime(limit.resets_at),
      ...(typeof limit.is_active === 'boolean' ? { isActive: limit.is_active } : {}),
      ...(isWorse ? { severity: declared } : {}),
      ...(limit.kind === 'weekly_scoped' ? {} : { windowUnknown: true as const }),
    });
  }
  return { limits: result, skipped };
}

export function parseWeeklyModelLimits(limits: unknown): ClaudeWeeklyModelLimit[] {
  return readModelLimits(limits).limits;
}

function parseUsageWindow(raw: any): ClaudeUsageWindow | null {
  if (raw == null) return null;
  return { utilization: readNumber(raw.utilization) ?? 0, resetsAt: readResetTime(raw.resets_at) };
}

/** Maps the oauth/usage response. A null `five_hour` means the plan has no session limit, not 0% used. */
export function parseClaudeUsageResponse(data: any, now: number, onSkippedLimits?: (count: number) => void): ClaudeUsageData {
  const { limits, skipped } = readModelLimits(data.limits);
  if (skipped) onSkippedLimits?.(skipped);
  return {
    fiveHour: parseUsageWindow(data.five_hour),
    sevenDay: parseUsageWindow(data.seven_day) ?? { utilization: 0, resetsAt: null },
    sevenDayOpus: parseUsageWindow(data.seven_day_opus) ?? undefined,
    weeklyModelLimits: limits,
    lastUpdated: now,
  };
}

/**
 * Adapter to the provider-neutral snapshot. Meter ids are stored in the
 * usage-history store and must not change: `claude:weekly`,
 * `claude:model:<model>`. An error payload has no meters.
 */
export function claudeUsageSnapshot(usage: ClaudeUsageData): ProviderUsageSnapshot {
  const base = {
    provider: 'claude' as const,
    lastUpdated: usage.lastUpdated,
    ...(usage.weeklyHistory ? { weeklyHistory: usage.weeklyHistory } : {}),
  };
  if (usage.error) return { ...base, meters: [], ringMeterId: null, error: usage.error };

  const meters: UsageMeter[] = [];
  // Some plans have no 5-hour limit; the API sends five_hour: null.
  if (usage.fiveHour) {
    meters.push({ id: 'claude:session', label: 'Session', subtitle: '5-hour window', windowMs: FIVE_HOUR_MS, ...usage.fiveHour });
  }
  meters.push({ id: 'claude:weekly', label: 'Weekly', subtitle: '7-day window', windowMs: SEVEN_DAY_MS, primary: true, ...usage.sevenDay });
  const seenModels = new Map<string, number>();
  for (const limit of usage.weeklyModelLimits ?? []) {
    const modelId = `claude:model:${limit.model.toLowerCase()}`;
    const count = (seenModels.get(modelId) ?? 0) + 1;
    seenModels.set(modelId, count);
    const subtitle = limit.windowUnknown ? 'Provider window unknown' : '7-day window';
    meters.push({
      id: count === 1 ? modelId : `${modelId}#${count}`,
      ...(count === 1 ? {} : { historyId: modelId }),
      label: limit.windowUnknown ? limit.model : `${limit.model} (Weekly)`,
      subtitle: limit.isActive ? `${subtitle} · limiting you now` : subtitle,
      windowMs: limit.windowUnknown ? null : SEVEN_DAY_MS,
      utilization: limit.utilization,
      resetsAt: limit.resetsAt,
      ...(limit.severity ? { severity: limit.severity } : {}),
      ...(limit.isActive === false && limit.utilization === 0 ? { hidden: true } : {}),
    });
  }
  // The legacy Opus field only counts when the labelled limits don't cover it.
  // It is always recorded, but shown only once it has usage.
  if (usage.sevenDayOpus && !usage.weeklyModelLimits?.some(limit => limit.model.toLowerCase() === 'opus')) {
    meters.push({
      id: 'claude:model:opus',
      label: 'Opus (Weekly)',
      subtitle: '7-day window',
      windowMs: SEVEN_DAY_MS,
      ...usage.sevenDayOpus,
      ...(usage.sevenDayOpus.utilization > 0 ? {} : { hidden: true }),
    });
  }
  return { ...base, meters, ringMeterId: usage.fiveHour ? 'claude:session' : 'claude:weekly' };
}
