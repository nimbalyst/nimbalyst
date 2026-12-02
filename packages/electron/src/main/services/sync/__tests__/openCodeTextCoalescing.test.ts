// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { getOpenCodeTextCoalescingSince } from '@nimbalyst/runtime/sync/openCodeTextCoalescer';

vi.mock('../../../utils/store', () => ({ store: { get: vi.fn(), set: vi.fn() } }));

import { beginOpenCodeTextCoalescing } from '../openCodeTextCoalescing';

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
});
