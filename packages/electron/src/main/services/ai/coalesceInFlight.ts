/**
 * Joins a call made while another with the same key is still running: both
 * get the first call's result and the work runs once. Used for Send now, where
 * repeated presses each sent an interrupt, and a later one could land on the
 * turn the first one's queued prompt had just started.
 */
export function createInFlightCoalescer<K, R>(): (key: K, run: () => Promise<R>) => Promise<R> {
  const inFlight = new Map<K, Promise<R>>();
  return (key, run) => {
    const existing = inFlight.get(key);
    if (existing) return existing;
    const result = run().finally(() => {
      if (inFlight.get(key) === result) inFlight.delete(key);
    });
    inFlight.set(key, result);
    return result;
  };
}
