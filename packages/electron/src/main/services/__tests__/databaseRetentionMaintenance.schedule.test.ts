// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../../utils/store', () => ({
  getAppSetting: (key: string) => settings.get(key),
  setAppSetting: (key: string, value: unknown) => { settings.set(key, value); },
  getDatabaseMaintenanceSettings: () => ({ toolOutputRetentionDays: 30 }),
  getToolOutputRetentionCursor: () => 0,
  setToolOutputRetentionCursor: () => {},
}));
vi.mock('../../utils/logger', () => ({ logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));

import { DAILY_MS, scheduleDailyMaintenance } from '../databaseRetentionMaintenance';

const HOUR = 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 6, 14, 0, 0);

/**
 * One app launch at `at`: first-usable fires immediately. Returns the job's
 * timer tick so a test can advance the clock while the app stays open.
 */
async function launch(fn: () => Promise<unknown>, at: number, clock: { now: number }) {
  clock.now = at;
  let tick: (() => void) | undefined;
  let firstRun: Promise<unknown> | undefined;
  scheduleDailyMaintenance('job', fn, {
    runWhenFirstUsable: (_label, task) => { firstRun = Promise.resolve(task()); },
    setInterval: (cb) => { tick = cb; return {}; },
    now: () => clock.now,
  });
  await firstRun;
  return async (advanceTo: number) => {
    clock.now = advanceTo;
    tick!();
    await new Promise((r) => setTimeout(r, 0));
  };
}

describe('scheduleDailyMaintenance across launches', () => {
  let clock: { now: number };

  beforeEach(() => {
    settings.clear();
    clock = { now: T0 };
  });

  it('a relaunch within a day of the last run does not run the job again', async () => {
    const fn = vi.fn(async () => {});
    await launch(fn, T0, clock);
    await launch(fn, T0 + HOUR, clock);
    expect(fn).toHaveBeenCalledTimes(1);

    await launch(fn, T0 + DAILY_MS + HOUR, clock);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('a failed run is retried on the next launch', async () => {
    const fn = vi.fn(async (): Promise<void> => { throw new Error('worker busy'); });
    await launch(fn, T0, clock).catch(() => {});
    fn.mockImplementation(async () => {});
    await launch(fn, T0 + HOUR, clock);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('a job skipped at launch still runs a day after its last run while the app stays open', async () => {
    const fn = vi.fn(async () => {});
    await launch(fn, T0, clock);
    const advance = await launch(fn, T0 + 20 * HOUR, clock);
    expect(fn).toHaveBeenCalledTimes(1);

    await advance(T0 + 23 * HOUR);
    expect(fn).toHaveBeenCalledTimes(1);
    await advance(T0 + DAILY_MS + HOUR);
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
