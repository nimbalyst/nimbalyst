// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  deriveHostOutbox,
  EMPTY_HOST_INTENTS,
  reduceHostIntents,
  type HostIntentEvent,
  type HostIntentsState,
  type HostOutboxEntryView,
  type HostOutboxSnapshotPart,
  type HostQueueOutcome,
} from '../hostSessionOutbox';

/**
 * The composer's outbox model for a host session. Deterministic cases for
 * each rule, then a seeded sequence against a modelled host and store.
 */

const snap = (outbox: HostOutboxEntryView[] | null, extra: Partial<HostOutboxSnapshotPart> = {}): HostOutboxSnapshotPart => ({ outbox, resolvedIds: [], recordedIds: [], ...(outbox === null ? { outboxError: 'the file could not be read' } : {}), ...extra });
const entry = (id: string, state: HostOutboxEntryView['state'] = 'pending'): HostOutboxEntryView => ({ id, op: 'submitPrompt', state, sessionId: 's', createdAt: 1, ...(state !== 'pending' ? { message: 'lab has no record of this.' } : {}) });
const fail = (id: string, state: Extract<HostQueueOutcome, { ok: false }>['state']): HostQueueOutcome => ({ ok: false, id, state, message: `${state} for ${id}` });

function run(events: HostIntentEvent[], from: HostIntentsState = EMPTY_HOST_INTENTS) {
  let state = from;
  const cleared: string[] = [];
  let composerError: string | undefined;
  for (const event of events) {
    const result = reduceHostIntents(state, event);
    state = result.state;
    cleared.push(...result.clearComposer);
    if (result.composerError) composerError = result.composerError;
  }
  return { state, cleared, composerError };
}

describe('host session outbox: rules', () => {
  it('1: an outbox that cannot be read is shown as cannot tell, never as nothing waiting', () => {
    const { state } = run([{ type: 'submit', id: 'p1', text: 'one' }, { type: 'outcome', via: 'send', outcome: fail('p1', 'queued') }]);
    const shown = deriveHostOutbox(state, snap(null), 'lab');
    expect(shown.cannotTell).toMatch(/Cannot tell what is waiting to be sent to lab/);
    expect(shown.items.map((i) => i.status)).toEqual(['cannotTell']);
    expect(deriveHostOutbox(EMPTY_HOST_INTENTS, snap(null), 'lab').cannotTell).not.toBeNull();
    expect(deriveHostOutbox(EMPTY_HOST_INTENTS, snap([]), 'lab')).toEqual({ cannotTell: null, items: [], sending: false });
  });

  it('2: a prompt seen resolved is never offered again, whatever a later failed write says', () => {
    const resolved = run([
      { type: 'submit', id: 'p1', text: 'one' },
      { type: 'snapshot', view: snap([entry('p1', 'notConfirmed')]) },
      { type: 'snapshot', view: snap([entry('p1', 'notConfirmed')], { resolvedIds: ['p1'] }) },
      { type: 'outcome', via: 'action', outcome: fail('p1', 'notSaved') },
      // Main leaves out a leftover the client finished: the next snapshot does not list it.
      { type: 'snapshot', view: snap([]) },
    ]);
    expect(resolved.state.done).toContain('p1');
    expect(resolved.state.intents).toEqual([]);
    expect(deriveHostOutbox(resolved.state, snap([]), 'lab').items).toEqual([]);
    // G23: an entry main lists is live for its current life; a remembered done id never hides it (a same-id retry).
    expect(deriveHostOutbox(resolved.state, snap([{ ...entry('p1', 'pending'), op: 'answerDecision', active: false }], { connectionReady: true }), 'lab').items)
      .toEqual([expect.objectContaining({ id: 'p1', status: 'needsPerson', actions: ['sendAgain'] })]);
    // Recorded by the host (in its queue) counts as done too.
    const recorded = run([{ type: 'submit', id: 'p2', text: 'two' }, { type: 'snapshot', view: snap([], { recordedIds: ['p2'] }) }, { type: 'outcome', via: 'send', outcome: fail('p2', 'notSaved') }]);
    expect(recorded.cleared).toEqual(['p2']);
    expect(recorded.composerError).toBeUndefined();
    expect(deriveHostOutbox(recorded.state, snap([]), 'lab').items).toEqual([]);
  });

  it('3: not saved keeps the text in the composer; queued clears it and shows it waiting; unverified clears it and is never a fresh send', () => {
    const notSaved = run([{ type: 'submit', id: 'p1', text: 'one' }, { type: 'outcome', via: 'send', outcome: fail('p1', 'notSaved') }]);
    expect(notSaved).toMatchObject({ cleared: [], composerError: 'notSaved for p1' });
    expect(notSaved.state.intents).toEqual([]);

    const queued = run([{ type: 'submit', id: 'p1', text: 'one' }, { type: 'outcome', via: 'send', outcome: fail('p1', 'queued') }]);
    expect(queued.cleared).toEqual(['p1']);
    expect(deriveHostOutbox(queued.state, snap([entry('p1')]), 'lab').items).toEqual([expect.objectContaining({ id: 'p1', status: 'waiting', actions: [] })]);

    const unverified = run([{ type: 'submit', id: 'p1', text: 'one' }, { type: 'outcome', via: 'send', outcome: fail('p1', 'unverified') }]);
    expect(unverified.cleared).toEqual(['p1']);
    expect(deriveHostOutbox(unverified.state, snap([]), 'lab').items).toEqual([expect.objectContaining({ id: 'p1', status: 'unverified', text: 'one', actions: ['dismiss'] })]);
    // A call main could not classify is the same.
    expect(deriveHostOutbox(run([{ type: 'submit', id: 'p9', text: 'nine' }, { type: 'rejected', id: 'p9', via: 'send', message: 'boom' }]).state, snap([]), 'lab').items[0].status).toBe('unverified');

    // Unchanged after Send again: as it was.
    const unchanged = run([{ type: 'submit', id: 'p1', text: 'one' }, { type: 'snapshot', view: snap([entry('p1', 'needsUser')]) }, { type: 'outcome', via: 'action', outcome: fail('p1', 'unchanged') }]);
    expect(deriveHostOutbox(unchanged.state, snap([entry('p1', 'needsUser')]), 'lab').items).toEqual([expect.objectContaining({ id: 'p1', status: 'needsPerson', actions: ['sendAgain', 'checkStatus'] })]);
  });

  it('a send stays sending (composer disabled) until saved or answered, and a saved prompt never returns to the composer', () => {
    const out = run([{ type: 'submit', id: 'p1', text: 'one' }]);
    expect(deriveHostOutbox(out.state, snap([]), 'lab').sending).toBe(true);
    const saved = run([{ type: 'snapshot', view: snap([entry('p1')]) }, { type: 'outcome', via: 'send', outcome: fail('p1', 'notSaved') }], out.state);
    expect(saved.cleared).toEqual(['p1']);
    expect(saved.composerError).toBeUndefined();
  });

  it('shows outbox entries this window did not send, with actions only when they wait for the person', () => {
    const shown = deriveHostOutbox(EMPTY_HOST_INTENTS, snap([entry('a'), { ...entry('b', 'refused'), op: 'answerDecision' }]), 'lab');
    expect(shown.items.map((i) => [i.id, i.status, i.actions])).toEqual([['a', 'waiting', []], ['b', 'needsPerson', ['sendAgain', 'checkStatus']]]);
  });

  it('two actions on one entry: an older reply or a thrown call never ends the handoff the newer reply holds', () => {
    const answer = { ...entry('b', 'refused'), op: 'answerDecision' as const };
    const actions = (events: HostIntentEvent[]) => {
      const { state } = run([{ type: 'snapshot', view: snap([answer], { pubSeq: 4 }) }, ...events]);
      return deriveHostOutbox(state, snap([answer], { pubSeq: 4 }), 'lab').items.map((i) => i.actions);
    };
    // Send again ran (stamped 4); the Check status clicked before it comes back later, stamped 3.
    expect(actions([{ type: 'outcome', via: 'action', outcome: { ok: true, id: 'b', afterPubSeq: 4 } }, { type: 'outcome', via: 'action', outcome: { ...fail('b', 'needsUser'), afterPubSeq: 3 } }])).toEqual([[]]);
    expect(actions([{ type: 'outcome', via: 'action', outcome: { ok: true, id: 'b', afterPubSeq: 4 } }, { type: 'rejected', id: 'b', via: 'action', message: 'No outbox entry' }])).toEqual([[]]);
    // The publication built after the newer reply ends it.
    const { state } = run([{ type: 'snapshot', view: snap([answer], { pubSeq: 4 }) }, { type: 'outcome', via: 'action', outcome: { ok: true, id: 'b', afterPubSeq: 4 } }, { type: 'snapshot', view: snap([answer], { pubSeq: 5 }) }]);
    expect(state.acting).toEqual([]);
  });
});

/** mulberry32, so a failing seed replays. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('host session outbox: seeded sequences', () => {
  /**
   * A modelled host, store and main process. Each request has an owner:
   * this window's prompt (`mine`, with an intent), another window's prompt
   * (`other`, no intent here) or an answer (`answer`, op answerDecision, no
   * prompt intent). And a truth: `none` (nothing kept), `pending` or
   * `waiting` (an outbox entry, waiting for the host or for the person),
   * `ran` (resolved and removed), `stuck` (resolved, but its removal failed),
   * `failed` (refused for good and removed) or `failedStuck` (refused for
   * good, its removal failed). Main lists an entry only while its current
   * life is not finished per the client: a stuck leftover is left out, until
   * a client restart (memory gone) makes it a pending entry nobody is sending.
   * An answer id that settled can get a second life (a same-id retry): main
   * drops its retained record for the id when the new call starts. A pending
   * entry is `active` (the client is sending it) or not, and `wasSent` once a
   * send record was written. The connection is ready or not per snapshot.
   * Every reply carries main's publication count when it settled
   * (`afterPubSeq`), and main publishes after it; a reply can be delivered
   * after that publication. Send again on an entry that is gone rejects, as
   * the real client does. Main's settled ids drop the oldest ids that are no
   * longer listed. Snapshots can arrive late (an older `pubSeq` after a newer
   * one), and can be unreadable.
   *
   * Invariants after every step:
   * - D1: the composer is never enabled while holding the text of a prompt
   *   that was saved or ran (a fresh send would run it twice).
   * - D2: no item offers Send again or Check status for an entry life the
   *   reducer was shown done or failed (its own prompts: an ok outcome or a
   *   resolved or failed id; any entry: an id main listed as settled while
   *   that life was the current one). The oracle keeps its own record.
   * - D3: an unreadable outbox is shown as cannot tell.
   * - D4: an action is offered only for an entry the shown outbox lists as
   *   waiting for the person: not pending, or pending on a ready connection
   *   with the client not sending it; Check status only for one that was
   *   sent or waits for the person.
   * - D5 (I5): a prompt whose text left the composer, that this window was
   *   never shown done and did not dismiss, is shown with its text.
   * - D6 (liveness), at quiet points: main publishes (readable, ready), every
   *   reply still out is then delivered (after that publication), and then
   *   every item that needs the person offers an action, and no action is
   *   withheld by a strip handoff.
   *
   * A desktop restart resets this window, main's settled ids and the
   * client's finished leftovers together. Cannot produce: a host replaced
   * mid-send, two windows reducing the same snapshots in
   * different orders (each window here is one reducer).
   */
  type Truth = 'none' | 'pending' | 'waiting' | 'ran' | 'stuck' | 'failed' | 'failedStuck';
  type Owner = 'mine' | 'other' | 'answer';

  function runSeed(seed: number, steps: number, counts: Record<string, number>): void {
    const random = rng(seed);
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
    let state: HostIntentsState = EMPTY_HOST_INTENTS;
    const truth = new Map<string, Truth>();
    const owner = new Map<string, Owner>();
    /** Each id's current life (a same-id answer retry starts the next one). */
    const life = new Map<string, number>();
    const lifeKey = (id: string) => `${id}#${life.get(id) ?? 0}`;
    /** How a stuck entry was listed, and listed again after a client restart. */
    const stuckAs = new Map<string, 'pending' | 'notConfirmed'>();
    /** Stuck leftovers whose finished life the client forgot (a restart): listed again, pending, not sent by anyone. */
    const forgotten = new Set<string>();
    const active = new Set<string>();
    const wasSent = new Set<string>();
    let mainSettled: Array<{ id: string; failed: boolean; at: number }> = [];
    /** The oracle: every entry life the reducer was shown done or failed. Only grows. */
    const observedDone = new Set<string>();
    const observedResolved = new Set<string>();
    /** The lives each snapshot spoke for, by snapshot. */
    const livesOf = new WeakMap<HostOutboxSnapshotPart, Map<string, number>>();
    const inFlight: Array<{ id: string; via: 'send' | 'action'; decided: HostQueueOutcome | 'reject' }> = [];
    let composer: { text: string; id: string | null } = { text: '', id: null };
    const texts = new Map<string, string>();
    const left = new Set<string>();
    const dismissed = new Set<string>();
    let next = 0;
    let pubN = 0;
    let ready = true;
    let lastShown: HostOutboxSnapshotPart = snap([]);
    let late: HostOutboxSnapshotPart = snap([]);

    const listed = (id: string): HostOutboxEntryView | null => {
      const t = truth.get(id);
      const shownAs = t === 'pending' ? 'pending' : t === 'waiting' ? 'notConfirmed' : (t === 'stuck' || t === 'failedStuck') && forgotten.has(id) ? stuckAs.get(id)! : null;
      if (!shownAs) return null;
      const live = t === 'pending' || t === 'waiting';
      return { ...entry(id, shownAs), op: owner.get(id) === 'answer' ? 'answerDecision' : 'submitPrompt', active: live && shownAs === 'pending' && active.has(id), wasSent: wasSent.has(id) };
    };
    const currentSnap = (readable = true): HostOutboxSnapshotPart => {
      const view = snap(
        readable ? [...truth.keys()].map(listed).filter((e): e is HostOutboxEntryView => e !== null) : null,
        { resolvedIds: mainSettled.filter((r) => !r.failed).map((r) => r.id), failedIds: mainSettled.filter((r) => r.failed).map((r) => r.id), connectionReady: ready, pubSeq: ++pubN },
      );
      livesOf.set(view, new Map([...truth.keys()].map((id) => [id, life.get(id) ?? 0])));
      return view;
    };
    const settleTruth = (id: string, failed: boolean) => {
      const was = truth.get(id);
      active.delete(id);
      forgotten.delete(id);
      if (random() < 0.3 && (was === 'pending' || was === 'waiting')) { truth.set(id, failed ? 'failedStuck' : 'stuck'); stuckAs.set(id, was === 'pending' ? 'pending' : 'notConfirmed'); }
      else truth.set(id, failed ? 'failed' : 'ran');
      mainSettled.push({ id, failed, at: pubN });
    };
    const apply = (event: HostIntentEvent) => {
      if (event.type === 'snapshot' && !(typeof event.view.pubSeq === 'number' && event.view.pubSeq < state.lastPubSeq)) {
        const lives = livesOf.get(event.view);
        for (const id of [...event.view.resolvedIds, ...(event.view.failedIds ?? [])]) {
          observedDone.add(`${id}#${lives?.get(id) ?? 0}`);
          if (event.view.resolvedIds.includes(id)) observedResolved.add(id);
        }
      }
      if (event.type === 'outcome' && event.outcome.ok && owner.get(event.outcome.id) === 'mine') { observedDone.add(lifeKey(event.outcome.id)); observedResolved.add(event.outcome.id); }
      if (event.type === 'dismiss') dismissed.add(event.id);
      const result = reduceHostIntents(state, event);
      state = result.state;
      for (const id of result.clearComposer) left.add(id);
      if (composer.id && result.clearComposer.includes(composer.id)) composer = { text: '', id: null };
      if (result.composerError && composer.id) composer = { text: composer.text, id: null };
    };
    const show = (view: HostOutboxSnapshotPart) => {
      apply({ type: 'snapshot', view });
      // The view shows the newest snapshot it received.
      if ((view.pubSeq ?? 0) >= (lastShown.pubSeq ?? 0)) lastShown = view;
    };
    const deliver = (call: typeof inFlight[number]) => {
      if (call.decided === 'reject') apply({ type: 'rejected', id: call.id, via: call.via, message: 'lost' });
      else apply({ type: 'outcome', via: call.via, outcome: call.decided });
    };

    for (let step = 0; step < steps; step++) {
      const roll = random();
      const display = deriveHostOutbox(state, lastShown, 'lab');
      const quietStep = step % 25 === 24;
      if (quietStep) {
        // Main publishes after everything it settled; every reply still out arrives after that publication.
        ready = true;
        show(currentSnap());
        for (const call of inFlight.splice(0)) deliver(call);
      } else if (roll < 0.12 && !display.sending && composer.id === null) {
        const id = `p${++next}`;
        owner.set(id, 'mine');
        composer = { text: composer.text || `text ${id}`, id };
        texts.set(id, composer.text);
        apply({ type: 'submit', id, text: composer.text });
        // Decide what the save did, now.
        const r = random();
        let decided: HostQueueOutcome | 'reject';
        const after = { afterPubSeq: pubN };
        if (r < 0.2) { truth.set(id, 'none'); decided = { ...fail(id, 'notSaved'), ...after }; }
        else if (r < 0.3) { truth.set(id, random() < 0.5 ? 'none' : 'pending'); decided = { ...fail(id, 'unverified'), ...after }; }
        else if (r < 0.35) { truth.set(id, random() < 0.5 ? 'none' : 'pending'); decided = 'reject'; }
        else if (r < 0.45) { truth.set(id, 'none'); decided = { ...fail(id, 'failed'), ...after }; }
        else if (r < 0.6) { truth.set(id, 'pending'); decided = { ...fail(id, 'queued'), ...after }; }
        else { truth.set(id, 'pending'); decided = { ok: true, id, ...after }; }
        if (truth.get(id) === 'pending' && random() < 0.6) active.add(id);
        if (decided !== 'reject' && decided.ok) { wasSent.add(id); settleTruth(id, false); }
        inFlight.push({ id, via: 'send', decided });
      } else if (roll < 0.17) {
        // Another window's prompt, or an answer from a card: an entry with no prompt intent here.
        const id = random() < 0.5 ? `o${++next}` : `a${++next}`;
        owner.set(id, id.startsWith('o') ? 'other' : 'answer');
        truth.set(id, 'pending');
        if (random() < 0.6) active.add(id);
      } else if (roll < 0.2) {
        // A same-id retry of an answer that settled and was removed: a new life under the old id.
        const settled = [...truth.entries()].filter(([id, t]) => owner.get(id) === 'answer' && (t === 'ran' || t === 'failed'));
        if (settled.length > 0) {
          const [id] = pick(settled);
          life.set(id, (life.get(id) ?? 0) + 1);
          // Main drops its retained record before it calls the client.
          mainSettled = mainSettled.filter((r) => r.id !== id);
          truth.set(id, 'pending');
          wasSent.delete(id);
          if (random() < 0.5) active.add(id);
          counts.newLives++;
        }
      } else if (roll < 0.32 && inFlight.length > 0) {
        deliver(inFlight.splice(Math.floor(random() * inFlight.length), 1)[0]);
      } else if (roll < 0.42) {
        // An entry settles in the background: resolved, or refused for good.
        const pending = [...truth.entries()].filter(([, t]) => t === 'pending' || t === 'waiting');
        if (pending.length > 0) { const [id] = pick(pending); wasSent.add(id); settleTruth(id, random() < 0.3); }
      } else if (roll < 0.48) {
        // A pending entry comes to wait for the person, or the client stops or starts sending one.
        const pending = [...truth.entries()].filter(([, t]) => t === 'pending');
        if (pending.length > 0) {
          const [id] = pick(pending);
          const r = random();
          if (r < 0.4) { truth.set(id, 'waiting'); active.delete(id); wasSent.add(id); }
          else if (r < 0.7) active.delete(id);
          else { active.add(id); if (random() < 0.5) wasSent.add(id); }
        }
      } else if (roll < 0.5) {
        // The desktop restarts: the client forgets which leftovers it finished (they are listed again, and nothing
        // sends them), main forgets its settled ids, and this window starts with no memory and no calls out.
        for (const [id, t] of truth) if (t === 'stuck' || t === 'failedStuck') forgotten.add(id);
        active.clear();
        mainSettled = [];
        state = EMPTY_HOST_INTENTS;
        inFlight.length = 0;
        composer = { text: '', id: null };
        left.clear();
        observedDone.clear();
        observedResolved.clear();
        lastShown = snap([]);
        late = snap([]);
        counts.restarts++;
      } else if (roll < 0.53) {
        // Main's bound drops its oldest settled id that is no longer listed (every snapshot that could still arrive late lists it).
        const gone = mainSettled.find((r) => listed(r.id) === null && r.at < (late.pubSeq ?? 0));
        if (gone && random() < 0.5) mainSettled = mainSettled.filter((r) => r !== gone);
        if (random() < 0.5) ready = !ready;
      } else if (roll < 0.65) {
        const actionable = display.items.filter((i) => i.actions.includes('sendAgain') || i.actions.includes('checkStatus'));
        if (actionable.length > 0) {
          const item = pick(actionable);
          const t = truth.get(item.id);
          const kind = item.actions.includes('checkStatus') && random() < 0.4 ? 'checkStatus' : 'sendAgain';
          // What the action finds, by the truth now. An entry that is gone: the client rejects ("No outbox entry").
          let decided: HostQueueOutcome | 'reject';
          if (t === 'ran' || t === 'none' || t === 'failed' || t === undefined) decided = 'reject';
          else if (t === 'stuck' || t === 'failedStuck') { forgotten.delete(item.id); truth.set(item.id, t === 'stuck' ? 'ran' : 'failed'); decided = { ok: true, id: item.id }; }
          else if (kind === 'checkStatus') {
            // An answer's Check status is ok with its outcome; it may still wait for the person.
            if (truth.get(item.id) === 'pending') { truth.set(item.id, 'waiting'); active.delete(item.id); }
            decided = owner.get(item.id) === 'answer' ? { ok: true, id: item.id } : fail(item.id, 'needsUser');
          }
          else if (random() < 0.4) { wasSent.add(item.id); settleTruth(item.id, false); decided = { ok: true, id: item.id }; }
          else if (random() < 0.3) { truth.set(item.id, 'pending'); active.add(item.id); wasSent.add(item.id); decided = fail(item.id, 'queued'); }
          else decided = fail(item.id, pick(['unchanged', 'notConfirmed', 'needsUser'] as const));
          // Main stamps an action's reply with its publication count at settlement.
          if (decided !== 'reject') decided = { ...decided, afterPubSeq: pubN };
          inFlight.push({ id: item.id, via: 'action', decided });
        }
      } else if (roll < 0.9) {
        const r = random();
        if (r < 0.15) show(currentSnap(false));
        // A snapshot that arrives after a newer one: the reducer ignores it, and the view keeps the newer.
        else if (r < 0.3) show(late);
        else { late = lastShown; show(currentSnap()); }
      } else {
        const dismissable = display.items.filter((i) => i.actions.includes('dismiss'));
        if (dismissable.length > 0) apply({ type: 'dismiss', id: pick(dismissable).id });
      }

      const shown = deriveHostOutbox(state, lastShown, 'lab');
      const where = `seed ${seed} step ${step}`;
      // D1: an enabled composer holds only text that was never kept.
      if (!shown.sending && composer.text) {
        for (const [id, text] of texts) {
          if (text === composer.text) expect(truth.get(id), `D1 ${where} ${id}`).toBe('none');
        }
      }
      for (const item of shown.items) {
        if (item.status === 'notAccepted') counts.notAccepted++;
        if (item.actions.includes('sendAgain') || item.actions.includes('checkStatus')) {
          expect(observedDone.has(lifeKey(item.id)), `D2 ${where} ${item.id} life ${life.get(item.id) ?? 0} (${owner.get(item.id)})`).toBe(false);
          const e = lastShown.outbox?.find((x) => x.id === item.id);
          const waitsForPerson = !!e && (e.state !== 'pending' || (lastShown.connectionReady === true && !e.active));
          expect(waitsForPerson, `D4 ${where} ${item.id}`).toBe(true);
          if (e?.state === 'pending') counts.notBeingSent++;
          if ((life.get(item.id) ?? 0) > 0) counts.secondLifeOffered++;
          if (item.actions.includes('checkStatus')) expect(e!.state !== 'pending' || e!.wasSent, `D4 check ${where} ${item.id}`).toBe(true);
        }
      }
      // D3
      if (lastShown.outbox === null) expect(shown.cannotTell, `D3 ${where}`).not.toBeNull();
      // D5
      for (const id of left) {
        if (owner.get(id) !== 'mine' || observedResolved.has(id) || dismissed.has(id)) continue;
        const item = shown.items.find((i) => i.id === id);
        expect(item?.text, `D5 ${where} ${id} (${truth.get(id)})`).toBe(texts.get(id));
        if (truth.get(id) === 'failed' || truth.get(id) === 'failedStuck') counts.keptFailed++;
      }
      // D6
      if (quietStep) {
        counts.quiet++;
        expect(state.acting, `D6 ${where} withheld`).toEqual([]);
        for (const item of shown.items) {
          if (item.status === 'needsPerson') {
            counts.quietNeedsPerson++;
            expect(item.actions.length, `D6 ${where} ${item.id} needs the person and offers nothing`).toBeGreaterThan(0);
          }
        }
      }
    }
  }

  it('holds D1 to D6 for many seeds', () => {
    const counts = { notAccepted: 0, notBeingSent: 0, keptFailed: 0, newLives: 0, secondLifeOffered: 0, quiet: 0, quietNeedsPerson: 0, restarts: 0 };
    for (let seed = 1; seed <= 300; seed++) runSeed(seed, 200, counts);
    // The run reaches the situations D2, D4, D5 and D6 are about.
    for (const [k, v] of Object.entries(counts)) expect(v, k).toBeGreaterThan(0);
  });
});

describe('host session status (a host that is not ready)', () => {
  it('names the reason in plain words, never reads as idle, and enables only what works in that state', async () => {
    const { hostSessionStatus } = await import('../hostSessionStatus');
    const at = (connection: Parameters<typeof hostSessionStatus>[0]['connection'], sessionStatus: 'idle' | 'running' | null = 'idle') => hostSessionStatus({ connection, label: 'devbox', sessionStatus });
    const cases: Array<[ReturnType<typeof at>, RegExp, boolean, boolean]> = [
      // [view, text, canSend, canStop]
      [at({ state: 'ready' }), /^Ready on devbox$/, true, false],
      [at({ state: 'ready' }, 'running'), /^Working on devbox$/, true, true],
      [at({ state: 'connecting', attempt: 3, lastFailure: { code: 'hostNotRunning', message: 'Nimbalyst is not running on devbox.' } }, 'running'), /^Reconnecting to devbox: Nimbalyst is not running on devbox\. Prompts you send now wait/, true, false],
      [at({ state: 'connecting', attempt: 1 }), /^Connecting to devbox/, true, false],
      [at({ state: 'connecting', attempt: 2, lastFailure: { code: 'storeUnreadable', message: 'client.json could not be read' } }), /saved for devbox cannot be read, so nothing is sent until it can \(client\.json could not be read\)/, false, false],
      [at({ state: 'unreachable', since: 0, lastFailure: { code: 'authRefused', message: 'devbox refused the key.' } }, 'running'), /^Could not reach devbox since .*devbox refused the key\./, false, false],
      [at({ state: 'replacedHost', previousHostId: 'a', hostId: 'b' }), /now reaches a different Nimbalyst host/, false, false],
      [at({ state: 'storeUnavailable', message: 'Another Nimbalyst window or process is using this host\'s saved state.' }), /Another Nimbalyst window/, false, false],
      [at({ state: 'incompatible', action: 'updateHost', message: 'Update Nimbalyst on devbox.' }), /^Update Nimbalyst on devbox\.$/, false, false],
      [at(null), /^Opening this session on devbox/, false, false],
    ];
    for (const [view, text, canSend, canStop] of cases) {
      expect(view.text).toMatch(text);
      expect([view.canSend, view.canStop], view.text).toEqual([canSend, canStop]);
      if (!/^(Ready|Working)/.test(view.text)) expect(view.tone, view.text).not.toBe('ready');
    }
    expect(hostSessionStatus({ connection: { state: 'ready' }, label: 'devbox', sessionStatus: 'idle', unavailable: 'unknownSession' })).toMatchObject({ tone: 'problem', canSend: false, text: 'devbox does not have this session (unknownSession).' });
  });
});
