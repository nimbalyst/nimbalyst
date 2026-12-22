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

export type HostConnectionView =
  | { state: 'idle' }
  | { state: 'connecting'; attempt: number; lastFailure?: { code: string; message: string } }
  | { state: 'ready'; binding?: unknown }
  | { state: 'replacedHost'; previousHostId: string; hostId: string; hostName?: string }
  | { state: 'incompatible'; action: 'updateHost' | 'updateClient'; message: string }
  | { state: 'unreachable'; since: number; lastFailure?: { code: string; message: string } }
  | { state: 'closed' }
  | { state: 'stopped' }
  | { state: 'storeUnavailable'; message: string };

export interface HostSessionStatusInput {
  /** Null until the first snapshot arrives. */
  connection: HostConnectionView | null;
  label: string;
  sessionStatus: 'idle' | 'running' | 'waiting' | (string & {}) | null;
  unavailable?: string;
  paused?: 'evicted' | 'catchUp';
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

export function hostSessionStatus(input: HostSessionStatusInput): HostSessionStatusView {
  const { connection, label } = input;
  const off = { canSend: false, canStop: false, canLoadOlder: false };
  if (input.watchError) return { text: `Could not open this session: ${input.watchError}`, tone: 'problem', ...off };
  if (!connection) return { text: `Opening this session on ${label}…`, tone: 'pending', ...off };
  switch (connection.state) {
    case 'ready': {
      if (input.unavailable) return { text: `${label} does not have this session (${input.unavailable}).`, tone: 'problem', ...off };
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
        return { text: `What this computer saved for ${label} cannot be read, so nothing is sent until it can (${connection.lastFailure.message}). Trying again by itself.`, tone: 'problem', ...off };
      }
      return connection.lastFailure
        ? { text: `Reconnecting to ${label}: ${connection.lastFailure.message} Prompts you send now wait until it is back.`, tone: 'problem', canSend: true, canStop: false, canLoadOlder: false }
        : { text: `Connecting to ${label}…`, tone: 'pending', canSend: true, canStop: false, canLoadOlder: false };
    case 'unreachable':
      return { text: `Could not reach ${label} since ${time(connection.since)}.${connection.lastFailure ? ` ${connection.lastFailure.message}` : ''} Showing what this computer saved.`, tone: 'problem', ...off };
    case 'replacedHost':
      return { text: `${label} now reaches a different Nimbalyst host. Nothing is sent to it until that change is confirmed.`, tone: 'problem', ...off };
    case 'incompatible':
      return { text: connection.message, tone: 'problem', ...off };
    case 'storeUnavailable':
      return { text: connection.message, tone: 'problem', ...off };
    case 'closed':
      return { text: `The connection to ${label} was closed.`, tone: 'problem', ...off };
    case 'idle':
    case 'stopped':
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
