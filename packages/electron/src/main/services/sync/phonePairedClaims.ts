/**
 * `sync:claim-phone-paired`: the first claim of a key in this app run wins.
 * The Mobile App page in every window observes the same phone connecting; only
 * one of them may report it. Main is one process, so the check and the insert
 * are atomic across windows. In memory only: a restart may report again.
 */
const claimed = new Set<string>();

export function claimPhonePaired(key: unknown): { first: boolean } {
  if (typeof key !== 'string' || key.length === 0) {
    throw new Error('sync:claim-phone-paired requires a non-empty key');
  }
  if (claimed.has(key)) return { first: false };
  claimed.add(key);
  return { first: true };
}
