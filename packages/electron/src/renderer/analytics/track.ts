/** All desktop analytics is consent-gated and routed by the main process. */
export function track(name: string, props?: Record<string, unknown>): void {
  bestEffort(() => window.electronAPI?.analytics?.track?.(name, props));
}
export function setTraits(set: Record<string, unknown>, setOnce?: Record<string, unknown>): void {
  bestEffort(() => window.electronAPI?.analytics?.setTraits?.(set, setOnce));
}
/** Adapter for existing typed capture wrappers and their injectable test clients. */
export const analyticsClient = { capture: track, people: { set: setTraits } };

/** Analytics must not interrupt a product action, including during teardown. */
function bestEffort(send: () => unknown): void {
  try {
    // The production preload uses send(), but also contain rejected promises
    // from alternate/test bridges without returning them to the caller.
    void Promise.resolve(send()).catch(() => {});
  } catch {
    // A missing window or a tearing-down IPC bridge is not a product failure.
  }
}

export function reportRendererLoaded(): void {
  bestEffort(() => window.electronAPI?.analytics?.rendererLoaded?.());
}
