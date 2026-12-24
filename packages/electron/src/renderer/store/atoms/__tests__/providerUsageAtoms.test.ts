// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { normalizeProviderUsageSnapshot } from '../providerUsageAtoms';
import { USAGE_PROVIDER_UI } from '../../../components/UsageIndicator/usageProviders';
import { geminiUsageSnapshot } from '../../../../shared/geminiUsage';

describe('normalizeProviderUsageSnapshot', () => {
  // A main process of another version (dev reload before a restart) can send
  // a different shape; a payload read as quota once crashed the gutter.
  it('drops payloads that are not a snapshot for a known provider', () => {
    expect(normalizeProviderUsageSnapshot(null)).toBeNull();
    expect(normalizeProviderUsageSnapshot({ groups: [], available: true, lastUpdated: 1 })).toBeNull();
    expect(normalizeProviderUsageSnapshot({ provider: 'other', meters: [] })).toBeNull();
  });

  it('keeps well-formed meters, drops malformed ones, and clears a ring id that no longer matches', () => {
    const snapshot = normalizeProviderUsageSnapshot({
      provider: 'gemini', lastUpdated: 2, ringMeterId: 'gemini:bad',
      meters: [
        { id: 'gemini:gemini-models:weekly', label: 'Weekly', windowMs: 1, utilization: 30, resetsAt: null },
        { id: 'gemini:bad', label: '5-hour', windowMs: 1, utilization: Number.NaN, resetsAt: null },
        { id: 42 },
      ],
    });
    expect(snapshot?.meters.map(m => m.id)).toEqual(['gemini:gemini-models:weekly']);
    expect(snapshot?.ringMeterId).toBeNull();
  });

  // The normalizer rebuilds the payload field by field, so a field it does not copy never reaches the popover.
  it('passes history, extras and flags through to the popover', () => {
    const weeklyHistory = [{ meter: 'gemini:gemini-models:weekly', label: 'Gemini Models · Weekly', utilization: 60, resetsAt: '2026-12-20T00:00:00Z', lastSeenAt: 1 }];
    const extras = { codex: { limits: [], rateLimitResetCredits: { availableCount: 1, credits: null } } };
    expect(normalizeProviderUsageSnapshot({ provider: 'codex', meters: [], ringMeterId: null, lastUpdated: 1, weeklyHistory, extras, notice: 'n', error: 'e' }))
      .toEqual({ provider: 'codex', meters: [], ringMeterId: null, lastUpdated: 1, weeklyHistory, extras, notice: 'n', error: 'e' });
    expect(normalizeProviderUsageSnapshot({ provider: 'gemini', meters: [], ringMeterId: null, lastUpdated: 0, notInstalled: true })?.notInstalled).toBe(true);
  });
});

describe('indicator visibility per provider', () => {
  const { claude, codex, gemini } = USAGE_PROVIDER_UI;

  it('hides every provider before the first read', () => {
    for (const ui of [claude, codex, gemini]) expect(ui.isVisible(null)).toBe(false);
  });

  it('hides Gemini without agy, and shows it for an error or any bucket', () => {
    expect(gemini.isVisible(geminiUsageSnapshot({ groups: [], available: false, lastUpdated: 0, notInstalled: true, error: 'Install' }))).toBe(false);
    expect(gemini.isVisible(geminiUsageSnapshot({ groups: [], available: false, lastUpdated: 0, error: 'Sign in' }))).toBe(true);
    expect(gemini.isVisible(geminiUsageSnapshot({ groups: [{ name: 'G', buckets: [{ window: 'weekly', name: 'Weekly', remainingFraction: 1, resetsAt: null }] }], available: true, lastUpdated: 1 }))).toBe(true);
  });

  it('shows Codex with no limit windows only when it has reset credits or token usage', () => {
    const empty = { provider: 'codex' as const, meters: [], ringMeterId: null, lastUpdated: 1 };
    expect(codex.isVisible(empty)).toBe(false);
    expect(codex.isVisible({ ...empty, error: 'No Codex usage data found.' })).toBe(true);
    expect(codex.isVisible({ ...empty, extras: { codex: { limits: [], rateLimitResetCredits: { availableCount: 1, credits: null } } } })).toBe(true);
    expect(codex.isVisible({ ...empty, extras: { codex: { limits: [], tokenUsage: { totalTokens: 10, lastTokens: null } } } })).toBe(true);
    expect(codex.isVisible({ ...empty, extras: { codex: { limits: [], tokenUsage: { totalTokens: 0, lastTokens: null } } } })).toBe(false);
  });
});
