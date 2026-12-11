/**
 * At most one answer per prompt id (#2126).
 *
 * One prompt can be on screen in a fallback form and a row form, in two
 * panels, in two windows and on the phone. Every sink that records an answer
 * runs its work through `withPromptAnswerClaim`:
 *
 *   - the claim is taken synchronously when the function is called, so a
 *     concurrent duplicate is refused before either call awaits anything;
 *   - inside, the caller runs the durable check (`isPromptAnswered`) first and
 *     writes its response row before returning, so a later duplicate is
 *     refused by that check;
 *   - the claim is released in `finally`, whatever happened. It never outlives
 *     the call, so it cannot get stuck or accumulate.
 *
 * No caller takes or releases a claim itself.
 */

const claimed = new Set<string>();

export const ALREADY_ANSWERED = { success: false as const, alreadyAnswered: true as const, error: 'This prompt was already answered.' };

export async function withPromptAnswerClaim<T>(
  sessionId: string,
  promptId: string,
  fn: () => Promise<T>,
): Promise<T | typeof ALREADY_ANSWERED> {
  const key = `${sessionId}\u0000${promptId}`;
  if (claimed.has(key)) return ALREADY_ANSWERED;
  claimed.add(key);
  try {
    return await fn();
  } finally {
    claimed.delete(key);
  }
}

/** For tests: whether any claim is held. */
export function heldPromptAnswerClaimCount(): number {
  return claimed.size;
}
