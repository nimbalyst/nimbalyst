/**
 * What a host session's projected transcript needs before the session view
 * shows it, decided from the host's own rows and session state. Pure apart
 * from the caller's pair map, which it updates.
 *
 * Decision cards. The host writes a decision's presentation rows
 * (`nimbalyst_tool_use` on raise, `nimbalyst_tool_result` on close) with
 * `metadata.decisionId`. The projector turns them into the tool call card a
 * widget answers. A card is paired with a decision only through the exact
 * presentation row that produced it:
 * - Claude: the card id is the provider's tool use id, which is the raised
 *   row's `content.id` (unique per call). The row with that id raised the
 *   decision. A raw id on two raised rows pairs neither.
 * - Codex: the card id is `nimtc|<raw id>|<createdAt>|<row seq>`, minted
 *   from the raised row itself (`buildCodexToolLookupId` in the parser), so
 *   the row is the one with that seq whose `content.id` is that raw id. Raw
 *   ids are reused across generations; the seq is not, within an epoch.
 * The pair is recorded in the caller's map the first time the card is seen
 * and never changed: a later pass that finds a different decision for the
 * card id (which the rules above make impossible) leaves the card paired as
 * first seen and not answerable. The map lives per watched session and
 * epoch (see `HostConnections`), so identity survives:
 * - a projection rebuild: card ids are rebuilt from the same rows;
 * - a front trim while the projector still holds the card: the pair stays,
 *   and the card is not answerable (`raisedRowHeld: false`) and says why;
 * - a range replacement in the same epoch: the same rows give the same ids
 *   and pairs; a card whose row is not in the new range is not answerable;
 * - an epoch change: the map is replaced, and every card of the old epoch is
 *   gone from the rebuilt projection.
 *
 * Two facts per card, computed apart (neither reads the other):
 * - `provenance`, from the rows and the pair map only: the exact row that
 *   raised the card's decision (`paired`), or host rows that show the host
 *   raised this call at some time (`hostWitness`: its result row, or an answer
 *   prompt naming it), or neither (`noneInHeldRows`). History, never a claim
 *   about now.
 * - `decisionState`, from the state main certified as current only (null
 *   otherwise: `unknown`): `open` or `delivering` while that state lists the
 *   decision, `notListed` once it does not.
 *
 * Host authority. The host's session state lists only open and delivering
 * decisions; a decision it does not list is closed, and the host's result row
 * says how. The card shows the host's state and the host's result, never a
 * provider row's: an open or delivering card has its result cleared, and a
 * closed card whose host result row is held shows that result. Only a
 * certified state can say a decision is open: with none, nothing does.
 *
 * Answer prompts. An answer given after its turn ended runs on the host as a
 * prompt (`decision:<decisionId>`); a host that marks it puts that id in the
 * input row's `metadata.promptId`. Only a row so marked, for a decision this
 * view has a presentation row or pair for, is left out of the view; the card
 * above already shows the answer. A row from a host that does not mark it
 * stays visible.
 *
 * Cost: one pass over the rows to index them, one over the messages.
 */

import type { HostSessionState, HostTranscriptEntry } from '@nimbalyst/collab-protocol';
import type { SessionData } from '@nimbalyst/runtime/ai/server/types';

type ViewMessage = SessionData['messages'][number];

export interface HostCardPair {
  decisionId: string;
  kind: string;
  /** Seq of the presentation row that raised the decision. */
  rowSeq: number;
}

/** What the held rows show of where a card came from. History only: never read from the session state. */
export type HostCardProvenance =
  /** Paired with the exact presentation row that raised this decision in this epoch. Only this kind names the decision. */
  | { kind: 'paired'; decisionId: string; rowSeq: number; raisedRowHeld: boolean }
  /** Unpaired, but held host rows (its result row, or an answer prompt naming it) show the host raised this call at some time. */
  | { kind: 'hostWitness' }
  /** No held host row and no pair shows the host raised this call. */
  | { kind: 'noneInHeldRows' };

/**
 * What the state main certified as current says of the card's decision now:
 * `unknown` when main certifies none (connecting, before an open's reply,
 * paused, unavailable, another boot or epoch).
 */
export type HostCardDecisionState = 'open' | 'delivering' | 'notListed' | 'unknown';

export interface HostDecisionCard {
  /** The card's tool call id, as the widget passes it to its host. */
  toolCallId: string;
  kind: string;
  provenance: HostCardProvenance;
  decisionState: HostCardDecisionState;
  /** How it closed, from the host's own result row when it is held (paired cards only). */
  closedBy: { answered: boolean; result: string } | null;
  /**
   * The call has its own result in the rows held (the provider's tool result,
   * before this view replaces it with the host's). For a call the host never
   * asked, this is what the transcript says happened.
   */
  callEnded: boolean;
}

export interface HostOpenDecisionWithoutCard {
  decisionId: string;
  kind: string;
  title: string;
}

export interface HostTranscriptView {
  messages: SessionData['messages'];
  decisionCards: HostDecisionCard[];
  /** Decisions the certified state lists open with no card in the messages (asked before the rows held); empty with no certified state. */
  openWithoutCard: HostOpenDecisionWithoutCard[];
  /** Answer prompts left out of the view, by decision id. */
  hiddenAnswerPrompts: string[];
}

const DECISION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
export const ANSWER_PROMPT_PREFIX = 'decision:';

function parse(content: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(content) as unknown;
    return value && typeof value === 'object' ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** The Codex card id's raw id and row seq, or null for any other id. */
function codexCardRow(cardId: string): { rawId: string; seq: number } | null {
  if (!cardId.startsWith('nimtc|')) return null;
  const parts = cardId.split('|');
  if (parts.length !== 4) return null;
  const seq = Number(parts[3]);
  if (!Number.isSafeInteger(seq)) return null;
  try {
    return { rawId: decodeURIComponent(parts[1]), seq };
  } catch {
    return null;
  }
}

interface Raised { decisionId: string; kind: string; rawId: string; seq: number }

/**
 * `current`: the session state main certified as a current observation of
 * this subscription (`HostConnections.certifiedState`), or null. Nothing else
 * may be passed: every claim about now on a card is read from it.
 */
export function decorateHostTranscript(
  messages: SessionData['messages'],
  rows: readonly HostTranscriptEntry[],
  current: HostSessionState | null,
  pairs: Map<string, HostCardPair> = new Map(),
): HostTranscriptView {
  // One pass over the rows.
  const raisedBySeq = new Map<number, Raised>();
  const raisedByRawId = new Map<string, Raised | null>();
  const resultByDecision = new Map<string, { answered: boolean; result: string }>();
  const answerPromptBySeq = new Map<number, string>();
  /** Raw ids on any host presentation row (raised or result). */
  const hostRowIds = new Set<string>();
  for (const row of rows) {
    const promptId = row.metadata?.promptId;
    if (row.direction === 'input' && typeof promptId === 'string' && promptId.startsWith(ANSWER_PROMPT_PREFIX)) {
      answerPromptBySeq.set(row.seq, promptId.slice(ANSWER_PROMPT_PREFIX.length));
      // An answer the host ran as a prompt names its decision (for Claude, the tool use id).
      hostRowIds.add(promptId.slice(ANSWER_PROMPT_PREFIX.length));
      continue;
    }
    const decisionId = row.metadata?.decisionId;
    if (typeof decisionId !== 'string') continue;
    const content = parse(row.content);
    if (!content) continue;
    if (typeof content.id === 'string') hostRowIds.add(content.id);
    if (typeof content.tool_use_id === 'string') hostRowIds.add(content.tool_use_id);
    if (content.type === 'nimbalyst_tool_use' && typeof content.id === 'string') {
      const kind = typeof row.metadata?.kind === 'string' ? row.metadata.kind : String(content.name ?? '');
      const raised: Raised = { decisionId, kind, rawId: content.id, seq: row.seq };
      raisedBySeq.set(row.seq, raised);
      raisedByRawId.set(content.id, raisedByRawId.has(content.id) ? null : raised);
    } else if (content.type === 'nimbalyst_tool_result') {
      const result = typeof content.result === 'string' ? content.result : JSON.stringify(content.result ?? null);
      // The host writes `is_error: false` only for an answered decision (decisionBroker `resultPresentation`).
      resultByDecision.set(decisionId, { answered: content.is_error === false, result });
    }
  }
  const listed = current ? new Map(current.decisions.map((d) => [d.decisionId, d.state] as const)) : null;
  const known = new Set<string>();
  for (const raised of raisedBySeq.values()) known.add(raised.decisionId);
  for (const pair of pairs.values()) known.add(pair.decisionId);

  // One pass over the messages.
  const cards: HostDecisionCard[] = [];
  const carded = new Set<string>();
  const seenCards = new Set<string>();
  const hidden: string[] = [];
  const out: ViewMessage[] = [];
  for (const message of messages) {
    const toolCall = message.toolCall;
    if (message.type === 'tool_call' && toolCall?.providerToolCallId && DECISION_TOOLS.has(toolCall.toolName)) {
      const cardId = toolCall.providerToolCallId;
      seenCards.add(cardId);
      const codex = codexCardRow(cardId);
      let candidate: Raised | null;
      if (codex) {
        const atSeq = raisedBySeq.get(codex.seq);
        candidate = atSeq && atSeq.rawId === codex.rawId ? atSeq : null;
      } else {
        candidate = raisedByRawId.get(cardId) ?? null;
      }
      const fixed = pairs.get(cardId);
      let pair: HostCardPair | null = fixed ?? null;
      let rowHeld = false;
      if (fixed) {
        rowHeld = candidate !== null && candidate.decisionId === fixed.decisionId && candidate.seq === fixed.rowSeq;
      } else if (candidate) {
        pair = { decisionId: candidate.decisionId, kind: candidate.kind, rowSeq: candidate.seq };
        pairs.set(cardId, pair);
        rowHeld = true;
      }
      const decisionId = pair?.decisionId ?? null;
      // Provenance: the rows and the pair map only.
      const provenance: HostCardProvenance = pair
        ? { kind: 'paired', decisionId: pair.decisionId, rowSeq: pair.rowSeq, raisedRowHeld: rowHeld }
        : hostRowIds.has(cardId) ? { kind: 'hostWitness' } : { kind: 'noneInHeldRows' };
      // Decision state: the certified state only. An unpaired card is looked up by its own id (a Claude
      // decision id is its tool use id; a Codex card id never equals a Codex decision id).
      const listedState = listed ? listed.get(decisionId ?? cardId) : undefined;
      const decisionState: HostCardDecisionState = !listed ? 'unknown' : listedState === 'open' || listedState === 'delivering' ? listedState : 'notListed';
      const closedBy = decisionId ? resultByDecision.get(decisionId) ?? null : null;
      const kind = pair?.kind ?? (toolCall.toolName === 'ExitPlanMode' ? 'exitPlanMode' : 'askUserQuestion');
      const callEnded = toolCall.result !== undefined && toolCall.result !== null && toolCall.result !== '';
      cards.push({ toolCallId: cardId, kind, provenance, decisionState, closedBy, callEnded });
      if (decisionId) carded.add(decisionId);
      else if (listedState !== undefined) carded.add(cardId);
      if (decisionId && (decisionState === 'open' || decisionState === 'delivering')) {
        if (toolCall.result !== undefined || toolCall.status !== 'running') {
          out.push({ ...message, toolCall: { ...toolCall, result: undefined, isError: undefined, status: 'running' } });
          continue;
        }
      } else if (decisionId && closedBy && (toolCall.result !== closedBy.result || toolCall.isError !== !closedBy.answered)) {
        out.push({ ...message, toolCall: { ...toolCall, result: closedBy.result, isError: !closedBy.answered, status: closedBy.answered ? 'completed' : 'error' } });
        continue;
      }
    }
    if (message.type === 'user_message' && typeof message.rawMessageId === 'number') {
      const answered = answerPromptBySeq.get(message.rawMessageId);
      if (answered !== undefined && known.has(answered)) {
        hidden.push(answered);
        continue;
      }
    }
    out.push(message);
  }
  // Pairs only for cards still drawn; a card that comes back is paired again from its row.
  for (const cardId of [...pairs.keys()]) if (!seenCards.has(cardId)) pairs.delete(cardId);

  // Only what the certified state lists open now; a decision being delivered is not waiting for an answer.
  const openWithoutCard = current
    ? current.decisions.filter((d) => d.state === 'open' && !carded.has(d.decisionId)).map((d) => ({ decisionId: d.decisionId, kind: d.kind, title: d.title }))
    : [];
  return { messages: out, decisionCards: cards, openWithoutCard, hiddenAnswerPrompts: hidden };
}
