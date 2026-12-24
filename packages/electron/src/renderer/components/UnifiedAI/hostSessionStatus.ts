/**
 * What the host session view says about its connection and session, in plain
 * words, and which controls do something in that state. Pure.
 *
 * A host that is not ready never reads as an idle session: the line names the
 * reason, the composer is enabled only where a prompt is saved and sent by
 * itself once the host is reached (connected, or reconnecting on its own),
 * and Stop is enabled only while connected with a turn to stop. No Retry or
 * confirmation is offered here (they are on the Remote hosts settings page),
 * so nothing is shown that would do nothing.
 */

import { reasonGiven } from '../../../shared/remoteHostSentences';

/** A connection failure as the route reports it: its cause, and what to do about it outside the app. */
export interface HostFailureView {
  code: string;
  message: string;
  action?: string;
}

export type HostConnectionView =
  | { state: 'idle' }
  | { state: 'connecting'; attempt: number; lastFailure?: HostFailureView }
  | { state: 'ready'; binding?: unknown }
  | { state: 'replacedHost'; previousHostId: string; hostId: string; hostName?: string }
  | { state: 'incompatible'; action: 'updateHost' | 'updateClient'; message: string }
  | { state: 'unreachable'; since: number; lastFailure?: HostFailureView }
  | { state: 'closed' }
  /** `after: 'removalFailed'`: a removal stopped the route and then could not finish, so it is still configured. */
  | { state: 'stopped'; after?: 'removalFailed' }
  | { state: 'storeUnavailable'; message: string };

/** What a route's action says of a route that still tries by itself; not true of one that gave up. */
const TRIES_BY_ITSELF = /\s*Nimbalyst (?:keeps trying|reconnects and catches up by itself)\./;

/**
 * Why the last connect attempt failed, as a sentence. The route's own
 * failures are sentences of the app; what an error or a saved file said is
 * quoted as a past cause.
 */
export function failureSentence(failure: HostFailureView, label: string): string {
  switch (failure.code) {
    case 'storeUnreadable': return `What this computer saved for ${label} could not be read.${reasonGiven(failure.message)}`;
    case 'connectFailed': return `The connect attempt failed.${reasonGiven(failure.message)}`;
    default: return failure.message;
  }
}

/**
 * What to do about the failure a status carries, in the route's own words
 * (they name terminal commands and other machines, never a control of the
 * app), or null. That the route tries again by itself is said only while it
 * is connecting: every surface takes the action from here. `installed`: Nimbalyst's setup put the host there and starts
 * it, so "start it on that machine" is not the person's to do.
 */
export function failureAction(status: HostConnectionView, installed: boolean): string | null {
  if (status.state !== 'connecting' && status.state !== 'unreachable') return null;
  const failure = status.lastFailure;
  if (!failure?.action || (installed && failure.code === 'hostNotRunning')) return null;
  return (status.state === 'unreachable' ? failure.action.replace(TRIES_BY_ITSELF, '').trim() : failure.action) || null;
}

export interface HostSessionStatusInput {
  /** Null until the first snapshot arrives. */
  connection: HostConnectionView | null;
  label: string;
  sessionStatus: 'idle' | 'running' | 'waiting' | (string & {}) | null;
  unavailable?: string;
  paused?: 'evicted' | 'catchUp';
  /** Nimbalyst installed the host on that machine (`HostRouteView.installed`). */
  installed?: boolean;
  /** Why the watch could not start, from the renderer's listener. */
  watchError?: string | null;
}

export interface HostSessionStatusView {
  text: string;
  tone: 'ready' | 'working' | 'waiting' | 'problem' | 'pending';
  /** The composer sends (the prompt is saved and sent once the host is reached). */
  canSend: boolean;
  canStop: boolean;
  /** Older rows can be asked for. */
  canLoadOlder: boolean;
}

function time(ms: number): string {
  try {
    return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  } catch {
    return new Date(ms).toISOString();
  }
}

/** Why the host will not send this session, by its reason (`HostUnavailableReason`). */
function unavailableText(reason: string, label: string): string {
  switch (reason) {
    case 'unknownSession': return `${label} does not have this session.`;
    case 'notHost': return `This session is not one ${label} runs.`;
    case 'transcriptDisabled': return `${label} does not share the messages of this session.`;
    case 'busy': return `${label} was too busy to open this session.`;
    default: return `${label} could not open this session.`;
  }
}

export function hostSessionStatus(input: HostSessionStatusInput): HostSessionStatusView {
  const { connection, label } = input;
  const off = { canSend: false, canStop: false, canLoadOlder: false };
  if (input.watchError) return { text: `Could not open this session.${reasonGiven(input.watchError)}`, tone: 'problem', ...off };
  if (!connection) return { text: `Opening this session on ${label}…`, tone: 'pending', ...off };
  const action = failureAction(connection, !!input.installed);
  const advice = action ? ` ${action}` : '';
  switch (connection.state) {
    case 'ready': {
      if (input.unavailable) return { text: unavailableText(input.unavailable, label), tone: 'problem', ...off };
      const canStop = input.sessionStatus === 'running' || input.sessionStatus === 'waiting';
      if (input.paused) {
        const why = input.paused === 'evicted' ? 'too many sessions are open on this connection' : 'catching up took too long';
        return { text: `${label} stopped sending updates for this session because ${why}. Close and reopen it to resume.`, tone: 'problem', canSend: true, canStop, canLoadOlder: true };
      }
      switch (input.sessionStatus) {
        case 'running': return { text: `Working on ${label}`, tone: 'working', canSend: true, canStop, canLoadOlder: true };
        case 'waiting': return { text: 'Waiting for your answer', tone: 'waiting', canSend: true, canStop, canLoadOlder: true };
        case null: return { text: `Loading the session from ${label}…`, tone: 'pending', canSend: true, canStop: false, canLoadOlder: true };
        default: return { text: `Ready on ${label}`, tone: 'ready', canSend: true, canStop: false, canLoadOlder: true };
      }
    }
    case 'connecting':
      if (connection.lastFailure?.code === 'storeUnreadable') {
        return { text: `What this computer saved for ${label} could not be read, so nothing is being sent to it. Trying again by itself.${reasonGiven(connection.lastFailure.message)}`, tone: 'problem', ...off };
      }
      return connection.lastFailure
        ? { text: `Reconnecting to ${label}: ${failureSentence(connection.lastFailure, label)}${advice} Prompts you send now wait until it is back.`, tone: 'problem', canSend: true, canStop: false, canLoadOlder: false }
        : { text: `Connecting to ${label}…`, tone: 'pending', canSend: true, canStop: false, canLoadOlder: false };
    case 'unreachable':
      return { text: `Could not reach ${label} since ${time(connection.since)}.${connection.lastFailure ? ` ${failureSentence(connection.lastFailure, label)}${advice}` : ''} Showing what this computer saved.`, tone: 'problem', ...off };
    case 'replacedHost':
      return { text: `${label} now reaches a different Nimbalyst host. Nothing is sent to it until that change is confirmed.`, tone: 'problem', ...off };
    case 'incompatible':
      return { text: connection.message, tone: 'problem', ...off };
    case 'storeUnavailable':
      return { text: connection.message, tone: 'problem', ...off };
    case 'closed':
      return { text: `The connection to ${label} was closed.`, tone: 'problem', ...off };
    case 'stopped':
      if (connection.after === 'removalFailed') return { text: `Removing ${label} did not finish, and it is not connected.`, tone: 'problem', ...off };
      return { text: `Not connected to ${label}.`, tone: 'problem', ...off };
    case 'idle':
      return { text: `Not connected to ${label}.`, tone: 'problem', ...off };
  }
}

/** Main's paging facts for the rows held (`HostSessionSnapshot['host']['older']`). */
export interface HostOlderView {
  /** Exact once older rows were asked for; null when main does not know. */
  hasOlder: boolean | null;
  limitReached: boolean;
}

/** "Load earlier messages" is drawn. */
export function loadOlderDrawn(older: HostOlderView | null | undefined): boolean {
  return !!older && older.hasOlder !== false && !older.limitReached;
}

/**
 * The note for open decisions with no card (asked before the messages
 * loaded here). Main lists them only from a state it certified as current,
 * and only those that state lists open, so the note is said as current. It
 * names no control and promises nothing about older messages.
 */
export function openWithoutCardText(titles: readonly string[]): string {
  return titles.map((title) => `The agent is waiting for an answer to "${title}", asked before the messages loaded here.`).join(' ');
}
