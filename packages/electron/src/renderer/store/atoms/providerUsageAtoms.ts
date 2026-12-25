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
import {
  USAGE_PROVIDER_IDS,
  type ProviderUsageSnapshot,
  type UsageMeter,
  type UsageProviderId,
} from '../../../shared/providerUsage';

const snapshotAtoms: Record<UsageProviderId, PrimitiveAtom<ProviderUsageSnapshot | null>> = {
  claude: atom<ProviderUsageSnapshot | null>(null),
  codex: atom<ProviderUsageSnapshot | null>(null),
  gemini: atom<ProviderUsageSnapshot | null>(null),
  ollama: atom<ProviderUsageSnapshot | null>(null),
};

export const ollamaUsageSettingsVersionAtom = atom(0);

/** The latest usage snapshot for a provider; null until the first read arrives. */
export function providerUsageAtom(provider: UsageProviderId): PrimitiveAtom<ProviderUsageSnapshot | null> {
  return snapshotAtoms[provider];
}

function isMeter(value: unknown): value is UsageMeter {
  const meter = value as UsageMeter | null;
  return !!meter && typeof meter.id === 'string' && typeof meter.label === 'string'
    && typeof meter.utilization === 'number' && Number.isFinite(meter.utilization)
    && (meter.windowMs === null || typeof meter.windowMs === 'number')
    && (meter.resetsAt === null || typeof meter.resetsAt === 'string');
}

/**
 * The snapshot main sends, checked before it reaches the atom. A payload from
 * a main process of another version (a dev reload before a restart) or a
 * malformed one is dropped or loses its malformed meters instead of crashing
 * the gutter.
 */
export function normalizeProviderUsageSnapshot(raw: unknown): ProviderUsageSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Partial<ProviderUsageSnapshot>;
  if (typeof data.provider !== 'string' || !(USAGE_PROVIDER_IDS as readonly string[]).includes(data.provider)) return null;
  const meters = (Array.isArray(data.meters) ? data.meters : []).filter(isMeter);
  const ringMeterId = typeof data.ringMeterId === 'string' && meters.some(meter => meter.id === data.ringMeterId)
    ? data.ringMeterId
    : null;
  return {
    provider: data.provider,
    meters,
    ringMeterId,
    lastUpdated: typeof data.lastUpdated === 'number' ? data.lastUpdated : 0,
    ...(typeof data.error === 'string' ? { error: data.error } : {}),
    ...(typeof data.notice === 'string' ? { notice: data.notice } : {}),
    ...(data.notInstalled === true ? { notInstalled: true } : {}),
    ...(Array.isArray(data.weeklyHistory) ? { weeklyHistory: data.weeklyHistory } : {}),
    ...(data.extras && typeof data.extras === 'object' ? { extras: data.extras } : {}),
  };
}

/**
 * Default rule for whether the gutter shows a provider's indicator: any meter,
 * or an error (so the reason is one click away). Hidden before the first read
 * and when the provider's tool is not installed. A provider whose detail lives
 * outside its meters extends this in its `USAGE_PROVIDER_UI` entry.
 */
export function hasUsageMetersOrError(snapshot: ProviderUsageSnapshot | null): boolean {
  if (!snapshot || snapshot.notInstalled) return false;
  return Boolean(snapshot.error) || snapshot.meters.length > 0;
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
