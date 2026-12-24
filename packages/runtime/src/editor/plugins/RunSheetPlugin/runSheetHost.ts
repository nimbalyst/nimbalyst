/**
 * The host's half of the run sheet blocks. The runtime blocks parse and draw
 * the fences and write their own node in an editable editor; only the host
 * knows whether a session is running and how to open it. A host that knows
 * none of that (the web console, headless, mobile) sets nothing, and the
 * blocks draw the written content alone.
 *
 * One slot per process, set at startup like `setCitationHost`. A singleton and
 * not a React context because each tab's editor mounts in its own React root,
 * so a context around the Progress pane would not reach the same file opened
 * as a document.
 */

export type RunSheetSessionState = 'running' | 'waiting' | 'idle' | 'error' | 'unknown';

/** What the host knows about one session right now. */
export interface RunSheetSessionLive {
  /** The resolved id; differs from the asked id when that was `this`. */
  sessionId: string;
  /** False when no such session exists on this device. */
  exists: boolean;
  title?: string;
  /** Display name of the model, when known. */
  model?: string;
  effort?: string;
  state: RunSheetSessionState;
}

export interface RunSheetHost {
  /**
   * Live facts for `owner`, which is a session id or `this`. `filePath` is the
   * sheet the block sits in, as the host's tabs name it. Must return the same
   * object until something changed, so it can back `useSyncExternalStore`.
   */
  getSession(owner: string, filePath: string): RunSheetSessionLive;
  subscribeSession(owner: string, filePath: string, onChange: () => void): () => void;
  openSession(owner: string, filePath: string): void;
}

let host: RunSheetHost | null = null;
const hostListeners = new Set<() => void>();

/**
 * Sets or clears the host. Mounted blocks follow the change without a
 * remount: they read the slot through `subscribeRunSheetHost`.
 */
export function setRunSheetHost(next: RunSheetHost | null): void {
  if (next === host) return;
  host = next;
  for (const listener of [...hostListeners]) listener();
}

/** Called after every change of the host slot. Returns the unsubscribe. */
export function subscribeRunSheetHost(onChange: () => void): () => void {
  hostListeners.add(onChange);
  return () => {
    hostListeners.delete(onChange);
  };
}

/** Null when the host supplies no live state; blocks then draw written content only. */
export function getRunSheetHost(): RunSheetHost | null {
  return host;
}
