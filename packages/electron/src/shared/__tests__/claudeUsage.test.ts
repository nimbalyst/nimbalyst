// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { claudeUsageSnapshot, parseClaudeUsageResponse, parseWeeklyModelLimits } from '../claudeUsage';

describe('Claude weekly model limits', () => {
  it('reads Fable from the live API shape even when its model id is null', () => {
    expect(parseWeeklyModelLimits([
      { kind: 'weekly_all', percent: 73, scope: null },
      { kind: 'weekly_scoped', percent: 86, resets_at: '2026-09-15T18:59:59Z', scope: { model: { id: null, display_name: 'Fable' }, surface: null }, is_active: true },
      { kind: 'weekly_scoped', percent: 0, resets_at: null, scope: { model: { id: 'future', display_name: 'Future' } }, is_active: false },
    ])).toEqual([
      { model: 'Fable', utilization: 86, resetsAt: '2026-09-15T18:59:59Z', isActive: true },
      { model: 'Future', utilization: 0, resetsAt: null, isActive: false },
    ]);
  });

  it('handles older responses and skips malformed model limits instead of inventing remaining quota', () => {
    expect(parseWeeklyModelLimits(undefined)).toEqual([]);
    expect(parseWeeklyModelLimits(null)).toEqual([]);
    expect(parseWeeklyModelLimits([{ kind: 'weekly_scoped', percent: 5, scope: { surface: 'cowork' } }])).toEqual([]);
    expect(parseWeeklyModelLimits([
      { kind: 'weekly_scoped', percent: null, scope: { model: { display_name: 'Fable' } } },
      { kind: 'weekly_scoped', percent: 12, scope: { model: { display_name: 'Opus' } } },
    ])).toEqual([{ model: 'Opus', utilization: 12, resetsAt: null }]);
  });

  it('reads a numeric string, clamps to 100 and drops a reset time it cannot read', () => {
    expect(parseWeeklyModelLimits([
      { kind: 'weekly_scoped', percent: '140', resets_at: 'tomorrow-ish', scope: { model: { display_name: 'Opus' } } },
    ])).toMatchObject([{ model: 'Opus', utilization: 100, resetsAt: null }]);
  });
});

describe('Claude plans without a 5-hour session limit', () => {
  it('reports no session window when the API sends five_hour: null, and headlines the weekly window', () => {
    const usage = parseClaudeUsageResponse({
      five_hour: null,
      seven_day: { utilization: 35, resets_at: '2026-11-03T18:59:59Z' },
      seven_day_opus: null,
      limits: [],
    }, 1000);
    expect(usage.fiveHour).toBeNull();
    expect(usage.sevenDayOpus).toBeUndefined();
    expect(claudeUsageSnapshot(usage).ringMeterId).toBe('claude:weekly');
  });

  it('keeps an idle session window (0%, no reset) as a real session limit', () => {
    const usage = parseClaudeUsageResponse({
      five_hour: { utilization: 0, resets_at: null },
      seven_day: { utilization: 12, resets_at: null },
    }, 1000);
    expect(usage.fiveHour).toEqual({ utilization: 0, resetsAt: null });
    expect(claudeUsageSnapshot(usage).ringMeterId).toBe('claude:session');
  });
});

describe('Claude usage snapshot', () => {
  const WEEK = 7 * 24 * 60 * 60 * 1000;
  it('maps session, weekly and model limits to meters with the stored history ids', () => {
    const usage = parseClaudeUsageResponse({
      five_hour: { utilization: 20, resets_at: '2026-11-01T05:00:00Z' },
      seven_day: { utilization: 35, resets_at: '2026-11-03T18:59:59Z' },
      seven_day_opus: { utilization: 0, resets_at: '2026-11-03T18:59:59Z' },
      limits: [{ kind: 'weekly_scoped', percent: 86, resets_at: '2026-11-03T18:59:59Z', scope: { model: { display_name: 'Fable' } } }],
    }, 1000);
    const snapshot = claudeUsageSnapshot(usage);
    expect(snapshot.ringMeterId).toBe('claude:session');
    expect(snapshot.meters.map(m => [m.id, m.label, m.utilization, m.windowMs, !!m.primary, !!m.hidden])).toEqual([
      ['claude:session', 'Session', 20, 5 * 60 * 60 * 1000, false, false],
      ['claude:weekly', 'Weekly', 35, WEEK, true, false],
      ['claude:model:fable', 'Fable (Weekly)', 86, WEEK, false, false],
      // Legacy Opus at 0% is kept for history but not shown.
      ['claude:model:opus', 'Opus (Weekly)', 0, WEEK, false, true],
    ]);
  });

  it('rings the weekly meter on plans without a session limit, and drops the legacy Opus field when a labelled Opus limit exists', () => {
    const usage = parseClaudeUsageResponse({
      five_hour: null,
      seven_day: { utilization: 35, resets_at: null },
      seven_day_opus: { utilization: 40, resets_at: null },
      limits: [{ kind: 'weekly_scoped', percent: 50, resets_at: null, scope: { model: { display_name: 'Opus' } } }],
    }, 1000);
    const snapshot = claudeUsageSnapshot(usage);
    expect(snapshot.ringMeterId).toBe('claude:weekly');
    expect(snapshot.meters.map(m => [m.id, m.utilization])).toEqual([['claude:weekly', 35], ['claude:model:opus', 50]]);
  });

  it('keeps idle limits at zero for history only, and marks the limit that is stopping you', () => {
    const usage = parseClaudeUsageResponse({
      seven_day: { utilization: 35, resets_at: null },
      limits: [
        { kind: 'weekly_scoped', percent: 0, is_active: false, scope: { model: { display_name: 'Quill' } } },
        { kind: 'weekly_scoped', percent: 100, is_active: true, scope: { model: { display_name: 'Fable' } } },
        { kind: 'renamed_quota', percent: 60, is_active: false, scope: { model: { display_name: 'Opus' } } },
      ],
    }, 1000);
    expect(claudeUsageSnapshot(usage).meters.slice(1).map(m => [m.label, m.subtitle, m.windowMs, !!m.hidden])).toEqual([
      ['Quill (Weekly)', '7-day window', WEEK, true],
      ['Fable (Weekly)', '7-day window · limiting you now', WEEK, false],
      ['Opus', 'Provider window unknown', null, false],
    ]);
  });

  it('gives two limits of one model their own meter ids and one history id', () => {
    const limit = { kind: 'weekly_scoped', percent: 10, scope: { model: { display_name: 'Opus' } } };
    const meters = claudeUsageSnapshot(parseClaudeUsageResponse({ limits: [limit, limit] }, 1000)).meters.slice(1);
    expect(meters.map(m => [m.id, m.historyId])).toEqual([['claude:model:opus', undefined], ['claude:model:opus#2', 'claude:model:opus']]);
  });

  it('keeps session and weekly numeric when the provider sends something else', () => {
    const usage = parseClaudeUsageResponse({
      five_hour: { utilization: '35', resets_at: 123 },
      seven_day: { utilization: {}, resets_at: '2026-11-18T00:00:00Z' },
    }, 1000);
    expect(usage.fiveHour).toEqual({ utilization: 35, resetsAt: null });
    expect(usage.sevenDay).toEqual({ utilization: 0, resetsAt: '2026-11-18T00:00:00Z' });
  });

  it('has no meters and no ring on an error payload', () => {
    const snapshot = claudeUsageSnapshot({
      fiveHour: { utilization: 0, resetsAt: null }, sevenDay: { utilization: 0, resetsAt: null }, lastUpdated: 5, error: 'Rate limited',
    });
    expect(snapshot).toEqual({ provider: 'claude', meters: [], ringMeterId: null, lastUpdated: 5, error: 'Rate limited' });
  });
});
