// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { getOpenCodeTextCoalescingSince } from '@nimbalyst/runtime/sync/openCodeTextCoalescer';

vi.mock('../../../utils/store', () => ({ store: { get: vi.fn(), set: vi.fn() } }));
vi.mock('../../PGLiteSessionStore', () => ({ getSessionMessagesForSyncBatch: vi.fn() }));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({ getSessionStateManager: vi.fn() }));

import { beginOpenCodeTextCoalescing, createHeldOpenCodeText, flushOpenCodeTextWhenTurnsStop } from '../openCodeTextCoalescing';

describe('beginOpenCodeTextCoalescing', () => {
  it('fixes the starting moment on the first launch and keeps it on later ones', () => {
    let saved: unknown;
    const storage = { read: () => saved, write: (since: number) => { saved = since; } };

    // First launch with the feature: rows logged from now on are coalesced.
    expect(beginOpenCodeTextCoalescing(storage, 1_000)).toBe(1_000);
    expect(saved).toBe(1_000);
    expect(getOpenCodeTextCoalescingSince()).toBe(1_000);

    // A later launch must not move it: rows between the two launches were sent
    // coalesced, and treating them as older would send their deltas as well.
    expect(beginOpenCodeTextCoalescing(storage, 9_000)).toBe(1_000);
    expect(saved).toBe(1_000);
    expect(getOpenCodeTextCoalescingSince()).toBe(1_000);
  });

  it('remembers which sessions hold unsent text across a restart, from the earliest row', async () => {
    let saved: unknown;
    const storage = { read: () => saved, write: (state: Record<string, number>) => { saved = state; } };
    const loadBatch = vi.fn(async (requests: Array<{ sessionId: string; sinceTimestamp: number }>) =>
      new Map(requests.map(request => [request.sessionId, [{ id: 1, sessionId: request.sessionId, content: `after ${request.sinceTimestamp}` }]])));
    const held = createHeldOpenCodeText(storage, loadBatch as never);
    held.mark('s1', 500);
    held.mark('s1', 900);
    held.mark('s2', 700);
    expect(saved).toEqual({ s1: 500, s2: 700 });

    // The next launch reads the same record and loads the rows it points at.
    const afterRestart = createHeldOpenCodeText(storage, loadBatch as never);
    expect([...afterRestart.pending()]).toEqual([['s1', 500], ['s2', 700]]);
    expect(await afterRestart.loadSince('s1', 500)).toEqual([{ id: 1, sessionId: 's1', content: 'after 500' }]);
    afterRestart.clear('s1');
    expect(saved).toEqual({ s2: 700 });
    // A damaged record reads as empty rather than throwing on every message.
    saved = 'not an object';
    expect(createHeldOpenCodeText(storage, loadBatch as never).pending().size).toBe(0);
  });

  it('flushes held text when a turn is stopped, completes or fails', () => {
    let listener: (event: { type: string; sessionId: string }) => void = () => {};
    const unsubscribe = vi.fn();
    const stateManager = { subscribe: (fn: typeof listener) => { listener = fn; return unsubscribe; } };
    const flushHeldText = vi.fn(async () => {});
    const stop = flushOpenCodeTextWhenTurnsStop(() => ({ flushHeldText }), stateManager as never);

    listener({ type: 'session:streaming', sessionId: 's1' });
    expect(flushHeldText).not.toHaveBeenCalled();
    for (const type of ['session:interrupted', 'session:completed', 'session:error']) listener({ type, sessionId: 's1' });
    expect(flushHeldText.mock.calls).toEqual([['s1'], ['s1'], ['s1']]);
    stop();
    expect(unsubscribe).toHaveBeenCalled();
  });
});
