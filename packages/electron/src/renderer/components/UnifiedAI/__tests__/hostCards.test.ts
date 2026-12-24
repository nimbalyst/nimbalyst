// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  EMPTY_HOST_CARDS,
  beginHostAnswer,
  closedResultText,
  closedTitle,
  publicationFromHostSnapshot,
  WAITING_HOST_CARD_STATUS,
  reduceHostCards,
  refusalText,
  type HostAnswerResult,
  type HostCardsPublication,
  type HostCardsState,
  type HostDecisionCardView,
  type HostOutboxAnswerView,
} from '../hostCards';
import type { HostDecisionSettling } from '../../../../shared/hostDecisionSettling';
import type { HostConnectionView } from '../hostSessionStatus';
import { openWithoutCardText } from '../hostSessionStatus';
import { deriveHostOutbox, EMPTY_HOST_INTENTS } from '../hostSessionOutbox';
import { laterPromises, wordProblems } from './cardWords';

/**
 * The card reducer, one transition at a time. The seeded model over two
 * windows, main's settling and the outbox is `hostCardsModel.test.ts`; the
 * widgets on top of it are `hostCardWidgets.test.tsx`; real main and client
 * under it are `hostCardExits.test.ts`.
 */

/**
 * A card as main publishes it. `decision`: the decision a pair names (null:
 * unpaired); `raisedRowHeld`: the pair's raised row is held; `witness`:
 * unpaired, but held host rows show the host raised it.
 */
type CardShape = Partial<Omit<HostDecisionCardView, 'provenance'>> & { decision?: string | null; raisedRowHeld?: boolean; witness?: boolean };
const card = (over: CardShape = {}): HostDecisionCardView => {
  const { decision = 'd1', raisedRowHeld = true, witness = false, ...rest } = over;
  const provenance: HostDecisionCardView['provenance'] = decision ? { kind: 'paired', decisionId: decision, rowSeq: 2, raisedRowHeld } : witness ? { kind: 'hostWitness' } : { kind: 'noneInHeldRows' };
  return { toolCallId: 'q1', kind: 'askUserQuestion', provenance, decisionState: 'open', closedBy: null, callEnded: false, ...rest };
};

/** Main's publication counter: every `pub()` is one later publication. */
let mainSeq = 0;
function pub(over: Partial<HostCardsPublication> = {}): HostCardsPublication {
  return { watchId: 'w1', epoch: 'e1', label: 'lab', mainPubSeq: ++mainSeq, connectionReady: true, connectionCanSend: true, cards: [card()], outbox: [], settling: [], ...over };
}
const entry = (over: Partial<HostOutboxAnswerView> = {}): HostOutboxAnswerView => ({ id: 'a1', decisionId: 'd1', state: 'pending', createdAt: 1, active: true, wasSent: true, ...over });
const withEntries = (entries: HostOutboxAnswerView[], over: Partial<HostCardsPublication> = {}) => pub({ outbox: entries, ...over });
/** A reply main settled after every publication made so far. */
const after = () => ({ afterPubSeq: mainSeq });

function publish(state: HostCardsState, p: HostCardsPublication): HostCardsState {
  return reduceHostCards(state, { type: 'publication', pub: p });
}
function click(state: HostCardsState, body = 'yes', fresh = 'a1') {
  return beginHostAnswer(state, 'q1', body, fresh);
}
function reply(state: HostCardsState, command: { watchId: string; epoch: string; decisionId: string; answerId: string }, result: HostAnswerResult | { outcome: 'ipcError'; message: string }) {
  return reduceHostCards(state, { type: 'answerReply', ...command, result });
}
const status = (s: HostCardsState) => s.statuses.get('q1');
const ids = (c: { decisionId: string; answerId: string }) => ({ decisionId: c.decisionId, answerId: c.answerId });
const sent = (): HostDecisionSettling => ({ decisionId: 'd1', kind: 'answerSent' });

describe('host cards reducer', () => {
  it('G9: a queued answer later refused reopens the card with the refusal, and the next answer is a new one', () => {
    let s = publish(EMPTY_HOST_CARDS, pub());
    expect(status(s)).toEqual({ phase: 'open' });
    const first = click(s, 'yes', 'a1');
    s = first.state;
    expect(status(s)).toMatchObject({ phase: 'held', title: 'Sending' });
    s = reply(s, first.command!, { ...ids(first.command!), outcome: 'storeFailed', disposition: 'queued', message: 'Request a1 is saved and queued', ...after() });
    expect(status(s)).toEqual({ phase: 'held', title: 'Saved', text: 'Your answer is saved on this computer.' });
    expect(JSON.stringify(status(s))).not.toContain('a1');
    s = publish(s, withEntries([entry({ state: 'refused', refusal: { code: 'providerNotSignedIn' } })]));
    expect(status(s)).toEqual({ phase: 'open', note: 'The agent was not signed in on lab. You can answer again.' });
    const again = click(s, 'yes', 'a2');
    expect(again.command).toMatchObject({ answerId: 'a2' });
    expect(status(again.state)).toMatchObject({ phase: 'held' });
  });

  it('G10: a reply from an earlier watch changes nothing on the card its replacement shows closed', () => {
    let s = publish(EMPTY_HOST_CARDS, pub());
    const out = click(s);
    s = reduceHostCards(out.state, { type: 'reset' });
    s = publish(s, pub({ watchId: 'w2', cards: [card({ decisionState: 'notListed' })] }));
    expect(status(s)).toMatchObject({ phase: 'held', title: 'Closed' });
    expect(reply(s, out.command!, { ...ids(out.command!), outcome: 'notSent', message: 'lab is not reachable' })).toBe(s);
  });

  it('N8: a reply from an earlier epoch is dropped, and the epoch change clears this window’s attempts', () => {
    let s = publish(EMPTY_HOST_CARDS, pub());
    const out = click(s);
    s = publish(out.state, pub({ epoch: 'e2' }));
    expect(s.attempts.size).toBe(0);
    expect(reply(s, out.command!, { ...ids(out.command!), outcome: 'applied', state: 'answered', duplicate: false, ...after() })).toBe(s);
    // The same decision id drawn again in the new epoch, with a new answer out: the old epoch's reply still changes nothing.
    const again = click(s, 'yes', 'a2');
    expect(again.command).toMatchObject({ epoch: 'e2', answerId: 'a2' });
    expect(reply(again.state, out.command!, { ...ids(out.command!), outcome: 'decisionClosed', state: 'answered', ...after() })).toBe(again.state);
  });

  it('handoff: a reply speaks for the card until main’s first publication built after it, whatever that publication holds', () => {
    let s = publish(EMPTY_HOST_CARDS, pub());
    const out = click(s);
    s = reply(out.state, out.command!, { ...ids(out.command!), outcome: 'applied', state: 'answered', duplicate: false, ...after() });
    expect(status(s)).toEqual({ phase: 'held', title: 'Answer sent', text: 'lab received your answer.' });
    // A publication main built before the reply settled (delivered late, on another channel) does not end it.
    s = publish(s, pub({ mainPubSeq: mainSeq }));
    expect(status(s)).toMatchObject({ phase: 'held', title: 'Answer sent' });
    // The next one does, with no condition on its outbox, settling or state: here it holds nothing, and the card is open.
    s = publish(s, pub());
    expect(status(s)).toEqual({ phase: 'open' });
    expect(s.attempts.size).toBe(0);
  });

  it('handoff: when main’s publication after the reply already arrived, the reply holds nothing', () => {
    let s = publish(EMPTY_HOST_CARDS, pub());
    const out = click(s);
    const settledAt = mainSeq;
    // Main settled, then published (with its settling record) before the reply reached this window.
    s = publish(out.state, pub({ settling: [sent()] }));
    s = reply(s, out.command!, { ...ids(out.command!), outcome: 'applied', state: 'answered', duplicate: false, afterPubSeq: settledAt });
    expect(s.attempts.size).toBe(0);
    expect(status(s)).toMatchObject({ phase: 'held', title: 'Answer sent' });
    // Main's read ended: the next publication drops the record, and the card follows the host's state.
    expect(status(publish(s, pub()))).toEqual({ phase: 'open' });
  });

  it('a reply that names no publication holds nothing', () => {
    let s = publish(EMPTY_HOST_CARDS, pub());
    const out = click(s);
    s = reply(out.state, out.command!, { ...ids(out.command!), outcome: 'storeFailed', disposition: 'queued', message: 'q' });
    expect(s.attempts.size).toBe(0);
  });

  it('settling: main’s record holds every window that reads the publication, and its removal ends the hold in all of them (I11)', () => {
    const p1 = pub({ settling: [{ decisionId: 'd1', kind: 'closed', closedState: 'otherInFlight' }] });
    // Window A was watching; window B opened on this very publication.
    let a = publish(publish(EMPTY_HOST_CARDS, pub()), p1);
    let b = publish(EMPTY_HOST_CARDS, { ...p1, watchId: 'w2' });
    expect(status(a)).toEqual({ phase: 'held', title: 'Closed', text: 'When this answer arrived, another answer was already being delivered.' });
    expect(status(b)).toEqual(status(a));
    const p2 = pub();
    a = publish(a, p2);
    b = publish(b, { ...p2, watchId: 'w2' });
    expect(status(a)).toEqual({ phase: 'open' });
    expect(status(b)).toEqual({ phase: 'open' });
    // The host's state outranks the record: closed or delivering shows at once.
    expect(status(publish(EMPTY_HOST_CARDS, pub({ settling: [sent()], cards: [card({ decisionState: 'delivering' })] })))).toEqual({ phase: 'held', title: 'Being delivered', text: 'Your answer is being delivered to the agent.' });
    expect(status(publish(EMPTY_HOST_CARDS, pub({ settling: [{ decisionId: 'd1', kind: 'unknown' }], cards: [card({ decisionState: 'notListed' })] })))).toMatchObject({ phase: 'held', title: 'May or may not have been applied' });
    expect(status(publish(EMPTY_HOST_CARDS, pub({ settling: [{ decisionId: 'd1', kind: 'closed', closedState: 'cancelled', closedReason: 'superseded' }] })))).toEqual({ phase: 'held', title: 'Closed', text: 'Skipped: a new message was sent instead of answering.' });
  });

  it('C7: a same-id failure reopens with a note and reuses the id for the same body; a refusal does not', () => {
    let s = publish(EMPTY_HOST_CARDS, pub());
    const out = click(s, 'yes', 'a1');
    s = reply(out.state, out.command!, { ...ids(out.command!), outcome: 'notSent', message: 'lab is not reachable' });
    expect(status(s)).toEqual({ phase: 'open', note: 'Could not send your answer to lab. You can answer again.' });
    expect(click(s, 'yes', 'a2').command?.answerId).toBe('a1');
    expect(click(s, 'no', 'a2').command?.answerId).toBe('a2');
    const second = click(s, 'yes', 'a2');
    s = reply(second.state, second.command!, { ...ids(second.command!), outcome: 'answerRejected', detail: 'promptIdTaken', retry: 'never', ...after() });
    expect(status(s)).toEqual({ phase: 'open', note: 'lab refused this answer. You can answer again.' });
    expect(click(s, 'yes', 'a3').command?.answerId).toBe('a3');
    // A failure for good that is not about the answer: a new answer next time.
    const third = click(s, 'yes', 'a3');
    s = reply(third.state, third.command!, { ...ids(third.command!), outcome: 'notAccepted', message: 'The host did not accept this answer.', ...after() });
    expect(status(s)).toEqual({ phase: 'open', note: 'lab did not accept this answer. You can answer again.' });
    expect(click(s, 'yes', 'a4').command?.answerId).toBe('a4');
    // The call threw: whether it was sent is not known, and never said to be.
    const fourth = click(s, 'yes', 'a4');
    s = reply(fourth.state, fourth.command!, { outcome: 'ipcError', message: 'x' });
    expect(status(s)).toMatchObject({ phase: 'open', note: expect.stringMatching(/could not tell whether your answer reached lab/) });
    expect(click(s, 'yes', 'a5').command?.answerId).toBe('a4');
    // Another choice is another answer: what the note says holds for both.
    expect(click(s, 'no', 'a5').command?.answerId).toBe('a5');
    expect((status(s) as { note: string }).note).toMatch(/You can answer again\.$/);
  });

  it('N7b: a card refused as not this card is held until the next publication, then follows it', () => {
    let s = publish(EMPTY_HOST_CARDS, pub());
    const out = click(s);
    s = reply(out.state, out.command!, { ...ids(out.command!), outcome: 'notThisCard', message: 'This card no longer matches.', ...after() });
    expect(status(s)).toMatchObject({ phase: 'held', title: 'Updating' });
    s = publish(s, pub({ cards: [card({ raisedRowHeld: false })] }));
    expect(status(s)).toMatchObject({ phase: 'held', title: 'Asked earlier' });
    s = publish(s, pub());
    expect(status(s)).toEqual({ phase: 'open' });
  });

  it('N3 and N4: a card whose answer waits in the outbox is held in a fresh window, and every card while the outbox cannot be read', () => {
    expect(status(publish(EMPTY_HOST_CARDS, withEntries([entry()])))).toEqual({ phase: 'held', title: 'Saved, waiting for lab', text: 'Your answer is saved on this computer and waiting to reach lab.' });
    expect(status(publish(EMPTY_HOST_CARDS, withEntries([entry({ state: 'notConfirmed' })])))).toEqual({ phase: 'held', title: 'Waiting below', text: 'lab did not confirm this answer. See below the transcript.' });
    // A newer waiting entry outranks an older refused one.
    expect(status(publish(EMPTY_HOST_CARDS, withEntries([entry({ id: 'a0', state: 'refused', createdAt: 2 }), entry({ id: 'a1', createdAt: 1 })])))).toMatchObject({ phase: 'held' });
    expect(status(publish(EMPTY_HOST_CARDS, pub({ outbox: null })))).toMatchObject({ phase: 'held', title: 'Cannot confirm saved answers' });
  });

  it('G19 and G20: a pending entry says what the client is doing with it now, never that it was not sent', () => {
    // Ready, the client sending it (or reading its status): waiting to reach the host.
    expect(status(publish(EMPTY_HOST_CARDS, withEntries([entry({ active: true })])))).toMatchObject({ title: 'Saved, waiting for lab', text: 'Your answer is saved on this computer and waiting to reach lab.' });
    // Ready, not being sent, never sent: the strip below has the controls.
    expect(status(publish(EMPTY_HOST_CARDS, withEntries([entry({ active: false, wasSent: false })])))).toEqual({ phase: 'held', title: 'Waiting below', text: 'Your answer is saved on this computer and is not being sent right now. See below the transcript.' });
    // Ready, not being sent, a send record exists: the same words; the strip adds its own control.
    expect(status(publish(EMPTY_HOST_CARDS, withEntries([entry({ active: false, wasSent: true })])))).toEqual({ phase: 'held', title: 'Waiting below', text: 'Your answer is saved on this computer and is not being sent right now. See below the transcript.' });
    // Reconnecting (no current state): the client's pass sends it.
    expect(status(publish(EMPTY_HOST_CARDS, withEntries([entry({ active: false })], { connectionReady: false, cards: [card({ decisionState: 'unknown' })] })))).toMatchObject({ title: 'Saved, waiting for lab', text: 'Your answer is saved on this computer and waiting to reach lab.' });
    // A connection that sends nothing: points at the connection state.
    expect(status(publish(EMPTY_HOST_CARDS, withEntries([entry({ active: false })], { connectionReady: false, connectionCanSend: false, cards: [card({ decisionState: 'unknown' })] })))).toEqual({ phase: 'held', title: 'Saved on this computer', text: 'Your answer is saved on this computer. Nothing is sent to lab right now. See the connection status above.' });
    for (const st of [withEntries([entry({ active: false })]), withEntries([entry({ active: false, wasSent: false })])]) expect(JSON.stringify(status(publish(EMPTY_HOST_CARDS, st)))).not.toMatch(/was not sent|not sent to/);
  });

  it('a card is answerable only under a current state: with none (any connection) it says the current state is not loaded', () => {
    // Main publishes `unknown` whenever it certifies no current state: connecting, not ready, paused, unavailable.
    const at = (connection: HostConnectionView, extra: { unavailable?: string; paused?: 'evicted' | 'catchUp' } = {}) => status(publish(EMPTY_HOST_CARDS, publicationFromHostSnapshot('w1', {
      label: 'lab', epoch: 'e1', connection, state: null, decisionCards: [card({ decisionState: 'unknown' })], outbox: [], resolvedIds: [], pubSeq: ++mainSeq, ...extra,
    })));
    const unknown = { phase: 'held', title: 'Status unknown', text: 'Current state from lab is not loaded here. See the connection status above.' };
    for (const connection of [
      { state: 'ready' }, { state: 'connecting', attempt: 1 }, { state: 'connecting', attempt: 1, lastFailure: { code: 'storeUnreadable', message: 'x' } },
      { state: 'replacedHost', previousHostId: 'a', hostId: 'b' }, { state: 'unreachable', since: 1 }, { state: 'incompatible', action: 'updateHost', message: 'x' },
      { state: 'storeUnavailable', message: 'x' }, { state: 'closed' }, { state: 'stopped' },
    ] as HostConnectionView[]) expect(at(connection), JSON.stringify(connection)).toEqual(unknown);
    expect(at({ state: 'ready' }, { unavailable: 'unknownSession' })).toEqual(unknown);
    expect(at({ state: 'ready' }, { paused: 'evicted' })).toEqual(unknown);
    // Under a current state, an open card with its raised row held is answerable.
    expect(status(publish(EMPTY_HOST_CARDS, publicationFromHostSnapshot('w1', { label: 'lab', epoch: 'e1', connection: { state: 'ready' }, state: { status: 'waiting' }, decisionCards: [card()], outbox: [], resolvedIds: [], pubSeq: ++mainSeq })))).toEqual({ phase: 'open' });
    expect(WAITING_HOST_CARD_STATUS).toEqual({ ...unknown, text: 'Current state from the host is not loaded here. See the connection status above.' });
  });

  it('N5 and G15: a Send again result changes a card only as a note, and only for the watch and epoch it was started under', () => {
    let s = publish(EMPTY_HOST_CARDS, pub());
    const rejected = { decisionId: 'd1', answerId: 'a1', outcome: 'answerRejected' as const, detail: 'x', retry: 'never' as const };
    expect(reduceHostCards(s, { type: 'retryNote', watchId: 'w0', epoch: 'e1', result: rejected })).toBe(s);
    expect(reduceHostCards(s, { type: 'retryNote', watchId: 'w1', epoch: 'e0', result: rejected })).toBe(s);
    s = reduceHostCards(s, { type: 'retryNote', watchId: 'w1', epoch: 'e1', result: rejected });
    expect(status(s)).toEqual({ phase: 'open', note: 'lab refused this answer. You can answer again.' });
    // Anything else is main's to say (its settling record and outbox): no change here.
    const applied = { decisionId: 'd1', answerId: 'a1', outcome: 'applied' as const, state: 'answered' as const, duplicate: false };
    expect(reduceHostCards(s, { type: 'retryNote', watchId: 'w1', epoch: 'e1', result: applied })).toBe(s);
  });

  it('unverified: held until main’s next publication, and the same body after that reuses the id', () => {
    let s = publish(EMPTY_HOST_CARDS, pub());
    const out = click(s, 'yes', 'a1');
    s = reply(out.state, out.command!, { ...ids(out.command!), outcome: 'storeFailed', disposition: 'unverified', message: 'Could not confirm whether request a1 was saved', ...after() });
    expect(status(s)).toMatchObject({ phase: 'held', title: 'May or may not be saved' });
    s = publish(s, pub());
    expect(status(s)).toEqual({ phase: 'open' });
    expect(click(s, 'yes', 'a2').command?.answerId).toBe('a1');
  });

  it('keeps an unchanged status object across publications, and forgets cards no longer drawn', () => {
    const s1 = publish(EMPTY_HOST_CARDS, pub());
    const s2 = publish(s1, pub());
    expect(s2.statuses.get('q1')).toBe(s1.statuses.get('q1'));
    const out = click(s2);
    const s3 = publish(reply(out.state, out.command!, { ...ids(out.command!), outcome: 'notSent', message: 'x' }), pub({ cards: [] }));
    expect([s3.cards.size, s3.statuses.size, s3.attempts.size, s3.retryIds.size]).toEqual([0, 0, 0, 0]);
  });

  it('N6: a closed card says why in words, never raw JSON, for both kinds', () => {
    expect(closedTitle('{"outcome":"unknown","reason":null}')).toBe('May or may not have been applied');
    expect(closedResultText('askUserQuestion', '{"outcome":"unknown","reason":null}', 'lab')).toMatch(/whether it was applied is unknown/);
    expect(closedResultText('askUserQuestion', '{"outcome":"interrupted","reason":null}', 'lab')).toBe('This closed when lab restarted.');
    expect(closedResultText('exitPlanMode', '{"outcome":"interrupted","reason":null}', 'lab')).toBe('This closed when lab restarted.');
    expect(closedResultText('askUserQuestion', JSON.stringify({ cancelled: true, outcome: 'declined', reason: 'The person declined to answer' }), 'lab')).toBe('Declined.');
    expect(closedResultText('exitPlanMode', 'Plan approval cancelled: The person declined to answer', 'lab')).toBe('Declined.');
    expect(closedResultText('askUserQuestion', JSON.stringify({ cancelled: true, outcome: 'cancelled', reason: 'superseded' }), 'lab')).toBe('Skipped: a new message was sent instead of answering.');
    expect(closedResultText('askUserQuestion', '{"something":1}', 'lab')).toBe('lab closed this question.');
  });

  it('G23: a listed entry is live whatever ids main retains: a same-id retry is a new life (main leaves out finished leftovers itself)', () => {
    // The retried answer a1 is in flight, and main still lists a1 among the resolved ids of its earlier life.
    const p = publicationFromHostSnapshot('w1', { label: 'lab', epoch: 'e1', connection: { state: 'ready' }, state: null, decisionCards: [card()], outbox: [{ id: 'a1', op: 'answerDecision', state: 'pending', decisionId: 'd1', createdAt: 1, active: true, wasSent: true }], resolvedIds: ['a1'], failedIds: ['a1'], pubSeq: ++mainSeq });
    expect(status(publish(EMPTY_HOST_CARDS, p))).toMatchObject({ phase: 'held', title: 'Saved, waiting for lab' });
    // Its send record failed: not being sent, and still not hidden.
    const idle = publicationFromHostSnapshot('w1', { label: 'lab', epoch: 'e1', connection: { state: 'ready' }, state: null, decisionCards: [card()], outbox: [{ id: 'a1', op: 'answerDecision', state: 'pending', decisionId: 'd1', createdAt: 1, active: false, wasSent: false }], resolvedIds: ['a1'], pubSeq: ++mainSeq });
    expect(status(publish(EMPTY_HOST_CARDS, idle))).toMatchObject({ phase: 'held', title: 'Waiting below' });
  });

  it('G16: no free-form host or error text reaches a card, by any path', () => {
    const leak = 'SQLITE_BUSY decision:private-id blocked';
    const texts: string[] = [];
    const take = (st: HostCardsState) => texts.push(JSON.stringify(status(st)));
    // Entries (the refusal's code only reaches the card), and settling records (fixed fields).
    take(publish(EMPTY_HOST_CARDS, withEntries([entry({ state: 'refused', refusal: { code: 'internal' } })])));
    take(publish(EMPTY_HOST_CARDS, withEntries([entry({ state: 'needsUser' })])));
    take(publish(EMPTY_HOST_CARDS, pub({ settling: [{ decisionId: 'd1', kind: 'closed', closedState: 'other' }] })));
    // Replies: refused, notSent, notRecorded, notConfirmed, a cancelled reason, answerRejected, notAccepted.
    for (const result of [
      { outcome: 'refused' as const, refusal: { code: 'internal', message: leak } },
      { outcome: 'notSent' as const, message: leak },
      { outcome: 'notRecorded' as const, message: leak, ...after() },
      { outcome: 'notConfirmed' as const, message: leak, ...after() },
      { outcome: 'decisionClosed' as const, state: 'cancelled' as const, reason: leak, ...after() },
      { outcome: 'answerRejected' as const, detail: leak, retry: 'never' as const, ...after() },
      { outcome: 'notAccepted' as const, message: leak, ...after() },
    ]) {
      const s = publish(EMPTY_HOST_CARDS, pub());
      const out = click(s);
      take(reply(out.state, out.command!, { ...ids(out.command!), ...result } as never));
    }
    // A closed row: a cancelled reason, and a result that is not JSON.
    take(publish(EMPTY_HOST_CARDS, pub({ cards: [card({ decisionState: 'notListed', closedBy: { answered: false, result: JSON.stringify({ cancelled: true, outcome: 'cancelled', reason: leak }) } })] })));
    take(publish(EMPTY_HOST_CARDS, pub({ cards: [card({ decisionState: 'notListed', closedBy: { answered: false, result: leak } })] })));
    take(publish(EMPTY_HOST_CARDS, pub({ cards: [card({ kind: 'exitPlanMode', decisionState: 'notListed', closedBy: { answered: false, result: `Plan approval cancelled: ${leak}` } })] })));
    expect(texts).toHaveLength(13);
    for (const t of texts) {
      expect(t).not.toContain('SQLITE');
      expect(t).not.toContain('private-id');
      expect(t).not.toContain('blocked');
      // No em dashes in card words.
      expect(t).not.toContain('—');
    }
    expect(JSON.parse(texts[0])).toEqual({ phase: 'open', note: 'lab could not take the answer. You can answer again.' });
  });
});

/**
 * Invariant 4, mechanically: every held title is a function of the
 * publication plus a call out (`sending`) or a one-publication `handoff`.
 * Every state this builds (publications varied over each hold field, and
 * each attempt a reply can leave) is followed by one later publication whose
 * own hold fields are cleared; with no call out, every card is then open.
 * The titles seen must be exactly the known list, so a new held title that
 * this does not reach fails here.
 */
describe('every held title has an exit in the publication or a call', () => {
  const HELD_TITLES = [
    'Answer sent', 'Asked earlier', 'Being delivered', 'Cannot confirm saved answers', 'Closed', 'May or may not be saved',
    'May or may not have been applied', 'Not asked', 'Saved', 'Saved on this computer', 'Saved, waiting for lab', 'Sending',
    'Status unknown', 'Updating', 'Waiting below',
  ];
  const cards: CardShape[] = [
    {}, { decision: null }, { decision: null, callEnded: true }, { decision: null, witness: true },
    { decision: null, decisionState: 'notListed' }, { decision: null, callEnded: true, decisionState: 'notListed' }, { decision: null, witness: true, callEnded: true, decisionState: 'notListed' },
    { decision: null, decisionState: 'unknown', callEnded: true }, { decisionState: 'unknown' }, { decisionState: 'delivering' }, { raisedRowHeld: false },
    { decisionState: 'notListed' }, { decisionState: 'notListed', closedBy: { answered: true, result: '' } }, { decisionState: 'notListed', closedBy: { answered: false, result: '{"outcome":"unknown"}' } },
    { decisionState: 'unknown', closedBy: { answered: true, result: '' } },
  ];
  const settlings: HostDecisionSettling[][] = [[], [sent()], [{ decisionId: 'd1', kind: 'unknown' }], [{ decisionId: 'd1', kind: 'closed', closedState: 'unknown' }], [{ decisionId: 'd1', kind: 'closed', closedState: 'answered' }]];
  const outboxes: Array<HostOutboxAnswerView[] | null> = [
    [], null, [entry()], [entry({ active: false, wasSent: false })], [entry({ active: false })], [entry({ state: 'needsUser' })], [entry({ state: 'notConfirmed' })], [entry({ state: 'refused' })],
  ];
  const connections: Array<Partial<HostCardsPublication>> = [
    { connectionReady: true, connectionCanSend: true }, { connectionReady: false, connectionCanSend: true }, { connectionReady: false, connectionCanSend: false },
  ];
  const results: Array<HostAnswerResult | { outcome: 'ipcError'; message: string } | null> = [
    null,
    { decisionId: 'd1', answerId: 'a9', outcome: 'applied', state: 'answered', duplicate: false },
    { decisionId: 'd1', answerId: 'a9', outcome: 'appliedUnknown', duplicate: false },
    { decisionId: 'd1', answerId: 'a9', outcome: 'answerInFlight', byThisAnswer: false },
    { decisionId: 'd1', answerId: 'a9', outcome: 'decisionNotFound' },
    { decisionId: 'd1', answerId: 'a9', outcome: 'notRecorded', message: '' },
    { decisionId: 'd1', answerId: 'a9', outcome: 'notConfirmed', message: '' },
    { decisionId: 'd1', answerId: 'a9', outcome: 'storeFailed', disposition: 'queued', message: '' },
    { decisionId: 'd1', answerId: 'a9', outcome: 'storeFailed', disposition: 'unchanged', message: '' },
    { decisionId: 'd1', answerId: 'a9', outcome: 'storeFailed', disposition: 'unverified', message: '' },
    { decisionId: 'd1', answerId: 'a9', outcome: 'connectionClosed', message: '' },
    { decisionId: 'd1', answerId: 'a9', outcome: 'notThisCard', message: '' },
    { decisionId: 'd1', answerId: 'a9', outcome: 'answerRejected', detail: '', retry: 'sameId' },
    { decisionId: 'd1', answerId: 'a9', outcome: 'answerRejected', detail: '', retry: 'never' },
    { decisionId: 'd1', answerId: 'a9', outcome: 'refused', refusal: { code: 'busy', message: '', retry: 'never' } } as never,
    { decisionId: 'd1', answerId: 'a9', outcome: 'notAccepted', message: '' },
    { decisionId: 'd1', answerId: 'a9', outcome: 'storeFailed', disposition: 'notSaved', message: '' },
    { decisionId: 'd1', answerId: 'a9', outcome: 'notSent', message: '' },
    { outcome: 'ipcError', message: '' },
  ];

  /**
   * The rule for every card sentence (`cardWords.ts`): it names no control
   * and tells the person to use none; a present-tense claim about a decision
   * appears only under a current state (the card's decision state is known).
   */
  function promised(st: ReturnType<typeof status>, c: HostDecisionCardView, where: string) {
    const words = st?.phase === 'held' ? { title: st.title, text: st.text } : st?.phase === 'open' ? { text: st.note ?? '' } : { text: '' };
    expect(wordProblems(words, c.decisionState !== 'unknown'), where).toEqual([]);
  }

  it('clearing the publication’s own hold fields leaves every card open once no call is out', () => {
    const seen = new Set<string>();
    let checked = 0;
    const note = (s: HostCardsState) => { const st = status(s); if (st?.phase === 'held') seen.add(st.title); };
    const cleared = () => pub({ cards: [card()], outbox: [], settling: [], connectionReady: true, connectionCanSend: true });
    // No attempt, a call still out, or the attempt each reply leaves (from an open card).
    for (const variant of ['none', 'sending', ...results.filter((r) => r !== null)] as const) {
      let base = publish(EMPTY_HOST_CARDS, pub());
      if (variant !== 'none') {
        const out = click(base, 'yes', 'a9');
        base = out.state;
        if (variant !== 'sending') base = reply(base, out.command!, (variant.outcome === 'ipcError' ? variant : { ...variant, afterPubSeq: mainSeq }) as never);
      }
      note(base);
      for (const c of cards) for (const settling of settlings) for (const outbox of outboxes) for (const conn of connections) {
        // A publication built at the same point as the reply (not after it): a handoff still holds through it.
        const p = pub({ cards: [card(c)], settling, outbox, ...conn, mainPubSeq: mainSeq });
        const s = publish(base, p);
        note(s);
        promised(status(s), card(c), JSON.stringify({ variant, c, settling, outbox, conn }));
        if (s.attempts.get('d1')?.phase === 'sending') continue;
        const next = publish(s, cleared());
        expect(status(next), JSON.stringify({ variant, c, settling, outbox, conn })).toMatchObject({ phase: 'open' });
        checked++;
      }
    }
    // A call out holds only as Sending, or yields to the publication's own holds.
    const out = click(publish(EMPTY_HOST_CARDS, pub()), 'yes', 'a9');
    note(out.state);
    expect(status(publish(out.state, cleared()))).toEqual({ phase: 'held', title: 'Sending', text: 'Sending your answer to lab from this window.' });
    expect([...seen].sort()).toEqual(HELD_TITLES);
    expect(checked).toBeGreaterThan(1000);
  });
});

/**
 * What a card says when it has no host decision, or its raised row is not
 * held (live check, 2026-12-22, and review round 8: G27 to G29). A sentence
 * states a condition and at most points at a region that is always drawn;
 * it says what the host is doing only on a ready connection; and the
 * provider's result is shown as what happened only when this watch has the
 * host's state and nothing shows the host raised the call.
 */
describe('a card says only what its inputs establish', () => {
  const unasked = (over: CardShape = {}) => card({ decision: null, decisionState: 'notListed', kind: 'exitPlanMode', ...over });
  const offline = { connectionReady: false, connectionCanSend: true };

  it('a refusal, a settled "another answer" and the card shown before any publication say what was heard, not what is happening now', () => {
    const words = (st: unknown) => { const v = st as { title?: string; text?: string; note?: string } | undefined; return { title: v?.title, text: v?.text ?? v?.note ?? '' }; };
    expect(wordProblems(words(WAITING_HOST_CARD_STATUS), false)).toEqual([]);
    const settled = publish(EMPTY_HOST_CARDS, pub({ ...offline, settling: [{ decisionId: 'd1', kind: 'closed', closedState: 'otherInFlight' }] }));
    expect(wordProblems(words(status(settled)), false)).toEqual([]);
    for (const code of ['providerNotSignedIn', 'providerUnsupported', 'unknownSession', 'busy', 'notReady', undefined]) {
      const refused = publish(EMPTY_HOST_CARDS, withEntries([entry({ state: 'refused', refusal: { code } })]));
      expect(status(refused)?.phase).toBe('open');
      // That it can be answered is the open card's; the refusal itself was only heard.
      expect(wordProblems(words(status(refused)), true)).toEqual([]);
      expect(wordProblems({ text: refusalText(code, 'lab') }, false)).toEqual([]);
    }
  });

  it('every way a decision closed, and every note a strip action leaves, promises nothing about later', () => {
    for (const state of ['answered', 'declined', 'cancelled', 'expired', 'interrupted', 'unknown', 'unsupported', 'other']) {
      const result = JSON.stringify({ outcome: state });
      for (const kind of ['askUserQuestion', 'exitPlanMode']) expect(wordProblems({ title: closedTitle(result), text: closedResultText(kind, result, 'lab') }, false), state).toEqual([]);
    }
    for (const result of [{ outcome: 'answerRejected', detail: '', retry: 'sameId' }, { outcome: 'answerRejected', detail: '', retry: 'never' }, { outcome: 'refused', refusal: { code: 'busy' } }]) {
      const s = reduceHostCards(publish(EMPTY_HOST_CARDS, pub()), { type: 'retryNote', watchId: 'w1', epoch: 'e1', result: { decisionId: 'd1', answerId: 'a1', ...result } as never });
      const st = status(s) as { phase: string; note: string };
      expect(st).toMatchObject({ phase: 'open', note: expect.stringMatching(/You can answer again/) });
      expect(wordProblems({ text: st.note }, true)).toEqual([]);
    }
  });

  it('the check itself: a promise is one in any kept sentence, that the route tries again is true only while it is connecting, and a quoted cause is nobody\'s promise', () => {
    for (const text of ['Nimbalyst keeps trying.', 'Trying again by itself.']) {
      expect(laterPromises(text, 'connecting')).toEqual([]);
      for (const state of [null, 'unreachable', 'ready']) expect(laterPromises(text, state)).not.toEqual([]);
    }
    for (const text of ['It is not sent again.', 'Answering again resends the same answer.', 'It is checked at the next launch.', '1 request stays saved.', 'It will be sent.']) {
      for (const state of [null, 'connecting']) expect(laterPromises(text, state), text).not.toEqual([]);
    }
    expect(laterPromises('It was not saved. The reason given was: “the disk will be back by itself”', null)).toEqual([]);
  });

  it('a call the current state does not list and no held host row shows raised: the transcript once its result is held', () => {
    const s = publish(EMPTY_HOST_CARDS, pub({ cards: [unasked({ callEnded: true })] }));
    expect(status(s)).toEqual({ phase: 'transcript' });
    expect(click(s).command).toBeNull();
  });

  it('G28: with no current state, a provider result is not read as the outcome, connected or not', () => {
    const cached = unasked({ callEnded: true, decisionState: 'unknown', kind: 'askUserQuestion' });
    const unknown = { phase: 'held', title: 'Status unknown', text: 'Current state from lab is not loaded here. See the connection status above.' };
    expect(status(publish(EMPTY_HOST_CARDS, pub({ cards: [cached] })))).toEqual(unknown);
    expect(status(publish(EMPTY_HOST_CARDS, pub({ cards: [cached], ...offline })))).toEqual(unknown);
  });

  it('G33: what the held rows show and what the current state says are read apart; only an open decision is said to wait', () => {
    // The host raised it (a result row or answer prompt held), and the current state no longer lists it: closed history.
    const closed = { phase: 'held', title: 'Closed', text: 'This question was asked earlier on lab; how it closed is not in the messages loaded here.' };
    expect(status(publish(EMPTY_HOST_CARDS, pub({ cards: [unasked({ witness: true, callEnded: true, kind: 'askUserQuestion' })] })))).toEqual(closed);
    expect(status(publish(EMPTY_HOST_CARDS, pub({ cards: [card({ decisionState: 'notListed', raisedRowHeld: false })] })))).toEqual(closed);
    // Listed open now, its raised row not held (paired or not): asked earlier, waiting on the host.
    const earlier = { phase: 'held', title: 'Asked earlier', text: 'This question is waiting on lab, before the messages loaded here.' };
    expect(status(publish(EMPTY_HOST_CARDS, pub({ cards: [card({ raisedRowHeld: false })] })))).toEqual(earlier);
    expect(status(publish(EMPTY_HOST_CARDS, pub({ cards: [unasked({ decisionState: 'open', callEnded: true, kind: 'askUserQuestion' })] })))).toEqual(earlier);
    expect(status(publish(EMPTY_HOST_CARDS, pub({ cards: [unasked({ witness: true, decisionState: 'open', kind: 'askUserQuestion' })] })))).toEqual(earlier);
  });

  it('G29: a call not listed and raised by nothing held, with no result, says what the loaded messages show', () => {
    expect(status(publish(EMPTY_HOST_CARDS, pub({ cards: [unasked()] })))).toEqual({ phase: 'held', title: 'Not asked', text: 'The messages loaded here do not show lab asking this plan.' });
    expect(status(publish(EMPTY_HOST_CARDS, pub({ cards: [unasked({ decisionState: 'unknown' })], ...offline })))).toMatchObject({ phase: 'held', title: 'Status unknown' });
  });

  it('G27: an answer waiting below the transcript points there and names no control', () => {
    expect(status(publish(EMPTY_HOST_CARDS, withEntries([entry({ active: false })])))).toEqual({ phase: 'held', title: 'Waiting below', text: 'Your answer is saved on this computer and is not being sent right now. See below the transcript.' });
    expect(status(publish(EMPTY_HOST_CARDS, withEntries([entry({ state: 'needsUser' })])))).toEqual({ phase: 'held', title: 'Waiting below', text: 'lab did not confirm this answer. See below the transcript.' });
    expect(status(publish(EMPTY_HOST_CARDS, withEntries([entry({ state: 'notConfirmed' })])))).toEqual({ phase: 'held', title: 'Waiting below', text: 'lab did not confirm this answer. See below the transcript.' });
  });

  it('an answer the strip is sending again or checking says that, and points at the strip only while its controls are there', () => {
    const strip = (s: HostCardsState, action: 'sendAgain' | 'checkStatus' | null, offered = false) => reduceHostCards(s, { type: 'stripActions', actions: new Map(action ? [['a1', { running: [action], offered }]] : []) });
    for (const over of [{ state: 'needsUser' as const }, { state: 'notConfirmed' as const }, { active: false }]) {
      const s = publish(EMPTY_HOST_CARDS, withEntries([entry(over)]));
      const words = (action: 'sendAgain' | 'checkStatus' | null, offered = false) => { const st = status(strip(s, action, offered)); return st?.phase === 'held' ? `${st.title}: ${st.text}` : st?.phase; };
      expect(words(null)).toMatch(/See below the transcript/);
      expect(words('sendAgain')).toBe('Sending again: Sending your answer to lab again from this window.');
      expect(words('checkStatus')).toBe('Checking: Asking lab from this window whether your answer arrived.');
      // The other action is still offered there.
      expect(words('sendAgain', true)).toBe('Sending again: Sending your answer to lab again from this window. See below the transcript.');
      expect(words('checkStatus', true)).toMatch(/^Checking: .* See below the transcript\.$/);
      expect(strip(strip(s, 'sendAgain'), 'sendAgain')).toEqual(strip(s, 'sendAgain'));
      expect(status(strip(strip(s, 'sendAgain'), null))).toEqual(status(s));
    }
    // It changes no card that is not waiting in the strip: a refused answer's card stays answerable.
    const refused = publish(EMPTY_HOST_CARDS, withEntries([entry({ state: 'refused', refusal: { code: 'busy' } })]));
    expect(status(strip(refused, 'sendAgain'))).toEqual(status(refused));
  });

  it('a delivering answer is said to be delivered only under a current state', () => {
    expect(status(publish(EMPTY_HOST_CARDS, pub({ cards: [card({ decisionState: 'delivering' })] })))).toEqual({ phase: 'held', title: 'Being delivered', text: 'An answer is being delivered to the agent.' });
    expect(status(publish(EMPTY_HOST_CARDS, pub({ cards: [card({ decisionState: 'unknown' })], ...offline })))).toMatchObject({ phase: 'held', title: 'Status unknown' });
  });

  it('the note for an open decision with no card names no control and promises nothing about older messages', () => {
    expect(openWithoutCardText(['Color'])).toBe('The agent is waiting for an answer to "Color", asked before the messages loaded here.');
    expect(openWithoutCardText(['Color', 'Size'])).toBe('The agent is waiting for an answer to "Color", asked before the messages loaded here. The agent is waiting for an answer to "Size", asked before the messages loaded here.');
    // Main lists these only from a current state, so the note is said as current.
    expect(wordProblems({ text: openWithoutCardText(['Color', 'Size']) }, true)).toEqual([]);
  });

  it('every strip item\'s words pass the same checks', () => {
    let checked = 0;
    const states = ['pending', 'needsUser', 'notConfirmed', 'refused'] as const;
    for (const op of ['answerDecision', 'submitPrompt', 'createSession'] as const) for (const st of states) for (const active of [true, false]) for (const wasSent of [true, false]) for (const connectionReady of [true, false]) for (const readable of [true, false]) for (const acting of [false, true]) {
      const id = 'e1';
      const intents = { ...EMPTY_HOST_INTENTS, acting: acting ? [{ id, afterPubSeq: 1 }] : [] } as typeof EMPTY_HOST_INTENTS;
      const view = { connectionReady, outbox: readable ? [{ id, op, state: st, decisionId: 'd1', createdAt: 1, active, wasSent }] : null, resolvedIds: [], recordedIds: [], pubSeq: 2 } as never;
      const shown = deriveHostOutbox(intents, view, 'lab');
      for (const item of shown.items) { for (const text of [item.label, item.message ?? '']) expect(wordProblems({ text }, connectionReady), JSON.stringify(item)).toEqual([]); checked++; }
      if (shown.cannotTell) expect(wordProblems({ text: shown.cannotTell }, connectionReady)).toEqual([]);
    }
    expect(checked).toBeGreaterThan(100);
  });
});
