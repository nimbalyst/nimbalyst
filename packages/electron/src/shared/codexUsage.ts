/**
 * Codex account usage, as read by main/services/CodexUsageService.ts, and its
 * adapter to the provider-neutral snapshot.
 *
 * Codex rate-limit slots are not tied to fixed durations. Always derive the
 * user-facing label from windowDurationMins.
 */

import type { UsageWeekRecord } from './usageHistory';
import { mostConstrainedMeterId, type ProviderUsageSnapshot, type UsageMeter } from './providerUsage';

export interface CodexUsageWindow {
  slot: 'primary' | 'secondary';
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: string | null;
}

export interface CodexUsageLimit {
  id: string;
  name: string | null;
  planType: string | null;
  windows: CodexUsageWindow[];
  credits: {
    hasCredits: boolean;
    unlimited: boolean;
    balance: string | null;
  } | null;
  individualLimit: {
    limit: string;
    used: string;
    remainingPercent: number;
    resetsAt: string;
  } | null;
  rateLimitReachedType: string | null;
}

export interface CodexUsageData {
  limits: CodexUsageLimit[];
  rateLimitResetCredits?: {
    availableCount: number;
    credits: Array<{
      id: string;
      title: string | null;
      description: string | null;
      expiresAt: string | null;
    }> | null;
  } | null;
  tokenUsage?: {
    totalTokens: number;
    lastTokens: number | null;
  };
  limitsAvailable?: boolean;
  source?: 'account' | 'session';
  /** Recorded weekly readings, attached by the main process; see shared/usageHistory.ts. */
  weeklyHistory?: UsageWeekRecord[];
  lastUpdated: number; // Unix timestamp (ms)
  error?: string;
}

const APPROXIMATE_WINDOW_TOLERANCE = 0.05;

function isApproximateDuration(actual: number, expected: number): boolean {
  return actual >= expected * (1 - APPROXIMATE_WINDOW_TOLERANCE)
    && actual <= expected * (1 + APPROXIMATE_WINDOW_TOLERANCE);
}

export function formatCodexWindowLabel(window: CodexUsageWindow): string {
  const minutes = window.windowDurationMins;
  if (minutes !== null) {
    if (isApproximateDuration(minutes, 5 * 60)) return 'Session';
    if (isApproximateDuration(minutes, 24 * 60)) return 'Daily';
    if (isApproximateDuration(minutes, 7 * 24 * 60)) return 'Weekly';
    if (isApproximateDuration(minutes, 30 * 24 * 60)) return 'Monthly';
    if (isApproximateDuration(minutes, 365 * 24 * 60)) return 'Annual';
  }
  return window.slot === 'secondary' ? 'Secondary usage' : 'Usage';
}

export function formatCodexWindowSubtitle(window: CodexUsageWindow): string {
  const minutes = window.windowDurationMins;
  if (minutes === null) return 'Usage window';
  if (isApproximateDuration(minutes, 5 * 60)) return '5-hour window';
  if (isApproximateDuration(minutes, 24 * 60)) return '24-hour window';
  if (isApproximateDuration(minutes, 7 * 24 * 60)) return '7-day window';
  if (isApproximateDuration(minutes, 30 * 24 * 60)) return '30-day window';
  if (isApproximateDuration(minutes, 365 * 24 * 60)) return '365-day window';
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60}-hour window`;
  return `${minutes}-minute window`;
}

export const CODEX_LIMITS_UNAVAILABLE_NOTICE = 'Usage detected, but Codex limits are unavailable in recent session data.';

/**
 * Adapter to the provider-neutral snapshot. One meter per limit window, id
 * `codex:<limitId>:<slot>` (stored in usage-history; must not change). The
 * ring shows the most constrained window. The account-wide limit has id
 * `codex`.
 */
export function codexUsageSnapshot(usage: CodexUsageData): ProviderUsageSnapshot {
  const base = {
    provider: 'codex' as const,
    lastUpdated: usage.lastUpdated,
    ...(usage.weeklyHistory ? { weeklyHistory: usage.weeklyHistory } : {}),
  };
  if (usage.error) return { ...base, meters: [], ringMeterId: null, error: usage.error };

  // Defensive ??s: the payload may come from a cached pre-`limits` snapshot.
  const limits = usage.limits ?? [];
  const meters: UsageMeter[] = limits.flatMap(limit => (limit.windows ?? []).map((window): UsageMeter => {
    const durationLabel = formatCodexWindowLabel(window);
    return {
      id: `codex:${limit.id}:${window.slot}`,
      label: limit.name ? `${limit.name} · ${durationLabel}` : durationLabel,
      subtitle: formatCodexWindowSubtitle(window),
      windowMs: window.windowDurationMins === null ? null : window.windowDurationMins * 60 * 1000,
      utilization: window.usedPercent,
      resetsAt: window.resetsAt,
      ...(limit.id === 'codex' ? { primary: true } : {}),
    };
  }));
  const limitsAvailable = usage.limitsAvailable ?? true;
  return {
    ...base,
    meters,
    ringMeterId: mostConstrainedMeterId(meters),
    ...(!limitsAvailable && meters.length === 0 ? { notice: CODEX_LIMITS_UNAVAILABLE_NOTICE } : {}),
    extras: {
      codex: {
        rateLimitResetCredits: usage.rateLimitResetCredits ?? null,
        ...(usage.tokenUsage ? { tokenUsage: usage.tokenUsage } : {}),
        ...(usage.limitsAvailable !== undefined ? { limitsAvailable: usage.limitsAvailable } : {}),
        ...(usage.source ? { source: usage.source } : {}),
        limits: limits.map(limit => ({
          id: limit.id,
          name: limit.name ?? null,
          planType: limit.planType ?? null,
          credits: limit.credits ?? null,
          individualLimit: limit.individualLimit ?? null,
          rateLimitReachedType: limit.rateLimitReachedType ?? null,
        })),
      },
    },
  };
}
