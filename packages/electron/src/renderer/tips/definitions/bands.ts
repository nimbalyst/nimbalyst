/**
 * Priority bands for tips shown in an empty session.
 *
 * TipProvider always shows the highest-priority eligible tip and only rotates
 * among tips of equal priority. Tips cannot be dismissed, only completed, so a
 * tip that stays eligible starves every tip below it. That is why there are
 * only two bands:
 *
 *  - `firstSessions` holds starter tips whose condition expires by itself (see
 *    `FIRST_SESSIONS_PROMPT_LIMIT`). Nothing else may sit above the rotation.
 *  - `rotation` holds every other tip. Within it a never-shown tip goes first,
 *    in the order of the `tips` array in index.ts, then the least recently
 *    shown. The array order is therefore the order a new user meets them in.
 */
export const TIP_BAND = {
  firstSessions: 10,
  rotation: 5,
} as const;

/** Prompts after which a user is past their first sessions. */
export const FIRST_SESSIONS_PROMPT_LIMIT = 25;
