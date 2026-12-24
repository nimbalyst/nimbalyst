/**
 * The remote hosts this window lists, and their session lists.
 *
 * Started once at app startup. It asks `remote-hosts:list` once (with no host
 * configured, main answers an empty list without creating anything) and
 * subscribes to `remote-hosts:status-changed` (a host added in any window
 * appears) and `remote-hosts:removed` (a host removed in any window goes,
 * with its rows and any view of one of its sessions). A session key names
 * its route (`host:<routeId>:<sessionId>`), so what a route owns is found by
 * its key alone, and two routes to one host never share a row or selection.
 * `remote-hosts:setup-changed` carries what main knows of setting up a route's
 * machine; the settings page asks once for what was published before it opened
 * (`refreshHostSetup`), and for the agents a host reports (`refreshHostProviders`).
 * Session lists are fetched
 * per folder of a host, only for one whose group is shown (`refreshHostSessions`),
 * again when that host becomes ready, and on request. While a group is on screen
 * (`showHostList`) main keeps the list fresh by itself and sends it on
 * `remote-hosts:sessions-changed`; nothing here polls.
 *
 * One owner for which routes this window knows: `known`, a token per route,
 * set when the route is first described and deleted when it is removed.
 * Every continuation that writes route-keyed state (a session list reply, a
 * create reply and what follows it) takes the route's token before it waits
 * and writes only if the route still has that token when it lands
 * (`hostRouteToken`). Nothing is kept about a removed route, so the map is
 * bounded by the routes main lists. A removed route cannot come back:
 * main sends no status for it after its removal (it stops the route's events
 * before it broadcasts the removal, and IPC to a window is ordered), and the
 * one list reply that could still describe it (the startup list) is fenced by
 * `described` until it lands, after which `described` is dropped.
 *
 * A host's folders are what its last status says: one it no longer names goes
 * with its list and rows (`dropFolder`), and a reply for it writes nothing.
 */

import deepEqual from 'fast-deep-equal';
import { store } from '@nimbalyst/runtime/store';
import { accountSyncAtom, hostDeviceNoticesAtom, hostDevicesAtom, NO_ACCOUNT_SYNC, hostCreateOutcomesAtom, hostCreatesSendingAtom, hostGroupExpandedAtom, hostIntentsAtom, hostListProblemAtom, hostProvidersAtom, hostRouteActionAtom, hostRouteAtom, hostRouteIdsAtom, hostSessionItemAtom, hostSessionListAtom, hostSetupAtom, selectedHostSessionAtom, type HostCreateOutcome } from '../atoms/hostSessions';
import { requestMark, stillStands, type HostRequestFailure, type KeptHostOutcome } from '../../components/UnifiedAI/hostRequestWords';
import { isHostSessionKey, parseHostSessionKey } from '../../../shared/hostSessionKey';
import type { HostListProblem } from '../../../shared/remoteHostSentences';
import { REMOTE_HOSTS_SETUP_CHANNEL, type HostInstall, type HostSetupState } from '../../../shared/remoteHostSetup';
import { REMOTE_HOSTS_DEVICE_NOTICE_CHANNEL, REMOTE_HOSTS_DEVICES_CHANNEL, REMOTE_HOSTS_SYNC_CHANNEL, type AccountSyncView, type HostDeviceNotice, type HostDevicesView } from '../../../shared/remoteHostSync';
import type { HostPendingCreateView, HostProviderStatusLike, HostRouteFolder, HostRouteView, HostSessionListState, HostSessionRowData } from '../../components/AgenticCoding/hostGroupView';

interface HostViewPayload {
  routeId: string;
  label: string;
  status: HostRouteView['status'];
  error?: string;
  sshAlias?: string | null;
  ways?: HostRouteView['ways'];
  sync?: HostRouteView['sync'];
  folders: HostRouteFolder[];
  hostName?: string | null;
  outbox?: number | null;
  outboxPending?: number | null;
  outboxNoSession?: number | null;
  outboxIdle?: number | null;
  pendingCreates?: HostPendingCreateView[] | null;
  earlierHostsUnsent?: boolean;
  retryActs?: boolean;
  installed?: HostInstall;
}
interface HostSessionPayload { sessionKey: string; routeId: string; title?: string; provider: string; status: string; openDecisions?: number; queued?: number; updatedAt: number }

let stop: (() => void) | undefined;
/** Folders whose group asked for its sessions; only those are refreshed when their host becomes ready. */
const shown = new Set<string>();
/** How many groups on screen show each folder's list; main is told when that starts and ends (`showHostList`). */
const onScreen = new Map<string, { routeId: string; count: number }>();
/** The newest list request of each folder. */
const inFlight = new Map<string, { token: number; attempt: Promise<void> }>();
/** The routes this window knows, each with the token it was learned under. */
const known = new Map<string, { token: number; /** Per folder, the latest started list request whose reply is in place. */ answered: Map<string, number> }>();
let tokens = 0;
let requests = 0;

/** The token this window knows a route under now, or undefined when it does not know the route. */
export function hostRouteToken(routeId: string): number | undefined {
  return known.get(routeId)?.token;
}

/** Whether a call made now is still about the same host when it ends, however it ends: false once the route was removed or bound to another host. */
export function hostRouteFence(routeId: string): () => boolean {
  const token = hostRouteToken(routeId);
  return () => token !== undefined && hostRouteToken(routeId) === token;
}

/** This window knows the host, and the host's last status names the folder. */
function knownFolder(routeId: string, folderId: string): boolean {
  return known.has(routeId) && foldersOf(routeId).some((folder) => folder.folderId === folderId);
}

function foldersOf(routeId: string): HostRouteFolder[] {
  return store.get(hostRouteAtom(routeId))?.folders ?? [];
}

/**
 * Keeps what a finished call about a new session came to. For a line of the
 * group its request was listed at the click, so one main no longer lists is
 * settled, and only an outcome that says so itself stands. The menu's may not
 * be listed yet: the first publication that lists it is what it is compared
 * with.
 */
export function keepHostCreateOutcome(routeId: string, folderId: string, ended: Omit<HostCreateOutcome, 'outcome'>, failure: HostRequestFailure): void {
  if (!knownFolder(routeId, folderId)) return;
  const creates = store.get(hostRouteAtom(routeId))?.pendingCreates;
  const entry = creates?.find((c) => c.id === ended.id);
  const bare: KeptHostOutcome = { failure, mark: null };
  const outcome = creates && (entry || ended.from === 'line') ? stillStands(bare, requestMark(entry)) : bare;
  dropHostCreateOutcome(routeId, folderId, ended.from, ended.id);
  if (outcome) store.set(hostCreateOutcomesAtom(folderId), [...store.get(hostCreateOutcomesAtom(folderId)), { ...ended, outcome }]);
}

/** Drops one kept outcome, or with no id every one of the line's or the menu's. */
export function dropHostCreateOutcome(routeId: string, folderId: string, from: HostCreateOutcome['from'], id?: string): void {
  if (!knownFolder(routeId, folderId)) return;
  const kept = store.get(hostCreateOutcomesAtom(folderId));
  const next = kept.filter((o) => o.from !== from || (id !== undefined && o.id !== id));
  if (next.length !== kept.length) store.set(hostCreateOutcomesAtom(folderId), next);
}

/** The kept outcomes under main's publication of what it still lists. One it cannot read says nothing about any. */
function checkCreateOutcomes(folderId: string, creates: HostRouteView['pendingCreates']): void {
  const kept = store.get(hostCreateOutcomesAtom(folderId));
  if (!creates || kept.length === 0) return;
  const next = kept.flatMap((o) => {
    const outcome = stillStands(o.outcome, requestMark(creates.find((c) => c.id === o.id)));
    return outcome === o.outcome ? [o] : outcome ? [{ ...o, outcome }] : [];
  });
  if (next.length !== kept.length || next.some((o, i) => o !== kept[i])) store.set(hostCreateOutcomesAtom(folderId), next);
}

function routeOf(view: HostViewPayload): HostRouteView {
  return {
    routeId: view.routeId,
    label: view.label,
    status: view.status,
    ...(view.error ? { error: view.error } : {}),
    folders: view.folders,
    ...(view.sshAlias !== undefined ? { sshAlias: view.sshAlias } : {}),
    ...(view.ways !== undefined ? { ways: view.ways } : {}),
    ...(view.sync !== undefined ? { sync: view.sync } : {}),
    ...(view.hostName !== undefined ? { hostName: view.hostName } : {}),
    ...(view.outbox !== undefined ? { outbox: view.outbox } : {}),
    ...(view.outboxPending !== undefined ? { outboxPending: view.outboxPending } : {}),
    ...(view.outboxNoSession !== undefined ? { outboxNoSession: view.outboxNoSession } : {}),
    ...(view.outboxIdle !== undefined ? { outboxIdle: view.outboxIdle } : {}),
    ...(view.pendingCreates !== undefined ? { pendingCreates: view.pendingCreates } : {}),
    ...(view.earlierHostsUnsent !== undefined ? { earlierHostsUnsent: view.earlierHostsUnsent } : {}),
    ...(view.retryActs !== undefined ? { retryActs: view.retryActs } : {}),
    ...(view.installed ? { installed: view.installed } : {}),
  };
}

function putRoute(view: HostViewPayload): void {
  if (!known.has(view.routeId)) known.set(view.routeId, { token: ++tokens, answered: new Map() });
  const previous = store.get(hostRouteAtom(view.routeId));
  store.set(hostRouteAtom(view.routeId), routeOf(view));
  for (const folder of previous?.folders ?? []) if (!view.folders.some((f) => f.folderId === folder.folderId)) dropFolder(view.routeId, folder.folderId);
  for (const folder of view.folders) checkCreateOutcomes(folder.folderId, view.pendingCreates);
  const ids = store.get(hostRouteIdsAtom);
  if (!ids.includes(view.routeId)) store.set(hostRouteIdsAtom, [...ids, view.routeId]);
  // Listed again when the host becomes ready, and when a folder becomes registered on a host already ready
  // (Retry on the settings page after the folder was refused): until then the list could only be "cannot tell".
  if (view.status.state !== 'ready') return;
  const becameReady = previous?.status.state !== 'ready';
  for (const { folderId, projectId } of view.folders) {
    const registered = !!projectId && !previous?.folders.find((f) => f.folderId === folderId)?.projectId;
    if ((becameReady || registered) && shown.has(folderId)) void refreshHostSessions(view.routeId, folderId);
  }
}

/** Every per-host atom that is this window's alone, keyed by route. */
const ROUTE_ATOMS = [hostRouteActionAtom, hostSetupAtom, hostProvidersAtom, hostCreatesSendingAtom, hostDevicesAtom] as const;
/** Every atom keyed by a folder of a host. */
const FOLDER_ATOMS = [hostSessionListAtom, hostGroupExpandedAtom, hostCreateOutcomesAtom] as const;
/** Every atom keyed by a session of a host. */
const SESSION_ATOMS = [hostSessionItemAtom, hostIntentsAtom] as const;

/** The route a host session key names, or null for any other key. */
function routeOfKey(key: string | null): string | null {
  if (!isHostSessionKey(key)) return null;
  try { return parseHostSessionKey(key).routeId; } catch { return null; }
}

/** Rows of these sessions that no list of the host has go. */
function dropRows(routeId: string, keys: readonly string[]): void {
  const listed = new Set(foldersOf(routeId).flatMap(({ folderId }) => { const list = store.get(hostSessionListAtom(folderId)); return list.phase === 'loaded' ? list.keys : []; }));
  for (const key of keys) if (!listed.has(key)) hostSessionItemAtom.remove(key);
}

/**
 * A folder is no longer shown (its host's status, already in place, does not
 * name it): its group, list and rows go. A session of it that is open stays
 * open: it is still the host's.
 */
function dropFolder(routeId: string, folderId: string): void {
  const list = store.get(hostSessionListAtom(folderId));
  inFlight.delete(folderId);
  shown.delete(folderId);
  known.get(routeId)?.answered.delete(folderId);
  for (const family of FOLDER_ATOMS) family.remove(folderId);
  if (list.phase === 'loaded') dropRows(routeId, list.keys);
}

/**
 * A host left the host list: its token goes (so no reply already out writes
 * for it), its group, rows, list state and the prompts this window sent to its
 * sessions go, and every project showing one of
 * its sessions shows its local selection again. What the route owns is found
 * by the route in each key, so a row a refresh already dropped does not
 * matter, and nothing another route owns is touched. Main ended the route's
 * watches itself, each with a last publication.
 */
function dropRoute(routeId: string): void {
  known.delete(routeId);
  for (const { folderId } of foldersOf(routeId)) {
    inFlight.delete(folderId);
    shown.delete(folderId);
    for (const family of FOLDER_ATOMS) family.remove(folderId);
  }
  for (const workspacePath of [...selectedHostSessionAtom.getParams()]) {
    if (routeOfKey(store.get(selectedHostSessionAtom(workspacePath))) === routeId) store.set(selectedHostSessionAtom(workspacePath), null);
  }
  for (const family of SESSION_ATOMS) for (const key of [...family.getParams()]) if (routeOfKey(key) === routeId) family.remove(key);
  store.set(hostRouteIdsAtom, store.get(hostRouteIdsAtom).filter((id) => id !== routeId));
  hostRouteAtom.remove(routeId);
  for (const family of ROUTE_ATOMS) family.remove(routeId);
}

/**
 * A route was bound to a different host (confirmed in some window). What this
 * window showed of its sessions was the old host's: the route gets a new
 * token (so a list reply already out writes nothing), every project showing
 * one of its sessions shows its local selection again, its rows go, and its
 * folders' lists start over; the route itself stays. Main ended its watches with a
 * last publication. The list is fetched again when the new host is ready.
 */
function resetRoute(routeId: string): void {
  if (!known.has(routeId)) return;
  known.set(routeId, { token: ++tokens, answered: new Map() });
  for (const { folderId } of foldersOf(routeId)) inFlight.delete(folderId);
  for (const workspacePath of [...selectedHostSessionAtom.getParams()]) {
    if (routeOfKey(store.get(selectedHostSessionAtom(workspacePath))) === routeId) store.set(selectedHostSessionAtom(workspacePath), null);
  }
  for (const key of [...hostSessionItemAtom.getParams()]) if (routeOfKey(key) === routeId) hostSessionItemAtom.remove(key);
  store.set(hostProvidersAtom(routeId), null);
  // Calls still out were the old host's: what they came to is not shown, and they hold no button here.
  store.set(hostCreatesSendingAtom(routeId), []);
  const ready = store.get(hostRouteAtom(routeId))?.status.state === 'ready';
  for (const { folderId } of foldersOf(routeId)) {
    store.set(hostSessionListAtom(folderId), { phase: 'loading' });
    store.set(hostCreateOutcomesAtom(folderId), []);
    // Already ready on the new host (no ready transition is coming): list it now.
    if (ready && shown.has(folderId)) void refreshHostSessions(routeId, folderId);
  }
}

/** Puts a list the host gave in place, keeping every row and the list itself the object it was where nothing changed. */
function putSessions(routeId: string, folderId: string, sessions: HostSessionPayload[], facts: { cached: boolean; error?: string }): void {
  const previous = store.get(hostSessionListAtom(folderId));
  const keys = sessions.map((s) => s.sessionKey);
  for (const s of sessions) {
    const row: HostSessionRowData = {
      sessionKey: s.sessionKey,
      routeId,
      title: s.title ?? '',
      provider: s.provider,
      status: s.status,
      openDecisions: s.openDecisions ?? 0,
      queued: s.queued ?? 0,
      updatedAt: s.updatedAt,
    };
    const item = hostSessionItemAtom(s.sessionKey);
    if (!deepEqual(store.get(item), row)) store.set(item, row);
  }
  const next: HostSessionListState = { phase: 'loaded', keys, cached: facts.cached, ...(facts.error ? { error: facts.error } : {}) };
  if (!deepEqual(previous, next)) store.set(hostSessionListAtom(folderId), next);
  if (previous.phase === 'loaded') dropRows(routeId, previous.keys);
}

/** Tells main whether this window shows a folder's list. */
function tellShown(routeId: string, folderId: string, on: boolean): void {
  // A removed host has no list to keep; main dropped what it knew of it.
  if (!known.has(routeId)) return;
  void Promise.resolve(window.electronAPI.invoke('remote-hosts:show-list', routeId, folderId, on)).catch((error: unknown) => {
    console.warn('[RemoteHosts] Could not tell the app which session lists are on screen; this one may update late.', error);
  });
}

/**
 * A group on screen shows this folder's list until the returned function is
 * called. Main keeps the list fresh while any group in any window does; a
 * window says so once, whatever the number of its groups. Shown again on a
 * connected host, the list is asked for at once, since nothing kept it fresh
 * meanwhile (the first time it joins the group's own first fetch).
 */
export function showHostList(routeId: string, folderId: string): () => void {
  const token = hostRouteToken(routeId);
  if (token === undefined) return () => {};
  const count = onScreen.get(folderId)?.count ?? 0;
  onScreen.set(folderId, { routeId, count: count + 1 });
  if (count === 0) {
    tellShown(routeId, folderId, true);
    if (store.get(hostRouteAtom(routeId))?.status.state === 'ready') void refreshHostSessions(routeId, folderId);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    // The listeners stopped, and said it for every list.
    const now = onScreen.get(folderId);
    if (!now) return;
    if (now.count > 1) { onScreen.set(folderId, { routeId, count: now.count - 1 }); return; }
    onScreen.delete(folderId);
    tellShown(routeId, folderId, false);
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Fetches one folder's sessions. Callers that only need a list share the one
 * that is out; `own` is for one that must see what changed before it asked (a
 * Refresh click, a session just created), which always asks main itself. A
 * reply never replaces one whose request started later. A folder this window
 * does not know is not fetched, and a reply that lands after the folder or the
 * route was removed (or after the route's token changed) writes nothing.
 */
export function refreshHostSessions(routeId: string, folderId: string, own = false): Promise<void> {
  const token = hostRouteToken(routeId);
  if (token === undefined || !knownFolder(routeId, folderId)) return Promise.resolve();
  shown.add(folderId);
  const running = inFlight.get(folderId);
  if (!own && running && running.token === token) return running.attempt;
  const request = ++requests;
  /** This reply may be written: the route is the same, and nothing asked for later is in place. */
  const lands = () => {
    const route = known.get(routeId);
    if (!route || route.token !== token || !knownFolder(routeId, folderId) || (route.answered.get(folderId) ?? 0) > request) return false;
    route.answered.set(folderId, request);
    return true;
  };
  const attempt = (async () => {
    try {
      const result = await window.electronAPI.invoke('remote-hosts:list-sessions', routeId, folderId) as { sessions: HostSessionPayload[]; cached: boolean; error?: string };
      if (lands()) putSessions(routeId, folderId, result.sessions, result);
    } catch (error) {
      if (lands()) store.set(hostSessionListAtom(folderId), { phase: 'failed', error: errorText(error) });
    }
  })().finally(() => { if (inFlight.get(folderId)?.attempt === attempt) inFlight.delete(folderId); });
  inFlight.set(folderId, { token, attempt });
  return attempt;
}

/**
 * What main last published about setting up this route's machine, for a page
 * that opened after it was published. A publication that arrives while this is
 * out is newer, so the reply is then dropped.
 */
export async function refreshHostSetup(routeId: string): Promise<void> {
  if (!known.has(routeId)) return;
  const before = store.get(hostSetupAtom(routeId));
  try {
    const state = await window.electronAPI.invoke('remote-hosts:setup-state', routeId) as HostSetupState;
    if (known.has(routeId) && store.get(hostSetupAtom(routeId)) === before) store.set(hostSetupAtom(routeId), state);
  } catch (error) {
    console.warn('[RemoteHosts] Could not read the setup state of a remote host; its card offers no setup.', error);
  }
}

/** Counts what main said of the list by itself: a reply asked for before that is older. */
let listProblemsHeard = 0;

/** Asks main whether the hosts shown are simply the saved list, for a page that opened. Main says every change after that. */
export async function refreshHostListProblem(): Promise<void> {
  const heard = listProblemsHeard;
  try {
    const problem = await window.electronAPI.invoke('remote-hosts:list-problem') as HostListProblem | null;
    if (heard === listProblemsHeard) store.set(hostListProblemAtom, problem ?? null);
  } catch (error) {
    console.warn('[RemoteHosts] Could not ask how the remote host list was read.', error);
  }
}

/** Counts what main said of the account by itself: a reply asked for before that is older. */
let accountHeard = 0;
let deviceNotices = 0;
/** More than an open page shows; it takes them as they come. */
const DEVICE_NOTICES_KEPT = 20;

/**
 * The settings page opened: what main knows of Nimbalyst sync, and then what
 * the service and the connected hosts say now, which main publishes as it
 * learns it. An outcome of asking or linking from an earlier visit is put away.
 */
export async function refreshAccountSync(): Promise<void> {
  const ask = async (look: boolean) => {
    const heard = accountHeard;
    const view = await window.electronAPI.invoke('remote-hosts:sync', look ? { look: true } : {}) as AccountSyncView | undefined;
    if (view && heard === accountHeard) store.set(accountSyncAtom, view);
    return view;
  };
  try {
    const before = await ask(false);
    if (before?.join?.state === 'ended') await window.electronAPI.invoke('remote-hosts:cancel-join');
    if (before?.link?.state === 'ended' || before?.link?.state === 'linked') await window.electronAPI.invoke('remote-hosts:cancel-link');
    await ask(true);
  } catch (error) {
    console.warn('[RemoteHosts] Could not ask about Nimbalyst sync; the page offers what was known.', error);
  }
}

/** Asks a connected host which agents it has and whether they are signed in. What was known stays when it does not answer. */
export async function refreshHostProviders(routeId: string): Promise<void> {
  const token = hostRouteToken(routeId);
  if (token === undefined) return;
  try {
    const result = await window.electronAPI.invoke('remote-hosts:list-providers', routeId) as { providers: HostProviderStatusLike[] };
    if (hostRouteToken(routeId) === token) store.set(hostProvidersAtom(routeId), result.providers);
  } catch (error) {
    console.warn('[RemoteHosts] Could not ask a remote host for its agents; its card shows no new sign-in state.', error);
  }
}

export function initRemoteHostListeners(): () => void {
  if (stop) return () => {};
  let active = true;
  // Until the startup list lands: routes an event has described (added or
  // removed) since it was asked for. The list's older view of them is not
  // applied, so a host removed while the list was out is not brought back.
  // Dropped once the list lands; no later reply describes a route.
  let described: Set<string> | null = new Set<string>();
  const unsubscribe = window.electronAPI?.on?.('remote-hosts:status-changed', (view: HostViewPayload) => {
    if (!view || typeof view.routeId !== 'string') return;
    described?.add(view.routeId);
    putRoute(view);
  });
  const unsubscribeRemoved = window.electronAPI?.on?.('remote-hosts:removed', (payload: { routeId?: unknown }) => {
    if (!payload || typeof payload.routeId !== 'string') return;
    described?.add(payload.routeId);
    dropRoute(payload.routeId);
  });
  const unsubscribeReplaced = window.electronAPI?.on?.('remote-hosts:host-replaced', (payload: { routeId?: unknown }) => {
    if (!payload || typeof payload.routeId !== 'string') return;
    resetRoute(payload.routeId);
  });
  const unsubscribeSessions = window.electronAPI?.on?.('remote-hosts:sessions-changed', (payload: { routeId?: unknown; folderId?: unknown; sessions?: unknown }) => {
    // What main fetched by itself; only for a folder whose list this window asked for, and in place of any older list.
    if (!payload || typeof payload.routeId !== 'string' || typeof payload.folderId !== 'string' || !Array.isArray(payload.sessions)) return;
    if (!knownFolder(payload.routeId, payload.folderId) || !shown.has(payload.folderId)) return;
    putSessions(payload.routeId, payload.folderId, payload.sessions as HostSessionPayload[], { cached: false });
  });
  const unsubscribeSetup = window.electronAPI?.on?.(REMOTE_HOSTS_SETUP_CHANNEL, (state: HostSetupState) => {
    // A route not known here yet has no card; its card asks for the state when it opens.
    if (state && known.has(state.routeId)) store.set(hostSetupAtom(state.routeId), state);
  });
  const unsubscribeProblem = window.electronAPI?.on?.('remote-hosts:list-problem-changed', (payload: { problem?: HostListProblem | null }) => {
    listProblemsHeard++;
    store.set(hostListProblemAtom, payload?.problem ?? null);
  });
  const unsubscribeSync = [
    window.electronAPI?.on?.(REMOTE_HOSTS_SYNC_CHANNEL, (view: AccountSyncView) => {
      if (!view) return;
      accountHeard++;
      store.set(accountSyncAtom, view);
    }),
    window.electronAPI?.on?.(REMOTE_HOSTS_DEVICES_CHANNEL, (view: HostDevicesView) => {
      if (view && known.has(view.routeId)) store.set(hostDevicesAtom(view.routeId), view);
    }),
    window.electronAPI?.on?.(REMOTE_HOSTS_DEVICE_NOTICE_CHANNEL, (notice: HostDeviceNotice) => {
      if (notice) store.set(hostDeviceNoticesAtom, [...store.get(hostDeviceNoticesAtom), { ...notice, id: ++deviceNotices }].slice(-DEVICE_NOTICES_KEPT));
    }),
  ];
  void window.electronAPI?.invoke?.('remote-hosts:list').then((views: HostViewPayload[]) => {
    const seen = described;
    described = null;
    if (!active || !Array.isArray(views)) return;
    // A status event that arrived first is newer than this list's view of that host.
    for (const view of views) if (!seen?.has(view.routeId)) putRoute(view);
  }, (error: unknown) => {
    described = null;
    console.warn('[RemoteHosts] Could not read the remote host list; no host groups are shown.', error);
  });
  stop = () => {
    active = false;
    if (typeof unsubscribe === 'function') unsubscribe();
    if (typeof unsubscribeRemoved === 'function') unsubscribeRemoved();
    if (typeof unsubscribeReplaced === 'function') unsubscribeReplaced();
    if (typeof unsubscribeSessions === 'function') unsubscribeSessions();
    if (typeof unsubscribeSetup === 'function') unsubscribeSetup();
    if (typeof unsubscribeProblem === 'function') unsubscribeProblem();
    for (const off of unsubscribeSync) if (typeof off === 'function') off();
  };
  return () => {
    stop?.();
    stop = undefined;
    shown.clear();
    for (const [folderId, { routeId }] of onScreen) tellShown(routeId, folderId, false);
    onScreen.clear();
    known.clear();
    inFlight.clear();
    for (const routeId of store.get(hostRouteIdsAtom)) hostRouteAtom.remove(routeId);
    // As `dropRoute` does: nothing kept for a host or its sessions outlives the listeners.
    for (const family of [...ROUTE_ATOMS, ...FOLDER_ATOMS]) for (const id of [...family.getParams()]) family.remove(id);
    for (const family of SESSION_ATOMS) for (const key of [...family.getParams()]) if (isHostSessionKey(key)) family.remove(key);
    store.set(hostRouteIdsAtom, []);
    store.set(accountSyncAtom, NO_ACCOUNT_SYNC);
    store.set(hostDeviceNoticesAtom, []);
  };
}
