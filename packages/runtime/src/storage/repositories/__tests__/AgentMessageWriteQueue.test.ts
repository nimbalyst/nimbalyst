/**
 * Unit tests for AgentMessageWriteQueue.
 *
 * Covers: per-session ordering, flush triggers (idle / size / explicit),
 * batched-INSERT-failure fallback to per-row writes, idempotent flushAll,
 * batch-event coalescing, multi-row pressure logging.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  AgentMessageWriteQueue,
  DB_REQUEST_NOT_SUBMITTED,
  DB_REQUEST_OUTCOME_UNKNOWN,
  type MessagesLoggedBatchEvent,
} from '../AgentMessageWriteQueue';
import type { CreateAgentMessageInput } from '../../../ai/server/types';

function makeMessage(overrides: Partial<CreateAgentMessageInput> = {}): CreateAgentMessageInput {
  return {
    sessionId: 'session-a',
    source: 'claude-code',
    direction: 'output',
    content: 'chunk',
    createdAt: new Date('2026-05-05T00:00:00Z'),
    ...overrides,
  };
}

/**
 * Test writer that records every batch it receives. Optionally fails on the
 * first call so we can exercise the per-row fallback path.
 */
function makeRecordingWriter(opts: { failBatched?: boolean } = {}) {
  const batches: CreateAgentMessageInput[][] = [];
  let calls = 0;
  const writer = vi.fn(async (messages: CreateAgentMessageInput[]) => {
    calls += 1;
    if (opts.failBatched && calls === 1 && messages.length > 1) {
      throw new Error('simulated batched INSERT failure');
    }
    // Defensive copy so later mutations to the input array can't corrupt history.
    batches.push([...messages]);
  });
  return { writer, batches, getCalls: () => calls };
}

describe('AgentMessageWriteQueue — single-row write', () => {
  it('persists a single row through the writer when idle timer fires', async () => {
    const { writer, batches } = makeRecordingWriter();
    const queue = new AgentMessageWriteQueue({ idleFlushMs: 5, writer });

    await queue.enqueue(makeMessage({ content: 'first' }));

    expect(batches.length).toBe(1);
    expect(batches[0].length).toBe(1);
    expect(batches[0][0].content).toBe('first');
  });
});

describe('AgentMessageWriteQueue — FIFO ordering across mixed sessions', () => {
  it('preserves enqueue order in the flushed batch regardless of session', async () => {
    const { writer, batches } = makeRecordingWriter();
    const queue = new AgentMessageWriteQueue({ idleFlushMs: 60_000, writer });

    queue.enqueue(makeMessage({ sessionId: 'A', content: 'a1' }));
    queue.enqueue(makeMessage({ sessionId: 'B', content: 'b1' }));
    queue.enqueue(makeMessage({ sessionId: 'A', content: 'a2' }));
    queue.enqueue(makeMessage({ sessionId: 'B', content: 'b2', direction: 'input' }));
    await queue.flushAll();

    expect(batches.length).toBe(1);
    expect(batches[0].map((m) => `${m.sessionId}:${m.content}`)).toEqual([
      'A:a1', 'B:b1', 'A:a2', 'B:b2',
    ]);
  });
});

describe('AgentMessageWriteQueue — row-threshold flush trigger', () => {
  it('forces a flush at the row threshold without waiting for idle', async () => {
    const { writer, batches } = makeRecordingWriter();
    const queue = new AgentMessageWriteQueue({
      idleFlushMs: 60_000,
      rowFlushThreshold: 3,
      writer,
    });

    queue.enqueue(makeMessage({ content: 'a' }));
    queue.enqueue(makeMessage({ content: 'b' }));
    expect(writer).not.toHaveBeenCalled();

    // 3rd row hits the threshold and should flush immediately.
    await queue.enqueue(makeMessage({ content: 'c' }));

    expect(writer).toHaveBeenCalledTimes(1);
    expect(batches[0].map((m) => m.content)).toEqual(['a', 'b', 'c']);
  });
});

describe('AgentMessageWriteQueue — idle flush', () => {
  it('flushes after the idle window even when below the row threshold', async () => {
    vi.useFakeTimers();
    try {
      const { writer, batches } = makeRecordingWriter();
      const queue = new AgentMessageWriteQueue({
        idleFlushMs: 200,
        rowFlushThreshold: 1000,
        writer,
      });

      const p1 = queue.enqueue(makeMessage({ content: 'idle-1' }));
      const p2 = queue.enqueue(makeMessage({ content: 'idle-2' }));

      expect(writer).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(199);
      expect(writer).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(2);
      // Switch back so the awaited promise can resolve via real microtasks.
      vi.useRealTimers();
      await Promise.all([p1, p2]);

      expect(writer).toHaveBeenCalledTimes(1);
      expect(batches[0].length).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resets the idle deadline on every enqueue (idle since last enqueue, not first)', async () => {
    vi.useFakeTimers();
    try {
      const { writer } = makeRecordingWriter();
      const queue = new AgentMessageWriteQueue({
        idleFlushMs: 200,
        rowFlushThreshold: 1000,
        writer,
      });

      // Enqueue at t=0, t=150, t=300, t=450, t=600. If the timer were a "deadline
      // from first enqueue" it would fire at t=200 with only the first row. With
      // proper reset semantics it should NOT fire until 200ms after the last
      // enqueue (t=800).
      queue.enqueue(makeMessage({ content: 'r1' }));
      await vi.advanceTimersByTimeAsync(150);
      queue.enqueue(makeMessage({ content: 'r2' }));
      await vi.advanceTimersByTimeAsync(150);
      queue.enqueue(makeMessage({ content: 'r3' }));
      await vi.advanceTimersByTimeAsync(150);
      queue.enqueue(makeMessage({ content: 'r4' }));
      await vi.advanceTimersByTimeAsync(150);
      queue.enqueue(makeMessage({ content: 'r5' }));

      // t=600 now, last enqueue just happened. Writer must not have fired yet.
      expect(writer).not.toHaveBeenCalled();

      // t=799 — still under the idle window since last enqueue.
      await vi.advanceTimersByTimeAsync(199);
      expect(writer).not.toHaveBeenCalled();

      // t=801 — idle window since last enqueue elapsed; flush fires once with all 5 rows.
      await vi.advanceTimersByTimeAsync(2);
      vi.useRealTimers();
      await new Promise((r) => setTimeout(r, 0));

      expect(writer).toHaveBeenCalledTimes(1);
      expect(writer.mock.calls[0][0].length).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('AgentMessageWriteQueue — explicit flushAll', () => {
  it('flushes any pending rows and is idempotent when buffer is empty', async () => {
    const { writer, batches } = makeRecordingWriter();
    const queue = new AgentMessageWriteQueue({ idleFlushMs: 60_000, writer });

    queue.enqueue(makeMessage({ content: 'pending' }));
    await queue.flushAll();

    expect(writer).toHaveBeenCalledTimes(1);
    expect(batches[0][0].content).toBe('pending');

    // Second flushAll should not call the writer again.
    await queue.flushAll();
    expect(writer).toHaveBeenCalledTimes(1);
  });
});

describe('AgentMessageWriteQueue — error fallback', () => {
  it('falls back to per-row inserts when the batched INSERT throws', async () => {
    const { writer } = makeRecordingWriter({ failBatched: true });
    const queue = new AgentMessageWriteQueue({
      idleFlushMs: 60_000,
      writer,
      // Quietly suppress the warn() emitted by the fallback path.
      logger: { warn: () => {} },
    });

    const messages = [
      makeMessage({ content: 'row-1' }),
      makeMessage({ content: 'row-2' }),
      makeMessage({ content: 'row-3' }),
    ];
    const promises = messages.map((m) => queue.enqueue(m));
    await queue.flushAll();
    await Promise.all(promises);

    // 1 batched call (which threw) + 3 per-row calls = 4 total.
    expect(writer).toHaveBeenCalledTimes(4);
    expect(writer.mock.calls[0][0].length).toBe(3); // batched
    expect(writer.mock.calls[1][0].length).toBe(1); // per-row 1
    expect(writer.mock.calls[2][0].length).toBe(1); // per-row 2
    expect(writer.mock.calls[3][0].length).toBe(1); // per-row 3
  });

  /**
   * The per-row fallback exists to isolate one poisoned row. When the database
   * is down it instead multiplies every flush by its batch size, and each
   * failed write is its own `database_error` event — the shape behind the
   * 2026-08-03 telemetry spike (~62k events in two hours from one session).
   */
  it('stops multiplying failures per row once the database is consistently unavailable', async () => {
    const writer = vi.fn(async () => {
      throw new Error('database unavailable');
    });
    const queue = new AgentMessageWriteQueue({
      idleFlushMs: 60_000,
      writer,
      logger: { warn: () => {} },
      perRowFallbackFailureLimit: 2,
    });

    const flushBatchOfTen = async () => {
      const promises = Array.from({ length: 10 }, (_, i) =>
        queue.enqueue(makeMessage({ content: `row-${i}` })).catch(() => {}));
      await queue.flushAll();
      await Promise.all(promises);
    };

    // First two flushes still try the fallback: 1 batched + 10 per-row each.
    await flushBatchOfTen();
    await flushBatchOfTen();
    expect(writer).toHaveBeenCalledTimes(22);

    // From the third failure on, a 10-row batch costs exactly one write
    // attempt, not eleven.
    writer.mockClear();
    await flushBatchOfTen();
    await flushBatchOfTen();
    expect(writer).toHaveBeenCalledTimes(2);
  });

  it('does not retry a single-row batch identically', async () => {
    const writer = vi.fn(async () => {
      throw new Error('database unavailable');
    });
    const queue = new AgentMessageWriteQueue({
      idleFlushMs: 60_000,
      writer,
      logger: { warn: () => {} },
    });

    const pending = queue.enqueue(makeMessage());
    await queue.flushAll();

    await expect(pending).rejects.toThrow('database unavailable');
    // One row has no bad row to isolate; re-running the same write is pure waste.
    expect(writer).toHaveBeenCalledTimes(1);
  });

  it('recovers the per-row fallback after a successful flush', async () => {
    let failing = true;
    const writer = vi.fn(async (messages: CreateAgentMessageInput[]) => {
      if (failing && messages.length > 1) throw new Error('database unavailable');
      if (failing) throw new Error('database unavailable');
    });
    const queue = new AgentMessageWriteQueue({
      idleFlushMs: 60_000,
      writer,
      logger: { warn: () => {} },
      perRowFallbackFailureLimit: 1,
    });

    const flushPair = async () => {
      const promises = [
        queue.enqueue(makeMessage({ content: 'a' })).catch(() => {}),
        queue.enqueue(makeMessage({ content: 'b' })).catch(() => {}),
      ];
      await queue.flushAll();
      await Promise.all(promises);
    };

    await flushPair();
    await flushPair();

    failing = false;
    await flushPair();

    // A healthy flush clears the breaker, so a later failure gets the fallback
    // again rather than being permanently degraded.
    failing = true;
    writer.mockClear();
    await flushPair();
    expect(writer).toHaveBeenCalledTimes(3); // 1 batched + 2 per-row
  });

  it('does not emit a batch event when every row failed', async () => {
    const writer = vi.fn(async () => {
      throw new Error('database unavailable');
    });
    const events: MessagesLoggedBatchEvent[] = [];
    const queue = new AgentMessageWriteQueue({
      idleFlushMs: 60_000,
      writer,
      logger: { warn: () => {} },
    });
    queue.onBatch((e) => events.push(e));

    const promises = [
      queue.enqueue(makeMessage({ content: 'a' })).catch(() => {}),
      queue.enqueue(makeMessage({ content: 'b' })).catch(() => {}),
    ];
    await queue.flushAll();
    await Promise.all(promises);

    // Emitting here told the renderer to re-read `ai_agent_messages`, which
    // also failed — that is why the failed reads tracked the failed writes 1:1.
    expect(events).toHaveLength(0);
  });
});

describe('AgentMessageWriteQueue — batch event emission', () => {
  it('emits one event per session per flush, with mixed direction when applicable', async () => {
    const { writer } = makeRecordingWriter();
    const queue = new AgentMessageWriteQueue({ idleFlushMs: 60_000, writer });

    const events: MessagesLoggedBatchEvent[] = [];
    queue.onBatch((e) => events.push(e));

    queue.enqueue(makeMessage({ sessionId: 'A', direction: 'output' }));
    queue.enqueue(makeMessage({ sessionId: 'A', direction: 'input' }));
    queue.enqueue(makeMessage({ sessionId: 'B', direction: 'output' }));
    await queue.flushAll();

    expect(events.length).toBe(2);
    const a = events.find((e) => e.sessionId === 'A')!;
    const b = events.find((e) => e.sessionId === 'B')!;
    expect(a.count).toBe(2);
    expect(a.direction).toBe('mixed');
    expect(b.count).toBe(1);
    expect(b.direction).toBe('output');
  });

  it('counts only visible rows; mixed visible/hidden batch still emits with visible count', async () => {
    const { writer } = makeRecordingWriter();
    const queue = new AgentMessageWriteQueue({ idleFlushMs: 60_000, writer });

    const events: MessagesLoggedBatchEvent[] = [];
    queue.onBatch((e) => events.push(e));

    queue.enqueue(makeMessage({ sessionId: 'A', hidden: false, direction: 'output' }));
    queue.enqueue(makeMessage({ sessionId: 'A', hidden: true, direction: 'output' }));
    queue.enqueue(makeMessage({ sessionId: 'A', hidden: false, direction: 'output' }));
    await queue.flushAll();

    expect(events.length).toBe(1);
    expect(events[0].sessionId).toBe('A');
    expect(events[0].count).toBe(2); // hidden row excluded from count
    expect(events[0].direction).toBe('output');
  });

  it('does NOT emit a session event when all rows for that session are hidden', async () => {
    const { writer } = makeRecordingWriter();
    const queue = new AgentMessageWriteQueue({ idleFlushMs: 60_000, writer });

    const events: MessagesLoggedBatchEvent[] = [];
    queue.onBatch((e) => events.push(e));

    queue.enqueue(makeMessage({ sessionId: 'A', hidden: true }));
    queue.enqueue(makeMessage({ sessionId: 'A', hidden: true }));
    // Session B has visible rows so its event should still emit.
    queue.enqueue(makeMessage({ sessionId: 'B', hidden: false }));
    await queue.flushAll();

    expect(events.length).toBe(1);
    expect(events[0].sessionId).toBe('B');
  });
});

describe('AgentMessageWriteQueue — pressure telemetry', () => {
  it('logs WRITE_QUEUE_PRESSURE when the buffer depth exceeds the threshold', async () => {
    const warnSpy = vi.fn();
    const { writer } = makeRecordingWriter();
    const queue = new AgentMessageWriteQueue({
      idleFlushMs: 60_000,
      rowFlushThreshold: 5,
      pressureDepthThreshold: 4,
      pressureFlushMsThreshold: 60_000, // disable flush-time path
      writer,
      logger: { warn: warnSpy },
    });

    for (let i = 0; i < 5; i++) {
      queue.enqueue(makeMessage({ content: `c${i}` }));
    }
    await queue.flushAll();

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('WRITE_QUEUE_PRESSURE');
    expect(warnSpy.mock.calls[0][0]).toContain('depth=5');
  });

  it('does NOT log slow-flush pressure for single-row batches', async () => {
    // Single-row writes contended by unrelated table activity are normal and
    // shouldn't trip the pressure log; only multi-row slow flushes signal a
    // real coalescing problem.
    const warnSpy = vi.fn();
    const writer = vi.fn(async () => {
      // Real-time delay so flushMs comfortably exceeds the threshold.
      await new Promise<void>((r) => setTimeout(r, 30));
    });
    const queue = new AgentMessageWriteQueue({
      idleFlushMs: 5,
      pressureDepthThreshold: 1000,
      pressureFlushMsThreshold: 1, // very low so any real-time delay would trip on a multi-row batch
      writer,
      logger: { warn: warnSpy },
    });

    await queue.enqueue(makeMessage({ content: 'lonely' }));

    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('DOES log slow-flush pressure for multi-row batches that exceed the threshold', async () => {
    const warnSpy = vi.fn();
    const writer = vi.fn(async () => {
      await new Promise<void>((r) => setTimeout(r, 30));
    });
    const queue = new AgentMessageWriteQueue({
      idleFlushMs: 60_000,
      rowFlushThreshold: 2,
      pressureDepthThreshold: 1000,
      pressureFlushMsThreshold: 1,
      writer,
      logger: { warn: warnSpy },
    });

    queue.enqueue(makeMessage({ content: 'a' }));
    await queue.enqueue(makeMessage({ content: 'b' })); // tripping the row threshold

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('WRITE_QUEUE_PRESSURE');
    expect(warnSpy.mock.calls[0][0]).toContain('rows=2');
  });
});

function codedError(code: string, message = 'SQLite worker not running'): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * GitHub #1988: when the database worker died, every failed batch was
 * discarded, so minutes of transcript never reached history. A batch that
 * provably never reached the worker is now held and retried; one whose reply
 * was lost is not replayed, because it may already have committed.
 */
describe('AgentMessageWriteQueue — database outage retention', () => {
  it('holds a not-submitted batch in order and persists it once the database is back', async () => {
    vi.useFakeTimers();
    try {
      let down = true;
      const written: string[] = [];
      const writer = vi.fn(async (messages: CreateAgentMessageInput[]) => {
        if (down) throw codedError(DB_REQUEST_NOT_SUBMITTED);
        written.push(...messages.map((m) => m.content));
      });
      const queue = new AgentMessageWriteQueue({ idleFlushMs: 10, writer, logger: { warn: () => {} }, retryBaseMs: 100 });
      let settled = 0;
      const promises = ['a', 'b', 'c'].map((content) =>
        queue.enqueue(makeMessage({ content })).then(() => { settled += 1; }));

      await vi.advanceTimersByTimeAsync(10);
      expect(writer).toHaveBeenCalledTimes(1);
      // A row arriving during the outage waits with the held ones, behind them.
      const late = queue.enqueue(makeMessage({ content: 'd' }));
      await vi.advanceTimersByTimeAsync(100);
      expect(writer).toHaveBeenCalledTimes(2);
      expect(settled).toBe(0);

      down = false;
      await vi.advanceTimersByTimeAsync(200);
      await Promise.all([...promises, late]);
      expect(written).toEqual(['a', 'b', 'c', 'd']);
      // No per-row fallback storm during the outage.
      expect(writer.mock.calls.every((call) => call[0].length > 1)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not replay a batch whose outcome is unknown, and skips the per-row fallback', async () => {
    const writer = vi.fn(async () => {
      throw codedError(DB_REQUEST_OUTCOME_UNKNOWN, 'SQLite worker exited (code 1)');
    });
    const queue = new AgentMessageWriteQueue({ idleFlushMs: 60_000, writer, logger: { warn: () => {} } });
    const results = await Promise.allSettled([
      queue.enqueue(makeMessage({ content: 'a' })),
      queue.enqueue(makeMessage({ content: 'b' })),
      queue.flushAll(),
    ]);

    expect(writer).toHaveBeenCalledTimes(1);
    expect(results.slice(0, 2).map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(queue.size()).toBe(0);
  });

  it('rejects the oldest held rows past the row limit, and flushAll returns after one retry', async () => {
    const writer = vi.fn(async () => {
      throw codedError(DB_REQUEST_NOT_SUBMITTED);
    });
    const queue = new AgentMessageWriteQueue({
      idleFlushMs: 60_000,
      writer,
      logger: { warn: () => {} },
      maxRetainedRows: 3,
      retryBaseMs: 60_000,
    });
    const outcomes: string[] = [];
    for (const content of ['a', 'b', 'c', 'd', 'e']) {
      queue.enqueue(makeMessage({ content })).then(
        () => outcomes.push(`${content}:ok`),
        () => outcomes.push(`${content}:dropped`),
      );
    }
    const stall = queue.whenStalled();

    await queue.flushAll();
    await stall.promise;
    await Promise.resolve();

    expect(writer).toHaveBeenCalledTimes(2);
    expect(outcomes).toEqual(['a:dropped', 'b:dropped']);
    expect(queue.retainedCount()).toBe(3);

    await queue.close();
    await Promise.resolve();
    expect(outcomes.slice(2)).toEqual(['c:dropped', 'd:dropped', 'e:dropped']);
  });

  it('drains a large held backlog in threshold-sized INSERTs', async () => {
    let down = true;
    const sizes: number[] = [];
    const writer = vi.fn(async (messages: CreateAgentMessageInput[]) => {
      if (down) throw codedError(DB_REQUEST_NOT_SUBMITTED);
      sizes.push(messages.length);
    });
    const queue = new AgentMessageWriteQueue({
      idleFlushMs: 60_000,
      rowFlushThreshold: 200,
      writer,
      logger: { warn: () => {} },
      retryBaseMs: 60_000,
    });
    const all = Array.from({ length: 450 }, (_, i) => queue.enqueue(makeMessage({ content: `r${i}` })));
    await queue.flushAll();
    down = false;
    await queue.flushAll();
    await Promise.all(all);

    expect(sizes).toEqual([200, 200, 50]);
  });

  it('stops writing once close() returns during an outage', async () => {
    vi.useFakeTimers();
    try {
      // Each write takes a tick, like a real worker round trip.
      const writer = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        throw codedError(DB_REQUEST_NOT_SUBMITTED);
      });
      const queue = new AgentMessageWriteQueue({ idleFlushMs: 10, rowFlushThreshold: 2, writer, logger: { warn: () => {} } });
      const rows = ['a', 'b', 'c', 'd', 'e'].map((content) => queue.enqueue(makeMessage({ content })).catch(() => 'dropped'));

      const closing = queue.close();
      await vi.advanceTimersByTimeAsync(100);
      await closing;
      const callsAtClose = writer.mock.calls.length;
      // The original flush plus the single retry close() allows.
      expect(callsAtClose).toBe(2);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(writer.mock.calls.length).toBe(callsAtClose);
      expect(await Promise.all(rows)).toEqual(['dropped', 'dropped', 'dropped', 'dropped', 'dropped']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('AgentMessageWriteQueue — flushBuffered (bounded kick before a host decision)', () => {
  it('writes the rows buffered at call time, then leaves later rows to the idle timer', async () => {
    vi.useFakeTimers();
    try {
      const { writer, batches } = makeRecordingWriter();
      const queue = new AgentMessageWriteQueue({ writer, idleFlushMs: 200 });
      const mine = queue.enqueue(makeMessage({ content: 'mine' }));
      await queue.flushBuffered();
      queue.enqueue(makeMessage({ sessionId: 'session-b', content: 'later' }));
      await mine;
      await Promise.resolve();
      expect(batches.map((b) => b.map((m) => m.content))).toEqual([['mine']]);
      await vi.advanceTimersByTimeAsync(200);
      expect(batches.map((b) => b.map((m) => m.content))).toEqual([['mine'], ['later']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not force a retry while the database is refusing writes (the backoff owns it)', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const queue = new AgentMessageWriteQueue({
        writer: async () => { calls += 1; throw codedError(DB_REQUEST_NOT_SUBMITTED); },
        idleFlushMs: 200,
        retryBaseMs: 500,
        logger: { warn: () => {} },
      });
      void queue.enqueue(makeMessage()).catch(() => {});
      await vi.advanceTimersByTimeAsync(200);
      expect(calls).toBe(1);
      await queue.flushBuffered();
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(500);
      expect(calls).toBe(2);
      await queue.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
