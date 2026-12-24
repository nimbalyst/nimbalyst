/**
 * The three checks every card, strip and note sentence of a host session must
 * pass (test-only, shared by `hostCards.test.ts`, `hostGroupView.test.ts` and
 * the seeded model). A regression check on words, not a proof of truth: the
 * seeded oracles (T1, T2) check each claim against the host's own truth.
 *
 * 1. It never names a control or tells the person to use one. It states a
 *    condition and at most points at a region that is always drawn ("See the
 *    connection status above.", "See below the transcript."). The controls'
 *    own labels are the instruction.
 * 2. A present-tense claim about what the host or agent is doing appears only
 *    while `current`: for a card, under a state main certified as current
 *    (its decision state is known); otherwise it is not what is happening now.
 * 3. It promises nothing about later (`laterPromises`): a sentence kept from a
 *    finished call, or as a notice, is still on screen when the promise is
 *    broken. That a route tries again by itself is a current state, true
 *    exactly while the route is published as connecting.
 *
 * Supplied content (an entry's message, the host's or the model's text) is not
 * passed here: it is data, not words this app chose.
 */

export const CONTROL_LABELS = [
  'Load earlier messages', 'Send again', 'Check status', 'Check again', 'Dismiss', 'Submit', 'Stop for now', 'Send Feedback',
  'Send a message', 'Answer again', 'Retry', 'Stop', 'Refresh',
] as const;

/** A sentence that starts with a verb telling the person to act. "See" (pointing at a region) is allowed. */
const IMPERATIVE = /(?:^|[.!?]\s+)(?:Use|Press|Click|Tap|Load|Send|Check|Close|Reopen|Retry|Refresh|Select|Choose|Dismiss|Try|Stop|Reconnect|Open)\b/;

/** Present-tense claims about what the host or agent is doing now. */
const PRESENT_HOST: readonly RegExp[] = [/still working/, /\bis being delivered\b/, /^Being delivered$/, /\bis waiting for an answer\b/, /\bis waiting on\b/, /^Loading this\b/, /\bis being sent to\b/, /Waiting for the session to update/, /\bis not signed in\b/, /\bcannot run\b/, /\bdoes not have\b/, /\bhas no record\b/, /\bcan be answered\b/, /\bYou can answer again\b/];

/** A route tries again by itself. */
const TRIES: readonly RegExp[] = [/\bkeeps? trying\b/i, /\b(?:trying|tries) again\b/i, /\breconnects\b/i, /\bby (?:itself|themselves)\b/i];
/** What will, or will not, happen: true of no state. */
const LATER: readonly RegExp[] = [/\b(?:is|are) (?:not )?sent again\b/i, /\bresends?\b/i, /\bsends (?:a new|the same|it|them)\b/i, /\bdo(?:es)? not send\b/i, /\bwill\b/i, /\bat the latest\b/i, /\bnext (?:launch|connection|time)\b/i, /\bstays?\b/i];

/**
 * What `text` promises about later. `routeState`: the published state
 * (`HostRouteView.status.state`) the sentence was derived from, or null for
 * one kept from a finished call, which no state makes true. A quoted cause is
 * supplied content.
 */
export function laterPromises(text: string, routeState: string | null): string[] {
  const own = text.replace(/“[^”]*”/g, '');
  return [...LATER, ...(routeState === 'connecting' ? [] : TRIES)].filter((promise) => promise.test(own)).map((promise) => `promises ${promise}: ${text}`);
}

/** `routeState`: as for `laterPromises`; null for a card, a strip item or a note. */
export function wordProblems(words: { title?: string; text: string }, current: boolean, routeState: string | null = null): string[] {
  const problems: string[] = [];
  const all = [words.title ?? '', words.text];
  for (const part of all) {
    for (const label of CONTROL_LABELS) if (new RegExp(`\\b${label}\\b`).test(part)) problems.push(`names the control "${label}": ${part}`);
    problems.push(...laterPromises(part, routeState));
    if (IMPERATIVE.test(part)) problems.push(`tells the person to act: ${part}`);
    if (!current) for (const claim of PRESENT_HOST) if (claim.test(part)) problems.push(`says what the host is doing now without a current state: ${part}`);
  }
  return problems;
}
