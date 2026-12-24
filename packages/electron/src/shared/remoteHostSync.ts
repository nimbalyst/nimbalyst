/**
 * Reaching remote hosts through Nimbalyst sync, as main publishes it to the
 * windows. Types and channel names; the sentences for them are in `remoteHostSentences.ts`.
 */

/** `AccountSyncView`, to every window. */
export const REMOTE_HOSTS_SYNC_CHANNEL = 'remote-hosts:sync-changed';
/** `HostDevicesView`, to every window; with no devices when they cannot be shown now. */
export const REMOTE_HOSTS_DEVICES_CHANNEL = 'remote-hosts:devices-changed';
/** `HostDeviceNotice`, to every window. */
export const REMOTE_HOSTS_DEVICE_NOTICE_CHANNEL = 'remote-hosts:device-notice';

/** Why one way to a host did not work, as it said itself. A sentence of ssh's may be shown; one of sync's never is (`syncLine`). */
export interface HostWayFailure {
  code: string;
  message: string;
  action?: string;
  transient: boolean;
  /** With `hostRefused`: the host's reason, as a code. */
  refusal?: string;
}

export interface HostWay {
  /** `idle`: not in use and nothing known against it. */
  state: 'inUse' | 'trying' | 'failed' | 'idle';
  /** With `failed`: since when (epoch ms). */
  since?: number;
  failure?: HostWayFailure;
  /** With `failed`: it is not tried again by itself. Retry tries it. */
  waitsForPerson?: true;
}

/** The ways to a host, and which one carries its connection now. */
export interface HostWays {
  inUse: 'ssh' | 'sync' | null;
  /** Null for a host with no ssh. */
  ssh: HostWay | null;
  sync: HostWay;
}

/**
 * How a host stands with Nimbalyst sync: the line on its card
 * (`HostView.sync`). Null on the view: no line, and today's card.
 *
 * - `off`: it could be turned on here.
 * - `whenReached`: the switch is on, and it is set up the first time the host is connected over SSH.
 * - `turningOn`: being set up, or the host has not connected yet.
 * - `turnOnFailed`: setting it up did not work; `reason` says why. Retry, or the switch, tries again.
 * - `tooOld`: the program on the host does not have it.
 * - `ready`, `inUse`, `connecting`.
 * - `notAnswering`: tried, and it did not work; `failure` is the kind.
 * - `signedOut`: it was on, and nobody is signed in on this computer.
 * - `otherAccount`: it was set up under another account than the one signed in.
 * - `notServed`: it was on, and the service this computer is signed in to does not have it.
 * - `cannotBeUsed`: the host cannot use it; `quote` is what it said.
 * - `replacedByCopy`: another machine connected with this host's files, so this one stopped.
 * - `duplicated`: two machines answer as this host now. `kept`: the one this computer knew is used.
 * - `offOnHost`: it was on here, and was turned off on the host or from another device.
 * - `removed`: this computer was taken off the host's list. `by`: the device that did it; absent when it was done on the
 *   host itself, or when the host does not say. `self`: from this computer.
 * - `keyProblem`: this computer's own key could not be read, so it cannot be used from here.
 */
export type HostSyncState =
  | 'off' | 'whenReached' | 'turningOn' | 'turnOnFailed' | 'tooOld' | 'ready' | 'inUse' | 'connecting' | 'notAnswering' | 'signedOut' | 'otherAccount'
  | 'notServed' | 'cannotBeUsed' | 'replacedByCopy' | 'duplicated' | 'offOnHost' | 'removed' | 'keyProblem';

export interface HostSyncView {
  state: HostSyncState;
  /** Null: no switch is drawn. */
  on: boolean | null;
  /** Turning it off leaves this computer no way to the host that works now: the page asks first. */
  asksBeforeOff: boolean;
  /** The devices of this host can be shown and changed now (`remote-hosts:devices`). */
  devices: boolean;
  /** This computer can ask the host to be let in again (`remote-hosts:ask-to-join` with `keyId`). */
  canAskToJoin: boolean;
  keyId?: string;
  since?: number;
  /** For `notAnswering`: a `HostRouteFailureCode`. */
  failure?: string;
  reason?: HostSyncProblem;
  quote?: string;
  kept?: boolean;
  removed?: { at: number; by?: string; byFingerprint?: string; self?: true };
}

/** Why something asked of a host or of the service did not happen. */
export type HostSyncProblem =
  /** Not refused: the page asks the person first, and sends it again with `confirmed`. */
  | 'confirm'
  | 'notSignedIn' | 'notServed' | 'serviceUnreachable' | 'serviceRefused' | 'otherAccount' | 'tooManyHosts' | 'hostNotConnected' | 'hostRefused' | 'needsSsh'
  | 'notSaved' | 'keyProblem' | 'tooManyCodes' | 'notOnList' | 'requestGone' | 'connectionLost' | 'failed';

export interface HostDeviceView {
  key: string;
  fingerprint: string;
  name: string;
  kind: 'desktop' | 'mobile';
  addedAt: number;
  how: 'ssh' | 'code' | 'approval' | 'terminal';
  /** Who added it, when a device did. */
  addedBy?: string;
  addedByFingerprint?: string;
  /** Connected to the host through sync now. */
  connected: boolean;
  thisComputer: boolean;
}

/** One line of "Earlier changes", as data. */
export interface HostDeviceChange {
  at: number;
  what: 'added' | 'removed';
  device: string;
  fingerprint: string;
  how: HostDeviceView['how'];
  /** Who did it, when a device did. */
  by?: string;
  byFingerprint?: string;
}

/** A device that asks to be let in, on a host this computer has access to. */
export interface HostJoinRequestView {
  requestId: string;
  name: string;
  fingerprint: string;
  kind: 'desktop' | 'mobile';
  /** To compare with the one the other device shows. */
  code: string;
  /** Epoch ms. */
  endsAt: number;
}

/** A one-time code made here. `used`: `device` came in with it. */
export type HostCodeView =
  | { state: 'shown'; code: string; endsAt: number }
  | { state: 'used'; device: string; fingerprint: string }
  | { state: 'expired' };

export interface HostDevicesView {
  routeId: string;
  devices: HostDeviceView[];
  /** Newest first. Absent: the host keeps no record. */
  changes?: HostDeviceChange[];
  requests: HostJoinRequestView[];
  code: HostCodeView | null;
  /** Removing any device now leaves nobody on the list of a host this computer cannot reach over SSH: the page asks first. */
  asksBeforeRemoving: boolean;
}

/** For the page while it is open: another device was added or removed, by somebody else than this computer. A name may be empty; a fingerprint never is. */
export interface HostDeviceNotice { routeId: string; label: string; what: 'added' | 'removed'; device: string; fingerprint: string; by?: string; byFingerprint?: string }

/** A host on the account that this computer has no access to. */
export interface AccountHostView { keyId: string; name: string; fingerprint: string }

/** Asking a host to let this computer in, one at a time. */
export type HostJoinView = { keyId: string; name: string } & (
  | { state: 'asking' }
  | { state: 'waiting'; code: string; endsAt: number }
  /** Allowed. The person still has to say that the other computer showed the same code. */
  | { state: 'allowed'; code: string }
  | { state: 'saving' }
  /** `denied`: not asked again for an hour. `busy`: too many requests. `notConnected`: the host is not there. */
  | { state: 'ended'; why: 'denied' | 'expired' | 'busy' | 'notConnected' | 'hostLeft' | 'failed' }
);

/** Linking a host with a pasted code, one at a time. */
export type HostLinkView = { kind: 'invite' | 'terminal'; name: string; fingerprint: string } & (
  | { state: 'waitingForHost'; endsAt: number }
  /** A terminal code: a person answers in the host's terminal, which shows this name and fingerprint. */
  | { state: 'answerInTerminal'; thisComputer: { name: string; fingerprint: string } }
  | { state: 'saving' }
  | { state: 'linked'; routeId: string }
  | { state: 'ended'; why: HostLinkEnd; server?: string }
);

export type HostLinkEnd = 'notConnected' | 'codeRefused' | 'deniedInTerminal' | 'expired' | 'hostLeft' | HostSyncProblem;

/** What is not about one host in the list. */
export interface AccountSyncView {
  /** The switch, linking with a code and asking to join are offered. False when signed out, and with a service that does not have them. */
  available: boolean;
  /** Not known yet: the sign-in state, or whether the service has it. */
  unknown?: true;
  /** This computer as other devices are shown it. Null while `available` is false, and before its key is first needed. */
  thisComputer: { name: string; fingerprint: string } | null;
  hosts: AccountHostView[];
  join: HostJoinView | null;
  link: HostLinkView | null;
}

/** What is in a pasted code, read here and sent nowhere. */
export type HostCodeReading =
  | { ok: true; kind: 'invite' | 'terminal'; name: string; fingerprint: string }
  | { ok: false; why: 'incomplete' | 'unsupported' | 'otherServer'; server?: string };

export type HostSyncReply<T = object> = ({ ok: true } & T) | { ok: false; why: HostSyncProblem; quote?: string };
