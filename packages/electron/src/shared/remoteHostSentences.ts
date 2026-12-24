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

import type { HostCodeReading, HostDeviceChange, HostDeviceNotice, HostDeviceView, HostJoinView, HostLinkEnd, HostSyncProblem, HostSyncView, HostWay } from './remoteHostSync';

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
  turnOff: 'Turn off',
  addDevice: 'Add a device',
  newCode: 'Make a new code',
  linkHost: 'Link this host',
  askToJoin: 'Ask to join',
  askAgain: 'Ask again',
} as const;

/** The answers to a question about joining. Apart from the controls: an error may say "No such file" or "not allowed" and be quoted. */
export const JOIN_ANSWERS = { allow: 'Allow', deny: 'Deny', yes: 'Yes, connect', no: 'No' } as const;

/** Labels that are also ordinary words of an error ("connect ECONNREFUSED"): a control only as written on it, or after a word like "press". */
const ORDINARY = new Set<string>([HOST_CONTROLS.connect, HOST_CONTROLS.remove, HOST_CONTROLS.cancel, HOST_CONTROLS.copy, HOST_CONTROLS.stop, HOST_CONTROLS.submit, HOST_CONTROLS.newSession, HOST_CONTROLS.turnOff]);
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

// ---------------------------------------------------------------------------
// Through Nimbalyst sync
// ---------------------------------------------------------------------------

/** What a person reads when the way through sync does not work. The transport's own sentences are never shown. */
export function syncFailureWords(code: string, label: string, refusal?: string): { message: string; action: string } {
  const again = 'Nimbalyst keeps trying.';
  switch (code) {
    case 'relayUnreachable': return { message: 'Nimbalyst sync could not be reached.', action: `Check that this computer is online and signed in. ${again}` };
    case 'hostOffline': return { message: `${label} is not connected to Nimbalyst sync.`, action: again };
    case 'hostNotVerified': return { message: `Something answered as ${label} that could not prove to be it.`, action: `If ${label} was set up again, remove it here and add it again.` };
    case 'hostDuplicated': return { message: `Two computers are connected as ${label}.`, action: 'One of them runs from a copy of the other\'s files. Stop that one.' };
    case 'connectionDropped': return { message: `The connection to ${label} ended.`, action: 'Nimbalyst reconnects and catches up by itself.' };
    case 'invalidRoute': return { message: `What this computer saved for ${label} cannot be used with this version of Nimbalyst.`, action: 'Remove the host here and add it again.' };
    case 'hostRefused': {
      if (refusal === 'notAllowed') return { message: `${label} no longer allows this computer.`, action: 'Ask to join again, or paste a code made on a computer that has access.' };
      if (refusal === 'unsupported') return { message: `${label} and this computer have versions of Nimbalyst that cannot connect this way.`, action: 'Update Nimbalyst on both.' };
      return { message: `${label} did not take the connection.`, action: again };
    }
    default: return { message: `${label} did not answer.`, action: again };
  }
}

/** Why a host that is reached only through sync cannot be reached now, when it is not even tried. */
export function syncNoWay(why: 'removed' | 'offOnHost' | 'signedOut' | 'notServed' | 'otherAccount' | 'keyProblem', label: string): { message: string; action: string } {
  switch (why) {
    case 'removed': return syncFailureWords('hostRefused', label, 'notAllowed');
    case 'offOnHost': return { message: `Nimbalyst sync is off on ${label}.`, action: `To link it again, run ${LINK_COMMAND} in its terminal and paste the code it prints.` };
    case 'signedOut': return { message: `Sign in to reach ${label}.`, action: 'It is reached through Nimbalyst sync.' };
    case 'notServed': return { message: `${label} cannot be reached through Nimbalyst sync now.`, action: 'The service this computer is signed in to does not offer it.' };
    case 'otherAccount': return { message: `${label} was linked with another account.`, action: 'Sign in to that account to reach it.' };
    case 'keyProblem': return { message: `This computer's own key for Nimbalyst sync could not be read, so ${label} cannot be reached.`, action: 'The key file was left as it is.' };
  }
}

/** One line about sync. `more` is what to do, or what it means. `quote`: the host's own words, shown as a quote. */
export interface SyncWords { text: string; more?: string; quote?: string; tone: 'quiet' | 'good' | 'problem' }

/**
 * The line "Through Nimbalyst sync" on a host's card. `time` writes a moment
 * for a person. `ssh`: the host is also set up for ssh.
 */
export function syncLine(view: HostSyncView, label: string, ssh: boolean, time: (at: number) => string): SyncWords {
  const notAffected = ssh ? ' Sessions over SSH are not affected.' : '';
  switch (view.state) {
    case 'off': return { text: 'Off. This host is reached over SSH only.', tone: 'quiet' };
    case 'whenReached': return { text: 'Turned on once the host is running.', tone: 'quiet' };
    case 'turningOn': return { text: 'Turning on.', tone: 'quiet' };
    case 'turnOnFailed': return { ...syncProblem(view.reason ?? 'failed', label, view.quote), text: `Could not be turned on. ${syncProblem(view.reason ?? 'failed', label).text}` };
    case 'tooOld': return { text: `The host on ${label} is too old for this. It keeps working over SSH.`, tone: 'quiet' };
    case 'ready': return { text: 'Ready. Used when SSH is not available.', tone: 'quiet' };
    case 'inUse': return { text: 'Connected.', tone: 'good' };
    case 'connecting': return { text: 'Not connected now.', tone: 'quiet' };
    case 'notAnswering': {
      const { message, action } = syncFailureWords(view.failure ?? '', label);
      return { text: view.since === undefined ? message : `${message.replace(/\.$/, '')} since ${time(view.since)}.`, more: action, tone: 'problem' };
    }
    case 'signedOut': return { text: ssh ? `Sign in to reach ${label} when SSH is not available.` : `Sign in to reach ${label}.`, tone: 'quiet' };
    case 'otherAccount': return { text: `${label} was linked with another account.`, more: 'Sign in to that account to use it.', tone: 'quiet' };
    case 'notServed': return { text: 'The service this computer is signed in to does not offer this.', tone: 'quiet' };
    case 'cannotBeUsed': return { text: `Cannot be used on ${label}.${view.quote ? ' The reason it gave:' : ''}`, more: `Fix that on ${label}, then restart the host there.${notAffected}`, tone: 'problem', ...(view.quote ? { quote: view.quote } : {}) };
    case 'replacedByCopy': return { text: `Another copy of this host connected in its place, so ${label} stopped using Nimbalyst sync.`, more: `A second machine is running from a copy of ${label}'s files. Stop that one, then turn the switch off and on.`, tone: 'problem' };
    case 'duplicated': return {
      text: `Two computers are connected as ${label}.`, tone: 'problem',
      more: `One of them runs from a copy of the other's files. Stop that one. ${view.kept ? 'The one this computer knew is used.' : 'Neither is the one this computer knew, so nothing is sent to them.'}`,
    };
    case 'offOnHost': return ssh
      ? { text: `Off. It was turned off on ${label} or from another computer.`, tone: 'quiet' }
      : { text: `Nimbalyst sync is off on ${label}.`, more: `To link it again, run ${LINK_COMMAND} in its terminal and paste the code it prints under Link a host with a code.`, tone: 'problem' };
    case 'removed': {
      const who = view.removed?.self ? 'This computer was removed from here.' : view.removed?.by !== undefined ? `${namedDevice(view.removed.by, view.removed.byFingerprint, 'A computer')} removed this computer from ${label}.` : `${label} no longer allows this computer.`;
      return { text: who, more: ssh ? 'It stays removed until you turn this on again.' : 'Ask to join again, or paste a code made on a computer that has access.', tone: ssh ? 'quiet' : 'problem' };
    }
    case 'keyProblem': return { text: 'This computer\'s own key for Nimbalyst sync could not be read.', more: `The key file was left as it is.${notAffected}`, tone: 'problem', ...(view.quote ? { quote: view.quote } : {}) };
  }
}

/**
 * A device in a sentence: its name, and its fingerprint beside it, since two
 * devices can have one name and a name is what a device says of itself. One
 * with nothing to show for a name is `nameless`.
 */
export const namedDevice = (name: string, fingerprint?: string, nameless = 'a computer'): string => `${name || nameless}${fingerprint ? ` (${fingerprint})` : ''}`;
/** What a sentence says of a device. */
export interface DeviceRef { name: string; fingerprint?: string }

/** What a host with no ssh is linked again with, typed in its own terminal. */
export const LINK_COMMAND = 'nimbalyst-node link';

/** Why something about sync that a person asked for did not happen. */
export function syncProblem(why: HostSyncProblem, label: string, quote?: string): SyncWords {
  const words = (text: string, more?: string): SyncWords => ({ text, tone: 'problem', ...(more ? { more } : {}), ...(quote ? { quote } : {}) });
  switch (why) {
    // Asked with a sentence of its own (`turnOffOnlyWay`, `removeLastDevice`).
    case 'confirm': return words('This needs a yes first.');
    case 'notSignedIn': return words('This computer is not signed in, or its sign-in has ended.', 'Sign in, then try again.');
    case 'notServed': return words('The service this computer is signed in to does not offer this.');
    case 'serviceUnreachable': return words('Nimbalyst sync could not be reached.', 'Check that this computer is online, then try again.');
    case 'serviceRefused': return words('Nimbalyst sync did not accept the request.');
    case 'otherAccount': return words(`${label} belongs to another account.`, 'Turn it off there first, or sign in to that account.');
    case 'tooManyHosts': return words('This account has as many hosts as it can have.', 'Turn Nimbalyst sync off for one that is not used.');
    case 'hostNotConnected': return words(`${label} is not connected now.`);
    case 'hostRefused': return words(`${label} did not do it.`);
    case 'needsSsh': return words(`Turning this on needs SSH to ${label}, or a code from its own terminal.`);
    case 'notSaved': return words('The list of remote hosts on this computer could not be saved.');
    case 'keyProblem': return words('This computer\'s own key for Nimbalyst sync could not be read.', 'The key file was left as it is.');
    case 'tooManyCodes': return words(`${label} has as many unused codes as it can have.`, 'They expire after 5 minutes.');
    case 'notOnList': return words(`${label} no longer allows this computer.`);
    case 'requestGone': return words('That request has ended.');
    case 'connectionLost': return words(`The connection to ${label} ended before it answered.`, 'It may have happened. The list is read again when the host is back.');
    case 'failed': return words('That did not work.');
  }
}

/** Before the switch is turned off while sync is the only way that works. */
export const turnOffOnlyWay = (label: string): string => `Turn off Nimbalyst sync for ${label}? It is the only way that works right now. Turning it back on needs SSH or the host's own terminal.`;
/** Before the last device is removed from a host this computer cannot reach over ssh. */
export const removeLastDevice = ({ name, fingerprint }: DeviceRef, label: string): string => `Remove ${namedDevice(name, fingerprint)} from ${label}? No device would have access. Getting it back needs SSH or the host's own terminal.`;

/** What follows a removal: what the removed device can still do. */
export const deviceRemoved = ({ name, fingerprint }: DeviceRef, label: string): string => `Removed ${namedDevice(name, fingerprint)} from ${label}. It is still signed in to your account until you end that too. Until then it can see which of your devices are connected, ask to join again, and disconnect ${label} from Nimbalyst sync. It cannot open a session on ${label} through Nimbalyst sync. If it can also reach ${label} over SSH, that is not changed.`;

/** For another connected computer. */
export const deviceNotice = ({ what, device, fingerprint, label, by, byFingerprint }: HostDeviceNotice): string => `${namedDevice(device, fingerprint, 'A computer')} was ${what === 'added' ? 'added to' : 'removed from'} ${label}${by === undefined ? '' : ` by ${namedDevice(by, byFingerprint)}`}.`;

/** Under a device's name: how it came to have access. */
export function deviceAdded({ how, addedBy, addedByFingerprint, addedAt }: Pick<HostDeviceView, 'how' | 'addedBy' | 'addedByFingerprint' | 'addedAt'>, time: (at: number) => string): string {
  const by = addedBy === undefined ? null : namedDevice(addedBy, addedByFingerprint);
  const at = time(addedAt);
  switch (how) {
    case 'ssh': return `Added over SSH, ${at}`;
    case 'code': return `${by ? `Added by ${by} with a code` : 'Added with a code'}, ${at}`;
    case 'approval': return `Let in${by ? ` by ${by}` : ''}, ${at}`;
    case 'terminal': return `Added in the host's terminal, ${at}`;
  }
}

/** One line of "Earlier changes". */
export function deviceChange({ what, how, device: name, by: who, byFingerprint, at }: HostDeviceChange, time: (at: number) => string): string {
  const when = time(at);
  const by = who === undefined ? null : namedDevice(who, byFingerprint, 'A computer');
  // Its own fingerprint is shown after the line.
  const device = namedDevice(name, undefined, by ? 'a computer' : 'A computer');
  if (what === 'removed') return `${by ? `${by} removed ${device}` : `${device} was removed over SSH or on the host`}, ${when}`;
  switch (how) {
    case 'ssh': return `${device} was added over SSH, ${when}`;
    case 'code': return `${by ? `${by} added ${device}` : `${device} was added`} with a code, ${when}`;
    case 'approval': return `${by ? `${by} let in ${device}` : `${device} was let in`}, ${when}`;
    case 'terminal': return `${device} was added in the host's terminal, ${when}`;
  }
}

/** After Cancel on a one-time code. Null: nothing has to be said, or, for one a device used a moment ago, `codeUsed` says it. */
export function codeCancelled({ outcome, endsAt }: { outcome: 'cancelled' | 'used' | 'ended' | 'stillGood' | 'none'; endsAt?: number }, label: string, time: (at: number) => string): string | null {
  return outcome === 'stillGood' ? `This code was made over another connection to ${label}, so it cannot be cancelled now. It works until ${time(endsAt ?? 0)}.` : null;
}

/** Why asking to join ended with no yes. */
export function joinEnded(why: Extract<HostJoinView, { state: 'ended' }>['why'], name: string): string {
  switch (why) {
    case 'denied': return `${name} did not let this computer in. It takes no request from this computer for an hour. A code still works.`;
    case 'expired': return 'Nobody answered within 5 minutes.';
    case 'busy': return `${name} has had too many requests to join. A code still works.`;
    case 'notConnected': return `${name} is not connected now.`;
    case 'hostLeft': return `${name} disconnected before anybody answered.`;
    case 'failed': return `${name} could not be asked.`;
  }
}

/** Why linking with a code came to nothing. */
export function linkEnded(why: HostLinkEnd, name: string, kind: 'invite' | 'terminal'): string {
  switch (why) {
    case 'notConnected': return kind === 'terminal'
      ? `${name} did not connect. Check that the command is still running in its terminal, then link again.`
      : `${name} is not connected to Nimbalyst sync now. The code still works for 5 minutes after it was made.`;
    case 'codeRefused': return `${name} did not accept the code. A code works once and for 5 minutes. Make a new one.`;
    case 'deniedInTerminal': return `Somebody at the terminal on ${name} said no.`;
    case 'expired': return `Nobody answered in the terminal on ${name}.`;
    case 'hostLeft': return `${name} disconnected before this computer was let in.`;
    default: { const { text, more } = syncProblem(why, name); return more ? `${text} ${more}` : text; }
  }
}

/** What is wrong with a pasted code. Nothing was sent. */
export function codeUnreadable({ why, server }: Extract<HostCodeReading, { ok: false }>): string {
  switch (why) {
    case 'incomplete': return 'This is not a complete code. Copy it again, from nimbalyst-host to the end.';
    case 'unsupported': return 'This code was made by a newer version of Nimbalyst. Update this one, then paste it again.';
    case 'otherServer': return `This code is for a different server${server ? `, ${server}` : ''}. This version connects only through Nimbalyst's own, so nothing was sent.`;
  }
}

/** The system notification for a device that asks to be let in. A click opens Settings, Remote hosts. */
export function joinRequestNotification(device: string, label: string, fingerprint: string): { title: string; body: string } {
  return { title: `${namedDevice(device, fingerprint, 'A computer')} asks to join ${label}`, body: 'Open Settings, Remote hosts to allow or deny it. The request ends after 5 minutes.' };
}

// ---------------------------------------------------------------------------
// On the settings page
// ---------------------------------------------------------------------------

/** Under the name of a host with no ssh, where the address is otherwise. */
export const NO_SSH_ADDRESS = 'Through Nimbalyst sync';
export const HOST_KINDS: Record<HostDeviceView['kind'], string> = { desktop: 'Desktop', mobile: 'Mobile' };

/** The row in the add form. */
export const THROUGH_SYNC = {
  name: 'Also reach this host through Nimbalyst sync',
  about: 'Lets your other computers reach it when SSH is not available. Your sessions stay encrypted; Nimbalyst cannot read them.',
} as const;

/** Failures of ssh that say no more than that nothing came back. */
const NO_ANSWER = new Set(['cannotConnect', 'noResponse', 'connectionDropped', 'connectTimeout', 'routeFailed']);

/**
 * The line "SSH" on a host's card. `more` is what a person has to do before
 * ssh is tried again: the card's own line does not say it while sync carries
 * the host.
 */
export function sshLine(way: HostWay, label: string, time: (at: number) => string): SyncWords {
  if (way.state === 'inUse') return { text: 'Connected.', tone: 'quiet' };
  if (way.state === 'trying') return { text: 'Connecting.', tone: 'quiet' };
  const { failure } = way;
  if (way.state === 'idle' || !failure) return { text: 'Not connected now.', tone: 'quiet' };
  if (failure.code === 'commandNotFound') return { text: 'The host program is not installed there yet.', tone: 'quiet' };
  if (way.waitsForPerson) return { text: failure.message, tone: 'quiet', ...(failure.action ? { more: failure.action } : {}) };
  const text = NO_ANSWER.has(failure.code) ? `${label} did not answer${way.since === undefined ? '' : ` since ${time(way.since)}`}.` : failure.message;
  return { text: `${text} Nimbalyst keeps trying.`, tone: 'quiet' };
}

/** After the switch was turned off, when somebody could not be told. Null: everybody was, or there was nobody to tell. */
export function turnedOffUntold({ hostTold, serviceTold }: { hostTold?: boolean; serviceTold?: boolean }, label: string): string | null {
  const off = `Turned off Nimbalyst sync for ${label}`;
  if (hostTold === false && serviceTold === false) return `${off} on this computer only. Neither ${label} nor the service could be told, so your other computers may still reach it through Nimbalyst sync.`;
  if (hostTold === false) return `${off}. ${label} itself could not be told, but it was taken off your account, so none of your computers can reach it through Nimbalyst sync.`;
  if (serviceTold === false) return `${off}. ${label} stopped using it, but the service could not be told, so ${label} may still be listed on your account.`;
  return null;
}

/** This computer took itself off a host's list. */
export const selfRemoved = (label: string, ssh: boolean): string => `Removed this computer from ${label}.${ssh ? ' Sessions over SSH are not affected.' : ''}`;
/** A removal the host did not make: the entry was gone already, or had been made again since. */
export const deviceNotRemoved = ({ name, fingerprint }: DeviceRef, label: string): string => `Did not remove ${namedDevice(name, fingerprint)} from ${label}: its entry there had changed since this list was read.`;

export const deviceListNote = (label: string): string => `These devices can use every session on ${label}, and add or remove devices.`;

/** The box with a one-time code. `left`: as `4:38`. */
export const codeShown = (label: string, left: string): { title: string; how: string; note: string } => ({
  title: `Add a device to ${label}`,
  how: 'On the other computer, open Settings, Remote hosts, and paste this under Link a host with a code.',
  note: `Works once. Expires in ${left}. Whoever is signed in to your account and has this code can use everything on ${label}.`,
});
export const CODE_EXPIRED = 'This code has expired. Nobody used it.';
export const codeUsed = ({ name, fingerprint }: DeviceRef, label: string): string => `Added ${namedDevice(name, fingerprint)} to ${label} with the code.`;

/** The box with a request to join, on a computer that has access. */
export const joinRequested = (device: string, label: string, left: string): { title: string; note: string } => ({
  title: `${device || 'A computer'} asks to join ${label}`,
  note: `Allow it only if ${device || 'the other computer'} shows this same code. It can then use every session on ${label}, and add or remove devices. The request ends in ${left}.`,
});

/** An answer that came too late to count. Null: it was the one that counted. */
export function joinAnswered(outcome: 'approved' | 'denied' | 'expired' | 'gone', allow: boolean, { name, fingerprint }: DeviceRef, label: string): string | null {
  if (outcome === (allow ? 'approved' : 'denied')) return null;
  const who = namedDevice(name, fingerprint, 'The other computer');
  switch (outcome) {
    case 'approved': return `${who} had already been let in to ${label} from another device.`;
    case 'denied': return `${who} had already been denied from another device.`;
    default: return 'That request has ended.';
  }
}

/** On the asking computer. */
export const NO_ACCESS_HERE = 'On your account. This computer has no access to it.';
export const joinAsking = (name: string): string => `Asking ${name} to let this computer in.`;
export const joinWaiting = (name: string, left: string): string => `On a computer that has access to ${name}, open Settings, Remote hosts. Allow this computer there if it shows the same code. Waiting up to ${left}.`;
export const joinAllowed = (name: string): { line: string; title: string; note: string } => ({
  line: `${name} answered that this computer is allowed.`,
  title: 'Did the other computer show this code?',
  note: `If it did not, something else answered under the name ${name}.`,
});

export const LINK_NOTE = 'Link it if the terminal on that machine shows the same fingerprint.';
export const linkWaiting = (name: string): { title: string; note: string } => ({ title: `Linking ${name}`, note: `Waiting for ${name} to connect. This can take about 20 seconds.` });
export const linkInTerminal = (name: string): { title: string; note: string } => ({ title: `Answer in the terminal on ${name}`, note: 'It asks whether to let this computer in. Say yes if it shows this name and fingerprint:' });
export const linked = (name: string): string => `Linked ${name}.`;

/** Something about sync that did not happen, as a page notice. */
export function syncProblemNotice(why: HostSyncProblem, label: string, quote?: string): string {
  const { text, more } = syncProblem(why, label);
  return `${text}${more ? ` ${more}` : ''}${why === 'hostRefused' ? hostSaid(quote, label) : reasonGiven(quote)}`;
}
