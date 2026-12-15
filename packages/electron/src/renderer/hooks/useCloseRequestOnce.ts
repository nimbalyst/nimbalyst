import { useEffect, useRef } from 'react';

/**
 * Run `run` once per new value of a close-request counter.
 *
 * The counter is consumed as soon as it is seen, so re-renders (the prompt
 * opening and closing re-renders its owner) never answer the same request
 * twice. A request that arrives while an earlier one is still being answered
 * is consumed without running: the prompt is already on screen.
 */
export function useCloseRequestOnce(version: number, run: () => Promise<void>): void {
  const handledRef = useRef(version);
  const inFlightRef = useRef(false);
  const runRef = useRef(run);
  runRef.current = run;

  useEffect(() => {
    if (version === handledRef.current) return;
    handledRef.current = version;
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    void runRef.current()
      .catch((err) => console.error('[WINDOW CLOSE] Close request failed:', err))
      .finally(() => {
        inFlightRef.current = false;
      });
  }, [version]);
}
