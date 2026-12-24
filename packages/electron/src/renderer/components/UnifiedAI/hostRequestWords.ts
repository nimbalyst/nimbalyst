/**
 * The words for a request to a remote host that did not simply work, chosen
 * by what main said happened to it (`HostRequestOutcome`) and by the host's
 * refusal code. Pure.
 *
 * A sentence is kept on screen after its call ended, so it says only what was
 * established when the call ended, in the past tense, and promises nothing
 * about later. What is waiting now is the strip's to say, from the current
 * publication, and a kept one goes when a later publication shows its entry
 * changed or gone (`stillStands`). Nothing here names a control or tells the
 * person what to press; what the host, a saved file or an error said is at
 * most quoted (`remoteHostSentences.ts`).
 */

import { hostSaid, reasonGiven } from '../../../shared/remoteHostSentences';

/** Why a request to a host has not been done, as main or this window's own call said it. */
export interface HostRequestFailure {
  state: 'needsUser' | 'notConfirmed' | 'refused' | 'hostReplaced' | 'notSaved' | 'queued' | 'unchanged' | 'unverified' | 'outboxFull' | 'closed' | 'failed' | 'threw';
  refusal?: { code: string; message: string };
  /** The saved-state error, or what a call threw. */
  cause?: string;
}

/** Why the host refused a request, by its code; the host's own words only for a code with no sentence here. */
export function hostRefusalSentence(refusal: { code: string; message?: string } | undefined, label: string): string {
  switch (refusal?.code) {
    case 'providerNotSignedIn': return `The agent was not signed in on ${label}.`;
    case 'providerUnsupported': return `${label} could not run that agent.`;
    case 'busy': return `${label} was busy.`;
    case 'shuttingDown': return `${label} was shutting down.`;
    case 'notReady': return `${label} was not ready.`;
    case 'unknownSession': return `${label} did not have this session.`;
    case 'unknownProject': return `${label} did not have this folder open.`;
    case 'epochChanged': return `${label} restarted this session.`;
    case 'tooLarge': return `It was too large for ${label}.`;
    default: return `${label} did not accept it.${hostSaid(refusal?.message, label)}`;
  }
}

/** What became of a request, as one or two sentences. `what` starts one: "This prompt", "The session". */
export function hostFailureSentence(failure: HostRequestFailure, what: string, label: string): string {
  const reason = reasonGiven(failure.cause);
  switch (failure.state) {
    case 'notSaved': return `${what} was not saved or sent.${reason}`;
    case 'outboxFull': return `${what} was not saved or sent: too many requests for ${label} were already waiting on this computer.`;
    case 'failed': return `${what} was not accepted. ${hostRefusalSentence(failure.refusal, label)}`;
    case 'refused': return hostRefusalSentence(failure.refusal, label);
    case 'needsUser': return `${label} had no record of it when last asked.`;
    case 'notConfirmed': return `${label} had not confirmed it when last asked.`;
    case 'hostReplaced': return `It was kept for the host ${label} reached before.`;
    case 'queued': return `${what} was saved on this computer, but it was not sent then.${reason}`;
    case 'unchanged': return `${what} could not be updated on this computer, so it was not sent then.${reason}`;
    case 'unverified': return `Whether ${lowerFirst(what)} was saved on this computer could not be confirmed.${reason}`;
    case 'closed': return `The connection to ${label} closed before ${lowerFirst(what)} was confirmed.`;
    case 'threw': return `Nimbalyst could not tell whether that went through.${reason}`;
  }
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

// ---------------------------------------------------------------------------
// A kept outcome of a finished call
// ---------------------------------------------------------------------------

/** What a finished call about a saved request came to, kept on screen until a publication shows the request changed or gone. */
export interface KeptHostOutcome {
  failure: HostRequestFailure;
  /** How the request was listed right after the call; null until a publication built after it said. */
  mark: string | null;
}

/** A request that a readable publication does not list. */
export const REQUEST_GONE = 'gone';

/** How a publication lists a request, as one comparable value; `REQUEST_GONE` when it does not. */
export function requestMark(entry: { state: string; active?: boolean; wasSent?: boolean; refusal?: { code: string }; refusalCode?: string } | undefined): string {
  return entry ? [entry.state, !!entry.active, !!entry.wasSent, entry.refusal?.code ?? entry.refusalCode ?? ''].join(' ') : REQUEST_GONE;
}

/** Outcomes that say themselves that nothing is saved any more: the request being gone does not contradict them. */
const LEAVES_NOTHING: ReadonlySet<HostRequestFailure['state']> = new Set(['failed', 'notSaved', 'outboxFull']);

/** The kept outcome under a publication that lists its request as `mark`: the same object while nothing changed, null once it no longer stands. */
export function stillStands(kept: KeptHostOutcome, mark: string): KeptHostOutcome | null {
  if (mark === REQUEST_GONE && !LEAVES_NOTHING.has(kept.failure.state)) return null;
  if (kept.mark === null) return { ...kept, mark };
  return kept.mark === mark || mark === REQUEST_GONE ? kept : null;
}
