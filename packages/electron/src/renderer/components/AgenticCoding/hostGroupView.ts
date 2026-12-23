/**
 * What one remote host's group in the session list shows, in plain words.
 * Pure, so every state can be tested without the list around it.
 *
 * The group never reads "no sessions" unless the host itself just said so:
 * a list from this computer's cache with nothing in it is "cannot tell", a
 * cached list with sessions is marked as possibly out of date, and a host
 * that is not ready says why. Search is titles only.
 */

import { failureAction, failureSentence, type HostConnectionView } from '../UnifiedAI/hostSessionStatus';
import { hostFailureSentence, hostRefusalSentence, type HostRequestFailure } from '../UnifiedAI/hostRequestWords';
import { HOST_CONTROLS, hostSaid, reasonGiven } from '../../../shared/remoteHostSentences';
import type { HostInstall } from '../../../shared/remoteHostSetup';

export interface HostRouteView {
  routeId: string;
  label: string;
  status: HostConnectionView;
  error?: string;
  /** What the settings page shows of the host; optional so a list row needs none of it. */
  sshAlias?: string;
  remoteFolder?: string;
  /** The name the host gave in its hello, once reached. */
  hostName?: string | null;
  /** The folder's project on the host, once registered; null until then. */
  projectId?: string | null;
  /** The folder is being registered on the host now. */
  projectRegistering?: boolean;
  /** The host refused the folder: its reason. */
  projectError?: string;
  /** Unconfirmed requests saved on this computer; null when that cannot be read. */
  outbox?: number | null;
  /** Of `outbox`, those the client sends by itself once connected. */
  outboxPending?: number | null;
  /** Of `outbox`, those not sent by themselves that belong to no session (a create the host refused). */
  outboxNoSession?: number | null;
  /** Of `outboxPending`, those the client is not sending although it is connected. */
  outboxIdle?: number | null;
  /** The new sessions asked for and not made yet, in the order they were asked for; null when that cannot be read. */
  pendingCreates?: HostPendingCreateView[] | null;
  /** A host this route reached before still has requests saved on this computer that it had not confirmed; they are not sent again. */
  earlierHostsUnsent?: boolean;
  /** Main acts on Retry in this state (main's `retryActs`); the page offers Retry exactly then. */
  retryActs?: boolean;
  /** Nimbalyst's setup installed the host this route runs, and which version. */
  installed?: HostInstall;
}

/** One saved new-session request (main's `HostPendingCreate`). */
export interface HostPendingCreateView {
  id: string;
  provider: string;
  /** Its first prompt, when it has one. */
  text?: string;
  createdAt: number;
  state: 'pending' | 'needsUser' | 'notConfirmed' | 'refused';
  /** The client is sending it, or asking about it, now. */
  active: boolean;
  refusalCode?: string;
}

/** One host session as the list shows it (from `remote-hosts:list-sessions`). */
export interface HostSessionRowData {
  sessionKey: string;
  routeId: string;
  title: string;
  provider: string;
  status: string;
  openDecisions: number;
  queued: number;
  updatedAt: number;
}

export type HostSessionListState =
  | { phase: 'loading' }
  | { phase: 'loaded'; keys: string[]; cached: boolean; error?: string }
  | { phase: 'failed'; error: string };

export interface HostGroupLine {
  text: string;
  tone: 'pending' | 'problem' | 'muted';
}

export interface HostGroupView {
  /** Why the host is not ready, or null when it is. */
  connection: HostGroupLine | null;
  /** What is known about the list itself, or null when the rows say it all. */
  note: HostGroupLine | null;
  /** The sessions to show, in the host's order, filtered by the search. */
  keys: string[];
  /** The rows may not match the host right now. */
  stale: boolean;
  /** A new session can be asked for (the host is ready). */
  canCreate: boolean;
  /** Search hides the group: the host's own list has no title that matches. */
  hidden: boolean;
}

function time(ms: number): string {
  try {
    return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  } catch {
    return new Date(ms).toISOString();
  }
}

/** Why a host is not ready, or null when it is. */
export function hostRouteNotice(status: HostConnectionView, label: string, listLoading: boolean): HostGroupLine | null {
  switch (status.state) {
    case 'ready':
      return null;
    case 'connecting':
      if (status.lastFailure?.code === 'storeUnreadable') return { text: `What this computer saved for ${label} could not be read. Trying again by itself.${reasonGiven(status.lastFailure.message)}`, tone: 'problem' };
      return status.lastFailure
        ? { text: `Reconnecting to ${label}: ${failureSentence(status.lastFailure, label)}`, tone: 'problem' }
        : { text: `Connecting to ${label}…`, tone: 'pending' };
    case 'unreachable':
      return { text: `Could not reach ${label} since ${time(status.since)}.${status.lastFailure ? ` ${failureSentence(status.lastFailure, label)}` : ''}`, tone: 'problem' };
    case 'replacedHost':
      return { text: `${label} now reaches a different Nimbalyst host. Nothing is sent to it until that change is confirmed.`, tone: 'problem' };
    case 'incompatible':
    case 'storeUnavailable':
      return { text: status.message, tone: 'problem' };
    case 'closed':
      return { text: `The connection to ${label} was closed.`, tone: 'problem' };
    case 'idle':
      // Started; its first attempt is the next step.
      return { text: `Connecting to ${label}…`, tone: 'pending' };
    case 'stopped':
      // Listing the sessions starts the connection; until it has, there is nothing to report.
      if (status.after === 'removalFailed') return { text: `Removing ${label} did not finish, and it is not connected.`, tone: 'problem' };
      return listLoading ? null : { text: `Not connected to ${label}.`, tone: 'problem' };
  }
}

/** One new session asked for and not made yet, as a line of its host's group. */
export interface HostPendingCreateLine {
  id: string;
  title: string;
  text: string;
  tone: HostGroupLine['tone'];
  /** Asks for the same session again under the same request id, so the host never makes two; null when there is nothing to do by hand. */
  sendAgain: { label: string; enabled: boolean } | null;
}

/** `sending`: the requests this window is sending again now. */
export function hostPendingCreateLines(route: HostRouteView, sending: readonly string[]): HostPendingCreateLine[] {
  const { label } = route;
  const ready = route.status.state === 'ready';
  return (route.pendingCreates ?? []).map((create) => {
    const provider = PROVIDER_LABELS[create.provider] ?? create.provider;
    const firstLine = create.text?.trim().split('\n', 1)[0];
    const line = { id: create.id, title: firstLine || (provider ? `New ${provider} session` : 'New session') };
    const again = { label: HOST_CONTROLS.sendAgain, enabled: true };
    const mine = sending.includes(create.id);
    const sendAgain = mine ? { label: 'Sending again…', enabled: false } : ready && !(create.state === 'pending' && create.active) ? again : null;
    if (create.state === 'pending') {
      if (ready && (create.active || mine)) return { ...line, text: `Asking ${label} for this session…`, tone: 'pending', sendAgain };
      return { ...line, text: ready ? 'Saved on this computer; not being sent right now.' : `Saved on this computer; ${label} has not confirmed it yet.`, tone: 'muted', sendAgain };
    }
    if (create.state === 'refused') return { ...line, text: `Not created. ${hostRefusalSentence(create.refusalCode ? { code: create.refusalCode } : undefined, label)}`, tone: 'problem', sendAgain };
    return { ...line, text: `Saved on this computer; ${label} had not confirmed it when last asked.`, tone: 'problem', sendAgain };
  });
}

/** The search as it is matched; empty when nothing is searched for. */
export const searchText = (query: string) => query.trim().toLowerCase();

/** The sessions a search shows, by title. */
export function matchingKeys(keys: string[], q: string, titleOf: (sessionKey: string) => string | undefined): string[] {
  return q ? keys.filter((key) => (titleOf(key) ?? '').toLowerCase().includes(q)) : keys;
}

export function hostGroupView(
  route: HostRouteView,
  list: HostSessionListState,
  query: string,
  titleOf: (sessionKey: string) => string | undefined,
): HostGroupView {
  const label = route.label;
  const notice = hostRouteNotice(route.status, label, list.phase === 'loading');
  const action = failureAction(route.status, !!route.installed);
  const connection = notice && action ? { ...notice, text: `${notice.text} ${action}` } : notice;
  const canCreate = route.status.state === 'ready';
  const q = searchText(query);
  const base = { connection, canCreate, hidden: false };
  if (list.phase === 'loading') return { ...base, note: { text: `Loading sessions from ${label}…`, tone: 'pending' }, keys: [], stale: false };
  if (list.phase === 'failed') return { ...base, note: { text: `The sessions on ${label} could not be listed.${reasonGiven(list.error)}`, tone: 'problem' }, keys: [], stale: false };
  const keys = matchingKeys(list.keys, q, titleOf);
  // The error is the connection's reason when the connection line already says it.
  const why = connection ? '' : reasonGiven(list.error);
  if (list.cached) {
    if (list.keys.length === 0) return { ...base, note: { text: `Cannot tell which sessions ${label} has.${why}`, tone: 'problem' }, keys: [], stale: true };
    if (q && keys.length === 0) return { ...base, note: { text: `No saved session title matches. This saved list may be out of date.`, tone: 'muted' }, keys, stale: true };
    return { ...base, note: { text: `Saved on this computer; may be out of date.${why}`, tone: 'muted' }, keys, stale: true };
  }
  // A list the host gave. It may have changed since if the connection is gone.
  const stale = connection !== null;
  if (keys.length === 0) {
    if (q) return { ...base, note: null, keys, stale, hidden: true };
    return { ...base, note: { text: stale ? `${label} had no sessions when last reached.` : `No sessions on ${label} yet.`, tone: 'muted' }, keys, stale };
  }
  return { ...base, note: stale ? { text: 'May be out of date until the host is reached again.', tone: 'muted' } : null, keys, stale };
}

/** A provider the host reports, and whether a session can be started with it. */
export interface HostProviderChoice {
  provider: string;
  label: string;
  available: boolean;
  /** For a provider that cannot be used: why. For one whose sign-in is not checked: says so. The host's own words are quoted. */
  detail?: string;
}

export interface HostProviderStatusLike {
  provider: string;
  installed: boolean;
  signIn: 'signedIn' | 'notSignedIn' | 'unknown';
  detail?: string;
}

const PROVIDER_LABELS: Record<string, string> = { 'claude-code': 'Claude Code', 'openai-codex': 'Codex' };

/**
 * Offered: installed and not reported as signed out. `unknown` sign-in (a
 * provider with no cheap check) is offered with that said, since refusing it
 * would make that provider impossible to start.
 */
export function hostProviderChoices(providers: HostProviderStatusLike[], hostLabel: string): HostProviderChoice[] {
  return providers.map((p) => {
    const label = PROVIDER_LABELS[p.provider] ?? p.provider;
    const said = hostSaid(p.detail, hostLabel);
    if (!p.installed) return { provider: p.provider, label, available: false, detail: `Not installed on ${hostLabel}.${said}` };
    if (p.signIn === 'notSignedIn') return { provider: p.provider, label, available: false, detail: `Not signed in on ${hostLabel}.${said}` };
    if (p.signIn === 'unknown') return { provider: p.provider, label, available: true, detail: `Sign-in is not checked until the first prompt.${said}` };
    return { provider: p.provider, label, available: true, ...(said ? { detail: said.trim() } : {}) };
  });
}

/** What became of a `remote-hosts:create-session` call, for the person. */
export type HostCreateOutcome =
  | { ok: true; sessionKey: string }
  | { ok: false; id?: string; state?: HostRequestFailure['state']; message?: string; cause?: string; refusal?: { code: string; message: string } };

export function hostCreateMessage(outcome: HostCreateOutcome, label: string): { created: string | null; message: string | null } {
  if (outcome.ok) return { created: outcome.sessionKey, message: null };
  switch (outcome.state) {
    case undefined:
      return { created: null, message: `The session was not created.${reasonGiven(outcome.message)}` };
    case 'notSaved':
      return { created: null, message: `The session was not created.${reasonGiven(outcome.cause ?? outcome.message)}` };
    case 'unverified':
      return { created: null, message: `This computer could not confirm the request was saved.${reasonGiven(outcome.cause)}` };
    case 'refused':
    case 'failed':
      return { created: null, message: `The session was not created. ${hostRefusalSentence(outcome.refusal, label)}` };
    default:
      return { created: null, message: hostFailureSentence({ ...outcome, state: outcome.state }, 'The request for a new session', label) };
  }
}
