// @vitest-environment node
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';
import { answerFailure, createHostConnections, type HostConnections, type HostConnectionsDeps } from '../HostConnections';
import { createMemoryHostList, hostOfRecord } from '../hostList';
import { HostProjection } from '../hostProjection';
import { createMemoryPipePair, type HostPipe } from '@nimbalyst/runtime/sync/hostSession/pipe';
import { HOST_CLIENT_CONTROL_TIMEOUT_MS } from '@nimbalyst/collab-protocol';
import { FAST_FS, faultFs, type FaultSpec } from '../../../../../../runtime/src/sync/hostSession/__tests__/storeFaults';
import { createHostWidgetHost } from '../../../../renderer/components/UnifiedAI/hostWidgetHost';
import { isHostAnswerOutcome, publicationFromHostSnapshot } from '../../../../renderer/components/UnifiedAI/hostCards';
import { createHostCardStatusAtom, dispatchHostCards, hostCardsAtom } from '../../../../renderer/store/atoms/hostCardsStore';
import { EMPTY_HOST_INTENTS, deriveHostOutbox, hostOutboxPart, reduceHostIntents, type HostIntentEvent, type HostQueueOutcome } from '../../../../renderer/components/UnifiedAI/hostSessionOutbox';
import type { HostSessionSnapshot } from '../HostConnections';
import { hostSessionStatus } from '../../../../renderer/components/UnifiedAI/hostSessionStatus';
import { startLocalHostLab, type LocalHostLab } from './localHostLab';
import { wordProblems } from '../../../../renderer/components/UnifiedAI/__tests__/cardWords';

/**
 * Every hold a card remembers ends with the host silent and the person idle,
 * using only publications main produces by itself. The real service, client,
 * file store and memory pipe; a host scripted frame by frame that answers only
 * what it is asked; one window fed through an ordered channel (main's
 * publications and invoke replies in the order main made them), running the
 * real card state and widget host adapter. No `refreshView` here.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  const failures: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch (error) { failures.push(error); }
  }
  if (failures.length > 0) throw new AggregateError(failures, `${failures.length} cleanup(s) failed`);
});

// Main's decoration, passed through unless a test makes it throw (its fallback publishes nothing uncertified).
const decoration = vi.hoisted(() => ({ throws: false }));
vi.mock('../hostTranscriptView', async (importOriginal) => {
  const real = await importOriginal<typeof import('../hostTranscriptView')>();
  return {
    ...real,
    decorateHostTranscript: (...args: Parameters<typeof real.decorateHostTranscript>) => {
      if (decoration.throws) throw new Error('decoration failed');
      return real.decorateHostTranscript(...args);
    },
  };
});

const ROUTE = 'rh_00000000-0000-4000-8000-0000000000e1';
const KEY = `host:${ROUTE}:s1`;
const QUESTION = { questions: [{ header: 'Color', question: 'Red or blue?', options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }], multiSelect: false }] };

type Frame = Record<string, any>;
type Send = (frame: unknown) => void;

/** The host: one open question, a state rev per frame it sends (as `nextState` mints them), and whatever the test scripts for answers. */
function scriptedHost(onAnswer: (f: Frame, send: Send, host: ReturnType<typeof scriptedHost>) => void) {
  const pipes: HostPipe[] = [];
  const frames: Frame[] = [];
  const decisions = new Map<string, 'open' | 'delivering'>([['toolu_q', 'open']]);
  // A second question in the same session (`withSecond()`).
  let second = false;
  let rev = 0;
  let connectable = true;
  let bootId = 'boot-1';
  const host = {
    /** The host id hello reports; a different one makes the route a replaced host. */
    hostId: 'host-s',
    /** Prompt handling; default: queued. */
    onPrompt: null as null | ((f: Frame, send: Send) => void),
    pipes, frames, decisions,
    /** A restart: a new boot id, revs from 1 again. */
    restart() { bootId = `boot-${pipes.length + 1}`; rev = 0; },
    get rev() { return rev; },
    get bootId() { return bootId; },
    reads: 0,
    /** Answer ids this host has taken. */
    taken: new Set<string>(),
    resetOnOpen: false,
    /** The next open is answered with a reset page (the session's history replaced), on any connection. */
    resetNextOpen: false,
    /** Reads asked while this is set get no reply until released (`heldReads`). */
    holdReads: false,
    heldReads: [] as Array<() => void>,
    /** The next `times` reads are refused with this error. */
    refuseReads: null as null | { code: string; retry: string; times: number },
    /** Every frame the client sends, seen as it sends it (before the pipe delivers it). */
    observe: null as null | ((f: Frame) => void),
    /** What `getOperationStatus` says of one op; default: a restarted host has no record of it. */
    statusOf: null as null | ((op: Frame) => Frame),
    set connectable(v: boolean) { connectable = v; },
    /** The session also asks a second question, `toolu_r`. */
    withSecond() { second = true; decisions.set('toolu_r', 'open'); return host; },
    /** The session also holds a plan call the host let through with no decision, and its own result. */
    unasked: false,
    /** The epoch hello, pages and states report; another one is a reset database. */
    epoch: 'm:e1',
    /** The session status the host reports; default: waiting while a decision is listed, else idle. */
    status: null as null | string,
    /** Open replies are held until released (`heldOpens`), as one step, or with `splitOpenState` the page and the state as two. */
    holdOpens: false,
    splitOpenState: false,
    heldOpens: [] as Array<() => void>,
    /** The next open is answered as unavailable (the host no longer has the session). */
    unavailableNext: false,
    /** Rows an open is answered with (a reset page), instead of the question's. */
    openRows: null as null | Frame[],
    /** Host truth for currency: the pipe on which the last open reply's page (or unavailable) was sent, opened after the last pause; cleared by a pause. */
    landed: null as null | { pipe: HostPipe; unavailable: boolean },
    /** Pipes on which the host has sent a session state (live, with an open, or as a read's reply). */
    stateSentOn: new Set<HostPipe>(),
    /** The client's end of each pipe, by index: closed once the client has been told the pipe closed. */
    clientPipes: [] as HostPipe[],
    /** Frames received when the host last paused the view: an open received before it does not end the pause. */
    pausedAt: -1,
    state: () => ({
      sessionId: 's1', epoch: host.epoch, bootId, rev: ++rev, status: host.status ?? (decisions.size ? 'waiting' : 'idle'), turn: null, queue: [], queueTotal: 0, lastTurn: null, headSeq: 12,
      decisions: [...decisions].map(([decisionId, st]) => ({ decisionId, kind: 'askUserQuestion', title: 'Color', promptId: 'p1', state: st, openedAt: 1, bodyBytes: 10, renderable: true, declineAvailable: true })),
    }),
    connect: async (): Promise<HostPipe> => {
      if (!connectable) return new Promise<HostPipe>(() => {});
      const pair = createMemoryPipePair();
      pipes.push(pair.host);
      host.clientPipes.push(pair.client);
      const hostSend = pair.host.send.bind(pair.host);
      pair.host.send = (frame) => {
        const out = frame as unknown as Frame;
        const sent = hostSend(frame);
        if (sent === 'ok' && (out.type === 'sessionState' || (out.type === 'reply' && typeof out.result?.bootId === 'string'))) host.stateSentOn.add(pair.host);
        return sent;
      };
      const clientSend = pair.client.send.bind(pair.client);
      pair.client.send = (frame) => { host.observe?.(frame as unknown as Frame); return clientSend(frame); };
      pair.host.onFrame((frame) => {
        const f = frame as Frame;
        frames.push(f);
        const send: Send = (out) => pair.host.send(out as never);
        const answerOpen = (out: Frame[], to: Send) => answerOpenOn(out, to, pair.host);
        if (f.type === 'hello') {
          send({ type: 'reply', reqId: f.reqId, ok: true, result: { protocol: 1, host: { hostId: host.hostId, name: 'lab', version: '0', bootId, platform: 'test' }, epoch: host.epoch, capabilities: [], decisionKinds: [], limits: { maxFrameBytes: 655360, maxOpenSessions: 8, maxPageMessages: 100, maxPageBytes: 524288 } } });
        } else if (f.type === 'listSessions') {
          send({ type: 'reply', reqId: f.reqId, ok: true, result: { sessions: [] } });
        } else if (f.type === 'registerProject') {
          send({ type: 'reply', reqId: f.reqId, ok: true, result: { projectId: 'prj_s', created: true } });
        } else if (f.type === 'open' && host.unavailableNext) {
          host.unavailableNext = false;
          answerOpen([{ type: 'unavailable', reqId: f.reqId, sessionId: 's1', reason: 'unknownSession' }], send);
        } else if (f.type === 'open' && host.openRows) {
          const rows = host.openRows;
          const newest = rows[rows.length - 1].seq;
          answerOpen([
            { type: 'page', reqId: f.reqId, sessionId: 's1', epoch: host.epoch, messages: rows, oldestSeq: rows[0].seq, newestSeq: newest, prevSeq: 0, hasOlder: false, hasNewer: false, headSeq: newest, reset: true },
            { type: 'sessionState', state: host.state() },
          ], send);
        } else if (f.type === 'open' && ((host.resetOnOpen && pipes.length > 1) || host.resetNextOpen)) {
          host.resetNextOpen = false;
          // The host reset this session's history in the same epoch: the question is gone.
          const rows = [{ seq: 20, createdAt: 1_020, source: 'claude-code', direction: 'input', content: JSON.stringify({ prompt: 'fresh' }), hidden: false }];
          answerOpen([
            { type: 'page', reqId: f.reqId, sessionId: 's1', epoch: 'm:e1', messages: rows, oldestSeq: 20, newestSeq: 20, prevSeq: 0, hasOlder: false, hasNewer: false, headSeq: 20, reset: true },
            { type: 'sessionState', state: host.state() },
          ], send);
        } else if (f.type === 'open') {
          const rows = [
            { seq: 10, createdAt: 1_010, source: 'claude-code', direction: 'input', content: JSON.stringify({ prompt: 'ask me' }), hidden: false },
            { seq: 12, createdAt: 1_012, source: 'claude-code', direction: 'output', content: JSON.stringify({ type: 'nimbalyst_tool_use', id: 'toolu_q', name: 'AskUserQuestion', input: QUESTION }), metadata: { decisionId: 'toolu_q', kind: 'askUserQuestion' }, hidden: false },
            ...(second ? [{ seq: 13, createdAt: 1_013, source: 'claude-code', direction: 'output', content: JSON.stringify({ type: 'nimbalyst_tool_use', id: 'toolu_r', name: 'AskUserQuestion', input: QUESTION }), metadata: { decisionId: 'toolu_r', kind: 'askUserQuestion' }, hidden: false }] : []),
            ...(host.unasked ? [
              { seq: 14, createdAt: 1_014, source: 'claude-code', direction: 'output', content: JSON.stringify({ type: 'assistant', message: { id: 'msg_plan', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_plan', name: 'ExitPlanMode', input: { plan: 'print hello', planFilePath: '/srv/plan.md' } }] } }), hidden: false },
              { seq: 15, createdAt: 1_015, source: 'claude-code', direction: 'input', content: JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_plan', content: 'User has approved your plan. You can now start coding.' }] } }), hidden: false },
            ] : []),
          ];
          const newest = host.unasked ? 15 : second ? 13 : 12;
          answerOpen([
            { type: 'page', reqId: f.reqId, sessionId: 's1', epoch: host.epoch, messages: rows, oldestSeq: 10, newestSeq: newest, prevSeq: 0, hasOlder: false, hasNewer: false, headSeq: newest, reset: false },
            { type: 'sessionState', state: host.state() },
          ], send);
        } else if (f.type === 'getSessionState') {
          host.reads++;
          if (host.holdReads) { host.heldReads.push(() => send({ type: 'reply', reqId: f.reqId, ok: true, result: host.state() })); return; }
          if (host.refuseReads && host.refuseReads.times > 0) {
            host.refuseReads.times--;
            send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: host.refuseReads.code, message: 'SQLITE_BUSY decision:private-id blocked', retry: host.refuseReads.retry } });
            return;
          }
          send({ type: 'reply', reqId: f.reqId, ok: true, result: host.state() });
        } else if (f.type === 'answerDecision') {
          onAnswer(f, send, host);
        } else if (f.type === 'submitPrompt') {
          if (host.onPrompt) host.onPrompt(f, send);
          else send({ type: 'reply', reqId: f.reqId, ok: true, result: { promptId: f.promptId, status: 'queued', duplicate: false } });
        } else if (f.type === 'getOperationStatus') {
          // A restarted host has no record of anything sent to its earlier boot.
          send({ type: 'reply', reqId: f.reqId, ok: true, result: { results: f.ops.map((op: Frame) => host.statusOf?.(op) ?? ({ ...op, outcome: 'notRecorded', decisionState: 'open' })) } });
        }
      });
      return pair.client;
    },
  };
  /** An open's reply frames: sent now, or held whole, or held as the page and then the state. */
  const answerOpenOn = (out: Frame[], send: Send, pipe: HostPipe) => {
    const openedAt = frames.length;
    const sendOne = (frame: Frame) => {
      send(frame);
      if ((frame.type === 'page' || frame.type === 'unavailable') && !pipe.closed && openedAt > host.pausedAt) host.landed = { pipe, unavailable: frame.type === 'unavailable' };
    };
    if (!host.holdOpens) { for (const frame of out) sendOne(frame); return; }
    if (host.splitOpenState) for (const frame of out) host.heldOpens.push(() => sendOne(frame));
    else host.heldOpens.push(() => { for (const frame of out) sendOne(frame); });
  };
  return host;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function service(host: ReturnType<typeof scriptedHost>, extra: Partial<HostConnectionsDeps> = {}, given?: string): HostConnections {
  const root = given ?? mkdtempSync(join(tmpdir(), 'nimbalyst-host-card-exits-'));
  if (!given) cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const hostList = createMemoryHostList([hostOfRecord({ routeId: ROUTE, label: 'lab', sshAlias: 'lab-mac', remoteFolder: '/work', projectId: 'prj_s', createdAt: 1 })]);
  const s = createHostConnections({ root, hostList, connectFor: () => host.connect, client: { name: 't', version: '0', instanceId: 't' }, log: () => {}, broadcastStatus: () => {}, snapshotDelayMs: 0, storeOptions: { fs: FAST_FS },
    // The scripted host takes an answer and never sends its result row, which a real host always does: no test here waits for it, except where it says so.
    answerRowHoldMs: 0, ...extra });
  cleanups.push(() => s.shutdown());
  return Object.assign(s, { root });
}

/** One window: an ordered channel from main, the real card state, the real adapter, answers through the IPC handler's mapping. */
function cardWindow(s: HostConnections, watchId = 'w1', idPrefix = 'ans', opts: { tick?: () => Promise<unknown> } = {}) {
  const turn = opts.tick ?? tick;
  const store = createStore();
  const channel: Array<() => void> = [];
  let shown: HostSessionSnapshot | null = null;
  // The latest publication main made for this window, delivered or not.
  let heard = 0;
  // Replies held to be delivered right after the next publication main makes (they overtake nothing; it overtakes them).
  let late: Array<() => void> = [];
  let lateAll = false;
  // The composer's prompts, as `HostSessionTranscript` keeps them.
  let intents = EMPTY_HOST_INTENTS;
  const intent = (event: HostIntentEvent) => { intents = reduceHostIntents(intents, event).state; };
  // The same reading of a snapshot as `HostSessionTranscript`.
  const part = (h: HostSessionSnapshot['host']) => hostOutboxPart(h as Parameters<typeof hostOutboxPart>[0]);
  const off = s.watch(KEY, watchId, (snapshot) => {
    heard = Math.max(heard, snapshot.host.pubSeq);
    channel.push(() => {
      shown = snapshot;
      dispatchHostCards(KEY, { type: 'publication', pub: publicationFromHostSnapshot(watchId, snapshot.host) }, store);
      intent({ type: 'snapshot', view: part(snapshot.host) });
    });
    const held = late;
    late = [];
    channel.push(...held);
  });
  /** A reply goes to the channel, or waits for the next publication when this window's replies are late. */
  const reply = (deliver: () => void, lateOne = false) => { if (lateOne || lateAll) late.push(deliver); else channel.push(deliver); };
  cleanups.push(off);
  // Every attempt phase this window's card state went through, and every held title its card showed.
  const seen = new Set<string>();
  const titles = new Set<string>();
  cleanups.push(store.sub(hostCardsAtom(KEY), () => {
    const st = store.get(hostCardsAtom(KEY));
    for (const a of st.attempts.values()) seen.add(a.phase);
    const shown = st.statuses.get('toolu_q');
    if (shown?.phase === 'held') titles.add(shown.title);
  }));
  let n = 0;
  const host = createHostWidgetHost({
    sessionKey: KEY, workspacePath: '/w', store, stop: async () => {}, newId: () => `${idPrefix}-${++n}`,
    invoke: (_channel, key, raw) => new Promise((resolve, reject) => {
      const input = raw as { decisionId: string; answerId: string; answer: { type: 'answer'; value: unknown } | { type: 'decline' }; card: { toolCallId: string; epoch: string } };
      s.answerDecision(key as string, input)
        .then((value) => value, (error) => { const failure = answerFailure({ decisionId: input.decisionId, answerId: input.answerId }, error); if (failure) return failure; throw error; })
        .then((value) => reply(() => resolve(value)), (error) => reply(() => reject(error)));
    }),
  });
  /** Deliver until main has nothing more to say: the channel stays empty across several turns. */
  const settle = async () => {
    for (let quiet = 0, guard = 0; quiet < 6 && guard < 400; guard++) {
      const next = channel.shift();
      if (next) { quiet = 0; next(); }
      else quiet++;
      await turn();
    }
  };
  /** Send again or Check status from the strip, as `HostSessionTranscript.act` does it. */
  const act = (kind: 'sendAgain' | 'checkStatus', id: string, opts: { late?: boolean } = {}) => new Promise<HostQueueOutcome>((resolve, reject) => {
    const { watchId: at, epoch } = store.get(hostCardsAtom(KEY));
    (kind === 'sendAgain' ? s.sendAgain(ROUTE, id) : s.checkStatus(ROUTE, id)).then((outcome) => reply(() => {
      const result = outcome.ok ? (outcome as { result?: unknown }).result : undefined;
      if (at && isHostAnswerOutcome(result)) dispatchHostCards(KEY, { type: 'retryNote', watchId: at, epoch, result }, store);
      intent({ type: 'outcome', via: 'action', outcome: { ...(outcome as HostQueueOutcome), id } });
      resolve(outcome as HostQueueOutcome);
    }, opts.late), (error: unknown) => reply(() => {
      intent({ type: 'rejected', id, via: 'action', message: error instanceof Error ? error.message : String(error) });
      reject(error);
    }, opts.late));
  });
  /** A prompt from the composer, as `HostSessionTranscript.send` and `queueHostPrompt` do it. */
  const prompt = (text: string, id: string) => new Promise<void>((resolve) => {
    intent({ type: 'submit', id, text });
    s.submitPrompt(KEY, { text, promptId: id }).then(
      (outcome) => channel.push(() => { intent({ type: 'outcome', via: 'send', outcome: { ...(outcome as HostQueueOutcome), id } }); resolve(); }),
      (error) => channel.push(() => { intent({ type: 'rejected', id, via: 'send', message: String(error) }); resolve(); }),
    );
  });
  /** The strip below the transcript, as the real view derives it from the last publication delivered. */
  const strip = () => {
    const host = shown!.host;
    return deriveHostOutbox(intents, part(host), 'lab').items;
  };
  return {
    store,
    seen,
    titles,
    act,
    prompt,
    strip,
    outbox: () => shown?.host.outbox ?? null,
    shown: () => shown,
    unwatch: off,
    pending: () => channel.length,
    status: () => store.get(createHostCardStatusAtom(KEY, 'toolu_q')),
    state: () => store.get(hostCardsAtom(KEY)),
    answer: (choice: string, toolCallId = 'toolu_q') => host.askUserQuestionSubmit(toolCallId, { 'Red or blue?': choice }),
    statusOf: (toolCallId: string) => store.get(createHostCardStatusAtom(KEY, toolCallId)),
    /** From now on every reply waits for the publication main makes after it. */
    lateReplies: (on: boolean) => { lateAll = on; },
    /** Replies still waiting for a publication go out now. */
    flushLate: () => { const held = late; late = []; channel.push(...held); },
    /** The `pubSeq` of the latest publication main made for this window, delivered or not. */
    heard: () => heard,
    /** The composer's state (`acting`: what the strip withholds). */
    intents: () => intents,
    settle,
  };
}

async function ready(s: HostConnections) {
  s.retry(ROUTE);
  for (let i = 0; i < 400 && s.status(ROUTE).status.state !== 'ready'; i++) await tick();
  expect(s.status(ROUTE).status.state).toBe('ready');
}

const answersSent = (host: ReturnType<typeof scriptedHost>) => host.frames.filter((f) => f.type === 'answerDecision').map((f) => `${f.answerId}:${JSON.stringify(f.answer)}`);

/** A host that takes an answer once: the first send of an id closes the decision, any later one is a duplicate. */
function takeOnce(f: Frame, send: Send, host: ReturnType<typeof scriptedHost>) {
  const duplicate = host.taken.has(f.answerId);
  host.taken.add(f.answerId);
  host.decisions.delete('toolu_q');
  send({ type: 'reply', reqId: f.reqId, ok: true, result: { outcome: 'applied', state: 'answered', decisionId: f.decisionId, answerId: f.answerId, duplicate } });
}

/** The strip's Send again for the window's one item: offered there, then performed as the view does it. */
async function sendAgainFromStrip(win: ReturnType<typeof cardWindow>) {
  const [item] = win.strip();
  expect(item.actions).toContain('sendAgain');
  const acted = win.act('sendAgain', item.id);
  await win.settle();
  await acted;
  await win.settle();
}

/** An answer whose save came back unverified on a ready connection: on disk, pending, held back. */
async function notBeingSentAnswer(onAnswer: Parameters<typeof scriptedHost>[0] = takeOnce) {
  const shim = faultFs();
  const host = scriptedHost(onAnswer);
  const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } } });
  await ready(s);
  const win = cardWindow(s);
  await win.settle();
  shim.arm({ op: 'renameSync', kind: 'throwAfter', then: { op: 'readFileSync', kind: 'throw' } });
  const sent = win.answer('Red');
  await win.settle();
  await sent;
  await win.settle();
  expect(win.outbox()).toEqual([expect.objectContaining({ id: 'ans-1', state: 'pending', active: false, wasSent: false })]);
  expect(answersSent(host)).toEqual([]);
  return { s, host, win };
}

/**
 * What a window says about the session now, as claims a reader takes as
 * current: the session state main published, `executing`, the status line's
 * working/waiting/ready words and its Stop, a card a person can answer or one
 * that reads the provider's result as the outcome, a card sentence about what
 * the host does now, and the note for decisions asked before the rows held.
 */
function presentClaims(win: ReturnType<typeof cardWindow>): string[] {
  const shown = win.shown();
  if (!shown) return [];
  const h = shown.host;
  const claims: string[] = [];
  if (h.state) claims.push(`state ${h.state.status} (${h.state.bootId}, ${h.state.epoch})`);
  if (shown.executing) claims.push('executing');
  const line = hostSessionStatus({ connection: h.connection, label: h.label, sessionStatus: h.state?.status ?? null, ...(h.unavailable ? { unavailable: h.unavailable } : {}), ...(h.paused ? { paused: h.paused } : {}) });
  if (/^(Working on|Waiting for your answer|Ready on)/.test(line.text)) claims.push(`status line "${line.text}"`);
  if (line.canStop) claims.push('Stop offered');
  for (const [id, st] of win.state().statuses) {
    if (st.phase === 'open' || st.phase === 'transcript') claims.push(`${id} ${st.phase}`);
    if (st.phase === 'held') for (const problem of wordProblems({ title: st.title, text: st.text }, false)) claims.push(`${id} ${problem}`);
  }
  if (h.openWithoutCard.length > 0) claims.push(`open without card ${h.openWithoutCard.map((d) => d.decisionId).join(',')}`);
  return claims;
}

async function reconnected(s: HostConnections, host: ReturnType<typeof scriptedHost>, pipes: number) {
  for (let i = 0; i < 400 && !(host.pipes.length === pipes && s.status(ROUTE).status.state === 'ready'); i++) await tick();
  expect(host.pipes.length).toBe(pipes);
  expect(s.status(ROUTE).status.state).toBe('ready');
}

describe('G32: a ready connection is not a current observation of the session', () => {
  it('after a reconnect, before the open reply, nothing says the old running turn or the closed question is current', async () => {
    const host = scriptedHost(takeOnce);
    host.status = 'running';
    const s = service(host);
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    expect(win.shown()!.host.state?.status).toBe('running');
    expect(win.status()).toEqual({ phase: 'open' });
    // While this connection is down the turn is stopped elsewhere and the question closes.
    host.status = null;
    host.decisions.delete('toolu_q');
    host.holdOpens = true;
    host.pipes.at(-1)!.close({ code: 'closed' } as never);
    await reconnected(s, host, 2);
    await win.settle();
    expect(presentClaims(win)).toEqual([]);
    host.holdOpens = false;
    host.heldOpens.splice(0).forEach((release) => release());
    await win.settle();
    expect(win.shown()!.host.state?.status).toBe('idle');
    expect(win.status()).toMatchObject({ phase: 'held', title: 'Closed' });
  });

  it('paused, a second window reopening it, and the host no longer having it: nothing says the old state is current', async () => {
    const host = scriptedHost(takeOnce);
    host.status = 'running';
    const s = service(host);
    await ready(s);
    const a = cardWindow(s, 'wa', 'a');
    await a.settle();
    expect(a.status()).toEqual({ phase: 'open' });
    host.pipes.at(-1)!.send({ type: 'paused', sessionId: 's1' } as never);
    await a.settle();
    expect(a.shown()!.host.paused).toBe('evicted');
    expect(presentClaims(a)).toEqual([]);
    // Window B reopens it; the host's reply is held, then says it no longer has the session.
    host.holdOpens = true;
    host.unavailableNext = true;
    const b = cardWindow(s, 'wb', 'b');
    await a.settle();
    await b.settle();
    expect(presentClaims(a)).toEqual([]);
    expect(presentClaims(b)).toEqual([]);
    host.holdOpens = false;
    host.heldOpens.splice(0).forEach((release) => release());
    await a.settle();
    await b.settle();
    expect(b.shown()!.host.unavailable).toBe('unknownSession');
    expect(presentClaims(a)).toEqual([]);
    expect(presentClaims(b)).toEqual([]);
  });

  it('a session the host said it did not have, served again on the next connection, is current again without a reopen', async () => {
    const host = scriptedHost(takeOnce);
    const s = service(host);
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    // The client opens the session again on a new connection; the host does not have it then.
    host.unavailableNext = true;
    host.pipes.at(-1)!.close({ code: 'closed' } as never);
    await reconnected(s, host, 2);
    await win.settle();
    expect(win.shown()!.host.unavailable).toBe('unknownSession');
    expect(presentClaims(win)).toEqual([]);
    // On the connection after that the client opens it again (it never ended that open), and the host has it.
    host.pipes.at(-1)!.close({ code: 'closed' } as never);
    await reconnected(s, host, 3);
    await win.settle();
    expect(win.shown()!.host.unavailable).toBeUndefined();
    expect(win.shown()!.host.state).toMatchObject({ status: 'waiting' });
    expect(win.status()).toEqual({ phase: 'open' });
  });

  it('G36: a request the client gives up on closes its connection, and nothing it saw on that connection is current after', async () => {
    // Only the timeouts are faked, so the production control deadline can pass and the reconnect backoff not yet.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const host = scriptedHost(takeOnce);
      host.status = 'running';
      // The host never answers a prompt.
      host.onPrompt = () => {};
      const s = service(host, zeroDelayTimers());
      const until = async (what: string, check: () => boolean) => {
        for (let i = 0; i < 400 && !check(); i++) { await vi.advanceTimersByTimeAsync(0); await fastTick(); }
        expect(check(), what).toBe(true);
      };
      s.retry(ROUTE);
      await until('first ready', () => s.status(ROUTE).status.state === 'ready');
      const win = cardWindow(s, 'w1', 'ans', { tick: fastTick });
      await win.settle();
      expect(win.status()).toEqual({ phase: 'open' });
      void win.prompt('go on', 'p1');
      await win.settle();
      // The connection drops; on the next one hello, the open page and a fresh state land, and the saved prompt is
      // sent again and gets no reply.
      host.pipes.at(-1)!.close({ code: 'closed' } as never);
      await until('reconnected with the state landed', () => host.pipes.length === 2 && s.status(ROUTE).status.state === 'ready' && host.frames.filter((f) => f.type === 'submitPrompt').length === 2 && win.shown()?.host.state !== null && win.status()?.phase === 'open');
      await win.settle();
      expect(win.shown()!.host.state).toMatchObject({ status: 'running' });
      // Meanwhile the turn ends and the question closes on the host; this connection never hears of it.
      host.status = null;
      host.decisions.delete('toolu_q');
      const seen = win.heard();
      // The resent prompt's control deadline passes; the reconnect backoff (500 ms or more) does not.
      await vi.advanceTimersByTimeAsync(30_000);
      for (let i = 0; i < 20; i++) { await fastTick(); await win.settle(); }
      expect(win.heard()).toBeGreaterThan(seen);
      const shown = win.shown()!;
      expect(host.pipes.length).toBe(2);
      expect(shown.host.state).toBeNull();
      expect(shown.executing).toBeFalsy();
      expect(shown.host.decisionCards.find((c) => c.toolCallId === 'toolu_q')).toMatchObject({ decisionState: 'unknown' });
      expect(win.status()).not.toMatchObject({ phase: 'open' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a publication whose decoration throws says nothing about any decision now: the earlier one\'s decision states are not reused', async () => {
    const host = scriptedHost(takeOnce).withSecond();
    // A decision the host lists open whose raised row is not among the rows: listed as waiting without a card.
    host.decisions.set('toolu_z', 'open');
    const s = service(host);
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    expect(win.status()).toEqual({ phase: 'open' });
    expect(win.shown()!.host.openWithoutCard.map((d) => d.decisionId)).toEqual(['toolu_z']);
    try {
      decoration.throws = true;
      const seen = win.heard();
      // The host's next state frame makes main publish again.
      host.pipes.at(-1)!.send({ type: 'sessionState', state: host.state() } as never);
      await win.settle();
      expect(win.heard()).toBeGreaterThan(seen);
      const shown = win.shown()!;
      expect(shown.host.decisionCards.map((c) => [c.toolCallId, c.decisionState])).toEqual([['toolu_q', 'unknown'], ['toolu_r', 'unknown']]);
      expect(shown.host.openWithoutCard).toEqual([]);
      expect(win.status()).toMatchObject({ phase: 'held', title: 'Status unknown' });
    } finally {
      decoration.throws = false;
    }
    // Decoration works again: the next publication is decorated from the certified state.
    host.pipes.at(-1)!.send({ type: 'sessionState', state: host.state() } as never);
    await win.settle();
    expect(win.status()).toEqual({ phase: 'open' });
  });

  it('a host restart: the previous boot\'s state is not shown as current before the new boot\'s arrives', async () => {
    const host = scriptedHost(takeOnce);
    host.status = 'running';
    const s = service(host);
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    expect(win.shown()!.host.state?.bootId).toBe('boot-1');
    host.restart();
    host.status = null;
    host.holdOpens = true;
    host.pipes.at(-1)!.close({ code: 'closed' } as never);
    await reconnected(s, host, 2);
    await win.settle();
    expect(presentClaims(win)).toEqual([]);
    host.holdOpens = false;
    host.heldOpens.splice(0).forEach((release) => release());
    await win.settle();
    expect(win.shown()!.host.state).toMatchObject({ bootId: 'boot-2', status: 'waiting' });
  });

  it('an epoch change with the page ahead of its state: the old epoch\'s state never turns a provider abort into the outcome', async () => {
    const host = scriptedHost(takeOnce);
    host.status = 'running';
    const s = service(host);
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    // The host's database was reset: a new epoch whose rows hold a question call and the provider's abort, and whose state lists that question open.
    host.epoch = 'm:e2';
    host.status = null;
    host.decisions.clear();
    host.decisions.set('toolu_x', 'open');
    host.openRows = [
      { seq: 1, createdAt: 2_001, source: 'claude-code', direction: 'input', content: JSON.stringify({ prompt: 'ask again' }), hidden: false },
      { seq: 2, createdAt: 2_002, source: 'claude-code', direction: 'output', content: JSON.stringify({ type: 'assistant', message: { id: 'msg_x', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_x', name: 'AskUserQuestion', input: QUESTION }] } }), hidden: false },
      { seq: 3, createdAt: 2_003, source: 'claude-code', direction: 'input', content: JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'Request aborted', is_error: true }] } }), hidden: false },
    ];
    host.holdOpens = true;
    host.splitOpenState = true;
    host.pipes.at(-1)!.close({ code: 'closed' } as never);
    await reconnected(s, host, 2);
    await win.settle();
    expect(presentClaims(win)).toEqual([]);
    // The page lands; its state is still held.
    host.heldOpens.shift()!();
    await win.settle();
    expect(win.shown()!.host.epoch).toBe('m:e2');
    expect(presentClaims(win)).toEqual([]);
    host.holdOpens = false;
    host.heldOpens.splice(0).forEach((release) => release());
    await win.settle();
    expect(win.shown()!.host.state).toMatchObject({ epoch: 'm:e2' });
    expect(win.statusOf('toolu_x')).toMatchObject({ phase: 'held', title: 'Asked earlier' });
  });
});

/**
 * An answered question on the production local host, every card state a window
 * shows from the click on, in order. The host built today sends a decision's
 * rows ahead of the state that drops it. `olderHost`: one built before that
 * (2026-12-23) sends the state on its own timer and the rows on theirs, up to
 * 300 ms later; made here by holding today's host's rows back until the state
 * without the decision has gone out and `rowDelayMs` more has passed.
 */
describe('from "Answer sent" to the result, against the real host', () => {
  function olderHost(l: LocalHostLab, rowDelayMs: number | null) {
    const pipe = l.pairs.at(-1)!.host;
    const send = pipe.send.bind(pipe);
    let held: Array<Parameters<typeof send>[0]> | null = null;
    let stateGone = false;
    const reordered = { rowsHeld: 0 };
    pipe.send = (frame) => {
      const f = frame as Frame;
      if (f.type === 'live' && (held || JSON.stringify(f.messages).includes('nimbalyst_tool_result'))) { (held ??= []).push(frame); reordered.rowsHeld++; return 'ok'; }
      const state = f.type === 'sessionState' ? f.state : f.type === 'reply' && typeof f.result?.rev === 'number' ? f.result : null;
      const sent = send(frame);
      if (held && !stateGone && state && state.decisions.length === 0) {
        stateGone = true;
        if (rowDelayMs !== null) setTimeout(() => { const out = held ?? []; held = null; for (const row of out) if (!pipe.closed) send(row); }, rowDelayMs);
      }
      return sent;
    };
    return reordered;
  }

  async function answered(options: { rowDelayMs?: number | null; answerRowHoldMs?: number; answer?: 'pick' | 'decline' } = {}) {
    const directory = mkdtempSync(join(tmpdir(), 'nimbalyst-host-card-lab-'));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const l = await startLocalHostLab({ directory });
    cleanups.push(() => l.stop());
    const hostList = createMemoryHostList();
    const s = createHostConnections({ root: join(directory, 'desktop'), hostList, connectFor: () => l.connect, client: { name: 't', version: '0', instanceId: 't' }, log: () => {}, broadcastStatus: () => {}, snapshotDelayMs: 0, storeOptions: { fs: FAST_FS }, ...(options.answerRowHoldMs !== undefined ? { answerRowHoldMs: options.answerRowHoldMs } : {}) });
    cleanups.push(() => s.shutdown());
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    const { sessionKey } = await s.createSession(added.routeId, { provider: 'claude-code' });
    const store = createStore();
    const card = createHostCardStatusAtom(sessionKey, 'toolu_1');
    const states: string[] = [];
    const texts: string[] = [];
    const note = () => { const st = store.get(card); if (st.phase === 'held') texts.push(st.text); const word = st.phase === 'held' ? st.title : st.phase; if (states.at(-1) !== word) states.push(word); };
    cleanups.push(store.sub(card, note));
    s.watch(sessionKey, 'lab-w', (snapshot) => dispatchHostCards(sessionKey, { type: 'publication', pub: publicationFromHostSnapshot('lab-w', snapshot.host) }, store));
    const until = async (what: string, done: () => boolean, ms = 8_000) => { for (const started = Date.now(); !done();) { if (Date.now() - started > ms) throw new Error(`timed out waiting for ${what}; card: ${states.join(' > ')}`); await new Promise((resolve) => setTimeout(resolve, 2)); } };
    await s.submitPrompt(sessionKey, { text: 'ask me' });
    await until('the open question', () => states.at(-1) === 'open');
    const older = options.rowDelayMs !== undefined ? olderHost(l, options.rowDelayMs) : null;
    states.length = 0;
    const host = createHostWidgetHost({ sessionKey, workspacePath: '/w', store, stop: async () => {}, newId: () => 'a-1', invoke: (_channel, key, raw) => s.answerDecision(key as string, raw as never) });
    await (options.answer === 'decline' ? host.askUserQuestionCancel('toolu_1') : host.askUserQuestionSubmit('toolu_1', { 'Red or blue?': 'Blue' }));
    return { states, texts, older, until };
  }

  it('today\'s host: no "Closed" comes between the answer and its result', async () => {
    const { states, until } = await answered();
    await until('the result', () => states.at(-1) === 'answered');
    expect(states).not.toContain('Closed');
  });

  it.each([[0], [250]])('an older host, its rows %i ms behind the state: "Answer sent" stays until the result', async (rowDelayMs) => {
    const { states, older, until } = await answered({ rowDelayMs });
    await until('the result', () => states.at(-1) === 'answered');
    expect(older!.rowsHeld).toBeGreaterThan(0);
    expect(states).toContain('Answer sent');
    expect(states).not.toContain('Closed');
  });

  it('a declined question on an older host reads "Closed" only with its reason', async () => {
    const { states, texts, until } = await answered({ rowDelayMs: 100, answer: 'decline' });
    await until('the result', () => texts.at(-1) === 'Declined.');
    expect(states.slice(-2)).toEqual(['Answer sent', 'Closed']);
    expect(texts.filter((text) => /how it closed is not/.test(text))).toEqual([]);
  });

  it('a result row that never comes ends the hold at its bound, and the card says it is closed', async () => {
    const { states, until } = await answered({ rowDelayMs: null, answerRowHoldMs: 150 });
    await until('the end of the hold', () => states.at(-1) === 'Closed');
    expect(states.at(-2)).toBe('Answer sent');
  });
});

/** The wait for a result row, long enough that only the event under test can end it. */
describe('the wait for a result row ends with what makes it pointless', () => {
  const HOLD_MS = 45_000;

  /** An answer the host took, whose row never comes: the card reads "Answer sent" and main's row timer runs. */
  async function waiting() {
    const host = scriptedHost((f, send, h) => { takeOnce(f, send, h); send({ type: 'sessionState', state: h.state() }); });
    const holds = new Set<unknown>();
    const s = service(host, {
      answerRowHoldMs: HOLD_MS,
      setTimer: (cb, ms) => { const handle = setTimeout(cb, ms); if (ms === HOLD_MS) holds.add(handle); return handle; },
      clearTimer: (handle) => { holds.delete(handle); clearTimeout(handle as ReturnType<typeof setTimeout>); },
    });
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    const sent = win.answer('Red');
    const until = async (what: string, done: () => boolean) => { for (const started = Date.now(); !done();) { if (Date.now() - started > 8_000) throw new Error(`timed out waiting for ${what}; card: ${JSON.stringify(win.status())}`); await win.settle(); } };
    await until('the wait', () => holds.size === 1);
    await sent;
    expect(win.status()).toMatchObject({ phase: 'held', title: 'Answer sent' });
    return { host, s, win, holds, until };
  }

  it('the host opens the question again: the card can be answered', async () => {
    const { host, win, holds, until } = await waiting();
    host.decisions.set('toolu_q', 'open');
    host.pipes.at(-1)!.send({ type: 'sessionState', state: host.state() } as never);
    await until('the open question', () => win.status()?.phase === 'open');
    expect(holds.size).toBe(0);
  });

  it('a reconnect to a reset database: nothing of the old epoch\'s answer is shown', async () => {
    const { host, s, win, holds, until } = await waiting();
    host.epoch = 'm:e2';
    host.openRows = [{ seq: 1, createdAt: 2_001, source: 'claude-code', direction: 'input', content: JSON.stringify({ prompt: 'fresh' }), hidden: false }];
    host.pipes.at(-1)!.close({ code: 'closed' } as never);
    await reconnected(s, host, 2);
    await until('the new epoch', () => win.shown()!.host.epoch === 'm:e2' && win.shown()!.host.state !== null);
    expect(holds.size).toBe(0);
    expect(win.shown()!.host.settling).toEqual([]);
    expect(win.status()).not.toMatchObject({ title: 'Answer sent' });
  });

  it('the route is removed: its timer goes with it, and the card says no more than the removal', async () => {
    const { s, win, holds } = await waiting();
    await s.remove(ROUTE);
    expect(holds.size).toBe(0);
    await win.settle();
    expect(win.status()).not.toMatchObject({ title: 'Answer sent' });
  });
});

describe('a card hold ends with the host silent', () => {
  it('G13 terminal: a reply followed in the same read by the host\'s final open state ends, without another host event', async () => {
    // Another answer is being delivered; it then fails and the host reopens the question (decisionBroker notDelivered).
    const host = scriptedHost((f, send) => {
      send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'answerInFlight', message: 'Another answer is being delivered.', retry: 'never', byThisAnswer: false } });
      send({ type: 'sessionState', state: host.state() });
    });
    const s = service(host);
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    expect(win.status()).toEqual({ phase: 'open' });
    const sent = win.answer('Red');
    await win.settle();
    await sent;
    await win.settle();
    // The host now says nothing unasked. Main's own publications are all there is.
    expect(win.titles).toContain('Closed');
    expect(win.status()).toEqual({ phase: 'open' });
    // One read for the one outcome (the call's result shares the resolution's); publications ask for none.
    expect(host.reads).toBe(1);
    s.refreshView(KEY);
    s.refreshView(KEY);
    await win.settle();
    expect(host.reads).toBe(1);
  });

  it('G18: a state read the host refuses on a ready connection ends its hold within the attempt bound', async () => {
    const host = scriptedHost((f, send) => {
      send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'answerInFlight', message: 'Another answer is being delivered.', retry: 'never', byThisAnswer: false } });
      send({ type: 'sessionState', state: host.state() });
    });
    host.refuseReads = { code: 'busy', retry: 'sameId', times: Infinity };
    const logs: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const s = service(host, { stateReadRetryMs: 0, log: (event: string, data?: Record<string, unknown>) => { logs.push({ event, data }); } } as Partial<HostConnectionsDeps>);
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    const sent = win.answer('Red');
    await win.settle();
    await sent;
    for (let i = 0; i < 5; i++) await win.settle();
    expect(s.status(ROUTE).status.state).toBe('ready');
    expect(host.reads).toBe(3);
    // Giving up is logged once for the episode, with no host text in the line.
    const gaveUp = logs.filter((l) => l.event === 'remote-hosts:state-read-gave-up');
    expect(gaveUp).toEqual([{ event: 'remote-hosts:state-read-gave-up', data: { routeId: ROUTE, sessionId: 's1', attempts: 3, reason: 'refused' } }]);
    expect(JSON.stringify(logs)).not.toContain('SQLITE');
    expect(win.status()).toEqual({ phase: 'open' });
    s.refreshView(KEY);
    await win.settle();
    expect(host.reads).toBeLessThanOrEqual(3);
  });

  it('G13 answer sent: a reply for this answer\'s delivery followed by the host reopening it ends, without another host event', async () => {
    const host = scriptedHost((f, send) => {
      send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'answerInFlight', message: 'This answer is being delivered.', retry: 'never', byThisAnswer: true } });
      send({ type: 'sessionState', state: host.state() });
    });
    const s = service(host);
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    const sent = win.answer('Red');
    await win.settle();
    await sent;
    await win.settle();
    expect(win.titles).toContain('Answer sent');
    expect(win.status()).toEqual({ phase: 'open' });
  });

  it('G13, Send again: an outbox action\'s outcome followed by the host\'s final open state ends the same way', async () => {
    let answers = 0;
    const host = scriptedHost((f, send) => {
      answers++;
      if (answers === 1) { host.restart(); host.pipes.at(-1)!.close({ code: 'closed' } as never); return; }
      send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'answerInFlight', message: 'Another answer is being delivered.', retry: 'never', byThisAnswer: false } });
      send({ type: 'sessionState', state: host.state() });
    });
    const s = service(host);
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    const sent = win.answer('Red');
    for (let i = 0; i < 400 && !host.frames.some((f) => f.type === 'getOperationStatus'); i++) await win.settle();
    await sent;
    await win.settle();
    expect(win.status()).toMatchObject({ phase: 'held', title: 'Waiting below' });
    const reads = host.reads;
    // Main's read after the outcome is held, so its settling record is what the window sees meanwhile.
    host.holdReads = true;
    const acted = win.act('sendAgain', 'ans-1');
    await win.settle();
    await acted;
    await win.settle();
    expect(win.status()).toEqual({ phase: 'held', title: 'Closed', text: 'When this answer arrived, another answer was already being delivered.' });
    expect(win.shown()!.host.settling).toEqual([{ decisionId: 'toolu_q', kind: 'closed', closedState: 'otherInFlight' }]);
    host.holdReads = false;
    host.heldReads.splice(0).forEach((release) => release());
    await win.settle();
    expect(win.status()).toEqual({ phase: 'open' });
    expect(win.shown()!.host.settling).toEqual([]);
    expect(host.reads).toBe(reads + 1);
  });

  it('G13, read failed: the state on the next connection\'s open page ends the hold', async () => {
    const logs: string[] = [];
    const host = scriptedHost((f, send) => {
      send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'answerInFlight', message: 'Another answer is being delivered.', retry: 'never', byThisAnswer: false } });
      send({ type: 'sessionState', state: host.state() });
    });
    const s = service(host, { log: (message) => { logs.push(message); } });
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    // The read after the outcome never gets a reply: the connection drops under it.
    host.holdReads = true;
    const sent = win.answer('Red');
    for (let i = 0; i < 400 && host.reads === 0; i++) await tick();
    host.holdReads = false;
    host.pipes.at(-1)!.close({ code: 'closed' } as never);
    await win.settle();
    await sent;
    for (let i = 0; i < 400 && host.frames.filter((f) => f.type === 'open').length < 2; i++) await win.settle();
    await win.settle();
    expect(logs).toContain('remote-hosts:state-read-gave-up');
    // Nothing waited on the failed read: the disconnect ended the settling, and the reconnect's open page carried the state, with no read asked for it.
    expect(host.reads).toBe(1);
    expect(win.titles).toContain('Closed');
    expect(win.status()).toEqual({ phase: 'open' });
  });

  it('no watched view, no read: an outcome that lands after the last window let go asks the host nothing', async () => {
    let release: (() => void) | null = null;
    const host = scriptedHost((f, send) => {
      release = () => send({ type: 'reply', reqId: f.reqId, ok: true, result: { outcome: 'applied', state: 'answered', decisionId: f.decisionId, answerId: f.answerId, duplicate: false } });
    });
    const s = service(host);
    await ready(s);
    const shown: unknown[] = [];
    const off = s.watch(KEY, 'w9', (snapshot) => shown.push(snapshot));
    for (let i = 0; i < 400 && !shown.some((x) => (x as { host: { decisionCards: unknown[] } }).host.decisionCards.length > 0); i++) await tick();
    const answered = s.answerDecision(KEY, { decisionId: 'toolu_q', answerId: 'x1', answer: { type: 'decline' }, card: { toolCallId: 'toolu_q', epoch: 'm:e1' } });
    for (let i = 0; i < 400 && !release; i++) await tick();
    off();
    release!();
    await answered;
    for (let i = 0; i < 20; i++) await tick();
    expect(host.reads).toBe(0);
  });

  it('G14: a rejected answer whose removal from the store failed does not hold the card above it', async () => {
    const shim = faultFs();
    const host = scriptedHost((f, send) => {
      // The next store write (removing the settled entry) fails once.
      shim.arm({ op: 'renameSync', kind: 'throw' });
      send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'answerRejected', message: 'Busy.', retry: 'sameId', detail: 'hostStorageFailed' } });
    });
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } } });
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    const sent = win.answer('Red');
    await win.settle();
    await sent;
    await win.settle();
    expect(shim.hit).toBe(true);
    // The settled entry is still on disk, and main lists it resolved.
    const root = (s as unknown as { root: string }).root;
    const onDisk = readdirSync(join(root), { recursive: true }).map(String).filter((p) => p.endsWith('client.json')).map((p) => readFileSync(join(root, p), 'utf8')).join('');
    expect(onDisk).toContain('"ans-1"');
    expect(win.status()).toEqual({ phase: 'open', note: 'lab could not take your answer just now. You can answer again.' });
  });

  it('saved: an answer the restarted host has no record of is followed by a publication of the outbox, which then speaks for the card', async () => {
    const host = scriptedHost(() => {
      // The host goes down with the answer out and comes back as a new boot.
      host.restart();
      host.pipes.at(-1)!.close({ code: 'closed' } as never);
    });
    const s = service(host);
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    const sent = win.answer('Red');
    for (let i = 0; i < 400 && !host.frames.some((f) => f.type === 'getOperationStatus'); i++) await win.settle();
    await sent;
    await win.settle();
    // No remembered attempt is left; the entry waiting for the person speaks for the card, with Send again below.
    expect(win.seen).toContain('handoff');
    expect([...win.state().attempts.values()].map((a) => a.phase)).toEqual([]);
    expect(win.status()).toEqual({ phase: 'held', title: 'Waiting below', text: 'lab did not confirm this answer. See below the transcript.' });
  });

  it('unverified save: a save that could not be verified is followed by a publication that settles it', async () => {
    const shim = faultFs();
    const host = scriptedHost((f, send, h) => {
      h.decisions.delete('toolu_q');
      send({ type: 'reply', reqId: f.reqId, ok: true, result: { outcome: 'applied', state: 'answered', decisionId: f.decisionId, answerId: f.answerId, duplicate: false } });
    });
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } } });
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    // The save lands, then reports a failure.
    // The rename lands and reports a failure, and client.json cannot be read back to tell.
    shim.arm({ op: 'renameSync', kind: 'throwAfter', then: { op: 'readFileSync', kind: 'throw' } });
    const sent = win.answer('Red');
    await win.settle();
    await sent;
    await win.settle();
    expect(shim.hit).toBe(true);
    // The attempt is settled by main's publication: the entry landed, and the outbox speaks for the card.
    expect(win.titles).toContain('May or may not be saved');
    expect([...win.state().attempts.values()].map((a) => a.phase)).toEqual([]);
    // The entry landed but the client is not sending it on this connection (never sent): the card and strip say so.
    expect(win.outbox()).toEqual([expect.objectContaining({ id: 'ans-1', state: 'pending', active: false, wasSent: false })]);
    expect(win.status()).toEqual({ phase: 'held', title: 'Waiting below', text: 'Your answer is saved on this computer and is not being sent right now. See below the transcript.' });
    expect(answersSent(host)).toEqual([]);
    await sendAgainFromStrip(win);
    // Send again sent that same id, once, and the card follows the host.
    expect(answersSent(host)).toEqual(['ans-1:{"type":"answer","value":{"answers":{"Red or blue?":"Red"}}}']);
    expect(win.outbox()).toEqual([]);
    expect(win.status()).toMatchObject({ phase: 'held', title: 'Closed' });
  });

  it('not being sent after a queued save (its send record could not be written): shown so, and Send again sends it once', async () => {
    const shim = faultFs();
    const host = scriptedHost(takeOnce);
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } } });
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    // The entry is saved (first write); the write that records its send fails, so it is not sent.
    shim.arm({ op: 'renameSync', kind: 'throw', nth: 2 });
    const sent = win.answer('Red');
    await win.settle();
    await sent;
    await win.settle();
    expect(shim.hit).toBe(true);
    expect(win.titles).toContain('Saved');
    expect(answersSent(host)).toEqual([]);
    expect(win.outbox()).toEqual([expect.objectContaining({ id: 'ans-1', state: 'pending', active: false, wasSent: false })]);
    expect(win.strip()).toEqual([expect.objectContaining({ id: 'ans-1', status: 'needsPerson', label: 'Answer saved on this computer; not being sent.', actions: ['sendAgain'] })]);
    expect(win.status()).toMatchObject({ phase: 'held', title: 'Waiting below' });
    await sendAgainFromStrip(win);
    expect(answersSent(host)).toEqual(['ans-1:{"type":"answer","value":{"answers":{"Red or blue?":"Red"}}}']);
    expect(win.status()).toMatchObject({ phase: 'held', title: 'Closed' });
  });

  it('while reconnecting the card is not answerable: it says its state is unknown, and the strip offers nothing', async () => {
    const host = scriptedHost(takeOnce);
    const s = service(host);
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    expect(win.status()).toMatchObject({ phase: 'open' });
    host.connectable = false;
    host.pipes.at(-1)!.close({ code: 'closed' } as never);
    for (let i = 0; i < 400 && s.status(ROUTE).status.state === 'ready'; i++) await tick();
    await win.settle();
    expect(win.status()).toEqual({ phase: 'held', title: 'Status unknown', text: 'Current state from lab is not loaded here. See the connection status above.' });
    expect(win.shown()!.host.state).toBeNull();
    expect(win.shown()!.host.decisionCards.find((c) => c.toolCallId === 'toolu_q')).toMatchObject({ decisionState: 'unknown' });
    expect(win.strip()).toEqual([]);
    expect(answersSent(host)).toEqual([]);
  });

  it('a reconnect: the client\'s own pass sends a pending entry it was not sending, once', async () => {
    const { s, host, win } = await notBeingSentAnswer();
    host.pipes.at(-1)!.close({ code: 'closed' } as never);
    for (let i = 0; i < 400 && host.frames.filter((f) => f.type === 'answerDecision').length === 0; i++) await win.settle();
    await win.settle();
    expect(s.status(ROUTE).status.state).toBe('ready');
    expect(answersSent(host)).toEqual(['ans-1:{"type":"answer","value":{"answers":{"Red or blue?":"Red"}}}']);
    expect(win.outbox()).toEqual([]);
    expect(win.status()).toMatchObject({ phase: 'held', title: 'Closed' });
  });

  it('Send again racing a reconnect: the same id goes twice, and the host takes it once', async () => {
    // The host takes Send again's copy, and the connection drops before its reply: the reconnect's pass sends it again.
    let dropped = false;
    const { s, host, win } = await notBeingSentAnswer((f, send, h) => {
      if (!dropped) { dropped = true; h.taken.add(f.answerId); h.decisions.delete('toolu_q'); h.pipes.at(-1)!.close({ code: 'closed' } as never); return; }
      takeOnce(f, send, h);
    });
    const acted = win.act('sendAgain', 'ans-1');
    for (let i = 0; i < 400 && host.frames.filter((f) => f.type === 'answerDecision').length < 2; i++) await win.settle();
    await acted;
    await win.settle();
    expect(host.pipes.length).toBe(2);
    expect(s.status(ROUTE).status.state).toBe('ready');
    // The host's frames: the same id on both connections, taken once (the second reply says duplicate).
    expect(host.frames.filter((f) => f.type === 'answerDecision').map((f) => f.answerId)).toEqual(['ans-1', 'ans-1']);
    expect([...host.taken]).toEqual(['ans-1']);
    expect(win.outbox()).toEqual([]);
    expect(win.status()).toMatchObject({ phase: 'held', title: 'Closed' });
  });

  it('not this card: an answer refused because the card changed is followed by a publication that settles it', async () => {
    const host = scriptedHost(() => {});
    const s = service(host);
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    expect(win.status()).toEqual({ phase: 'open' });
    // The host resets the session in the same epoch; main publishes the new drawing, which this window has not read yet.
    host.resetOnOpen = true;
    host.pipes.at(-1)!.close({ code: 'closed' } as never);
    for (let i = 0; i < 400 && !(s.status(ROUTE).status.state === 'ready' && host.frames.filter((f) => f.type === 'open').length === 2 && win.pending() > 0); i++) await tick();
    for (let i = 0; i < 20; i++) await tick();
    const sent = win.answer('Red');
    await win.settle();
    await sent;
    await win.settle();
    expect(answersSent(host)).toEqual([]);
    // Refused before anything was saved; the reply held the card only until main's next publication.
    expect(win.seen).toContain('handoff');
    expect([...win.state().attempts.values()].map((a) => a.phase)).toEqual([]);
  });

  /** The G14 sequence, then the person answers again: the second answer is taken (applied) and the host closes the decision. */
  async function afterStaleRejection() {
    const shim = faultFs();
    let answers = 0;
    const host = scriptedHost((f, send, h) => {
      answers++;
      if (answers === 1) {
        shim.arm({ op: 'renameSync', kind: 'throw' });
        send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'answerRejected', message: 'Busy.', retry: 'sameId', detail: 'hostStorageFailed' } });
        return;
      }
      h.decisions.delete('toolu_q');
      send({ type: 'reply', reqId: f.reqId, ok: true, result: { outcome: 'applied', state: 'answered', decisionId: f.decisionId, answerId: f.answerId, duplicate: false } });
    });
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } } });
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    const first = win.answer('Red');
    await win.settle();
    await first;
    await win.settle();
    expect(win.status()).toMatchObject({ phase: 'open' });
    return { s, host, win };
  }

  it('G14 (a): answering again with the same body sends it again under the same id, and the card follows the host', async () => {
    const { host, win } = await afterStaleRejection();
    const again = win.answer('Red');
    await win.settle();
    await again;
    await win.settle();
    // The id the host asked for (retry sameId). The first life is settled (its removal failed), so the
    // client replaces that leftover with a new entry under the same id and sends it once; the host takes
    // an id at most once.
    expect(answersSent(host)).toEqual(['ans-1:{"type":"answer","value":{"answers":{"Red or blue?":"Red"}}}', 'ans-1:{"type":"answer","value":{"answers":{"Red or blue?":"Red"}}}']);
    expect(win.status()).toMatchObject({ phase: 'held', title: 'Closed' });
  });

  it('G14 (b): answering again with another body sends that answer, and only it', async () => {
    const { host, win } = await afterStaleRejection();
    const again = win.answer('Blue');
    await win.settle();
    await again;
    await win.settle();
    expect(answersSent(host)).toEqual(['ans-1:{"type":"answer","value":{"answers":{"Red or blue?":"Red"}}}', 'ans-2:{"type":"answer","value":{"answers":{"Red or blue?":"Blue"}}}']);
    expect(win.status()).toMatchObject({ phase: 'held', title: 'Closed' });
  });
});

/** What `client.json` holds for the route now, as text. */
function onDisk(s: HostConnections): string {
  const root = (s as unknown as { root: string }).root;
  return readdirSync(join(root), { recursive: true }).map(String).filter((p) => p.endsWith('client.json')).map((p) => readFileSync(join(root, p), 'utf8')).join('');
}

/** The outbox entries in the route's client.json, read from disk. */
function outboxOnDisk(s: HostConnections): Array<{ id: string; op: string; state: string; request?: unknown }> {
  const raw = onDisk(s);
  if (!raw) return [];
  const find = (o: unknown): unknown[] | undefined => {
    if (!o || typeof o !== 'object') return undefined;
    const rec = o as Record<string, unknown>;
    if (Array.isArray(rec.outbox)) return rec.outbox;
    for (const v of Object.values(rec)) { const got = find(v); if (got) return got; }
    return undefined;
  };
  return (find(JSON.parse(raw)) ?? []) as Array<{ id: string; op: string; state: string; request?: unknown }>;
}

/** Delivers several rounds: main has nothing more to say, and every hold that was going to end has. */
async function quiet(win: ReturnType<typeof cardWindow>) {
  for (let i = 0; i < 5; i++) await win.settle();
}

const ANSWER_RED = 'ans-1:{"type":"answer","value":{"answers":{"Red or blue?":"Red"}}}';

describe('round 4: holds main owns, with the connection up, the host silent and the person idle', () => {
  it('G18 transient: two refused reads then an answer; the hold ends with the third read', async () => {
    const host = scriptedHost((f, send) => {
      send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'answerInFlight', message: 'Another answer is being delivered.', retry: 'never', byThisAnswer: false } });
      send({ type: 'sessionState', state: host.state() });
    });
    host.refuseReads = { code: 'busy', retry: 'sameId', times: 2 };
    const s = service(host, { stateReadRetryMs: 0 } as Partial<HostConnectionsDeps>);
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    const sent = win.answer('Red');
    await win.settle();
    await sent;
    await quiet(win);
    expect(host.reads).toBe(3);
    expect(win.status()).toEqual({ phase: 'open' });
  });

  it('G18 never: a read refused with retry never is asked once, and the hold ends', async () => {
    const host = scriptedHost((f, send) => {
      send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'answerInFlight', message: 'This answer is being delivered.', retry: 'never', byThisAnswer: true } });
      send({ type: 'sessionState', state: host.state() });
    });
    host.refuseReads = { code: 'invalidRequest', retry: 'never', times: Infinity };
    const s = service(host, { stateReadRetryMs: 0 } as Partial<HostConnectionsDeps>);
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    const sent = win.answer('Red');
    await win.settle();
    await sent;
    await quiet(win);
    expect(host.reads).toBe(1);
    expect(s.status(ROUTE).status.state).toBe('ready');
    expect(win.status()).toEqual({ phase: 'open' });
  });

  it('G19a answer: a refusal whose waiting-state write fails leaves a pending entry the client is not sending; card and strip say so, with Send again and Check status', async () => {
    const shim = faultFs();
    let answers = 0;
    const host = scriptedHost((f, send, h) => {
      answers++;
      if (answers === 1) {
        shim.arm({ op: 'renameSync', kind: 'throw' });
        send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'providerNotSignedIn', message: 'Sign in.', retry: 'afterState' } });
        return;
      }
      takeOnce(f, send, h);
    });
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } } });
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    const sent = win.answer('Red');
    await win.settle();
    await sent;
    await quiet(win);
    expect(shim.hit).toBe(true);
    expect(s.status(ROUTE).status.state).toBe('ready');
    expect(onDisk(s)).toContain('"state":"pending"');
    expect(win.status()).toEqual({ phase: 'held', title: 'Waiting below', text: 'Your answer is saved on this computer and is not being sent right now. See below the transcript.' });
    expect(win.strip()).toEqual([expect.objectContaining({ id: 'ans-1', status: 'needsPerson', label: 'Answer saved on this computer; not being sent.', actions: ['sendAgain', 'checkStatus'] })]);
    await sendAgainFromStrip(win);
    expect(answersSent(host)).toEqual([ANSWER_RED, ANSWER_RED]);
    expect(win.strip()).toEqual([]);
    expect(win.status()).toMatchObject({ phase: 'held', title: 'Closed' });
  });

  it('G19a prompt: a refusal whose waiting-state write fails shows the prompt as not being sent, with its text and actions', async () => {
    const shim = faultFs();
    const host = scriptedHost(takeOnce);
    host.onPrompt = (f, send) => {
      shim.arm({ op: 'renameSync', kind: 'throw' });
      send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'providerNotSignedIn', message: 'Sign in.', retry: 'afterState' } });
    };
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } } });
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    const sent = win.prompt('hello there', 'p-1');
    await win.settle();
    await sent;
    await quiet(win);
    expect(shim.hit).toBe(true);
    expect(onDisk(s)).toContain('"state":"pending"');
    expect(win.strip()).toEqual([expect.objectContaining({ id: 'p-1', text: 'hello there', status: 'needsPerson', label: 'Prompt saved on this computer; not being sent.', actions: ['sendAgain', 'checkStatus'] })]);
  });

  it('G19b answer: a terminal failure whose removal fails does not hold the card or list the entry', async () => {
    const shim = faultFs();
    const host = scriptedHost((f, send) => {
      shim.arm({ op: 'renameSync', kind: 'throw' });
      send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'invalidRequest', message: 'Bad.', retry: 'never' } });
    });
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } } });
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    const sent = win.answer('Red');
    await win.settle();
    await sent.catch(() => {});
    await quiet(win);
    expect(shim.hit).toBe(true);
    expect(onDisk(s)).toContain('"ans-1"');
    expect(win.status()).toMatchObject({ phase: 'open' });
    expect(win.strip()).toEqual([]);
  });

  it('Check status on an answer the host has no record of: the reply is ok, and the strip still offers Send again under a card that points at it', async () => {
    const shim = faultFs();
    const host = scriptedHost((f, send) => {
      shim.arm({ op: 'renameSync', kind: 'throw' });
      send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'providerNotSignedIn', message: 'Sign in.', retry: 'afterState' } });
    });
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } } });
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    const sent = win.answer('Red');
    await win.settle();
    await sent;
    await quiet(win);
    expect(win.strip()).toEqual([expect.objectContaining({ id: 'ans-1', actions: ['sendAgain', 'checkStatus'] })]);
    const checked = win.act('checkStatus', 'ans-1');
    await quiet(win);
    // The client resolves Check status with the answer's outcome: ok, and not a resolution.
    expect(await checked).toMatchObject({ ok: true, result: { outcome: 'notRecorded' } });
    expect(win.outbox()).toEqual([expect.objectContaining({ id: 'ans-1', state: 'needsUser' })]);
    expect(win.status()).toMatchObject({ phase: 'held', title: 'Waiting below' });
    expect(win.strip()).toEqual([expect.objectContaining({ id: 'ans-1', status: 'needsPerson', actions: ['sendAgain', 'checkStatus'] })]);
  });

  it('I5 and G19b prompt: a prompt saved but not sent, then refused for good in the background with its removal failing, stays visible as not accepted with Dismiss', async () => {
    const shim = faultFs();
    const host = scriptedHost(takeOnce);
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } } });
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    // Saved (first write); its send record fails, so the reply is queued and nothing is sent.
    shim.arm({ op: 'renameSync', kind: 'throw', nth: 2 });
    const sent = win.prompt('make it blue', 'p-1');
    await win.settle();
    await sent;
    await win.settle();
    expect(host.frames.filter((f) => f.type === 'submitPrompt')).toEqual([]);
    // The next connection's pass sends it; the host refuses it for good, and removing the entry fails.
    host.onPrompt = (f, send) => {
      shim.arm({ op: 'renameSync', kind: 'throw' });
      send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'invalidRequest', message: 'Bad.', retry: 'never' } });
    };
    host.pipes.at(-1)!.close({ code: 'closed' } as never);
    for (let i = 0; i < 400 && host.frames.filter((f) => f.type === 'submitPrompt').length === 0; i++) await win.settle();
    await quiet(win);
    expect(s.status(ROUTE).status.state).toBe('ready');
    expect(onDisk(s)).toContain('"p-1"');
    expect(win.strip()).toEqual([expect.objectContaining({ id: 'p-1', text: 'make it blue', label: 'This prompt was not accepted by lab.', actions: ['dismiss'] })]);
  });

  it('G20: a second Send again whose store read fails, while the first is out, keeps saying the answer is being sent; one send reaches the host', async () => {
    let release: (() => void) | null = null;
    const shim = faultFs();
    const host = scriptedHost((f, send, h) => {
      release = () => takeOnce(f, send, h);
    });
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } } });
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    shim.arm({ op: 'renameSync', kind: 'throwAfter', then: { op: 'readFileSync', kind: 'throw' } });
    const sent = win.answer('Red');
    await win.settle();
    await sent;
    await win.settle();
    expect(answersSent(host)).toEqual([]);
    const [item] = win.strip();
    expect(item.actions).toContain('sendAgain');
    const first = win.act('sendAgain', 'ans-1');
    for (let i = 0; i < 400 && !release; i++) await tick();
    // The store loses track of client.json: a session-list write lands and cannot be read back.
    shim.arm({ op: 'renameSync', kind: 'throwAfter', then: { op: 'readFileSync', kind: 'throw' } });
    await s.listSessions(ROUTE);
    expect(shim.hits).toBe(2);
    // The stale Send again, still drawn, clicked again: main's read of client.json and the client's both fail once,
    // so the client's join reports a failed outbox write (`onStoreError` putOutbox) although the first send is out.
    shim.arm({ op: 'readFileSync', kind: 'throw', then: { op: 'readFileSync', kind: 'throw' } });
    const second = win.act('sendAgain', 'ans-1');
    await quiet(win);
    expect(shim.hits).toBe(2);
    expect(await second).toMatchObject({ ok: false, state: 'unverified' });
    expect(win.status()).toEqual({ phase: 'held', title: 'Saved, waiting for lab', text: 'Your answer is saved on this computer and waiting to reach lab.' });
    expect(win.strip()).toEqual([expect.objectContaining({ id: 'ans-1', status: 'waiting', actions: [] })]);
    expect(answersSent(host)).toEqual([ANSWER_RED]);
    release!();
    await quiet(win);
    await first;
    expect(answersSent(host)).toEqual([ANSWER_RED]);
    expect(win.strip()).toEqual([]);
  });

  it('I10: an open card on a route that now reaches another host is held, not answerable, and says why', async () => {
    const host = scriptedHost(takeOnce);
    const s = service(host);
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    expect(win.status()).toEqual({ phase: 'open' });
    host.hostId = 'host-t';
    host.pipes.at(-1)!.close({ code: 'closed' } as never);
    for (let i = 0; i < 400 && s.status(ROUTE).status.state !== 'replacedHost'; i++) await tick();
    await quiet(win);
    expect(s.status(ROUTE).status.state).toBe('replacedHost');
    expect(win.status()).toEqual({ phase: 'held', title: 'Status unknown', text: 'Current state from lab is not loaded here. See the connection status above.' });
  });
});

/** Timers as production makes them, with the retry waits (`ms`) of main's state read counted while armed. */
function countedTimers(ms: number) {
  const armed = new Set<unknown>();
  return {
    armed,
    setTimer: (cb: () => void, wait: number) => {
      const handle = setTimeout(() => { armed.delete(handle); cb(); }, wait);
      if (wait === ms) armed.add(handle);
      return handle;
    },
    clearTimer: (handle: unknown) => { armed.delete(handle); clearTimeout(handle as ReturnType<typeof setTimeout>); },
  };
}

describe('round 4: main\'s settling, its exits, and the publication after every settled call', () => {
  const RETRY = 60_000;
  /** An answer whose state read the host refuses once: main's settling record is out and its retry wait is armed. */
  async function settlingWithArmedRetry() {
    const host = scriptedHost((f, send) => {
      send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'answerInFlight', message: 'Another answer is being delivered.', retry: 'never', byThisAnswer: false } });
      send({ type: 'sessionState', state: host.state() });
    });
    host.refuseReads = { code: 'busy', retry: 'sameId', times: Infinity };
    const timers = countedTimers(RETRY);
    const s = service(host, { stateReadRetryMs: RETRY, setTimer: timers.setTimer, clearTimer: timers.clearTimer } as Partial<HostConnectionsDeps>);
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    const sent = win.answer('Red');
    await win.settle();
    await sent;
    await quiet(win);
    expect(host.reads).toBe(1);
    expect(timers.armed.size).toBe(1);
    expect(win.shown()!.host.settling).toEqual([{ decisionId: 'toolu_q', kind: 'closed', closedState: 'otherInFlight' }]);
    expect(win.status()).toMatchObject({ phase: 'held', title: 'Closed' });
    return { host, s, win, timers };
  }

  it('I11: a window that opens while main settles shows the same as the first, from the same publication, and both leave it on the same one', async () => {
    const host = scriptedHost((f, send) => {
      send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'answerInFlight', message: 'This answer is being delivered.', retry: 'never', byThisAnswer: true } });
      send({ type: 'sessionState', state: host.state() });
    });
    host.holdReads = true;
    const s = service(host);
    await ready(s);
    const a = cardWindow(s, 'wa');
    await a.settle();
    const sent = a.answer('Red');
    await a.settle();
    await sent;
    await quiet(a);
    expect(a.status()).toEqual({ phase: 'held', title: 'Answer sent', text: 'lab received your answer.' });
    const b = cardWindow(s, 'wb');
    await quiet(b);
    await quiet(a);
    expect(b.shown()!.host.pubSeq).toBe(a.shown()!.host.pubSeq);
    expect(b.status()).toEqual(a.status());
    host.holdReads = false;
    host.heldReads.splice(0).forEach((release) => release());
    await quiet(a);
    await quiet(b);
    expect(b.shown()!.host.pubSeq).toBe(a.shown()!.host.pubSeq);
    expect(a.status()).toEqual({ phase: 'open' });
    expect(b.status()).toEqual({ phase: 'open' });
    expect(host.reads).toBe(1);
  });

  it('a disconnect while main waits to read again ends the wait and the record, with no later read', async () => {
    const { host, s, win, timers } = await settlingWithArmedRetry();
    host.connectable = false;
    host.pipes.at(-1)!.close({ code: 'closed' } as never);
    for (let i = 0; i < 400 && s.status(ROUTE).status.state === 'ready'; i++) await tick();
    await quiet(win);
    expect(timers.armed.size).toBe(0);
    expect(win.shown()!.host.settling).toEqual([]);
    expect(host.reads).toBe(1);
  });

  it('the last window letting go while main waits to read again ends the wait, with no later read', async () => {
    const { host, win, timers } = await settlingWithArmedRetry();
    win.unwatch();
    for (let i = 0; i < 20; i++) await tick();
    expect(timers.armed.size).toBe(0);
    expect(host.reads).toBe(1);
  });

  it('an epoch change on the live connection while main waits to read again ends the wait and the record', async () => {
    const { host, s, win, timers } = await settlingWithArmedRetry();
    // The host pauses this session; another window reopens it; the reopen's page replaces the history.
    host.resetNextOpen = true;
    host.pipes.at(-1)!.send({ type: 'paused', sessionId: 's1' } as never);
    await quiet(win);
    const other = cardWindow(s, 'w2');
    await quiet(other);
    await quiet(win);
    expect(s.status(ROUTE).status.state).toBe('ready');
    expect(timers.armed.size).toBe(0);
    expect(win.shown()!.host.settling).toEqual([]);
    expect(host.reads).toBe(1);
  });

  it('ruling 3: the publication after a settled call goes out when projecting the rows throws', async () => {
    const host = scriptedHost(takeOnce);
    const logs: string[] = [];
    const s = service(host, { log: (event: string) => { logs.push(event); } } as Partial<HostConnectionsDeps>);
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    const project = vi.spyOn(HostProjection.prototype, 'project').mockRejectedValue(new Error('projection broke'));
    cleanups.push(() => project.mockRestore());
    const reply = await s.answerDecision(KEY, { decisionId: 'toolu_q', answerId: 'x1', answer: { type: 'decline' }, card: { toolCallId: 'toolu_q', epoch: 'm:e1' } });
    await quiet(win);
    expect(logs).toContain('remote-hosts:projection-failed');
    expect(win.shown()!.host.pubSeq).toBeGreaterThan(reply.afterPubSeq);
    // The card follows that publication (the host closed it), not the reply.
    expect(win.state().attempts.size).toBe(0);
  });

  it('ruling 3: the publication after a settled call goes out when the store cannot be read, and says the outbox is unknown', async () => {
    const shim = faultFs();
    const host = scriptedHost(takeOnce);
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } } });
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    // The save lands and cannot be read back; client.json then stays unreadable.
    shim.arm({ op: 'renameSync', kind: 'throwAfter', then: { op: 'readFileSync', kind: 'throw' } });
    const reply = await s.answerDecision(KEY, { decisionId: 'toolu_q', answerId: 'x1', answer: { type: 'decline' }, card: { toolCallId: 'toolu_q', epoch: 'm:e1' } });
    cleanups.push(shim.persist({ op: 'readFileSync', kind: 'throw' }));
    expect(reply).toMatchObject({ outcome: 'storeFailed', disposition: 'unverified' });
    await quiet(win);
    expect(win.shown()!.host.pubSeq).toBeGreaterThan(reply.afterPubSeq);
    expect(win.shown()!.host.outbox).toBeNull();
    expect(win.status()).toMatchObject({ phase: 'held', title: 'Cannot confirm saved answers' });
  });

  it('I6: a prompt whose send record fails is followed by a publication that shows it not being sent', async () => {
    const shim = faultFs();
    const host = scriptedHost(takeOnce);
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } } });
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    shim.arm({ op: 'renameSync', kind: 'throw', nth: 2 });
    const outcome = await s.submitPrompt(KEY, { text: 'hello', promptId: 'p-1' });
    expect(outcome).toMatchObject({ ok: false, state: 'queued' });
    await quiet(win);
    expect(win.shown()!.host.pubSeq).toBeGreaterThan(outcome.afterPubSeq!);
    expect(win.outbox()).toEqual([expect.objectContaining({ id: 'p-1', state: 'pending', active: false, wasSent: false })]);
    expect(win.strip()).toEqual([expect.objectContaining({ id: 'p-1', label: 'Prompt saved on this computer; not being sent.', actions: ['sendAgain'] })]);
  });
});

const STORAGE_FAILED = { code: 'answerRejected', message: 'The host could not read the decision.', detail: 'hostStorageFailed', retry: 'sameId' };
/** Strip items as the person sees them: id, status, actions. */
const stripOf = (win: ReturnType<typeof cardWindow>) => win.strip().map((i) => [i.id, i.status, i.actions]);

describe('round 5: one-publication handoffs, and terminal knowledge for an entry\'s current life', () => {
  it('G21: Check status on an answer not being sent, with main\'s next publication delivered before the reply stamped before it, keeps the strip\'s actions in both windows', async () => {
    const shim = faultFs();
    let answers = 0;
    const host = scriptedHost((f, send) => {
      answers++;
      if (answers === 1) {
        shim.arm({ op: 'renameSync', kind: 'throw' });
        send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'providerNotSignedIn', message: 'Sign in.', retry: 'afterState' } });
      }
    });
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } } });
    await ready(s);
    const a = cardWindow(s, 'wa');
    const b = cardWindow(s, 'wb', 'b');
    await quiet(a);
    const sent = a.answer('Red');
    await quiet(a);
    await sent;
    await quiet(a);
    await quiet(b);
    expect(stripOf(a)).toEqual([['ans-1', 'needsPerson', ['sendAgain', 'checkStatus']]]);
    const checked = a.act('checkStatus', 'ans-1', { late: true });
    await quiet(a);
    await quiet(b);
    const outcome = await checked;
    // The reply was stamped before the publication that reached the window first.
    expect(outcome.afterPubSeq).toBeLessThan(a.shown()!.host.pubSeq!);
    expect(a.outbox()).toEqual([expect.objectContaining({ id: 'ans-1', state: 'needsUser' })]);
    expect(a.status()).toMatchObject({ phase: 'held', title: 'Waiting below' });
    expect(stripOf(a)).toEqual([['ans-1', 'needsPerson', ['sendAgain', 'checkStatus']]]);
    expect(a.shown()!.host.pubSeq).toBe(b.shown()!.host.pubSeq);
    expect(stripOf(b)).toEqual(stripOf(a));
  });

  /** A answers Red as ans-1; the host cannot read the decision (`answerRejected`, retry with the same id). */
  async function sameIdRetry(second: (f: Frame, send: Send) => void, beforeRetry?: (shim: ReturnType<typeof faultFs>) => void) {
    const shim = faultFs();
    let answers = 0;
    const host = scriptedHost((f, send) => {
      answers++;
      if (answers === 1) send({ type: 'reply', reqId: f.reqId, ok: false, error: STORAGE_FAILED });
      else second(f, send);
    });
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } } });
    await ready(s);
    const a = cardWindow(s, 'wa');
    const b = cardWindow(s, 'wb', 'b');
    await quiet(a);
    await quiet(b);
    const first = a.answer('Red');
    await quiet(a);
    await first;
    await quiet(a);
    expect(a.status()).toMatchObject({ phase: 'open', note: expect.any(String) });
    beforeRetry?.(shim);
    // The same body again: the same answer id, a new outbox entry for it.
    const again = a.answer('Red');
    await quiet(a);
    await quiet(b);
    return { s, host, a, b, again, shim };
  }

  it('G23: a same-id retry in flight is a new life: the other window holds its card, and main no longer lists the id as resolved', async () => {
    const held: Array<() => void> = [];
    const { a, b, host } = await sameIdRetry((f, send) => held.push(() => send({ type: 'reply', reqId: f.reqId, ok: true, result: { outcome: 'applied', state: 'answered', decisionId: f.decisionId, answerId: f.answerId, duplicate: false } })));
    expect(answersSent(host)).toEqual([ANSWER_RED, ANSWER_RED]);
    expect(b.outbox()).toEqual([expect.objectContaining({ id: 'ans-1', state: 'pending', active: true })]);
    expect(b.shown()!.host.resolvedIds).not.toContain('ans-1');
    expect(b.status()).toEqual({ phase: 'held', title: 'Saved, waiting for lab', text: 'Your answer is saved on this computer and waiting to reach lab.' });
    expect(a.status()).toMatchObject({ phase: 'held' });
    held.splice(0).forEach((r) => r());
  });

  it('G23: a same-id retry whose send record fails is saved, not being sent, shown so in both windows with Send again, and Send again applies it once', async () => {
    const { a, b, host, again } = await sameIdRetry(
      (f, send) => { host.taken.add(f.answerId); host.decisions.delete('toolu_q'); send({ type: 'reply', reqId: f.reqId, ok: true, result: { outcome: 'applied', state: 'answered', decisionId: f.decisionId, answerId: f.answerId, duplicate: false } }); },
      // The recreated entry is saved (first write); its send record (second write) fails.
      (shim) => shim.arm({ op: 'renameSync', kind: 'throw', nth: 2 }),
    );
    await again;
    for (let i = 0; i < 3; i++) { await quiet(a); await quiet(b); }
    expect(answersSent(host)).toEqual([ANSWER_RED]);
    for (const w of [a, b]) {
      expect(w.outbox()).toEqual([expect.objectContaining({ id: 'ans-1', state: 'pending', active: false, wasSent: false })]);
      expect(w.status()).toMatchObject({ phase: 'held', title: 'Waiting below' });
      expect(stripOf(w)).toEqual([['ans-1', 'needsPerson', ['sendAgain']]]);
    }
    await sendAgainFromStrip(b);
    await quiet(a);
    expect(answersSent(host)).toEqual([ANSWER_RED, ANSWER_RED]);
    expect([...host.taken]).toEqual(['ans-1']);
    for (const w of [a, b]) {
      expect(stripOf(w)).toEqual([]);
      expect(w.status()).toMatchObject({ phase: 'held', title: 'Closed' });
    }
  });

  it('Open 1: a same-id retry whose save lands but cannot be read back is saved, not being sent, in both windows; Send again applies it once, and main settles that outcome once', async () => {
    const { a, b, host, again } = await sameIdRetry(
      (f, send) => { host.taken.add(f.answerId); host.decisions.delete('toolu_q'); send({ type: 'reply', reqId: f.reqId, ok: true, result: { outcome: 'applied', state: 'answered', decisionId: f.decisionId, answerId: f.answerId, duplicate: false } }); },
      // The recreated entry's save lands, and reading it back fails.
      (shim) => shim.arm({ op: 'renameSync', kind: 'throwAfter', then: { op: 'readFileSync', kind: 'throw' } }),
    );
    await again;
    for (let i = 0; i < 3; i++) { await quiet(a); await quiet(b); }
    expect(answersSent(host)).toEqual([ANSWER_RED]);
    for (const w of [a, b]) {
      expect(w.outbox()).toEqual([expect.objectContaining({ id: 'ans-1', state: 'pending', active: false, wasSent: false })]);
      expect(w.status()).toMatchObject({ phase: 'held', title: 'Waiting below' });
      expect(stripOf(w)).toEqual([['ans-1', 'needsPerson', ['sendAgain']]]);
    }
    const readsBefore = host.reads;
    await sendAgainFromStrip(b);
    await quiet(a);
    expect(answersSent(host)).toEqual([ANSWER_RED, ANSWER_RED]);
    expect([...host.taken]).toEqual(['ans-1']);
    // The client reports this life's settlement (an event again) and the call's own result is the same outcome: one settling, one read.
    expect(host.reads - readsBefore).toBe(1);
    for (const w of [a, b]) {
      expect(stripOf(w)).toEqual([]);
      expect(w.status()).toMatchObject({ phase: 'held', title: 'Closed' });
    }
  });

  /** An answer the host applied whose removal failed, then a restarted desktop (a new service and client over the same store). */
  async function leftoverAfterRestart(hostRestarts: boolean) {
    const shim = faultFs();
    const host = scriptedHost((f, send, h) => {
      const duplicate = h.taken.has(f.answerId);
      if (!duplicate) shim.arm({ op: 'renameSync', kind: 'throw' });
      h.taken.add(f.answerId);
      h.decisions.delete('toolu_q');
      send({ type: 'reply', reqId: f.reqId, ok: true, result: { outcome: 'applied', state: 'answered', decisionId: f.decisionId, answerId: f.answerId, duplicate } });
    });
    const root = mkdtempSync(join(tmpdir(), 'nimbalyst-host-card-exits-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } } }, root);
    await ready(s);
    const win = cardWindow(s);
    await quiet(win);
    const sent = win.answer('Red');
    await quiet(win);
    await sent;
    await quiet(win);
    expect(onDisk(s)).toContain('"ans-1"');
    // The client finished this life: the leftover is not listed, and the card is not held by it.
    expect(win.outbox()).toEqual([]);
    win.unwatch();
    await s.shutdown();
    if (hostRestarts) host.restart();
    const restarted = service(host, { storeOptions: { fs: FAST_FS } }, root);
    await ready(restarted);
    const again = cardWindow(restarted, 'w2');
    await quiet(again);
    return { host, again };
  }

  it('rows 8 and 9, desktop restarted, same host boot: the new client has no memory of the leftover and its pass sends it again; the host applies it once', async () => {
    const { host, again } = await leftoverAfterRestart(false);
    expect(host.frames.filter((f) => f.type === 'answerDecision').map((f) => f.answerId)).toEqual(['ans-1', 'ans-1']);
    expect([...host.taken]).toEqual(['ans-1']);
    expect(again.outbox()).toEqual([]);
  });

  it('rows 8 and 9, desktop and host restarted: the leftover is read, not resent, then waits for the person with Send again and Check status; Send again cannot apply it twice', async () => {
    const { host, again } = await leftoverAfterRestart(true);
    // The pass asked the new boot about it instead of sending it.
    expect(host.frames.filter((f) => f.type === 'answerDecision')).toHaveLength(1);
    expect(again.outbox()).toEqual([expect.objectContaining({ id: 'ans-1', state: 'needsUser', active: false })]);
    expect(stripOf(again)).toEqual([['ans-1', 'needsPerson', ['sendAgain', 'checkStatus']]]);
    await sendAgainFromStrip(again);
    // The host keys answers by id: the copy is a duplicate, applied once.
    expect(host.frames.filter((f) => f.type === 'answerDecision').map((f) => f.answerId)).toEqual(['ans-1', 'ans-1']);
    expect([...host.taken]).toEqual(['ans-1']);
    expect(again.outbox()).toEqual([]);
    expect(stripOf(again)).toEqual([]);
  });

  /** Two questions; answers come back "being delivered by this answer"; reads are held. */
  async function twoSettling(extra: Partial<HostConnectionsDeps> = {}) {
    const host = scriptedHost((f, send) => send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'answerInFlight', message: 'This answer is being delivered.', retry: 'never', byThisAnswer: true } })).withSecond();
    host.holdReads = true;
    const s = service(host, extra);
    await ready(s);
    const win = cardWindow(s);
    await quiet(win);
    return { host, s, win };
  }

  it('two decisions settling: the second outcome arrives while the first read is out; the first record goes when its read returns, the second when its own does', async () => {
    const { host, win } = await twoSettling();
    void win.answer('Red', 'toolu_q');
    await quiet(win);
    expect(host.heldReads).toHaveLength(1);
    void win.answer('Blue', 'toolu_r');
    await quiet(win);
    expect(win.shown()!.host.settling!.map((r) => r.decisionId).sort()).toEqual(['toolu_q', 'toolu_r']);
    // Read 1 returns (both open): only the first record was waiting on it.
    host.heldReads.shift()!();
    await quiet(win);
    expect(win.shown()!.host.settling!.map((r) => r.decisionId)).toEqual(['toolu_r']);
    expect(win.statusOf('toolu_q')).toEqual({ phase: 'open' });
    expect(win.statusOf('toolu_r')).toMatchObject({ phase: 'held', title: 'Answer sent' });
    expect(host.heldReads).toHaveLength(1);
    host.heldReads.shift()!();
    await quiet(win);
    expect(win.shown()!.host.settling).toEqual([]);
    expect(win.statusOf('toolu_r')).toEqual({ phase: 'open' });
    expect(host.reads).toBe(2);
  });

  it('settling is bounded per view: past the bound the oldest record goes first', async () => {
    const { host, win } = await twoSettling({ maxSettlingRecords: 1 } as Partial<HostConnectionsDeps>);
    void win.answer('Red', 'toolu_q');
    await quiet(win);
    void win.answer('Blue', 'toolu_r');
    await quiet(win);
    expect(win.shown()!.host.settling!.map((r) => r.decisionId)).toEqual(['toolu_r']);
    expect(win.statusOf('toolu_q')).toEqual({ phase: 'open' });
    host.holdReads = false;
    host.heldReads.splice(0).forEach((release) => release());
    await quiet(win);
    expect(win.shown()!.host.settling).toEqual([]);
  });

  /** An answer the host refused until its state changes: needs the person, with Send again and Check status. Then main's next read of client.json fails, and the client's after it. */
  async function needsUserWithUnreadableStore() {
    const shim = faultFs();
    let frames = 0;
    const host = scriptedHost((f, send) => {
      // The first refusal's waiting-state write fails, so the entry is saved and waits for the person.
      if (++frames === 1) shim.arm({ op: 'renameSync', kind: 'throw' });
      send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'providerNotSignedIn', message: 'Sign in.', retry: 'afterState' } });
    });
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } } });
    await ready(s);
    const win = cardWindow(s);
    await win.settle();
    const sent = win.answer('Red');
    await win.settle();
    await sent;
    await quiet(win);
    expect(win.strip()).toEqual([expect.objectContaining({ id: 'ans-1', actions: ['sendAgain', 'checkStatus'] })]);
    // The store loses track of client.json (a session-list write lands and cannot be read back), then main's own read fails once.
    // Nothing is drained in between: a publication would read the file back and make the store verified again.
    shim.arm({ op: 'renameSync', kind: 'throwAfter', then: { op: 'readFileSync', kind: 'throw' } });
    await s.listSessions(ROUTE);
    shim.arm({ op: 'readFileSync', kind: 'throw', then: { op: 'readFileSync', kind: 'throw' } });
    const hits = shim.hits;
    return { s, host, win, shim, readsFailed: () => shim.hits - hits };
  }

  it('item 1, Check status: main cannot name the session (its store read failed); the publication after the reply still comes, and the strip\'s actions are back', async () => {
    const { win, readsFailed } = await needsUserWithUnreadableStore();
    const checked = win.act('checkStatus', 'ans-1');
    await quiet(win);
    expect(readsFailed()).toBe(2);
    // The client could not read the entry either: a failure stamped with main's count, and no client event.
    expect(await checked).toMatchObject({ ok: false, state: 'unverified' });
    expect(win.intents().acting).toEqual([]);
    expect(win.strip()).toEqual([expect.objectContaining({ id: 'ans-1', status: 'needsPerson', actions: ['sendAgain', 'checkStatus'] })]);
  });

  it('item 1, Send again: the same, when the client cannot read the entry either', async () => {
    const { win, host, readsFailed } = await needsUserWithUnreadableStore();
    const again = win.act('sendAgain', 'ans-1');
    await quiet(win);
    expect(readsFailed()).toBe(2);
    expect(await again).toMatchObject({ ok: false, state: 'unverified' });
    expect(answersSent(host)).toEqual([ANSWER_RED]);
    expect(win.intents().acting).toEqual([]);
    expect(win.strip()).toEqual([expect.objectContaining({ id: 'ans-1', actions: expect.arrayContaining(['sendAgain']) })]);
  });

  it('a throwing logger or timer inside the state read ends the task without an unhandled rejection, after its cleanup', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    cleanups.push(() => { process.off('unhandledRejection', unhandled); });
    for (const fault of ['log', 'timer'] as const) {
      const host = scriptedHost((f, send) => {
        send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'answerInFlight', message: 'Another answer is being delivered.', retry: 'never', byThisAnswer: false } });
        send({ type: 'sessionState', state: host.state() });
      });
      host.refuseReads = fault === 'log' ? { code: 'invalidRequest', retry: 'never', times: Infinity } : { code: 'busy', retry: 'sameId', times: Infinity };
      const RETRY = 7_777;
      const s = service(host, {
        stateReadRetryMs: RETRY,
        log: (name: string) => { if (fault === 'log' && name === 'remote-hosts:state-read-gave-up') throw new Error('logger down'); },
        setTimer: (cb: () => void, ms: number) => { if (fault === 'timer' && ms === RETRY) throw new Error('timer down'); return setTimeout(cb, ms); },
        clearTimer: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
      } as Partial<HostConnectionsDeps>);
      await ready(s);
      const win = cardWindow(s);
      await quiet(win);
      const sent = win.answer('Red');
      await quiet(win);
      await sent;
      await quiet(win);
      expect(host.reads, fault).toBe(1);
      expect(win.shown()!.host.settling, fault).toEqual([]);
      expect(win.status(), fault).toEqual({ phase: 'open' });
    }
    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe('round 6: an entry this client settled is only ever removed', () => {
  /**
   * Two windows; A answers Red as ans-1 and the host refuses it with
   * `answerRejected`, retry sameId, the desktop's removal write failing:
   * a settled leftover on disk. Every later answer frame goes to `later`.
   */
  async function settledLeftover(later: (f: Frame, send: Send, host: ReturnType<typeof scriptedHost>) => void, removal: 'once' | 'always' = 'once') {
    const shim = faultFs();
    let answers = 0;
    let stopFailing = () => {};
    const host = scriptedHost((f, send, h) => {
      answers++;
      if (answers === 1) {
        if (removal === 'once') shim.arm({ op: 'renameSync', kind: 'throw' });
        else stopFailing = shim.persist({ op: 'renameSync', kind: 'throw' });
        send({ type: 'reply', reqId: f.reqId, ok: false, error: STORAGE_FAILED });
        return;
      }
      later(f, send, h);
    });
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } } });
    await ready(s);
    const a = cardWindow(s, 'wa');
    const b = cardWindow(s, 'wb', 'b');
    await quiet(a);
    await quiet(b);
    const first = a.answer('Red');
    await quiet(a);
    await first;
    await quiet(a);
    await quiet(b);
    expect(outboxOnDisk(s).map((e) => [e.id, e.state])).toEqual([['ans-1', 'pending']]);
    for (const w of [a, b]) {
      expect(w.outbox()).toEqual([]);
      expect(w.status()).toMatchObject({ phase: 'open' });
    }
    return { s, host, a, b, shim, stopFailing: () => stopFailing() };
  }

  async function reconnect(s: HostConnections, host: ReturnType<typeof scriptedHost>, wins: Array<ReturnType<typeof cardWindow>>) {
    const pipes = host.pipes.length;
    host.pipes.at(-1)!.close({ code: 'closed' } as never);
    for (let i = 0; i < 400 && !(host.pipes.length > pipes && s.status(ROUTE).status.state === 'ready'); i++) await tick();
    expect(s.status(ROUTE).status.state).toBe('ready');
    for (const w of wins) await quiet(w);
  }

  it('G24: a reconnect never sends the settled leftover again, so no window is left showing it being sent', async () => {
    const held: Array<() => void> = [];
    const { s, host, a, b } = await settledLeftover((f, send) => held.push(() => send({ type: 'reply', reqId: f.reqId, ok: false, error: STORAGE_FAILED })));
    await reconnect(s, host, [a, b]);
    // Old code: the pass resent ans-1 and this reply was held across the ready publication.
    held.splice(0).forEach((release) => release());
    await quiet(a);
    await quiet(b);
    for (const w of [a, b]) {
      expect(w.outbox()).toEqual([]);
      expect(w.strip()).toEqual([]);
      expect(w.status()).toMatchObject({ phase: 'open' });
    }
    expect(answersSent(host)).toEqual([ANSWER_RED]);
    expect(s.status(ROUTE).outbox).toBe(0);
  });

  it('G25: a host restart with the desktop up never reads the settled leftover\'s status, and the first same-body Submit sends it, once', async () => {
    const { s, host, a, b } = await settledLeftover(takeOnce);
    host.restart();
    await reconnect(s, host, [a, b]);
    expect(host.frames.filter((f) => f.type === 'getOperationStatus')).toEqual([]);
    for (const w of [a, b]) {
      expect(w.outbox()).toEqual([]);
      expect(w.strip()).toEqual([]);
      expect(w.status()).toMatchObject({ phase: 'open' });
    }
    const readsBefore = host.reads;
    // The same body: the card reuses ans-1, as the host asked.
    const again = a.answer('Red');
    await quiet(a);
    await again;
    await quiet(a);
    await quiet(b);
    expect(answersSent(host)).toEqual([ANSWER_RED, ANSWER_RED]);
    expect([...host.taken]).toEqual(['ans-1']);
    for (const w of [a, b]) {
      expect(w.strip()).toEqual([]);
      expect(w.status()).toMatchObject({ phase: 'held', title: 'Closed' });
    }
    expect(host.reads - readsBefore).toBe(1);
  });

  it('G37: answering again under the settled id with a save that does not land leaves the leftover settled: no reconnect or host restart sends or reads it', async () => {
    const { s, host, a, b, shim } = await settledLeftover(takeOnce);
    // The same body, so the same id; the write of its new life fails cleanly.
    shim.arm({ op: 'renameSync', kind: 'throw' });
    const again = a.answer('Red');
    await quiet(a);
    await again;
    await quiet(a);
    expect(a.status()).toMatchObject({ phase: 'open', note: expect.stringContaining('could not be saved') });
    await reconnect(s, host, [a, b]);
    host.restart();
    await reconnect(s, host, [a, b]);
    expect(answersSent(host)).toEqual([ANSWER_RED]);
    expect(host.frames.filter((f) => f.type === 'getOperationStatus')).toEqual([]);
    for (const w of [a, b]) expect(w.strip()).toEqual([]);
  });

  it('reconnect race: the settled Red answer is never sent ahead of the new Blue one', async () => {
    const { s, host, a, b } = await settledLeftover(takeOnce);
    host.pipes.at(-1)!.close({ code: 'closed' } as never);
    // Before the next connection is ready: Blue, a different body, under a new id.
    const blue = a.answer('Blue');
    for (let i = 0; i < 400 && !(host.pipes.length > 1 && s.status(ROUTE).status.state === 'ready'); i++) await tick();
    await quiet(a);
    await blue;
    await quiet(a);
    await quiet(b);
    expect(answersSent(host)).toEqual([ANSWER_RED, 'ans-2:{"type":"answer","value":{"answers":{"Red or blue?":"Blue"}}}']);
    for (const w of [a, b]) expect(w.status()).toMatchObject({ phase: 'held', title: 'Closed' });
  });

  for (const release of ['applied', 'refused until the provider is signed in'] as const) {
    it(`a live answer the reconnect pass sends, its reply held across the ready publication, then ${release}: both windows leave "being sent" by themselves`, async () => {
      const held: Array<() => void> = [];
      let answers = 0;
      const host = scriptedHost((f, send, h) => {
        answers++;
        // The first send's reply never comes: the host drops the connection.
        if (answers === 1) { h.pipes.at(-1)!.close({ code: 'closed' } as never); return; }
        held.push(() => {
          if (release === 'applied') takeOnce(f, send, h);
          else send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'providerNotSignedIn', message: 'Sign in.', retry: 'afterState' } });
        });
      });
      const s = service(host);
      await ready(s);
      const a = cardWindow(s, 'wa');
      const b = cardWindow(s, 'wb', 'b');
      await quiet(a);
      await quiet(b);
      void a.answer('Red');
      for (let i = 0; i < 400 && held.length === 0; i++) await tick();
      await quiet(a);
      await quiet(b);
      expect(s.status(ROUTE).status.state).toBe('ready');
      for (const w of [a, b]) {
        expect(w.outbox()).toEqual([expect.objectContaining({ id: 'ans-1', state: 'pending', active: true })]);
        expect(w.status()).toMatchObject({ phase: 'held', title: 'Saved, waiting for lab' });
      }
      held.splice(0).forEach((r) => r());
      await quiet(a);
      await quiet(b);
      for (const w of [a, b]) {
        expect(w.outbox()!.filter((e) => e.active)).toEqual([]);
        expect(w.status()).not.toMatchObject({ title: 'Saved, waiting for lab' });
      }
      expect(a.shown()!.host.pubSeq).toBe(b.shown()!.host.pubSeq);
      expect(answersSent(host)).toEqual([ANSWER_RED, ANSWER_RED]);
    });
  }

  it('a store that reads again on the removal retry wakes both windows, which show the outbox again with no click', async () => {
    const shim = faultFs();
    let armed = false;
    let removeErrors = 0;
    let retried = false;
    const host = scriptedHost((f, send, h) => {
      // The removal after this answer lands and cannot be read back; from then on client.json cannot be read.
      shim.arm({ op: 'renameSync', kind: 'throwAfter' });
      armed = true;
      takeOnce(f, send, h);
    });
    // Unreadable until the client's removal retry reads it: that read, the first by a removal after the failed one
    // was reported, is let through, and the store reads from then on. Whatever runs first, a publication or the
    // retry, nothing but the retry can make the store readable.
    shim.persist({
      op: 'readFileSync', kind: 'throw', on: (file) => file.endsWith('client.json'),
      when: () => {
        if (!armed || shim.hits === 0 || retried) return false;
        if (removeErrors > 0 && stackOf().includes('drainOwedRemovals')) { retried = true; return false; }
        return true;
      },
    });
    function stackOf(): string {
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 100;
      try { return new Error().stack ?? ''; } finally { Error.stackTraceLimit = limit; }
    }
    const log = (event: string, data?: Record<string, unknown>) => { if (event === 'remote-hosts:store-error' && data?.op === 'removeOutbox') removeErrors++; };
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } }, removalRetryMs: 20, log } as Partial<HostConnectionsDeps>);
    await ready(s);
    const a = cardWindow(s, 'wa');
    const b = cardWindow(s, 'wb', 'b');
    await quiet(a);
    await quiet(b);
    const sent = a.answer('Red');
    await quiet(a);
    await sent;
    for (let i = 0; i < 100 && !(retried && a.outbox() !== null && b.outbox() !== null); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await quiet(a);
      await quiet(b);
    }
    // One failed removal, then the retry's read: the first retry succeeded.
    expect(removeErrors).toBe(1);
    expect(retried).toBe(true);
    for (const w of [a, b]) {
      expect(w.outbox()).toEqual([]);
      expect(w.strip()).toEqual([]);
    }
    expect(outboxOnDisk(s)).toEqual([]);
  });

  it('cost: an ordinary prompt send is still one publication', async () => {
    const host = scriptedHost(takeOnce);
    // Publications wait on timers only this test fires, so none can come or go uncounted.
    type Held = { cb: () => void; cleared: boolean; fired: boolean };
    const held: Held[] = [];
    const setTimer = (cb: () => void, ms: number): unknown => {
      if (ms !== 40) return { real: setTimeout(cb, ms) };
      const timer: Held = { cb, cleared: false, fired: false };
      held.push(timer);
      return timer;
    };
    const clearTimer = (handle: unknown) => {
      const h = handle as Held & { real?: ReturnType<typeof setTimeout> };
      if (h.real !== undefined) clearTimeout(h.real); else h.cleared = true;
    };
    const drain = async () => {
      for (let round = 0; round < 20; round++) {
        for (let i = 0; i < 5; i++) await tick();
        const next = held.filter((t) => !t.cleared && !t.fired);
        if (next.length === 0) return;
        for (const t of next) { t.fired = true; t.cb(); }
      }
      throw new Error('publications never went quiet');
    };
    const s = service(host, { snapshotDelayMs: 40, setTimer, clearTimer } as Partial<HostConnectionsDeps>);
    await ready(s);
    const pubs: number[] = [];
    s.watch(KEY, 'wc', (snapshot) => pubs.push(snapshot.host.pubSeq));
    await drain();
    const before = pubs.length;
    const result = await s.submitPrompt(KEY, { text: 'hello', promptId: 'p-cost' });
    await drain();
    expect(pubs.length - before).toBe(1);
    expect(pubs.at(-1)!).toBeGreaterThan((result as { afterPubSeq: number }).afterPubSeq);
  });
});

/** mulberry32, so a failing seed replays. */
/** A turn of the event loop with no wall time. */
const fastTick = () => new Promise((resolve) => setImmediate(resolve));

/** Main's timers: its short waits (publication delay, the wait between state reads) run on the next turn; its timeouts keep their real length. */
function zeroDelayTimers(): Pick<HostConnectionsDeps, 'setTimer' | 'clearTimer'> {
  return {
    setTimer: (cb, ms) => (ms <= 1 ? { immediate: setImmediate(cb) } : { timeout: setTimeout(cb, ms) }),
    clearTimer: (handle) => {
      const h = handle as { immediate?: ReturnType<typeof setImmediate>; timeout?: ReturnType<typeof setTimeout> };
      if (h.immediate) clearImmediate(h.immediate);
      if (h.timeout) clearTimeout(h.timeout);
    },
  };
}

function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('round 4, seeded: the real service, client and store, two windows, a host that refuses, reopens and drops, store faults', () => {
  /**
   * The host answers each answer frame in one of several ways (takes it;
   * takes it and then reopens the question, a delivery that failed; says
   * another answer is being delivered; refuses it for good; could not read
   * it, retry under the same id; refuses it until its state changes),
   * refuses state reads for a while (busy, or for good),
   * and its connection drops (the client reconnects). One-shot store faults
   * are armed at random: a write that fails, the write after next that fails
   * (a send record), or a write that cannot be verified followed by a read that fails. Window B lets go of the session
   * and watches it again. Both windows click the card whatever it shows, and
   * use the strip's actions, at times right after the store lost track of
   * client.json with main's and the client's next reads failing. A window's invoke replies are at times delivered
   * after the publication main makes after them.
   *
   * Oracles:
   * - L1: with the connection ready, the host listing the question open
   *   (whether or not it still refuses state reads) and both windows drained, each window's card
   *   is open, or held with its strip offering Send again for an answer to that decision;
   *   and it is never open while the publication lists a live answer (pending,
   *   needs the person, not confirmed) for that decision. Every answer for the
   *   decision on disk that the host has not finished in its current life is
   *   listed (read from client.json, not from the publication).
   * - L2: at every step, no strip offers Send again or Check status for an
   *   answer the host took or refused for good, in that answer id's current
   *   life (a same-id retry, a new call to main under the id, starts a new one).
   * - L3: at the same quiet point no strip item is "waiting" with nothing
   *   offered on a ready connection (nothing is being sent then), no item
   *   that needs the person offers nothing, and nothing is withheld by a
   *   handoff (`acting`).
   * - L4 (I11): at the same quiet point, two windows that hold the same
   *   publication and have no attempt of their own show the same status and
   *   the same strip.
   * - L5: at the same quiet point the route's count equals the entries main
   *   lists (`outbox`, which asks the client), every window's publication
   *   lists exactly those of the session, and every entry on disk that main
   *   does not list is one the client reported settled (its event) and was
   *   not given a new life since, or is byte for byte the leftover it left
   *   on disk when it reported that (a new call under the id whose save
   *   failed leaves that leftover in place).
   * - L6: at every send, the client never sends or status-reads an answer
   *   id it reported settled unless a new answer under it was saved since.
   * - L7: at the same quiet point, on odd seeds, whose session also holds a
   *   plan call the host let through with no decision and its own result
   *   (live check, 2026-12-22), that card shows the transcript in both
   *   windows; and no card in this session, which the open page holds whole,
   *   tells the person to load earlier messages.
   *
   * - T1 (host truth): after every step, a window whose last publication is
   *   the newest main made, while the host has not sent this pipe's open
   *   page (held, or the pipe closed) or any session state on this pipe,
   *   paused the view since, or said it does not have the session, shows no session state, no running or
   *   waiting status line, no Stop, no card a person can answer or that shows
   *   the transcript result, no card sentence about what the host does now,
   *   every card's decision state unknown, and nothing listed as waiting
   *   without a card (`presentClaims`).
   * - T2 (host truth): a session state that publication carries is from the
   *   host's current boot and epoch, on the pipe whose open reply landed.
   *   Both are judged only on a publication main made after it logged its
   *   last connection, restart or epoch transition, while the host's fact
   *   has held since the start of the step, and not while a close the host
   *   made is still on its way to the client's end of the pipe (otherwise
   *   main may not have heard of it yet). A close the client made itself (a
   *   request deadline) is always judged.
   *
   * Timeouts run on a fake clock: a little time passes every step, a step
   * lets the client's request deadline pass, and a quiet point lets time
   * pass until the client is back on a pipe the host has open; L1 and L7 are
   * judged at every quiet point.
   * The host also restarts with the desktop up (the client stays), holds a
   * share of its answer replies across later steps and publications, and
   * store faults may fail one, two or four writes in a row. It also drops
   * the connection and holds the reconnect's open replies (whole, or the
   * page ahead of its state, released a frame at a time), pauses
   * the view, and answers a reopen as unavailable; window B's next watch
   * reopens a paused or unavailable view.
   */
  async function runLive(seed: number, steps: number, counts: Record<string, number>): Promise<string[]> {
    const random = seeded(seed);
    const failures: string[] = [];
    const shim = faultFs();
    // Answer ids the host took or refused for good in their current life, with the last publication main had made by then (L2's model of the host).
    const hostFinished = new Map<string, number>();
    const finish = (id: string) => hostFinished.set(id, Math.max(a.heard(), b.heard()));
    // Answer ids the client reported settled (its outboxResolved / outboxFailed, through main's log). Asking main again
    // under one (`asked`) does not start a new life by itself: only a save that landed does, seen as other bytes on
    // disk under the id, or as a call that ended any way but "not saved". Until then the id stays settled (G37).
    const settledIds = new Set<string>();
    const asked = new Map<string, number>();
    let calls = 0;
    // The bytes of each entry the client reported settled, as left on disk when its removal failed: still that settled
    // leftover (not a new life) while they are unchanged, even after main was asked to answer under the id again.
    const settledLeftover = new Map<string, string>();
    const relived = (id: string) => {
      const e = asked.has(id) && svc ? outboxOnDisk(svc).find((x) => x.id === id) : undefined;
      return !!e && JSON.stringify(e) !== settledLeftover.get(id);
    };
    const isSettled = (id: string) => settledIds.has(id) && !relived(id);
    let svc: HostConnections | null = null;
    // Host replies held across steps (and the publications in between), released later.
    const heldReplies: Array<() => void> = [];
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)];
    const armFault = () => {
      shim.arm(pick([
        { op: 'renameSync', kind: 'throw' },
        { op: 'renameSync', kind: 'throwAfter', then: { op: 'readFileSync', kind: 'throw' } },
        // The second write from now: after a save, the send record.
        { op: 'renameSync', kind: 'throw', nth: 2 },
        // Two, and four, writes in a row.
        { op: 'renameSync', kind: 'throw', then: { op: 'renameSync', kind: 'throw' } },
        { op: 'renameSync', kind: 'throw', then: { op: 'renameSync', kind: 'throw', then: { op: 'renameSync', kind: 'throw', then: { op: 'renameSync', kind: 'throw' } } } },
      ] as FaultSpec[]));
      counts.faults++;
    };
    const current = (h: ReturnType<typeof scriptedHost>) => h.pipes.at(-1)!;
    /** Host truth: this pipe's open reply was sent whole, the session is there, and nothing paused the view since. */
    const hostIsCurrent = () => { const p = host.pipes.at(-1); return !!p && !!host.landed && host.landed.pipe === p && !p.closed && !host.landed.unavailable && host.stateSentOn.has(p); };
    // What the host said to each answer id, for a failure's message.
    const said = new Map<string, string[]>();
    const say = (id: string, what: string) => said.set(id, [...(said.get(id) ?? []), what]);
    const host = scriptedHost((f, sendNow, h) => {
      const r = random();
      if (random() < 0.3) { armFault(); say(f.answerId, 'fault armed'); }
      // A share of replies is held: the host decided (below), the client hears it steps later.
      const hold = random() < 0.25;
      if (hold) { counts.heldReplies++; say(f.answerId, 'reply held'); }
      const send: Send = hold ? (out) => heldReplies.push(() => sendNow(out)) : sendNow;
      // For L2 the client knows what the host did once the reply reaches it: a held reply the connection lost never does.
      const pipe = h.pipes.at(-1)!;
      const finishIt = (id: string) => { if (hold) heldReplies.push(() => { if (!pipe.closed) finish(id); }); else finish(id); };
      const open = h.decisions.get('toolu_q') === 'open';
      const duplicate = h.taken.has(f.answerId);
      // An id the host took is always answered as taken (a duplicate), as the real host does.
      if (duplicate || (r < 0.45 && open)) {
        h.taken.add(f.answerId);
        finishIt(f.answerId);
        h.decisions.delete('toolu_q');
        say(f.answerId, duplicate ? 'duplicate' : 'applied');
        send({ type: 'reply', reqId: f.reqId, ok: true, result: { outcome: 'applied', state: 'answered', decisionId: f.decisionId, answerId: f.answerId, duplicate } });
        // Sometimes the delivery fails and the host asks again.
        if (r < 0.15) { h.decisions.set('toolu_q', 'open'); send({ type: 'sessionState', state: h.state() }); counts.reopened++; }
        return;
      }
      if (r < 0.45) {
        // Refused for good: the client fails the entry.
        finishIt(f.answerId);
        say(f.answerId, 'decisionClosed');
        send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'decisionClosed', message: 'Closed.', retry: 'never', state: 'answered' } });
        return;
      }
      if (r < 0.6) {
        finishIt(f.answerId);
        say(f.answerId, 'answerInFlight');
        send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'answerInFlight', message: 'Another answer is being delivered.', retry: 'never', byThisAnswer: false } });
        send({ type: 'sessionState', state: h.state() });
        return;
      }
      if (r < 0.68) {
        finishIt(f.answerId);
        counts.refusedForGood++;
        say(f.answerId, 'invalidRequest');
        send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'invalidRequest', message: 'Bad.', retry: 'never' } });
        return;
      }
      if (r < 0.82) {
        // This life of the answer is over; the card may answer again under the same id.
        finishIt(f.answerId);
        counts.storageFailed++;
        say(f.answerId, 'storageFailed');
        // Writes from here: this entry's removal, a same-id retry's save, then its send record.
        const next = random();
        if (next < 0.35) { shim.arm({ op: 'renameSync', kind: 'throw', nth: 3 }); say(f.answerId, 'send record of the next life fails'); }
        else if (next < 0.7) { shim.arm({ op: 'renameSync', kind: 'throwAfter', nth: 2, then: { op: 'readFileSync', kind: 'throw' } }); say(f.answerId, 'save of the next life lands unverified'); counts.unverifiedSecondSave++; }
        send({ type: 'reply', reqId: f.reqId, ok: false, error: STORAGE_FAILED });
        return;
      }
      counts.refusedUntilState++;
      say(f.answerId, 'afterState');
      send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'providerNotSignedIn', message: 'Sign in.', retry: 'afterState' } });
    });
    // What the host says of an answer after a restart: it keeps what it took, and has no record of the rest.
    host.statusOf = (op) => host.taken.has(op.answerId) ? { ...op, outcome: 'applied', decisionState: 'answered' } : { ...op, outcome: 'notRecorded', decisionState: 'open' };
    // L6, at the moment the client sends.
    host.observe = (f) => {
      const about = f.type === 'answerDecision' ? [f.answerId as string] : f.type === 'getOperationStatus' ? (f.ops as Frame[]).map((op) => op.answerId as string) : [];
      for (const id of about) if (isSettled(id)) failures.push(`L6 seed ${seed}: ${f.type} for ${id}, which the client settled (${(said.get(id) ?? []).join(', ')})`);
    };
    host.unasked = seed % 2 === 1;
    let gaveUp = 0;
    let a!: ReturnType<typeof cardWindow>;
    let b!: ReturnType<typeof cardWindow>;
    // The newest publication main had made when it last logged a connection, restart or epoch transition.
    let transitionPub = 0;
    const log = (name: string, data?: Record<string, unknown>) => {
      if (name === 'remote-hosts:status' || name === 'remote-hosts:host-restarted' || name === 'remote-hosts:epoch-changed') transitionPub = Math.max(a?.heard() ?? 0, b?.heard() ?? 0);
      if (name === 'remote-hosts:state-read-gave-up') gaveUp++;
      if ((name === 'remote-hosts:outbox-resolved' || name === 'remote-hosts:outbox-failed') && typeof data?.id === 'string') {
        settledIds.add(data.id);
        asked.delete(data.id);
        const left = svc ? outboxOnDisk(svc).find((e) => e.id === data.id) : undefined;
        if (left) settledLeftover.set(data.id, JSON.stringify(left)); else settledLeftover.delete(data.id);
        say(data.id, 'client settled');
      }
    };
    // Main's own short waits (its publication delay, the wait between state reads) take no wall time.
    // The client's removal retry runs on a real timer; at an hour it never fires inside a seed, so a seed replays the
    // same under load. Owed removals still ride along with the next write the seed makes.
    const s = service(host, { storeOptions: { fs: { ...FAST_FS, ...shim.fs } }, stateReadRetryMs: 0, removalRetryMs: 3_600_000, log, ...zeroDelayTimers() } as Partial<HostConnectionsDeps>);
    svc = s;
    const answerDecision = s.answerDecision.bind(s);
    s.answerDecision = (key, input) => {
      const id = input.answerId;
      if (!id) return answerDecision(key, input);
      // What the host finished in the earlier life is set aside while the call decides whether there is a new one.
      const before = hostFinished.get(id);
      const token = ++calls;
      asked.set(id, token);
      if (hostFinished.delete(id)) { counts.newLives++; say(id, 'new life'); }
      // The save and the send can both happen within this call.
      return answerDecision(key, input).then((reply) => {
        const kept = reply.outcome === 'storeFailed' && reply.disposition === 'notSaved';
        if (kept && !relived(id)) {
          counts.notSavedAgain += settledIds.has(id) ? 1 : 0;
          say(id, 'new life not saved');
          if (before !== undefined && !hostFinished.has(id)) hostFinished.set(id, before);
        } else if (asked.get(id) === token) settledIds.delete(id);
        // A newer call under the id may be out already: what it comes to is its own.
        if (asked.get(id) === token) asked.delete(id);
        return reply;
      });
    };
    // Timeouts are fake (the test drives them): time passes only when a step lets it.
    const passTime = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await fastTick(); };
    s.retry(ROUTE);
    for (let i = 0; i < 400 && s.status(ROUTE).status.state !== 'ready'; i++) await passTime(0);
    expect(s.status(ROUTE).status.state).toBe('ready');
    a = cardWindow(s, 'wa', 'a', { tick: fastTick });
    let bN = 0;
    b = cardWindow(s, `wb${bN}`, `b${bN}`, { tick: fastTick });
    const wins = () => [a, b];
    const drain = async (rounds = 2) => { for (let i = 0; i < rounds; i++) { await a.settle(); await b.settle(); } };
    await drain();

    for (let step = 0; step < steps; step++) {
      const where = `seed ${seed} step ${step}`;
      const roll = random();
      const currentAtStart = hostIsCurrent();
      // A held open reply goes out a frame (or a whole reply) at a time, a few steps after it was held.
      if (host.heldOpens.length > 0 && random() < 0.3) { host.heldOpens.shift()!(); counts.openReleases++; }
      if (roll < 0.3) {
        // A click on the card, whatever it shows; sometimes twice.
        const w = pick(wins());
        void w.answer(pick(['Red', 'Blue'])).catch(() => {});
        if (random() < 0.3) void w.answer(pick(['Red', 'Blue'])).catch(() => {});
      } else if (roll < 0.45) {
        const w = pick(wins());
        const items = w.shown() ? w.strip().filter((i) => i.actions.includes('sendAgain') || i.actions.includes('checkStatus')) : [];
        if (items.length > 0) {
          const item = pick(items);
          const kind = item.actions.includes('checkStatus') && random() < 0.4 ? 'checkStatus' : 'sendAgain';
          // An action the client refuses ("No outbox entry") is shown as the view shows it; nothing to do here.
          void w.act(kind, item.id).catch(() => {});
          counts.acts++;
        }
      } else if (roll < 0.55) {
        host.refuseReads = random() < 0.5 ? { code: 'busy', retry: 'sameId', times: 1 + Math.floor(random() * 4) } : { code: 'invalidRequest', retry: 'never', times: Infinity };
      } else if (roll < 0.62) {
        if (host.decisions.get('toolu_q') !== 'open') {
          host.decisions.set('toolu_q', 'open');
          current(host).send({ type: 'sessionState', state: host.state() } as never);
          counts.reopened++;
        }
      } else if (roll < 0.68) {
        armFault();
      } else if (roll < 0.73) {
        current(host).close({ code: 'closed' } as never);
        counts.drops++;
      } else if (roll < 0.78) {
        b.unwatch();
        bN++;
        b = cardWindow(s, `wb${bN}`, `b${bN}`, { tick: fastTick });
        counts.rewatches++;
      } else if (roll < 0.83) {
        // The store loses track of client.json (a write lands and cannot be read back), then main's read and the
        // client's for a strip action both fail: main cannot name the session, and the client cannot read the entry.
        const w = pick(wins());
        const items = w.shown() ? w.strip().filter((i) => i.actions.includes('sendAgain') || i.actions.includes('checkStatus')) : [];
        if (items.length > 0) {
          shim.arm({ op: 'renameSync', kind: 'throwAfter', then: { op: 'readFileSync', kind: 'throw' } });
          // Bounded: on a connection that is not ready, main's list waits on a timer only time passing ends.
          let listed = false;
          void s.listSessions(ROUTE).catch(() => {}).finally(() => { listed = true; });
          for (let i = 0; i < 20 && !listed; i++) await fastTick();
          shim.arm({ op: 'readFileSync', kind: 'throw', then: { op: 'readFileSync', kind: 'throw' } });
          const item = pick(items);
          void w.act(item.actions.includes('checkStatus') && random() < 0.6 ? 'checkStatus' : 'sendAgain', item.id).catch(() => {});
          counts.unreadActs++;
        }
      } else if (roll < 0.87) {
        // The host restarts with the desktop up: it keeps what it took and forgets what it only refused.
        host.restart();
        for (const id of [...hostFinished.keys()]) if (!host.taken.has(id)) hostFinished.delete(id);
        current(host).close({ code: 'closed' } as never);
        counts.hostRestarts++;
      } else if (roll < 0.93) {
        heldReplies.splice(0).forEach((release) => release());
        // And an open reply held, one frame (or one whole reply) at a time.
        if (host.heldOpens.length > 0) { host.heldOpens.shift()!(); counts.openReleases++; }
      } else if (roll < 0.95) {
        // The connection drops and the reconnect's open reply is held: whole, or the page ahead of its state.
        host.holdOpens = true;
        host.splitOpenState = random() < 0.5;
        current(host).close({ code: 'closed' } as never);
        counts.heldOpenSteps++;
      } else if (roll < 0.97) {
        // The host stops sending updates for this view (too many open on the connection).
        current(host).send({ type: 'paused', sessionId: 's1' } as never);
        host.landed = null;
        host.pausedAt = host.frames.length;
        counts.pausedSteps++;
      } else if (roll < 0.98) {
        // The next open is answered as unavailable; window B watches again, which reopens a paused view.
        host.unavailableNext = true;
        counts.unavailableSteps++;
      } else {
        // Time passes beyond the client's request deadline: a request still waiting for its reply (a held reply, a
        // read the host keeps refusing) closes the connection from the client's side.
        await passTime(HOST_CLIENT_CONTROL_TIMEOUT_MS);
        counts.deadlines++;
      }
      // A little time passes every step: reconnect attempts whose backoff is due start.
      await passTime(pick([0, 0, 0, 300, 300, 1_500]));
      for (const w of wins()) { const on = random() < 0.3; w.lateReplies(on); if (on) counts.lateSteps++; }
      await drain(1);
      // T1 and T2, against what the host itself sent. Judged on a window's newest publication, made after main
      // logged its last connection transition, while the host's fact has held since the start of this step;
      // otherwise main may not have heard of it yet (a close or a reply still on its way), and it is not judged.
      const hostCurrent = hostIsCurrent();
      for (const [name, w] of [['A', a], ['B', b]] as const) {
        const shown = w.shown();
        if (!shown || shown.host.pubSeq !== w.heard()) continue;
        // A close still on its way to the client: the host closed its end and the client's end has not been told yet.
        const closeUnheard = current(host).closed && !host.clientPipes.at(-1)!.closed;
        if (hostCurrent !== currentAtStart || closeUnheard || shown.host.pubSeq <= transitionPub) { counts.notJudged++; continue; }
        if (!hostCurrent) {
          counts.t1Checks++;
          const claims = presentClaims(w);
          const known = shown.host.decisionCards.filter((c) => c.decisionState !== 'unknown').map((c) => `${c.toolCallId} ${c.decisionState}`);
          if (claims.length > 0 || known.length > 0) failures.push(`T1 ${where} (roll ${roll.toFixed(3)}, pipe ${host.pipes.length}${current(host).closed ? ' closed' : ''}, connection ${s.status(ROUTE).status.state}): ${name} with the host's open reply not landed on this pipe (${host.landed ? (host.landed.unavailable ? 'unavailable' : 'earlier pipe or closed') : 'held or paused'}) claims ${JSON.stringify([...claims, ...known])}`);
        } else if (shown.host.state) {
          counts.t2Checks++;
          if (shown.host.state.bootId !== host.bootId || shown.host.state.epoch !== host.epoch) failures.push(`T2 ${where} (roll ${roll.toFixed(3)}, pipe ${host.pipes.length}, landed on ${host.landed ? host.pipes.indexOf(host.landed.pipe) + 1 : 'none'}, connection ${s.status(ROUTE).status.state}): ${name} shows the state of ${shown.host.state.bootId} ${shown.host.state.epoch}, the host is ${host.bootId} ${host.epoch}`);
        }
      }
      // L2
      for (const w of wins()) {
        if (!w.shown()) continue;
        for (const item of w.strip()) {
          // Judged on publications built after the host finished it; an older one could not know.
          const at = hostFinished.get(item.id);
          if ((item.actions.includes('sendAgain') || item.actions.includes('checkStatus')) && at !== undefined && w.shown()!.host.pubSeq > at) failures.push(`L2 ${where}: ${JSON.stringify(item)} for an answer the host finished (${(said.get(item.id) ?? []).join(', ')}); outbox ${JSON.stringify(w.outbox())}`);
        }
      }
      if (step % 8 !== 7) { if (failures.length > 0) break; continue; }

      // A quiet point: faults are off, held replies go out, the connection is back, everything drains. A host that refuses reads for good goes on refusing.
      shim.arm(undefined);
      heldReplies.splice(0).forEach((release) => release());
      host.holdOpens = false;
      host.unavailableNext = false;
      host.heldOpens.splice(0).forEach((release) => release());
      for (const w of wins()) { w.lateReplies(false); w.flushLate(); }
      // Back means ready on a pipe the host has open. The reconnect backoff is on the fake clock: time passes until it is.
      for (let i = 0; i < 400 && (s.status(ROUTE).status.state !== 'ready' || current(host).closed); i++) { await passTime(500); await drain(1); }
      await drain(6);
      heldReplies.splice(0).forEach((release) => release());
      host.heldOpens.splice(0).forEach((release) => release());
      await drain(2);
      if (s.status(ROUTE).status.state !== 'ready') { failures.push(`${where}: the connection did not come back`); break; }
      // A paused or unavailable view is reopened by window B's next watch.
      if (!host.landed || host.landed.pipe !== current(host) || host.landed.unavailable) {
        b.unwatch();
        bN++;
        b = cardWindow(s, `wb${bN}`, `b${bN}`, { tick: fastTick });
        counts.quietReopens++;
        await drain(4);
      }
      // L1 and L7 need the host to be current here, and it is: the connection is back, held replies are out and a
      // blocked view was reopened.
      if (!hostIsCurrent()) { failures.push(`${where}: the host is not current at a quiet point`); break; }
      // L5: the count, the list, the publications and the disk agree.
      const listed = s.outbox(ROUTE);
      const counted = s.status(ROUTE).outbox;
      await drain(2);
      counts.liveChecks++;
      if (counted !== listed.length) failures.push(`L5 ${where}: the route counts ${counted} and lists ${JSON.stringify(listed.map((e) => e.id))}`);
      const ids = (xs: Array<{ id: string }>) => JSON.stringify(xs.map((x) => x.id).sort());
      for (const [name, w] of [['A', a], ['B', b]] as const) {
        const shown = w.shown();
        if (shown && ids(shown.host.outbox ?? []) !== ids(listed.filter((e) => e.sessionId === 's1'))) failures.push(`L5 ${where}: ${name}'s publication lists ${ids(shown.host.outbox ?? [])}, main ${ids(listed)}`);
      }
      for (const e of outboxOnDisk(s)) {
        if (listed.some((x) => x.id === e.id)) continue;
        counts.owedOnDisk++;
        if (!isSettled(e.id) && settledLeftover.get(e.id) !== JSON.stringify(e)) failures.push(`L5 ${where}: ${e.id} (${e.state}) is on disk, not listed, and the client never reported it settled (${(said.get(e.id) ?? []).join(', ')})`);
      }
      const open = host.decisions.get('toolu_q') === 'open';
      for (const [name, w] of [['A', a], ['B', b]] as const) {
        const shown = w.shown();
        if (!shown) continue;
        const items = w.strip();
        // L3
        for (const item of items) if (item.status === 'waiting' && item.actions.length === 0) failures.push(`L3 ${where}: ${name} strip ${JSON.stringify(item)} on a ready connection with nothing being sent`);
        for (const item of items) if (item.status === 'needsPerson' && item.actions.length === 0) failures.push(`L3 ${where}: ${name} strip ${JSON.stringify(item)} needs the person and offers nothing`);
        if (w.intents().acting.length > 0) failures.push(`L3 ${where}: ${name} withholds ${JSON.stringify(w.intents().acting)} at pubSeq ${shown.host.pubSeq}`);
        if (items.some((i) => i.status === 'needsPerson')) counts.quietNeedsPerson++;
        for (const e of shown.host.outbox ?? []) if (e.state === 'pending' && !e.active && !(shown.host.resolvedIds.includes(e.id) || (shown.host.failedIds ?? []).includes(e.id))) counts.notBeingSent++;
        if ((shown.host.failedIds ?? []).length > 0) counts.failedShown++;
        // L7
        const statuses = w.state().statuses;
        if (host.unasked) {
          counts.unaskedQuiet++;
          if (JSON.stringify(statuses.get('toolu_plan')) !== JSON.stringify({ phase: 'transcript' })) failures.push(`L7 ${where}: ${name}'s plan call the host never asked shows ${JSON.stringify(statuses.get('toolu_plan'))} (view ${JSON.stringify({ paused: shown.host.paused, unavailable: shown.host.unavailable, cached: shown.host.cached, connection: shown.host.connection.state, state: !!shown.host.state, landed: host.landed ? { on: host.pipes.indexOf(host.landed.pipe) + 1, unavailable: host.landed.unavailable } : null, pipes: host.pipes.length, heldOpens: host.heldOpens.length, opens: host.frames.filter((x) => x.type === 'open').length, reopened: counts.quietReopens })})`);
        }
        for (const [id, st2] of statuses) {
          const words = st2.phase === 'held' ? st2.text : st2.phase === 'open' ? st2.note ?? '' : '';
          if (words.includes('Load earlier messages')) failures.push(`L7 ${where}: ${name} ${id} says "${words}" in a session the open page holds whole`);
        }
        if (!open) continue;
        // L1
        const st = w.status();
        counts.quiet++;
        // What the store holds, read from disk: an answer for this decision that the client has not reported settled is live, and the publication lists it.
        for (const e of outboxOnDisk(s)) {
          const decision = (e.request as { decisionId?: string } | undefined)?.decisionId;
          if (e.op !== 'answerDecision' || decision !== 'toolu_q' || isSettled(e.id)) continue;
          if (!(shown.host.outbox ?? []).some((x) => x.id === e.id)) failures.push(`L1 ${where}: ${name}: answer ${e.id} (${e.state}) is on disk and live, and the publication does not list it (${(said.get(e.id) ?? []).join(', ')})`);
        }
        // A live answer main lists for this decision holds the card: it is never open above it.
        const live = (shown.host.outbox ?? []).find((e) => e.op === 'answerDecision' && e.decisionId === 'toolu_q' && ['pending', 'needsUser', 'notConfirmed'].includes(e.state));
        if (st?.phase === 'open' && live) { failures.push(`L1 ${where}: ${name}'s card is open above live answer ${JSON.stringify(live)} (${(said.get(live.id) ?? []).join(', ')})`); continue; }
        if (live && (said.get(live.id) ?? []).includes('new life')) counts.quietLiveSecondLife++;
        if (st?.phase === 'open') { counts.quietOpen++; continue; }
        const forThisCard = (id: string) => (shown.host.outbox ?? []).find((e) => e.id === id)?.decisionId === 'toolu_q';
        if (st?.phase === 'held' && items.some((i) => i.actions.includes('sendAgain') && forThisCard(i.id))) { counts.quietControl++; continue; }
        failures.push(`L1 ${where}: ${name} shows ${JSON.stringify(st)} with strip ${JSON.stringify(items.map((i) => [i.id, i.status, i.actions]))}; outbox ${JSON.stringify((shown.host.outbox ?? []).map((e) => [e.id, e.state, e.active]))} settling ${JSON.stringify(shown.host.settling)}`);
      }
      // L4
      if (a.shown() && b.shown() && a.shown()!.host.pubSeq === b.shown()!.host.pubSeq && !a.state().attempts.has('toolu_q') && !b.state().attempts.has('toolu_q')) {
        counts.agreed++;
        if (JSON.stringify(a.status()) !== JSON.stringify(b.status())) failures.push(`L4 ${where}: at pubSeq ${a.shown()!.host.pubSeq} A shows ${JSON.stringify(a.status())}, B ${JSON.stringify(b.status())}`);
        if (JSON.stringify(stripOf(a)) !== JSON.stringify(stripOf(b))) failures.push(`L4 ${where}: at pubSeq ${a.shown()!.host.pubSeq} A's strip ${JSON.stringify(stripOf(a))}, B's ${JSON.stringify(stripOf(b))}`);
      }
      if (failures.length > 0) break;
    }
    counts.gaveUp += gaveUp;
    return failures;
  }

  it('L1 to L7 hold for many seeds', async () => {
    const counts: Record<string, number> = { faults: 0, reopened: 0, refusedForGood: 0, storageFailed: 0, newLives: 0, notSavedAgain: 0, refusedUntilState: 0, acts: 0, lateSteps: 0, unreadActs: 0, drops: 0, rewatches: 0, quiet: 0, quietOpen: 0, quietControl: 0, quietNeedsPerson: 0, quietLiveSecondLife: 0, unverifiedSecondSave: 0, notBeingSent: 0, failedShown: 0, agreed: 0, gaveUp: 0, hostRestarts: 0, heldReplies: 0, liveChecks: 0, owedOnDisk: 0, unaskedQuiet: 0, openReleases: 0, heldOpenSteps: 0, pausedSteps: 0, unavailableSteps: 0, quietReopens: 0, t1Checks: 0, t2Checks: 0, notJudged: 0, deadlines: 0 };
    for (let seed = 1; seed <= 40; seed++) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let failures: string[];
      try { failures = await runLive(seed, 60, counts); } finally { vi.useRealTimers(); }
      expect(failures.slice(0, 3), `seed ${seed}`).toEqual([]);
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    }
    if (process.env.HOST_COST_REPORT) writeFileSync(process.env.HOST_COST_REPORT, `[live] ${JSON.stringify(counts)}\n`);
    // The run reaches every situation the oracles are about.
    for (const [k, v] of Object.entries(counts)) expect(v, k).toBeGreaterThan(0);
    // Main's short waits and the windows' turns take no wall time (`zeroDelayTimers`, `fastTick`): about a second here.
    // The limit is wide because the gate runs this beside the whole suite, where it has passed 10s.
  }, 60_000);
});
