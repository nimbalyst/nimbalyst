// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { normalizeGeminiUsage } from '../geminiUsageAtoms';
import { isUsageSnapshotVisible } from '../providerUsageAtoms';
import { geminiUsageSnapshot } from '../../../../shared/geminiUsage';

describe('normalizeGeminiUsage', () => {
  // A main process older than the renderer (dev reload before a restart)
  // still sends the language-server shape; it crashed the gutter indicator.
  it('turns the previous language-server payload into no quota instead of crashing the indicator', () => {
    const usage = normalizeGeminiUsage({
      available: true, lastUpdated: 1, plan: 'Pro', credits: 3, models: [{ label: 'Gemini 4 Neon', remainingFraction: 0.5 }],
    });
    expect(usage?.groups).toEqual([]);
    expect(isUsageSnapshotVisible(geminiUsageSnapshot(usage!))).toBe(false);
  });

  it('keeps well-formed agy quota groups and drops malformed buckets', () => {
    const usage = normalizeGeminiUsage({
      available: true, lastUpdated: 2,
      groups: [
        { name: 'Gemini Models', buckets: [{ window: 'weekly', name: 'Weekly', remainingFraction: 0.7, resetsAt: null }, { window: '5h' }] },
        { name: 42, buckets: [] },
      ],
    });
    expect(usage?.groups).toEqual([
      { name: 'Gemini Models', buckets: [{ window: 'weekly', name: 'Weekly', remainingFraction: 0.7, resetsAt: null }] },
    ]);
  });

  // The normalizer rebuilds the payload field by field, so a field it does not copy never reaches the popover.
  it('passes the recorded weekly history through to the popover', () => {
    const weeklyHistory = [{ meter: 'gemini:gemini-models:weekly', label: 'Gemini Models · Weekly', utilization: 60, resetsAt: '2026-12-20T00:00:00Z', lastSeenAt: 1 }];
    expect(normalizeGeminiUsage({ groups: [], available: true, lastUpdated: 1, weeklyHistory })?.weeklyHistory).toEqual(weeklyHistory);
  });
});

describe('isUsageSnapshotVisible', () => {
  it('hides Gemini without agy, and shows it for an error or any bucket', () => {
    expect(isUsageSnapshotVisible(geminiUsageSnapshot({ groups: [], available: false, lastUpdated: 0, notInstalled: true, error: 'Install' }))).toBe(false);
    expect(isUsageSnapshotVisible(geminiUsageSnapshot({ groups: [], available: false, lastUpdated: 0, error: 'Sign in' }))).toBe(true);
    expect(isUsageSnapshotVisible(geminiUsageSnapshot({ groups: [{ name: 'G', buckets: [{ window: 'weekly', name: 'Weekly', remainingFraction: 1, resetsAt: null }] }], available: true, lastUpdated: 1 }))).toBe(true);
  });

  it('shows Codex with no limit windows only when it has reset credits or token usage', () => {
    const empty = { provider: 'codex' as const, meters: [], ringMeterId: null, lastUpdated: 1 };
    expect(isUsageSnapshotVisible(empty)).toBe(false);
    expect(isUsageSnapshotVisible({ ...empty, extras: { codex: { limits: [], rateLimitResetCredits: { availableCount: 1, credits: null } } } })).toBe(true);
    expect(isUsageSnapshotVisible({ ...empty, extras: { codex: { limits: [], tokenUsage: { totalTokens: 10, lastTokens: null } } } })).toBe(true);
  });
});
