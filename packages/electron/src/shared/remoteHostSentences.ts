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
  addFolder: 'Add a folder',
  saveFolder: 'Add this folder',
  removeFolder: 'Remove folder',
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

const STORE_NOT_OPENED = 'This host\'s saved state could not be opened.';

/** This host's saved state could not be opened, with the error that said why. */
export function storeOpenFailed(reason: string): string {
  return `${STORE_NOT_OPENED}${reasonGiven(reason)}`;
}

/**
 * Why the list of hosts is not simply what its file says. `notSaved`: hosts
 * of the earlier version's list are used from memory, because the new file
 * could not be written or checked. `copyUsed`: the list could not be read,
 * and its copy may be older. `copyNotSaved`: the copy is older. `unreadable`:
 * a list is there and cannot be read, so its hosts are not shown.
 * `notTakenIn`: the earlier version's list names a host with saved requests
 * that it does not describe. `newer`: a newer version wrote the file; this
 * one never changes it.
 */
export type HostListProblem = 'notSaved' | 'copyUsed' | 'copyNotSaved' | 'unreadable' | 'notTakenIn' | 'newer';

/** A newer version's list, which this one neither shows nor changes. */
export const HOST_LIST_NEWER = 'The list of remote hosts on this computer was written by a newer version of Nimbalyst. This version does not show or change it.';

/** Why a change was refused: a list that may be good would have been replaced. */
export const HOST_LIST_UNREAD = 'The list of remote hosts on this computer could not be read, so the change was not saved.';

/** A change that is in the file as far as is known: it was written, and could not be read back. */
export const HOST_LIST_UNCONFIRMED = 'The list of remote hosts on this computer was written, but it could not be read back to check it.';

/** Main's own sentences for why a change failed. */
const OWN_REASONS: readonly string[] = [HOST_LIST_NEWER, HOST_LIST_UNREAD, HOST_LIST_UNCONFIRMED];

/**
 * Why something failed, to follow a sentence that says it did: one of the
 * app's own sentences as it is, and anything else as a quoted cause
 * (`reasonGiven`), which leaves out what may not be quoted.
 */
export function whyFailed(text: string | undefined): string {
  const bare = (text ?? '').replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^\w*Error:\s*/, '');
  if (OWN_REASONS.includes(bare)) return ` ${bare}`;
  // `storeOpenFailed` holds a cause, already quoted: the quote is made again from the cause.
  const cause = bare.startsWith(STORE_NOT_OPENED) ? /^(?: The reason given was: “([^”]*)”)?$/.exec(bare.slice(STORE_NOT_OPENED.length)) : null;
  return cause ? ` ${storeOpenFailed(cause[1] ?? '')}` : reasonGiven(text);
}

export const HOST_LIST_PROBLEMS: Record<HostListProblem, string> = {
  notSaved: 'When Nimbalyst started, it could not save hosts it had read from the earlier version\'s list. Those hosts were shown from that list, which was not changed.',
  copyUsed: 'The list of remote hosts on this computer could not be read when Nimbalyst started, so a copy saved earlier was used. The last changes made before that may be missing.',
  copyNotSaved: 'The list of remote hosts was saved, but the copy Nimbalyst keeps of it on this computer was not.',
  unreadable: 'The list of remote hosts on this computer could not be read when Nimbalyst started, so the hosts in it are not shown. What this computer saved for them was not changed.',
  notTakenIn: 'The earlier version\'s list of remote hosts names a host that Nimbalyst could not read from it, so that host is not shown. What this computer saved for it was not changed.',
  newer: HOST_LIST_NEWER,
};

/** The host has no transport this version can use. */
export function hostNotReachableHere(label: string): string {
  return `This version of Nimbalyst has no way to reach ${label}.`;
}
