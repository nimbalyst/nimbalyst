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
 * only for a host whose group is shown (`refreshHostSessions`), again when
 * that host becomes ready, and on request.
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
 */

import { store } from '@nimbalyst/runtime/store';
import { hostProvidersAtom, hostRouteActionAtom, hostRouteAtom, hostRouteIdsAtom, hostSessionItemAtom, hostSessionListAtom, hostSetupAtom, selectedHostSessionAtom } from '../atoms/hostSessions';
import { isHostSessionKey, parseHostSessionKey } from '../../../shared/hostSessionKey';
import { REMOTE_HOSTS_SETUP_CHANNEL, type HostInstall, type HostSetupState } from '../../../shared/remoteHostSetup';
import type { HostProviderStatusLike, HostRouteView, HostSessionListState, HostSessionRowData } from '../../components/AgenticCoding/hostGroupView';

interface HostViewPayload {
  routeId: string;
  label: string;
  status: HostRouteView['status'];
  error?: string;
  sshAlias?: string;
  remoteFolder?: string;
  hostName?: string | null;
  projectId?: string | null;
  projectRegistering?: boolean;
  projectError?: string;
  outbox?: number | null;
  outboxPending?: number | null;
  outboxNoSession?: number | null;
  earlierHostsUnsent?: boolean;
  retryActs?: boolean;
  installed?: HostInstall;
}
interface HostSessionPayload { sessionKey: string; routeId: string; title?: string; provider: string; status: string; openDecisions?: number; queued?: number; updatedAt: number }

let stop: (() => void) | undefined;
/** Hosts whose group asked for its sessions; only those are refreshed when they become ready. */
const shown = new Set<string>();
const inFlight = new Map<string, { token: number; attempt: Promise<void> }>();
/** The routes this window knows, each with the token it was learned under. */
const known = new Map<string, { token: number }>();
let tokens = 0;

/** The token this window knows a route under now, or undefined when it does not know the route. */
export function hostRouteToken(routeId: string): number | undefined {
  return known.get(routeId)?.token;
}

function routeOf(view: HostViewPayload): HostRouteView {
  return {
    routeId: view.routeId,
    label: view.label,
    status: view.status,
    ...(view.error ? { error: view.error } : {}),
    ...(typeof view.sshAlias === 'string' ? { sshAlias: view.sshAlias } : {}),
    ...(typeof view.remoteFolder === 'string' ? { remoteFolder: view.remoteFolder } : {}),
    ...(view.hostName !== undefined ? { hostName: view.hostName } : {}),
    ...(view.projectId !== undefined ? { projectId: view.projectId } : {}),
    ...(view.projectRegistering !== undefined ? { projectRegistering: view.projectRegistering } : {}),
    ...(view.projectError ? { projectError: view.projectError } : {}),
    ...(view.outbox !== undefined ? { outbox: view.outbox } : {}),
    ...(view.outboxPending !== undefined ? { outboxPending: view.outboxPending } : {}),
    ...(view.outboxNoSession !== undefined ? { outboxNoSession: view.outboxNoSession } : {}),
    ...(view.earlierHostsUnsent !== undefined ? { earlierHostsUnsent: view.earlierHostsUnsent } : {}),
    ...(view.retryActs !== undefined ? { retryActs: view.retryActs } : {}),
    ...(view.installed ? { installed: view.installed } : {}),
  };
}

function putRoute(view: HostViewPayload): void {
  const was = known.get(view.routeId);
  known.set(view.routeId, { token: was?.token ?? ++tokens });
  const previous = store.get(hostRouteAtom(view.routeId));
  store.set(hostRouteAtom(view.routeId), routeOf(view));
  const ids = store.get(hostRouteIdsAtom);
  if (!ids.includes(view.routeId)) store.set(hostRouteIdsAtom, [...ids, view.routeId]);
  // Listed again when the host becomes ready, and when its folder becomes registered on a host already ready
  // (Retry on the settings page after the folder was refused): until then the list could only be "cannot tell".
  const becameReady = previous?.status.state !== 'ready';
  const folderRegistered = !!view.projectId && !previous?.projectId;
  if (view.status.state === 'ready' && (becameReady || folderRegistered) && shown.has(view.routeId)) void refreshHostSessions(view.routeId);
}

/** The route a host session key names, or null for any other key. */
function routeOfKey(key: string | null): string | null {
  if (!isHostSessionKey(key)) return null;
  try { return parseHostSessionKey(key).routeId; } catch { return null; }
}

/**
 * A host left the host list: its token goes (so no reply already out writes
 * for it), its group, rows and list state go, and every project showing one of
 * its sessions shows its local selection again. What the route owns is found
 * by the route in each key, so a row a refresh already dropped does not
 * matter, and nothing another route owns is touched. Main ended the route's
 * watches itself, each with a last publication.
 */
function dropRoute(routeId: string): void {
  known.delete(routeId);
  inFlight.delete(routeId);
  shown.delete(routeId);
  for (const workspacePath of [...selectedHostSessionAtom.getParams()]) {
    if (routeOfKey(store.get(selectedHostSessionAtom(workspacePath))) === routeId) store.set(selectedHostSessionAtom(workspacePath), null);
  }
  for (const key of [...hostSessionItemAtom.getParams()]) if (routeOfKey(key) === routeId) hostSessionItemAtom.remove(key);
  store.set(hostRouteIdsAtom, store.get(hostRouteIdsAtom).filter((id) => id !== routeId));
  hostSessionListAtom.remove(routeId);
  hostRouteAtom.remove(routeId);
  hostRouteActionAtom.remove(routeId);
  hostSetupAtom.remove(routeId);
  hostProvidersAtom.remove(routeId);
}

/**
 * A route was bound to a different host (confirmed in some window). What this
 * window showed of its sessions was the old host's: the route gets a new
 * token (so a list reply already out writes nothing), every project showing
 * one of its sessions shows its local selection again, its rows go, and its
 * list starts over; the route itself stays. Main ended its watches with a
 * last publication. The list is fetched again when the new host is ready.
 */
function resetRoute(routeId: string): void {
  if (!known.has(routeId)) return;
  known.set(routeId, { token: ++tokens });
  inFlight.delete(routeId);
  for (const workspacePath of [...selectedHostSessionAtom.getParams()]) {
    if (routeOfKey(store.get(selectedHostSessionAtom(workspacePath))) === routeId) store.set(selectedHostSessionAtom(workspacePath), null);
  }
  for (const key of [...hostSessionItemAtom.getParams()]) if (routeOfKey(key) === routeId) hostSessionItemAtom.remove(key);
  store.set(hostSessionListAtom(routeId), { phase: 'loading' });
  store.set(hostProvidersAtom(routeId), null);
  // Already ready on the new host (no ready transition is coming): list it now.
  if (shown.has(routeId) && store.get(hostRouteAtom(routeId))?.status.state === 'ready') void refreshHostSessions(routeId);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Fetches one host's sessions. Calls made while one is out share it. A route
 * this window does not know is not fetched, and a reply that lands after the
 * route was removed (or after its token changed) writes nothing.
 */
export function refreshHostSessions(routeId: string): Promise<void> {
  const token = hostRouteToken(routeId);
  if (token === undefined) return Promise.resolve();
  shown.add(routeId);
  const running = inFlight.get(routeId);
  if (running && running.token === token) return running.attempt;
  const current = () => hostRouteToken(routeId) === token;
  const attempt = (async () => {
    let next: HostSessionListState;
    try {
      const result = await window.electronAPI.invoke('remote-hosts:list-sessions', routeId) as { sessions: HostSessionPayload[]; cached: boolean; error?: string };
      if (!current()) return;
      const previous = store.get(hostSessionListAtom(routeId));
      const keys = result.sessions.map((s) => s.sessionKey);
      for (const s of result.sessions) {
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
        store.set(hostSessionItemAtom(s.sessionKey), row);
      }
      if (previous.phase === 'loaded') {
        const kept = new Set(keys);
        for (const key of previous.keys) if (!kept.has(key)) hostSessionItemAtom.remove(key);
      }
      next = { phase: 'loaded', keys, cached: result.cached, ...(result.error ? { error: result.error } : {}) };
    } catch (error) {
      if (!current()) return;
      next = { phase: 'failed', error: errorText(error) };
    }
    store.set(hostSessionListAtom(routeId), next);
  })().finally(() => { if (inFlight.get(routeId)?.attempt === attempt) inFlight.delete(routeId); });
  inFlight.set(routeId, { token, attempt });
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
  const unsubscribeSetup = window.electronAPI?.on?.(REMOTE_HOSTS_SETUP_CHANNEL, (state: HostSetupState) => {
    // A route not known here yet has no card; its card asks for the state when it opens.
    if (state && known.has(state.routeId)) store.set(hostSetupAtom(state.routeId), state);
  });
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
    if (typeof unsubscribeSetup === 'function') unsubscribeSetup();
  };
  return () => {
    stop?.();
    stop = undefined;
    shown.clear();
    known.clear();
    inFlight.clear();
    for (const routeId of store.get(hostRouteIdsAtom)) {
      const list = store.get(hostSessionListAtom(routeId));
      if (list.phase === 'loaded') for (const key of list.keys) hostSessionItemAtom.remove(key);
      hostSessionListAtom.remove(routeId);
      hostRouteAtom.remove(routeId);
    }
    // As `dropRoute` does: no running-call state outlives the listeners.
    for (const family of [hostRouteActionAtom, hostSetupAtom, hostProvidersAtom]) for (const routeId of [...family.getParams()]) family.remove(routeId);
    store.set(hostRouteIdsAtom, []);
  };
}
