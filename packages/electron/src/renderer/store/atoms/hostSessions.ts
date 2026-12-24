/**
 * Renderer state for sessions on a remote host (`host:<routeId>:<sessionId>`
 * keys: each is owned by the route in it). The transcript itself arrives as snapshots in
 * `remoteSessionSnapshotAtom`; this holds what this window did, which a
 * snapshot cannot tell it, and the host groups in the session list. All of it
 * is memory only: the desktop writes nothing about host sessions.
 *
 * A host is a "route" here: `routeId` is main's key for it. What belongs to
 * one of its folders (a group in the list) is keyed by `folderId`, which is
 * unique across hosts.
 */

import { atom, type Getter } from 'jotai';
import { atomFamily } from '../debug/atomFamilyRegistry';
import { activeWorkspacePathAtom } from './openProjects';
import { EMPTY_HOST_INTENTS, type HostIntentsState } from '../../components/UnifiedAI/hostSessionOutbox';
import type { HostListProblem } from '../../../shared/remoteHostSentences';
import type { HostSetupState } from '../../../shared/remoteHostSetup';
import type { AccountSyncView, HostDeviceNotice, HostDevicesView } from '../../../shared/remoteHostSync';
import type { KeptHostOutcome } from '../../components/UnifiedAI/hostRequestWords';
import type { HostProviderStatusLike, HostRouteView, HostSessionListState, HostSessionRowData } from '../../components/AgenticCoding/hostGroupView';
import type { RemoteHostInFlight } from '../../components/Settings/panels/remoteHostCardView';

/** Prompts this window sent to a host session, per session key (memory only, see `hostSessionOutbox.ts`). */
export const hostIntentsAtom = atomFamily((_sessionKey: string) => atom<HostIntentsState>(EMPTY_HOST_INTENTS));

/** Why the hosts shown are not simply the saved list, as the settings page last asked; null when they are. */
export const hostListProblemAtom = atom<HostListProblem | null>(null);

/** The configured hosts, in the host list's order. Empty, and never fetched again, when none is configured. */
export const hostRouteIdsAtom = atom<string[]>([]);

/** One host's label, folders and connection, updated by `remote-hosts:status-changed`. */
export const hostRouteAtom = atomFamily((_routeId: string) => atom<HostRouteView | null>(null));

/** What main publishes about setting up one host's machine (`remote-hosts:setup-changed`); null until this window has heard. */
export const hostSetupAtom = atomFamily((_routeId: string) => atom<HostSetupState | null>(null));

/** What main says of Nimbalyst sync that is not about one listed host. Until it has, nothing of it is offered. */
export const NO_ACCOUNT_SYNC: AccountSyncView = { available: false, unknown: true, thisComputer: null, hosts: [], join: null, link: null };
export const accountSyncAtom = atom<AccountSyncView>(NO_ACCOUNT_SYNC);

/** One host's devices, requests to join and one-time code (`remote-hosts:devices-changed`); null until main has published any. */
export const hostDevicesAtom = atomFamily((_routeId: string) => atom<HostDevicesView | null>(null));

/** The latest devices other computers added or removed, numbered: an open settings page shows those that came after it opened. */
export const hostDeviceNoticesAtom = atom<ReadonlyArray<HostDeviceNotice & { id: number }>>([]);

/** The agents one host reported, as last asked for by the settings page; null until then. */
export const hostProvidersAtom = atomFamily((_routeId: string) => atom<HostProviderStatusLike[] | null>(null));

/** One folder's session list as last fetched. */
export const hostSessionListAtom = atomFamily((_folderId: string) => atom<HostSessionListState>({ phase: 'loading' }));

/** One host session's row. */
export const hostSessionItemAtom = atomFamily((_sessionKey: string) => atom<HostSessionRowData | null>(null));

/**
 * The Remote hosts settings page: the call this window is running for one
 * host (`kind`), with an id so only the call that set it clears it (a
 * Retry that finishes during a Remove leaves the Remove's). Nothing else:
 * what a call did is a page notice, never kept here. Per window, memory
 * only; dropped with the route.
 */
export interface HostRouteAction {
  kind: RemoteHostInFlight;
  id: number;
}
export const hostRouteActionAtom = atomFamily((_routeId: string) => atom<HostRouteAction | null>(null));

/** Saved new-session requests this window is sending again, by request id, per host: only until each call answers. */
export const hostCreatesSendingAtom = atomFamily((_routeId: string) => atom<readonly string[]>([]));

/**
 * What finished calls about new sessions in one folder came to: `line`, a Send
 * again on one listed in the group; `menu`, the New session menu's last
 * request. Kept here and not by the line or menu, which can go before the
 * person has read why. One goes when main's later publications show its
 * request changed (`putRoute`), when it is dismissed or asked again, when the
 * route is bound to another host, and with the folder or the route. Memory only.
 */
export interface HostCreateOutcome {
  id: string;
  from: 'line' | 'menu';
  title: string;
  text: string;
  outcome: KeptHostOutcome;
}
export const hostCreateOutcomesAtom = atomFamily((_folderId: string) => atom<readonly HostCreateOutcome[]>([]));

/** Whether a folder's group is open in the list (memory only). */
export const hostGroupExpandedAtom = atomFamily((_folderId: string) => atom<boolean>(true));

/**
 * The host session shown in Agent mode for a project, or null. Kept apart
 * from the local selection on purpose: selecting a local session writes its
 * read state and persists the selection, and neither may happen for a host
 * session. Selecting a local session clears this.
 */
export const selectedHostSessionAtom = atomFamily((_workspacePath: string) => atom<string | null>(null));

/**
 * The rule for everything that asks which local session the person is
 * looking at: while a project shows a host session, none. The stored local
 * selection underneath is untouched, so it is exactly what it was when the
 * person returns to a local session.
 */
export function hostSessionShownIn(get: Getter, workspacePath: string | null): boolean {
  return !!workspacePath && get(selectedHostSessionAtom(workspacePath)) !== null;
}

/** `hostSessionShownIn` for the project this window shows. */
export const hostSessionShownAtom = atom((get) => hostSessionShownIn(get, get(activeWorkspacePathAtom)));

/**
 * The person asked to see something local in a project that shows a host
 * session (a tracker link, a feedback result): show the local selection again
 * first, so what opens is on screen. Writes memory only.
 */
export const leaveHostSessionViewAtom = atom(null, (_get, set, workspacePath: string) => {
  set(selectedHostSessionAtom(workspacePath), null);
});
