// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: vi.fn(() => []) } }));
vi.mock('../../utils/logger', () => ({ logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));
vi.mock('@nimbalyst/runtime/ai/server/providers/GeminiCodingAgentProvider', () => ({
  GeminiCodingAgentProvider: { readUsage: vi.fn(), cliPath: vi.fn(() => null) },
}));

import {
  GEMINI_USAGE_UNREADABLE_MESSAGE,
  GeminiUsageServiceImpl,
  READ_THROTTLE_MS,
  type GeminiUsageData,
} from '../GeminiUsageService';
import { geminiUsageSnapshot } from '../../../shared/geminiUsage';

const snapshot = (remaining: number) => ({
  fetchedAt: 1,
  groups: [
    {
      name: 'Gemini Models',
      buckets: [
        { id: 'w', name: 'Weekly', window: 'weekly', remainingFraction: remaining, resetTime: '2026-12-20T00:00:00Z' },
        { id: 'h', name: '5 hour', window: '5h', remainingFraction: 0.9 },
      ],
    },
  ],
});

function makeService(readUsage: () => Promise<any>, installed = true) {
  const broadcasts: GeminiUsageData[] = [];
  const service = new GeminiUsageServiceImpl({
    readUsage: vi.fn(readUsage),
    isInstalled: () => installed,
    broadcast: (d) => broadcasts.push(d),
  });
  return { service, broadcasts, readUsage: (service as any).deps.readUsage as ReturnType<typeof vi.fn> };
}

describe('GeminiUsageService', () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
  afterEach(() => vi.useRealTimers());

  it('reads agy at most once per throttle window and shares an in-flight read', async () => {
    const { service, readUsage } = makeService(async () => snapshot(0.4));
    const [a, b] = await Promise.all([service.refresh(), service.recordActivity()]);
    expect(readUsage).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    expect(a.groups[0].buckets).toEqual([
      { window: 'weekly', name: 'Weekly', remainingFraction: 0.4, resetsAt: '2026-12-20T00:00:00Z' },
      { window: '5h', name: '5 hour', remainingFraction: 0.9, resetsAt: null },
    ]);

    vi.advanceTimersByTime(READ_THROTTLE_MS - 1);
    await service.refresh();
    expect(readUsage).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    await service.refresh();
    expect(readUsage).toHaveBeenCalledTimes(2);
  });

  it('runs no timer while idle', async () => {
    const { service, readUsage } = makeService(async () => snapshot(0.4));
    await service.refresh();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(readUsage).toHaveBeenCalledTimes(1);
  });

  it('keeps the last snapshot when a read fails and does not retry on its own', async () => {
    let fail = false;
    const { service, readUsage } = makeService(async () => (fail ? null : snapshot(0.4)));
    await service.refresh();
    fail = true;
    vi.advanceTimersByTime(READ_THROTTLE_MS);
    const stale = await service.refresh();
    expect(stale.groups[0].buckets[0].remainingFraction).toBe(0.4);
    expect(stale.error).toBe(GEMINI_USAGE_UNREADABLE_MESSAGE);
    vi.advanceTimersByTime(10 * READ_THROTTLE_MS);
    expect(readUsage).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not run agy when it is not installed', async () => {
    const { service, readUsage } = makeService(async () => snapshot(0.4), false);
    const data = await service.refresh();
    expect(readUsage).not.toHaveBeenCalled();
    expect(data.notInstalled).toBe(true);
  });
  it('clamps fractions to 0..1 and drops non-numeric buckets', async () => {
    const { service } = makeService(async () => ({
      fetchedAt: 5,
      groups: [{ name: 'G', buckets: [
        { id: 'a', name: 'Weekly', window: 'weekly', remainingFraction: 1.4 },
        { id: 'b', name: '5 hour', window: '5h', remainingFraction: -0.2, resetTime: 'r' },
        { id: 'c', name: 'Bad', window: 'weekly', remainingFraction: Number.NaN },
      ] }],
    }));
    const data = await service.refresh();
    expect(data.groups[0].buckets.map((b) => [b.remainingFraction, b.resetsAt])).toEqual([[1, null], [0, 'r']]);
    expect(data.lastUpdated).toBe(5);
  });

  it('records the weekly buckets on each read and keeps the history when a later read fails', async () => {
    let now = 1_000;
    let fail = false;
    const recorded: unknown[] = [];
    const history = [{ meter: 'gemini:gemini-models:weekly', label: 'Gemini Models · Weekly', utilization: 60, resetsAt: '2026-12-20T00:00:00Z', lastSeenAt: 1 }];
    const service = new GeminiUsageServiceImpl({
      readUsage: async () => (fail ? null : snapshot(0.4)),
      isInstalled: () => true,
      broadcast: () => {},
      recordHistory: (snapshot) => { recorded.push(snapshot); return history; },
      now: () => now,
    });
    expect((await service.refresh()).weeklyHistory).toBe(history);
    expect(recorded).toHaveLength(1);

    fail = true;
    now += READ_THROTTLE_MS;
    const stale = await service.refresh();
    expect(stale.error).toBe(GEMINI_USAGE_UNREADABLE_MESSAGE);
    expect(stale.weeklyHistory).toBe(history);
    expect(recorded).toHaveLength(1);
  });
});

describe('geminiUsageSnapshot', () => {
  it('maps each bucket to a remaining-quota meter under its group and rings the most-used one', () => {
    const snapshot = geminiUsageSnapshot({
      available: true, lastUpdated: 7,
      groups: [
        { name: 'Gemini Models', description: 'Pro and Flash', buckets: [
          { window: 'weekly', name: 'Weekly', remainingFraction: 0.25, resetsAt: '2026-12-20T00:00:00Z' },
          { window: '5h', name: '5 hour', remainingFraction: 0.5, resetsAt: null },
        ] },
        { name: 'Claude and GPT models', buckets: [{ window: 'monthly', name: 'Monthly', remainingFraction: 1, resetsAt: null }] },
      ],
    });
    expect(snapshot.meters.map(m => [m.id, m.label, m.group?.name, m.windowMs, m.utilization, !!m.primary, m.showRemaining])).toEqual([
      ['gemini:gemini-models:weekly', 'Weekly', 'Gemini Models', 7 * 24 * 60 * 60 * 1000, 75, true, true],
      ['gemini:gemini-models:5h', '5-hour', 'Gemini Models', 5 * 60 * 60 * 1000, 50, false, true],
      ['gemini:claude-and-gpt-models:monthly', 'Monthly', 'Claude and GPT models', null, 0, false, true],
    ]);
    expect(snapshot.meters[0].group?.description).toBe('Pro and Flash');
    expect(snapshot.ringMeterId).toBe('gemini:gemini-models:weekly');
  });

  it('keeps stale groups next to the error, and carries notInstalled', () => {
    const stale = geminiUsageSnapshot({
      available: true, lastUpdated: 7, error: GEMINI_USAGE_UNREADABLE_MESSAGE,
      groups: [{ name: 'Gemini Models', buckets: [{ window: 'weekly', name: 'Weekly', remainingFraction: 0.5, resetsAt: null }] }],
    });
    expect(stale.meters).toHaveLength(1);
    expect(stale.error).toBe(GEMINI_USAGE_UNREADABLE_MESSAGE);
    expect(geminiUsageSnapshot({ groups: [], available: false, lastUpdated: 0, notInstalled: true }).notInstalled).toBe(true);
  });
});
