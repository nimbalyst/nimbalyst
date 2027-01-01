// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { ollamaUsageSnapshot, parseOllamaBalance, parseOllamaHistory } from '../ollamaAccountUsage';

const from = '2026-12-01T00:00:00Z';
const until = '2027-01-01T00:00:00Z';
const now = Date.parse('2026-12-24T00:00:00Z');

describe('Ollama account usage', () => {
  it('uses the included balance for the ring and shows purchased credits separately', () => {
    const balance = parseOllamaBalance({
      included: { balance_usd: 24, allowance_usd: 60, period: { from, until } },
      purchased: { balance_usd: 10 },
    });
    const snapshot = ollamaUsageSnapshot(balance, null, now);
    expect(snapshot.ringMeterId).toBe('ollama:included');
    expect(snapshot.meters).toEqual([expect.objectContaining({
      utilization: 60, resetsAt: until, windowMs: Date.parse(until) - Date.parse(from),
    })]);
    expect(snapshot.extras?.ollama).toMatchObject({ includedBalance: 24, includedAllowance: 60, purchasedBalance: 10 });
  });

  it('uses the most constrained legacy limit without assuming window bounds', () => {
    const balance = parseOllamaBalance({ included: {
      session: { remaining_percent: 41, resets_at: until },
      weekly: { remaining_percent: 0, resets_at: until },
    }, purchased: { balance_usd: 0 } });
    const snapshot = ollamaUsageSnapshot(balance, null, now);
    expect(snapshot.ringMeterId).toBe('ollama:weekly');
    expect(snapshot.meters.map(meter => [meter.utilization, meter.windowMs])).toEqual([[59, null], [100, null]]);
    expect(snapshot.extras?.ollama?.purchasedBalance).toBe(0);
  });

  it('does not derive allowance from invalid balances, expired limits or history', () => {
    const balance = parseOllamaBalance({
      included: { balance_usd: null, allowance_usd: '60', session: { remaining_percent: 110 } },
      purchased: {},
    });
    expect(balance).toBeNull();
    const expired = parseOllamaBalance({
      included: { session: { remaining_percent: 25, resets_at: from } },
      purchased: { balance_usd: 5 },
    });
    const history = parseOllamaHistory({ range: '7d', scope: 'self', totals: {
      request_count: 8,
      groups: [{ model: 'example-model', request_count: 8 }],
    } });
    const snapshot = ollamaUsageSnapshot(expired, history, now);
    expect(snapshot.meters).toEqual([]);
    expect(snapshot.ringMeterId).toBeNull();
    expect(snapshot.extras?.ollama?.history).toEqual({ requestCount: 8, models: [{ name: 'example-model', requestCount: 8 }] });
    expect(ollamaUsageSnapshot(null, history, now).error).toMatch(/unavailable/i);
    expect(parseOllamaHistory({ range: '7d', scope: 'team', totals: { request_count: 8 } })).toBeNull();
  });
});
