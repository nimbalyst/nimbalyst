/**
 * At most one answer per prompt id in this process (#2126).
 *
 * One prompt can be on screen in a fallback form and a row form, in two
 * panels, in two windows and on the phone. Each sink that records an answer
 * claims the id synchronously, before its first await, so two answers in
 * flight cannot both pass the durable checks that follow. A sink releases the
 * claim only when it wrote nothing. Across a restart the durable checks
 * (closed-form lookup, PromptAnswerReservation) carry the same rule.
 */

const claimed = new Set<string>();

function key(sessionId: string, promptId: string): string {
  return `${sessionId}\u0000${promptId}`;
}

/** True if this caller now owns the answer for the id; false if another did. */
export function claimPromptAnswer(sessionId: string, promptId: string): boolean {
  const k = key(sessionId, promptId);
  if (claimed.has(k)) return false;
  claimed.add(k);
  return true;
}

/** Give the id back after a failed write, so the user can answer again. */
export function releasePromptAnswer(sessionId: string, promptId: string): void {
  claimed.delete(key(sessionId, promptId));
}

export const ALREADY_ANSWERED = { success: false as const, alreadyAnswered: true as const, error: 'This prompt was already answered.' };
