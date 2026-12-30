// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';

import {
  clearPendingInteractiveWaiter,
  countPendingInteractiveWaiters,
  fallbackAnswerNamesAnotherCard,
  getKnownInteractivePromptIds,
  isFormAnswered,
  namesKnownPrompt,
  noteAnsweredForm,
  notePendingInteractiveWaiter,
  sessionFallbackMayCarryAnswer,
  shouldSettleFromSessionFallback,
} from '../tools/interactivePromptFallback';

const ALIASES = new Set(['exec-67e90371']);

afterEach(() => {
  // Reset the module-level registry between tests.
  for (const key of ['s1', 's2', 'unknown']) {
    while (countPendingInteractiveWaiters(key) > 0) {
      clearPendingInteractiveWaiter(key);
    }
  }
});

describe('shouldSettleFromSessionFallback', () => {
  it('accepts a mismatched session-fallback answer when it is the sole pending prompt (bug NIM-1981)', () => {
    // Waiter resolved a real-but-WRONG exec id; the response carries a different
    // exec id from the transcript widget. Old guard rejected this and hung the turn.
    const result = shouldSettleFromSessionFallback({
      waiterPromptId: 'exec-67e90371',
      promptIdAliasSet: ALIASES,
      responsePromptIds: ['nimtc|exec-8cbfbb2c|123|4', 'exec-8cbfbb2c'],
      pendingWaiterCountForSession: 1,
    });
    expect(result).toBe(true);
  });

  it('keeps strict id-matching when more than one prompt is pending in the session', () => {
    const result = shouldSettleFromSessionFallback({
      waiterPromptId: 'exec-67e90371',
      promptIdAliasSet: ALIASES,
      responsePromptIds: ['exec-8cbfbb2c'],
      pendingWaiterCountForSession: 2,
    });
    expect(result).toBe(false);
  });

  it('accepts when the response id matches an alias regardless of pending count', () => {
    const result = shouldSettleFromSessionFallback({
      waiterPromptId: 'exec-67e90371',
      promptIdAliasSet: ALIASES,
      responsePromptIds: ['exec-67e90371'],
      pendingWaiterCountForSession: 5,
    });
    expect(result).toBe(true);
  });

  it('accepts a synthetic (rui-) waiter that has no correlatable id', () => {
    const result = shouldSettleFromSessionFallback({
      waiterPromptId: 'rui-s1-123',
      promptIdAliasSet: new Set(['rui-s1-123']),
      responsePromptIds: ['exec-8cbfbb2c'],
      pendingWaiterCountForSession: 3,
    });
    expect(result).toBe(true);
  });

  it('accepts when the response carries no ids and the prompt is the sole pending one', () => {
    const result = shouldSettleFromSessionFallback({
      waiterPromptId: 'exec-67e90371',
      promptIdAliasSet: ALIASES,
      responsePromptIds: [],
      pendingWaiterCountForSession: 1,
    });
    expect(result).toBe(true);
  });
});

// Session 723ddabd: an answer to an older, still-open card was emitted on the
// session fallback and settled the one live form, a different question. A
// Claude Code waiter holds its card's own tool_use id (`_meta`), so it never
// needs the cross-id relaxation, and an answer naming another card is not its.
describe('answers that name another card', () => {
  it('never settle a Claude Code tool_use waiter, even as the sole pending prompt', () => {
    const params = {
      waiterPromptId: 'toolu_01X5A',
      promptIdAliasSet: new Set(['toolu_01X5A']),
      responsePromptIds: ['toolu_012jW'],
    };
    expect(shouldSettleFromSessionFallback({ ...params, pendingWaiterCountForSession: 1 })).toBe(false);
    expect(shouldSettleFromSessionFallback({ ...params, responsePromptIds: ['toolu_01X5A'], pendingWaiterCountForSession: 1 })).toBe(true);
    expect(fallbackAnswerNamesAnotherCard(params)).toBe(true);
  });

  it('still settle a waiter whose id only came from the JSON-RPC request', () => {
    // OpenCode and other clients without `_meta`: the waiter keys on request.id
    // while the card carries the provider's tool id, so the ids never line up.
    const params = { waiterPromptId: '7', promptIdAliasSet: new Set(['7']), responsePromptIds: ['toolu_card'] };
    expect(shouldSettleFromSessionFallback({ ...params, pendingWaiterCountForSession: 1 })).toBe(true);
    expect(fallbackAnswerNamesAnotherCard(params)).toBe(false);
  });

  it('are not sent down the session fallback for a Claude Code card', () => {
    expect(sessionFallbackMayCarryAnswer('claude-code', 'toolu_012jW')).toBe(false);
    expect(sessionFallbackMayCarryAnswer('claude-code-cli', 'toolu_012jW')).toBe(false);
    expect(sessionFallbackMayCarryAnswer('opencode', 'toolu_012jW')).toBe(true);
    expect(sessionFallbackMayCarryAnswer('openai-codex', 'nimtc|exec-8cbfbb2c|123|4')).toBe(true);
    expect(sessionFallbackMayCarryAnswer('claude-code', 'rui-s1-123')).toBe(true);
  });
});

describe('pending interactive waiter registry', () => {
  it('counts note/clear pairs per session and never goes negative', () => {
    expect(countPendingInteractiveWaiters('s1')).toBe(0);
    notePendingInteractiveWaiter('s1');
    notePendingInteractiveWaiter('s1');
    expect(countPendingInteractiveWaiters('s1')).toBe(2);
    expect(countPendingInteractiveWaiters('s2')).toBe(0);
    clearPendingInteractiveWaiter('s1');
    expect(countPendingInteractiveWaiters('s1')).toBe(1);
    clearPendingInteractiveWaiter('s1');
    clearPendingInteractiveWaiter('s1'); // extra clear must not underflow
    expect(countPendingInteractiveWaiters('s1')).toBe(0);
  });

  it('remembers settled waiters, so an answer naming one is not taken by the next', () => {
    notePendingInteractiveWaiter('known', ['nimtc|call_a|1|0', 'call_a']);
    clearPendingInteractiveWaiter('known');
    const settles = (waiterPromptId: string, responseId: string) => shouldSettleFromSessionFallback({
      waiterPromptId,
      promptIdAliasSet: new Set([waiterPromptId]),
      responsePromptIds: [responseId],
      pendingWaiterCountForSession: 1,
      knownPromptIds: getKnownInteractivePromptIds('known'),
    });

    expect(settles('call_b', 'call_a')).toBe(false);
    expect(settles('rui-known-1', 'call_a')).toBe(false);
    // A second delivery of the same call holds the same id.
    expect(settles('call_a', 'call_a')).toBe(true);
    // An id no waiter registered is still accepted.
    expect(settles('call_b', 'call_unknown')).toBe(true);
    expect(getKnownInteractivePromptIds('other').size).toBe(0);
  });

  it('tells the card of a remembered raw id from a later card that reuses it', () => {
    notePendingInteractiveWaiter('reuse', ['item_0']);
    noteAnsweredForm('reuse', ['item_0']);
    clearPendingInteractiveWaiter('reuse');
    const card = (offsetMs: number) => [`nimtc|item_0|${Date.now() + offsetMs}|1`, 'item_0'];
    const known = getKnownInteractivePromptIds('reuse');

    // The card starts around the time its waiter registers, on either side.
    for (const offset of [-500, 500]) {
      expect(namesKnownPrompt(known, card(offset))).toBe(true);
      expect(isFormAnswered('reuse', card(offset))).toBe(true);
    }
    expect(namesKnownPrompt(known, card(10_000))).toBe(false);
    expect(isFormAnswered('reuse', card(10_000))).toBe(false);
  });

  it('keeps only the latest ids of a long session', () => {
    for (let i = 0; i < 300; i++) {
      notePendingInteractiveWaiter('long', [`call_${i}`]);
      noteAnsweredForm('long', [`call_${i}`]);
      clearPendingInteractiveWaiter('long');
    }
    const known = getKnownInteractivePromptIds('long');
    expect(known.size).toBe(200);
    expect(known.has('call_299')).toBe(true);
    expect(known.has('call_0')).toBe(false);
    expect(isFormAnswered('long', ['call_299'])).toBe(true);
    expect(isFormAnswered('long', ['call_0'])).toBe(false);
  });
});
