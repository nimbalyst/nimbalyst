/**
 * What the composer of a host session shows about prompts it sent: one pure
 * reducer over what this window did (its intents) and one pure derivation
 * that merges them with what main reports (the session's outbox entries,
 * resolved ids and the host's session state). The host session view keeps
 * the state in `hostIntentsAtom(sessionKey)`; nothing here talks to IPC.
 *
 * Rules (each held by `hostSessionOutbox.test.ts`):
 * - The composer keeps the text while a send is out and is disabled. It is
 *   cleared once the prompt is saved (seen in the outbox, or any outcome
 *   other than "not saved"), resolved, or recorded by the host. Only a send
 *   that saved nothing (`notSaved`, `outboxFull`, a host refusal) leaves the
 *   text there to send again; that is the only way a new id is minted for
 *   the same text.
 * - Done is final for this window's prompts. A prompt id seen resolved (an
 *   `ok` outcome, `resolvedIds`, or the host's queue, turn or last turn) is
 *   never offered Send again or Check status, and a later failed write for
 *   it changes nothing; the id is kept for as long as an intent with it
 *   exists, whatever main later forgets. A listed entry is a different
 *   matter: whether it is a finished leftover is the client's knowledge for
 *   the entry's current life, and main leaves those out, so every listed
 *   entry is live (a same-id retry of an answer is a new life under an old
 *   id, and remembered ids never hide it).
 * - A strip action's reply is a one-publication handoff
 *   (`publicationHandoff.ts`): its entry's actions are withheld only until
 *   main's publication built after the reply, and not at all when that
 *   publication was consumed first.
 * - Unknown is not empty. When main cannot read the outbox the view says it
 *   cannot tell, and no item is shown as not saved.
 * - "May or may not be saved" (`unverified`, or a call that failed in a way
 *   main could not classify) is never offered as a fresh send; the text is
 *   shown so the person can decide, with Dismiss and, once the outbox shows
 *   the entry, its own actions.
 * - Send again and Check status are offered only for an entry the outbox
 *   lists in a state that waits for the person: needs the person, not
 *   confirmed, refused, or pending while the connection is ready and the
 *   client is not sending it (main's `active`, read from the client).
 * - A prompt is never dropped without a word. One that failed for good
 *   (main's `failedIds`) stays with its text, says it was not accepted, and
 *   has Dismiss; one saved and then no longer listed in a readable outbox,
 *   with no outcome for it, says so and has Dismiss.
 */

import { builtAfter, installsHandoff } from './publicationHandoff';

/** The outcome main returns for a prompt (mirrors `HostRequestOutcome` in main's `HostConnections.ts`). */
export type HostQueueOutcome =
  | { ok: true; id: string; result?: unknown; afterPubSeq?: number }
  | {
    ok: false;
    id: string;
    afterPubSeq?: number;
    state: 'needsUser' | 'notConfirmed' | 'refused' | 'hostReplaced' | 'notSaved' | 'queued' | 'unchanged' | 'unverified' | 'outboxFull' | 'closed' | 'failed';
    message: string;
  };

export interface HostOutboxEntryView {
  id: string;
  op: 'createSession' | 'submitPrompt' | 'answerDecision';
  state: 'pending' | 'needsUser' | 'notConfirmed' | 'refused';
  sessionId: string | null;
  message?: string;
  text?: string;
  createdAt: number;
  /** The client is sending it (or reading its status) on its connection now (main's `HostOutboxView.active`). */
  active?: boolean;
  /** A send record for it was committed at some point (main's `HostOutboxView.wasSent`). */
  wasSent?: boolean;
}

/** The part of a host session snapshot this needs. */
export interface HostOutboxSnapshotPart {
  outbox: HostOutboxEntryView[] | null;
  outboxError?: string;
  resolvedIds: readonly string[];
  /** Prompt ids the host has recorded: its queue, running turn and last turn. */
  recordedIds: readonly string[];
  /** Ids that failed for good (main's `failedIds`). */
  failedIds?: readonly string[];
  /** The connection is ready: a pending entry the client is not sending then waits for the person. */
  connectionReady?: boolean;
  /** Main's `pubSeq` for this snapshot. */
  pubSeq?: number;
}

/** The part of main's `HostSessionSnapshot['host']` this needs, as the host session view and tests read it. */
export function hostOutboxPart(host: {
  outbox: HostOutboxEntryView[] | null;
  outboxError?: string;
  resolvedIds: readonly string[];
  failedIds?: readonly string[];
  pubSeq?: number;
  connection: { state: string };
  state: { turn: { promptId: string } | null; queue: ReadonlyArray<{ promptId: string }>; lastTurn: { promptId: string } | null } | null;
}): HostOutboxSnapshotPart {
  const recorded = [
    ...(host.state?.turn ? [host.state.turn.promptId] : []),
    ...(host.state?.queue ?? []).map((q) => q.promptId),
    ...(host.state?.lastTurn ? [host.state.lastTurn.promptId] : []),
  ];
  return {
    outbox: host.outbox,
    ...(host.outboxError ? { outboxError: host.outboxError } : {}),
    resolvedIds: host.resolvedIds,
    recordedIds: recorded,
    failedIds: host.failedIds ?? [],
    connectionReady: host.connection.state === 'ready',
    ...(typeof host.pubSeq === 'number' ? { pubSeq: host.pubSeq } : {}),
  };
}

export type HostIntentPhase =
  /** The call is out; the composer still holds the text and is disabled. */
  | 'sending'
  /** Saved in the outbox; waiting for the host. */
  | 'saved'
  /** Whether it was saved could not be told. */
  | 'unverified'
  /** Waits for the person (Send again or Check status on its outbox entry). */
  | 'needsPerson'
  /** Saved but will not be sent by this route (the route reaches another host now). */
  | 'stuck'
  /** The host refused it for good; the text stays here for the person to keep or dismiss. */
  | 'notAccepted';

export interface HostIntent {
  id: string;
  text: string;
  phase: HostIntentPhase;
  message?: string;
  /** A readable snapshot listed its entry. */
  listed?: boolean;
  /** Main's publication order when its outcome settled: a later readable snapshot that does not list it means it left the outbox. */
  afterPubSeq?: number;
}

export interface HostIntentsState {
  intents: HostIntent[];
  /** Ids known done, newest last: every id still in the outbox or an intent, plus at most `DONE_KEPT` others. */
  done: string[];
  /** Ids known failed for good (main's `failedIds`), kept the same way, for this window's prompt intents. */
  failed: string[];
  /**
   * A one-publication handoff (`publicationHandoff.ts`) per entry whose
   * call came back: an `ok` reply for this window's prompt, or any Send again
   * or Check status reply for an entry with no prompt intent here (answers,
   * other windows' prompts). No action is offered for it until the
   * publication built after that reply. Installed only when that publication
   * has not been consumed yet. An answer's ok reply is not a resolution, so
   * the publication says what became of it. Ends on: a publication built
   * after the reply (already consumed, so never installed, or later); Dismiss
   * of the id; the view letting go of the session (`unwatch`). A call that
   * threw, or a reply older than the one held, installs nothing and leaves a
   * held handoff alone (main publishes after every action whose entry it
   * found, so that publication is still owed).
   */
  acting: ReadonlyArray<{ id: string; afterPubSeq: number }>;
  /** The highest `pubSeq` of a snapshot consumed; an older snapshot changes nothing. */
  lastPubSeq: number;
}

export const EMPTY_HOST_INTENTS: HostIntentsState = { intents: [], done: [], failed: [], acting: [], lastPubSeq: 0 };

const DONE_KEPT = 500;

export type HostIntentEvent =
  | { type: 'submit'; id: string; text: string }
  /** The result of the send (`via: 'send'`) or of Send again / Check status (`via: 'action'`). */
  | { type: 'outcome'; outcome: HostQueueOutcome; via: 'send' | 'action' }
  /** The call threw: main could not say what happened. */
  | { type: 'rejected'; id: string; message: string; via: 'send' | 'action' }
  | { type: 'snapshot'; view: HostOutboxSnapshotPart }
  | { type: 'dismiss'; id: string }
  /** The view let go of the session: its handoffs end (a new watch starts from main's next publication). */
  | { type: 'unwatch' };

export interface HostIntentResult {
  state: HostIntentsState;
  /** Ids whose text left the composer (it was saved or done); the view clears the composer if it still holds that text. */
  clearComposer: string[];
  /** Shown by the composer: why a send saved nothing (its text is still there). */
  composerError?: string;
}

/**
 * Adds `id`; past the bound, drops the oldest ids that are not in `keep`
 * (still listed or still an intent). `keep: null` drops nothing (the next
 * snapshot, which knows what is listed, does).
 */
function markDone(done: string[], id: string, keep: ReadonlySet<string> | null): string[] {
  if (done.includes(id)) return done;
  const next = [...done, id];
  if (!keep) return next;
  let droppable = next.filter((d) => !keep.has(d)).length - DONE_KEPT;
  if (droppable <= 0) return next;
  return next.filter((d) => {
    if (droppable > 0 && !keep.has(d)) { droppable--; return false; }
    return true;
  });
}

function withoutActing(state: HostIntentsState, id: string): HostIntentsState['acting'] {
  return state.acting.some((a) => a.id === id) ? state.acting.filter((a) => a.id !== id) : state.acting;
}

/**
 * The handoffs after an action's reply stamped `after`: one is installed only
 * if the publication built after the reply is not already here, and an id's
 * handoff keeps the latest reply's place. An older reply (or a call that threw)
 * for the same id never shortens it: main publishes after every action whose
 * entry it found, so the newer reply's publication is still owed.
 */
function withHandoff(state: HostIntentsState, id: string, after: number | undefined): HostIntentsState['acting'] {
  if (typeof after !== 'number' || !installsHandoff(state.lastPubSeq, after)) return state.acting;
  const held = state.acting.find((a) => a.id === id);
  if (held && !builtAfter(after, held.afterPubSeq)) return state.acting;
  return [...withoutActing(state, id), { id, afterPubSeq: after }];
}

function doneSet(state: HostIntentsState, view?: HostOutboxSnapshotPart): Set<string> {
  return new Set([...state.done, ...(view?.resolvedIds ?? []), ...(view?.recordedIds ?? [])]);
}

export function reduceHostIntents(state: HostIntentsState, event: HostIntentEvent): HostIntentResult {
  const clear: string[] = [];
  const replace = (id: string, next: HostIntent | null): HostIntent[] => {
    const out: HostIntent[] = [];
    for (const intent of state.intents) {
      if (intent.id !== id) out.push(intent);
      else if (next) out.push(next);
    }
    return out;
  };
  const leaveComposer = (intent: HostIntent | undefined) => { if (intent?.phase === 'sending') clear.push(intent.id); };

  switch (event.type) {
    case 'submit': {
      if (state.intents.some((i) => i.id === event.id) || state.done.includes(event.id)) return { state, clearComposer: [] };
      return { state: { ...state, intents: [...state.intents, { id: event.id, text: event.text, phase: 'sending' }] }, clearComposer: [] };
    }
    case 'dismiss': {
      const intent = state.intents.find((i) => i.id === event.id);
      const acting = withoutActing(state, event.id);
      // Only what this window could not classify is dismissed by hand; a send in flight is not.
      if (!intent || intent.phase === 'sending') return { state: acting === state.acting ? state : { ...state, acting }, clearComposer: [] };
      return { state: { ...state, acting, intents: replace(event.id, null) }, clearComposer: [] };
    }
    case 'unwatch':
      return { state: state.acting.length === 0 ? state : { ...state, acting: [] }, clearComposer: [] };
    case 'snapshot': {
      const pubSeq = event.view.pubSeq;
      // Main's publications are numbered: one older than a snapshot already consumed says nothing new.
      if (typeof pubSeq === 'number' && pubSeq < state.lastPubSeq) return { state, clearComposer: [] };
      const known = event.view.outbox ? new Map(event.view.outbox.map((e) => [e.id, e])) : null;
      let failedIds = state.failed;
      const keep = new Set<string>([...(known?.keys() ?? []), ...state.intents.map((i) => i.id)]);
      // Every id seen resolved is recorded, whoever sent it: an answer, another window's prompt, this window's.
      let doneList = state.done;
      for (const id of event.view.resolvedIds) doneList = markDone(doneList, id, keep);
      for (const id of event.view.recordedIds) doneList = markDone(doneList, id, keep);
      for (const id of event.view.failedIds ?? []) failedIds = markDone(failedIds, id, keep);
      const done = new Set(doneList);
      const failed = new Set(failedIds);
      const intents: HostIntent[] = [];
      for (const intent of state.intents) {
        if (done.has(intent.id)) { leaveComposer(intent); continue; }
        // Failed for good (whatever a failed removal left on disk); a send still out settles through its own reply.
        if (failed.has(intent.id) && intent.phase !== 'sending') { intents.push({ ...intent, phase: 'notAccepted' }); continue; }
        if (intent.phase === 'notAccepted') { intents.push(intent); continue; }
        const entry = known?.get(intent.id);
        if (entry) {
          leaveComposer(intent);
          if (entry.state === 'pending') intents.push({ ...intent, listed: true, phase: intent.phase === 'stuck' ? 'stuck' : 'saved' });
          else intents.push({ ...intent, listed: true, phase: 'needsPerson', ...(entry.message ? { message: entry.message } : {}) });
          continue;
        }
        // Not listed, not done, not failed: it left the outbox and nothing here says how (main's
        // bounded settled list can have dropped its id). Shown as no longer waiting, with Dismiss; never dropped.
        if (known && intent.phase === 'needsPerson') { intents.push({ ...intent, phase: 'saved', listed: true }); continue; }
        intents.push(intent);
      }
      // Only a numbered publication built after a reply ends its handoff (main numbers every one).
      const acting = state.acting.filter((a) => typeof pubSeq !== 'number' || !builtAfter(pubSeq, a.afterPubSeq));
      const lastPubSeq = typeof pubSeq === 'number' ? Math.max(state.lastPubSeq, pubSeq) : state.lastPubSeq;
      return { state: { intents, done: doneList, failed: failedIds, acting, lastPubSeq }, clearComposer: clear };
    }
    case 'rejected': {
      const intent = state.intents.find((i) => i.id === event.id);
      // A thrown action leaves the entry as the publication shows it, with its actions.
      // A handoff another reply for the id installed stays: that reply's publication is still owed.
      if (!intent) return { state, clearComposer: [] };
      if (state.done.includes(event.id)) return { state, clearComposer: [] };
      leaveComposer(intent);
      // An action that failed leaves the entry as the outbox shows it.
      if (event.via === 'action') return { state: { ...state, intents: replace(event.id, { ...intent, message: event.message }) }, clearComposer: clear };
      return { state: { ...state, intents: replace(event.id, { ...intent, phase: 'unverified', message: event.message }) }, clearComposer: clear };
    }
    case 'outcome': {
      const outcome = event.outcome;
      const found = state.intents.find((i) => i.id === outcome.id);
      // Main's publication order at settlement (a send's own reply only).
      const intent = found && event.via === 'send' && typeof outcome.afterPubSeq === 'number' ? { ...found, afterPubSeq: outcome.afterPubSeq } : found;
      // An action on an entry this window has no prompt for: main's next publication says what became of it.
      if (!found && event.via === 'action') {
        // The publication built after this reply may already be here: then it speaks, and no later one is owed.
        const acting = withHandoff(state, outcome.id, outcome.afterPubSeq);
        return { state: acting === state.acting ? state : { ...state, acting }, clearComposer: [] };
      }
      if (state.done.includes(outcome.id)) {
        // Done is final: whatever a later write says, nothing changes and nothing is offered.
        return { state: { ...state, intents: replace(outcome.id, null) }, clearComposer: intent ? (leaveComposer(intent), clear) : [] };
      }
      if (outcome.ok) {
        leaveComposer(intent);
        // Its entry may still be listed by the snapshot shown now; nothing is offered for it until the one built after this reply.
        const acting = withHandoff(state, outcome.id, outcome.afterPubSeq);
        return { state: { ...state, acting, intents: replace(outcome.id, null), done: markDone(state.done, outcome.id, null) }, clearComposer: clear };
      }
      if (!intent) return { state, clearComposer: [] };
      switch (outcome.state) {
        case 'notSaved':
        case 'outboxFull':
        case 'failed':
          if (event.via === 'action') return { state: { ...state, intents: replace(outcome.id, { ...intent, message: outcome.message }) }, clearComposer: [] };
          // Refused for good after it left the composer: shown as not accepted, with its text.
          if (outcome.state === 'failed' && intent.phase !== 'sending') return { state: { ...state, intents: replace(outcome.id, { ...intent, phase: 'notAccepted' }) }, clearComposer: [] };
          // Nothing was kept, or the host refused it for good: the text stays in the composer.
          if (intent.phase === 'sending') return { state: { ...state, intents: replace(outcome.id, null) }, clearComposer: [], composerError: outcome.message };
          // It already left the composer (the outbox showed it saved): never put it back.
          return { state: { ...state, intents: replace(outcome.id, { ...intent, message: outcome.message }) }, clearComposer: [] };
        case 'queued':
        case 'closed':
          leaveComposer(intent);
          return { state: { ...state, intents: replace(outcome.id, { ...intent, phase: intent.phase === 'needsPerson' ? 'needsPerson' : 'saved', message: outcome.message }) }, clearComposer: clear };
        case 'unchanged':
          leaveComposer(intent);
          return { state: { ...state, intents: replace(outcome.id, { ...intent, phase: intent.phase === 'sending' ? 'saved' : intent.phase, message: outcome.message }) }, clearComposer: clear };
        case 'unverified':
          leaveComposer(intent);
          return { state: { ...state, intents: replace(outcome.id, { ...intent, phase: 'unverified', message: outcome.message }) }, clearComposer: clear };
        case 'hostReplaced':
          leaveComposer(intent);
          return { state: { ...state, intents: replace(outcome.id, { ...intent, phase: 'stuck', message: outcome.message }) }, clearComposer: clear };
        case 'needsUser':
        case 'notConfirmed':
        case 'refused':
          leaveComposer(intent);
          return { state: { ...state, intents: replace(outcome.id, { ...intent, phase: 'needsPerson', message: outcome.message }) }, clearComposer: clear };
      }
    }
  }
}

export type HostOutboxAction = 'sendAgain' | 'checkStatus' | 'dismiss';

export interface HostOutboxItem {
  id: string;
  op: HostOutboxEntryView['op'];
  text?: string;
  status: 'sending' | 'waiting' | 'needsPerson' | 'unverified' | 'stuck' | 'cannotTell' | 'notAccepted';
  /** Plain words for the item. */
  label: string;
  message?: string;
  actions: HostOutboxAction[];
}

export interface HostOutboxDisplay {
  /** Set when main cannot read the outbox: what is saved cannot be told. */
  cannotTell: string | null;
  items: HostOutboxItem[];
  /** A send is out: the composer is disabled. */
  sending: boolean;
}

export function deriveHostOutbox(state: HostIntentsState, view: HostOutboxSnapshotPart | null, hostLabel: string): HostOutboxDisplay {
  const done = doneSet(state, view ?? undefined);
  const known = view?.outbox ? new Map(view.outbox.map((e) => [e.id, e])) : null;
  const cannotTell = view && view.outbox === null ? (view.outboxError ? `Cannot tell what is waiting to be sent to ${hostLabel}: ${view.outboxError}` : `Cannot tell what is waiting to be sent to ${hostLabel}.`) : null;
  const items: HostOutboxItem[] = [];
  const listed = new Set<string>();
  const failed = new Set([...state.failed, ...(view?.failedIds ?? [])]);
  const entryItem = (entry: HostOutboxEntryView, text: string | undefined): HostOutboxItem => {
    const what = entry.op === 'answerDecision' ? 'Answer' : entry.op === 'createSession' ? 'New session' : 'Prompt';
    // Saved, on a ready connection, and the client is not sending it: only the person's Send again does.
    if (entry.state === 'pending' && view?.connectionReady && !entry.active) {
      return { id: entry.id, op: entry.op, ...(text ? { text } : {}), status: 'needsPerson', label: `${what} saved on this computer; not being sent.`, actions: entry.wasSent ? ['sendAgain', 'checkStatus'] : ['sendAgain'] };
    }
    if (entry.state === 'pending') return { id: entry.id, op: entry.op, ...(text ? { text } : {}), status: 'waiting', label: `${what} saved, waiting for ${hostLabel}.`, actions: [] };
    return { id: entry.id, op: entry.op, ...(text ? { text } : {}), status: 'needsPerson', label: `${what} not confirmed by ${hostLabel}.`, ...(entry.message ? { message: entry.message } : {}), actions: ['sendAgain', 'checkStatus'] };
  };
  for (const intent of state.intents) {
    if (done.has(intent.id)) continue;
    listed.add(intent.id);
    // Failed for good: a send still out says so through its own reply; nothing is offered for it.
    if (failed.has(intent.id) && intent.phase === 'sending') { items.push({ id: intent.id, op: 'submitPrompt', text: intent.text, status: 'sending', label: 'Sending…', actions: [] }); continue; }
    if (intent.phase === 'notAccepted' || failed.has(intent.id)) {
      items.push({ id: intent.id, op: 'submitPrompt', text: intent.text, status: 'notAccepted', label: `This prompt was not accepted by ${hostLabel}.`, actions: ['dismiss'] });
      continue;
    }
    const entry = known?.get(intent.id);
    if (entry) {
      const item = entryItem(entry, intent.text);
      items.push(intent.phase === 'stuck' ? { ...item, status: 'stuck', label: 'Saved for the earlier host; not sent to this one.', ...(intent.message ? { message: intent.message } : {}), actions: [] } : item);
      continue;
    }
    if (intent.phase === 'sending') { items.push({ id: intent.id, op: 'submitPrompt', text: intent.text, status: 'sending', label: 'Sending…', actions: [] }); continue; }
    if (cannotTell) { items.push({ id: intent.id, op: 'submitPrompt', text: intent.text, status: 'cannotTell', label: 'Cannot tell whether this prompt is saved.', ...(intent.message ? { message: intent.message } : {}), actions: ['dismiss'] }); continue; }
    switch (intent.phase) {
      case 'unverified':
        items.push({ id: intent.id, op: 'submitPrompt', text: intent.text, status: 'unverified', label: 'This prompt may or may not be saved. It is not sent again by itself.', ...(intent.message ? { message: intent.message } : {}), actions: ['dismiss'] });
        break;
      case 'stuck':
        items.push({ id: intent.id, op: 'submitPrompt', text: intent.text, status: 'stuck', label: 'Saved for the earlier host; not sent to this one.', ...(intent.message ? { message: intent.message } : {}), actions: ['dismiss'] });
        break;
      case 'saved':
        // Saved and not listed in a readable outbox that was built after it was listed or settled, with no outcome
        // for it: it left the outbox and nothing here says how. The person decides.
        if (intent.listed || (typeof intent.afterPubSeq === 'number' && typeof view?.pubSeq === 'number' && builtAfter(view.pubSeq, intent.afterPubSeq))) {
          items.push({ id: intent.id, op: 'submitPrompt', text: intent.text, status: 'unverified', label: `This prompt is no longer waiting to be sent. Whether ${hostLabel} has it is not known here.`, actions: ['dismiss'] });
        } else {
          // Not listed yet by a snapshot built after it settled; the next one (main publishes after every settled send) says.
          items.push({ id: intent.id, op: 'submitPrompt', text: intent.text, status: 'waiting', label: `Saved, waiting for ${hostLabel}.`, actions: [] });
        }
        break;
      case 'needsPerson':
        // Known outbox without it: settled elsewhere (the snapshot reducer drops these).
        break;
    }
  }
  if (known) {
    for (const entry of known.values()) {
      // Every listed entry is live for its current life (main leaves out a leftover the client
      // already finished); a remembered done or failed id is an earlier life and never hides it.
      if (listed.has(entry.id)) continue;
      const item = entryItem(entry, entry.text);
      // Its action's reply is newer than this snapshot: nothing is offered until the next one.
      items.push(state.acting.some((a) => a.id === entry.id) ? { ...item, actions: [] } : item);
    }
  }
  return { cannotTell, items, sending: state.intents.some((i) => i.phase === 'sending' && !done.has(i.id)) };
}
