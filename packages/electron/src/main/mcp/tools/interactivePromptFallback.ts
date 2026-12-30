// NIM-1981: On the Codex (openai-codex app-server) path the live MCP waiter and
// the transcript widget can end up with unrelated tool-call ids, so an answer
// delivered on the session-scoped `__fallback__` channel carries ids that don't
// match the waiter's alias set. The waiter's strict id guard then rejected the
// correct answer and the turn hung. Interactive prompts block the turn and are
// effectively serial per session, so a session-scoped fallback answer is
// unambiguous whenever exactly one prompt is pending for that session. This
// module holds the (pure) accept decision plus a tiny per-session pending-waiter
// registry so the guard can be relaxed safely in that sole-pending case while
// staying strict when multiple prompts are concurrently pending.

import { parseCodexToolLookupId } from "@nimbalyst/runtime/ai/server/toolLookupIds";

export function getRequestUserInputResponseChannel(
  sessionId: string,
  promptId: string,
): string {
  return `request-user-input-response:${sessionId || "unknown"}:${promptId}`;
}

export function getRequestUserInputFallbackResponseChannel(
  sessionId: string,
): string {
  return `request-user-input-response:${sessionId || "unknown"}:__fallback__`;
}

/** Per-session count of interactive prompt waiters currently blocked on input. */
const pendingInteractiveWaiters = new Map<string, number>();

interface KnownPrompt {
  /** When this id's waiter registered, or when a card without one was answered. */
  since: number;
  /**
   * Whether the answer has gone to the agent. Polling, the desktop and the
   * mobile app can each carry an answer to the same form, and only the first
   * may be delivered. A form closed by a new turn does not count.
   */
  answered: boolean;
}
export type KnownPrompts = ReadonlyMap<string, KnownPrompt>;

/**
 * Per-session ids (with aliases) of the interactive prompt waiters registered
 * so far, settled ones included: an answer naming one of them belongs to that
 * waiter's card, so no other waiter may take it as "unambiguously mine".
 */
const knownInteractivePrompts = new Map<string, Map<string, KnownPrompt>>();
const MAX_KNOWN_PROMPT_IDS_PER_SESSION = 200;
const NO_KNOWN_PROMPTS: KnownPrompts = new Map();

/** Ids of every waiter registered for a session, live or settled. */
export function getKnownInteractivePromptIds(sessionKey: string): KnownPrompts {
  return knownInteractivePrompts.get(sessionKey) ?? NO_KNOWN_PROMPTS;
}

/**
 * Codex starts a call's card just before the call reaches its waiter, but the
 * two arrive on different transports, so allow for the card being a bit late.
 */
const CARD_START_TOLERANCE_MS = 1000;

/** The entries in `known` for the prompt these ids (a card id, its raw id) name. */
function findKnownPrompts(known: KnownPrompts, ids: readonly string[]): KnownPrompt[] {
  // Codex reuses raw ids like item_0 in later turns. The card id says when its
  // call started, so a card newer than a remembered waiter is a different one.
  const cardStartedAt = Math.max(...ids.map((id) => parseCodexToolLookupId(id)?.timestampMs ?? 0));
  return ids.flatMap((id) => {
    const prompt = known.get(id);
    if (!prompt) return [];
    const isCardId = parseCodexToolLookupId(id) !== null;
    return isCardId || cardStartedAt <= prompt.since + CARD_START_TOLERANCE_MS ? [prompt] : [];
  });
}

/** Whether these ids name a prompt whose waiter or answer is remembered. */
export function namesKnownPrompt(known: KnownPrompts, ids: readonly string[]): boolean {
  return findKnownPrompts(known, ids).length > 0;
}

/**
 * Record, before any await, that these ids' answer is on its way to the agent.
 * For a card, pass its own id only: Codex reuses the raw id inside it each turn.
 */
export function noteAnsweredForm(sessionKey: string, ids: readonly string[]): void {
  // A card id that did not line up with its waiter is known from here on.
  const known = getKnownInteractivePromptIds(sessionKey);
  rememberPrompts(sessionKey, ids, (id) => ({ since: known.get(id)?.since ?? Date.now(), answered: true }));
}

/** Whether an answer to this form has already gone to the agent. */
export function isFormAnswered(sessionKey: string, ids: readonly string[]): boolean {
  return findKnownPrompts(getKnownInteractivePromptIds(sessionKey), ids).some((prompt) => prompt.answered);
}

function rememberPrompts(sessionKey: string, ids: readonly string[], promptFor: (id: string) => KnownPrompt): void {
  const known = knownInteractivePrompts.get(sessionKey) ?? new Map<string, KnownPrompt>();
  knownInteractivePrompts.set(sessionKey, known);
  for (const id of ids) {
    const prompt = promptFor(id);
    known.delete(id);
    known.set(id, prompt);
  }
  for (const oldest of known.keys()) {
    if (known.size <= MAX_KNOWN_PROMPT_IDS_PER_SESSION) break;
    known.delete(oldest);
  }
}

/** Record that a new interactive prompt waiter has started blocking for a session. */
export function notePendingInteractiveWaiter(
  sessionKey: string,
  promptIds: readonly string[] = [],
): void {
  // A provider can reuse a raw id for a later form, which is not answered yet.
  rememberPrompts(sessionKey, promptIds, () => ({ since: Date.now(), answered: false }));
  pendingInteractiveWaiters.set(
    sessionKey,
    (pendingInteractiveWaiters.get(sessionKey) ?? 0) + 1,
  );
}

/** Record that an interactive prompt waiter has settled for a session. */
export function clearPendingInteractiveWaiter(sessionKey: string): void {
  const next = (pendingInteractiveWaiters.get(sessionKey) ?? 0) - 1;
  if (next <= 0) {
    pendingInteractiveWaiters.delete(sessionKey);
  } else {
    pendingInteractiveWaiters.set(sessionKey, next);
  }
}

/** How many interactive prompt waiters are currently pending for a session. */
export function countPendingInteractiveWaiters(sessionKey: string): number {
  return pendingInteractiveWaiters.get(sessionKey) ?? 0;
}

/**
 * Claude Code passes every MCP call its transcript tool_use id in
 * `_meta['claudecode/toolUseId']`, so a waiter holding a `toolu_` id listens on
 * exactly the channel of the card it belongs to. The NIM-1981 relaxation exists
 * for waiters whose id does not line up with their card: Codex (a resolved but
 * wrong `exec-` id), clients without `_meta` (the JSON-RPC request id, while
 * OpenCode cards carry `toolu_` ids) and synthetic `rui-` / `ask-` ids. A
 * Claude Code waiter never needs it.
 */
export function isClaudeCodeToolUseId(id: string): boolean {
  return id.startsWith("toolu_");
}

/**
 * True when a session-fallback answer names a card other than this waiter's.
 * An answer with no ids cannot name another card and is left to the caller.
 */
export function fallbackAnswerNamesAnotherCard(params: {
  waiterPromptId: string;
  promptIdAliasSet: ReadonlySet<string>;
  responsePromptIds: readonly string[];
  /** The waiter published its card under its own id, as Gemini's do. */
  ownsCardId?: boolean;
}): boolean {
  const { waiterPromptId, promptIdAliasSet, responsePromptIds, ownsCardId } = params;
  return (ownsCardId === true || isClaudeCodeToolUseId(waiterPromptId))
    && responsePromptIds.length > 0
    && !responsePromptIds.some((id) => promptIdAliasSet.has(id));
}

/**
 * Whether an answer whose card has no waiter on its own channel may go down the
 * session fallback. A Claude Code card's waiter is always on its own channel,
 * so with none there the card has no live waiter, and any fallback listener is
 * a different question (session 723ddabd). The caller then closes the card
 * itself. The same holds for a Gemini card, published under its waiter's id.
 * Other providers keep the fallback (see `isClaudeCodeToolUseId`).
 */
export function sessionFallbackMayCarryAnswer(
  provider: string | null | undefined,
  cardId: string,
): boolean {
  if (provider === "antigravity-gemini-agent") return !/^(ask|rui)-/.test(cardId);
  if (provider !== "claude-code" && provider !== "claude-code-cli") return true;
  return !isClaudeCodeToolUseId(cardId);
}

/**
 * Decide whether a session-scoped fallback response should settle the waiter.
 *
 * - Accept when the response carries an id in the waiter's alias set.
 * - Reject an answer naming another registered waiter's prompt.
 * - A synthetic (`rui-`) waiter never had a correlatable id, so accept as before.
 * - Reject an answer naming another card when the waiter holds a Claude Code
 *   tool_use id (see `fallbackAnswerNamesAnotherCard`).
 * - Otherwise accept only when this is the sole pending prompt for the session
 *   (the session-scoped fallback is unambiguous); reject when several prompts are
 *   pending to avoid cross-prompt misrouting.
 */
export function shouldSettleFromSessionFallback(params: {
  waiterPromptId: string;
  promptIdAliasSet: ReadonlySet<string>;
  responsePromptIds: readonly string[];
  pendingWaiterCountForSession: number;
  /** See `getKnownInteractivePromptIds`. */
  knownPromptIds?: KnownPrompts;
}): boolean {
  const {
    waiterPromptId,
    promptIdAliasSet,
    responsePromptIds,
    pendingWaiterCountForSession,
    knownPromptIds = NO_KNOWN_PROMPTS,
  } = params;

  if (responsePromptIds.some((id) => promptIdAliasSet.has(id))) {
    return true;
  }

  if (namesKnownPrompt(knownPromptIds, responsePromptIds)) {
    return false;
  }

  if (waiterPromptId.startsWith('rui-')) {
    return true;
  }

  if (fallbackAnswerNamesAnotherCard({ waiterPromptId, promptIdAliasSet, responsePromptIds })) {
    return false;
  }

  return pendingWaiterCountForSession <= 1;
}
