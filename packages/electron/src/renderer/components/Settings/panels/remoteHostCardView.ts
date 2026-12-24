/**
 * What one host's card on the Remote hosts settings page says and offers, in
 * plain words. Pure, so every state can be tested without the page.
 *
 * The connection sentence is `hostRouteNotice`, the one the session list
 * group uses; the card adds the failure's own "what to do" and detail (the
 * bridge's words as written) and the terminal commands they name, to copy.
 * Only actions main acts on in that state are offered:
 *
 * - Retry: exactly when main publishes `retryActs` (its own rule, the one its
 *   `retry` follows); the card never derives it again.
 * - Use the new host: only when the route reaches a different host.
 *   Not for a host with no ssh that sync cannot reach (`syncStopsTheHost`).
 * - Remove: always, except while a removal or a switch is in flight.
 * - Set up this host, Update the host: as `remoteHostSetupView` offers them.
 * - Add a folder, and Remove folder on each: while ssh can reach the host in
 *   this version, except as Remove, and not beside a confirmation.
 *
 * What a card says of a host with one folder is about that folder. With
 * several, the line sums them up and each folder's row says its own.
 *
 * On an entry whose host Nimbalyst installed, "start it on that machine" is
 * not the person's to do, so the setup run's own words stand in its place.
 *
 * What the card renders is this one function of (the route main published,
 * what this window has in flight, the confirmation this window opened). A
 * confirmation is only an intent: one whose action is no longer offered (another
 * window confirmed, the route moved on) renders as none, and the card shows its
 * ordinary buttons, Remove among them.
 *
 * While reconnecting, the Retry slot stays in place: enabled ("Retry now")
 * while the route waits for its next attempt, disabled and saying so while
 * an attempt runs, so the row does not jump and no dead control is offered.
 *
 * Saved requests are "waiting to be sent" only where the client sends them
 * by itself: pending entries on a route that is connected or connecting, and
 * of those only the ones main says it is sending (`outboxIdle` are not).
 * Requests for new sessions are listed in the host's group of the session
 * list, and the line says so: refused ones as refused, the others as not
 * confirmed when last asked, as the group does.
 */

import { syncStopsTheHost } from './remoteHostSyncView';
import { hostRouteNotice, type HostRouteFolder, type HostRouteView } from '../../AgenticCoding/hostGroupView';
import { failureAction } from '../../UnifiedAI/hostSessionStatus';
import { HOST_CONTROLS, HOST_LIST_UNCONFIRMED, LINK_COMMAND, NO_SSH_ADDRESS, hostSaid, STORE_IN_USE, whyFailed } from '../../../../shared/remoteHostSentences';
import type { HostRemovalReply } from '../../../../shared/remoteHostSetup';
import { remoteHostSetupView, type RemoteHostSetupFacts, type RemoteHostSetupView } from './remoteHostSetupView';

export type RemoteHostAction = 'retry' | 'useNewHost' | 'remove';

/** What this window asked main for and has not heard back about. */
export type RemoteHostInFlight = 'retry' | 'remove' | 'useNewHost' | 'addFolder' | 'removeFolder';

/** A confirmation this window opened and the person has not answered. `uninstall`: they ticked "Also uninstall"; absent until they do. */
export type RemoteHostIntent = { kind: 'remove'; uninstall?: boolean } | { kind: 'useNewHost'; hostId: string };

export type RemoteHostButtonId = 'setup' | 'update' | 'lookAgain' | 'useNewHost' | 'retry' | 'remove' | 'confirmRemove' | 'confirmUseNewHost' | 'cancel';

export interface RemoteHostButton {
  id: RemoteHostButtonId;
  label: string;
  enabled: boolean;
  primary: boolean;
}

export interface RemoteHostLine {
  text: string;
  tone: 'ready' | 'pending' | 'problem' | 'muted';
}

/** One folder of the host, on its card. */
export interface RemoteHostFolderRow {
  folderId: string;
  path: string;
  /** How many sessions its list has, when a list is known. */
  count?: string;
  /** Why it is not open there, on a host with several folders. */
  state?: RemoteHostLine;
  /** The Remove folder button; null where it is not offered. */
  remove: { label: string; enabled: boolean } | null;
}

/** A folder's session list, as far as this window knows it: how many, and whether the host just said so. */
export type RemoteHostFolderCounts = Readonly<Record<string, { count: number; cached: boolean }>>;

export interface RemoteHostCardView {
  /** What ssh reaches, and the folder of a host with one. */
  address: string;
  folders: RemoteHostFolderRow[];
  /** Another folder can be added; null where that is not offered. */
  addFolder: { label: string; enabled: boolean } | null;
  line: RemoteHostLine;
  /** What to do about the failure, in the route's own words. */
  action?: string;
  /** ssh's or the host's own output, bounded and printable. */
  detail?: string;
  /** Commands the action names, to run in a terminal. */
  commands: string[];
  /** What is saved on this computer and waiting, when there is anything to say. */
  outboxLine?: RemoteHostLine;
  /** How to do what the failure's action asks, on this page, when the page has a way. */
  hint?: string;
  actions: RemoteHostAction[];
  /** The label of the Retry button in this state. */
  retryLabel: string;
  /**
   * A Retry slot that stays while reconnecting: enabled exactly when `retry`
   * is offered; otherwise disabled with what is happening. Null where there
   * is no slot.
   */
  retrySlot: { label: string; enabled: boolean } | null;
  /** `action`, `hint` and their commands come after `setup`: what the Set up button does is read before the manual way. */
  adviceLast?: true;
  /** Set while this window waits for main's answer to something it asked. */
  busy: string | null;
  /** The confirmation shown, when this window opened one for an action offered now. */
  confirm?: {
    intent: RemoteHostIntent;
    text: string;
    /** Offered with a removal when Nimbalyst installed the host there. */
    uninstall?: { label: string; text: string; checked: boolean };
  };
  /** Setting up this host's machine; absent until main has said anything about it. */
  setup?: RemoteHostSetupView;
  /** Every button on the card, in order. */
  buttons: RemoteHostButton[];
}

/** The double-quoted commands in an action sentence, in order, without repeats. */
export function commandsIn(action: string | undefined): string[] {
  if (!action) return [];
  const found: string[] = [];
  for (const match of action.matchAll(/"([^"\n]{1,300})"/g)) {
    const command = match[1].trim();
    if (command && !found.includes(command)) found.push(command);
  }
  return found;
}

function failureOf(route: HostRouteView): { action?: string; detail?: string } | null {
  const status = route.status;
  if (status.state !== 'connecting' && status.state !== 'unreachable') return null;
  const failure = status.lastFailure as { detail?: unknown } | undefined;
  if (!failure) return null;
  // As on the group and the session line: what the route does by itself is said only while it does.
  const action = failureAction(status, false);
  return {
    ...(action ? { action } : {}),
    ...(typeof failure.detail === 'string' && failure.detail ? { detail: failure.detail } : {}),
  };
}

const requests = (n: number) => `${n} ${n === 1 ? 'request' : 'requests'}`;
const isAre = (n: number) => (n === 1 ? 'is' : 'are');

/** The client sends pending entries by itself in these states. */
export function sendsByItself(state: HostRouteView['status']['state']): boolean {
  return state === 'ready' || state === 'connecting' || state === 'idle';
}

/** The saved requests for new sessions that are not on their way, by what is known of them. */
function newSessionParts(route: HostRouteView, total: number): Array<{ n: number; text: string }> {
  const { label } = route;
  const where = route.folders.length > 0 ? `, listed under ${label} in the session list` : '';
  const listed = (route.pendingCreates ?? []).filter((c) => c.state !== 'pending');
  const refused = Math.min(total, listed.filter((c) => c.state === 'refused').length);
  const unconfirmed = Math.min(total - refused, listed.length - refused);
  const part = (n: number, came: string) => ({ n, text: `for ${n === 1 ? 'a new session' : 'new sessions'}${came}${where}` });
  return [part(refused, ` ${label} refused`), part(unconfirmed, ` ${label} had not confirmed when last asked`), part(total - refused - unconfirmed, '')].filter((p) => p.n > 0);
}

function outboxLine(route: HostRouteView): RemoteHostLine | undefined {
  const { label } = route;
  if (route.outbox === null) return { text: `What this computer saved for ${label} cannot be read right now, so it cannot say what is saved there.`, tone: 'problem' };
  const total = typeof route.outbox === 'number' ? route.outbox : 0;
  if (total <= 0) return undefined;
  const state = route.status.state;
  if (state === 'replacedHost') {
    return { text: `${requests(total)} ${isAre(total)} saved on this computer for the host ${label} reached before. ${total === 1 ? 'It is' : 'They are'} not sent to the host it reaches now.`, tone: 'muted' };
  }
  if (!sendsByItself(state)) {
    return { text: `${requests(total)} ${isAre(total)} saved on this computer and not sent while ${label} is not connected.`, tone: 'muted' };
  }
  const pending = Math.min(total, typeof route.outboxPending === 'number' ? route.outboxPending : 0);
  // Pending, connected, and the client is not sending them: not on their way.
  const idle = Math.min(pending, typeof route.outboxIdle === 'number' ? route.outboxIdle : 0);
  const waiting = pending - idle;
  // Of the rest, main says which belong to no session (a create the host refused): no session to act on them in.
  const noSession = Math.min(total - pending, typeof route.outboxNoSession === 'number' ? route.outboxNoSession : 0);
  const withSession = total - pending - noSession;
  const actOn = (n: number) => `not sent until you act on ${n === 1 ? 'it' : 'them'} in ${n === 1 ? 'its session' : 'their sessions'}`;
  const creates = newSessionParts(route, noSession);
  if (waiting === total) return { text: `${requests(total)} ${isAre(total)} saved on this computer, waiting to be sent to ${label}.`, tone: 'muted' };
  if (idle === total) return { text: `${requests(total)} ${isAre(total)} saved on this computer and not being sent right now.`, tone: 'muted' };
  if (pending === 0 && noSession === 0) return { text: `${requests(total)} ${isAre(total)} saved on this computer, ${actOn(total)}.`, tone: 'muted' };
  if (creates.length === 1 && noSession === total) return { text: `${requests(total)} ${isAre(total)} saved on this computer ${creates[0].text}.`, tone: 'muted' };
  const parts = [
    ...(waiting > 0 ? [`${waiting} waiting to be sent to ${label}`] : []),
    ...(idle > 0 ? [`${idle} not being sent right now`] : []),
    ...(withSession > 0 ? [`${withSession} ${actOn(withSession)}`] : []),
    ...creates.map((c) => `${c.n} ${c.text}`),
  ];
  return { text: `${requests(total)} are saved on this computer: ${parts.join('; ')}.`, tone: 'muted' };
}

/**
 * What the Remove confirmation says goes and what stays. The counts are of
 * requests the host had not confirmed: some may have reached it, so nothing
 * here says they were not sent.
 */
export function removeConfirmText(route: HostRouteView): string {
  const { label } = route;
  const parts = [
    `Remove ${label}? This computer stops connecting to it, and its sessions leave the session list in every window, including any you have open. The sessions stay on ${label}; add it again to see them. Transcripts this computer saved from it are deleted.`,
  ];
  const n = route.outbox;
  if (typeof n === 'number' && n > 0) parts.push(`${requests(n)} ${label} had not confirmed ${n === 1 ? 'stays' : 'stay'} saved on this computer. Nimbalyst does not send ${n === 1 ? 'it' : 'them'} after the removal; ${n === 1 ? 'it' : 'some'} may already have reached ${label}.`);
  else if (n !== 0) parts.push(`Any requests ${label} had not confirmed stay saved on this computer, and Nimbalyst does not send them after the removal.`);
  // "too" only when something of the current host is said to stay as well.
  if (route.earlierHostsUnsent) parts.push(`Requests a host ${label} reached before had not confirmed stay saved on this computer${n === 0 ? '' : ' too'}.`);
  return parts.join(' ');
}

/**
 * What the "Use the new host" confirmation says, with the name the new host
 * gives itself when it gave one (never its opaque id; the id is what the
 * confirmation sends and main checks).
 */
export function useNewHostConfirmText(route: HostRouteView): string {
  const hostName = (route.status as { hostName?: unknown }).hostName;
  const which = typeof hostName === 'string' && hostName ? ` (it calls itself ${hostName})` : '';
  return `Use the host ${route.label} reaches now${which}? Sessions you have open from the old host close, the session list shows the new host's sessions, and requests the old host had not confirmed stay saved on this computer and are not sent to the new one.`;
}

/** Failures fixed outside the app that then need the person to try again (the route waits for Retry). */
const RETRY_AFTER_FIX = new Set(['hostKeyUnknown', 'sshMissing']);

/** Ways on this page to do what a failure's action asks. */
const PAGE_HINTS: Record<string, string> = {
  commandNotFound: 'To give the full path, remove this host and add it again with the full path in Host command, under Advanced.',
};

/** What "Also uninstall" does, under its checkbox. */
export function uninstallText(alias: string, sharedWith: readonly string[] = []): string {
  const names = sharedWith.length > 1 ? `${sharedWith.slice(0, -1).join(', ')} and ${sharedWith[sharedWith.length - 1]}` : sharedWith[0];
  const others = names ? ` ${names} ${sharedWith.length > 1 ? 'use' : 'uses'} the same host and will offer Set up again.` : '';
  return `Stops the host on ${alias}, which interrupts turns running on it, and deletes the program. The config, sessions and transcripts stay on that machine.${others}`;
}

/** What a connected host's line says of its folders. */
function foldersLine(route: HostRouteView, host: string): RemoteHostLine {
  const connected = `Connected to ${route.label}${host}`;
  const { folders } = route;
  if (folders.length === 0) return { text: `${connected}. No folder on it is shown here.`, tone: 'muted' };
  const open = { text: `${connected}. Its sessions are in the session list.`, tone: 'ready' as const };
  if (folders.length === 1) {
    const [{ path, projectId, registering, error }] = folders;
    // A registration running says so, even if a refusal from an earlier one is still published.
    if (registering) return { text: `${connected}. Opening the folder ${path}…`, tone: 'pending' };
    if (error) return { text: `${connected}, but the folder ${path} could not be opened there.${hostSaid(error, route.label)}`, tone: 'problem' };
    return projectId ? open : { text: `${connected}. The folder ${path} is not open there yet.`, tone: 'problem' };
  }
  const opening = folders.filter((f) => f.registering);
  const shut = folders.filter((f) => !f.projectId && !f.registering).length;
  if (opening.length > 0) return { text: `${connected}. Opening ${opening.length === 1 ? `the folder ${opening[0].path}` : `${opening.length} folders`}…`, tone: 'pending' };
  if (shut > 0) return { text: `${connected}, but ${shut} of its ${folders.length} folders ${isAre(shut)} not open there.`, tone: 'problem' };
  return open;
}

/** Why one of several folders is not open on a connected host. */
function folderState(route: HostRouteView, folder: HostRouteFolder): RemoteHostLine | undefined {
  if (route.folders.length < 2 || route.status.state !== 'ready') return undefined;
  if (folder.registering) return { text: 'Opening…', tone: 'pending' };
  if (folder.error) return { text: `Could not be opened there.${hostSaid(folder.error, route.label)}`, tone: 'problem' };
  return folder.projectId ? undefined : { text: 'Not open there yet.', tone: 'problem' };
}

function countText(known: { count: number; cached: boolean } | undefined): string | undefined {
  if (!known || (known.cached && known.count === 0)) return undefined;
  const sessions = known.count === 0 ? 'No sessions' : `${known.count} ${known.count === 1 ? 'session' : 'sessions'}`;
  return known.cached ? `${sessions} when last listed` : sessions;
}

export function remoteHostCardView(route: HostRouteView, inFlight: RemoteHostInFlight | null, intent: RemoteHostIntent | null = null, setupFacts: RemoteHostSetupFacts | null = null, counts: RemoteHostFolderCounts = {}): RemoteHostCardView {
  const { label, status } = route;
  const failure = failureOf(route);
  const code = (status as { lastFailure?: { code?: unknown } }).lastFailure?.code;
  const hint = typeof code === 'string' ? PAGE_HINTS[code] : undefined;
  const base = {
    ...(failure?.action ? { action: failure.action } : {}),
    ...(hint ? { hint } : {}),
    ...(failure?.detail ? { detail: failure.detail } : {}),
    commands: commandsIn(failure?.action),
    ...(outboxLine(route) ? { outboxLine: outboxLine(route) } : {}),
  };

  let line: RemoteHostLine;
  let actions: RemoteHostAction[];
  let retryLabel: string = HOST_CONTROLS.retry;
  /** States whose Retry slot stays while the route tries by itself. */
  let steadySlot = false;
  switch (status.state) {
    case 'ready': {
      const host = route.hostName && route.hostName !== label ? ` (the host calls itself ${route.hostName})` : '';
      line = foldersLine(route, host);
      actions = ['retry', 'remove'];
      break;
    }
    case 'connecting': {
      line = hostRouteNotice(status, label, false) ?? { text: `Connecting to ${label}…`, tone: 'pending' };
      actions = ['retry', 'remove'];
      retryLabel = HOST_CONTROLS.retryNow;
      steadySlot = true;
      break;
    }
    case 'unreachable':
      line = hostRouteNotice(status, label, false)!;
      actions = ['retry', 'remove'];
      break;
    case 'replacedHost':
      line = hostRouteNotice(status, label, false)!;
      actions = ['useNewHost', 'remove'];
      break;
    case 'storeUnavailable':
      line = hostRouteNotice(status, label, false)!;
      actions = ['retry', 'remove'];
      break;
    case 'stopped':
      line = status.after === 'removalFailed'
        ? hostRouteNotice(status, label, false)!
        : { text: `Not connected to ${label} yet.${route.folders.length > 0 ? ' It connects when its sessions are listed.' : ''}`, tone: 'muted' };
      actions = ['retry', 'remove'];
      retryLabel = HOST_CONTROLS.connect;
      break;
    case 'idle':
      line = hostRouteNotice(status, label, false) ?? { text: `Connecting to ${label}…`, tone: 'pending' };
      actions = ['remove'];
      retryLabel = HOST_CONTROLS.retryNow;
      steadySlot = true;
      break;
    case 'incompatible':
    case 'closed':
    default:
      line = hostRouteNotice(status, label, false) ?? { text: `Not connected to ${label}.`, tone: 'problem' };
      actions = ['remove'];
      break;
  }
  // Retry is offered exactly when main says it acts (published with the state); the cases above only place it.
  if (route.retryActs !== true) actions = actions.filter((a) => a !== 'retry');
  let busy: string | null = null;
  if (inFlight === 'remove') { busy = `Removing ${label}…`; actions = []; }
  // A running call is described by what it is (the route and the action), never by the route now: the host the
  // route reaches may have changed since the call named its host.
  else if (inFlight === 'useNewHost') { busy = `Switching ${label}…`; actions = []; }
  else if (inFlight === 'addFolder') busy = `Adding a folder on ${label}…`;
  else if (inFlight === 'removeFolder') busy = `Removing a folder from ${label}…`;
  // A retry in flight is said in the Retry slot itself ("Retrying…").
  else if (inFlight === 'retry') { actions = actions.filter((a) => a !== 'retry'); }

  // Off this host's list, or sync is off there, and there is no ssh: a retry would only be refused again.
  const stoppedBySync = syncStopsTheHost(route);
  if (stoppedBySync) {
    line = { text: stoppedBySync.words.text, tone: 'problem' };
    actions = actions.filter((a) => a !== 'retry');
    steadySlot = false;
  }

  const retrySlot = inFlight === 'remove' || inFlight === 'useNewHost'
    ? null
    : actions.includes('retry')
    ? { label: retryLabel, enabled: true }
    : steadySlot || inFlight === 'retry'
      ? { label: inFlight === 'retry' ? 'Retrying…' : 'Trying now…', enabled: false }
      : null;

  // Nothing to do on the page while a removal or a switch is in flight.
  const shownBase = inFlight === 'remove' || inFlight === 'useNewHost' ? (({ hint: _hint, ...rest }) => rest)(base) : base;

  // A confirmation only for an action offered now: an intent for one no longer offered renders as none.
  // A confirmation only for an action offered now, and "Use the new host" only for the very host it was opened
  // for: any other intent renders as none (the person is asked afresh about a host they have not seen).
  const shownHostId = status.state === 'replacedHost' ? (status as { hostId?: unknown }).hostId : undefined;
  const stands = !!intent && actions.includes(intent.kind) && (intent.kind === 'remove' || intent.hostId === shownHostId);
  const alias = route.sshAlias ?? label;
  const confirm = intent && stands
    ? {
      intent,
      text: intent.kind === 'remove' ? removeConfirmText(route) : useNewHostConfirmText(route),
      ...(intent.kind === 'remove' && route.installed ? { uninstall: { label: `Also uninstall from ${alias}`, text: uninstallText(alias, setupFacts?.state?.sharedWith), checked: intent.uninstall === true } } : {}),
    }
    : undefined;
  let setup = setupFacts ? remoteHostSetupView(route, setupFacts, !confirm && retrySlot?.enabled ? retrySlot.label : null) : null;
  // What an action does is said only beside its button.
  if (setup && (confirm || inFlight === 'remove' || inFlight === 'useNewHost')) {
    const { offer: _offer, node: _node, lookAgain: _lookAgain, ...rest } = setup;
    setup = rest;
  }
  const button = (id: RemoteHostButtonId, label: string, primary = false, enabled = true): RemoteHostButton => ({ id, label, enabled, primary });
  let buttons: RemoteHostButton[];
  if (confirm?.intent.kind === 'remove') {
    // Removing alone works during any run; an uninstall would be refused while another action runs.
    buttons = [button('confirmRemove', HOST_CONTROLS.removeHost, true, !(confirm.uninstall?.checked && setup?.uninstallBlocked)), button('cancel', HOST_CONTROLS.cancel)];
  } else if (confirm?.intent.kind === 'useNewHost') {
    buttons = [button('confirmUseNewHost', HOST_CONTROLS.useNewHost, true), button('cancel', HOST_CONTROLS.cancel), ...(actions.includes('remove') ? [button('remove', HOST_CONTROLS.remove)] : [])];
  } else {
    buttons = [
      ...(setup?.offer ? [button(setup.offer.action, setup.offer.label, true, !setup.running)] : []),
      ...(actions.includes('useNewHost') ? [button('useNewHost', HOST_CONTROLS.useNewHost, true)] : []),
      // The Retry slot keeps its place while reconnecting; disabled with what is happening during an attempt.
      ...(retrySlot ? [button('retry', retrySlot.label, false, retrySlot.enabled)] : []),
      ...(setup?.lookAgain ? [button('lookAgain', HOST_CONTROLS.lookAgain, false, !setup.running)] : []),
      ...(actions.includes('remove') ? [button('remove', HOST_CONTROLS.remove)] : []),
    ];
  }
  // Main publishes causes; the card adds what to do with a control only when that control is among the buttons just
  // decided (route, call in flight, intent), and keeps what is done outside the app.
  const retryOnCard = buttons.some((b) => b.id === 'retry' && b.enabled);
  const removeOnCard = buttons.some((b) => b.id === 'remove' || b.id === 'confirmRemove');
  if (status.state === 'storeUnavailable' && (status as { message?: unknown }).message === STORE_IN_USE) {
    line = { ...line, text: `${STORE_IN_USE} ${retryOnCard ? 'Quit it, then retry.' : 'Quit it.'}` };
  }
  const shown: Pick<RemoteHostCardView, 'action' | 'hint' | 'detail' | 'outboxLine' | 'commands'> = { ...shownBase };
  if (stoppedBySync) {
    shown.action = stoppedBySync.words.more;
    shown.commands = stoppedBySync.why === 'offOnHost' ? [LINK_COMMAND] : [];
  }
  if (shown.action && retryOnCard && typeof code === 'string' && RETRY_AFTER_FIX.has(code)) shown.action = `${shown.action} Then retry.`;
  if (shown.hint && !removeOnCard) delete shown.hint;
  // Nimbalyst starts a host it installed: what the setup run says of that replaces the route's "start it on that machine".
  if (setup?.startsItself ?? (code === 'hostNotRunning' && !!route.installed)) {
    delete shown.action;
    shown.commands = [];
    if (retryOnCard && setup && !setup.outcome && !setup.running) shown.action = `"${retryLabel}" starts it.`;
  }
  // While the machine is being changed, what to do about the failure from before is not to be done now.
  if (setup?.progress && setup.running && !setup.looking) {
    for (const key of ['action', 'hint', 'detail'] as const) delete shown[key];
    shown.commands = [];
  }
  // A host this version cannot reach could not be asked for the folder; one being removed or switched, or a question on the card, comes first.
  const foldersOffered = (route.sshAlias !== null || !!route.sync?.keyId) && !confirm && inFlight !== 'remove' && inFlight !== 'useNewHost';
  const folderCall = inFlight === 'addFolder' || inFlight === 'removeFolder';
  const folders = route.folders.map((folder): RemoteHostFolderRow => {
    const [count, state] = [countText(counts[folder.folderId]), folderState(route, folder)];
    return {
      folderId: folder.folderId, path: folder.path, ...(count ? { count } : {}), ...(state ? { state } : {}),
      remove: foldersOffered ? { label: HOST_CONTROLS.removeFolder, enabled: !folderCall } : null,
    };
  });
  const address = route.sshAlias === null && route.sync ? NO_SSH_ADDRESS : [route.sshAlias, route.folders.length === 1 ? route.folders[0].path : null].filter(Boolean).join(':');
  const addFolder = foldersOffered && !stoppedBySync ? { label: HOST_CONTROLS.addFolder, enabled: !folderCall } : null;
  return { ...shown, address, folders, addFolder, line, actions, retryLabel, retrySlot, busy, ...(confirm ? { confirm } : {}), ...(setup ? { setup } : {}), ...(setup && code === 'commandNotFound' ? { adviceLast: true as const } : {}), buttons };
}

// ---------------------------------------------------------------------------
// Page notices: what a removal kept, after its card is gone
// ---------------------------------------------------------------------------

/** At most this many notices stand at once; past it the oldest goes. */
export const REMOTE_HOST_NOTICES_KEPT = 10;

export type RemoteHostNoticeTone = 'muted' | 'problem';

export interface RemoteHostNotice {
  id: number;
  text: string;
  tone: RemoteHostNoticeTone;
}

let noticeIds = 0;

/** Newest first. Each stays until dismissed or the page is left; only the oldest go past the bound. */
export function pushRemoteHostNotice(notices: readonly RemoteHostNotice[], text: string, tone: RemoteHostNoticeTone = 'muted'): RemoteHostNotice[] {
  return [{ id: ++noticeIds, text, tone }, ...notices].slice(0, REMOTE_HOST_NOTICES_KEPT);
}

export function dismissRemoteHostNotice(notices: readonly RemoteHostNotice[], id: number): RemoteHostNotice[] {
  return notices.filter((notice) => notice.id !== id);
}

/** What the page says once a host is removed (`remote-hosts:remove`'s answer). */
export function removedNoticeText(label: string, result: Omit<Extract<HostRemovalReply, { removed: true }>, 'removed'>, uninstalledFrom?: string): string {
  const parts = [`Removed ${label}.`];
  if (uninstalledFrom !== undefined) parts.push(`The host was uninstalled from ${uninstalledFrom}; its config, sessions and transcripts stay on that machine.`);
  const n = result.keptUnconfirmed;
  if (n > 0) parts.push(`${requests(n)} it had not confirmed ${n === 1 ? 'was' : 'were'} kept on this computer.`);
  const r = result.keptRecovered;
  if (r > 0) parts.push(`${r} recovered ${r === 1 ? 'copy' : 'copies'} of damaged saved state ${r === 1 ? 'was' : 'were'} kept on this computer.`);
  if (result.listUnconfirmed) parts.push(HOST_LIST_UNCONFIRMED);
  return parts.join(' ');
}

/** A removal that failed (the same channel's other answer). What became of the saved requests comes before the cause, which may be anything. */
export function removalFailedNoticeText(label: string, { setAside, cause }: Extract<HostRemovalReply, { removed: false }>): string {
  const were = setAside === 1 ? 'was' : 'were';
  const saved = setAside === null
    ? ' This computer could not tell whether the requests saved for it were set aside.'
    : setAside > 0 ? ` ${requests(setAside)} it had not confirmed ${were} set aside on this computer and ${were} no longer waiting to be sent.` : '';
  return `${ATTEMPTED.remove(label)} failed.${saved}${whyFailed(cause)}`;
}

// What an action did, as history. Every notice names the route and says
// what happened, in the past tense. It makes no claim about what the route
// reaches or uses now (the card says that), points at no control, names no
// host id, and never says a request the host had not confirmed never reached
// that host.

/** A switch to the host the route had reached (`remote-hosts:confirm-replaced-host` answered ok). */
export function switchedNoticeText(label: string, hostName: string | undefined, keptUnconfirmed: number | null): string {
  const to = hostName && hostName !== label ? `the host that called itself ${hostName}` : 'the host it had reached';
  const n = keptUnconfirmed;
  const kept = n === null
    ? 'Any requests the earlier host had not confirmed were kept on this computer and were not sent to that host.'
    : n > 0
      ? `${requests(n)} the earlier host had not confirmed ${n === 1 ? 'was' : 'were'} kept on this computer and ${n === 1 ? 'was' : 'were'} not sent to that host.`
      : 'The earlier host had confirmed every request.';
  return `Switched ${label} to ${to}. ${kept}`;
}

/** A switch main refused: by the time it arrived, the route had moved on. Main's own (present-tense) words are not shown. */
export function switchRefusedNoticeText(label: string, reason: 'notReplaced' | 'differentHost'): string {
  return reason === 'differentHost'
    ? `Did not switch ${label}: by then it had reached another host than the one you confirmed.`
    : `Did not switch ${label}: by then it was no longer waiting on a different host.`;
}

/** A folder no longer shown. */
export function folderRemovedNoticeText(label: string, path: string): string {
  return `Removed the folder ${path} of ${label} from this list. Its files and sessions were left on ${label}.`;
}

/** A removal that was asked to uninstall first, where that did not work. Why is on the card, except for one that did not begin. */
export function notRemovedNoticeText(label: string, reply: { uninstall: 'notStarted' | 'failed' | 'uncertain'; message: string }): string {
  switch (reply.uninstall) {
    case 'notStarted': return `Did not remove ${label}, because the uninstall did not begin: ${reply.message}`;
    case 'failed': return `Did not remove ${label}, because uninstalling its host failed: ${reply.message}`;
    case 'uncertain': return `Did not remove ${label}, because Nimbalyst does not know how uninstalling its host ended.`;
  }
}

const ATTEMPTED: Record<RemoteHostInFlight, (label: string) => string> = {
  retry: (label) => `Retrying ${label}`,
  remove: (label) => `Removing ${label}`,
  useNewHost: (label) => `Switching ${label} to the new host`,
  addFolder: (label) => `Adding a folder on ${label}`,
  removeFolder: (label) => `Removing a folder from ${label}`,
};

/** An action whose call threw: what was attempted, and main's reason. */
export function actionFailedNoticeText(kind: RemoteHostInFlight, label: string, reason: string): string {
  return `${ATTEMPTED[kind](label)} failed.${whyFailed(reason)}`;
}
