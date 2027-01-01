/**
 * Provider-neutral usage meter snapshot, shared by main and the renderer.
 *
 * Each provider's usage service keeps its own source and refresh policy and
 * converts what it read into a ProviderUsageSnapshot with an adapter
 * (shared/claudeUsage.ts, shared/codexUsage.ts, shared/geminiUsage.ts). The
 * history store, the IPC channels, the gutter ring and the popover read only
 * this shape, so a new provider is one adapter plus, when it has detail no
 * other provider has, one `extras` entry.
 */

import type { UsageWeekRecord } from './usageHistory';

export type UsageProviderId = 'claude' | 'codex' | 'gemini' | 'ollama';

export const USAGE_PROVIDER_IDS: readonly UsageProviderId[] = ['claude', 'codex', 'gemini', 'ollama'];

export const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;
export const SEVEN_DAY_MS = 7 * 24 * 60 * 60 * 1000;

export interface UsageMeterGroup {
  name: string;
  description?: string;
}

export interface UsageMeter {
  /**
   * Stable id, e.g. `claude:weekly`, `codex:codex:secondary`,
   * `gemini:gemini-models:weekly`. Weekly meters are stored in the
   * `usage-history` store under this id, so it must never change.
   */
  id: string;
  /**
   * Id the weekly history records this meter under, when it differs from `id`.
   * Several meters may share one; their readings fold into one record, the
   * last meter in order winning, as the history did before meters had ids.
   */
  historyId?: string;
  /** Row title, e.g. "Weekly", "Fable (Weekly)", "GPT-5 · Weekly". */
  label: string;
  /** Second line, e.g. "7-day window". */
  subtitle?: string;
  /** Meters with the same group render under one heading. */
  group?: UsageMeterGroup;
  /** Window length; drives the pace marker and whether history records the meter. Null when unknown. */
  windowMs: number | null;
  /** Percent used, 0-100. */
  utilization: number;
  resetsAt: string | null;
  /** The provider's account-wide limit; leads the weekly history chart. */
  primary?: boolean;
  /** Show "N% left" instead of "N%" used. */
  showRemaining?: boolean;
  /** Recorded in history but not shown in the popover or tooltip. */
  hidden?: boolean;
}

/** Codex-only detail rendered by the Codex extras section. */
export interface CodexUsageExtras {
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
  /** Per-limit detail that has no meter of its own. */
  limits: Array<{
    id: string;
    name: string | null;
    planType: string | null;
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
  }>;
}

/** Provider-only detail, typed per provider. A new provider adds its own key. */
export interface ProviderUsageExtras {
  codex?: CodexUsageExtras;
  ollama?: OllamaUsageExtras;
}

export interface OllamaUsageExtras {
  includedBalance?: number;
  includedAllowance?: number;
  purchasedBalance?: number;
  history?: {
    requestCount: number;
    models: { name: string; requestCount: number }[];
  };
}

export interface ProviderUsageSnapshot {
  provider: UsageProviderId;
  meters: UsageMeter[];
  /** The meter the gutter ring shows; null shows "--". */
  ringMeterId: string | null;
  /** When the data was read (ms since epoch); 0 when never read. */
  lastUpdated: number;
  /** Why the last read failed. Shown alone when there are no meters, above them when they are stale. */
  error?: string;
  /** Informational line shown above the meters. */
  notice?: string;
  /** The provider's tool is not installed; the indicator stays hidden. */
  notInstalled?: boolean;
  /** Recorded weekly readings, attached by the main process; see shared/usageHistory.ts. */
  weeklyHistory?: UsageWeekRecord[];
  extras?: ProviderUsageExtras;
}

/**
 * Weekly history records written before `primary` was stored carry only their
 * meter id. These are the adapters' account-wide meters (claudeUsageSnapshot,
 * codexUsageSnapshot, geminiUsageSnapshot), so a legacy-only history still
 * charts the account-wide meter first. New providers set `primary` instead of
 * adding here.
 */
export function isLegacyPrimaryUsageMeterId(meterId: string): boolean {
  return meterId === 'claude:weekly' || meterId.startsWith('codex:codex:') || meterId === 'gemini:gemini-models:weekly';
}

/** Ring and text color for a percent used. */
export function usageColor(utilization: number): 'green' | 'yellow' | 'red' {
  if (utilization >= 80) return 'red';
  if (utilization >= 50) return 'yellow';
  return 'green';
}

/** The meter with the highest utilization; the first one wins a tie. */
export function mostConstrainedMeterId(meters: UsageMeter[]): string | null {
  let worst: UsageMeter | null = null;
  for (const meter of meters) {
    if (meter.hidden) continue;
    if (!worst || meter.utilization > worst.utilization) worst = meter;
  }
  return worst?.id ?? null;
}

export function ringMeter(snapshot: ProviderUsageSnapshot | null): UsageMeter | null {
  if (!snapshot?.ringMeterId) return null;
  return snapshot.meters.find(meter => meter.id === snapshot.ringMeterId) ?? null;
}
