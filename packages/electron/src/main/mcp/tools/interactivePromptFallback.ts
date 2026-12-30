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

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
/** `ask-` and `rui-` ids ending in a UUID, which a Gemini waiter publishes its card under. */
const GEMINI_CARD_ID = new RegExp(`^(?:ask|rui)-.+-${UUID}$`, "i");
/** Codex app-server's id for an MCP call. */
const CODEX_CALL_ID = new RegExp(`^exec-${UUID}$`, "i");

/**
 * Whether an id's own form shows that it names one prompt for good: a card id
 * (`nimtc|...`), or an id its provider generates per call. Codex reuses raw
 * ids like `item_0` in later turns, so an id of any other form may name a
 * later prompt too, and having seen it before proves nothing.
 */
function isUniquePromptId(id: string): boolean {
  return parseCodexToolLookupId(id) !== null
    || isClaudeCodeToolUseId(id)
    || GEMINI_CARD_ID.test(id)
    || CODEX_CALL_ID.test(id);
}

/** Prompt ids, each with whether its answer has gone to the agent. */
type KnownPrompts = ReadonlyMap<string, boolean>;

/**
 * Per-session unique ids of the interactive prompts whose waiter registered or
 * whose card was answered, settled ones included: an answer naming one of them
 * belongs to that card, so no other waiter may take it as "unambiguously mine".
 *
 * The answered flag is there because polling, the desktop and the mobile app
 * can each carry an answer to the same form, and only the first may be
 * delivered. A form closed by a new turn does not count as answered.
 */
const knownInteractivePrompts = new Map<string, Map<string, boolean>>();
const MAX_KNOWN_PROMPT_IDS_PER_SESSION = 200;
const NO_KNOWN_PROMPTS: KnownPrompts = new Map();

/** Unique ids of the prompts seen in a session, live or settled. */
export function getKnownInteractivePromptIds(sessionKey: string): KnownPrompts {
  return knownInteractivePrompts.get(sessionKey) ?? NO_KNOWN_PROMPTS;
}

/** Record, before any await, that these ids' answer is on its way to the agent. */
export function noteAnsweredForm(sessionKey: string, ids: readonly string[]): void {
  rememberPrompts(sessionKey, ids, true);
}

/** Whether an answer to this form has already gone to the agent. */
export function isFormAnswered(sessionKey: string, ids: readonly string[]): boolean {
  const known = getKnownInteractivePromptIds(sessionKey);
  return ids.some((id) => known.get(id) === true);
}

function rememberPrompts(sessionKey: string, ids: readonly string[], answered: boolean): void {
  const known = knownInteractivePrompts.get(sessionKey) ?? new Map<string, boolean>();
  knownInteractivePrompts.set(sessionKey, known);
  for (const id of ids.filter(isUniquePromptId)) {
    known.delete(id);
    known.set(id, answered);
  }
  for (const oldest of known.keys()) {
    if (known.size <= MAX_KNOWN_PROMPT_IDS_PER_SESSION) break;
    known.delete(oldest);
  }
}

/**
 * Record that a new interactive prompt waiter has started blocking for a
 * session. Pass `promptIds` only when they came with the call itself.
 */
export function notePendingInteractiveWaiter(
  sessionKey: string,
  promptIds: readonly string[] = [],
): void {
  rememberPrompts(sessionKey, promptIds, false);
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
 * - Reject an answer naming another known prompt.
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
  knownPromptIds?: Pick<KnownPrompts, 'has'>;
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

  if (responsePromptIds.some((id) => knownPromptIds.has(id))) {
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
