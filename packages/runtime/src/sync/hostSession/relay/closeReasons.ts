/** How the reasons a protocol pipe closes for map to the ones a `close` record carries, and back. */

import {
  RELAY_CLOSE_REASON_BUSY,
  RELAY_CLOSE_REASON_INVITE_INVALID,
  RELAY_CLOSE_REASON_NORMAL,
  RELAY_CLOSE_REASON_PROTOCOL_ERROR,
  RELAY_CLOSE_REASON_REKEY,
  RELAY_CLOSE_REASON_REMOVED,
  RELAY_CLOSE_REASON_SHUTTING_DOWN,
  RELAY_CLOSE_REASON_SLOW_CONSUMER,
  RELAY_CLOSE_REASON_TIMED_OUT,
} from '@nimbalyst/collab-protocol';

import type { HostPipe, PipeCloseCode, PipeCloseReason } from '../pipe';
import type { RelayPipeEnd } from './recordPipe';

const REASONS: Partial<Record<PipeCloseCode, number>> = {
  badFrame: RELAY_CLOSE_REASON_PROTOCOL_ERROR,
  busy: RELAY_CLOSE_REASON_BUSY,
  shutdown: RELAY_CLOSE_REASON_SHUTTING_DOWN,
  slowConsumer: RELAY_CLOSE_REASON_SLOW_CONSUMER,
  timeout: RELAY_CLOSE_REASON_TIMED_OUT,
};

const SENTENCES: Record<number, string> = {
  [RELAY_CLOSE_REASON_REKEY]: 'The encrypted connection reached its limit and is being replaced.',
  [RELAY_CLOSE_REASON_PROTOCOL_ERROR]: 'The host closed the connection because something it received was not valid.',
  [RELAY_CLOSE_REASON_SLOW_CONSUMER]: 'The host closed the connection because it was not being read fast enough.',
  [RELAY_CLOSE_REASON_REMOVED]: 'This device was removed from the host.',
  [RELAY_CLOSE_REASON_INVITE_INVALID]: 'The code is not valid any more.',
  [RELAY_CLOSE_REASON_BUSY]: 'The host has too many connections.',
  [RELAY_CLOSE_REASON_SHUTTING_DOWN]: 'The host is shutting down.',
  [RELAY_CLOSE_REASON_TIMED_OUT]: 'The connection to the host stopped answering.',
};

/** A sentence for the end of a client's pipe. */
export function describeEnd(end: RelayPipeEnd): string {
  if (end.by === 'gone' && end.detail) return end.detail;
  if (end.by === 'local' && end.reason === RELAY_CLOSE_REASON_PROTOCOL_ERROR) return 'Part of what the host sent was lost on the way.';
  return SENTENCES[end.reason ?? 0] ?? 'The connection to the host ended.';
}

/** A pipe whose `close(reason)` also decides what its `close` record says. */
export function withCloseReason(inner: HostPipe, setEndReason: (reason: number) => void): HostPipe {
  return {
    get closed() { return inner.closed; },
    send: inner.send,
    onFrame: inner.onFrame,
    onClose: inner.onClose,
    close(reason?: PipeCloseReason) {
      setEndReason((reason && REASONS[reason.code]) ?? RELAY_CLOSE_REASON_NORMAL);
      inner.close(reason);
    },
  };
}
