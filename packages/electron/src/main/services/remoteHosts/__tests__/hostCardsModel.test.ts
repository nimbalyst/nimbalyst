// @vitest-environment node
import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createStore } from 'jotai';
import { createHostWidgetHost } from '../../../../renderer/components/UnifiedAI/hostWidgetHost';
import { publicationFromHostSnapshot } from '../../../../renderer/components/UnifiedAI/hostCards';
import { createHostCardStatusAtom, dispatchHostCards, hostCardsAtom, resetHostCards } from '../../../../renderer/store/atoms/hostCardsStore';
import { COUNT_KEYS, runCardsModel, type Counts, type WindowFactory } from './hostCardsModel';

/**
 * The cards of one host session across two windows, remounts and reloads,
 * the outbox's whole answer lifecycle and a host that reopens decisions. The
 * model and its oracles (C1 to C11) are described in `hostCardsModel.ts`.
 */

/** A window: its own store, the real card state module and the real widget host adapter. */
const reducerWindow: WindowFactory = ({ sessionKey, invoke, stop, newId }) => {
  const store = createStore();
  const host = createHostWidgetHost({ sessionKey, workspacePath: '/w', store, invoke, stop, newId });
  return {
    publish: (watchId, part) => dispatchHostCards(sessionKey, { type: 'publication', pub: publicationFromHostSnapshot(watchId, part) }, store),
    reset: () => resetHostCards(sessionKey, store),
    host: () => host,
    status: (toolCallId) => store.get(createHostCardStatusAtom(sessionKey, toolCallId)),
    actOutcome: (watchId, epoch, result) => dispatchHostCards(sessionKey, { type: 'retryNote', watchId, epoch, result }, store),
    attempt: (decisionId) => store.get(hostCardsAtom(sessionKey)).attempts.get(decisionId)?.phase,
    sizes: () => {
      const s = store.get(hostCardsAtom(sessionKey));
      return { cards: s.cards.size, statuses: s.statuses.size, attempts: s.attempts.size, retryIds: s.retryIds.size, sending: [...s.attempts.values()].filter((a) => a.phase === 'sending').length };
    },
  };
};

describe('cards of a host session over two windows, remounts, reloads and the outbox (seeded)', () => {
  it('C1 to C13 hold for many seeds', async () => {
    const total = Object.fromEntries(COUNT_KEYS.map((k) => [k, 0])) as Counts;
    for (let seed = 1; seed <= 120; seed++) {
      const { failures, counts } = await runCardsModel(seed, 240, reducerWindow);
      expect(failures.slice(0, 3), `seed ${seed}`).toEqual([]);
      for (const k of COUNT_KEYS) total[k] += counts[k];
    }
    if (process.env.HOST_COST_REPORT) writeFileSync(process.env.HOST_COST_REPORT, `[cards] ${JSON.stringify(total)}\n`);
    // The run reaches every situation the oracles are about.
    for (const k of COUNT_KEYS) expect(total[k], k).toBeGreaterThan(0);
  }, 60_000);
});
