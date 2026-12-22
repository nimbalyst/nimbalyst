/**
 * What main publishes about a decision whose answer outcome reached it and
 * whose session state it is reading again (`HostSessionSnapshot.host.settling`).
 * Small fixed fields only: no host text, error text or ids beyond the
 * decision's own. Every window reads the same records from the same
 * publication; main removes each one when the state read asked after its
 * outcome finishes or gives up (see `HostConnections.ts`).
 */

/** How a decision closed, as far as a card's words go. */
export type HostSettlingClosedState = 'answered' | 'declined' | 'cancelled' | 'expired' | 'interrupted' | 'unknown' | 'unsupported' | 'otherInFlight' | 'notFound' | 'other';

/** Why a cancelled decision closed, classified; any other host reason is never shown. */
export type HostClosedReason = 'superseded' | 'stopped' | 'declined';

export interface HostDecisionSettling {
  decisionId: string;
  /** `answerSent`: the host took this answer. `closed`: the decision closed without it. `unknown`: it may or may not have been applied. */
  kind: 'answerSent' | 'closed' | 'unknown';
  closedState?: HostSettlingClosedState;
  closedReason?: HostClosedReason;
}

/** The host's reason for a question a new prompt skipped (decisionBroker `SUPERSEDED_REASON`). */
const SUPERSEDED_REASON = 'The person sent a new message instead of answering';
const DECLINED_REASON = 'The person declined to answer';

/** A host's free-form reason as one of the classes a card has words for; null for anything else. */
export function classifyClosedReason(reason: unknown): HostClosedReason | null {
  if (typeof reason !== 'string') return null;
  if (reason === SUPERSEDED_REASON || reason === 'superseded') return 'superseded';
  if (reason === DECLINED_REASON) return 'declined';
  if (/stopped/i.test(reason)) return 'stopped';
  return null;
}

const CLOSED_STATES = new Set<string>(['answered', 'declined', 'cancelled', 'expired', 'interrupted', 'unknown', 'unsupported']);

/** A host's closed state as a settling state; `other` for one this build has no words for. */
export function settlingClosedState(state: unknown): HostSettlingClosedState {
  return typeof state === 'string' && CLOSED_STATES.has(state) ? state as HostSettlingClosedState : 'other';
}

/** The fields of an answer outcome (`HostAnswerOutcome` in `hostClient.ts`) a settling record is made from. */
export interface HostSettlingOutcomeInput {
  decisionId: string;
  outcome: string;
  state?: string;
  byThisAnswer?: boolean;
  reason?: string;
}

/**
 * The settling record an answer outcome makes: only outcomes that say the
 * host took the answer, may have applied it, or closed the decision. Every
 * other outcome (a refusal, not recorded, not confirmed) leaves the decision
 * to the published state and outbox; main asks no read for it.
 */
export function settlingRecord(o: HostSettlingOutcomeInput): HostDecisionSettling | null {
  const decisionId = o.decisionId;
  switch (o.outcome) {
    case 'applied': return { decisionId, kind: 'answerSent' };
    case 'appliedUnconfirmed': return o.state === 'unknown' ? { decisionId, kind: 'unknown' } : { decisionId, kind: 'answerSent' };
    case 'appliedUnknown': return { decisionId, kind: 'unknown' };
    case 'answerInFlight': return o.byThisAnswer ? { decisionId, kind: 'answerSent' } : { decisionId, kind: 'closed', closedState: 'otherInFlight' };
    case 'decisionClosed': {
      const closedReason = classifyClosedReason(o.reason);
      return { decisionId, kind: 'closed', closedState: settlingClosedState(o.state), ...(closedReason ? { closedReason } : {}) };
    }
    case 'decisionNotFound': return { decisionId, kind: 'closed', closedState: 'notFound' };
    default: return null;
  }
}
