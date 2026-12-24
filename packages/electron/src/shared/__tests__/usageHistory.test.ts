// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { claudeUsageSnapshot } from '../claudeUsage';
import { codexUsageSnapshot } from '../codexUsage';
import { geminiUsageSnapshot } from '../geminiUsage';
import {
  usageWeekSamples,
  usageWeeksByMeter,
  recordUsageWeekSamples,
  type UsageWeekRecord,
} from '../usageHistory';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const RESET_1 = '2026-10-27T17:00:00Z';
const RESET_2 = '2026-11-03T17:00:00Z';
const reset1Ms = Date.parse(RESET_1);

function weekly(utilization: number, resetsAt: string | null) {
  return { meter: 'claude:weekly', label: 'Weekly', utilization, resetsAt, primary: true };
}

describe('weekly usage history', () => {
  it('keeps the last reading of each window and closes it when the reset passes', () => {
    let history: UsageWeekRecord[] = [];
    history = recordUsageWeekSamples(history, [weekly(40, RESET_1)], reset1Ms - 3 * DAY);
    // Reset timestamps drift slightly between polls; still the same window.
    history = recordUsageWeekSamples(history, [weekly(82, '2026-10-27T17:00:00.412Z')], reset1Ms - 2 * HOUR);
    // Error responses carry no reset time and must not create or overwrite a week.
    history = recordUsageWeekSamples(history, [weekly(0, null)], reset1Ms - HOUR);
    history = recordUsageWeekSamples(history, [weekly(5, RESET_2)], reset1Ms + HOUR);

    expect(history.map(r => [r.utilization, r.resetsAt])).toEqual([
      [82, '2026-10-27T17:00:00.412Z'],
      [5, RESET_2],
    ]);
    expect(usageWeeksByMeter(history, reset1Ms + HOUR)).toEqual([{
      meter: 'claude:weekly',
      label: 'Weekly',
      primary: true,
      weeks: [
        expect.objectContaining({ utilization: 5, inProgress: true, partial: false }),
        expect.objectContaining({ utilization: 82, inProgress: false, partial: false }),
      ],
    }]);
  });

  it('keeps a point for each change in utilization so the week can be graphed', () => {
    let history: UsageWeekRecord[] = [];
    for (const [hoursBeforeReset, value] of [[72, 10], [48, 10], [24, 40.04], [2, 61]]) {
      history = recordUsageWeekSamples(history, [weekly(value, RESET_1)], reset1Ms - hoursBeforeReset * HOUR);
    }
    expect(history[0].points).toEqual([
      [reset1Ms - 72 * HOUR, 10],
      [reset1Ms - 24 * HOUR, 40],
      [reset1Ms - 2 * HOUR, 61],
    ]);
    expect(history[0].lastSeenAt).toBe(reset1Ms - 2 * HOUR);
  });

  it('marks a week partial when the app was closed long before its reset', () => {
    let history = recordUsageWeekSamples([], [weekly(30, RESET_1)], reset1Ms - 2 * DAY);
    history = recordUsageWeekSamples(history, [weekly(10, RESET_2)], reset1Ms + DAY);
    const [meter] = usageWeeksByMeter(history, Date.parse(RESET_2) + HOUR);
    expect(meter.weeks.map(w => [w.resetsAt, w.utilization, w.partial])).toEqual([
      [RESET_2, 10, true],
      [RESET_1, 30, true],
    ]);
  });

  it('lists the main weekly meter first even when a model limit reset earlier', () => {
    const fable = { meter: 'claude:model:fable', label: 'Fable (Weekly)', utilization: 0, resetsAt: '2026-10-27T16:59:59Z' };
    const history = recordUsageWeekSamples([], [weekly(68, RESET_1), fable], reset1Ms - DAY);
    expect(usageWeeksByMeter(history, reset1Ms - DAY).map(m => m.meter)).toEqual([
      'claude:weekly',
      'claude:model:fable',
    ]);
  });

  it('ignores resets already in the past or further out than a week', () => {
    const now = reset1Ms - DAY;
    expect(recordUsageWeekSamples([], [
      weekly(50, '2026-10-20T17:00:00Z'),
      weekly(50, '2026-11-10T17:00:00Z'),
    ], now)).toEqual([]);
  });

  it('records the Claude weekly and model meters from a snapshot under the stored ids', () => {
    expect(usageWeekSamples(claudeUsageSnapshot({
      fiveHour: { utilization: 20, resetsAt: RESET_1 },
      sevenDay: { utilization: 35, resetsAt: RESET_2 },
      weeklyModelLimits: [{ model: 'Fable', utilization: 86, resetsAt: RESET_2 }],
      sevenDayOpus: { utilization: 0, resetsAt: RESET_2 },
      lastUpdated: 1,
    }))).toEqual([
      { meter: 'claude:weekly', label: 'Weekly', utilization: 35, resetsAt: RESET_2, primary: true },
      { meter: 'claude:model:fable', label: 'Fable (Weekly)', utilization: 86, resetsAt: RESET_2 },
      { meter: 'claude:model:opus', label: 'Opus (Weekly)', utilization: 0, resetsAt: RESET_2 },
    ]);
    expect(usageWeekSamples(claudeUsageSnapshot({
      fiveHour: null, sevenDay: { utilization: 0, resetsAt: null }, lastUpdated: 1, error: 'Rate limited',
    }))).toEqual([]);
  });

  it('records only the weekly Codex windows', () => {
    expect(usageWeekSamples(codexUsageSnapshot({
      lastUpdated: 1,
      limits: [{
        id: 'codex',
        name: null,
        planType: null, credits: null, individualLimit: null, rateLimitReachedType: null,
        windows: [
          { slot: 'primary', usedPercent: 12, windowDurationMins: 300, resetsAt: RESET_1 },
          { slot: 'secondary', usedPercent: 64, windowDurationMins: 10080, resetsAt: RESET_2 },
        ],
      }, {
        id: 'codex_bengalfox',
        name: 'Spark',
        planType: null, credits: null, individualLimit: null, rateLimitReachedType: null,
        windows: [{ slot: 'primary', usedPercent: 4, windowDurationMins: 10080, resetsAt: RESET_2 }],
      }],
    }))).toEqual([
      { meter: 'codex:codex:secondary', label: 'Weekly', utilization: 64, resetsAt: RESET_2, primary: true },
      { meter: 'codex:codex_bengalfox:primary', label: 'Spark · Weekly', utilization: 4, resetsAt: RESET_2 },
    ]);
  });

  it('records the weekly Gemini buckets as used percent, one meter per quota group', () => {
    const usage = {
      available: true,
      lastUpdated: 1,
      groups: [
        { name: 'Gemini Models', buckets: [
          { window: 'weekly', name: 'Weekly', remainingFraction: 0.25, resetsAt: RESET_2 },
          { window: '5h', name: '5 hour', remainingFraction: 0.9, resetsAt: RESET_1 },
        ] },
        { name: 'Claude and GPT models', buckets: [
          { window: 'weekly', name: 'Weekly', remainingFraction: 1, resetsAt: RESET_2 },
        ] },
      ],
    };
    expect(usageWeekSamples(geminiUsageSnapshot(usage))).toEqual([
      { meter: 'gemini:gemini-models:weekly', label: 'Gemini Models · Weekly', utilization: 75, resetsAt: RESET_2, primary: true },
      { meter: 'gemini:claude-and-gpt-models:weekly', label: 'Claude and GPT models · Weekly', utilization: 0, resetsAt: RESET_2 },
    ]);
    // Stale groups kept next to a failed read are not recorded again.
    expect(usageWeekSamples(geminiUsageSnapshot({ ...usage, error: 'unreadable' }))).toEqual([]);
  });

  it('charts the meter recorded as primary first, including weeks stored before the flag existed', () => {
    const now = reset1Ms - DAY;
    const legacy: UsageWeekRecord = { meter: 'gemini:gemini-models:weekly', label: 'Gemini Models · Weekly', utilization: 30, resetsAt: '2026-10-20T17:00:00Z', lastSeenAt: now - 7 * DAY };
    const records = recordUsageWeekSamples([legacy], [
      { meter: 'gemini:claude-and-gpt-models:weekly', label: 'Claude and GPT models · Weekly', utilization: 10, resetsAt: RESET_1 },
      { meter: 'gemini:gemini-models:weekly', label: 'Gemini Models · Weekly', utilization: 40, resetsAt: new Date(reset1Ms + HOUR * 2).toISOString(), primary: true },
    ], now);
    const meters = usageWeeksByMeter(records, now);
    expect(meters.map(m => [m.meter, m.weeks.length])).toEqual([
      ['gemini:gemini-models:weekly', 2],
      ['gemini:claude-and-gpt-models:weekly', 1],
    ]);
  });

  it('folds repeated Gemini group/window buckets into the stored record, in either bucket order', () => {
    const id = 'gemini:gemini-models:weekly';
    const old: UsageWeekRecord = { meter: id, label: 'Gemini Models · Weekly', utilization: 10, resetsAt: RESET_1, lastSeenAt: reset1Ms - 3 * DAY, points: [[reset1Ms - 3 * DAY, 10]] };
    const group = (first: number, second: number) => ({
      available: true, lastUpdated: 1,
      groups: [{ name: 'Gemini Models', buckets: [
        { window: 'weekly', name: 'Pro weekly', remainingFraction: 1 - first / 100, resetsAt: RESET_1 },
        { window: 'weekly', name: 'Flash weekly', remainingFraction: 1 - second / 100, resetsAt: RESET_1 },
      ] }],
    });
    const snapshot = geminiUsageSnapshot(group(20, 40));
    // The snapshot keeps both buckets apart for the ring and the popover...
    expect(new Set(snapshot.meters.map(m => m.id)).size).toBe(2);
    // ...but both record under the one stored id; the last one wins, as before.
    let records = recordUsageWeekSamples([old], usageWeekSamples(snapshot), reset1Ms - 2 * DAY);
    expect(records.map(r => [r.meter, r.utilization])).toEqual([[id, 40]]);
    records = recordUsageWeekSamples(records, usageWeekSamples(geminiUsageSnapshot(group(40, 20))), reset1Ms - DAY);
    expect(records.map(r => [r.meter, r.utilization])).toEqual([[id, 20]]);
    expect(records[0].points?.[0]).toEqual([reset1Ms - 3 * DAY, 10]);
  });

  it('charts the account-wide meter first from legacy records alone, with no new reading', () => {
    const now = Date.parse(RESET_2) + HOUR;
    const legacy = (meter: string, label: string, resetsAt: string): UsageWeekRecord =>
      ({ meter, label, utilization: 30, resetsAt, lastSeenAt: Date.parse(resetsAt) - HOUR });
    // Each model limit resets a moment before its provider's account-wide limit.
    const records = [
      legacy('codex:spark:primary', 'Spark · Weekly', '2026-10-27T16:00:00Z'),
      legacy('codex:codex:secondary', 'Weekly', RESET_1),
      legacy('claude:model:fable', 'Fable (Weekly)', '2026-10-27T16:00:00Z'),
      legacy('claude:weekly', 'Weekly', RESET_1),
      legacy('gemini:claude-and-gpt-models:weekly', 'Claude and GPT models · Weekly', '2026-10-27T16:00:00Z'),
      legacy('gemini:gemini-models:weekly', 'Gemini Models · Weekly', RESET_1),
    ];
    for (const provider of ['codex', 'claude', 'gemini']) {
      const meters = usageWeeksByMeter(records.filter(r => r.meter.startsWith(`${provider}:`)), now);
      expect(meters.map(m => m.meter)).toEqual({
        codex: ['codex:codex:secondary', 'codex:spark:primary'],
        claude: ['claude:weekly', 'claude:model:fable'],
        gemini: ['gemini:gemini-models:weekly', 'gemini:claude-and-gpt-models:weekly'],
      }[provider]);
    }
  });
});
