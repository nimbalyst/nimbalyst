/** Order callbacks capture only their ordering data, never a component render. */
type OrderableSession = { id: string; createdAt: number; updatedAt: number };

export function getLiveSessionOrderTimestamp(
  session: OrderableSession,
  options: {
    sortBy: 'updated' | 'created';
    mode: 'chat' | 'agent';
    turnActivity: Map<string, number>;
  }
): number {
  const { sortBy, mode, turnActivity } = options;
  if (sortBy === 'created') {
    return session.createdAt;
  }
  if (mode === 'agent') {
    const turnBoundaryTimestamp = turnActivity.get(session.id);
    if (turnBoundaryTimestamp !== undefined) {
      return turnBoundaryTimestamp;
    }
  }
  return session.updatedAt || session.createdAt;
}


export function createCommittedRankBuilder(
  sessionRegistry: ReadonlyMap<string, OrderableSession>,
  displayOrderRankMap: ReadonlyMap<string, number>,
) {
  return (nextMap: Map<string, number>): Map<string, number> => {
    const rankedSessions = Array.from(sessionRegistry.values())
      .sort((a, b) => {
        const timestampDiff = compareNumbersDesc(
          nextMap.get(a.id) ?? 0,
          nextMap.get(b.id) ?? 0,
        );
        if (timestampDiff !== 0) return timestampDiff;

        const previousRankA = displayOrderRankMap.get(a.id);
        const previousRankB = displayOrderRankMap.get(b.id);
        if (previousRankA !== undefined && previousRankB !== undefined && previousRankA !== previousRankB) {
          return compareNumbersAsc(previousRankA, previousRankB);
        }

        const createdDiff = compareNumbersDesc(a.createdAt, b.createdAt);
        if (createdDiff !== 0) return createdDiff;

        return a.id.localeCompare(b.id);
      });
    return new Map(rankedSessions.map((session, index) => [session.id, index]));
  };
}

export function createSessionOrder({
  sortBy, mode, workspaceTurnActivity, useThrottledTurnOrdering,
  displayOrderTimestampMap, displayOrderRankMap,
}: {
  sortBy: 'updated' | 'created';
  mode: 'chat' | 'agent';
  workspaceTurnActivity: Map<string, number>;
  useThrottledTurnOrdering: boolean;
  displayOrderTimestampMap: Map<string, number>;
  displayOrderRankMap: Map<string, number>;
}) {
  const getDisplayedOrderTimestamp = (session: OrderableSession) => {
    const liveTimestamp = getLiveSessionOrderTimestamp(session, {
      sortBy,
      mode,
      turnActivity: workspaceTurnActivity,
    });
    if (!useThrottledTurnOrdering) {
      return liveTimestamp;
    }
    return displayOrderTimestampMap.get(session.id) ?? liveTimestamp;
  };
  const getDisplayedOrderRank = (sessionId: string) => {
    return displayOrderRankMap.get(sessionId) ?? Number.MAX_SAFE_INTEGER;
  };
  const compareSessionOrder = (
    a: OrderableSession,
    b: OrderableSession
  ) => {
    const timestampDiff = compareNumbersDesc(
      getDisplayedOrderTimestamp(a),
      getDisplayedOrderTimestamp(b),
    );
    if (timestampDiff !== 0) return timestampDiff;

    const rankDiff = compareNumbersAsc(
      getDisplayedOrderRank(a.id),
      getDisplayedOrderRank(b.id),
    );
    if (rankDiff !== 0) return rankDiff;

    const createdDiff = compareNumbersDesc(a.createdAt, b.createdAt);
    if (createdDiff !== 0) return createdDiff;
    return a.id.localeCompare(b.id);
  };
  return { getDisplayedOrderTimestamp, getDisplayedOrderRank, compareSessionOrder };
}

function compareNumbersDesc(a: number, b: number): number { return b - a; }
function compareNumbersAsc(a: number, b: number): number { return a - b; }

// Manual order (#2028). The saved order is a list of row keys (session ids, and
// worktree, blitz or loop ids for group rows). Rows not in it yet are new since
// it was saved, and sit above it, newest first, so activity never moves a row.

export function manualOrderRanks(order: readonly string[]): Map<string, number> {
  return new Map(order.map((id, index) => [id, index]));
}

export function compareManualOrder(
  ranks: ReadonlyMap<string, number>,
  a: { id: string; createdAt: number },
  b: { id: string; createdAt: number },
): number {
  const rankA = ranks.get(a.id);
  const rankB = ranks.get(b.id);
  if (rankA === undefined && rankB === undefined) {
    return compareNumbersDesc(a.createdAt, b.createdAt) || a.id.localeCompare(b.id);
  }
  if (rankA === undefined) return -1;
  if (rankB === undefined) return 1;
  return rankA - rankB;
}

/**
 * Move `sourceId` to just before or after `targetId`. `shownSiblings` is the
 * order the target's siblings are shown in; any of them missing from the saved
 * order are first written at the top in that shown order, so the drop lands
 * where the user saw it. Every other saved id keeps its place.
 */
export function moveInManualOrder(
  order: readonly string[],
  shownSiblings: readonly string[],
  sourceId: string,
  targetId: string,
  placement: 'before' | 'after',
): string[] {
  const saved = new Set(order);
  const next = [...shownSiblings.filter((id) => !saved.has(id)), ...order];
  if (!next.includes(targetId)) next.unshift(targetId);
  const without = next.filter((id) => id !== sourceId);
  const targetIndex = without.indexOf(targetId);
  without.splice(placement === 'before' ? targetIndex : targetIndex + 1, 0, sourceId);
  return without;
}

/** Choosing Manual restores a saved order; with none saved, the order on screen becomes it. */
export function seedManualOrder(saved: readonly string[], shown: readonly string[]): string[] {
  return saved.length > 0 ? [...saved] : [...shown];
}
