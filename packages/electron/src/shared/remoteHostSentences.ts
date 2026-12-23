/**
 * Words about remote hosts that main and the windows share: the labels of the
 * controls on the host screens, how a cause is quoted, and the sentences main
 * publishes for a host's saved state. Main publishes the cause only; the
 * settings page adds what to do, and only when the control it names is on the
 * card (`remoteHostCardView`).
 *
 * Text a host, a saved file or a thrown error gave is never a sentence of the
 * app's own: it appears only as a quoted past cause, after a fixed sentence,
 * and not at all when it names one of the controls below (a quote that says
 * "press Retry" would point at a button that may not be there).
 */

/** Every control a person can press on the host screens: Settings, the session list's groups, the session view. Those screens draw these labels. */
export const HOST_CONTROLS = {
  setUp: 'Set up this host',
  update: 'Update the host',
  useNewHost: 'Use the new host',
  retry: 'Retry',
  retryNow: 'Retry now',
  connect: 'Connect',
  lookAgain: 'Look again',
  remove: 'Remove',
  removeHost: 'Remove host',
  cancel: 'Cancel',
  addHost: 'Add host',
  copy: 'Copy',
  dismiss: 'Dismiss',
  sendAgain: 'Send again',
  checkStatus: 'Check status',
  checkAgain: 'Check again',
  loadOlder: 'Load earlier messages',
  stop: 'Stop',
  submit: 'Submit',
  refresh: 'Refresh',
  newSession: 'New session',
} as const;

/** Labels that are also ordinary words of an error ("connect ECONNREFUSED"): a control only as written on it, or after a word like "press". */
const ORDINARY = new Set<string>([HOST_CONTROLS.connect, HOST_CONTROLS.remove, HOST_CONTROLS.cancel, HOST_CONTROLS.copy, HOST_CONTROLS.stop, HOST_CONTROLS.submit, HOST_CONTROLS.newSession]);
const LABELS = Object.values(HOST_CONTROLS);
const NAMED = new RegExp(`\\b(?:${[...LABELS.filter((label) => !ORDINARY.has(label)), 'connect again', 'reconnect', 'remote hosts', 'settings', 'remove this host', 'remove the host', 'set up'].join('|')})\\b`, 'i');
const AS_WRITTEN = new RegExp(`\\b(?:${[...ORDINARY].join('|')})\\b`);
const PRESSED = new RegExp(`\\b(?:press|click|tap|hit|choose|select|use)(?:ing)?\\s+(?:the\\s+)?["'“‘]?(?:${[...ORDINARY].join('|')})\\b`, 'i');
const QUOTE_MAX = 300;

function quotable(text: string | undefined): string | null {
  // An error thrown by a call to main arrives wrapped in Electron's own words.
  const bare = (text ?? '').replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^\w*Error:\s*/, '').replace(/\s+/g, ' ').trim();
  if (!bare || NAMED.test(bare) || AS_WRITTEN.test(bare) || PRESSED.test(bare)) return null;
  const inner = bare.replace(/“/g, '‘').replace(/”/g, '’');
  return inner.length > QUOTE_MAX ? `${inner.slice(0, QUOTE_MAX)}…` : inner;
}

/** ` lab said: “…”`, to follow a sentence; empty when there is nothing that may be quoted. */
export function hostSaid(text: string | undefined, label: string): string {
  const quote = quotable(text);
  return quote ? ` ${label} said: “${quote}”` : '';
}

/** ` The reason given was: “…”`, for a cause on this computer. */
export function reasonGiven(text: string | undefined): string {
  const quote = quotable(text);
  return quote ? ` The reason given was: “${quote}”` : '';
}

/** Another window or process holds this host's saved state open. */
export const STORE_IN_USE = 'Another Nimbalyst window or process is using this host\'s saved state.';

/** This host's saved state could not be opened, with the error that said why. */
export function storeOpenFailed(reason: string): string {
  return `This host's saved state could not be opened.${reasonGiven(reason)}`;
}
