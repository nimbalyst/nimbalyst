/**
 * Time for the relay modules. `now` only ever goes forward (a wall clock that
 * is set back would stretch every bound), and every timer goes through one of
 * these so tests run on a clock of their own.
 */

export interface RelayClock {
  /** Milliseconds from any fixed point. */
  now(): number;
  setTimer(cb: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

export const systemClock: RelayClock = {
  now: () => performance.now(),
  setTimer: (cb, ms) => setTimeout(cb, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface Deadline {
  /** Move it to `at`, whether or not it was running. */
  set(at: number): void;
  clear(): void;
  readonly running: boolean;
}

/**
 * One timer that is moved often. Moving it later costs nothing: the platform
 * timer already set finds it has time left and is set again.
 *
 * What arrives at the instant it is due is handled before it: when that
 * instant comes it gives way once to everything else due then, and fires only
 * if nothing moved or cleared it.
 */
export function createDeadline(clock: RelayClock, fire: () => void): Deadline {
  let due: number | null = null;
  let armed: { handle: unknown; at: number } | null = null;
  let gaveWay = false;

  function arm(at: number): void {
    const wait = Math.max(0, Math.ceil(at - clock.now()));
    armed = { handle: clock.setTimer(onTimer, wait), at };
  }

  function disarm(): void {
    if (armed) { clock.clearTimer(armed.handle); armed = null; }
  }

  function onTimer(): void {
    armed = null;
    if (due === null) return;
    if (clock.now() < due) { arm(due); return; }
    if (!gaveWay) { gaveWay = true; arm(due); return; }
    due = null;
    fire();
  }

  return {
    get running() { return due !== null; },
    set(at) {
      due = at;
      gaveWay = false;
      if (armed && armed.at <= at) return;
      disarm();
      arm(at);
    },
    clear() {
      due = null;
      disarm();
    },
  };
}
