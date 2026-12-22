/**
 * The one-publication handoff (Invariant 4). Renderer memory that outlives a
 * call to main (a card's reply, a strip action's reply, a saved prompt) is
 * fenced by main's publication numbers: main stamps the reply with the
 * number of the last publication it built when the call settled
 * (`afterPubSeq`) and then publishes again. The memory is installed only
 * while the publication built after the call has not been consumed yet, and
 * the first publication built after it ends it. Every comparison against an
 * `afterPubSeq` in the renderer goes through these two functions.
 */

/** Whether the publication numbered `pubSeq` was built after the call stamped `afterPubSeq` settled. */
export function builtAfter(pubSeq: number, afterPubSeq: number): boolean {
  return pubSeq > afterPubSeq;
}

/**
 * Whether a reply stamped `afterPubSeq` installs its handoff, given the last
 * publication this reducer consumed: not when the publication built after the
 * call is already here (it speaks for the call, and no later one is owed).
 */
export function installsHandoff(lastConsumedPubSeq: number, afterPubSeq: number): boolean {
  return !builtAfter(lastConsumedPubSeq, afterPubSeq);
}
