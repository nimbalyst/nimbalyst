import type { RelayClock } from '../clock';

/**
 * A clock that moves only when a test moves it. Timers due at one instant run
 * in the order they were set.
 *
 * `advance` is for code that is synchronous. `run` also lets promises settle
 * after every timer: `setImmediate` runs only once no microtask is left, so it
 * is a barrier and not a count of turns.
 */
export interface FakeClock extends RelayClock {
  advance(ms: number): void;
  run(ms: number): Promise<void>;
  settle(): Promise<void>;
  readonly pending: number;
}

export function createFakeClock(start = 1_000): FakeClock {
  let now = start;
  let order = 0;
  const timers = new Map<number, { at: number; cb: () => void }>();

  function next(until: number): { id: number; at: number; cb: () => void } | null {
    let found: { id: number; at: number; cb: () => void } | null = null;
    for (const [id, timer] of timers) {
      if (timer.at <= until && (!found || timer.at < found.at || (timer.at === found.at && id < found.id))) found = { id, ...timer };
    }
    return found;
  }

  function fire(until: number): boolean {
    const timer = next(until);
    if (!timer) return false;
    timers.delete(timer.id);
    now = Math.max(now, timer.at);
    timer.cb();
    return true;
  }

  const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });

  return {
    now: () => now,
    setTimer(cb, ms) {
      const id = ++order;
      timers.set(id, { at: now + Math.max(0, ms), cb });
      return id;
    },
    clearTimer(handle) { timers.delete(handle as number); },
    advance(ms) {
      const until = now + ms;
      while (fire(until));
      now = until;
    },
    async run(ms) {
      const until = now + ms;
      await settle();
      while (fire(until)) await settle();
      now = until;
    },
    settle,
    get pending() { return timers.size; },
  };
}
