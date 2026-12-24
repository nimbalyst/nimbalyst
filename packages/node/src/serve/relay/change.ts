/**
 * One change of the relay's state at a time: of the list of devices, the
 * invites, the requests that wait, the link under way, or the setting.
 *
 * A change is one synchronous step, from its check of who asks to its last
 * write. Whatever tells anybody of it, or can call back in here, is put off
 * with `later` and runs, in order, once the step is over. So nobody ever sees
 * a change half made, and none can begin inside another.
 *
 * Both are checked here and not left to whoever edits a step next. A host
 * whose storage answers later needs a queue in place of this, and the same
 * rule about `later`.
 */

export interface ChangeGuard {
  /** Throws inside another change, and when `step` returns a promise. */
  run<T>(step: () => T): T;
  /**
   * After the change under way, or at once when there is none. Also when the
   * step throws in the end: say only what is done by the time it is said.
   */
  later(tell: () => void): void;
  /** Throws outside a change: for what is only ever part of one. */
  require(): void;
}

export function createChangeGuard(onError: (error: unknown) => void): ChangeGuard {
  let held = false;
  let telling = false;
  const untold: Array<() => void> = [];

  function tellAll(): void {
    // One that makes a change itself is followed by the rest of these first, so that everybody hears of changes in their order.
    if (held || telling) return;
    telling = true;
    try {
      for (let next = untold.shift(); next; next = untold.shift()) {
        // A listener that fails takes nothing from the others, nor from a change that is made.
        try { next(); } catch (error) { onError(error); }
      }
    } finally {
      telling = false;
    }
  }

  return {
    run(step) {
      if (held) throw new Error('A change of the relay\'s state was begun inside another one.');
      held = true;
      try {
        const result = step();
        if (typeof (result as { then?: unknown } | null | undefined)?.then === 'function') {
          (result as unknown as Promise<unknown>).then(undefined, onError);
          throw new Error('A change of the relay\'s state cannot wait for anything.');
        }
        return result;
      } finally {
        held = false;
        tellAll();
      }
    },
    later(tell) {
      untold.push(tell);
      tellAll();
    },
    require() {
      if (!held) throw new Error('This is part of a change of the relay\'s state and was called outside one.');
    },
  };
}
