// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { compareManualOrder, createCommittedRankBuilder, createSessionOrder, getLiveSessionOrderTimestamp, manualOrderRanks, moveInManualOrder, seedManualOrder } from '../sessionHistoryOrder';

const a = { id: 'a', createdAt: 10, updatedAt: 30 };
const b = { id: 'b', createdAt: 20, updatedAt: 25 };

describe('session history ordering', () => {
  it('uses creation time, message time, or turn boundaries for the selected mode', () => {
    const options = { sortBy: 'updated' as const, mode: 'agent' as const, turnActivity: new Map([['a', 50]]) };
    expect(getLiveSessionOrderTimestamp(a, options)).toBe(50);
    expect(getLiveSessionOrderTimestamp(a, { ...options, mode: 'chat' })).toBe(30);
    expect(getLiveSessionOrderTimestamp(a, { ...options, sortBy: 'created' })).toBe(10);
    expect(getLiveSessionOrderTimestamp({ ...a, updatedAt: 0 }, { ...options, mode: 'chat' })).toBe(10);
  });

  it('holds displayed order while live turns change, then uses rank and creation time to break ties', () => {
    const options = {
      sortBy: 'updated' as const, mode: 'agent' as const,
      workspaceTurnActivity: new Map([['a', 100]]),
      useThrottledTurnOrdering: true,
      displayOrderTimestampMap: new Map([['a', 5], ['b', 5]]),
      displayOrderRankMap: new Map([['a', 1], ['b', 0]]),
    };
    const held = createSessionOrder(options);
    expect([a, b].sort(held.compareSessionOrder)).toEqual([b, a]);
    expect(held.getDisplayedOrderRank('missing')).toBe(Number.MAX_SAFE_INTEGER);
    expect(createSessionOrder({ ...options, useThrottledTurnOrdering: false }).compareSessionOrder(a, b)).toBeLessThan(0);
    expect(createSessionOrder({ ...options, displayOrderRankMap: new Map() }).compareSessionOrder(a, b)).toBeGreaterThan(0);
    expect(held.getDisplayedOrderTimestamp({ ...a, id: 'z' })).toBe(30);
    const tied = createSessionOrder({ ...options, sortBy: 'created', useThrottledTurnOrdering: false, displayOrderRankMap: new Map() });
    expect(tied.compareSessionOrder(a, { ...a, id: 'z' })).toBeLessThan(0);
  });

  it('commits new timestamps while retaining previous tie order and placing new ties deterministically', () => {
    const registry = new Map([['a', a], ['b', b], ['c', { ...b, id: 'c' }]]);
    const build = createCommittedRankBuilder(registry, new Map([['a', 0], ['b', 1]]));
    expect([...build(new Map([['a', 1], ['b', 1], ['c', 2]])).keys()]).toEqual(['c', 'a', 'b']);
    const fresh = createCommittedRankBuilder(registry, new Map());
    expect([...fresh(new Map()).keys()]).toEqual(['b', 'c', 'a']);
  });
});

describe('manual session order (#2028)', () => {
  it('lists sessions missing from the saved order first, newest first, then the saved order', () => {
    const ranks = manualOrderRanks(['b', 'a']);
    const rows = [
      { id: 'a', createdAt: 30 },
      { id: 'b', createdAt: 10 },
      { id: 'new-old', createdAt: 40 },
      { id: 'new-newest', createdAt: 50 },
    ];
    const sorted = [...rows].sort((x, y) => compareManualOrder(ranks, x, y));
    expect(sorted.map(r => r.id)).toEqual(['new-newest', 'new-old', 'b', 'a']);
  });

  it('lands a dropped session before or after the row it was dropped on', () => {
    expect(moveInManualOrder(['a', 'b', 'c', 'd'], [], 'd', 'b', 'before')).toEqual(['a', 'd', 'b', 'c']);
    expect(moveInManualOrder(['a', 'b', 'c', 'd'], [], 'a', 'c', 'after')).toEqual(['b', 'c', 'a', 'd']);
  });

  it('fixes sessions not yet in the order at their shown place before moving, keeping other ids', () => {
    // Shown: new1, new2 (not saved yet, so on top), then a, b. 'x' is a worktree group key elsewhere.
    expect(moveInManualOrder(['a', 'x', 'b'], ['new1', 'new2', 'a', 'b'], 'b', 'new2', 'before'))
      .toEqual(['new1', 'b', 'new2', 'a', 'x']);
  });

  it('keeps a saved order when Manual is chosen again, and seeds it from the shown order only when empty', () => {
    expect(seedManualOrder([], ['p', 'a', 'b'])).toEqual(['p', 'a', 'b']);
    expect(seedManualOrder(['b', 'a'], ['p', 'a', 'b'])).toEqual(['b', 'a']);
  });
});
