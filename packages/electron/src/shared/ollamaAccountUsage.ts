import { mostConstrainedMeterId, type OllamaUsageExtras, type ProviderUsageSnapshot, type UsageMeter } from './providerUsage';

export const OLLAMA_CLOUD_ORIGIN = 'https://ollama.com';
export const OLLAMA_POLL_MS = 60_000;

export interface OllamaUsageSettings {
  enabled: boolean;
  endpointId: string | null;
}

export const DEFAULT_OLLAMA_USAGE_SETTINGS: OllamaUsageSettings = { enabled: false, endpointId: null };

export function isOllamaCloudEndpoint(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return url.origin === OLLAMA_CLOUD_ORIGIN && !url.username && !url.password;
  } catch {
    return false;
  }
}

interface OllamaBalance {
  includedBalance?: number;
  includedAllowance?: number;
  purchasedBalance?: number;
  noIncludedAllowance?: boolean;
  meters: UsageMeter[];
}
type OllamaHistory = NonNullable<OllamaUsageExtras['history']>;

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function nonnegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function utcDate(value: unknown): string | null {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)
    && Number.isFinite(Date.parse(value)) ? value : null;
}

/** Ollama Cloud's balance endpoint reports credits or legacy limits. */
export function parseOllamaBalance(raw: unknown): OllamaBalance | null {
  const data = object(raw);
  const included = object(data.included);
  const purchasedBalance = nonnegative(object(data.purchased).balance_usd);
  const includedBalance = nonnegative(included.balance_usd);
  const includedAllowance = nonnegative(included.allowance_usd);
  const noIncludedAllowance = purchasedBalance !== undefined
    && !('session' in included) && !('weekly' in included)
    && (data.included == null
      || (data.included === included && Object.keys(included).length === 0)
      || (includedAllowance === 0 && (included.balance_usd === undefined || includedBalance === 0)));
  const meters: UsageMeter[] = [];
  if (includedBalance !== undefined && includedAllowance !== undefined
    && includedAllowance > 0 && includedBalance <= includedAllowance) {
    const period = object(included.period);
    const from = utcDate(period.from);
    const until = utcDate(period.until);
    const duration = from && until ? Date.parse(until) - Date.parse(from) : 0;
    meters.push({
      id: 'ollama:included', label: 'Included credits', windowMs: duration > 0 ? duration : null,
      utilization: (1 - includedBalance / includedAllowance) * 100, resetsAt: until,
    });
  } else if (includedBalance === undefined && includedAllowance === undefined) {
    for (const [key, label] of [['session', 'Session'], ['weekly', 'Weekly']] as const) {
      const limit = object(included[key]);
      const remaining = nonnegative(limit.remaining_percent);
      if (remaining === undefined || remaining > 100) continue;
      meters.push({
        id: 'ollama:' + key, label, utilization: 100 - remaining, windowMs: null, resetsAt: utcDate(limit.resets_at),
      });
    }
  }
  return meters.length || includedBalance !== undefined || purchasedBalance !== undefined
    ? { meters, includedBalance, includedAllowance, purchasedBalance, noIncludedAllowance }
    : null;
}

export function parseOllamaHistory(raw: unknown): OllamaHistory | null {
  const data = object(raw);
  if (data.range !== '7d' || data.scope !== 'self') return null;
  const totals = object(data.totals);
  const requestCount = nonnegative(totals.request_count);
  if (requestCount === undefined || !Number.isSafeInteger(requestCount)) return null;
  const models: OllamaHistory['models'] = [];
  for (const value of Array.isArray(totals.groups) ? totals.groups : []) {
    const group = object(value);
    const count = nonnegative(group.request_count);
    if (typeof group.model !== 'string' || !group.model.trim() || group.model.length > 128
      || count === undefined || !Number.isSafeInteger(count)) continue;
    models.push({ name: group.model, requestCount: count });
  }
  return { requestCount, models: models.sort((left, right) => right.requestCount - left.requestCount) };
}

export function ollamaUsageSnapshot(
  balance: OllamaBalance | null, history: OllamaHistory | null, observedAt: number, now = observedAt,
): ProviderUsageSnapshot {
  const meters = balance?.meters.filter(meter => !meter.resetsAt || Date.parse(meter.resetsAt) > now) ?? [];
  const includedExpired = Boolean(balance?.meters.length && !meters.length);
  return {
    provider: 'ollama',
    meters,
    ringMeterId: mostConstrainedMeterId(meters),
    lastUpdated: balance || history ? observedAt : 0,
    error: meters.length || balance?.noIncludedAllowance ? undefined : 'Ollama Cloud usage is unavailable.',
    notice: balance?.noIncludedAllowance ? 'No included allowance on this account.' : undefined,
    extras: { ollama: {
      includedBalance: includedExpired || balance?.noIncludedAllowance ? undefined : balance?.includedBalance,
      includedAllowance: includedExpired || balance?.noIncludedAllowance ? undefined : balance?.includedAllowance,
      purchasedBalance: balance?.purchasedBalance,
      history: history ?? undefined,
    } },
  };
}
