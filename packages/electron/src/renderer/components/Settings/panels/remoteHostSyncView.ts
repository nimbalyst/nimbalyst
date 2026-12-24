/**
 * What the Remote hosts page says and offers about Nimbalyst sync: the ways to
 * a host and the switch, its devices, requests to join it, and joining or
 * linking a host from here. Pure, like `remoteHostCardView`, which places the
 * host's own part on its card.
 *
 * Decided from what main publishes and nothing else (`HostView.ways` and
 * `sync`, `HostDevicesView`, `AccountSyncView`). A host whose `sync` is null
 * has none of this, and its card is what it was before there was any.
 *
 * Every sentence is from `remoteHostSentences`. A moment is written by `time`,
 * what is left of one by `left`, against the `now` the caller gives.
 */

import type { HostRouteView } from '../../AgenticCoding/hostGroupView';
import {
  CODE_EXPIRED, HOST_CONTROLS, HOST_KINDS, JOIN_ANSWERS, LINK_NOTE, NO_SSH_ADDRESS, codeShown, codeUnreadable, deviceAdded, deviceChange, deviceListNote, joinAllowed, joinAsking, joinEnded, joinRequested, joinWaiting, linkEnded,
  linkInTerminal, linkWaiting, namedDevice, removeLastDevice, sshLine, syncLine, turnOffOnlyWay, type SyncWords,
} from '../../../../shared/remoteHostSentences';
import type { HostCodeReading, HostDeviceView, HostDevicesView, HostJoinRequestView, HostJoinView, HostLinkView, HostSyncView } from '../../../../shared/remoteHostSync';

/** A moment for a person: the date is left out for today, as nobody needs it in "since 9:42 AM". */
export function sinceTime(at: number, now = Date.now()): string {
  const today = new Date(at).toDateString() === new Date(now).toDateString();
  return new Date(at).toLocaleString(undefined, today ? { timeStyle: 'short' } : { dateStyle: 'medium', timeStyle: 'short' });
}

/** With its date always, for a list of what happened. */
export function fullTime(at: number): string {
  return new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** What is left until `end`, as `4:12`. */
export function left(end: number, now: number): string {
  const seconds = Math.max(0, Math.ceil((end - now) / 1_000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export interface HostWayRow {
  id: 'ssh' | 'sync';
  name: string;
  inUse: boolean;
  words: SyncWords;
  /** Absent: no switch is drawn. */
  on?: boolean;
}

/** `Ways to reach it`. None for a host without a line about sync, and for one with nothing but its status line to say. */
export function hostWayRows(route: HostRouteView, now = Date.now()): HostWayRow[] {
  const { sync, ways, label } = route;
  if (!sync) return [];
  const ssh = route.sshAlias !== null && route.sshAlias !== undefined;
  // Reached through sync alone, and it cannot be: the card's own line says why.
  if (!ssh && sync.on === null) return [];
  const since = (at: number) => sinceTime(at, now);
  return [
    ...(ssh ? [{ id: 'ssh' as const, name: 'SSH', inUse: ways?.inUse === 'ssh', words: sshLine(ways?.ssh ?? { state: 'idle' }, label, since) }] : []),
    { id: 'sync', name: NO_SSH_ADDRESS, inUse: ways?.inUse === 'sync', words: syncLine(sync, label, ssh, since), ...(sync.on === null ? {} : { on: sync.on }) },
  ];
}

/**
 * What the card's own line says of a host with no ssh that this computer was
 * taken off, or that has sync turned off: nothing is tried, so it is about
 * sync and not about an attempt. Null for every other host.
 */
export function syncStopsTheHost(route: HostRouteView, now = Date.now()): { why: 'removed' | 'offOnHost'; words: SyncWords } | null {
  const { sync, label, status } = route;
  if (!sync || route.sshAlias !== null || status.state === 'ready' || (sync.state !== 'removed' && sync.state !== 'offOnHost')) return null;
  const since = (at: number) => sinceTime(at, now);
  const words = syncLine(sync, label, false, since);
  if (sync.state === 'offOnHost' && status.state === 'unreachable') return { why: sync.state, words: { ...words, text: `Could not reach ${label} since ${since(status.since)}. ${words.text}` } };
  return { why: sync.state, words };
}

/** A question this window opened about sync, and the person has not answered. */
export type HostSyncIntent = { kind: 'turnOff' } | { kind: 'removeDevice'; key: string; addedAt: number };

export interface HostSyncConfirm {
  intent: HostSyncIntent;
  text: string;
  label: string;
  /** The one a removal is about. */
  device?: HostDeviceRow;
}

/** The question, while what it says is still so: one that no longer stands shows as none. */
export function hostSyncConfirm(route: HostRouteView, devices: HostDevicesView | null, intent: HostSyncIntent | null): HostSyncConfirm | null {
  if (intent?.kind === 'turnOff') return route.sync?.on && route.sync.asksBeforeOff ? { intent, text: turnOffOnlyWay(route.label), label: HOST_CONTROLS.turnOff } : null;
  if (intent?.kind !== 'removeDevice' || !route.sync?.devices || !devices?.asksBeforeRemoving) return null;
  const device = devices.devices.find((one) => one.key === intent.key && one.addedAt === intent.addedAt);
  return device ? { intent, text: removeLastDevice(device, route.label), label: HOST_CONTROLS.remove, device: deviceRow(device) } : null;
}

export interface HostDeviceRow {
  key: string;
  addedAt: number;
  thisComputer: boolean;
  name: string;
  /** After the name: `(this computer) · Desktop · connected`. */
  about: string;
  added: string;
  fingerprint: string;
}

export type HostCodeBox =
  | { state: 'shown'; title: string; how: string; code: string; note: string }
  | { state: 'expired'; text: string };

export interface HostDevicesSection {
  title: string;
  note: string;
  rows: HostDeviceRow[];
  /** Newest first. Null: the host keeps no record, so nothing is said of one. */
  changes: Array<{ text: string; fingerprint: string }> | null;
  code: HostCodeBox | null;
  /** No second code is offered beside one that is shown. */
  addDevice: boolean;
}

const deviceRow = (device: HostDeviceView): HostDeviceRow => ({
  key: device.key, addedAt: device.addedAt, thisComputer: device.thisComputer, name: namedDevice(device.name, undefined, 'A computer'), fingerprint: device.fingerprint, added: deviceAdded(device, fullTime),
  about: `${device.thisComputer ? ' (this computer)' : ''} · ${HOST_KINDS[device.kind]}${device.connected ? ' · connected' : ''}`,
});

/** `Devices` on the card, while main can show and change them. */
export function hostDevicesSection(route: HostRouteView, devices: HostDevicesView | null, now: number): HostDevicesSection | null {
  if (!route.sync?.devices || !devices || devices.devices.length === 0) return null;
  const { code } = devices;
  const box: HostCodeBox | null = code?.state === 'shown'
    ? { state: 'shown', code: code.code, ...codeShown(route.label, left(code.endsAt, now)) }
    : code?.state === 'expired' ? { state: 'expired', text: CODE_EXPIRED } : null;
  return {
    title: `Devices (${devices.devices.length})`,
    note: deviceListNote(route.label),
    rows: devices.devices.map(deviceRow),
    changes: devices.changes && devices.changes.length > 0 ? devices.changes.map((change) => ({ text: deviceChange(change, fullTime), fingerprint: change.fingerprint })) : null,
    code: box,
    addDevice: box === null,
  };
}

export interface HostRequestBox { requestId: string; name: string; title: string; kind: string; fingerprint: string; code: string; note: string }

/** The requests at the top of the card. One that has run out is not offered. */
export function hostRequestBoxes(route: HostRouteView, devices: HostDevicesView | null, now: number): HostRequestBox[] {
  if (!route.sync?.devices || !devices) return [];
  return devices.requests.filter((request) => request.endsAt > now).map((request: HostJoinRequestView) => ({
    requestId: request.requestId, name: request.name, kind: HOST_KINDS[request.kind], fingerprint: request.fingerprint, code: request.code, ...joinRequested(request.name, route.label, left(request.endsAt, now)),
  }));
}

export type HostJoinButton = 'ask' | 'cancel' | 'yes' | 'no';

export interface HostJoinSection {
  line: string | null;
  box: { title?: string; code: string; note: string } | null;
  buttons: Array<{ id: HostJoinButton; label: string; primary: boolean }>;
}

const button = (id: HostJoinButton, label: string, primary = false) => ({ id, label, primary });

/** Asking the host `keyId` to let this computer in. `null` join, or one of another host: only the button that asks. */
export function hostJoinSection(keyId: string, join: HostJoinView | null, now: number): HostJoinSection {
  if (join?.keyId !== keyId) return { line: null, box: null, buttons: [button('ask', HOST_CONTROLS.askToJoin)] };
  const { name } = join;
  switch (join.state) {
    case 'asking': return { line: joinAsking(name), box: null, buttons: [button('cancel', HOST_CONTROLS.cancel)] };
    case 'waiting': return { line: joinAsking(name), box: { code: join.code, note: joinWaiting(name, left(join.endsAt, now)) }, buttons: [button('cancel', HOST_CONTROLS.cancel)] };
    case 'allowed': { const { line, ...box } = joinAllowed(name); return { line, box: { ...box, code: join.code }, buttons: [button('yes', JOIN_ANSWERS.yes, true), button('no', JOIN_ANSWERS.no)] }; }
    case 'saving': return { line: joinAllowed(name).line, box: null, buttons: [] };
    // One that said no takes no request for an hour, so asking again is not offered beside that.
    case 'ended': return { line: joinEnded(join.why, name), box: null, buttons: join.why === 'denied' ? [] : [button('ask', HOST_CONTROLS.askAgain)] };
  }
}

export interface HostLinkSection {
  /** The field and its button; not while a link is being made. */
  field: boolean;
  /** What the pasted code names, or how the linking stands. */
  box: { title: string; fingerprint?: string; note?: string; thisComputer?: { name: string; fingerprint: string } } | null;
  problem: string | null;
  cancel: boolean;
}

/** `reading`: what is in the field now, as main read it. Null: nothing is in it, or it is being read. */
export function hostLinkSection(link: HostLinkView | null, reading: HostCodeReading | null): HostLinkSection {
  if (link && link.state !== 'ended' && link.state !== 'linked') {
    const { name, fingerprint } = link;
    if (link.state === 'answerInTerminal') return { field: false, box: { ...linkInTerminal(name), thisComputer: link.thisComputer }, problem: null, cancel: true };
    const { title, note } = linkWaiting(name);
    return link.state === 'saving' ? { field: false, box: { title, fingerprint }, problem: null, cancel: false } : { field: false, box: { title, fingerprint, note }, problem: null, cancel: true };
  }
  const field = { field: true, box: null, problem: null, cancel: false };
  if (link?.state === 'ended') return { ...field, problem: linkEnded(link.why, link.name, link.kind) };
  if (!reading) return field;
  if (!reading.ok) return { ...field, problem: codeUnreadable(reading) };
  // Only a code from the host's own terminal has a terminal to compare with.
  return { ...field, box: { title: reading.name, fingerprint: reading.fingerprint, ...(reading.kind === 'terminal' ? { note: LINK_NOTE } : {}) } };
}
