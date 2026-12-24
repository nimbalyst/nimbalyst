/**
 * Ends a pipe at the first moment no request is out on it, so that nothing a
 * person asked for is cut off. The client connects again at once, since the
 * connection it lost had recovered. For a change of keys, and for a move from
 * one route to another.
 */

import type { HostPipe } from './pipe';

export interface IdleCloser {
  /** End the pipe now if it is idle, or as soon as it is. */
  due(): void;
  /** No longer wanted. */
  cancel(): void;
  /** The pipe to hand on in place of `inner`; one per closer. `close` runs at most once. */
  watch(inner: HostPipe, close: () => void): HostPipe;
}

export function createIdleCloser(): IdleCloser {
  let due = false;
  let check: (() => void) | null = null;
  return {
    due() { due = true; check?.(); },
    cancel() { due = false; },
    watch(inner, close) {
      const out = new Set<string>();
      check = () => {
        if (!due || out.size > 0 || inner.closed) return;
        due = false;
        close();
      };
      return {
        get closed() { return inner.closed; },
        send(frame) {
          const outcome = inner.send(frame);
          const { reqId } = frame as { reqId?: unknown };
          if (outcome === 'ok' && typeof reqId === 'string') out.add(reqId);
          return outcome;
        },
        onFrame: (cb) => inner.onFrame((frame) => {
          const { reqId } = frame as { reqId?: unknown };
          if (typeof reqId === 'string') out.delete(reqId);
          cb(frame);
          check?.();
        }),
        onClose: inner.onClose,
        close: inner.close,
      };
    },
  };
}
