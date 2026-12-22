/**
 * Sentences main publishes for a remote host's saved state, shared with the
 * settings page so it can tell which one it is showing. Main publishes the
 * cause only; the page adds what to do, and only when the control it names
 * is on the card (`remoteHostCardView`).
 */

/** Another window or process holds this host's saved state open. */
export const STORE_IN_USE = 'Another Nimbalyst window or process is using this host\'s saved state.';

/** This host's saved state could not be opened, with the error that said why. */
export function storeOpenFailed(reason: string): string {
  return `This host's saved state could not be opened: ${reason}`;
}
