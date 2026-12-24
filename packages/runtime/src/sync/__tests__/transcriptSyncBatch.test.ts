// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IndexTranscriptSyncBatchMessage } from '@nimbalyst/collab-protocol';
import { createTranscriptSyncBatch } from '../transcriptSyncBatch';

/**
 * NIM-7951. The batch helper must never re-send on its own: Effort 3's rerun
 * timer looped a sync pass every 5 seconds. Every test here also asserts that
 * no timer was created.
 */
function harness(server = new Map<string, boolean>(), desired = new Map<string, boolean>()) {
  const frames: IndexTranscriptSyncBatchMessage[] = [];
  let open = true;
  let seq = 0;
  const batch = createTranscriptSyncBatch({
    send: frame => { if (!open) return false; frames.push(frame); return true; },
    newRequestId: () => `r${++seq}`,
    desiredMark: id => desired.get(id),
    serverMarks: () => server,
    maxPerFrame: 500,
  });
  return { batch, frames, server, desired, setOpen: (value: boolean) => { open = value; } };
}
const flush = () => new Promise<void>(resolve => queueMicrotask(resolve));
const ids = (frame: IndexTranscriptSyncBatchMessage) => frame.updates.map(update => update.sessionId);

describe('transcript mark batches', () => {
  afterEach(() => vi.useRealTimers());

  it('coalesces one task into frames of at most 500 rows, later values winning, with no timer', async () => {
    vi.useFakeTimers();
    const { batch, frames } = harness();
    batch.enqueue(Array.from({ length: 700 }, (_, i) => ({ sessionId: `s${i}`, transcriptSyncDisabled: true })));
    batch.enqueue([{ sessionId: 's0', transcriptSyncDisabled: false }, { sessionId: 'extra', transcriptSyncDisabled: true }]);
    expect(frames).toHaveLength(0);
    await flush();
    expect(frames.map(frame => frame.updates.length)).toEqual([500, 201]);
    expect(frames[0].updates[0]).toEqual({ sessionId: 's0', transcriptSyncDisabled: false });
    expect(batch.state()).toEqual({ queued: 0, inFlight: 2, unconfirmed: 0 });
    batch.onAck(frames[0].requestId);
    batch.onAck(frames[1].requestId);
    expect(batch.state()).toEqual({ queued: 0, inFlight: 0, unconfirmed: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('after a lost socket, re-sends once, and only the rows the caught-up server still disagrees on', async () => {
    vi.useFakeTimers();
    const { batch, frames, server, desired, setOpen } = harness();
    batch.enqueue([{ sessionId: 'landed', transcriptSyncDisabled: true }, { sessionId: 'lost', transcriptSyncDisabled: true },
      { sessionId: 'deleted', transcriptSyncDisabled: true }, { sessionId: 'now-theirs', transcriptSyncDisabled: true }]);
    await flush();
    expect(frames).toHaveLength(1);

    // Socket dies before the ack. Nothing is sent while it is down.
    setOpen(false);
    batch.onSocketClose();
    batch.onAck(frames[0].requestId); // A late ack from the old socket changes nothing.
    expect(batch.state()).toEqual({ queued: 0, inFlight: 0, unconfirmed: 4 });

    // Reconnected and caught up: 'landed' reached the server, 'deleted' is gone,
    // another desktop now hosts 'now-theirs'.
    setOpen(true);
    server.set('landed', true).set('lost', false).set('now-theirs', false);
    desired.set('landed', true).set('lost', true).set('deleted', true);
    batch.onCaughtUp();
    await flush();
    expect(frames.slice(1).map(ids)).toEqual([['lost']]);

    // A second caught-up read with nothing handed back sends nothing.
    batch.onCaughtUp();
    await flush();
    expect(frames).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('holds handed-back rows until the mirror is complete, and sends nothing while the socket is down', async () => {
    const frames: IndexTranscriptSyncBatchMessage[] = [];
    let complete = false;
    let open = false;
    const batch = createTranscriptSyncBatch({
      send: frame => { if (!open) return false; frames.push(frame); return true; },
      newRequestId: () => 'r',
      desiredMark: () => false,
      serverMarks: () => complete ? new Map([['a', true]]) : undefined,
    });
    batch.enqueue([{ sessionId: 'a', transcriptSyncDisabled: false }]);
    await flush();
    expect(frames).toHaveLength(0);
    expect(batch.state().unconfirmed).toBe(1);
    open = true;
    batch.onCaughtUp();
    await flush();
    expect(frames).toHaveLength(0);
    complete = true;
    batch.onCaughtUp();
    await flush();
    expect(frames.map(ids)).toEqual([['a']]);
  });

  it('a refusal or a rate-limit window leaves rows for the next sync pass, and disconnect forgets everything', async () => {
    vi.useFakeTimers();
    const { batch, frames, server, desired } = harness(new Map([['a', false], ['b', false], ['c', false]]), new Map([['a', true], ['b', true], ['c', true]]));
    batch.enqueue([{ sessionId: 'a', transcriptSyncDisabled: true }]);
    await flush();
    batch.enqueue([{ sessionId: 'b', transcriptSyncDisabled: true }]);
    await flush();
    expect(batch.onRefused(frames[0].requestId)).toBe(true);
    expect(batch.state()).toEqual({ queued: 0, inFlight: 1, unconfirmed: 0 });
    batch.onRefused(); // write_rate_limited: every unacknowledged frame
    expect(batch.state()).toEqual({ queued: 0, inFlight: 0, unconfirmed: 0 });
    batch.onCaughtUp();
    await flush();
    expect(frames).toHaveLength(2);

    // Queued, in flight and handed back are all dropped by a sign-out or account switch.
    batch.enqueue([{ sessionId: 'c', transcriptSyncDisabled: true }]);
    await flush();
    batch.enqueue([{ sessionId: 'a', transcriptSyncDisabled: true }]);
    batch.onSocketClose();
    batch.enqueue([{ sessionId: 'b', transcriptSyncDisabled: true }]);
    batch.reset();
    await flush();
    expect(batch.state()).toEqual({ queued: 0, inFlight: 0, unconfirmed: 0 });
    batch.onCaughtUp();
    await flush();
    expect(frames).toHaveLength(3);
    expect(server.size + desired.size).toBe(6);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('R6: a newer frame for a session supersedes its older unacknowledged record', async () => {
    const { batch, frames } = harness();
    for (let i = 0; i < 5; i++) {
      batch.enqueue([{ sessionId: 'a', transcriptSyncDisabled: true }, ...(i === 0 ? [{ sessionId: 'b', transcriptSyncDisabled: true }] : [])]);
      await flush();
    }
    expect(frames).toHaveLength(5);
    // One record still covers 'b' (first frame), one covers 'a' (latest); the three between are gone.
    expect(batch.state().inFlight).toBe(2);
    expect(batch.onAck(frames[1].requestId)).toBe(false);
    expect(batch.onAck(frames[4].requestId)).toBe(true);
    expect(batch.onAck(frames[0].requestId)).toBe(true);
    expect(batch.state().inFlight).toBe(0);
  });
});
