// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { type RemoteHostButtonId, commandsIn, dismissRemoteHostNotice, pushRemoteHostNotice, REMOTE_HOST_NOTICES_KEPT, removalFailedNoticeText, removeConfirmText, remoteHostCardView, removedNoticeText, switchedNoticeText, switchRefusedNoticeText, actionFailedNoticeText, folderRemovedNoticeText, useNewHostConfirmText, type RemoteHostAction, type RemoteHostInFlight, type RemoteHostIntent, type RemoteHostNotice } from '../remoteHostCardView';
import { hostDevicesSection, hostJoinSection, hostLinkSection, hostRequestBoxes, hostSyncConfirm, hostWayRows, left } from '../remoteHostSyncView';
import type { HostDevicesView, HostJoinView, HostLinkView, HostSyncView, HostWays } from '../../../../../shared/remoteHostSync';
import type { HostRouteFolder, HostRouteView } from '../../../AgenticCoding/hostGroupView';
import { retryActs } from '../../../../../main/services/remoteHosts/retryActs';
import { laterPromises } from '../../../UnifiedAI/__tests__/cardWords';
import { HOST_LIST_NEWER, HOST_LIST_UNCONFIRMED, HOST_LIST_UNREAD, reasonGiven, hostNotReachableHere, STORE_IN_USE, storeOpenFailed } from '../../../../../shared/remoteHostSentences';
import { bridgeFailure, classifySshExit, connectCancelledFailure, connectGivenUpFailure, noResponseFailure, sshMissing, validateSshAlias, type SshExitFacts } from '@nimbalyst/runtime/sync/hostSession/sshTransport';
import { connectTimeoutMessage, hostIncompatibleMessage } from '@nimbalyst/runtime/sync/hostSession/hostClient';
import { HostStoreNewerFormatError } from '@nimbalyst/runtime/sync/hostSession/fileHostClientStore';
import { openClientLinePipe, type ByteDuplex, type ClientFramingFailure, type HostRouteFailure } from '@nimbalyst/runtime/sync/hostSession/pipe';

/**
 * Every host state the page can be shown, by failure code and by what this
 * window has in flight, against an oracle written from main's code (not from
 * the view model): which of the page's actions main acts on in that state.
 *
 * - Retry (`HostConnections.retry`): starts a route with no client
 *   (`stopped`), reopens a store that could not be opened
 *   (`storeUnavailable`), registers the folder on a ready route that has none
 *   and is not registering it, and otherwise calls `client.retry()`, which
 *   acts on `unreachable` and on `connecting` while `waiting`, and nowhere
 *   else.
 * - Use the new host (`confirmReplacedHost`): only in `replacedHost`.
 * - Remove: always.
 */

/**
 * The failures a route can publish, built by the transport's and the
 * client's own functions (never retyped), so every sentence checked here is
 * one main can publish.
 */
const ALIAS = 'devbox';
const exit = (facts: Partial<SshExitFacts>) => classifySshExit({ alias: ALIAS, remoteCommand: "'nimbalyst-node' 'bridge'", exitCode: 255, signal: null, stderr: '', stdout: '', sawBridge: false, established: false, local: false, ...facts });
const invalidAlias = (() => { try { validateSshAlias('-oProxyCommand=x'); } catch (error) { return (error as { failure: HostRouteFailure }).failure; } throw new Error('expected a refusal'); })();
const ROUTE_FAILURES: HostRouteFailure[] = [
  exit({ stderr: 'ssh: Could not resolve hostname devbox: nodename nor servname provided, or not known' }),
  exit({ stderr: 'ssh: connect to host devbox port 22: Connection refused' }),
  noResponseFailure(ALIAS, 15_000),
  exit({ stderr: '' }),
  bridgeFailure(ALIAS, 'hostNotRunning', 'no host is running'),
  exit({ established: true, exitCode: 0 }),
  connectCancelledFailure(),
  connectGivenUpFailure(),
  sshMissing(undefined),
  invalidAlias,
  exit({ stderr: 'devbox: Permission denied (publickey).' }),
  exit({ stderr: '@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@' }),
  exit({ stderr: 'Host key verification failed.' }),
  exit({ stderr: '/Users/me/.ssh/config: line 3: Bad configuration option: frobnicate' }),
  exit({ exitCode: 127, stderr: 'bash: nimbalyst-node: command not found' }),
  bridgeFailure(ALIAS, 'hostNotOwned', '/home/me/.nimbalyst-node is not private'),
];
/**
 * What the framing code reports when ssh printed a banner and the bridge never
 * answered before the preamble deadline, while ssh was still running: the
 * transport has no ssh exit to diagnose, so the client publishes this as it is
 * (its message, no action).
 */
const NO_MARKER: ClientFramingFailure = await (async () => {
  const timer: { fire?: () => void } = {};
  const data: { push?: (bytes: Uint8Array) => void } = {};
  const duplex: ByteDuplex = { write: () => {}, bufferedBytes: () => 0, onData: (cb) => { data.push = cb; }, onEnd: () => {}, end: () => {} };
  const opened = openClientLinePipe(duplex, { routeName: ALIAS, setTimer: (cb) => { timer.fire = cb; return 1; }, clearTimer: () => {} });
  data.push!(new TextEncoder().encode('Welcome to devbox. Last login: yesterday\n'));
  timer.fire!();
  try { await opened; } catch (error) {
    if ((error as { name?: string }).name === 'HostFramingError') return (error as { failure: ClientFramingFailure }).failure;
    throw error;
  }
  throw new Error('expected the framing code to refuse');
})();

/** The client's own failures, which carry no action. */
const BARE_FAILURES: Array<{ code: string; message: string }> = [
  { code: 'connectTimeout', message: connectTimeoutMessage() },
  { code: 'connectFailed', message: 'spawn ssh EACCES' },
  { code: 'storeUnreadable', message: 'EIO: i/o error.' },
];
const INCOMPATIBLE: Array<{ action: 'updateHost' | 'updateClient'; message: string }> = [
  { action: 'updateHost', message: exit({ stdout: 'unknown argument: bridge' }).message },
  { action: 'updateHost', message: hostIncompatibleMessage('updateHost', ALIAS) },
  { action: 'updateClient', message: hostIncompatibleMessage('updateClient', ALIAS) },
];
/** Main's own store sentences: in use, unreadable, and saved by a newer Nimbalyst (the store's own words for that). */
const STORE_SENTENCES = [STORE_IN_USE, storeOpenFailed('EACCES: permission denied'), storeOpenFailed(new HostStoreNewerFormatError('/x', 2, undefined).message)];

const IN_FLIGHT: Array<RemoteHostInFlight | null> = [null, 'retry', 'remove', 'useNewHost', 'addFolder', 'removeFolder'];
/** A confirmation this window opened (a local intent), as it may stand when another window's change arrives. */
const INTENTS: Array<RemoteHostIntent | null> = [null, { kind: 'remove' }, { kind: 'useNewHost', hostId: 'h2' }, { kind: 'useNewHost', hostId: 'h_other' }];

/** A route as main publishes it: `retryActs` is main's own rule, applied to the same facts. */
const FOLDER: HostRouteFolder = { folderId: 'rh_1', path: '/srv/app', projectId: 'prj_1', registering: false };
function route(status: HostRouteView['status'], { folder, ...extra }: Partial<HostRouteView> & { folder?: Partial<HostRouteFolder> } = {}): HostRouteView {
  const r: HostRouteView = { routeId: 'rh_1', label: 'devbox', sshAlias: 'devbox', folders: [{ ...FOLDER, ...folder }], status, outbox: 0, outboxPending: 0, outboxNoSession: 0, ...extra };
  return { ...r, retryActs: retryActs({ status: r.status, folders: r.folders }) };
}

/** Every state the generator produces, with a name for failures. */
function states(): Array<{ name: string; route: HostRouteView }> {
  const out: Array<{ name: string; route: HostRouteView }> = [];
  const failure = (f: HostRouteFailure) => ({ ...f, detail: f.detail ?? 'ssh: some output' });
  out.push({ name: 'ready', route: route({ state: 'ready', binding: {} }) });
  out.push({ name: 'ready, registering', route: route({ state: 'ready', binding: {} }, { folder: { projectId: null, registering: true } }) });
  out.push({ name: 'ready, folder refused', route: route({ state: 'ready', binding: {} }, { folder: { projectId: null, error: '/srv/app does not exist on this host.' } }) });
  out.push({ name: 'ready, no folder', route: route({ state: 'ready', binding: {} }, { folder: { projectId: null } }) });
  // A registration started after a refusal: main clears the error when it starts, but the card must not offer Retry even if both arrive.
  out.push({ name: 'ready, registering after a refusal', route: route({ state: 'ready', binding: {} }, { folder: { projectId: null, registering: true, error: 'Folder is absent.' } }) });
  // Several folders: open, one opening, one refused, one not asked for yet; and none at all.
  const second = (over: Partial<HostRouteFolder>) => ({ folders: [FOLDER, { ...FOLDER, folderId: 'fd_2', path: '/srv/docs', ...over }] });
  for (const [what, over] of [['open', {}], ['opening', { projectId: null, registering: true }], ['refused', { projectId: null, error: '/srv/docs is not a directory.' }], ['not open', { projectId: null }]] as const) out.push({ name: `ready, two folders, one ${what}`, route: route({ state: 'ready', binding: {} }, second(over)) });
  out.push({ name: 'ready, no folder shown', route: route({ state: 'ready', binding: {} }, { folders: [] }) });
  out.push({ name: 'no ssh transport', route: route({ state: 'incompatible', action: 'updateClient', message: hostNotReachableHere('devbox') }, { sshAlias: null }) });
  out.push({ name: 'ready, other host name', route: route({ state: 'ready', binding: {} }, { hostName: 'build-01' }) });
  out.push({ name: 'idle', route: route({ state: 'idle' }) });
  out.push({ name: 'stopped', route: route({ state: 'stopped' }) });
  out.push({ name: 'stopped after a removal that failed', route: route({ state: 'stopped', after: 'removalFailed' }) });
  out.push({ name: 'closed', route: route({ state: 'closed' }) });
  out.push({ name: 'replacedHost', route: route({ state: 'replacedHost', previousHostId: 'h1', hostId: 'h2' }) });
  for (const message of STORE_SENTENCES) out.push({ name: `storeUnavailable "${message}"`, route: route({ state: 'storeUnavailable', message }) });
  for (const inc of INCOMPATIBLE) out.push({ name: `incompatible ${inc.action} "${inc.message}"`, route: route({ state: 'incompatible', action: inc.action, message: inc.message }) });
  for (const waiting of [false, true]) {
    out.push({ name: `connecting, no failure, waiting=${waiting}`, route: route({ state: 'connecting', attempt: 1, ...(waiting ? { waiting: true } : {}) } as HostRouteView['status']) });
    for (const f of ROUTE_FAILURES.filter((x) => x.transient)) out.push({ name: `connecting ${f.code} waiting=${waiting}`, route: route({ state: 'connecting', attempt: 3, lastFailure: failure(f), ...(waiting ? { waiting: true } : {}) } as HostRouteView['status']) });
    for (const bare of BARE_FAILURES) out.push({ name: `connecting ${bare.code} waiting=${waiting}`, route: route({ state: 'connecting', attempt: 2, lastFailure: bare, ...(waiting ? { waiting: true } : {}) } as HostRouteView['status']) });
    out.push({ name: `connecting noMarker waiting=${waiting}`, route: route({ state: 'connecting', attempt: 2, lastFailure: NO_MARKER, ...(waiting ? { waiting: true } : {}) } as HostRouteView['status']) });
  }
  for (const f of ROUTE_FAILURES.filter((x) => !x.transient)) out.push({ name: `unreachable ${f.code}`, route: route({ state: 'unreachable', since: 1_000, lastFailure: failure(f) } as HostRouteView['status']) });
  for (const f of ROUTE_FAILURES.filter((x) => x.transient)) out.push({ name: `gave up ${f.code}`, route: route({ state: 'unreachable', since: 1_000, lastFailure: failure(f) } as HostRouteView['status']) });
  out.push({ name: 'gave up, no failure', route: route({ state: 'unreachable', since: 1_000 }) });
  out.push({ name: 'gave up noMarker', route: route({ state: 'unreachable', since: 1_000, lastFailure: NO_MARKER } as HostRouteView['status']) });
  out.push({ name: 'unreachable, outbox unknown', route: route({ state: 'unreachable', since: 1_000 }, { outbox: null, outboxPending: null }) });
  // Every state again with saved requests: all pending, some held for the person, none pending.
  const withOutbox: Array<{ name: string; route: HostRouteView }> = [];
  for (const { name, route: r } of out) {
    // [total, pending, of the rest belonging to no session]
    for (const [total, pending, noSession] of [[1, 1, 0], [2, 2, 0], [3, 1, 0], [2, 0, 0], [1, 0, 1], [3, 1, 1], [3, 0, 2]] as const) {
      // Main counts a pending request as idle only on a ready connection: it says there which it is not sending.
      for (const idle of r.status.state === 'ready' ? new Set([0, 1, pending]) : [0]) if (idle <= pending) {
        withOutbox.push({ name: `${name}, outbox ${total} (${pending} pending of which ${idle} idle, ${noSession} with no session)`, route: { ...r, outbox: total, outboxPending: pending, outboxNoSession: noSession, outboxIdle: idle } });
      }
    }
  }
  return [...out, ...withOutbox];
}

/**
 * Whether the client sends saved pending requests by itself in this state:
 * it sends them on the connection it has or is making (`ready`, `connecting`,
 * and `idle`, which is a started client about to attempt). Nothing else
 * sends: a route stopped until Retry, given up, incompatible, closed, whose
 * store cannot be opened, never started, or reaching a different host.
 */
function clientSendsByItself(r: HostRouteView): boolean {
  return r.status.state === 'ready' || r.status.state === 'connecting' || r.status.state === 'idle';
}

/** The oracle: what main does something for, in this state (see the header). */
function mainAccepts(r: HostRouteView): Set<RemoteHostAction> {
  const accepted = new Set<RemoteHostAction>(['remove']);
  const s = r.status;
  const waiting = s.state === 'connecting' && (s as { waiting?: unknown }).waiting === true;
  if (s.state === 'stopped' || s.state === 'storeUnavailable' || s.state === 'unreachable' || waiting) accepted.add('retry');
  if (s.state === 'ready' && r.folders.some((f) => !f.projectId && !f.registering)) accepted.add('retry');
  if (s.state === 'replacedHost') accepted.add('useNewHost');
  return accepted;
}

/** States main leaves by itself, without the person. */
function movesByItself(r: HostRouteView): boolean {
  const s = r.status;
  // A connecting route attempts again on its schedule, waiting or not.
  return s.state === 'idle' || s.state === 'connecting' || (s.state === 'ready' && r.folders.every((f) => !!f.projectId || f.registering));
}

/** Wording that says or implies a request did not reach the host; counts of unconfirmed requests cannot know that. */
const NEVER_SENT = /not yet sent|not been sent|never sent|never reached|could not have/;

function sendsByItselfState(r: HostRouteView): boolean {
  return r.status.state === 'ready' || r.status.state === 'connecting' || r.status.state === 'idle';
}

/**
 * Words that point at a control on the card, without regard to case, and the
 * buttons that are that control. Words about things outside the app (connect
 * as a user, remove an ssh-keygen entry) are not these.
 */
const CARD_CONTROLS: Array<{ words: RegExp; buttons: RemoteHostButtonId[] }> = [
  { words: /\bretry\b/i, buttons: ['retry'] },
  { words: /\bconnect\.(\s|$)|\bpress connect\b/i, buttons: ['retry'] },
  { words: /\buse the new host\b/i, buttons: ['useNewHost', 'confirmUseNewHost'] },
  { words: /\bremove (this|the) host\b/i, buttons: ['remove', 'confirmRemove'] },
  { words: /\bcancel\b/i, buttons: ['cancel'] },
];

describe('the Remote hosts card, by state, failure and action in flight', () => {
  const all = states();

  it('generates every failure code in the plan\'s table, each built by the code that publishes it', () => {
    // The samples classify as intended (a sample that fell through to another code would hide that code).
    expect(ROUTE_FAILURES.map((f) => f.code)).toEqual(['unknownHost', 'cannotConnect', 'noResponse', 'routeFailed', 'hostNotRunning', 'connectionDropped', 'routeFailed', 'routeFailed', 'sshMissing', 'invalidRoute', 'authRefused', 'hostKeyChanged', 'hostKeyUnknown', 'sshConfig', 'commandNotFound', 'hostNotOwned']);
    expect(exit({ stdout: 'unknown argument: bridge' })).toMatchObject({ code: 'bridgeUnsupported', incompatible: 'updateHost' });
    const codes = new Set(all.map((s) => (s.route.status as { lastFailure?: { code: string } }).lastFailure?.code).filter(Boolean));
    for (const f of ROUTE_FAILURES) expect(codes.has(f.code)).toBe(true);
    for (const bare of BARE_FAILURES) expect(codes.has(bare.code)).toBe(true);
    // The framing failure as the framing code builds it: no action of its own.
    expect(NO_MARKER).toMatchObject({ code: 'noMarker', message: expect.stringMatching(/^devbox did not answer as a Nimbalyst host \(no marker within \d+ ms\)\.$/) });
    expect('action' in NO_MARKER).toBe(false);
    expect(codes.has('noMarker')).toBe(true);
    // No sentence main or the transport publishes names a card control; the card adds those.
    const published = [...ROUTE_FAILURES.flatMap((f) => [f.message, f.action]), ...BARE_FAILURES.map((b) => b.message), NO_MARKER.message, ...INCOMPATIBLE.map((i) => i.message), ...STORE_SENTENCES];
    for (const text of published) for (const control of CARD_CONTROLS) expect(control.words.test(text), `"${text}"`).toBe(false);
  });

  for (const inFlight of IN_FLIGHT) {
    it(`offers only what main accepts, offers every exit main has, and says nothing untrue of its controls (in flight: ${inFlight ?? 'none'})`, () => {
      for (const { name, route: r } of all) for (const intent of INTENTS) {
        const view = remoteHostCardView(r, inFlight, intent);
        const accepted = mainAccepts(r);
        const where = `${name}, in flight ${inFlight}, intent ${JSON.stringify(intent)}`;
        // 0. Main's published rule agrees with the oracle written from main's code, in every generated state.
        expect(r.retryActs, `${where}: main's retryActs`).toBe(accepted.has('retry'));
        // 0a. A confirmation shows only for an action offered now, and "Use the new host" only for the very host it was
        // opened for; any other intent renders as none.
        const shownHost = r.status.state === 'replacedHost' ? (r.status as { hostId: string }).hostId : null;
        const stands = !!intent && view.actions.includes(intent.kind) && (intent.kind === 'remove' || intent.hostId === shownHost);
        if (stands) expect(view.confirm?.intent, where).toEqual(intent);
        else expect(view.confirm, where).toBeUndefined();
        if (intent?.kind === 'useNewHost' && intent.hostId !== shownHost && inFlight === null && r.status.state === 'replacedHost') {
          expect(view.buttons.map((b) => b.id), where).toEqual(['useNewHost', 'remove']);
        }
        // 0b. Every card keeps a way to remove the host, and Cancel while a confirmation is shown; nothing but a
        // removal or a switch already in flight takes them away.
        const ids = view.buttons.map((b) => b.id);
        if (inFlight !== 'remove' && inFlight !== 'useNewHost') expect(ids.includes('remove') || ids.includes('confirmRemove'), `${where}: no Remove`).toBe(true);
        if (view.confirm) expect(ids, where).toContain('cancel');
        if (!view.confirm) expect(ids, where).not.toContain('cancel');
        // 0c. Every enabled button is something main acts on now.
        for (const b of view.buttons.filter((x) => x.enabled)) {
          if (b.id === 'retry') expect(r.retryActs, `${where}: Retry offered`).toBe(true);
          if (b.id === 'useNewHost' || b.id === 'confirmUseNewHost') expect(accepted.has('useNewHost'), where).toBe(true);
        }
        // 1. Every offered action is one main acts on in this state.
        for (const action of view.actions) expect(accepted.has(action), `${where}: offers ${action}`).toBe(true);
        // 2. In flight: a removal or a switch offers nothing more; a retry is not offered twice.
        if (inFlight === 'remove' || inFlight === 'useNewHost') { expect(view.actions, where).toEqual([]); expect(view.busy, where).toBeTruthy(); }
        if (inFlight === 'retry') expect(view.actions.includes('retry'), where).toBe(false);
        // 3. Nothing in flight: every exit main has is offered, and Remove always is.
        if (inFlight === null) {
          expect(new Set(view.actions), where).toEqual(accepted);
          if (!view.confirm) expect(new Set(view.buttons.filter((b) => b.enabled).map((b) => b.id)), where).toEqual(accepted);
          expect(view.busy, where).toBeNull();
          // Every state has a way out: main leaves it by itself, or an action besides Remove is offered, or only the
          // person can change it outside Nimbalyst (an update, a quit) and Remove is offered.
          const outside = r.status.state === 'incompatible' || r.status.state === 'closed';
          expect(movesByItself(r) || view.actions.some((a) => a !== 'remove') || (outside && view.actions.includes('remove')), `${where}: no exit`).toBe(true);
        }
        // 4. No sentence on the card points at a control that is not among its final buttons (enabled), whatever
        // the intent or the call in flight: main publishes causes, and the card adds an instruction only with its control.
        const enabled = new Set(view.buttons.filter((b) => b.enabled).map((b) => b.id));
        const sentences = [view.line.text, view.action, view.hint, view.outboxLine?.text, view.busy, view.confirm?.text].filter((t): t is string => !!t);
        for (const text of sentences) for (const control of CARD_CONTROLS) {
          if (control.words.test(text)) expect(control.buttons.some((b) => enabled.has(b)), `${where}: "${text}" points at a control not on the card`).toBe(true);
        }
        // 4c. Nothing said of the state promises what the state does not make true. The confirmation is not among these:
        // it says what a press would do, and is gone with the press.
        for (const text of [view.line.text, view.action, view.hint, view.outboxLine?.text, view.busy]) if (text) expect(laterPromises(text, r.status.state), where).toEqual([]);
        // 4a. Where an instruction helps, it is there when its control is: the store in use says to quit the other
        // one, and to retry when Retry is on the card.
        if (r.status.state === 'storeUnavailable' && (r.status as { message: string }).message === STORE_IN_USE) {
          expect(view.line.text, where).toBe(`${STORE_IN_USE} ${enabled.has('retry') ? 'Quit it, then retry.' : 'Quit it.'}`);
        }
        const code = (r.status as { lastFailure?: { code?: string } }).lastFailure?.code;
        if (r.status.state === 'unreachable' && (code === 'hostKeyUnknown' || code === 'sshMissing')) {
          expect(view.action?.endsWith(' Then retry.'), where).toBe(enabled.has('retry'));
        }
        // 4b. A running call is described by what it is: the route and the action, nothing read from the route now.
        if (view.busy !== null) expect(view.busy, where).toBe(`${{ remove: 'Removing', useNewHost: 'Switching', addFolder: 'Adding a folder on', removeFolder: 'Removing a folder from', retry: '' }[inFlight!]} ${r.label}…`);
        // 5. It says why: a failure's message is in the line, its action and detail are shown, and every command to copy is in the action.
        expect(view.line.text.length, where).toBeGreaterThan(0);
        expect(view.line.text, where).not.toMatch(/undefined|null|\[object/);
        const failure = (r.status as { lastFailure?: { message: string; action?: string; detail?: string } }).lastFailure;
        if (failure) {
          // The route's own sentence as it is; what an error or a saved file said only as a quoted past cause.
          if (failure.message === 'spawn ssh EACCES' || failure.message.startsWith('EIO')) expect(view.line.text, where).toContain(`The reason given was: “${failure.message}”`);
          else expect(view.line.text, where).toContain(failure.message);
          // The failure's action as published while the route is connecting, and at most the card's own instruction after
          // it. Once it gave up, what the route does by itself is not true any more and is not said.
          const action = r.status.state === 'connecting' ? failure.action : failure.action?.replace(/\s*Nimbalyst (?:keeps trying|reconnects and catches up by itself)\./, '');
          if (action) expect([action, `${action} Then retry.`], where).toContain(view.action);
          else expect(view.action, where).toBeUndefined();
          expect(view.detail, where).toBe(failure.detail);
          if (r.status.state !== 'connecting') expect(view.action ?? '', where).not.toMatch(/keeps trying|by itself/);
        }
        // 5a. No label of a button drawn here gets through in a quoted cause, where it could point at a button that is gone.
        for (const b of view.buttons.filter((x) => x.enabled)) expect(reasonGiven(`Press ${b.label} to go on.`), `${where}: ${b.label}`).toBe('');
        for (const command of view.commands) expect(view.action ?? '', where).toContain(`"${command}"`);
        // 6. "Waiting to be sent" only where the client will send it by itself, and only about pending requests it is
        // sending; one it is not sending on a ready connection is said to be not being sent, as the session's strip does.
        const pending = typeof r.outboxPending === 'number' ? r.outboxPending : 0;
        const idle = typeof r.outboxIdle === 'number' ? r.outboxIdle : 0;
        expect(/waiting to be sent/.test(view.outboxLine?.text ?? ''), `${where}: "${view.outboxLine?.text}"`).toBe(clientSendsByItself(r) && pending > idle);
        expect(/not being sent right now/.test(view.outboxLine?.text ?? ''), `${where}: "${view.outboxLine?.text}"`).toBe(clientSendsByItself(r) && idle > 0);
        // On a replaced host, saved requests are for the host reached before and are said not to go to the new one.
        if (r.status.state === 'replacedHost' && typeof r.outbox === 'number' && r.outbox > 0) {
          expect(view.outboxLine?.text, where).toMatch(/reached before/);
          expect(view.outboxLine?.text, where).toMatch(/not sent to the host it reaches now/);
        }
        // Every saved request is accounted for in the line.
        if (typeof r.outbox === 'number' && r.outbox > 0) expect(view.outboxLine, where).toBeDefined();
        // 7. The Retry slot: enabled exactly when Retry is offered; while reconnecting it stays (disabled during an attempt).
        if (view.retrySlot?.enabled) expect(view.actions.includes('retry'), where).toBe(true);
        if (view.actions.includes('retry')) expect(view.retrySlot, where).toEqual({ label: view.retryLabel, enabled: true });
        if ((r.status.state === 'connecting' || r.status.state === 'idle') && inFlight !== 'remove' && inFlight !== 'useNewHost') expect(view.retrySlot, where).not.toBeNull();
        // 8. A page hint names only controls that are on the page: Remove only when offered.
        if (view.hint && /\bremove\b/i.test(view.hint)) expect(view.actions.includes('remove'), `${where}: hint names Remove`).toBe(true);
        for (const [i, f] of r.folders.entries()) if (r.status.state === 'ready' && f.error && !f.registering) expect((r.folders.length === 1 ? view.line : view.folders[i].state)?.text, where).toContain(`devbox said: “${f.error}”`);
        if (r.outbox === null) expect(view.outboxLine?.tone, where).toBe('problem');
        if (typeof r.outbox === 'number' && r.outbox > 0) expect(view.outboxLine?.text, where).toContain(String(r.outbox));
        // 9. A sentence points at a session only for saved requests main says belong to one; the others, new
        // sessions the host has not made, are where they are listed.
        const noSession = typeof r.outboxNoSession === 'number' ? r.outboxNoSession : 0;
        const withSession = (typeof r.outbox === 'number' ? r.outbox : 0) - pending - noSession;
        const text = view.outboxLine?.text ?? '';
        if (sendsByItselfState(r)) {
          expect(/in (its|their) sessions?/.test(text), `${where}: "${text}"`).toBe(withSession > 0);
          expect(/listed under devbox in the session list/.test(text), `${where}: "${text}"`).toBe(noSession > 0 && r.folders.length > 0);
        } else {
          expect(text, where).not.toMatch(/in (its|their) sessions?/);
        }
        // 10. Nothing said of a removal or a switch claims a request was never sent.
        if (view.confirm) expect(view.confirm.text, where).not.toMatch(NEVER_SENT);
      }
    });
  }

  it('says how to give the host command\'s full path on this page when the command was not found', () => {
    const r = route({ state: 'unreachable', since: 1, lastFailure: { code: 'commandNotFound', message: 'devbox has no command nimbalyst-node on the PATH ssh commands get.', action: ROUTE_FAILURES.find((f) => f.code === 'commandNotFound')!.action, transient: false } } as HostRouteView['status']);
    const view = remoteHostCardView(r, null);
    expect(view.hint).toMatch(/remove this host and add it again with the full path in Host command, under Advanced/);
    expect(view.actions).toContain('remove');
    // Not for other failures.
    expect(remoteHostCardView(route({ state: 'unreachable', since: 1, lastFailure: { code: 'authRefused', message: 'x', action: 'y', transient: false } } as HostRouteView['status']), null).hint).toBeUndefined();
  });

  it('the Remove confirmation counts what the route holds now as requests the host had not confirmed, and says requests kept for an earlier host stay too', () => {
    const r = route({ state: 'ready', binding: {} });
    expect(removeConfirmText({ ...r, outbox: 0, earlierHostsUnsent: false })).not.toMatch(/confirmed|reached before/);
    expect(removeConfirmText({ ...r, outbox: 1 })).toMatch(/1 request devbox had not confirmed stays saved on this computer\. Nimbalyst does not send it after the removal; it may already have reached devbox\./);
    expect(removeConfirmText({ ...r, outbox: null })).toMatch(/Any requests devbox had not confirmed stay saved on this computer/);
    // Live check: the current outbox was empty, the host this route reached before still held a request.
    // "too" only when something of the current host is kept as well.
    expect(removeConfirmText({ ...r, outbox: 0, earlierHostsUnsent: true })).toMatch(/Requests a host devbox reached before had not confirmed stay saved on this computer\.$/);
    expect(removeConfirmText({ ...r, outbox: 1, earlierHostsUnsent: true })).toMatch(/Requests a host devbox reached before had not confirmed stay saved on this computer too\.$/);
    expect(removeConfirmText({ ...r, outbox: null, earlierHostsUnsent: true })).toMatch(/stay saved on this computer too\.$/);
    for (const outbox of [0, 1, 3, null]) for (const earlierHostsUnsent of [false, true]) expect(removeConfirmText({ ...r, outbox, earlierHostsUnsent })).not.toMatch(NEVER_SENT);
  });

  it('the replaced-host confirmation and its result name the host shown and word what stays as requests the old host had not confirmed', () => {
    const r = route({ state: 'replacedHost', previousHostId: 'h1', hostId: 'host_9f2', hostName: 'build-01' } as HostRouteView['status']);
    // The name the host gives itself, never the opaque id; no clause at all when it gives none.
    expect(useNewHostConfirmText(r)).toMatch(/^Use the host devbox reaches now \(it calls itself build-01\)\?/);
    expect(useNewHostConfirmText(r)).not.toMatch(/host_9f2/);
    const unnamed = route({ state: 'replacedHost', previousHostId: 'h1', hostId: 'host_9f2' });
    expect(useNewHostConfirmText(unnamed)).toMatch(/^Use the host devbox reaches now\? /);
    expect(useNewHostConfirmText(unnamed)).not.toMatch(/host_9f2|calls itself/);
    expect(useNewHostConfirmText(r)).toMatch(/requests the old host had not confirmed stay saved on this computer and are not sent to the new one/);
    expect(useNewHostConfirmText(r)).not.toMatch(NEVER_SENT);
  });

  /**
   * Every notice, over each formatter's whole input domain. A notice is
   * history: it names the route, says what happened in the past tense, makes
   * no claim about what the route reaches or uses now, points at no control,
   * names no host id, and never says an unconfirmed request was not sent.
   * "Own words" are the notice without the reason main gave, which is
   * checked by main's own tests.
   */
  it('every page notice names the route, is past tense, claims nothing about now, points at no control and names no host id', () => {
    const PRESENT_STATE = /\b(now using|now reaches|reaches now|does not reach|is connected|is not connected|uses now|is waiting)\b/i;
    const CONTROL = /\b(confirm again|retry|remove the host again|try again|press|click|use the new host)\b/i;
    const PAST_LEAD = /^(Removed|Switched|Did not switch|Retrying \S+ failed|Removing \S+ failed|Adding a folder on \S+ failed|Removing a folder from \S+ failed|Switching \S+ to the new host failed)\b/;
    const REASON = 'REASON_FROM_MAIN.';
    const labels = ['devbox', 'build-01'];
    const notices: Array<{ text: string; own: string; label: string }> = [];
    for (const label of labels) {
      for (const keptUnconfirmed of [0, 1, 2]) for (const keptRecovered of [0, 1, 2]) {
        const text = removedNoticeText(label, { keptUnconfirmed, keptRecovered });
        notices.push({ text, own: text, label });
      }
      for (const hostName of [undefined, '', 'build-b', label]) for (const kept of [0, 1, 2, null]) {
        const text = switchedNoticeText(label, hostName, kept);
        notices.push({ text, own: text, label });
        if (hostName === 'build-b') expect(text, text).toContain('build-b');
      }
      const gone = folderRemovedNoticeText(label, '/srv/docs');
      notices.push({ text: gone, own: gone, label });
      for (const reason of ['notReplaced', 'differentHost'] as const) {
        const text = switchRefusedNoticeText(label, reason);
        notices.push({ text, own: text, label });
      }
      for (const kind of ['retry', 'remove', 'useNewHost', 'addFolder', 'removeFolder'] as const) {
        const text = actionFailedNoticeText(kind, label, REASON);
        // Main's reason is a quoted past cause, and left out when it names a control or there is none.
        expect(text, text).toContain(`The reason given was: “${REASON}”`);
        notices.push({ text, own: text.replace(REASON, ''), label });
        for (const reason of ['Press Retry, then Remove host.', '']) expect(actionFailedNoticeText(kind, label, reason)).toBe(text.replace(` The reason given was: “${REASON}”`, ''));
      }
    }
    for (const { text, own, label } of notices) {
      expect(text, text).toContain(label);
      expect(own, text).toMatch(PAST_LEAD);
      expect(own, text).not.toMatch(PRESENT_STATE);
      expect(own, text).not.toMatch(CONTROL);
      expect(own, text).not.toMatch(/\bhost[_-][0-9a-f]|\bh[0-9]\b/i);
      expect(text, text).not.toMatch(NEVER_SENT);
      expect(laterPromises(text, null), text).toEqual([]);
      // A notice is history: what is kept, and what the host is called, may be something else by now.
      if (/^(?:Removed|Switched)/.test(text)) expect(own, text).not.toMatch(/\b(?:is|are|calls|does)\b/);
      expect(text, text).not.toMatch(/undefined|null|\[object/);
    }
    // The exact sentences.
    expect(switchedNoticeText('devbox', 'build-b', 2)).toMatch(/called itself build-b\. 2 requests .* were kept on this computer and were not sent to that host\.$/);
    expect(switchedNoticeText('devbox', undefined, 0)).toBe('Switched devbox to the host it had reached. The earlier host had confirmed every request.');
    expect(switchedNoticeText('devbox', 'build-b', null)).toMatch(/Any requests .* were kept/);
    expect(switchRefusedNoticeText('devbox', 'differentHost')).toBe('Did not switch devbox: by then it had reached another host than the one you confirmed.');
    expect(switchRefusedNoticeText('devbox', 'notReplaced')).toBe('Did not switch devbox: by then it was no longer waiting on a different host.');
  });

  it('after a removal that failed, says so and promises no connection by itself, with Connect to go on', () => {
    const view = remoteHostCardView(route({ state: 'stopped', after: 'removalFailed' }), null);
    expect(view.line).toMatchObject({ text: expect.stringMatching(/did not finish/), tone: 'problem' });
    expect(view.line.text).not.toMatch(/It connects|by itself|trying/);
    expect(view.buttons.map((b) => b.label)).toEqual(['Connect', 'Remove']);
    expect(remoteHostCardView(route({ state: 'stopped' }), null).line.text).toMatch(/It connects when its sessions are listed/);
  });

  it('says a problem of one folder on that folder\'s row, and offers to add or remove one only where nothing else is asked or running on the card', () => {
    const docs: HostRouteFolder = { folderId: 'fd_2', path: '/srv/docs', projectId: null, registering: false, error: '/srv/docs is not a directory.' };
    const both = route({ state: 'ready', binding: {} }, { folders: [FOLDER, docs] });
    expect(remoteHostCardView(both, null).folders.map((f) => [f.folderId, f.state?.tone ?? null])).toEqual([['rh_1', null], ['fd_2', 'problem']]);
    const offered = (inFlight: RemoteHostInFlight | null, intent: RemoteHostIntent | null = null, r = both) => { const v = remoteHostCardView(r, inFlight, intent); return [v.addFolder?.enabled ?? null, ...v.folders.map((f) => f.remove?.enabled ?? null)]; };
    expect(offered(null)).toEqual([true, true, true]);
    expect(offered('retry')).toEqual([true, true, true]);
    for (const kind of ['addFolder', 'removeFolder'] as const) expect(offered(kind)).toEqual([false, false, false]);
    for (const kind of ['remove', 'useNewHost'] as const) expect(offered(kind)).toEqual([null, null, null]);
    expect(offered(null, { kind: 'remove' })).toEqual([null, null, null]);
    expect(offered(null, null, { ...both, sshAlias: null })).toEqual([null, null, null]);
    for (const text of [folderRemovedNoticeText('devbox', '/srv/docs'), actionFailedNoticeText('addFolder', 'devbox', 'x'), actionFailedNoticeText('removeFolder', 'devbox', 'x')]) expect(laterPromises(text, null)).toEqual([]);
  });

  it('a host with no folder can be connected and given one, and is not said to connect by a list it does not have', () => {
    const none = remoteHostCardView(route({ state: 'stopped' }, { folders: [], retryActs: true }), null);
    expect(none.line.text).not.toMatch(/when its sessions are listed/);
    expect(none.buttons.map((b) => b.id)).toEqual(['retry', 'remove']);
    expect(none.addFolder?.enabled).toBe(true);
  });

  const CAUSES = { long: `EIO: i/o error, rename '/${'a'.repeat(400)}'`, reserved: 'EACCES: permission denied, open /Users/me/Settings/remote hosts', none: undefined };

  it('a removal that failed says what it had set aside whatever the cause is like, and nothing of the kind when it had set nothing aside', () => {
    for (const cause of [...Object.values(CAUSES), HOST_LIST_UNREAD, HOST_LIST_NEWER]) {
      const [none, one, two, unknown] = [0, 1, 2, null].map((setAside) => removalFailedNoticeText('devbox', { removed: false, setAside, ...(cause ? { cause } : {}) }));
      expect(none).not.toMatch(/set aside/);
      expect(one).toMatch(/1 request it had not confirmed was set aside on this computer and was no longer waiting to be sent\./);
      expect(two).toMatch(/2 requests it had not confirmed were set aside on this computer and were no longer waiting to be sent\./);
      expect(unknown).toMatch(/could not tell whether the requests/);
      for (const text of [none, one, two, unknown]) {
        expect(text).toMatch(/^Removing devbox failed\./);
        expect(laterPromises(text, null)).toEqual([]);
        expect(text).not.toMatch(NEVER_SENT);
        if (cause === HOST_LIST_UNREAD || cause === HOST_LIST_NEWER) expect(text.endsWith(` ${cause}`)).toBe(true);
      }
    }
  });

  it('a removal whose list could not be read back says so beside what was kept', () => {
    const text = removedNoticeText('devbox', { keptUnconfirmed: 2, keptRecovered: 0, listUnconfirmed: true });
    expect(text).toMatch(/^Removed devbox\. 2 requests .* were kept on this computer\./);
    expect(text.endsWith(` ${HOST_LIST_UNCONFIRMED}`)).toBe(true);
    expect(laterPromises(text, null)).toEqual([]);
  });

  it('the app\'s own reasons for a failed change are said as they are, not dropped or quoted; a cause inside one is quoted once', () => {
    for (const kind of ['retry', 'useNewHost', 'addFolder', 'removeFolder'] as const) for (const own of [HOST_LIST_UNREAD, HOST_LIST_NEWER, HOST_LIST_UNCONFIRMED]) {
      expect(actionFailedNoticeText(kind, 'devbox', own).endsWith(` failed. ${own}`), `${kind}: ${own}`).toBe(true);
    }
    expect(actionFailedNoticeText('retry', 'devbox', storeOpenFailed('EIO: i/o error, read'))).toBe('Retrying devbox failed. This host\'s saved state could not be opened. The reason given was: “EIO: i/o error, read”');
    // Text that only begins like one of them is still a quote, or nothing.
    expect(actionFailedNoticeText('retry', 'devbox', `${storeOpenFailed('')} Press Retry.`)).not.toMatch(/Press/);
    expect(actionFailedNoticeText('removeFolder', 'devbox', `${HOST_LIST_UNREAD} Press Retry.`)).toBe('Removing a folder from devbox failed.');
  });

  it('of saved requests for a new session, only a refused one is said to be refused, none is said not to have been made, and nothing is promised about sending', () => {
    const line = (states: Array<'needsUser' | 'notConfirmed' | 'refused'> | null, outbox = states?.length ?? 1, outboxPending = 0) => remoteHostCardView(route({ state: 'ready', binding: {} }, {
      outbox, outboxPending, outboxNoSession: states?.length ?? 1,
      pendingCreates: states && states.map((state, i) => ({ id: `c${i}`, folderId: 'rh_1', provider: 'claude-code', createdAt: 1, state, active: false })),
    }), null).outboxLine!.text;
    for (const state of ['needsUser', 'notConfirmed'] as const) {
      expect(line([state])).toMatch(/devbox had not confirmed when last asked/);
      expect(line([state])).not.toMatch(/refused/);
    }
    expect(line(['refused'])).toMatch(/devbox refused/);
    expect(line(['refused'])).not.toMatch(/confirmed/);
    const mixed = line(['refused', 'needsUser', 'needsUser'], 5, 1);
    expect(mixed).toMatch(/1 for a new session devbox refused/);
    expect(mixed).toMatch(/2 for new sessions devbox had not confirmed when last asked/);
    // What they are cannot be read: neither is claimed.
    expect(line(null)).not.toMatch(/refused|confirmed/);
    for (const text of [line(['needsUser']), line(['refused']), mixed, line(null)]) {
      expect(text).toMatch(/listed under devbox in the session list/);
      expect(text).not.toMatch(/has not made|by itself/);
    }
  });

  it('finds the terminal commands a failure names, for the failures that need the person at a terminal', () => {
    expect(commandsIn(ROUTE_FAILURES.find((f) => f.code === 'hostKeyChanged')!.action)).toEqual(['ssh-keygen -R <hostname>', 'ssh devbox']);
    expect(commandsIn(ROUTE_FAILURES.find((f) => f.code === 'hostKeyUnknown')!.action)).toEqual(['ssh devbox']);
    expect(commandsIn(ROUTE_FAILURES.find((f) => f.code === 'authRefused')!.action)).toEqual(['ssh devbox']);
    expect(commandsIn(sshMissing(undefined).action)).toEqual([]);
  });

  it('notices after removals stand together until dismissed, newest first, and only the oldest go past the bound (live check, 2026-12-22)', () => {
    let notices: RemoteHostNotice[] = [];
    notices = pushRemoteHostNotice(notices, removedNoticeText('this-mac', { keptUnconfirmed: 1, keptRecovered: 0 }));
    notices = pushRemoteHostNotice(notices, removedNoticeText('missing-folder', { keptUnconfirmed: 0, keptRecovered: 0 }));
    notices = pushRemoteHostNotice(notices, removedNoticeText('bad-command', { keptUnconfirmed: 0, keptRecovered: 0 }), 'problem');
    expect(notices.map((n) => n.tone)).toEqual(['problem', 'muted', 'muted']);
    // The one that said something was kept is still there after two more removals.
    expect(notices.map((n) => n.text.split('.')[0])).toEqual(['Removed bad-command', 'Removed missing-folder', 'Removed this-mac']);
    expect(notices[2].text).toMatch(/1 request it had not confirmed was kept/);
    expect(new Set(notices.map((n) => n.id)).size).toBe(3);
    notices = dismissRemoteHostNotice(notices, notices[1].id);
    expect(notices.map((n) => n.text.split('.')[0])).toEqual(['Removed bad-command', 'Removed this-mac']);
    for (let i = 0; i < REMOTE_HOST_NOTICES_KEPT + 3; i++) notices = pushRemoteHostNotice(notices, `Removed h${i}.`);
    expect(notices).toHaveLength(REMOTE_HOST_NOTICES_KEPT);
    expect(notices[0].text).toBe(`Removed h${REMOTE_HOST_NOTICES_KEPT + 2}.`);
    expect(removedNoticeText('x', { keptUnconfirmed: 2, keptRecovered: 1 })).toMatch(/2 requests it had not confirmed were kept.* 1 recovered copy of damaged saved state was kept/);
    for (const n of [0, 1, 2]) expect(removedNoticeText('x', { keptUnconfirmed: n, keptRecovered: 0 })).not.toMatch(NEVER_SENT);
  });
});

describe('a host and Nimbalyst sync', () => {
  const NOW = Date.UTC(2026, 11, 24, 12);
  const sync = (state: HostSyncView['state'], more: Partial<HostSyncView> = {}): HostSyncView => ({ state, on: true, asksBeforeOff: false, devices: false, canAskToJoin: false, keyId: 'k1', ...more });
  const overSsh: HostWays = { inUse: 'ssh', ssh: { state: 'inUse' }, sync: { state: 'idle' } };
  const folder: HostRouteFolder = { folderId: 'f1', path: '/srv/app', projectId: 'p1', registering: false };
  const host = (more: Partial<HostRouteView>): HostRouteView => ({ routeId: 'rh_1', label: 'devbox', sshAlias: 'devbox', status: { state: 'ready' }, folders: [folder], ways: overSsh, sync: null, retryActs: false, ...more });
  const device = (name: string, more = {}) => ({ key: `key-${name}`, fingerprint: `fp-${name}`, name, kind: 'desktop' as const, addedAt: 1, how: 'ssh' as const, connected: false, thisComputer: false, ...more });
  const devices = (more: Partial<HostDevicesView> = {}): HostDevicesView => ({ routeId: 'rh_1', devices: [device('Mac', { thisComputer: true }), device('Laptop')], requests: [], code: null, asksBeforeRemoving: false, ...more });
  const buttons = (route: HostRouteView) => remoteHostCardView(route, null).buttons.map((b) => b.id);

  it('without a line about sync a card is what it was: nothing of ways, devices, codes or requests', () => {
    const route = host({});
    const { ways: _ways, sync: _sync, ...before } = route;
    expect(remoteHostCardView(route, null)).toEqual(remoteHostCardView(before, null));
    const full = devices({ code: { state: 'expired' }, requests: [{ requestId: 'r', name: 'Tablet', fingerprint: 'f', kind: 'mobile', code: 'K7M-2QX', endsAt: NOW + 1 }] });
    expect([hostWayRows(route), hostDevicesSection(route, full, NOW), hostRequestBoxes(route, full, NOW), hostSyncConfirm(route, full, { kind: 'turnOff' })]).toEqual([[], null, [], null]);
  });

  it('marks the way in use, and draws a switch only where main says one stands', () => {
    const rows = (route: HostRouteView) => hostWayRows(route, NOW).map(({ id, inUse, on }) => [id, inUse, on]);
    expect(rows(host({ sync: sync('ready') }))).toEqual([['ssh', true, undefined], ['sync', false, true]]);
    expect(rows(host({ sync: sync('off', { on: false }) }))).toEqual([['ssh', true, undefined], ['sync', false, false]]);
    expect(rows(host({ sync: sync('signedOut', { on: null }) }))).toEqual([['ssh', true, undefined], ['sync', false, undefined]]);
    const only: HostWays = { inUse: 'sync', ssh: null, sync: { state: 'inUse' } };
    expect(rows(host({ sshAlias: null, ways: only, sync: sync('inUse') }))).toEqual([['sync', true, true]]);
    // Nothing was asked of it yet in this run.
    expect(rows(host({ ways: null, sync: sync('whenReached') }))).toEqual([['ssh', false, undefined], ['sync', false, true]]);
  });

  it('a sync problem leaves the card\'s own line and buttons alone while ssh works', () => {
    const fine = remoteHostCardView(host({ sync: sync('ready') }), null);
    for (const state of ['cannotBeUsed', 'replacedByCopy', 'offOnHost', 'removed'] as const) {
      const { line, buttons: shown, action } = remoteHostCardView(host({ sync: sync(state) }), null);
      expect({ line, shown, action }, state).toEqual({ line: fine.line, shown: fine.buttons, action: undefined });
    }
  });

  it('offers Retry on a host that works through sync while ssh waits for a person, as main does something for it', () => {
    const login: HostWays = { inUse: 'sync', ssh: { state: 'failed', since: NOW, waitsForPerson: true, failure: { code: 'authRefused', message: 'devbox refused the login.', action: 'Check the key.', transient: false } }, sync: { state: 'inUse' } };
    const waiting = host({ ways: login, sync: sync('inUse') });
    const facts = { status: waiting.status, folders: waiting.folders };
    expect(buttons({ ...waiting, retryActs: retryActs({ ...facts, sshWaits: true }) })).toEqual(['retry', 'remove']);
    expect(buttons({ ...waiting, retryActs: retryActs(facts) })).toEqual(['remove']);
  });

  it('a host with no ssh that no longer lets this computer in, or has sync off, offers no Retry that would do nothing', () => {
    const gone = (state: HostSyncView['state']) => host({ sshAlias: null, ways: { inUse: null, ssh: null, sync: { state: 'failed' } }, status: { state: 'unreachable', since: NOW }, sync: sync(state, { on: null, canAskToJoin: state === 'removed' }), retryActs: true });
    const removed = remoteHostCardView(gone('removed'), null);
    expect(removed).toMatchObject({ address: 'Through Nimbalyst sync', line: { text: 'devbox no longer allows this computer.', tone: 'problem' }, commands: [], addFolder: null });
    expect(buttons(gone('removed'))).toEqual(['remove']);
    const off = remoteHostCardView(gone('offOnHost'), null);
    expect(off.line.text).toMatch(/^Could not reach devbox since .*\. Nimbalyst sync is off on devbox\.$/);
    expect(off.commands).toEqual(['nimbalyst-node link']);
    // One that is only away is still retried.
    expect(buttons(gone('notAnswering'))).toEqual(['retry', 'remove']);
    // And folders can be added to a linked host that answers.
    expect(remoteHostCardView(host({ sshAlias: null, folders: [], sync: sync('inUse') }), null).addFolder).toMatchObject({ enabled: true });
  });

  it('asks before the switch goes off and before a removal only while main says so, and about the device as it is listed', () => {
    const route = host({ sync: sync('inUse', { asksBeforeOff: true, devices: true }) });
    const last = devices({ devices: [device('Mac', { thisComputer: true })], asksBeforeRemoving: true });
    const remove = { kind: 'removeDevice' as const, key: 'key-Mac', addedAt: 1 };
    expect(hostSyncConfirm(route, null, { kind: 'turnOff' })?.label).toBe('Turn off');
    expect(hostSyncConfirm(route, last, remove)).toMatchObject({ label: 'Remove', device: { thisComputer: true } });
    // ssh came back; another device was let in; the entry was made again.
    expect(hostSyncConfirm(host({ sync: sync('ready') }), null, { kind: 'turnOff' })).toBeNull();
    expect(hostSyncConfirm(route, devices(), remove)).toBeNull();
    expect(hostSyncConfirm(route, last, { ...remove, addedAt: 2 })).toBeNull();
  });

  it('offers a code or the one that is shown, says nothing of a record the host does not keep, and drops a request that ran out', () => {
    const route = host({ sync: sync('ready', { devices: true }) });
    const section = (more: Partial<HostDevicesView>) => hostDevicesSection(route, devices(more), NOW)!;
    expect(section({})).toMatchObject({ title: 'Devices (2)', changes: null, code: null, addDevice: true });
    expect(section({ code: { state: 'shown', code: 'nimbalyst-host:1:x', endsAt: NOW + 278_000 } })).toMatchObject({ addDevice: false, code: { state: 'shown', note: expect.stringContaining('Expires in 4:38.') } });
    expect(section({ code: { state: 'expired' } })).toMatchObject({ addDevice: false, code: { state: 'expired' } });
    expect(section({ code: { state: 'used', device: 'Laptop', fingerprint: 'fp' } })).toMatchObject({ addDevice: true, code: null });
    expect(section({ changes: [{ at: 1, what: 'removed', device: 'Tablet', fingerprint: 'fp', how: 'code', by: 'Mac' }] }).changes).toMatchObject([{ text: expect.stringContaining('Mac removed Tablet'), fingerprint: 'fp' }]);
    const request = { requestId: 'r', name: 'Tablet', fingerprint: 'f', kind: 'desktop' as const, code: 'K7M-2QX' };
    expect(hostRequestBoxes(route, devices({ requests: [{ ...request, endsAt: NOW + 5_000 }, { ...request, requestId: 'old', endsAt: NOW }] }), NOW).map((box) => box.requestId)).toEqual(['r']);
    expect([left(NOW + 59_001, NOW), left(NOW - 5, NOW)]).toEqual(['1:00', '0:00']);
  });

  it('asking to join: what each state offers, and only about its own host', () => {
    const offered = (state: object, keyId = 'k1') => { const { line, box, buttons: shown } = hostJoinSection('k1', { keyId, name: 'gpu-box', ...state } as HostJoinView, NOW); return [line !== null, box?.code, shown.map((b) => b.label)]; };
    expect(offered({ state: 'waiting', code: 'K7M-2QX', endsAt: NOW }, 'another')).toEqual([false, undefined, ['Ask to join']]);
    expect(offered({ state: 'asking' })).toEqual([true, undefined, ['Cancel']]);
    expect(offered({ state: 'waiting', code: 'K7M-2QX', endsAt: NOW })).toEqual([true, 'K7M-2QX', ['Cancel']]);
    expect(offered({ state: 'allowed', code: 'K7M-2QX' })).toEqual([true, 'K7M-2QX', ['Yes, connect', 'No']]);
    expect(offered({ state: 'ended', why: 'expired' })).toEqual([true, undefined, ['Ask again']]);
    // The host takes no request for an hour.
    expect(offered({ state: 'ended', why: 'denied' })).toEqual([true, undefined, []]);
  });

  it('linking: a code is read before anything is sent, and the terminal is named only for a code from one', () => {
    const about = { kind: 'terminal' as const, name: 'lab-mini', fingerprint: 'fp' };
    const step = (state: object) => { const { field, cancel, problem } = hostLinkSection({ ...about, ...state } as HostLinkView, null); return [field, cancel, problem !== null]; };
    expect(hostLinkSection(null, { ok: true, ...about }).box).toMatchObject({ title: 'lab-mini', fingerprint: 'fp', note: expect.stringContaining('terminal') });
    expect(hostLinkSection(null, { ok: true, ...about, kind: 'invite' }).box).toEqual({ title: 'lab-mini', fingerprint: 'fp' });
    expect(hostLinkSection(null, { ok: false, why: 'otherServer', server: 'sync.example.com' }).problem).toContain('nothing was sent');
    expect(step({ state: 'waitingForHost', endsAt: NOW })).toEqual([false, true, false]);
    expect(step({ state: 'answerInTerminal', thisComputer: { name: 'Mac', fingerprint: 'fp2' } })).toEqual([false, true, false]);
    expect(step({ state: 'saving' })).toEqual([false, false, false]);
    expect(step({ state: 'ended', why: 'codeRefused' })).toEqual([true, false, true]);
  });
});
