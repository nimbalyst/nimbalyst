// NIM-2208: a per-session count of interactive prompts that are RIGHT NOW
// blocking a turn, used to decide whether a persisted
// `ai_sessions.metadata.hasPendingPrompt` bit is stale.
//
// The bit is written by every prompt type that blocks on user input, but it was
// only ever cleared by an explicit answer/cancel or a live terminal turn event.
// A process killed by app exit emits neither, so the "awaiting input" indicator
// in AgentSessionsPopover stuck for weeks on sessions whose process was long
// gone. This registry is the "is anything actually blocked?" signal the reconcile
// needs.
//
// Deliberately SEPARATE from the NIM-1981 waiter registry in
// `interactivePromptFallback.ts`, which must keep counting RequestUserInput
// waiters only: `shouldSettleFromSessionFallback` reads "count <= 1" as "sole
// pending prompt for this session, so an unmatched response id is unambiguous".
// Folding the other prompt types into that counter would push it past 1 and
// reject a correct answer, hanging the turn.
//
// Note this covers the MCP-handler path only. Provider-driven prompts
// (ExitPlanMode and friends in `MessageStreamingHandler`) set the bit without
// registering an MCP waiter, so the reconcile pairs this with a
// session-is-tracked-in-memory check rather than trusting it alone.

/** Per-session count of interactive prompts currently blocking a turn. */
const liveInteractivePrompts = new Map<string, number>();

/** Record that an interactive prompt has begun blocking a session's turn. */
export function noteLiveInteractivePrompt(sessionKey: string): void {
  if (!sessionKey) return;
  liveInteractivePrompts.set(sessionKey, (liveInteractivePrompts.get(sessionKey) ?? 0) + 1);
}

/** Record that an interactive prompt has settled (answered, cancelled, or timed out). */
export function clearLiveInteractivePrompt(sessionKey: string): void {
  if (!sessionKey) return;
  const next = (liveInteractivePrompts.get(sessionKey) ?? 0) - 1;
  if (next <= 0) {
    liveInteractivePrompts.delete(sessionKey);
  } else {
    liveInteractivePrompts.set(sessionKey, next);
  }
}

/** How many interactive prompts are currently blocking this session's turn. */
export function countLiveInteractivePrompts(sessionKey: string): number {
  return liveInteractivePrompts.get(sessionKey) ?? 0;
}

/** Whether any interactive prompt is currently blocking this session's turn. */
export function hasLiveInteractivePrompt(sessionKey: string): boolean {
  return countLiveInteractivePrompts(sessionKey) > 0;
}

/** Per-session question ids with a live waiter, mapped to the tool that asked, tracked apart from the count. */
const liveQuestionIds = new Map<string, Map<string, string>>();

/** Register a live question id and its tool; returns an idempotent unregister function. */
export function registerLiveQuestion(
  sessionId: string,
  questionId: string,
  toolName: string = 'AskUserQuestion',
): () => void {
  if (!sessionId || !questionId) return () => {};
  let ids = liveQuestionIds.get(sessionId);
  if (!ids) {
    ids = new Map();
    liveQuestionIds.set(sessionId, ids);
  }
  ids.set(questionId, toolName);
  let unregistered = false;
  return () => {
    if (unregistered) return;
    unregistered = true;
    const current = liveQuestionIds.get(sessionId);
    if (!current) return;
    current.delete(questionId);
    if (current.size === 0) liveQuestionIds.delete(sessionId);
  };
}

/** Ids of questions currently waiting on an answer for this session. */
export function listLiveQuestionIds(sessionId: string): string[] {
  const ids = liveQuestionIds.get(sessionId);
  return ids ? [...ids.keys()] : [];
}

/** Tool that asked the live question with this id, or undefined when it is not live. */
export function liveQuestionToolName(sessionId: string, questionId: string): string | undefined {
  return liveQuestionIds.get(sessionId)?.get(questionId);
}
