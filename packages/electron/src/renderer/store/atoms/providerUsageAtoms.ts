/**
 * Atoms and display helpers for the provider usage meters (Claude, Codex,
 * Gemini). One snapshot atom per provider, written by
 * store/listeners/providerUsageListeners.ts and read by the gutter ring and
 * popover in components/UsageIndicator.
 *
 * Rail visibility of each indicator is governed by the NavigationGutter
 * customization set (`hiddenGutterItemsAtom` / `toggleGutterItemHiddenAtom`
 * in store/atoms/appSettings) under the ids `claude-usage`, `codex-usage` and
 * `gemini-usage`. The legacy `ai.show*UsageIndicator` settings are inert, kept
 * only for the one-shot `usageIndicatorsMigratedToGutter` migration in
 * main/utils/store.ts.
 */

import { atom, type PrimitiveAtom } from 'jotai';
import type { ProviderUsageSnapshot, UsageProviderId } from '../../../shared/providerUsage';

const snapshotAtoms: Record<UsageProviderId, PrimitiveAtom<ProviderUsageSnapshot | null>> = {
  claude: atom<ProviderUsageSnapshot | null>(null),
  codex: atom<ProviderUsageSnapshot | null>(null),
  gemini: atom<ProviderUsageSnapshot | null>(null),
};

/** The latest usage snapshot for a provider; null until the first read arrives. */
export function providerUsageAtom(provider: UsageProviderId): PrimitiveAtom<ProviderUsageSnapshot | null> {
  return snapshotAtoms[provider];
}

/**
 * Whether the gutter shows the indicator: any meter, an error (so the reason
 * is one click away), or provider detail worth opening. Hidden before the
 * first read and when the provider's tool is not installed.
 */
export function isUsageSnapshotVisible(snapshot: ProviderUsageSnapshot | null): boolean {
  if (!snapshot || snapshot.notInstalled) return false;
  const codex = snapshot.extras?.codex;
  return Boolean(snapshot.error)
    || snapshot.meters.length > 0
    || (codex?.rateLimitResetCredits?.availableCount ?? 0) > 0
    || (codex?.tokenUsage?.totalTokens ?? 0) > 0;
}

/** Time until reset as "2d 3h", "4h 10m" or "12m". */
export function formatResetTime(resetsAt: string | null): string {
  if (!resetsAt) return 'Unknown';

  const diffMs = new Date(resetsAt).getTime() - Date.now();
  if (diffMs < 0) return 'Now';

  const diffMinutes = Math.floor(diffMs / (1000 * 60));
  const diffHours = Math.floor(diffMinutes / 60);
  const diffDays = Math.floor(diffHours / 24);

  if (diffDays > 0) return `${diffDays}d ${diffHours % 24}h`;
  if (diffHours > 0) return `${diffHours}h ${diffMinutes % 60}m`;
  return `${diffMinutes}m`;
}

export function formatLastUpdated(timestamp: number): string {
  const diffSeconds = Math.floor((Date.now() - timestamp) / 1000);
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffSeconds < 60) return 'just now';
  if (diffMinutes < 60) return `${diffMinutes} minute${diffMinutes === 1 ? '' : 's'} ago`;
  const diffHours = Math.floor(diffMinutes / 60);
  return `${diffHours} hour${diffHours === 1 ? '' : 's'} ago`;
}

/** Percent (0-100) of the current window that has elapsed, or null when the window or reset is unknown. */
export function timeElapsedPercent(resetsAt: string | null, windowMs: number | null, now = Date.now()): number | null {
  if (!resetsAt || windowMs === null || !Number.isFinite(windowMs) || windowMs <= 0) return null;
  const resetTime = new Date(resetsAt).getTime();
  if (!Number.isFinite(resetTime)) return null;
  const percent = ((now - (resetTime - windowMs)) / windowMs) * 100;
  return Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : null;
}
