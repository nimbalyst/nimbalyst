// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import {
  HOST_CLIENT_BUSY_RETRY_MS,
  hostFramingMarker,
  type HostFrame,
  type HostLiveFrame,
  type HostOperationRef,
  type HostOperationStatus,
  type HostPageFrame,
  type HostSessionState,
  type HostTranscriptEntry,
} from '@nimbalyst/collab-protocol';
import {
  HOST_CLIENT_REMOVAL_RETRY_ATTEMPTS,
  HOST_CLIENT_REMOVAL_RETRY_MS,
  HOST_CLIENT_SEND_RETRY_ATTEMPTS,
  HOST_CLIENT_SEND_RETRY_MS,
  createHostClient,
  createMemoryHostClientStore,
  type HostClient,
  type HostClientEvent,
  type HostClientOptions,
  type HostClientState,
  type HostClientStore,
  type HostClientUpdate,
  type MemoryHostClientStore,
  type OutboxEntry,
  type RouteBinding,
} from '../hostClient';

// Test setup writes through `update`, like the client: no store has a setter.
function seedBinding(store: HostClientStore, binding: RouteBinding): void {
  store.update((state) => ({ next: { ...state, binding }, result: undefined }));
}
function seedEntry(store: HostClientStore, entry: OutboxEntry): void {
  store.update((state) => ({ next: { ...state, outbox: state.outbox.some((e) => e.id === entry.id) ? state.outbox.map((e) => (e.id === entry.id ? entry : e)) : [...state.outbox, entry] }, result: undefined }));
}
import { createFileHostClientStore, type FileHostClientStore } from '../fileHostClientStore';
import { FAST_FS, faultFs } from './storeFaults';
import { createHostResponder, type HostBackend, type HostDecisionRecord } from '../hostResponder';
import { HostRouteError, createMemoryPipePair, openClientLinePipe, type ByteDuplex, type HostPipe } from '../pipe';
import type { TranscriptRow } from '../transcriptPages';

/**
 * Client lifecycle tests against the production memory pipe, the production
 * line framing and, where a real host matters, the production responder with a
 * fake backend. Ordering comes from event barriers and injected clocks; the
 * only waits are macrotask barriers that let queued microtasks drain.
 */

const settle = async (rounds = 4): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

const ids = { hostId: 'host-b', bootId: 'boot-1', epoch: 'm:e1' };

function row(seq: number): HostTranscriptEntry {
  return { seq, createdAt: 1_000 + seq, source: 'claude-code', direction: 'output', content: `row ${seq}`, hidden: false };
}

function helloReply(reqId: string, host: { hostId: string; bootId: string; epoch: string; name?: string }): HostFrame {
  return {
    type: 'reply', reqId, ok: true,
    result: {
      protocol: 1,
      host: { hostId: host.hostId, name: host.name ?? 'lab', version: '0', bootId: host.bootId, platform: 'test' },
      epoch: host.epoch,
      capabilities: [],
      decisionKinds: [],
      limits: { maxFrameBytes: 655360, maxOpenSessions: 8, maxPageMessages: 100, maxPageBytes: 524288 },
    },
  } as HostFrame;
}

function page(reqId: string, sessionId: string, messages: HostTranscriptEntry[], extra: Partial<HostPageFrame> = {}): HostPageFrame {
  return {
    type: 'page', reqId, sessionId, epoch: ids.epoch, messages,
    oldestSeq: messages[0]?.seq ?? 0, newestSeq: messages.at(-1)?.seq ?? 0, prevSeq: 0,
    hasOlder: false, hasNewer: false, headSeq: messages.at(-1)?.seq ?? 0, reset: false,
    ...extra,
  };
}

function live(sessionId: string, messages: HostTranscriptEntry[], prevSeq: number, epoch = ids.epoch): HostLiveFrame {
  return { type: 'live', sessionId, epoch, messages, prevSeq, headSeq: messages.at(-1)!.seq };
}

function state(sessionId: string, rev: number, extra: Partial<HostSessionState> = {}): HostSessionState {
  return {
    sessionId, epoch: ids.epoch, bootId: ids.bootId, rev, status: 'idle', turn: null,
    queue: [], queueTotal: 0, decisions: [], lastTurn: null, headSeq: 0, ...extra,
  };
}

/** A host scripted frame by frame over the production memory pipe. Answers hello itself. */
function scriptedHost(respond: (frame: HostFrame, host: HostPipe) => void, host: { hostId: string; bootId: string; epoch: string; name?: string } = ids) {
  const pair = createMemoryPipePair();
  const received: HostFrame[] = [];
  pair.host.onFrame((frame) => {
    received.push(frame);
    if (frame.type === 'hello') { pair.host.send(helloReply((frame as { reqId: string }).reqId, host)); return; }
    respond(frame, pair.host);
  });
  return { pair, received, types: () => received.map((frame) => frame.type) };
}

/** Timers that fire only when a test fires them; 0 ms ones fire on the next macrotask. */
function manualTimers() {
  const timers: Array<{ cb: () => void; ms: number; cleared: boolean; fired: boolean }> = [];
  return {
    timers,
    setTimer: (cb: () => void, ms: number) => {
      const timer = { cb, ms, cleared: false, fired: false };
      timers.push(timer);
      if (ms === 0) setImmediate(() => { if (!timer.cleared && !timer.fired) { timer.fired = true; cb(); } });
      return timer;
    },
    clearTimer: (handle: unknown) => { (handle as { cleared: boolean }).cleared = true; },
    live: (match: (ms: number) => boolean) => timers.filter((timer) => !timer.cleared && !timer.fired && match(timer.ms)),
    fire(timer: { cb: () => void; fired: boolean }) { timer.fired = true; timer.cb(); },
  };
}

function makeClient(connect: () => Promise<HostPipe>, extra: Partial<HostClientOptions> = {}) {
  const store = (extra.store ?? createMemoryHostClientStore()) as HostClientStore;
  const client = createHostClient({ connect, client: { name: 't', version: '0', instanceId: 't' }, hostLabel: 'lab', ...extra, store });
  const events: HostClientEvent[] = [];
  client.onEvent((event) => events.push(event));
  return { client, events, store };
}

function nextEvent(client: HostClient, match: (event: HostClientEvent) => boolean): Promise<HostClientEvent> {
  return new Promise((resolve) => {
    const off = client.onEvent((event) => { if (match(event)) { off(); resolve(event); } });
  });
}

describe('a host\'s list of devices', () => {
  const change = { type: 'devicesChanged', reason: 'removed', device: { key: 'k', name: 'Laptop' }, by: { name: 'Tablet' } } as unknown as HostFrame;

  it('is asked for only by a client that says it takes it, and reaches the owner as it came', async () => {
    const host = scriptedHost(() => {});
    const { client, events } = makeClient(async () => host.pair.client, { accepts: ['devices.v1'] });
    const ready = nextEvent(client, (event) => event.type === 'status' && event.status.state === 'ready');
    client.start();
    await ready;
    expect(host.received[0]).toMatchObject({ type: 'hello', accepts: ['devices.v1'] });
    const told = nextEvent(client, (event) => event.type === 'devicesChanged');
    host.pair.host.send(change);
    expect(await told).toEqual({ type: 'devicesChanged', change });
    client.close();
    expect(events.filter((event) => event.type === 'devicesChanged')).toHaveLength(1);
  });

  it('is not mentioned in the hello of any other', async () => {
    const host = scriptedHost(() => {});
    const { client } = makeClient(async () => host.pair.client);
    const ready = nextEvent(client, (event) => event.type === 'status' && event.status.state === 'ready');
    client.start();
    await ready;
    expect(host.received[0]).not.toHaveProperty('accepts');
    client.close();
  });
});

/** A byte host over the production line framing. Replies are pushed on a microtask, as a socket would. */
function byteHost(respond: (frame: HostFrame, push: (...frames: HostFrame[]) => void) => void, preamble = hostFramingMarker(1)) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let onData: ((bytes: Uint8Array) => void) | null = null;
  let onEnd: (() => void) | null = null;
  let buffered = '';
  let connects = 0;
  const push = (...frames: HostFrame[]) => {
    const bytes = encoder.encode(frames.map((frame) => `${JSON.stringify(frame)}\n`).join(''));
    queueMicrotask(() => onData?.(bytes));
  };
  const duplex: ByteDuplex = {
    write(bytes) {
      buffered += decoder.decode(bytes);
      let index: number;
      while ((index = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, index);
        buffered = buffered.slice(index + 1);
        const frame = JSON.parse(line) as HostFrame;
        if (frame.type === 'hello') { push(helloReply((frame as { reqId: string }).reqId, ids)); continue; }
        respond(frame, push);
      }
    },
    bufferedBytes: () => 0,
    onData(cb) { onData = cb; },
    onEnd(cb) { onEnd = cb; },
    end() { queueMicrotask(() => onEnd?.()); },
  };
  return {
    connects: () => connects,
    connect: (options: Parameters<typeof openClientLinePipe>[1] = {}) => {
      connects += 1;
      const opening = openClientLinePipe(duplex, options);
      onData?.(encoder.encode(preamble));
      return opening;
    },
    end: () => onEnd?.(),
  };
}

// ---------------------------------------------------------------------------
// A fake backend for the production responder
// ---------------------------------------------------------------------------

function fakeBackend(overrides: Partial<HostBackend> = {}): HostBackend {
  const rows = new Map<string, TranscriptRow[]>([['s1', [row(1), row(2)]]]);
  return {
    hostId: ids.hostId, hostName: 'lab', version: '0', platform: 'test', capabilities: ['transcript.v1'],
    epoch: () => ids.epoch,
    transcript: {
      headSeq: (sessionId) => rows.get(sessionId)?.at(-1)?.seq ?? 0,
      readAfter: (sessionId, after, limit) => (rows.get(sessionId) ?? []).filter((r) => r.seq > after).slice(0, limit),
      readBefore: (sessionId, before, limit) => (rows.get(sessionId) ?? []).filter((r) => r.seq < before).slice(-limit),
      hasRow: (sessionId, seq, createdAt) => (rows.get(sessionId) ?? []).some((r) => r.seq === seq && r.createdAt === createdAt),
    },
    hasSession: (sessionId) => rows.has(sessionId),
    getSessionState: () => ({ sessionId: 's1', status: 'idle', turn: null, queue: [], queueTotal: 0, lastTurn: null, headSeq: 2 }),
    listQueue: () => ({ queue: [] }),
    listProjects: async () => ({ projects: [] }),
    registerProject: async () => ({ projectId: 'prj_1', created: true }),
    listSessions: async () => ({ sessions: [] }),
    createSession: async () => ({ sessionId: 's1', created: true }),
    submitPrompt: async (request) => ({ promptId: request.promptId, status: 'queued', duplicate: false }),
    cancelPrompt: async () => ({ status: 'cancelled' }),
    stop: async () => ({ stopped: false, status: 'completed' }),
    getOperationStatus: async () => ({ results: [] }),
    onSessionStateChanged: () => () => {},
    onTranscriptCommitted: () => () => {},
    ...overrides,
  } as HostBackend;
}

function realHost(backend: HostBackend) {
  const responder = createHostResponder({ backend, bootId: ids.bootId });
  const fromClients: string[] = [];
  const toClient: HostFrame[] = [];
  return {
    responder,
    fromClients,
    toClient,
    connect: async () => {
      const pair = createMemoryPipePair();
      pair.host.onFrame((frame) => fromClients.push(frame.type));
      pair.client.onFrame((frame) => toClient.push(frame));
      responder.attach(pair.host);
      return pair.client;
    },
  };
}

function outboxEntry(index: number, sentOnBootId: string | null = null): OutboxEntry {
  const promptId = `p${index}`;
  return { id: promptId, op: 'submitPrompt', request: { type: 'submitPrompt', sessionId: 's1', promptId, text: 'x' }, sentOnBootId, sends: sentOnBootId ? 1 : 0, state: 'pending', createdAt: 1 };
}

// ---------------------------------------------------------------------------
// C2: a page followed at once by live data
// ---------------------------------------------------------------------------

describe('page then live, back to back', () => {
  it('applies a live frame that arrives right after the open page', async () => {
    const host = scriptedHost((frame, pipe) => {
      if (frame.type !== 'open') return;
      pipe.send(page((frame as { reqId: string }).reqId, 's1', [row(1)]));
      pipe.send(live('s1', [row(2)], 1));
    });
    const c = makeClient(async () => host.pair.client);
    c.client.openSession('s1');
    c.client.start();
    await c.client.whenReady();
    await settle();
    expect(c.client.range('s1')?.rows.map((r) => r.seq)).toEqual([1, 2]);
  });

  it('applies a live frame in the new epoch right after a reset page', async () => {
    const store = createMemoryHostClientStore();
    seedBinding(store, { hostId: ids.hostId, hostName: 'lab', epoch: 'm:old', bootId: 'boot-0', protocol: 1 });
    store.setRange('s1', { epoch: 'm:old', rows: [row(9)], cursor: 9, tailSeq: 9, anchor: { seq: 9, createdAt: row(9).createdAt } });
    const host = scriptedHost((frame, pipe) => {
      if (frame.type !== 'open') return;
      pipe.send(page((frame as { reqId: string }).reqId, 's1', [row(5)], { reset: true }));
      pipe.send(live('s1', [row(6)], 5));
    });
    const c = makeClient(async () => host.pair.client, { store });
    c.client.openSession('s1');
    c.client.start();
    await c.client.whenReady();
    await settle();
    expect(c.client.range('s1')).toMatchObject({ epoch: ids.epoch });
    expect(c.client.range('s1')?.rows.map((r) => r.seq)).toEqual([5, 6]);
  });

  it('applies a page and a live frame that arrive in one byte chunk', async () => {
    const bytes = byteHost((frame, push) => {
      if (frame.type !== 'open') return;
      push(page((frame as { reqId: string }).reqId, 's1', [row(1)]), live('s1', [row(2)], 1));
    });
    const c = makeClient(() => bytes.connect());
    c.client.openSession('s1');
    c.client.start();
    await c.client.whenReady();
    await settle();
    expect(c.client.range('s1')?.rows.map((r) => r.seq)).toEqual([1, 2]);
  });

  it('repairs a gap that a live frame reveals while the previous repair is finishing', async () => {
    let pulls = 0;
    const host = scriptedHost((frame, pipe) => {
      const reqId = (frame as { reqId?: string }).reqId!;
      if (frame.type === 'open') { pipe.send(page(reqId, 's1', [row(1)], { hasNewer: true, headSeq: 3 })); return; }
      if (frame.type !== 'pull') return;
      pulls += 1;
      const cursor = (frame as { cursor: number }).cursor;
      if (pulls === 1) {
        // The repair reaches the head, and at once a live frame reports rows
        // above a row this client never received.
        pipe.send(page(reqId, 's1', [row(2)], { prevSeq: cursor }));
        pipe.send(live('s1', [row(5)], 4));
        return;
      }
      pipe.send(page(reqId, 's1', [row(4), row(5)].filter((r) => r.seq > cursor), { prevSeq: cursor }));
    });
    const c = makeClient(async () => host.pair.client);
    c.client.openSession('s1');
    c.client.start();
    await c.client.whenReady();
    await settle(8);
    expect(c.client.range('s1')?.rows.map((r) => r.seq)).toEqual([1, 2, 4, 5]);
  });
});

describe('caughtUp on a transcript event', () => {
  const caughtUp = (events: HostClientEvent[]) => events
    .filter((event): event is Extract<HostClientEvent, { type: 'transcript' }> => event.type === 'transcript')
    .map((event) => [event.range.cursor, event.live, event.caughtUp]);

  it('is false on every page the host says has newer rows, and true on the last one and on live rows', async () => {
    const host = scriptedHost((frame, pipe) => {
      const reqId = (frame as { reqId?: string }).reqId!;
      if (frame.type === 'open') { pipe.send(page(reqId, 's1', [row(1)], { hasNewer: true, headSeq: 3 })); return; }
      if (frame.type !== 'pull') return;
      const cursor = (frame as { cursor: number }).cursor;
      pipe.send(page(reqId, 's1', [row(cursor + 1)], { prevSeq: cursor, hasNewer: cursor + 1 < 3, headSeq: 3 }));
    });
    const c = makeClient(async () => host.pair.client);
    c.client.openSession('s1');
    c.client.start();
    await vi.waitFor(() => expect(c.client.range('s1')?.cursor).toBe(3));
    host.pair.host.send(live('s1', [row(4)], 3));
    // The host left rows out of this frame: they come in the next one.
    host.pair.host.send({ ...live('s1', [row(5)], 4), headSeq: 6, more: true });
    host.pair.host.send(live('s1', [row(6)], 5));
    await vi.waitFor(() => expect(c.client.range('s1')?.cursor).toBe(6));
    expect(caughtUp(c.events)).toEqual([[1, false, false], [2, false, false], [3, false, true], [4, true, true], [5, true, false], [6, true, true]]);
    c.client.close();
  });

  it('is true on an open reply that reaches the head, with or without rows', async () => {
    const hosts = hostPerConnection((frame, pipe, n) => {
      if (frame.type === 'open') pipe.send(page((frame as { reqId: string }).reqId, 's1', n === 1 ? [row(1)] : [], { headSeq: 1 }));
    });
    const c = makeClient(hosts.connect);
    c.client.openSession('s1');
    c.client.start();
    await vi.waitFor(() => expect(caughtUp(c.events)).toEqual([[1, false, true]]));
    hosts.pipes[0].close({ code: 'closed' });
    await vi.waitFor(() => expect(caughtUp(c.events)).toEqual([[1, false, true], [1, false, true]]));
    c.client.close();
  });
});

// ---------------------------------------------------------------------------
// C5: opening yields the current session state
// ---------------------------------------------------------------------------

describe('session state on open', () => {
  it('yields the current state with the open page, without the client asking', async () => {
    const decision: HostDecisionRecord = { decisionId: 'toolu_1', kind: 'askUserQuestion', title: 'DB', promptId: 'p-1', state: 'open', openedAt: 5, bodyBytes: 10, request: { questions: [] } };
    const host = realHost(fakeBackend({
      decisionKinds: ['askUserQuestion'],
      getSessionState: () => ({ sessionId: 's1', status: 'waiting', turn: { promptId: 'p-1', startedAt: 1 }, queue: [], queueTotal: 0, lastTurn: null, headSeq: 2 }),
      listDecisions: () => [decision],
    }));
    const c = makeClient(host.connect, { renders: { decisionKinds: ['askUserQuestion'] } });
    c.client.start();
    await c.client.whenReady();
    const before = host.toClient.length;
    c.client.openSession('s1');
    await settle();
    const states = c.events.filter((event): event is Extract<HostClientEvent, { type: 'sessionState' }> => event.type === 'sessionState');
    expect(states).toHaveLength(1);
    expect(states[0].state).toMatchObject({ sessionId: 's1', status: 'waiting', bootId: ids.bootId, decisions: [expect.objectContaining({ decisionId: 'toolu_1', renderable: true })] });
    expect(host.fromClients).not.toContain('getSessionState');
    // One host frame answers the open: the page carries the state.
    expect(host.toClient.slice(before).map((frame) => frame.type)).toEqual(['page']);
    c.client.close();
    host.responder.close();
  });

  it('drops a state older than one already shown, or from another boot', async () => {
    let hostPipe: HostPipe | null = null;
    const host = scriptedHost((frame, pipe) => {
      hostPipe = pipe;
      if (frame.type === 'open') pipe.send({ ...page((frame as { reqId: string }).reqId, 's1', [row(1)]), state: state('s1', 5, { status: 'running' }) });
    });
    const c = makeClient(async () => host.pair.client);
    c.client.openSession('s1');
    c.client.start();
    await c.client.whenReady();
    await settle();
    hostPipe!.send({ type: 'sessionState', state: state('s1', 4, { status: 'idle' }) });
    hostPipe!.send({ type: 'sessionState', state: state('s1', 9, { status: 'idle', bootId: 'boot-0' }) });
    hostPipe!.send({ type: 'sessionState', state: state('s1', 6, { status: 'waiting' }) });
    await settle();
    const shown = c.events.flatMap((event) => (event.type === 'sessionState' ? [[event.state.rev, event.state.status]] : []));
    expect(shown).toEqual([[5, 'running'], [6, 'waiting']]);
  });
});

// ---------------------------------------------------------------------------
// C6: a full outbox drains against the host's in-flight limit
// ---------------------------------------------------------------------------

describe('outbox drain', () => {
  it('drains 100 entries without exceeding the host limit or losing any', async () => {
    let inBackend = 0;
    let maxInBackend = 0;
    let open = true;
    const waiting: Array<() => void> = [];
    let reached: (() => void) | null = null;
    const atSixteen = new Promise<void>((resolve) => { reached = resolve; });
    const host = realHost(fakeBackend({
      submitPrompt: async (request) => {
        inBackend += 1;
        maxInBackend = Math.max(maxInBackend, inBackend);
        if (inBackend >= 16) reached?.();
        if (open) await new Promise<void>((resolve) => waiting.push(resolve));
        inBackend -= 1;
        return { promptId: request.promptId, status: 'queued', duplicate: false };
      },
    }));
    const store = createMemoryHostClientStore();
    for (let i = 0; i < 100; i++) seedEntry(store, outboxEntry(i));
    const c = makeClient(host.connect, { store });
    const resolved = new Set<string>();
    let all: (() => void) | null = null;
    const allResolved = new Promise<void>((resolve) => { all = resolve; });
    c.client.onEvent((event) => {
      if (event.type === 'outboxResolved') resolved.add(event.entry.id);
      if (resolved.size === 100) all?.();
    });
    c.client.start();
    await atSixteen;
    await settle();
    expect(c.events.filter((event) => event.type === 'outboxFailed')).toEqual([]);
    expect(maxInBackend).toBeLessThan(32);
    open = false;
    for (const release of waiting.splice(0)) release();
    await allResolved;
    expect(store.read().outbox).toEqual([]);
    expect(c.events.filter((event) => event.type === 'outboxFailed')).toEqual([]);
    c.client.close();
    host.responder.close();
  });

  it('keeps an entry the host refused as busy and sends it again with the same id', async () => {
    const timers = manualTimers();
    const submits: string[] = [];
    const host = scriptedHost((frame, pipe) => {
      if (frame.type !== 'submitPrompt') return;
      const { reqId, promptId } = frame as unknown as { reqId: string; promptId: string };
      submits.push(promptId);
      pipe.send(submits.length === 1
        ? { type: 'reply', reqId, ok: false, error: { code: 'busy', message: 'More than 32 requests in flight.', retry: 'sameId' } }
        : { type: 'reply', reqId, ok: true, result: { promptId, status: 'queued', duplicate: false } });
    });
    const c = makeClient(async () => host.pair.client, { setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    c.client.start();
    await c.client.whenReady();
    const submitted = c.client.submitPrompt({ sessionId: 's1', text: 'hello', promptId: 'p-busy' });
    await settle();
    expect(submits).toEqual(['p-busy']);
    expect(c.store.read().outbox).toEqual([expect.objectContaining({ id: 'p-busy', state: 'pending' })]);
    expect(c.events.filter((event) => event.type === 'outboxFailed')).toEqual([]);
    const retryTimer = timers.live((ms) => ms > 0 && ms < 30_000);
    expect(retryTimer).toHaveLength(1);
    timers.fire(retryTimer[0]);
    await expect(submitted).resolves.toEqual({ promptId: 'p-busy', status: 'queued', duplicate: false });
    expect(submits).toEqual(['p-busy', 'p-busy']);
    expect(c.store.read().outbox).toEqual([]);
  });

  it('keeps a prompt and a create the host refused until the person fixes the cause, then sends them on Send again', async () => {
    // The shape of collab-protocol's providerNotSignedInReply.json fixture.
    const signedOut = { code: 'providerNotSignedIn', message: 'openai-codex is not signed in on this host.', retry: 'afterState', provider: 'openai-codex', detail: 'Run `codex login` on devbox.' };
    let signedIn = false;
    const seen: string[] = [];
    const hosts: Array<ReturnType<typeof scriptedHost>> = [];
    const connect = async () => {
      const host = scriptedHost((frame, pipe) => {
        if (frame.type !== 'submitPrompt' && frame.type !== 'createSession') return;
        const f = frame as unknown as { reqId: string; promptId?: string; requestId?: string; text?: string; initialPrompt?: { text: string } };
        seen.push(`${frame.type} ${f.promptId ?? f.requestId} ${f.text ?? f.initialPrompt?.text}`);
        if (!signedIn) { pipe.send({ type: 'reply', reqId: f.reqId, ok: false, error: signedOut } as unknown as HostFrame); return; }
        pipe.send({ type: 'reply', reqId: f.reqId, ok: true, result: frame.type === 'submitPrompt' ? { promptId: f.promptId, status: 'queued', duplicate: false } : { sessionId: 's-new', created: true, initialPromptId: 'ip-1' } } as HostFrame);
      });
      hosts.push(host);
      return host.pair.client;
    };
    const c = makeClient(connect);
    c.client.start();
    await c.client.whenReady();
    const submitted = c.client.submitPrompt({ sessionId: 's1', text: 'fix the test', promptId: 'p-1' });
    const created = c.client.createSession({ requestId: 'c-1', projectId: 'prj', provider: 'openai-codex', initialPrompt: { text: 'start here' } } as never);
    for (const [promise, id] of [[submitted, 'p-1'], [created, 'c-1']] as const) {
      await expect(promise).rejects.toMatchObject({ name: 'HostOutboxUnconfirmedError', id, state: 'refused', refusal: { code: 'providerNotSignedIn', retry: 'afterState', detail: 'Run `codex login` on devbox.' } });
    }
    // The host stored nothing, so the client's store is the only copy: kept, with its id and body.
    expect(c.store.read().outbox).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'p-1', state: 'refused', request: expect.objectContaining({ text: 'fix the test' }), refusal: expect.objectContaining({ code: 'providerNotSignedIn' }) }),
      expect.objectContaining({ id: 'c-1', state: 'refused', request: expect.objectContaining({ initialPrompt: { text: 'start here' } }) }),
    ]));
    expect(c.events.filter((event) => event.type === 'outboxFailed')).toEqual([]);
    expect(c.events.filter((event) => event.type === 'outboxNeedsUser').map((event) => (event as { entry: { id: string } }).entry.id)).toEqual(['p-1', 'c-1']);

    // A reconnect does not send either by itself, and repeating the submission is told the refusal again.
    const readyAgain = nextEvent(c.client, (event) => event.type === 'status' && event.status.state === 'ready');
    hosts[0]!.pair.host.close();
    await readyAgain;
    await settle();
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'fix the test', promptId: 'p-1' })).rejects.toMatchObject({ state: 'refused' });
    expect(seen).toEqual(['submitPrompt p-1 fix the test', 'createSession c-1 start here']);

    // Fixed on the host: Send again sends each once, with the same id and body.
    signedIn = true;
    await expect(c.client.sendAgain('p-1')).resolves.toEqual({ promptId: 'p-1', status: 'queued', duplicate: false });
    await expect(c.client.sendAgain('c-1')).resolves.toMatchObject({ sessionId: 's-new', initialPromptId: 'ip-1' });
    expect(seen.slice(2)).toEqual(['submitPrompt p-1 fix the test', 'createSession c-1 start here']);
    expect(c.store.read().outbox).toEqual([]);
    c.client.close();
  });
});

// ---------------------------------------------------------------------------
// C8: a replacement host gets nothing that belonged to the old one
// ---------------------------------------------------------------------------

describe('replaced host', () => {
  it('keeps the old host cached ranges and outbox in its own store after confirmation', async () => {
    const oldStore = createMemoryHostClientStore();
    seedBinding(oldStore, { hostId: 'host-a', hostName: 'old', epoch: ids.epoch, bootId: 'boot-a', protocol: 1 });
    seedEntry(oldStore, outboxEntry(1, 'boot-a'));
    oldStore.setRange('s1', { epoch: ids.epoch, rows: [row(1)], cursor: 1, tailSeq: 1, anchor: { seq: 1, createdAt: row(1).createdAt } });
    const host = scriptedHost((frame, pipe) => {
      const reqId = (frame as { reqId?: string }).reqId;
      if (frame.type === 'open' && reqId) pipe.send({ type: 'unavailable', reqId, sessionId: 's1', reason: 'unknownSession' });
    });
    const c = makeClient(async () => host.pair.client, { store: oldStore });
    c.client.openSession('s1');
    c.client.start();
    await nextEvent(c.client, (event) => event.type === 'status' && event.status.state === 'replacedHost');
    expect(host.types()).toEqual(['hello']);

    const newStore = createMemoryHostClientStore();
    c.client.confirmReplacedHost(newStore);
    await c.client.whenReady();
    await settle();
    // Nothing meant for host A reached host B, and A's data is still A's.
    expect(host.types()).toEqual(['hello', 'open']);
    expect(host.received[1]).not.toHaveProperty('have');
    expect(oldStore.read().binding?.hostId).toBe('host-a');
    expect(oldStore.read().outbox.map((entry) => entry.id)).toEqual(['p1']);
    expect(oldStore.getRange('s1')?.rows.map((r) => r.seq)).toEqual([1]);
    expect(newStore.read().binding?.hostId).toBe(ids.hostId);
    expect(newStore.read().outbox).toEqual([]);
    expect(c.client.range('s1')).toBeNull();
  });

  it('the replaced-host status names the new host as it calls itself, still after its connection ended, and gives no name when the hello has none', async () => {
    const oldStore = createMemoryHostClientStore();
    seedBinding(oldStore, { hostId: 'host-a', hostName: 'old', epoch: ids.epoch, bootId: 'boot-a', protocol: 1 });
    const b = scriptedHost(() => {}, { ...ids, name: 'build-01' });
    const c = scriptedHost(() => {}, { hostId: 'host-c', bootId: 'boot-c', epoch: 'm:ec', name: '' });
    let peer = b;
    const client = makeClient(async () => peer.pair.client, { store: oldStore });
    client.client.start();
    await nextEvent(client.client, (event) => event.type === 'status' && event.status.state === 'replacedHost');
    expect(client.client.status()).toEqual({ state: 'replacedHost', previousHostId: 'host-a', hostId: ids.hostId, hostName: 'build-01' });
    b.pair.host.close({ code: 'closed' });
    await settle();
    expect(client.client.status()).toEqual({ state: 'replacedHost', previousHostId: 'host-a', hostId: ids.hostId, hostName: 'build-01' });
    // Confirmed without a connection; the next peer is another host that gives no name.
    peer = c;
    client.client.confirmReplacedHost(createMemoryHostClientStore());
    await nextEvent(client.client, (event) => event.type === 'status' && event.status.state === 'replacedHost');
    expect(client.client.status()).toEqual({ state: 'replacedHost', previousHostId: ids.hostId, hostId: 'host-c' });
    client.client.close();
  });

  it('a confirmation made after the replacement\'s connection ended binds the new store to that host: a different next peer is a new replacement, never ready', async () => {
    const oldStore = createMemoryHostClientStore();
    seedBinding(oldStore, { hostId: 'host-a', hostName: 'old', epoch: ids.epoch, bootId: 'boot-a', protocol: 1 });
    // The route reaches B first, then C.
    const b = scriptedHost(() => {});
    const c = scriptedHost(() => {}, { hostId: 'host-c', bootId: 'boot-c', epoch: 'm:ec' });
    let peer = b;
    const client = makeClient(async () => peer.pair.client, { store: oldStore });
    client.client.start();
    await nextEvent(client.client, (event) => event.type === 'status' && event.status.state === 'replacedHost');
    expect(client.client.status()).toMatchObject({ state: 'replacedHost', previousHostId: 'host-a', hostId: ids.hostId });
    // B's connection ends while the person is deciding.
    b.pair.host.close({ code: 'closed' });
    await settle();
    expect(client.client.status().state).toBe('replacedHost');
    peer = c;
    const newStore = createMemoryHostClientStore();
    client.client.confirmReplacedHost(newStore);
    // The new store belongs to B from the moment it was chosen.
    expect(newStore.read().binding?.hostId).toBe(ids.hostId);
    await nextEvent(client.client, (event) => event.type === 'status' && event.status.state === 'replacedHost');
    expect(client.client.status()).toMatchObject({ state: 'replacedHost', previousHostId: ids.hostId, hostId: 'host-c' });
    expect(c.types()).toEqual(['hello']);
    expect(newStore.read().binding?.hostId).toBe(ids.hostId);
    expect(oldStore.read().binding?.hostId).toBe('host-a');
    client.client.close();
    // A later real B opens its own store and is ready there.
    const later = scriptedHost(() => {});
    const again = makeClient(async () => later.pair.client, { store: newStore });
    again.client.start();
    await expect(again.client.whenReady()).resolves.toMatchObject({ hostId: ids.hostId });
    again.client.close();
  });

  it('refuses to confirm into the old host store', async () => {
    const oldStore = createMemoryHostClientStore();
    seedBinding(oldStore, { hostId: 'host-a', hostName: 'old', epoch: ids.epoch, bootId: 'boot-a', protocol: 1 });
    const host = scriptedHost(() => {});
    const c = makeClient(async () => host.pair.client, { store: oldStore });
    c.client.start();
    await nextEvent(c.client, (event) => event.type === 'status' && event.status.state === 'replacedHost');
    expect(() => c.client.confirmReplacedHost(oldStore)).toThrow(/separate store/);
    expect(c.client.status().state).toBe('replacedHost');
  });
});

// ---------------------------------------------------------------------------
// C9: every loop has a bound
// ---------------------------------------------------------------------------

describe('bounds', () => {
  it('gives a connect attempt a deadline', async () => {
    const timers = manualTimers();
    let connects = 0;
    const host = scriptedHost(() => {});
    const c = makeClient(() => {
      connects += 1;
      return connects === 1 ? new Promise<HostPipe>(() => {}) : Promise.resolve(host.pair.client);
    }, { setTimer: timers.setTimer, clearTimer: timers.clearTimer, random: () => 1 });
    c.client.start();
    await settle();
    expect(connects).toBe(1);
    const deadline = timers.live((ms) => ms === 30_000);
    expect(deadline).toHaveLength(1);
    timers.fire(deadline[0]);
    await settle();
    expect(c.client.status()).toMatchObject({ state: 'connecting', lastFailure: { code: 'connectTimeout' } });
    const reconnect = timers.live((ms) => ms > 0 && ms < 30_000);
    expect(reconnect).toHaveLength(1);
    timers.fire(reconnect[0]);
    await c.client.whenReady();
    expect(connects).toBe(2);
  });

  it('keeps the reconnect budget until recovery succeeds, then resets it', async () => {
    const timers = manualTimers();
    let clock = 0;
    let connects = 0;
    let healthy = false;
    const c = makeClient(async () => {
      connects += 1;
      if (connects > 300) return new Promise<HostPipe>(() => {});
      const host = scriptedHost((frame, pipe) => {
        if (frame.type !== 'open') return;
        // Answers hello, then fails the first recovery request.
        if (!healthy) { pipe.close({ code: 'closed' }); return; }
        pipe.send(page((frame as { reqId: string }).reqId, 's1', [row(1)]));
      });
      return host.pair.client;
    }, { setTimer: timers.setTimer, clearTimer: timers.clearTimer, now: () => clock, random: () => 1 });
    c.client.openSession('s1');
    c.client.start();
    for (let i = 0; i < 60 && c.client.status().state !== 'unreachable'; i++) {
      await settle();
      // Reconnect steps run 1 s to 60 s; 30 s timers are request and connect deadlines.
      const next = timers.live((ms) => ms > 0 && ms !== 30_000)[0];
      if (!next) continue;
      clock += next.ms;
      timers.fire(next);
    }
    expect(c.client.status()).toMatchObject({ state: 'unreachable' });
    expect(clock).toBeGreaterThanOrEqual(30 * 60_000);

    // A route that recovers fully resets the budget: the next drop reconnects at once.
    healthy = true;
    c.client.retry();
    await c.client.whenReady();
    await settle();
    expect(c.client.range('s1')?.rows.map((r) => r.seq)).toEqual([1]);
    const before = connects;
    const recovered = nextEvent(c.client, (event) => event.type === 'status' && event.status.state === 'ready');
    // Break the healthy pipe: a request whose reply never comes times out.
    c.client.request({ type: 'listSessions' }).catch(() => {});
    const timeout = timers.live((ms) => ms === 30_000);
    expect(timeout).toHaveLength(1);
    timers.fire(timeout[0]);
    // Only a 0 ms timer fires by itself: the schedule restarted from its first step.
    await recovered;
    expect(connects).toBe(before + 1);
  });

  it('bounds a catch-up against a producer that never lets it reach the head', async () => {
    let pulls = 0;
    const host = scriptedHost((frame, pipe) => {
      const reqId = (frame as { reqId?: string }).reqId!;
      if (frame.type === 'open') { pipe.send(page(reqId, 's1', [row(1)], { hasNewer: true, headSeq: 6 })); return; }
      if (frame.type !== 'pull' || pulls >= 300) return;
      pulls += 1;
      const cursor = (frame as { cursor: number }).cursor;
      pipe.send(page(reqId, 's1', [row(cursor + 1)], { prevSeq: cursor, hasNewer: true, headSeq: cursor + 5 }));
    });
    const c = makeClient(async () => host.pair.client);
    const paused = nextEvent(c.client, (event) => event.type === 'paused');
    c.client.openSession('s1');
    c.client.start();
    await expect(paused).resolves.toMatchObject({ sessionId: 's1', reason: 'catchUp' });
    await settle();
    expect(pulls).toBeLessThan(30);
    expect(host.types()).toContain('close');
  });
});

// ---------------------------------------------------------------------------
// Retry and nudge: an attempt now, not after the scheduled wait
// ---------------------------------------------------------------------------

describe('retry and nudge act at once', () => {
  const failure = (transient: boolean) => new HostRouteError({ code: transient ? 'cannotConnect' : 'authRefused', message: 'nope', action: 'Check it.', transient });

  /** A route whose connects fail (transient or not) until `heal()`; then a scripted host answers. */
  function failingRoute(transient = true) {
    const timers = manualTimers();
    let healthy = false;
    let connects = 0;
    let host = scriptedHost(() => {});
    const c = makeClient(() => {
      connects += 1;
      if (!healthy) return Promise.reject(failure(transient));
      host = scriptedHost(() => {});
      return Promise.resolve(host.pair.client);
    }, { setTimer: timers.setTimer, clearTimer: timers.clearTimer, random: () => 1 });
    return { ...c, timers, connects: () => connects, heal: () => { healthy = true; }, host: () => host };
  }

  /** Reconnect waits (not the 30 s connect and request deadlines). */
  const waits = (timers: ReturnType<typeof manualTimers>) => timers.live((ms) => ms > 0 && ms !== 30_000);

  it('Retry while waiting out a reconnect delay starts an attempt now, and says it is waiting while it waits', async () => {
    const c = failingRoute();
    c.client.start();
    await settle();
    // The first attempt failed; the next one waits a full delay.
    expect(c.connects()).toBe(1);
    expect(waits(c.timers)).toHaveLength(1);
    expect(c.client.status()).toMatchObject({ state: 'connecting', waiting: true, lastFailure: { code: 'cannotConnect' } });
    c.heal();
    c.client.retry();
    await settle();
    // No timer was fired by the test: the attempt ran because of Retry.
    expect(c.connects()).toBe(2);
    expect(c.client.status().state).toBe('ready');
    expect(waits(c.timers)).toHaveLength(0);
  });

  it('Retry during an attempt in flight changes nothing', async () => {
    const timers = manualTimers();
    let connects = 0;
    const c = makeClient(() => { connects += 1; return new Promise<HostPipe>(() => {}); }, { setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    c.client.start();
    await settle();
    expect(connects).toBe(1);
    const status = c.client.status();
    expect(status).toMatchObject({ state: 'connecting' });
    expect('waiting' in status && status.waiting).toBeFalsy();
    c.client.retry();
    await settle();
    expect(connects).toBe(1);
  });

  it('nudge while waiting attempts now; nudge after giving up restarts; nudge after a failure that needs the person does nothing', async () => {
    const waiting = failingRoute();
    waiting.client.start();
    await settle();
    waiting.heal();
    waiting.client.nudge();
    await settle();
    expect(waiting.connects()).toBe(2);
    expect(waiting.client.status().state).toBe('ready');

    // Gave up: the 30 minute budget ran out on transient failures.
    const timers = manualTimers();
    let clock = 0;
    let connects = 0;
    let healthy = false;
    const host = scriptedHost(() => {});
    const gaveUp = makeClient(() => { connects += 1; return healthy ? Promise.resolve(host.pair.client) : Promise.reject(failure(true)); }, { setTimer: timers.setTimer, clearTimer: timers.clearTimer, now: () => clock, random: () => 1 });
    gaveUp.client.start();
    for (let i = 0; i < 200 && gaveUp.client.status().state !== 'unreachable'; i++) {
      await settle(1);
      const next = waits(timers)[0];
      if (!next) continue;
      clock += next.ms;
      timers.fire(next);
    }
    expect(gaveUp.client.status()).toMatchObject({ state: 'unreachable', lastFailure: { transient: true } });
    healthy = true;
    gaveUp.client.nudge();
    await gaveUp.client.whenReady();

    // Stopped until the person acts: a nudge is not the person.
    const stopped = failingRoute(false);
    stopped.client.start();
    await settle();
    expect(stopped.client.status()).toMatchObject({ state: 'unreachable', lastFailure: { code: 'authRefused' } });
    stopped.heal();
    stopped.client.nudge();
    await settle();
    expect(stopped.connects()).toBe(1);
    expect(stopped.client.status().state).toBe('unreachable');
  });

  it('nudge on a ready connection asks the host once, and a host that does not answer in time is a dropped connection', async () => {
    const c = failingRoute();
    c.heal();
    c.client.start();
    await c.client.whenReady();
    await settle();
    const host = c.host();
    c.client.nudge();
    // One probe at a time.
    c.client.nudge();
    await settle();
    expect(host.types().filter((type) => type === 'listProjects')).toHaveLength(1);
    const probeDeadline = c.timers.live((ms) => ms === 10_000);
    expect(probeDeadline).toHaveLength(1);
    c.timers.fire(probeDeadline[0]);
    expect(c.client.status()).toMatchObject({ state: 'connecting', lastFailure: { code: 'connectionDropped' } });
  });

  it('nudge on a ready connection whose host answers leaves it ready', async () => {
    const timers = manualTimers();
    const host = scriptedHost((frame, pipe) => {
      if (frame.type === 'listProjects') pipe.send({ type: 'reply', reqId: (frame as { reqId: string }).reqId, ok: true, result: { projects: [] } } as HostFrame);
    });
    const c = makeClient(() => Promise.resolve(host.pair.client), { setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    c.client.start();
    await c.client.whenReady();
    c.client.nudge();
    await settle();
    expect(host.types()).toContain('listProjects');
    expect(c.client.status().state).toBe('ready');
    // The probe's deadline went with its reply; a second nudge may probe again.
    expect(timers.live((ms) => ms === 10_000)).toHaveLength(0);
    c.client.nudge();
    await settle();
    expect(host.types().filter((type) => type === 'listProjects')).toHaveLength(2);
  });

  /** A ready client on a clock the test advances, with a probe out that the host has not answered. */
  async function probing() {
    let clock = 1_000_000;
    const timers = manualTimers();
    let answer: (() => void) | null = null;
    const host = scriptedHost((frame, pipe) => {
      if (frame.type === 'listProjects') answer = () => pipe.send({ type: 'reply', reqId: (frame as { reqId: string }).reqId, ok: true, result: { projects: [] } } as HostFrame);
    });
    const c = makeClient(() => Promise.resolve(host.pair.client), { setTimer: timers.setTimer, clearTimer: timers.clearTimer, now: () => clock });
    c.client.start();
    await c.client.whenReady();
    const before = new Set(timers.timers);
    c.client.nudge();
    await vi.waitFor(() => expect(answer).not.toBeNull());
    /** The probe's deadline as it is armed now: the only live timer made since the nudge. */
    const deadline = () => timers.live(() => true).filter((timer) => !before.has(timer));
    let due = clock + deadline()[0].ms;
    return {
      ...c,
      host,
      answer: () => answer!(),
      deadline,
      /** Any frame counts, here one for a session this client does not have open. */
      frame: async () => { host.pair.host.send(live('s9', [row(1)], 0)); await settle(); },
      /** Let `ms` pass, firing the probe's deadline when it comes due. */
      advance: async (ms: number) => {
        const until = clock + ms;
        for (let armed = deadline()[0]; armed && due <= until; armed = deadline()[0]) {
          clock = due;
          timers.fire(armed);
          await settle();
          const next = deadline()[0];
          if (next) due = clock + next.ms;
        }
        clock = until;
      },
    };
  }

  it('a probe whose reply is slow keeps a connection that frames still arrive on', async () => {
    const p = await probing();
    for (let second = 3; second <= 15; second += 3) { await p.advance(3_000); await p.frame(); }
    expect(p.client.status().state).toBe('ready');
    p.answer();
    await settle();
    expect(p.deadline()).toEqual([]);
    expect(p.client.status().state).toBe('ready');
    p.client.close();
  });

  it('a probe closes the connection 10 seconds after the last frame, not after the probe was sent', async () => {
    const p = await probing();
    await p.advance(8_000);
    await p.frame();
    await p.advance(9_999);
    expect(p.client.status().state).toBe('ready');
    await p.advance(1);
    expect(p.client.status()).toMatchObject({ state: 'connecting', lastFailure: { code: 'connectionDropped' } });
    p.client.close();
  });

  it('a probe that is never answered closes the connection after 30 seconds whatever else arrives', async () => {
    const p = await probing();
    for (let second = 1; second < 30; second++) { await p.advance(1_000); await p.frame(); }
    expect(p.client.status().state).toBe('ready');
    await p.advance(1_000);
    expect(p.client.status()).toMatchObject({ state: 'connecting', lastFailure: { code: 'connectionDropped', message: 'No reply to listProjects within 30000 ms.' } });
    p.client.close();
  });
});

// ---------------------------------------------------------------------------
// Readiness does not survive the connection
// ---------------------------------------------------------------------------

describe('readiness ends with the connection, whoever closes it', () => {
  /** A ready client on a host that never answers prompts; reconnects get a pipe that never opens. */
  async function readyWithSilentHost() {
    const timers = manualTimers();
    const host = scriptedHost(() => {});
    let connects = 0;
    const c = makeClient(() => {
      connects += 1;
      return connects === 1 ? Promise.resolve(host.pair.client) : new Promise<HostPipe>(() => {});
    }, { setTimer: timers.setTimer, clearTimer: timers.clearTimer, random: () => 1 });
    c.client.start();
    await c.client.whenReady();
    await settle();
    expect(c.client.status().state).toBe('ready');
    return { ...c, timers, host };
  }

  it('a request that times out on an open pipe leaves ready in that same transition, and says so before anything else', async () => {
    const c = await readyWithSilentHost();
    void c.client.submitPrompt({ sessionId: 's1', text: 'hi', promptId: 'p1' }).catch(() => {});
    await settle();
    const deadline = c.timers.live((ms) => ms === 30_000);
    expect(deadline).toHaveLength(1);
    const before = c.events.length;
    c.timers.fire(deadline[0]);
    // Synchronously, before any later turn (the reconnect's first step is a 0 ms timer).
    expect(c.client.status()).toMatchObject({ state: 'connecting', lastFailure: { code: 'connectionDropped', message: 'No reply to submitPrompt within 30000 ms.', transient: true } });
    const after = c.events.slice(before);
    expect(after[0]).toMatchObject({ type: 'status', status: { state: 'connecting' } });
    expect(after.filter((e) => e.type === 'status' && e.status.state === 'ready')).toEqual([]);
  });

  it('a close with no failure leaves ready as the close is delivered, and says so before anything else', async () => {
    const c = await readyWithSilentHost();
    void c.client.submitPrompt({ sessionId: 's1', text: 'hi', promptId: 'p1' }).catch(() => {});
    await settle();
    const before = c.events.length;
    c.host.pair.host.close({ code: 'closed' });
    // The memory pipe delivers the far side's close on a microtask; the reconnect's 0 ms timer is a macrotask.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(c.client.status()).toMatchObject({ state: 'connecting', lastFailure: { code: 'connectionDropped', transient: true } });
    const after = c.events.slice(before);
    expect(after.length).toBeGreaterThan(0);
    expect(after[0]).toMatchObject({ type: 'status', status: { state: 'connecting' } });
  });
});

describe('one status per change of the connection', () => {
  it('says a drop once, with the wait and the next attempt number, and each attempt once when it starts and once when it fails', async () => {
    const timers = manualTimers();
    const host = scriptedHost(() => {});
    let connects = 0;
    const refused = new HostRouteError({ code: 'cannotConnect', message: 'nope', action: 'Check it.', transient: true });
    const c = makeClient(() => {
      connects += 1;
      return connects === 1 ? Promise.resolve(host.pair.client) : Promise.reject(refused);
    }, { setTimer: timers.setTimer, clearTimer: timers.clearTimer, random: () => 1 });
    c.client.start();
    await c.client.whenReady();
    await settle();
    const statuses = () => c.events.flatMap((event) => (event.type === 'status' ? [event.status] : []));
    const before = statuses().length;
    host.pair.host.close({ code: 'closed' });
    await vi.waitFor(() => expect(connects).toBe(2));
    await settle();
    const dropped = expect.objectContaining({ code: 'connectionDropped' });
    const cannot = expect.objectContaining({ code: 'cannotConnect' });
    expect(statuses().slice(before)).toEqual([
      { state: 'connecting', attempt: 1, waiting: true, lastFailure: dropped },
      { state: 'connecting', attempt: 1, lastFailure: dropped },
      { state: 'connecting', attempt: 2, waiting: true, lastFailure: cannot },
    ]);
    c.client.close();
  });
});

// ---------------------------------------------------------------------------
// C10: framing failures reach the person
// ---------------------------------------------------------------------------

describe('framing failures', () => {
  it('ends retries with the update diagnostic when the host framing is newer', async () => {
    const timers = manualTimers();
    const bytes = byteHost(() => {}, hostFramingMarker(9));
    const c = makeClient(() => bytes.connect(), { setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    c.client.start();
    await settle();
    expect(c.client.status()).toEqual({ state: 'incompatible', action: 'updateClient', message: 'The host uses a newer connection format. Update Nimbalyst.' });
    expect(timers.live((ms) => ms > 0 && ms < 30_000)).toEqual([]);
    await settle();
    expect(bytes.connects()).toBe(1);
  });

  it('ends retries with the update diagnostic when the real host refuses its protocol range', async () => {
    const timers = manualTimers();
    // The production responder refuses hello and closes the pipe right behind the refusal.
    const host = realHost(fakeBackend());
    const c = makeClient(host.connect, { protocol: { min: 2, max: 2 }, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    const ready = c.client.whenReady();
    ready.catch(() => {});
    c.client.start();
    await settle();
    expect(c.client.status()).toEqual({ state: 'incompatible', action: 'updateHost', message: 'Update the host on lab.' });
    await expect(ready).rejects.toMatchObject({ name: 'HostRequestError', error: { code: 'protocolUnsupported', action: 'updateHost' } });
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'x' })).rejects.toMatchObject({ name: 'HostConnectionLostError', reason: { code: 'protocolUnsupported' } });
    expect(c.store.read().outbox).toEqual([]);
    expect(timers.live((ms) => ms > 0 && ms < 30_000)).toEqual([]);
    expect(host.fromClients).toEqual(['hello']);
    host.responder.close();
  });

  it('keeps the no-marker diagnostic while it retries', async () => {
    const timers = manualTimers();
    const bytes = byteHost(() => {}, 'bash: nimbalyst: command not found\n');
    const c = makeClient(() => {
      const opening = bytes.connect({ routeName: 'ssh devbox' });
      bytes.end();
      return opening;
    }, { setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    c.client.start();
    await settle();
    expect(c.client.status()).toMatchObject({
      state: 'connecting',
      lastFailure: { code: 'noMarker', message: expect.stringContaining('ssh devbox did not answer as a Nimbalyst host'), firstBytes: expect.stringContaining('command not found') },
    });
    expect(timers.live((ms) => ms > 0 && ms < 30_000)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Follow-up 1
// ---------------------------------------------------------------------------

describe('follow-up 1', () => {
  it('lets an old repair clear only its own marker after a reconnect', async () => {
    // Reconnect steps run synchronously (request and connect deadlines, 30 s and
    // 60 s, never fire), so the next connection starts as early as the client
    // allows after the old one closes.
    const setTimer = (cb: () => void, ms: number) => { if (ms !== 30_000 && ms !== 60_000) { cb(); return null; } return { cb, ms }; };
    const pullsOnSecond: number[] = [];
    let second: HostPipe | null = null;
    let connects = 0;
    const c = makeClient(async () => {
      connects += 1;
      const n = connects;
      const host = scriptedHost((frame, pipe) => {
        const reqId = (frame as { reqId?: string }).reqId!;
        if (frame.type === 'open') { pipe.send(page(reqId, 's1', [row(1)], { hasNewer: true, headSeq: 10 })); return; }
        if (frame.type !== 'pull') return;
        // The first connection dies under its repair; the second holds its pull.
        if (n === 1) { pipe.close({ code: 'closed' }); return; }
        second = pipe;
        pullsOnSecond.push((frame as { cursor: number }).cursor);
      }, { ...ids, bootId: `boot-${n}` });
      return host.pair.client;
    }, { setTimer, clearTimer: () => {} });
    c.client.openSession('s1');
    c.client.start();
    await settle(8);
    expect(connects).toBe(2);
    expect(pullsOnSecond).toEqual([1]);
    // A gap on the second connection while its repair is in flight is folded
    // into that repair, never a second concurrent one.
    second!.send(live('s1', [row(9)], 8));
    await settle();
    expect(pullsOnSecond).toEqual([1]);
  });

  it('gives a waiting submit an outcome when its entry becomes not confirmed', async () => {
    const timers = manualTimers();
    let submits = 0;
    const host = scriptedHost((frame, pipe) => {
      if (frame.type !== 'submitPrompt') return;
      submits += 1;
      pipe.send({ type: 'reply', reqId: (frame as { reqId: string }).reqId, ok: false, error: { code: 'busy', message: 'busy', retry: 'sameId' } });
    });
    const c = makeClient(async () => host.pair.client, { setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    c.client.start();
    await c.client.whenReady();
    let outcome: unknown = 'pending';
    c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p-nc' }).then((value) => { outcome = value; }, (error: unknown) => { outcome = error; });
    for (let i = 0; i < 10; i++) {
      await settle();
      const retry = timers.live((ms) => ms === 1_000)[0];
      if (retry) timers.fire(retry);
    }
    expect(submits).toBe(5);
    expect(outcome).toMatchObject({ name: 'HostOutboxUnconfirmedError', id: 'p-nc', state: 'notConfirmed', message: 'Not confirmed by lab.' });
    // The entry stays for Send again.
    expect(c.store.read().outbox).toEqual([expect.objectContaining({ id: 'p-nc', state: 'notConfirmed' })]);
  });

  it('gives a waiting answer a not-confirmed outcome', async () => {
    const timers = manualTimers();
    const host = scriptedHost((frame, pipe) => {
      if (frame.type !== 'answerDecision') return;
      pipe.send({ type: 'reply', reqId: (frame as { reqId: string }).reqId, ok: false, error: { code: 'busy', message: 'busy', retry: 'sameId' } });
    });
    const c = makeClient(async () => host.pair.client, { setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    c.client.start();
    await c.client.whenReady();
    let outcome: unknown = 'pending';
    void c.client.answerDecision({ sessionId: 's1', decisionId: 'd1', answerId: 'a1', answer: { kind: 'decline' } as never }).then((value) => { outcome = value; });
    for (let i = 0; i < 10; i++) {
      await settle();
      const retry = timers.live((ms) => ms === 1_000)[0];
      if (retry) timers.fire(retry);
    }
    expect(outcome).toEqual({ decisionId: 'd1', answerId: 'a1', outcome: 'notConfirmed', message: 'Not confirmed by lab.' });
  });

  it('gives a waiting submit an outcome when a restarted host has no record of it', async () => {
    const timers = manualTimers();
    let connects = 0;
    const c = makeClient(async () => {
      connects += 1;
      const n = connects;
      const host = scriptedHost((frame, pipe) => {
        const reqId = (frame as { reqId?: string }).reqId!;
        // The first boot takes the submit and dies before answering.
        if (frame.type === 'submitPrompt' && n === 1) { pipe.close({ code: 'closed' }); return; }
        if (frame.type === 'getOperationStatus') {
          pipe.send({ type: 'reply', reqId, ok: true, result: { results: [{ op: 'submitPrompt', sessionId: 's1', promptId: 'p-lost', recorded: false }] } });
        }
      }, { ...ids, bootId: `boot-${n}` });
      return host.pair.client;
    }, { setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    c.client.start();
    await c.client.whenReady();
    const submitted = c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p-lost' });
    let settled = false;
    submitted.then(() => { settled = true; }, () => { settled = true; });
    // The connection recovered fully, so the reconnect after the drop is the
    // immediate first step.
    await settle(8);
    expect(connects).toBe(2);
    expect(settled).toBe(true);
    await expect(submitted).rejects.toMatchObject({
      name: 'HostOutboxUnconfirmedError', id: 'p-lost', state: 'needsUser', message: 'lab has no record of this. It restarted before confirming it.',
    });
    expect(c.store.read().outbox).toEqual([expect.objectContaining({ id: 'p-lost', state: 'needsUser' })]);
  });

  it('sends the state as its own frame right after a page it does not fit beside, before any live frame', async () => {
    const rows: TranscriptRow[] = Array.from({ length: 8 }, (_, i) => ({ ...row(i + 1), content: 'a'.repeat(40_000) }));
    const timers = manualTimers();
    const commits = new Set<(sessionId: string) => void>();
    const big: HostDecisionRecord = { decisionId: 'toolu_big', kind: 'askUserQuestion', title: 'Big', promptId: 'p-1', state: 'open', openedAt: 5, bodyBytes: 400_000, request: { note: 'b'.repeat(400_000) } };
    const backend = fakeBackend({
      decisionKinds: ['askUserQuestion'],
      transcript: {
        headSeq: () => rows.at(-1)!.seq,
        readAfter: (_s, after, limit) => rows.filter((r) => r.seq > after).slice(0, limit),
        readBefore: (_s, before, limit) => rows.filter((r) => r.seq < before).slice(-limit),
        hasRow: (_s, seq, createdAt) => rows.some((r) => r.seq === seq && r.createdAt === createdAt),
      },
      listDecisions: () => [big],
      onTranscriptCommitted: (cb) => { commits.add(cb); return () => commits.delete(cb); },
    });
    const responder = createHostResponder({ backend, bootId: ids.bootId, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    const toClient: HostFrame[] = [];
    const c = makeClient(async () => {
      const pair = createMemoryPipePair();
      pair.client.onFrame((frame) => toClient.push(frame));
      responder.attach(pair.host);
      return pair.client;
    }, { renders: { decisionKinds: ['askUserQuestion'] } });
    c.client.start();
    await c.client.whenReady();
    const before = toClient.length;
    c.client.openSession('s1');
    await settle();
    // A row commits; the live tick runs only when the test fires it.
    rows.push({ ...row(9), content: 'live' });
    for (const cb of commits) cb('s1');
    for (const tick of timers.live((ms) => ms === 300)) timers.fire(tick);
    await settle();
    const after = toClient.slice(before);
    expect(after.map((frame) => frame.type)).toEqual(['page', 'sessionState', 'live']);
    expect(after[0]).not.toHaveProperty('state');
    expect((after[0] as HostPageFrame).messages).toHaveLength(8);
    const shown = c.events.filter((event) => event.type === 'sessionState');
    expect(shown).toEqual([expect.objectContaining({ state: expect.objectContaining({ decisions: [expect.objectContaining({ decisionId: 'toolu_big' })] }) })]);
    expect(c.client.range('s1')?.rows.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    c.client.close();
    responder.close();
  });
});

describe('a decision row and the state about it', () => {
  /** The production responder on manual timers, with s1 open on `clients` pipes; `commit` and `change` are what a backend raises. */
  async function openHost(clients = 1) {
    const rows: TranscriptRow[] = [row(1)];
    let decisions: HostDecisionRecord[] = [];
    const committed = new Set<(sessionId: string) => void>();
    const changed = new Set<(sessionId: string) => void>();
    const timers = manualTimers();
    const responder = createHostResponder({
      bootId: ids.bootId, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
      backend: fakeBackend({
        decisionKinds: ['askUserQuestion'],
        transcript: {
          headSeq: () => rows.at(-1)!.seq,
          readAfter: (_s, after, limit) => rows.filter((r) => r.seq > after).slice(0, limit),
          readBefore: (_s, before, limit) => rows.filter((r) => r.seq < before).slice(-limit),
          hasRow: () => false,
        },
        listDecisions: () => decisions,
        onTranscriptCommitted: (cb) => { committed.add(cb); return () => committed.delete(cb); },
        onSessionStateChanged: (cb) => { changed.add(cb); return () => changed.delete(cb); },
      }),
    });
    const frames: HostFrame[][] = [];
    const pipes: HostPipe[] = [];
    for (let i = 0; i < clients; i++) {
      const pair = createMemoryPipePair();
      const got: HostFrame[] = [];
      pair.client.onFrame((frame) => got.push(frame));
      responder.attach(pair.host);
      pair.client.send({ type: 'hello', reqId: 'h', protocol: { min: 1, max: 1 }, client: { name: 't', version: '0', instanceId: `${i}` } } as unknown as HostFrame);
      pair.client.send({ type: 'open', reqId: 'o', sessionId: 's1' } as unknown as HostFrame);
      frames.push(got);
      pipes.push(pair.client);
    }
    await settle();
    // The tick an open always arms has nothing to send.
    for (const timer of timers.live((ms) => ms === 300)) timers.fire(timer);
    await settle();
    for (const got of frames) got.length = 0;
    const live = (ms: number) => timers.live((each) => each === ms);
    return {
      frames, pipes, timers, live, responder,
      commit: (count = 1, content = 'x') => { for (let i = 0; i < count; i++) rows.push({ ...row(rows.length + 1), content }); for (const cb of committed) cb('s1'); },
      change: (next: string[]) => {
        decisions = next.map((decisionId) => ({ decisionId, kind: 'askUserQuestion', title: 'DB', promptId: 'p-1', state: 'open', openedAt: 5, bodyBytes: 10 }));
        for (const cb of changed) cb('s1');
      },
      /** Each frame as its kind and what it carries: the newest row, or the open decisions. */
      told: (n = 0) => frames[n].map((frame) => (frame.type === 'live' ? `live ${(frame as HostLiveFrame).messages.at(-1)!.seq}`
        : frame.type === 'sessionState' ? `state ${(frame as { state: HostSessionState }).state.decisions.map((d) => d.decisionId).join() || '-'}` : frame.type)),
    };
  }

  it('goes out as the row and then the state, with no timer between them, whichever timer comes due first', async () => {
    for (const first of [250, 300]) {
      const h = await openHost();
      h.commit();
      h.change(['q1']);
      expect([h.live(250).length, h.live(300).length]).toEqual([1, 1]);
      h.timers.fire(h.live(first)[0]);
      await settle();
      expect(h.told()).toEqual(['live 2', 'state q1']);
      // Nothing is left to say, whatever still comes due.
      for (const timer of h.timers.live(() => true)) h.timers.fire(timer);
      await settle();
      expect(h.told()).toEqual(['live 2', 'state q1']);
      // And the next change is on its own timers again: here the decision closing with its result row.
      h.commit();
      h.change([]);
      h.timers.fire(h.live(first)[0]);
      await settle();
      expect(h.told().slice(2)).toEqual(['live 3', 'state -']);
      h.responder.close();
    }
  });

  it('holds for every client that has the session open', async () => {
    const h = await openHost(2);
    h.commit();
    h.change(['q1']);
    h.timers.fire(h.live(250)[0]);
    await settle();
    expect([h.told(0), h.told(1)]).toEqual([['live 2', 'state q1'], ['live 2', 'state q1']]);
    h.responder.close();
  });

  it('holds when the rows before the change fill more than one frame, from either timer', async () => {
    for (const first of [250, 300]) {
      const h = await openHost();
      h.commit(150);
      h.change(['q1']);
      h.timers.fire(h.live(first)[0]);
      for (const timer of h.live(250)) h.timers.fire(timer);
      await settle();
      expect(h.told()).toEqual(['live 101', 'live 151', 'state q1']);
      h.responder.close();
    }
  });

  it('holds for the reply to getSessionState', async () => {
    const h = await openHost();
    h.commit();
    h.change([]);
    h.pipes[0].send({ type: 'getSessionState', reqId: 'g', sessionId: 's1' } as unknown as HostFrame);
    await settle();
    expect(h.told()).toEqual(['live 2', 'reply']);
    h.responder.close();
  });
});

// ---------------------------------------------------------------------------
// Fix round 2: work owned by a connection or an open session ends with it
// ---------------------------------------------------------------------------

/** One scripted host per connection, same boot unless told otherwise. */
function hostPerConnection(respond: (frame: HostFrame, pipe: HostPipe, n: number) => void, bootFor: (n: number) => string = () => ids.bootId) {
  const pipes: HostPipe[] = [];
  const received: HostFrame[][] = [];
  let connects = 0;
  return {
    pipes,
    received,
    connects: () => connects,
    connect: async () => {
      connects += 1;
      const n = connects;
      const host = scriptedHost((frame, pipe) => respond(frame, pipe, n), { ...ids, bootId: bootFor(n) });
      pipes.push(host.pair.host);
      received.push(host.received);
      return host.pair.client;
    },
  };
}

const busyReply = (reqId: string): HostFrame => ({ type: 'reply', reqId, ok: false, error: { code: 'busy', message: 'busy', retry: 'sameId' } });

describe('fix round 2', () => {
  it('C14: sends a prompt again on the next same-boot connection after a disconnect during its busy wait', async () => {
    const timers = manualTimers();
    const hosts = hostPerConnection((frame, pipe, n) => {
      if (frame.type !== 'submitPrompt') return;
      const { reqId, promptId } = frame as unknown as { reqId: string; promptId: string };
      pipe.send(n === 1 ? busyReply(reqId) : { type: 'reply', reqId, ok: true, result: { promptId, status: 'queued', duplicate: false } });
    });
    const c = makeClient(hosts.connect, { setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    c.client.start();
    await c.client.whenReady();
    const submitted = c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p-b' });
    await settle();
    expect(timers.live((ms) => ms === 1_000)).toHaveLength(1);
    hosts.pipes[0].close({ code: 'closed' });
    await settle(8);
    expect(hosts.connects()).toBe(2);
    await expect(submitted).resolves.toEqual({ promptId: 'p-b', status: 'queued', duplicate: false });
    expect(hosts.received[1].filter((frame) => frame.type === 'submitPrompt')).toHaveLength(1);
    expect(c.store.read().outbox).toEqual([]);
    // The first connection's retry timer is gone with it.
    expect(timers.live((ms) => ms === 1_000)).toEqual([]);
  });

  it('C14: sends an answer again on the next same-boot connection after a disconnect during its busy wait', async () => {
    const timers = manualTimers();
    const hosts = hostPerConnection((frame, pipe, n) => {
      if (frame.type !== 'answerDecision') return;
      const { reqId, decisionId, answerId } = frame as unknown as { reqId: string; decisionId: string; answerId: string };
      pipe.send(n === 1 ? busyReply(reqId) : { type: 'reply', reqId, ok: true, result: { decisionId, answerId, outcome: 'applied', state: 'answered', duplicate: false } });
    });
    const c = makeClient(hosts.connect, { setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    c.client.start();
    await c.client.whenReady();
    const answered = c.client.answerDecision({ sessionId: 's1', decisionId: 'd1', answerId: 'a1', answer: { kind: 'decline' } as never });
    await settle();
    hosts.pipes[0].close({ code: 'closed' });
    await settle(8);
    expect(hosts.connects()).toBe(2);
    await expect(answered).resolves.toEqual({ decisionId: 'd1', answerId: 'a1', outcome: 'applied', state: 'answered', duplicate: false });
    expect(hosts.received[1].filter((frame) => frame.type === 'answerDecision')).toHaveLength(1);
    expect(c.store.read().outbox).toEqual([]);
  });

  it('C17: retries a failed status read after a restart, then shows the entry as unchecked, never resending it', async () => {
    const timers = manualTimers();
    let answering = false;
    const hosts = hostPerConnection((frame, pipe) => {
      const reqId = (frame as { reqId?: string }).reqId!;
      if (frame.type !== 'getOperationStatus') return;
      pipe.send(answering
        ? { type: 'reply', reqId, ok: true, result: { results: [{ op: 'submitPrompt', sessionId: 's1', promptId: 'p1', recorded: true, status: 'completed' }] } }
        : busyReply(reqId));
    });
    const store = createMemoryHostClientStore();
    seedBinding(store, { hostId: ids.hostId, hostName: 'lab', epoch: ids.epoch, bootId: 'boot-0', protocol: 1 });
    seedEntry(store, outboxEntry(1, 'boot-0'));
    const c = makeClient(hosts.connect, { store, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    c.client.start();
    for (let i = 0; i < 8; i++) {
      await settle();
      const wait = timers.live((ms) => ms === 1_000)[0];
      if (wait) timers.fire(wait);
    }
    const sent = () => hosts.received[0].map((frame) => frame.type);
    expect(sent().filter((type) => type === 'getOperationStatus')).toHaveLength(3);
    expect(sent()).not.toContain('submitPrompt');
    expect(store.read().outbox).toEqual([expect.objectContaining({ id: 'p1', state: 'notConfirmed', message: 'Could not check with lab whether this arrived before it restarted.' })]);
    expect(c.events).toContainEqual(expect.objectContaining({ type: 'outboxNeedsUser', entry: expect.objectContaining({ id: 'p1' }) }));

    // Check status is the one action: once the host answers, the stored outcome is adopted.
    answering = true;
    await expect(c.client.checkStatus('p1')).resolves.toEqual({ promptId: 'p1', status: 'completed', duplicate: true });
    expect(store.read().outbox).toEqual([]);
    expect(sent()).not.toContain('submitPrompt');
  });

  it('C18: closing a session during a catch-up pull ends the repair and drops the late page', async () => {
    let held: { reqId: string; cursor: number; pipe: HostPipe } | null = null;
    const host = scriptedHost((frame, pipe) => {
      const reqId = (frame as { reqId?: string }).reqId!;
      if (frame.type === 'open') { pipe.send(page(reqId, 's1', [row(1)], { hasNewer: true, headSeq: 10 })); return; }
      if (frame.type === 'pull') held = { reqId, cursor: (frame as { cursor: number }).cursor, pipe };
    });
    const c = makeClient(async () => host.pair.client);
    c.client.openSession('s1');
    c.client.start();
    await c.client.whenReady();
    await settle();
    expect(host.types()).toEqual(['hello', 'open', 'pull']);
    c.client.closeSession('s1');
    const eventsAtClose = c.events.length;
    held!.pipe.send(page(held!.reqId, 's1', [row(2)], { prevSeq: 1, hasNewer: true, headSeq: 10 }));
    await settle();
    expect(host.types()).toEqual(['hello', 'open', 'pull', 'close']);
    expect(c.client.range('s1')?.rows.map((r) => r.seq)).toEqual([1]);
    expect(c.events.slice(eventsAtClose).filter((event) => event.type === 'transcript')).toEqual([]);
  });

  it('C18: an evicted session stops its catch-up repair', async () => {
    let held: { reqId: string; pipe: HostPipe } | null = null;
    const host = scriptedHost((frame, pipe) => {
      const reqId = (frame as { reqId?: string }).reqId!;
      if (frame.type === 'open') { pipe.send(page(reqId, 's1', [row(1)], { hasNewer: true, headSeq: 10 })); return; }
      if (frame.type === 'pull') held = { reqId, pipe };
    });
    const c = makeClient(async () => host.pair.client);
    c.client.openSession('s1');
    c.client.start();
    await c.client.whenReady();
    await settle();
    held!.pipe.send({ type: 'paused', sessionId: 's1' });
    held!.pipe.send(page(held!.reqId, 's1', [row(2)], { prevSeq: 1, hasNewer: true, headSeq: 10 }));
    await settle();
    expect(host.types().filter((type) => type === 'pull')).toHaveLength(1);
    expect(c.client.range('s1')?.rows.map((r) => r.seq)).toEqual([1]);
  });

  it('settles every waiter when the client is closed, keeping the entries', async () => {
    const host = scriptedHost(() => {});
    const c = makeClient(async () => host.pair.client);
    c.client.start();
    await c.client.whenReady();
    const submitted = c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p-open' });
    await settle();
    c.client.close();
    await expect(submitted).rejects.toMatchObject({ name: 'HostConnectionLostError', reason: { code: 'closed' } });
    expect(c.store.read().outbox).toEqual([expect.objectContaining({ id: 'p-open', state: 'pending' })]);
    await expect(c.client.whenReady()).rejects.toMatchObject({ name: 'HostConnectionLostError' });
  });

  it('settles the old host waiters when a replaced host is confirmed', async () => {
    const oldStore = createMemoryHostClientStore();
    seedBinding(oldStore, { hostId: 'host-a', hostName: 'old', epoch: ids.epoch, bootId: 'boot-a', protocol: 1 });
    const host = scriptedHost(() => {});
    const c = makeClient(async () => host.pair.client, { store: oldStore });
    const submitted = c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p-a' });
    c.client.start();
    await nextEvent(c.client, (event) => event.type === 'status' && event.status.state === 'replacedHost');
    c.client.confirmReplacedHost(createMemoryHostClientStore());
    await expect(submitted).rejects.toMatchObject({ name: 'HostOutboxUnconfirmedError', id: 'p-a', state: 'hostReplaced' });
    expect(oldStore.read().outbox).toEqual([expect.objectContaining({ id: 'p-a', state: 'pending' })]);
  });
});

// ---------------------------------------------------------------------------
// Review follow-up: queue ownership follows the entry, and one commit gate
// ---------------------------------------------------------------------------

describe('review follow-up', () => {
  /** What a promise settled with by now, without waiting on it. */
  function track(promise: Promise<unknown>) {
    const seen: { outcome: { ok: boolean; value: unknown } | 'pending' } = { outcome: 'pending' };
    promise.then((value) => { seen.outcome = { ok: true, value }; }, (value: unknown) => { seen.outcome = { ok: false, value }; });
    return seen;
  }

  /** A host that holds each submit or create until the test releases it. */
  function holdingHost() {
    const held: Array<{ frame: Record<string, any>; pipe: HostPipe }> = [];
    const host = scriptedHost((frame, pipe) => {
      if (frame.type === 'submitPrompt' || frame.type === 'createSession') held.push({ frame: frame as Record<string, any>, pipe });
    });
    const okFor = (frame: Record<string, any>): HostFrame => (frame.type === 'submitPrompt'
      ? { type: 'reply', reqId: frame.reqId, ok: true, result: { promptId: frame.promptId, status: 'queued', duplicate: false } }
      : { type: 'reply', reqId: frame.reqId, ok: true, result: { sessionId: 'S1', created: true } }) as HostFrame;
    return { host, held, release: (i = 0) => { const { frame, pipe } = held.splice(i, 1)[0]; pipe.send(okFor(frame)); } };
  }

  it('C24: a repeated pending submit joins the first and both callers get its outcome', async () => {
    const h = holdingHost();
    const c = makeClient(async () => h.host.pair.client);
    c.client.start();
    await c.client.whenReady();
    const first = track(c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p' }));
    await settle();
    const again = track(c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p' }));
    await settle();
    h.release();
    await settle();
    const outcome = { ok: true, value: { promptId: 'p', status: 'queued', duplicate: false } };
    expect([first.outcome, again.outcome]).toEqual([outcome, outcome]);
    expect(h.host.received.filter((frame) => frame.type === 'submitPrompt')).toHaveLength(1);
    expect(c.store.read().outbox).toEqual([]);
  });

  it('C24: a repeated pending create joins the first and both callers get its outcome', async () => {
    const h = holdingHost();
    const c = makeClient(async () => h.host.pair.client);
    c.client.start();
    await c.client.whenReady();
    const input = { requestId: 'c', projectId: 'prj', provider: 'claude-code' } as never;
    const first = track(c.client.createSession(input));
    await settle();
    const again = track(c.client.createSession(input));
    await settle();
    h.release();
    await settle();
    const outcome = { ok: true, value: { sessionId: 'S1', created: true } };
    expect([first.outcome, again.outcome]).toEqual([outcome, outcome]);
    expect(h.host.received.filter((frame) => frame.type === 'createSession')).toHaveLength(1);
    expect(c.store.read().outbox).toEqual([]);
  });

  it('C24: an id reused for a different submit is refused and the first entry is kept', async () => {
    const h = holdingHost();
    const c = makeClient(async () => h.host.pair.client);
    c.client.start();
    await c.client.whenReady();
    const first = track(c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p' }));
    await settle();
    const other = track(c.client.submitPrompt({ sessionId: 's1', text: 'other', promptId: 'p' }));
    await settle();
    expect(other.outcome).toMatchObject({ ok: false, value: { message: expect.stringMatching(/different request/) } });
    expect(c.store.read().outbox).toEqual([expect.objectContaining({ id: 'p', request: expect.objectContaining({ text: 'x' }) })]);
    h.release();
    await settle();
    expect(first.outcome).toEqual({ ok: true, value: { promptId: 'p', status: 'queued', duplicate: false } });
    expect(c.store.read().outbox).toEqual([]);
  });

  for (const [label, hostBoot] of [['on a later boot', 'b2'], ['on the same boot', 'b1']] as const) {
    it(`C31: an identical answer repeated while it needs the person is not sent, ${label}`, async () => {
      const host = scriptedHost(() => {}, { ...ids, bootId: hostBoot });
      const store = createMemoryHostClientStore();
      seedBinding(store, { hostId: ids.hostId, hostName: 'lab', epoch: ids.epoch, bootId: 'b1', protocol: 1 });
      const entry: OutboxEntry = {
        id: 'a1', op: 'answerDecision', request: { type: 'answerDecision', sessionId: 's1', decisionId: 'd1', answerId: 'a1', answer: { type: 'decline' } },
        sentOnBootId: 'b1', sends: 5, state: 'notConfirmed', message: 'Not confirmed by lab.', createdAt: 1,
      };
      seedEntry(store, entry);
      const c = makeClient(async () => host.pair.client, { store });
      c.client.start();
      await c.client.whenReady();
      const repeated = track(c.client.answerDecision({ sessionId: 's1', decisionId: 'd1', answerId: 'a1', answer: { type: 'decline' } }));
      await settle();
      expect(repeated.outcome).toEqual({ ok: true, value: { decisionId: 'd1', answerId: 'a1', outcome: 'notConfirmed', message: 'Not confirmed by lab.' } });
      expect(host.types()).toEqual(['hello']);
      expect(store.read().outbox).toEqual([entry]);
    });
  }

  it('C31: an identical answer repeated after a restarted host had no record of it gets that outcome, unsent', async () => {
    const host = scriptedHost(() => {}, { ...ids, bootId: 'b2' });
    const store = createMemoryHostClientStore();
    seedBinding(store, { hostId: ids.hostId, hostName: 'lab', epoch: ids.epoch, bootId: 'b1', protocol: 1 });
    const entry: OutboxEntry = {
      id: 'a1', op: 'answerDecision', request: { type: 'answerDecision', sessionId: 's1', decisionId: 'd1', answerId: 'a1', answer: { type: 'decline' } },
      sentOnBootId: 'b1', sends: 1, state: 'needsUser', message: 'lab has no record of this. It restarted before confirming it.', createdAt: 1,
    };
    seedEntry(store, entry);
    const c = makeClient(async () => host.pair.client, { store });
    c.client.start();
    await c.client.whenReady();
    const repeated = track(c.client.answerDecision({ sessionId: 's1', decisionId: 'd1', answerId: 'a1', answer: { type: 'decline' } }));
    await settle();
    expect(repeated.outcome).toEqual({ ok: true, value: { decisionId: 'd1', answerId: 'a1', outcome: 'notRecorded', message: entry.message } });
    expect(host.types()).toEqual(['hello']);
    expect(store.read().outbox).toEqual([entry]);
  });

  it('C25: Send again from an outboxNeedsUser listener at the send bound is sent', async () => {
    const timers = manualTimers();
    let submits = 0;
    const host = scriptedHost((frame, pipe) => {
      if (frame.type !== 'submitPrompt') return;
      submits += 1;
      const { reqId, promptId } = frame as unknown as { reqId: string; promptId: string };
      pipe.send(submits <= 5 ? busyReply(reqId) : { type: 'reply', reqId, ok: true, result: { promptId, status: 'queued', duplicate: false } });
    });
    const c = makeClient(async () => host.pair.client, { setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    let resent: Promise<unknown> | null = null;
    c.client.onEvent((event) => { if (event.type === 'outboxNeedsUser' && !resent) resent = c.client.sendAgain(event.entry.id); });
    c.client.start();
    await c.client.whenReady();
    const submitted = c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p-b' });
    submitted.catch(() => {});
    for (let i = 0; i < 8 && !resent; i++) {
      await settle();
      const retry = timers.live((ms) => ms === 1_000)[0];
      if (retry) timers.fire(retry);
    }
    await expect(submitted).rejects.toMatchObject({ name: 'HostOutboxUnconfirmedError', state: 'notConfirmed' });
    expect(resent).not.toBeNull();
    await settle();
    expect(submits).toBe(6);
    await expect(resent).resolves.toEqual({ promptId: 'p-b', status: 'queued', duplicate: false });
    expect(c.store.read().outbox).toEqual([]);
  });

  it('C26: a Check status reply followed by a push whose listener closes the client changes nothing after close', async () => {
    const host = scriptedHost((frame, pipe) => {
      if (frame.type !== 'getOperationStatus') return;
      const reqId = (frame as { reqId: string }).reqId;
      pipe.send({ type: 'reply', reqId, ok: true, result: { results: [{ op: 'submitPrompt', sessionId: 's1', promptId: 'p1', recorded: true, status: 'completed' }] } });
      pipe.send({ type: 'sessionState', state: state('s1', 1) });
    });
    const store = createMemoryHostClientStore();
    seedBinding(store, { hostId: ids.hostId, hostName: 'lab', epoch: ids.epoch, bootId: ids.bootId, protocol: 1 });
    seedEntry(store, { ...outboxEntry(1, ids.bootId), state: 'notConfirmed', message: 'Not confirmed by lab.' });
    const c = makeClient(async () => host.pair.client, { store });
    c.client.onEvent((event) => { if (event.type === 'sessionState') c.client.close(); });
    c.client.start();
    await c.client.whenReady();
    const checked = c.client.checkStatus('p1');
    await expect(checked).rejects.toMatchObject({ name: 'HostConnectionLostError', reason: { code: 'closed' } });
    await settle();
    const order = c.events.map((event) => (event.type === 'status' ? event.status.state : event.type));
    expect(order.slice(order.indexOf('closed'))).toEqual(['closed']);
    expect(store.read().outbox).toEqual([expect.objectContaining({ id: 'p1', state: 'notConfirmed' })]);
  });
});

// ---------------------------------------------------------------------------
// Desktop store: trimmed ranges, older pages, failing writes
// ---------------------------------------------------------------------------

/** A memory store that keeps only the newest `keep` rows of a range, as the desktop's file store does. */
function trimmingStore(keep: number): MemoryHostClientStore {
  const inner = createMemoryHostClientStore();
  return {
    ...inner,
    setRange: (id, range) => {
      const rows = range.rows.slice(-keep);
      inner.setRange(id, { ...range, rows, tailSeq: rows[0]?.seq ?? range.tailSeq });
    },
  };
}

describe('a store that trims cached rows', () => {
  it('shows the rows the store kept, and keeps the cursor and anchor at the newest row', async () => {
    const opens: Array<{ have?: { headSeq: number } }> = [];
    const hosts = hostPerConnection((frame, pipe) => {
      const { reqId } = frame as unknown as { reqId: string };
      if (frame.type === 'open') {
        opens.push(frame as unknown as { have?: { headSeq: number } });
        pipe.send(opens.length === 1 ? page(reqId, 's1', [row(1), row(2), row(3), row(4), row(5)]) : page(reqId, 's1', [], { headSeq: 6 }));
      }
    });
    const store = trimmingStore(3);
    const c = makeClient(hosts.connect, { store });
    c.client.start();
    await c.client.whenReady();
    c.client.openSession('s1');
    await settle();
    hosts.pipes[0].send(live('s1', [row(6)], 5));
    await settle();
    const shown = c.events.filter((event): event is Extract<HostClientEvent, { type: 'transcript' }> => event.type === 'transcript');
    expect(shown.map((event) => event.range.rows.map((r) => r.seq))).toEqual([[3, 4, 5], [4, 5, 6]]);
    expect(shown.map((event) => event.range.tailSeq)).toEqual([3, 4]);
    expect(store.getRange('s1')).toMatchObject({ cursor: 6, tailSeq: 4, anchor: { seq: 6, createdAt: row(6).createdAt } });
    // A reconnect resumes from the newest row, not from the oldest one kept.
    const reopened = nextEvent(c.client, (event) => event.type === 'transcript' && opens.length === 2);
    hosts.pipes[0].close({ code: 'closed' });
    await reopened;
    expect(opens[1].have?.headSeq).toBe(6);
  });
});

describe('whether the host has rows older than the held range', () => {
  /** Answers the first open with `first` and every later one as anchored (nothing new), unless `later` says otherwise. */
  function openingHost(first: Partial<HostPageFrame>, later?: (reqId: string) => HostFrame) {
    let opens = 0;
    return hostPerConnection((frame, pipe) => {
      if (frame.type !== 'open') return;
      const { reqId } = frame as unknown as { reqId: string };
      opens += 1;
      if (opens === 1) pipe.send(page(reqId, 's1', [row(1), row(2), row(3)], first));
      // An anchored page counts rows below its own first row, which says nothing about the held range's front.
      else pipe.send(later ? later(reqId) : page(reqId, 's1', [], { headSeq: 3, prevSeq: 3, hasOlder: true }));
    });
  }

  it('is unknown before the open is answered, then what the page said, also after a reconnect that only extends the range', async () => {
    for (const hasOlder of [false, true]) {
      const hosts = openingHost({ hasOlder });
      const c = makeClient(hosts.connect);
      c.client.openSession('s1');
      expect(c.client.hasOlder('s1')).toBeNull();
      c.client.start();
      await vi.waitFor(() => expect(c.client.range('s1')?.cursor).toBe(3));
      expect(c.client.hasOlder('s1')).toBe(hasOlder);
      hosts.pipes[0].close({ code: 'closed' });
      await vi.waitFor(() => expect(c.events.filter((event) => event.type === 'transcript')).toHaveLength(2));
      expect(c.client.hasOlder('s1')).toBe(hasOlder);
      c.client.closeSession('s1');
      expect(c.client.hasOlder('s1')).toBeNull();
      c.client.close();
    }
  });

  it('follows a reset page, and stays unknown for a range held from an earlier run', async () => {
    const hosts = openingHost({ hasOlder: true }, (reqId) => page(reqId, 's1', [row(7)], { reset: true, hasOlder: false }));
    const c = makeClient(hosts.connect);
    c.client.openSession('s1');
    c.client.start();
    await vi.waitFor(() => expect(c.client.hasOlder('s1')).toBe(true));
    hosts.pipes[0].close({ code: 'closed' });
    await vi.waitFor(() => expect(c.client.range('s1')?.cursor).toBe(7));
    expect(c.client.hasOlder('s1')).toBe(false);
    c.client.close();

    const store = createMemoryHostClientStore();
    store.setRange('s1', { epoch: ids.epoch, rows: [row(3)], cursor: 3, tailSeq: 3, anchor: { seq: 3, createdAt: row(3).createdAt } });
    const anchored = scriptedHost((frame, pipe) => { if (frame.type === 'open') pipe.send(page((frame as { reqId: string }).reqId, 's1', [row(4)], { prevSeq: 3, hasOlder: true })); });
    const held = makeClient(async () => anchored.pair.client, { store });
    held.client.openSession('s1');
    held.client.start();
    await vi.waitFor(() => expect(held.client.range('s1')?.cursor).toBe(4));
    expect(held.client.hasOlder('s1')).toBeNull();
    held.client.close();
  });

  it('turns true when the store trims the front of a whole transcript', async () => {
    const hosts = openingHost({ hasOlder: false });
    const c = makeClient(hosts.connect, { store: trimmingStore(3) });
    c.client.openSession('s1');
    c.client.start();
    await vi.waitFor(() => expect(c.client.hasOlder('s1')).toBe(false));
    hosts.pipes[0].send(live('s1', [row(4)], 3));
    await vi.waitFor(() => expect(c.client.range('s1')?.rows.map((r) => r.seq)).toEqual([2, 3, 4]));
    expect(c.client.hasOlder('s1')).toBe(true);
    c.client.close();
  });
});

describe('loading older rows', () => {
  it('pulls the page before a row without adding it to the cached range', async () => {
    const pulls: HostFrame[] = [];
    const host = scriptedHost((frame, pipe) => {
      const { reqId } = frame as unknown as { reqId: string };
      if (frame.type === 'open') pipe.send(page(reqId, 's1', [row(8), row(9), row(10)], { hasOlder: true, prevSeq: 7 }));
      if (frame.type === 'pull') { pulls.push(frame); pipe.send(page(reqId, 's1', [row(5), row(6), row(7)], { hasOlder: true, prevSeq: 4, headSeq: 10 })); }
    });
    const c = makeClient(async () => host.pair.client);
    c.client.start();
    await c.client.whenReady();
    c.client.openSession('s1');
    await settle();
    const older = await c.client.loadOlder('s1', 8);
    expect(older).toMatchObject({ epoch: ids.epoch, oldestSeq: 5, hasOlder: true });
    expect(older.messages.map((r) => r.seq)).toEqual([5, 6, 7]);
    expect(pulls).toEqual([expect.objectContaining({ type: 'pull', sessionId: 's1', direction: 'older', cursor: 8 })]);
    expect(c.store.getRange('s1')!.rows.map((r) => r.seq)).toEqual([8, 9, 10]);
    expect(c.events.filter((event) => event.type === 'transcript')).toHaveLength(1);
  });

  it('refuses while not connected and reports a session the host does not have', async () => {
    const host = scriptedHost((frame, pipe) => {
      const { reqId } = frame as unknown as { reqId: string };
      if (frame.type === 'pull') pipe.send({ type: 'unavailable', reqId, sessionId: 'gone', reason: 'unknownSession' } as HostFrame);
    });
    const c = makeClient(async () => host.pair.client);
    await expect(c.client.loadOlder('gone', 3)).rejects.toMatchObject({ name: 'HostConnectionLostError' });
    c.client.start();
    await c.client.whenReady();
    await expect(c.client.loadOlder('gone', 3)).rejects.toThrow(/unknownSession/);
  });
});

describe('a store write that throws', () => {
  /** A memory store whose outbox writes throw while `failing` matches the write. */
  function flakyStore() {
    const inner = createMemoryHostClientStore();
    const control = { failing: null as null | ((what: string, entry?: OutboxEntry) => boolean) };
    const fail = (what: string, entry?: OutboxEntry) => { if (control.failing?.(what, entry)) throw new Error(`disk full (${what})`); };
    // An outbox write fails inside the update, before anything is written: a changed or new entry is a put, a missing one a remove.
    const store: MemoryHostClientStore = {
      ...inner,
      update: <R,>(fn: (state: HostClientState) => HostClientUpdate<R>) => inner.update((state) => {
        // A failure of the update as a whole (its read), before anything is decided.
        fail('update');
        const decision = fn(state);
        if (decision.next !== undefined) {
          for (const entry of decision.next.outbox) {
            const before = state.outbox.find((e) => e.id === entry.id);
            if (!before || !isDeepStrictEqual(before, entry)) fail('put', entry);
          }
          if (state.outbox.some((e) => !decision.next!.outbox.some((n) => n.id === e.id))) fail('remove');
        }
        return decision;
      }),
    };
    return { store, control };
  }

  it('refuses a prompt it could not save, sends nothing, and takes the next one', async () => {
    const host = scriptedHost((frame, pipe) => {
      const { reqId, promptId } = frame as unknown as { reqId: string; promptId: string };
      if (frame.type === 'submitPrompt') pipe.send({ type: 'reply', reqId, ok: true, result: { promptId, status: 'queued', duplicate: false } });
    });
    const { store, control } = flakyStore();
    const errors: string[] = [];
    const c = makeClient(async () => host.pair.client, { store, onStoreError: (error) => { errors.push(error.message); } });
    c.client.start();
    await c.client.whenReady();
    control.failing = (what) => what === 'put';
    // Refused as a rejected promise, not a throw from the call.
    let refused!: Promise<unknown>;
    expect(() => { refused = c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' }); }).not.toThrow();
    await expect(refused).rejects.toMatchObject({ name: 'HostStoreWriteError', disposition: 'notSaved', message: expect.stringMatching(/could not be saved, so it was not sent.*disk full/) });
    await settle();
    expect(host.types()).not.toContain('submitPrompt');
    expect(store.read().outbox).toEqual([]);
    control.failing = null;
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'y', promptId: 'p2' })).resolves.toMatchObject({ promptId: 'p2' });
  });

  it('tells the caller an entry whose send it could not record is queued, not unsaved, and sends it on the next connection', async () => {
    const host = hostPerConnection((frame, pipe) => {
      const { reqId, promptId } = frame as unknown as { reqId: string; promptId: string };
      if (frame.type === 'submitPrompt') pipe.send({ type: 'reply', reqId, ok: true, result: { promptId, status: 'queued', duplicate: false } });
    });
    const { store, control } = flakyStore();
    const c = makeClient(host.connect, { store, onStoreError: () => {} });
    c.client.start();
    await c.client.whenReady();
    // The entry is saved; recording that it is being sent fails.
    control.failing = (what, entry) => what === 'put' && entry?.sentOnBootId !== null;
    const first = c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' });
    // On disk and sent later: never reported as not saved, which would invite a second copy.
    await expect(first).rejects.toMatchObject({ name: 'HostStoreWriteError', disposition: 'queued', id: 'p1' });
    expect(host.received.flat().filter((frame) => frame.type === 'submitPrompt')).toEqual([]);
    expect(store.read().outbox).toEqual([expect.objectContaining({ id: 'p1', state: 'pending', sentOnBootId: null })]);
    // The queue is not wedged: a later prompt still goes out once writes work.
    control.failing = null;
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'y', promptId: 'p2' })).resolves.toMatchObject({ promptId: 'p2' });
    const sent = nextEvent(c.client, (event) => event.type === 'outboxResolved' && event.entry.id === 'p1');
    host.pipes.at(-1)!.close({ code: 'closed' });
    await sent;
    expect(store.read().outbox).toEqual([]);
    expect(host.received.flat().filter((frame) => frame.type === 'submitPrompt').map((frame) => (frame as unknown as { promptId: string }).promptId)).toEqual(['p2', 'p1']);
  });

  /** A ready client whose send records fail while `broken()` says so, on manual timers. The host holds each prompt until `answer`. */
  async function sendRecords(extra: Partial<HostClientOptions> = {}) {
    const timers = manualTimers();
    const held: Array<() => void> = [];
    const hosts = hostPerConnection((frame, pipe) => {
      const { reqId, promptId } = frame as unknown as { reqId: string; promptId: string };
      if (frame.type === 'submitPrompt') held.push(() => pipe.send({ type: 'reply', reqId, ok: true, result: { promptId, status: 'queued', duplicate: false } }));
    });
    const { store, control } = flakyStore();
    const errors: string[] = [];
    const c = makeClient(hosts.connect, { store, onStoreError: (error) => { errors.push(error.message); }, setTimer: timers.setTimer, clearTimer: timers.clearTimer, random: () => 1, ...extra });
    c.client.start();
    await c.client.whenReady();
    await settle();
    const breakRecords = () => { control.failing = (what, entry) => what === 'put' && entry?.sentOnBootId !== null; };
    const retries = () => timers.live((ms) => ms === HOST_CLIENT_SEND_RETRY_MS);
    const sent = () => hosts.received.flat().filter((frame) => frame.type === 'submitPrompt').map((frame) => (frame as unknown as { promptId: string }).promptId);
    const submit = (promptId: string) => c.client.submitPrompt({ sessionId: 's1', text: promptId, promptId });
    return { ...c, store, control, timers, held, hosts, errors, breakRecords, retries, sent, submit };
  }

  it('an entry whose send record failed once is sent by the client on its retry, on the same connection', async () => {
    const c = await sendRecords();
    c.breakRecords();
    await expect(c.submit('p1')).rejects.toMatchObject({ disposition: 'queued' });
    expect(c.sent()).toEqual([]);
    expect(c.client.outboxLife('p1')).toBe('idle');
    c.control.failing = null;
    expect(c.retries()).toHaveLength(1);
    const before = c.events.length;
    c.timers.fire(c.retries()[0]);
    expect(c.client.outboxLife('p1')).toBe('active');
    expect(c.events.slice(before)).toContainEqual({ type: 'outboxChanged', sessionId: 's1' });
    await settle();
    expect(c.sent()).toEqual(['p1']);
    c.held[0]();
    await vi.waitFor(() => expect(c.events).toContainEqual(expect.objectContaining({ type: 'outboxResolved', entry: expect.objectContaining({ id: 'p1' }) })));
    expect(c.store.read().outbox).toEqual([]);
    expect(c.hosts.connects()).toBe(1);
    expect(c.retries()).toEqual([]);
    c.client.close();
  });

  it.each([
    ['the default, it is sent within a minute', undefined, ['p1']],
    ['an hour, it is not', 3_600_000, []],
  ])('the time between retries of a failed send record is the owner\'s to set: with %s', async (_name, sendRetryMs, sent) => {
    const c = await sendRecords(sendRetryMs === undefined ? {} : { sendRetryMs });
    c.breakRecords();
    await expect(c.submit('p1')).rejects.toMatchObject({ disposition: 'queued' });
    c.control.failing = null;
    // A minute passes: every timer due by then fires.
    for (const timer of c.timers.live((ms) => ms <= 60_000)) c.timers.fire(timer);
    await settle();
    expect(c.sent()).toEqual(sent);
    expect(c.timers.live((ms) => ms === sendRetryMs)).toHaveLength(sendRetryMs === undefined ? 0 : 1);
    c.client.close();
  });

  it(`a send record that fails for good is retried ${HOST_CLIENT_SEND_RETRY_ATTEMPTS} times on a connection, then waits for Send again or the next connection`, async () => {
    const c = await sendRecords();
    c.breakRecords();
    await expect(c.submit('p1')).rejects.toMatchObject({ disposition: 'queued' });
    for (let i = 0; i < HOST_CLIENT_SEND_RETRY_ATTEMPTS; i++) {
      expect(c.retries()).toHaveLength(1);
      c.timers.fire(c.retries()[0]);
    }
    expect(c.retries()).toEqual([]);
    expect(c.errors).toHaveLength(1 + HOST_CLIENT_SEND_RETRY_ATTEMPTS);
    expect(c.client.outboxLife('p1')).toBe('idle');
    // The person's Send again starts the bound over.
    await expect(c.client.sendAgain('p1')).rejects.toMatchObject({ disposition: 'queued' });
    expect(c.retries()).toHaveLength(1);
    // A drop ends the retry with its connection; the next connection's pass sends the entry.
    c.control.failing = null;
    c.hosts.pipes[0].close({ code: 'closed' });
    await vi.waitFor(() => expect(c.sent()).toEqual(['p1']));
    expect(c.retries()).toEqual([]);
    c.client.close();
  });

  it('the send retry never sends an entry that is already on its way, one settled since, or one created anew under its id', async () => {
    const c = await sendRecords();
    const failOnce = async (id: string) => {
      c.breakRecords();
      await expect(c.submit(id)).rejects.toMatchObject({ disposition: 'queued' });
      c.control.failing = null;
      return c.retries().at(-1)!;
    };
    // Active: the person's Send again is out when the timer comes due.
    let retry = await failOnce('p1');
    const again = c.client.sendAgain('p1');
    await settle();
    expect(c.sent()).toEqual(['p1']);
    if (!retry.cleared) c.timers.fire(retry);
    await settle();
    expect(c.sent()).toEqual(['p1']);
    // Settled with its removal failed: owed, never sent.
    retry = await failOnce('p2');
    const settledP2 = c.client.sendAgain('p2');
    await settle();
    c.control.failing = (what) => what === 'remove';
    c.held[1]();
    await settledP2;
    expect(c.client.outboxLife('p2')).toBe('removalOwed');
    if (!retry.cleared) c.timers.fire(retry);
    await settle();
    expect(c.sent()).toEqual(['p1', 'p2']);
    c.control.failing = null;
    c.held[0]();
    await again;
    // Created anew under the id within the wait: the old life's timer does nothing, the new life has its own.
    retry = await failOnce('p3');
    const settledP3 = c.client.sendAgain('p3');
    await settle();
    c.held[2]();
    await settledP3;
    const newLife = await failOnce('p3');
    expect(newLife).not.toBe(retry);
    if (!retry.cleared) c.timers.fire(retry);
    await settle();
    expect(c.sent()).toEqual(['p1', 'p2', 'p3']);
    c.timers.fire(newLife);
    await settle();
    expect(c.sent()).toEqual(['p1', 'p2', 'p3', 'p3']);
    c.client.close();
  });

  it('close() ends the send retry; nothing is written or sent after it', async () => {
    const c = await sendRecords();
    c.breakRecords();
    await expect(c.submit('p1')).rejects.toMatchObject({ disposition: 'queued' });
    const retry = c.retries()[0];
    c.control.failing = null;
    c.client.close();
    expect(c.retries()).toEqual([]);
    c.timers.fire(retry);
    await settle();
    expect(c.sent()).toEqual([]);
    expect(c.store.read().outbox).toEqual([expect.objectContaining({ id: 'p1', sentOnBootId: null, sends: 0 })]);
  });

  it('F14: resolves an entry once per client when two recorded status replies arrive and the first removal failed', async () => {
    const held: Array<() => void> = [];
    const host = scriptedHost((frame, pipe) => {
      if (frame.type !== 'getOperationStatus') return;
      const f = frame as unknown as { reqId: string; ops: HostOperationRef[] };
      held.push(() => pipe.send({ type: 'reply', reqId: f.reqId, ok: true, result: { results: f.ops.map((op) => ({ ...op, recorded: true, status: 'queued' })) } } as never));
    });
    const { store, control } = flakyStore();
    // A reopened entry: no stamp in this client.
    seedEntry(store, { ...outboxEntry(1, 'boot-0'), state: 'needsUser', message: 'lab has no record of this.' });
    const c = makeClient(async () => host.pair.client, { store, onStoreError: () => {} });
    c.client.start();
    await c.client.whenReady();
    const reads = [c.client.checkStatus('p1'), c.client.checkStatus('p1')];
    await settle();
    expect(held).toHaveLength(2);
    control.failing = (what) => what === 'remove';
    held[0]();
    await settle();
    held[1]();
    await settle();
    expect(c.events.filter((event) => event.type === 'outboxResolved')).toHaveLength(1);
    await Promise.allSettled(reads);
  });

  it('gives the caller its outcome when removing the settled entry fails', async () => {
    const host = scriptedHost((frame, pipe) => {
      const { reqId, promptId } = frame as unknown as { reqId: string; promptId: string };
      if (frame.type === 'submitPrompt') pipe.send({ type: 'reply', reqId, ok: true, result: { promptId, status: 'queued', duplicate: false } });
    });
    const { store, control } = flakyStore();
    const errors: string[] = [];
    const c = makeClient(async () => host.pair.client, { store, onStoreError: (error) => { errors.push(error.message); } });
    c.client.start();
    await c.client.whenReady();
    control.failing = (what) => what === 'remove';
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' })).resolves.toMatchObject({ promptId: 'p1' });
    expect(errors).toEqual(['disk full (remove)']);
  });

  // outboxLife: what the client knows of an entry's current life (rows of the consult's matrix, checked on the real client).
  it('outboxLife row 6: an entry whose first send record failed is not active; Send again sends it and it is active until it settles', async () => {
    const held: Array<() => void> = [];
    const host = scriptedHost((frame, pipe) => {
      const { reqId, promptId } = frame as unknown as { reqId: string; promptId: string };
      if (frame.type === 'submitPrompt') held.push(() => pipe.send({ type: 'reply', reqId, ok: true, result: { promptId, status: 'queued', duplicate: false } }));
    });
    const { store, control } = flakyStore();
    const c = makeClient(async () => host.pair.client, { store, onStoreError: () => {} });
    c.client.start();
    await c.client.whenReady();
    expect(c.client.outboxLife('p1')).toBe('idle');
    control.failing = (what, entry) => what === 'put' && entry?.sentOnBootId !== null;
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' })).rejects.toMatchObject({ disposition: 'queued' });
    control.failing = null;
    expect(store.read().outbox).toEqual([expect.objectContaining({ id: 'p1', state: 'pending', sentOnBootId: null, sends: 0 })]);
    expect(c.client.outboxLife('p1')).toBe('idle');
    const again = c.client.sendAgain('p1');
    await settle();
    expect(host.types().filter((t) => t === 'submitPrompt')).toHaveLength(1);
    const events = c.events.length;
    expect(c.client.outboxLife('p1')).toBe('active');
    // Read-only: asking changes nothing and emits nothing.
    expect(c.client.outboxLife('p1')).toBe('active');
    expect(c.events.length).toBe(events);
    held[0]();
    await again;
    // Settled and removed: nothing is owed for it.
    expect(store.read().outbox).toEqual([]);
    expect(c.client.outboxLife('p1')).toBe('idle');
  });

  it('outboxLife rows 2 and 3: in flight and in a busy wait it is active; with no connection it is not', async () => {
    const timers = manualTimers();
    let replies = 0;
    const host = hostPerConnection((frame, pipe) => {
      const { reqId, promptId } = frame as unknown as { reqId: string; promptId: string };
      if (frame.type !== 'submitPrompt') return;
      replies++;
      if (replies === 1) pipe.send(busyReply(reqId));
      else if (replies === 2) pipe.send({ type: 'reply', reqId, ok: true, result: { promptId, status: 'queued', duplicate: false } });
      // The third send (next connection) is held: in flight.
    });
    // One connection only: the next attempt never connects.
    const c = makeClient(() => (host.connects() === 0 ? host.connect() : new Promise<HostPipe>(() => {})), { setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    c.client.start();
    await c.client.whenReady();
    const first = c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' });
    await settle();
    // Busy: the item waits out its retry delay and is still the client's.
    expect(timers.live((ms) => ms === HOST_CLIENT_BUSY_RETRY_MS)).toHaveLength(1);
    expect(c.client.outboxLife('p1')).toBe('active');
    timers.fire(timers.live((ms) => ms === HOST_CLIENT_BUSY_RETRY_MS)[0]);
    await first;
    expect(c.client.outboxLife('p1')).toBe('idle');
    void c.client.submitPrompt({ sessionId: 's1', text: 'y', promptId: 'p2' }).catch(() => {});
    await settle();
    expect(c.client.outboxLife('p2')).toBe('active');
    host.pipes.at(-1)!.close({ code: 'closed' });
    await settle();
    expect(c.client.status().state).not.toBe('ready');
    expect(c.client.outboxLife('p2')).toBe('idle');
  });

  it('outboxLife rows 5 and 7 (earlier boot): Send again on an entry sent to an earlier boot reads its status first and never sends it to the new boot', async () => {
    const held: Array<() => void> = [];
    const host = scriptedHost((frame, pipe) => {
      if (frame.type !== 'getOperationStatus') return;
      const f = frame as unknown as { reqId: string; ops: HostOperationRef[] };
      const reply = () => pipe.send({ type: 'reply', reqId: f.reqId, ok: true, result: { results: f.ops.map((op) => ({ ...op, recorded: false })) } } as never);
      // The connection pass reads at once; the read Send again starts is held.
      if (held.length === 0 && !host.received.some((x) => x.type === 'getOperationStatus' && x !== frame)) reply();
      else held.push(reply);
    });
    const { store, control } = flakyStore();
    seedEntry(store, outboxEntry(1, 'boot-0'));
    // The pass's "not recorded" write fails: the entry stays pending, sent to boot-0.
    control.failing = (what) => what === 'put';
    const c = makeClient(async () => host.pair.client, { store, onStoreError: () => {} });
    c.client.start();
    await c.client.whenReady();
    control.failing = null;
    expect(store.read().outbox).toEqual([expect.objectContaining({ id: 'p1', state: 'pending', sentOnBootId: 'boot-0', sends: 1 })]);
    expect(c.client.outboxLife('p1')).toBe('idle');
    const again = c.client.sendAgain('p1');
    await settle();
    // A status read, not a send: the new boot never receives the prompt.
    expect(held).toHaveLength(1);
    expect(host.types().filter((t) => t === 'submitPrompt')).toEqual([]);
    expect(c.client.outboxLife('p1')).toBe('active');
    held[0]();
    await expect(again).rejects.toMatchObject({ state: 'needsUser' });
    expect(c.client.outboxLife('p1')).toBe('idle');
    expect(store.read().outbox).toEqual([expect.objectContaining({ id: 'p1', state: 'needsUser' })]);
    expect(host.types().filter((t) => t === 'submitPrompt')).toEqual([]);
  });

  it('outboxLife row 7 (same boot): a refusal whose waiting-state write fails leaves a pending entry that is not active and was sent', async () => {
    const host = scriptedHost((frame, pipe) => {
      const { reqId } = frame as unknown as { reqId: string };
      if (frame.type === 'submitPrompt') pipe.send({ type: 'reply', reqId, ok: false, error: { code: 'providerNotSignedIn', message: 'Sign in.', retry: 'afterState' } });
    });
    const { store, control } = flakyStore();
    const c = makeClient(async () => host.pair.client, { store, onStoreError: () => {} });
    c.client.start();
    await c.client.whenReady();
    control.failing = (what, entry) => what === 'put' && entry?.state === 'refused';
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' })).rejects.toMatchObject({ state: 'refused' });
    control.failing = null;
    expect(store.read().outbox).toEqual([expect.objectContaining({ id: 'p1', state: 'pending', sentOnBootId: 'boot-1', sends: 1 })]);
    expect(c.client.status().state).toBe('ready');
    expect(c.client.outboxLife('p1')).toBe('idle');
  });

  it('outboxLife rows 8 and 9: a settled entry whose removal failed is owed its removal, not active, and the next write drops it', async () => {
    const host = scriptedHost((frame, pipe) => {
      const { reqId, promptId } = frame as unknown as { reqId: string; promptId: string };
      if (frame.type !== 'submitPrompt') return;
      if (promptId === 'p1') pipe.send({ type: 'reply', reqId, ok: false, error: { code: 'invalidRequest', message: 'Bad.', retry: 'never' } });
      else pipe.send({ type: 'reply', reqId, ok: true, result: { promptId, status: 'queued', duplicate: false } });
    });
    const { store, control } = flakyStore();
    const c = makeClient(async () => host.pair.client, { store, onStoreError: () => {} });
    c.client.start();
    await c.client.whenReady();
    control.failing = (what) => what === 'remove';
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' })).rejects.toMatchObject({ name: 'HostRequestError' });
    expect(store.read().outbox.map((e) => [e.id, e.state])).toEqual([['p1', 'pending']]);
    expect(c.client.outboxLife('p1')).toBe('removalOwed');
    control.failing = null;
    // The next save commits without p1.
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'y', promptId: 'p2' })).resolves.toMatchObject({ promptId: 'p2' });
    expect(store.read().outbox).toEqual([]);
    expect(c.events.filter((e) => e.type === 'outboxFailed' || e.type === 'outboxResolved').map((e) => e.type)).toEqual(['outboxFailed', 'outboxResolved']);
    expect(c.client.outboxLife('p1')).toBe('idle');
    expect(c.client.outboxLife('p2')).toBe('idle');
  });

  it('outboxLife and a failed join: a second Send again whose store read fails leaves the first send active, and the host gets one copy', async () => {
    const held: Array<() => void> = [];
    const host = scriptedHost((frame, pipe) => {
      const { reqId, promptId } = frame as unknown as { reqId: string; promptId: string };
      if (frame.type === 'submitPrompt') held.push(() => pipe.send({ type: 'reply', reqId, ok: true, result: { promptId, status: 'queued', duplicate: false } }));
    });
    const { store, control } = flakyStore();
    const c = makeClient(async () => host.pair.client, { store, onStoreError: () => {} });
    c.client.start();
    await c.client.whenReady();
    control.failing = (what, entry) => what === 'put' && entry?.sentOnBootId !== null;
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' })).rejects.toMatchObject({ disposition: 'queued' });
    control.failing = null;
    const first = c.client.sendAgain('p1');
    await settle();
    expect(c.client.outboxLife('p1')).toBe('active');
    control.failing = (what) => what === 'update';
    await expect(c.client.sendAgain('p1')).rejects.toMatchObject({ name: 'HostStoreWriteError' });
    control.failing = null;
    expect(c.client.outboxLife('p1')).toBe('active');
    held[0]();
    await first;
    expect(host.types().filter((t) => t === 'submitPrompt')).toHaveLength(1);
    expect(c.client.outboxLife('p1')).toBe('idle');
  });

  // Lives under one id: each settlement is reported once, and a removal that landed leaves nothing owed.
  it('outboxLife per life: an id created anew after it settled is a new life (active, then idle when its send record fails)', async () => {
    const held: Array<() => void> = [];
    let sends = 0;
    const host = scriptedHost((frame, pipe) => {
      const { reqId, promptId } = frame as unknown as { reqId: string; promptId: string };
      if (frame.type !== 'submitPrompt') return;
      sends++;
      const reply = () => pipe.send({ type: 'reply', reqId, ok: true, result: { promptId, status: 'queued', duplicate: sends > 1 } });
      if (sends === 2) held.push(reply); else reply();
    });
    const { store, control } = flakyStore();
    const c = makeClient(async () => host.pair.client, { store, onStoreError: () => {} });
    c.client.start();
    await c.client.whenReady();
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' })).resolves.toMatchObject({ promptId: 'p1' });
    expect(store.read().outbox).toEqual([]);
    expect(c.client.outboxLife('p1')).toBe('idle');
    // The same id again: created anew, a life of its own.
    const second = c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' });
    await settle();
    expect(c.client.outboxLife('p1')).toBe('active');
    held[0]();
    await second;
    expect(c.client.outboxLife('p1')).toBe('idle');
    // A third life whose send record write fails: saved, not sent.
    control.failing = (what, entry) => what === 'put' && entry?.sentOnBootId !== null;
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' })).rejects.toMatchObject({ disposition: 'queued' });
    control.failing = null;
    expect(store.read().outbox).toEqual([expect.objectContaining({ id: 'p1', state: 'pending', sends: 0 })]);
    expect(c.client.outboxLife('p1')).toBe('idle');
    expect(c.events.filter((e) => e.type === 'outboxResolved').length).toBe(2);
  });

  it('outboxLife of a leftover: owed its removal on the same client across a reconnect (the pass neither sends nor reads it), idle to a new client over the same store', async () => {
    const timers = manualTimers();
    const hosts = hostPerConnection((frame, pipe) => {
      if (frame.type !== 'submitPrompt') return;
      const { reqId, promptId } = frame as unknown as { reqId: string; promptId: string };
      pipe.send({ type: 'reply', reqId, ok: true, result: { promptId, status: 'queued', duplicate: hosts.connects() > 1 } });
    });
    const { store, control } = flakyStore();
    const c = makeClient(hosts.connect, { store, onStoreError: () => {}, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    c.client.start();
    await c.client.whenReady();
    control.failing = (what) => what === 'remove';
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' })).resolves.toMatchObject({ promptId: 'p1' });
    expect(store.read().outbox.map((e) => [e.id, e.state])).toEqual([['p1', 'pending']]);
    expect(c.client.outboxLife('p1')).toBe('removalOwed');
    hosts.pipes[0].close({ code: 'closed' });
    await settle(8);
    expect(hosts.connects()).toBe(2);
    expect(c.client.status().state).toBe('ready');
    // The pass skipped the leftover (its binding write, which would drop it, fails too): nothing sent or read.
    expect(hosts.received[1].filter((f) => f.type === 'submitPrompt' || f.type === 'getOperationStatus')).toEqual([]);
    expect(store.read().outbox.map((e) => e.id)).toEqual(['p1']);
    expect(c.client.outboxLife('p1')).toBe('removalOwed');
    expect(c.events.filter((e) => e.type === 'outboxResolved').length).toBe(1);
    control.failing = null;
    c.client.close();
    // A restarted desktop: a new client over the same store has no memory of it.
    const restarted = makeClient(async () => new Promise<HostPipe>(() => {}), { store });
    expect(restarted.client.outboxLife('p1')).toBe('idle');
  });

  /** A file store with injected faults, and a host that queues each prompt once (a repeat is a duplicate). */
  async function faultedClient(extra: Partial<HostClientOptions> = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), 'nimbalyst-outbox-life-'));
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: { ...FAST_FS, ...shim.fs } });
    const queued: string[] = [];
    const host = scriptedHost((frame, pipe) => {
      if (frame.type !== 'submitPrompt') return;
      const { reqId, promptId } = frame as unknown as { reqId: string; promptId: string };
      const duplicate = queued.includes(promptId);
      if (!duplicate) queued.push(promptId);
      pipe.send({ type: 'reply', reqId, ok: true, result: { promptId, status: 'queued', duplicate } });
    });
    const c = makeClient(async () => host.pair.client, { store, onStoreError: () => {}, ...extra });
    c.client.start();
    await c.client.whenReady();
    const done = () => { c.client.close(); store.close(); rmSync(dir, { recursive: true, force: true }); };
    return { ...c, store, shim, host, queued, done, sent: () => host.received.filter((f) => f.type === 'submitPrompt').map((f) => (f as unknown as { promptId: string }).promptId) };
  }

  it('outboxLife after a failed enqueue: a new life whose save landed but could not be verified is idle', async () => {
    const c = await faultedClient();
    try {
      await c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' });
      expect(c.client.outboxLife('p1')).toBe('idle');
      // The save lands, and reading it back fails.
      c.shim.arm({ op: 'renameSync', kind: 'throwAfter', then: { op: 'readFileSync', kind: 'throw' } });
      await expect(c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' })).rejects.toMatchObject({ disposition: 'unverified' });
      expect(c.store.read().outbox.map((e) => [e.id, e.state])).toEqual([['p1', 'pending']]);
      expect(c.client.outboxLife('p1')).toBe('idle');
    } finally { c.done(); }
  });

  it('outboxLife after a failed enqueue over a leftover: a save that lands drops the leftover with it; an unverified save under its id leaves nothing owed and sends nothing', async () => {
    const c = await faultedClient();
    try {
      // Writes: the save, the send record, the removal. The removal fails: a leftover on disk.
      c.shim.arm({ op: 'renameSync', kind: 'throw', nth: 3 });
      await c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' });
      expect(c.store.read().outbox.map((e) => e.id)).toEqual(['p1']);
      expect(c.client.outboxLife('p1')).toBe('removalOwed');
      // The store loses track of client.json (another save lands and cannot be read back), then the enqueue's own read fails.
      c.shim.arm({ op: 'renameSync', kind: 'throwAfter', then: { op: 'readFileSync', kind: 'throw', then: { op: 'readFileSync', kind: 'throw' } } });
      await expect(c.client.submitPrompt({ sessionId: 's1', text: 'y', promptId: 'p2' })).rejects.toMatchObject({ disposition: 'unverified' });
      // The store cannot confirm what it holds, so the enqueue cannot say: unverified, and p1 is no longer owed.
      await expect(c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' })).rejects.toMatchObject({ disposition: 'unverified' });
      expect(c.client.outboxLife('p1')).toBe('idle');
      // p2's save landed without the leftover: p1 is gone (the host took it once), p2 waits for Send again.
      expect(c.store.read().outbox.map((e) => [e.id, e.state])).toEqual([['p2', 'pending']]);
      await expect(c.client.sendAgain('p1')).rejects.toThrow('No outbox entry p1');
      expect(c.sent()).toEqual(['p1']);
      await expect(c.client.sendAgain('p2')).resolves.toMatchObject({ promptId: 'p2' });
      expect(c.sent()).toEqual(['p1', 'p2']);
      expect(c.queued).toEqual(['p1', 'p2']);
    } finally { c.done(); }
  });

  /**
   * p1 sent and resolved on a ready connection, its removal failing once: a
   * settled leftover on disk. Manual timers, so nothing retries by itself.
   * The host queues each prompt once and has a record of every one it saw.
   */
  async function promptLeftover() {
    const timers = manualTimers();
    const sent: Array<{ promptId: string; text: string }> = [];
    const host = scriptedHost((frame, pipe) => {
      const f = frame as unknown as { reqId: string; promptId: string; text: string; ops: HostOperationRef[] };
      if (frame.type === 'submitPrompt') {
        const duplicate = sent.some((s) => s.promptId === f.promptId);
        sent.push({ promptId: f.promptId, text: f.text });
        pipe.send({ type: 'reply', reqId: f.reqId, ok: true, result: { promptId: f.promptId, status: 'queued', duplicate } });
      } else if (frame.type === 'getOperationStatus') {
        pipe.send({ type: 'reply', reqId: f.reqId, ok: true, result: { results: f.ops.map((op) => ({ ...op, recorded: true, status: 'queued' })) } } as never);
      }
    });
    const { store, control } = flakyStore();
    const c = makeClient(async () => host.pair.client, { store, onStoreError: () => {}, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    c.client.start();
    await c.client.whenReady();
    let failures = 1;
    control.failing = (what) => what === 'remove' && failures-- > 0;
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' })).resolves.toMatchObject({ promptId: 'p1' });
    control.failing = null;
    expect(store.read().outbox.map((e) => [e.id, e.state])).toEqual([['p1', 'pending']]);
    return { ...c, store, control, host, timers, sent };
  }

  it('settled leftover, row 2: one sent five times is neither marked not confirmed nor sent on a same-boot reconnect', async () => {
    const timers = manualTimers();
    const hosts = hostPerConnection((frame, pipe) => {
      if (frame.type !== 'submitPrompt') return;
      const { reqId, promptId } = frame as unknown as { reqId: string; promptId: string };
      pipe.send({ type: 'reply', reqId, ok: true, result: { promptId, status: 'queued', duplicate: false } });
    });
    const { store, control } = flakyStore();
    seedBinding(store, { ...ids, hostName: 'lab', protocol: 1 });
    seedEntry(store, { ...outboxEntry(1, 'boot-1'), sends: 4 });
    // Every write that drops an entry fails, for good.
    control.failing = (what) => what === 'remove';
    const c = makeClient(hosts.connect, { store, onStoreError: () => {}, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    c.client.start();
    await c.client.whenReady();
    await settle();
    // The pass sent it a fifth time and the host took it; its removal failed.
    expect(store.read().outbox).toEqual([expect.objectContaining({ id: 'p1', sends: 5, state: 'pending' })]);
    expect(c.events.filter((e) => e.type === 'outboxResolved')).toHaveLength(1);
    hosts.pipes[0].close({ code: 'closed' });
    await settle(8);
    expect(hosts.connects()).toBe(2);
    expect(c.client.status().state).toBe('ready');
    expect(hosts.received[1].filter((f) => f.type === 'submitPrompt' || f.type === 'getOperationStatus')).toEqual([]);
    expect(c.events.filter((e) => e.type === 'outboxNeedsUser')).toEqual([]);
    expect(store.read().outbox.map((e) => e.state)).not.toContain('notConfirmed');
  });

  it('settled leftover, row 3: a reconnect never sends a settled answer ahead of a new one', async () => {
    const timers = manualTimers();
    const hosts = hostPerConnection((frame, pipe, n) => {
      if (frame.type !== 'answerDecision') return;
      const f = frame as unknown as { reqId: string; decisionId: string; answerId: string };
      if (n === 1) pipe.send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'answerRejected', message: 'Could not read the decision.', retry: 'sameId', detail: 'hostStorageFailed' } });
      else pipe.send({ type: 'reply', reqId: f.reqId, ok: true, result: { outcome: 'applied', state: 'answered', decisionId: f.decisionId, answerId: f.answerId } });
    });
    const { store, control } = flakyStore();
    const c = makeClient(hosts.connect, { store, onStoreError: () => {}, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    c.client.start();
    await c.client.whenReady();
    let failures = 1;
    control.failing = (what) => what === 'remove' && failures-- > 0;
    await expect(c.client.answerDecision({ sessionId: 's1', decisionId: 'd1', answerId: 'a1', answer: { type: 'answer', value: 'Red' } })).resolves.toMatchObject({ outcome: 'answerRejected' });
    expect(store.read().outbox.map((e) => e.id)).toEqual(['a1']);
    hosts.pipes[0].close({ code: 'closed' });
    // Before the next connection is ready, the person answers Blue under a new id.
    const blue = c.client.answerDecision({ sessionId: 's1', decisionId: 'd1', answerId: 'a2', answer: { type: 'answer', value: 'Blue' } });
    await settle(8);
    await expect(blue).resolves.toMatchObject({ outcome: 'applied' });
    expect(hosts.received[1].filter((f) => f.type === 'answerDecision').map((f) => (f as unknown as { answerId: string }).answerId)).toEqual(['a2']);
  });

  it('settled leftover, row 5: the same request again under its id is a new life: sent once more, and its settlement reported', async () => {
    const c = await promptLeftover();
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' })).resolves.toMatchObject({ promptId: 'p1' });
    expect(c.sent.map((s) => s.promptId)).toEqual(['p1', 'p1']);
    expect(c.events.filter((e) => e.type === 'outboxResolved' && e.entry.id === 'p1')).toHaveLength(2);
    expect(c.store.read().outbox).toEqual([]);
  });

  it('settled leftover, row 6: a different request under its id replaces it and is sent', async () => {
    const c = await promptLeftover();
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'y', promptId: 'p1' })).resolves.toMatchObject({ promptId: 'p1' });
    expect(c.sent).toEqual([{ promptId: 'p1', text: 'x' }, { promptId: 'p1', text: 'y' }]);
    expect(c.store.read().outbox).toEqual([]);
  });

  it('settled leftover, row 7: it does not count toward the outbox bound', async () => {
    const c = await promptLeftover();
    for (let i = 100; i < 199; i++) seedEntry(c.store, { ...outboxEntry(i, 'boot-1'), state: 'needsUser', message: 'lab has no record of this.' });
    expect(c.store.read().outbox).toHaveLength(100);
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'z', promptId: 'p2' })).resolves.toMatchObject({ promptId: 'p2' });
    expect(c.store.read().outbox.map((e) => e.id)).not.toContain('p1');
  });

  it('settled leftover, row 8: a save under its id that fails before it lands is not saved, whatever the body', async () => {
    const c = await promptLeftover();
    c.control.failing = (what) => what === 'put';
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' })).rejects.toMatchObject({ name: 'HostStoreWriteError', disposition: 'notSaved' });
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'y', promptId: 'p1' })).rejects.toMatchObject({ name: 'HostStoreWriteError', disposition: 'notSaved' });
    c.control.failing = null;
    await settle();
    expect(c.sent.map((s) => s.promptId)).toEqual(['p1']);
  });

  it('settled leftover, row 9: Send again does not send it', async () => {
    const c = await promptLeftover();
    await expect(c.client.sendAgain('p1')).rejects.toThrow('No outbox entry p1');
    await settle();
    expect(c.sent.map((s) => s.promptId)).toEqual(['p1']);
  });

  it('settled leftover, row 10: Check status does not read it', async () => {
    const c = await promptLeftover();
    await expect(c.client.checkStatus('p1')).rejects.toThrow('No outbox entry p1');
    await settle();
    expect(c.host.types()).not.toContain('getOperationStatus');
  });

  const removalTimers = (timers: ReturnType<typeof manualTimers>) => timers.live((ms) => ms === HOST_CLIENT_REMOVAL_RETRY_MS);

  it('a removal that fails once is retried on the client\'s one timer, and sends nothing', async () => {
    const c = await promptLeftover();
    expect(c.client.outboxLife('p1')).toBe('removalOwed');
    expect(removalTimers(c.timers)).toHaveLength(1);
    c.timers.fire(removalTimers(c.timers)[0]);
    expect(c.store.read().outbox).toEqual([]);
    expect(c.client.outboxLife('p1')).toBe('idle');
    expect(removalTimers(c.timers)).toEqual([]);
    expect(c.sent.map((s) => s.promptId)).toEqual(['p1']);
  });

  it('a removal that fails twice is removed by the second retry', async () => {
    const c = await promptLeftover();
    c.control.failing = (what) => what === 'remove';
    c.timers.fire(removalTimers(c.timers)[0]);
    expect(c.store.read().outbox.map((e) => e.id)).toEqual(['p1']);
    expect(removalTimers(c.timers)).toHaveLength(1);
    c.control.failing = null;
    c.timers.fire(removalTimers(c.timers)[0]);
    expect(c.store.read().outbox).toEqual([]);
    expect(removalTimers(c.timers)).toEqual([]);
  });

  it(`a removal that fails for good is retried ${HOST_CLIENT_REMOVAL_RETRY_ATTEMPTS} times, then rides along with the next save`, async () => {
    const c = await promptLeftover();
    c.control.failing = (what) => what === 'remove';
    for (let i = 0; i < HOST_CLIENT_REMOVAL_RETRY_ATTEMPTS; i++) {
      expect(removalTimers(c.timers), `retry ${i + 1}`).toHaveLength(1);
      c.timers.fire(removalTimers(c.timers)[0]);
    }
    expect(removalTimers(c.timers)).toEqual([]);
    expect(c.client.outboxLife('p1')).toBe('removalOwed');
    expect(c.store.read().outbox.map((e) => e.id)).toEqual(['p1']);
    c.control.failing = null;
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'y', promptId: 'p2' })).resolves.toMatchObject({ promptId: 'p2' });
    expect(c.store.read().outbox).toEqual([]);
    expect(c.client.outboxLife('p1')).toBe('idle');
    expect(c.sent.map((s) => s.promptId)).toEqual(['p1', 'p2']);
  });

  it('close() and a confirmed replaced host end the removal retry; nothing is written after them', async () => {
    const closed = await promptLeftover();
    const [timer] = removalTimers(closed.timers);
    closed.client.close();
    expect((timer as unknown as { cleared: boolean }).cleared).toBe(true);
    expect(closed.store.read().outbox.map((e) => e.id)).toEqual(['p1']);

    const timers = manualTimers();
    let connects = 0;
    const pipes: HostPipe[] = [];
    const connect = async () => {
      connects += 1;
      // The second connection reaches a different host.
      const host = scriptedHost((frame, pipe) => {
        const { reqId, promptId } = frame as unknown as { reqId: string; promptId: string };
        if (frame.type === 'submitPrompt') pipe.send({ type: 'reply', reqId, ok: true, result: { promptId, status: 'queued', duplicate: false } });
      }, connects === 1 ? ids : { ...ids, hostId: 'host-c' });
      pipes.push(host.pair.host);
      return host.pair.client;
    };
    const { store, control } = flakyStore();
    const c = makeClient(connect, { store, onStoreError: () => {}, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    c.client.start();
    await c.client.whenReady();
    control.failing = (what) => what === 'remove';
    await c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' });
    const [armed] = removalTimers(timers);
    expect(armed).toBeDefined();
    pipes[0].close({ code: 'closed' });
    await settle(8);
    expect(c.client.status().state).toBe('replacedHost');
    c.client.confirmReplacedHost(createMemoryHostClientStore());
    expect((armed as unknown as { cleared: boolean }).cleared).toBe(true);
    expect(c.client.outboxLife('p1')).toBe('idle');
    // The old host's store keeps its leftover; the new host gets nothing of it.
    expect(store.read().outbox.map((e) => e.id)).toEqual(['p1']);
    await settle(8);
    expect(c.client.status().state).toBe('ready');
  });

  it('a store bound to another host gets no owed removal written, from the retry or from a save', async () => {
    const c = await promptLeftover();
    // What is saved now belongs to another host (written underneath this client).
    seedBinding(c.store, { hostId: 'host-x', hostName: 'other', epoch: 'm:x', bootId: 'boot-x', protocol: 1 });
    c.timers.fire(removalTimers(c.timers)[0]);
    expect(c.store.read().outbox.map((e) => e.id)).toEqual(['p1']);
    await expect(c.client.submitPrompt({ sessionId: 's1', text: 'y', promptId: 'p2' })).rejects.toMatchObject({ name: 'HostStoreWriteError' });
    expect(c.client.status().state).toBe('replacedHost');
    expect(c.store.read()).toMatchObject({ binding: { hostId: 'host-x' }, outbox: [expect.objectContaining({ id: 'p1' })] });
    expect(c.store.read().outbox).toHaveLength(1);
  });

  it('a removal that lands but cannot be read back is confirmed by the retry, with no second write, and the store reading again is reported', async () => {
    const timers = manualTimers();
    const c = await faultedClient({ setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    try {
      // Writes: the save, the send record, the removal. The removal lands, and reading it back fails.
      c.shim.arm({ op: 'renameSync', kind: 'throwAfter', nth: 3, then: { op: 'readFileSync', kind: 'throw' } });
      await c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' });
      expect(c.client.outboxLife('p1')).toBe('removalOwed');
      const renames = c.shim.calls.filter((call) => call.op === 'renameSync').length;
      const before = c.events.length;
      timers.fire(removalTimers(timers)[0]);
      expect(c.client.outboxLife('p1')).toBe('idle');
      expect(c.shim.calls.filter((call) => call.op === 'renameSync').length).toBe(renames);
      expect(c.events.slice(before)).toEqual([{ type: 'outboxChanged' }]);
      expect(c.store.read().outbox).toEqual([]);
    } finally { c.done(); }
  });

  for (const op of ['submitPrompt', 'answerDecision', 'createSession'] as const) {
    for (const ending of ['resolved', 'failed'] as const) {
      it(`a ${ending} ${op} whose removal fails is neither status-read nor handed to the person when the host restarts with the client up`, async () => {
        const timers = manualTimers();
        const hosts = hostPerConnection((frame, pipe) => {
          const f = frame as unknown as { reqId: string; promptId: string; requestId: string; decisionId: string; answerId: string; ops: HostOperationRef[] };
          if (frame.type === 'getOperationStatus') { pipe.send({ type: 'reply', reqId: f.reqId, ok: true, result: { results: f.ops.map((o) => ({ ...o, recorded: false, outcome: 'notRecorded' })) } } as never); return; }
          if (frame.type !== op) return;
          if (ending === 'failed') { pipe.send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'invalidRequest', message: 'Bad.', retry: 'never' } }); return; }
          const result = op === 'submitPrompt' ? { promptId: f.promptId, status: 'queued', duplicate: false }
            : op === 'createSession' ? { sessionId: 's9', created: true }
            : { outcome: 'applied', state: 'answered', decisionId: f.decisionId, answerId: f.answerId };
          pipe.send({ type: 'reply', reqId: f.reqId, ok: true, result } as never);
        }, (n) => `boot-${n}`);
        const { store, control } = flakyStore();
        const c = makeClient(hosts.connect, { store, onStoreError: () => {}, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
        c.client.start();
        await c.client.whenReady();
        // Every write that drops an entry fails, the binding write on the next connection too.
        control.failing = (what) => what === 'remove';
        const call = op === 'submitPrompt' ? c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'k1' })
          : op === 'createSession' ? c.client.createSession({ requestId: 'k1', projectId: 'prj', provider: 'claude-code' } as never)
          : c.client.answerDecision({ sessionId: 's1', decisionId: 'd1', answerId: 'k1', answer: { type: 'answer', value: 'Red' } });
        await call.catch(() => {});
        expect(store.read().outbox.map((e) => e.id)).toEqual(['k1']);
        hosts.pipes[0].close({ code: 'closed' });
        await settle(8);
        expect(hosts.connects()).toBe(2);
        expect(c.client.status().state).toBe('ready');
        expect(hosts.received[1].filter((f) => f.type === op || f.type === 'getOperationStatus')).toEqual([]);
        expect(c.events.filter((e) => e.type === 'outboxNeedsUser')).toEqual([]);
        expect(store.read().outbox.map((e) => [e.id, e.state])).toEqual([['k1', 'pending']]);
        expect(c.client.outboxLife('k1')).toBe('removalOwed');
      });
    }
  }

  for (const body of ['same', 'different'] as const) {
    it(`a ${body}-body save over a settled leftover that lands but cannot be read back is unverified; nothing then drops it, and Send again sends it once`, async () => {
      const timers = manualTimers();
      const c = await faultedClient({ setTimer: timers.setTimer, clearTimer: timers.clearTimer });
      try {
        c.shim.arm({ op: 'renameSync', kind: 'throw', nth: 3 });
        await c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' });
        expect(c.client.outboxLife('p1')).toBe('removalOwed');
        const text = body === 'same' ? 'x' : 'y';
        c.shim.arm({ op: 'renameSync', kind: 'throwAfter', then: { op: 'readFileSync', kind: 'throw' } });
        await expect(c.client.submitPrompt({ sessionId: 's1', text, promptId: 'p1' })).rejects.toMatchObject({ disposition: 'unverified' });
        expect(c.client.outboxLife('p1')).toBe('idle');
        // The removal retry and a later save both leave it alone.
        for (const timer of removalTimers(timers)) timers.fire(timer);
        await c.client.submitPrompt({ sessionId: 's1', text: 'z', promptId: 'p2' });
        const saved = c.store.read().outbox;
        expect(saved.map((e) => [e.id, e.state, (e.request as { text: string }).text, e.sends])).toEqual([['p1', 'pending', text, 0]]);
        await expect(c.client.sendAgain('p1')).resolves.toMatchObject({ promptId: 'p1' });
        expect(c.sent()).toEqual(['p1', 'p2', 'p1']);
        expect(c.store.read().outbox).toEqual([]);
      } finally { c.done(); }
    });
  }

  it('F14, removal succeeding: two recorded status replies for a reopened entry resolve it once', async () => {
    const held: Array<() => void> = [];
    const host = scriptedHost((frame, pipe) => {
      if (frame.type !== 'getOperationStatus') return;
      const f = frame as unknown as { reqId: string; ops: HostOperationRef[] };
      held.push(() => pipe.send({ type: 'reply', reqId: f.reqId, ok: true, result: { results: f.ops.map((op) => ({ ...op, recorded: true, status: 'queued' })) } } as never));
    });
    const store = createMemoryHostClientStore();
    seedEntry(store, { ...outboxEntry(1, 'boot-0'), state: 'needsUser', message: 'lab has no record of this.' });
    const c = makeClient(async () => host.pair.client, { store });
    c.client.start();
    await c.client.whenReady();
    const reads = [c.client.checkStatus('p1'), c.client.checkStatus('p1')];
    await settle();
    expect(held).toHaveLength(2);
    held[0]();
    await settle();
    expect(store.read().outbox).toEqual([]);
    expect(c.client.outboxLife('p1')).toBe('idle');
    held[1]();
    await settle();
    expect(c.events.filter((event) => event.type === 'outboxResolved')).toHaveLength(1);
    await Promise.allSettled(reads);
  });

  it('outboxChanged: a save, its send and its send record, and the send ending without an outcome, each name the session', async () => {
    const timers = manualTimers();
    const hosts = hostPerConnection(() => { /* every reply is held: the send stays in flight */ });
    // The second connect waits for the test, so what holds while disconnected does not depend on how soon the reconnect pass runs.
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const connect = async () => { if (hosts.connects() > 0) await gate; return hosts.connect(); };
    const c = makeClient(connect, { setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    c.client.start();
    await c.client.whenReady();
    const at = c.events.length;
    void c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' }).catch(() => {});
    void c.client.createSession({ requestId: 'c1', projectId: 'prj', provider: 'claude-code' } as never).catch(() => {});
    const changed = () => c.events.slice(at).filter((e) => e.type === 'outboxChanged');
    // Saved (count may change), queued, send record written; the create has no session.
    expect(changed()).toEqual([
      { type: 'outboxChanged', sessionId: 's1', countChanged: true }, { type: 'outboxChanged', sessionId: 's1' }, { type: 'outboxChanged', sessionId: 's1' },
      { type: 'outboxChanged', sessionId: null, countChanged: true }, { type: 'outboxChanged', sessionId: null }, { type: 'outboxChanged', sessionId: null },
    ]);
    expect(c.client.outboxLife('p1')).toBe('active');
    const before = changed().length;
    hosts.pipes[0].close({ code: 'closed' });
    await settle();
    expect(c.client.outboxLife('p1')).toBe('idle');
    // Each send item retired with the connection says so.
    expect(changed().slice(before)).toEqual([{ type: 'outboxChanged', sessionId: 's1' }, { type: 'outboxChanged', sessionId: null }]);
    expect(hosts.connects()).toBe(1);
    // Released, the same-boot pass sends both again.
    release();
    await settle(8);
    expect(hosts.connects()).toBe(2);
    expect(c.client.outboxLife('p1')).toBe('active');
    expect(hosts.received[1].filter((f) => f.type === 'submitPrompt' || f.type === 'createSession').map((f) => f.type)).toEqual(['submitPrompt', 'createSession']);
    c.client.close();
  });

  it('outboxChanged: a status read for an entry sent to an earlier boot starting and ending', async () => {
    const held: Array<() => void> = [];
    const host = scriptedHost((frame, pipe) => {
      if (frame.type !== 'getOperationStatus') return;
      const f = frame as unknown as { reqId: string; ops: HostOperationRef[] };
      const reply = () => pipe.send({ type: 'reply', reqId: f.reqId, ok: true, result: { results: f.ops.map((op) => ({ ...op, recorded: false })) } } as never);
      if (held.length === 0 && !host.received.some((x) => x.type === 'getOperationStatus' && x !== frame)) reply();
      else held.push(reply);
    });
    const { store, control } = flakyStore();
    seedEntry(store, outboxEntry(1, 'boot-0'));
    control.failing = (what) => what === 'put';
    const c = makeClient(async () => host.pair.client, { store, onStoreError: () => {} });
    c.client.start();
    await c.client.whenReady();
    control.failing = null;
    const at = c.events.length;
    const again = c.client.sendAgain('p1');
    await settle();
    expect(c.client.outboxLife('p1')).toBe('active');
    // Queued, the item retired (it is never sent to the new boot), the status read started.
    expect(c.events.slice(at).filter((e) => e.type === 'outboxChanged')).toEqual([{ type: 'outboxChanged', sessionId: 's1' }, { type: 'outboxChanged', sessionId: 's1' }, { type: 'outboxChanged', sessionId: 's1' }]);
    const mid = c.events.length;
    held[0]();
    await expect(again).rejects.toMatchObject({ state: 'needsUser' });
    expect(c.events.slice(mid).filter((e) => e.type === 'outboxChanged')).toEqual([{ type: 'outboxChanged', sessionId: 's1' }]);
  });

  it('a store that stays unreadable: retries stop at their bound, every call says unverified, and the connection waits; once it reads, the next connection is ready with nothing owed', async () => {
    const timers = manualTimers();
    const dir = mkdtempSync(path.join(tmpdir(), 'nimbalyst-outbox-unreadable-'));
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: { ...FAST_FS, ...shim.fs } });
    const hosts = hostPerConnection((frame, pipe) => {
      const { reqId, promptId } = frame as unknown as { reqId: string; promptId: string };
      if (frame.type === 'submitPrompt') pipe.send({ type: 'reply', reqId, ok: true, result: { promptId, status: 'queued', duplicate: false } });
    });
    const c = makeClient(hosts.connect, { store, onStoreError: () => {}, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    try {
      c.client.start();
      await c.client.whenReady();
      // The removal lands and cannot be read back; from then on client.json cannot be read.
      let unreadable = () => {};
      shim.arm({ op: 'renameSync', kind: 'throwAfter', nth: 3, then: { op: 'readFileSync', kind: 'throw' } });
      const done = c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' });
      await settle();
      unreadable = shim.persist({ op: 'readFileSync', kind: 'throw', on: (f) => f.endsWith('client.json') });
      await done;
      expect(c.client.outboxLife('p1')).toBe('removalOwed');
      for (let i = 0; i < HOST_CLIENT_REMOVAL_RETRY_ATTEMPTS; i++) timers.fire(removalTimers(timers)[0]);
      expect(removalTimers(timers)).toEqual([]);
      expect(c.client.outboxLife('p1')).toBe('removalOwed');
      await expect(c.client.submitPrompt({ sessionId: 's1', text: 'y', promptId: 'p2' })).rejects.toMatchObject({ disposition: 'unverified' });
      await expect(c.client.sendAgain('p1')).rejects.toMatchObject({ disposition: 'unverified' });
      await expect(c.client.checkStatus('p1')).rejects.toMatchObject({ disposition: 'unverified' });
      hosts.pipes[0].close({ code: 'closed' });
      await settle(8);
      expect(c.client.status()).toMatchObject({ state: 'connecting', lastFailure: { code: 'storeUnreadable' } });
      unreadable();
      for (let i = 0; i < 5 && c.client.status().state !== 'ready'; i++) {
        for (const timer of timers.live((ms) => ms > 0 && ms < HOST_CLIENT_REMOVAL_RETRY_MS && ms !== HOST_CLIENT_BUSY_RETRY_MS)) timers.fire(timer);
        await settle(8);
      }
      expect(c.client.status().state).toBe('ready');
      expect(c.client.outboxLife('p1')).toBe('idle');
      expect(store.read().outbox).toEqual([]);
      expect(c.events.some((e) => e.type === 'outboxChanged' && !('sessionId' in e))).toBe(true);
      expect(hosts.received.flat().filter((f) => f.type === 'submitPrompt').map((f) => (f as unknown as { promptId: string }).promptId)).toEqual(['p1']);
    } finally {
      c.client.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('outboxLife after a failed enqueue that saved nothing: a settled and removed id stays idle, with nothing on disk', async () => {
    const c = await faultedClient();
    try {
      await c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' });
      c.shim.arm({ op: 'renameSync', kind: 'throw' });
      await expect(c.client.submitPrompt({ sessionId: 's1', text: 'x', promptId: 'p1' })).rejects.toMatchObject({ disposition: 'notSaved' });
      expect(c.store.read().outbox).toEqual([]);
      expect(c.client.outboxLife('p1')).toBe('idle');
    } finally { c.done(); }
  });
});

// ---------------------------------------------------------------------------
// Interleaving explorer
// ---------------------------------------------------------------------------

/**
 * A seeded, deterministic explorer of the client's interleavings, over the
 * production memory pipe. The fake host holds every request until a step
 * answers it; every timer is manual and fires in due order. A step is one of:
 * a host reply (good, busy, refused, a page with a live frame right behind
 * it), a host event (rows committed, state, eviction, the pipe closing with a
 * restart or a replaced host), a connect outcome, a timer, a clock jump, or a
 * client call. Half the seeds add a listener that calls back into the client
 * from inside an event. A shadow model checks the invariants after every
 * step; then the run is driven to quiescence with good replies and checked
 * again. A failure names each invariant with the seed and the trace.
 *
 * For a longer local run: HOST_CLIENT_EXPLORE_SEEDS and _STEPS. To debug:
 * HOST_CLIENT_EXPLORE_ALL=1 lists every violation, _TRACE=<seed> prints that
 * seed's whole trace.
 */

const X_EPOCH = 'm:x';
const X_PAGE_LIMIT = 2;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface XViolation { kind: string; step: number; detail: string }
type XFact =
  | { kind: 'outbox'; id: string; event: Extract<HostClientEvent, { type: 'outboxResolved' | 'outboxFailed' | 'outboxNeedsUser' }> }
  | { kind: 'closed' }
  | { kind: 'incompatible' }
  | { kind: 'replaced' };
type XOp = 'submit' | 'create' | 'answer' | 'sendAgain' | 'checkStatus' | 'request' | 'whenReady';
interface XCaller {
  label: string; op: XOp; id?: string; at: number; terminalAtCall: boolean;
  /** A submit, create or answer reusing an id in the outbox: `conflict` with another body, or the state of the entry it repeats. */
  reuse?: 'conflict' | OutboxEntry['state'];
  settled?: { ok: boolean; value?: unknown; error?: { name?: string; message?: string; reason?: { code: string }; state?: string; error?: { code: string }; refusal?: { retry?: string } }; at: number };
}
interface XDb {
  hostId: string; boot: number; rev: number; recorded: Map<string, { closed?: boolean }>; rows: Map<string, HostTranscriptEntry[]>;
  /** The answer that closed each decision; one answer per decision, as the broker does. */
  decisions: Map<string, string>;
}
interface XConn {
  n: number; db: XDb; bootId: string; host: HostPipe; held: HostFrame[]; subs: Map<string, { live: boolean; lastDelivered: number }>;
  /** Run once, right after the client's frame listener handled the matching frame, before any continuation. */
  afterFrame: { match(frame: HostFrame): boolean; run(): void } | null;
}

type AnyFrame = Record<string, any> & { type: string };

function describeEvent(event: HostClientEvent): string {
  switch (event.type) {
    case 'status': return `status ${event.status.state}`;
    case 'outboxResolved': case 'outboxFailed': return `${event.type} ${event.entry.id}`;
    case 'outboxNeedsUser': return `outboxNeedsUser ${event.entry.id} ${event.entry.state}`;
    case 'transcript': return `transcript ${event.sessionId} [${event.range.rows.map((r) => r.seq).join(',')}]${event.live ? ' live' : ''}`;
    case 'sessionState': return `sessionState ${event.state.sessionId} rev ${event.state.rev}`;
    case 'paused': case 'unavailable': return `${event.type} ${event.sessionId}`;
    default: return event.type;
  }
}

/**
 * A fixed opening the random run cannot skip: an entry the host refused with
 * afterState, the host restarting under it, and (unless `closeOn` is null) a
 * listener closing the client from inside that restart's events.
 */
interface XPinned { closeOn: 'hostRestarted' | 'reconnecting' | 'ready' | null }

/** Directories and stores a run allocated; released in `finally`, whatever the run threw. */
interface ExploreResources { dirs: string[]; stores: FileHostClientStore[]; reopened: FileHostClientStore[] }

async function explore(seed: number, steps: number, pinned?: XPinned, storeKind: 'memory' | 'file' = 'memory'): Promise<{ violations: XViolation[]; trace: string[] }> {
  const resources: ExploreResources = { dirs: [], stores: [], reopened: [] };
  try {
    return await exploreRun(seed, steps, pinned, storeKind, resources);
  } finally {
    for (const store of [...resources.stores, ...resources.reopened]) { try { store.close(); } catch { /* closed by the run */ } }
    for (const dir of resources.dirs) rmSync(dir, { recursive: true, force: true });
  }
}

async function exploreRun(seed: number, steps: number, pinned: XPinned | undefined, storeKind: 'memory' | 'file', resources: ExploreResources): Promise<{ violations: XViolation[]; trace: string[] }> {
  const rng = mulberry32(seed);
  const chance = (p: number) => rng() < p;
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rng() * items.length)];
  const trace: string[] = [];
  const violations: XViolation[] = [];
  const seen = new Set<string>();
  let step = 0;
  const note = (line: string) => { trace.push(`${step}: ${line}`); };
  const violate = (kind: string, detail: string) => {
    if (seen.has(`${kind}|${detail}`)) return;
    seen.add(`${kind}|${detail}`);
    violations.push({ kind, step, detail });
    trace.push(`${step}: !! ${kind}: ${detail}`);
  };
  const storeTimers: Array<{ cb: () => void; live: boolean }> = [];
  const drain = async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (storeKind === 'file' && chance(0.5)) {
      for (const t of storeTimers.splice(0)) if (t.live) { t.live = false; t.cb(); }
    }
  };

  // Manual timers, fired in due order, and the clock they drive.
  let clock = 1_000_000;
  let timerSeq = 0;
  const timers: Array<{ id: number; due: number; ms: number; cb: () => void; live: boolean }> = [];
  const liveTimers = () => timers.filter((t) => t.live);
  const setTimer = (cb: () => void, ms: number) => { const t = { id: ++timerSeq, due: clock + ms, ms, cb, live: true }; timers.push(t); return t; };
  const clearTimer = (handle: unknown) => { if (handle) (handle as { live: boolean }).live = false; };
  const fireNextTimer = () => {
    const next = liveTimers().sort((a, b) => a.due - b.due || a.id - b.id)[0];
    next.live = false;
    clock = Math.max(clock, next.due);
    note(`timer ${next.ms} ms fires`);
    next.cb();
  };

  // The host side: one database per host id, surviving restarts.
  const newDb = (hostId: string, sessions: Record<string, number>): XDb => ({
    hostId, boot: 1, rev: 0, recorded: new Map(), decisions: new Map(),
    rows: new Map(Object.entries(sessions).map(([s, n]) => [s, Array.from({ length: n }, (_, i) => row(i + 1))])),
  });
  const dbs = new Map([['host-b', newDb('host-b', { s1: 3, s2: 1 })], ['host-c', newDb('host-c', { s1: 1 })]]);
  let serving = dbs.get('host-b')!;
  const bootName = (db: XDb) => `${db.hostId}-boot-${db.boot}`;
  const conns: XConn[] = [];
  const connects: Array<{ resolve(pipe: HostPipe): void; reject(error: unknown): void }> = [];

  // The shadow model.
  const log: XFact[] = [];
  const callers: XCaller[] = [];
  const origin = new Map<string, HostClientStore>();
  const terminated = new Set<string>();
  const lastSentBoot = new Map<string, string>();
  const resendAllowed = new Set<string>();
  /** Entries the host refused with afterState: never sent again without Send again. */
  const refused = new Set<string>();
  const sessionOpen = new Map<string, boolean>();
  const unavailable = new Set<string>();
  const innerOf = new Map<HostClientStore, HostClientStore>();
  /** File stores made for this run, closed and read back from disk at the end. */
  const fileStores = resources.stores;
  const newInner = (): HostClientStore => {
    if (storeKind === 'memory') return createMemoryHostClientStore();
    const dir = mkdtempSync(path.join(tmpdir(), 'nimbalyst-explore-store-'));
    resources.dirs.push(dir);
    // The store's flush timer is its own: it fires (or not) after each step, at random.
    const store = createFileHostClientStore(dir, { fs: FAST_FS, setTimer: (cb) => { const t = { cb, live: true }; storeTimers.push(t); return t; }, clearTimer: (h) => { (h as { live: boolean }).live = false; }, now: () => clock });
    fileStores.push(store);
    return store;
  };
  let clientFrames = 0;
  let refusedHello: 'updateHost' | 'updateClient' | null = null;
  /** The pinned opening: this operation is refused as signed out. */
  let forceRefusal: string | null = null;
  /** While the pinned opening runs, the random re-entrant listener stays out of it. */
  let openingRunning = Boolean(pinned);
  // Some seeds get a host that is busy most of the time, to reach the send bound.
  const busyRate = chance(0.3) ? 0.6 : 0.2;
  /** The body each submit or create id was first given, to check what goes on the wire. */
  const bodies = new Map<string, string>();
  /** Order of wire sends and of writes that make an entry due to send (new, or reset by Send again). */
  let seq = 0;
  const lastWire = new Map<string, number>();
  const dueAt = new Map<string, number>();
  /** Ids the host last answered busy: they go out again when the client's busy wait ends. */
  const busyWait = new Set<string>();
  /** Per decision, the answer the client was told was applied. */
  const appliedAnswer = new Map<string, string>();
  let idSeq = 0;
  let storeSeq = 0;
  let client: HostClient | null = null;
  let current: HostClientStore;
  const terminal = () => { const st = client?.status().state; return st === 'closed' || st === 'incompatible' ? st : null; };

  const watch = (inner: HostClientStore): HostClientStore => {
    const label = `store${++storeSeq}`;
    const wrote = (what: string) => {
      const st = terminal();
      if (st) violate('storeWriteAfterTerminal', `${what} on ${label} while ${st}`);
      if (wrapper !== current) violate('writeToOtherHostStore', `${what} on ${label}`);
    };
    const wrapper: HostClientStore = {
      read: () => inner.read(),
      // Each change an update writes is checked as the write it is: the binding, an entry put, an entry removed.
      update: <R,>(fn: (state: HostClientState) => HostClientUpdate<R>) => inner.update((state) => {
        const decision = fn(state);
        const next = decision.next;
        if (next !== undefined) {
          if (next.binding && !isDeepStrictEqual(next.binding, state.binding)) wrote(`setBinding ${next.binding.bootId}`);
          else wrote('update');
          for (const entry of next.outbox) {
            const before = state.outbox.find((e) => e.id === entry.id);
            if (before && isDeepStrictEqual(before, entry)) continue;
            wrote(`putOutbox ${entry.id} ${entry.state}`);
            if (entry.state === 'pending' && entry.sends === 0) dueAt.set(entry.id, ++seq);
          }
          for (const entry of state.outbox) if (!next.outbox.some((e) => e.id === entry.id)) wrote(`removeOutbox ${entry.id}`);
        }
        return decision;
      }),
      getRange: (id) => inner.getRange(id),
      setRange: (id, range) => { wrote(`setRange ${id}`); inner.setRange(id, range); },
    };
    innerOf.set(wrapper, inner);
    return wrapper;
  };

  // A persisted store to start from: empty, or bound with earlier work in it.
  const initial = newInner();
  if (chance(0.6)) {
    const db = dbs.get('host-b')!;
    const foreign = chance(0.08);
    const bootId = foreign ? 'host-a-boot-1' : chance(0.5) ? 'host-b-boot-0' : bootName(db);
    seedBinding(initial, { hostId: foreign ? 'host-a' : 'host-b', hostName: 'lab', epoch: X_EPOCH, bootId, protocol: 1 });
    if (!foreign && chance(0.5)) initial.setRange('s1', { epoch: X_EPOCH, rows: [row(1), row(2)], cursor: 2, tailSeq: 1, anchor: { seq: 2, createdAt: row(2).createdAt } });
    const count = 1 + Math.floor(rng() * 3);
    for (let i = 0; i < count; i++) {
      const sentOnBootId = chance(0.8) ? bootId : null;
      const answer = chance(0.3);
      const id = answer ? `sa${i}` : `sp${i}`;
      const request = answer
        ? { type: 'answerDecision' as const, sessionId: 's1', decisionId: 'd0', answerId: id, answer: { type: 'decline' as const } }
        : { type: 'submitPrompt' as const, sessionId: 's1', promptId: id, text: 'x' };
      seedEntry(initial, { id, op: answer ? 'answerDecision' : 'submitPrompt', request, sentOnBootId, sends: sentOnBootId ? pick([1, 2, 4, 5, 5]) : 0, state: chance(0.8) ? 'pending' : 'notConfirmed', createdAt: 1 });
      origin.set(id, initial);
      if (sentOnBootId) {
        lastSentBoot.set(id, sentOnBootId);
        if (!foreign && chance(0.5)) {
          // A decision closes with its first answer; later ones are closed without it.
          const decided = answer && db.decisions.has('d0');
          db.recorded.set(id, decided ? { closed: true } : {});
          if (answer && !decided) db.decisions.set('d0', id);
        }
      }
    }
  }
  current = watch(initial);
  note(`start: ${JSON.stringify(initial.read().binding)} outbox ${initial.read().outbox.map((e) => `${e.id}/${e.sentOnBootId}/${e.sends}/${e.state}`).join(' ')}`);

  // ---- host behavior ----

  const bodyOf = (frame: AnyFrame): string => (frame.type === 'createSession' ? `create ${frame.projectId}` : `submit ${frame.sessionId} ${frame.text}`);
  const opId = (frame: AnyFrame): string => (frame.type === 'createSession' ? frame.requestId : frame.type === 'answerDecision' ? frame.answerId : frame.promptId);
  const isOp = (frame: AnyFrame) => frame.type === 'submitPrompt' || frame.type === 'createSession' || frame.type === 'answerDecision';
  const reply = (reqId: string, result: unknown): HostFrame => ({ type: 'reply', reqId, ok: true, result } as HostFrame);
  const refuse = (reqId: string, error: Record<string, unknown>): HostFrame => ({ type: 'reply', reqId, ok: false, error } as unknown as HostFrame);

  function okFor(db: XDb, frame: AnyFrame): HostFrame {
    const id = opId(frame);
    let was = db.recorded.get(id);
    if (!was && frame.type === 'answerDecision') {
      // Another answer closed this decision first: this one is refused, for good.
      const winner = db.decisions.get(frame.decisionId);
      if (winner !== undefined && winner !== id) {
        db.recorded.set(id, { closed: true });
        return refuse(frame.reqId, { state: 'answered', code: 'decisionClosed', message: 'closed', retry: 'never' });
      }
      db.decisions.set(frame.decisionId, id);
    }
    if (!was) db.recorded.set(id, {});
    if (frame.type === 'submitPrompt') return reply(frame.reqId, { promptId: id, status: 'queued', duplicate: Boolean(was) });
    if (frame.type === 'createSession') return reply(frame.reqId, { sessionId: `S-${id}`, created: !was });
    if (was?.closed) return refuse(frame.reqId, { state: 'answered', code: 'decisionClosed', message: 'closed', retry: 'never' });
    return reply(frame.reqId, { outcome: 'applied', state: 'answered', decisionId: frame.decisionId, answerId: id, ...(was ? { duplicate: true } : {}) });
  }

  function opReply(db: XDb, frame: AnyFrame, good: boolean): HostFrame {
    if (forceRefusal !== null && opId(frame) === forceRefusal) {
      forceRefusal = null;
      return refuse(frame.reqId, { code: 'providerNotSignedIn', message: 'openai-codex is not signed in on this host.', retry: 'afterState', provider: 'openai-codex' });
    }
    if (!good && rng() < busyRate) return busyReply(frame.reqId);
    const r = good ? 1 : rng();
    const was = db.recorded.has(opId(frame));
    if (!was && r < 0.12) return refuse(frame.reqId, { code: 'invalidRequest', message: 'refused', retry: 'never' });
    if (!was && frame.type === 'answerDecision' && r < 0.25 && !db.decisions.has(frame.decisionId)) {
      // The decision closed without any answer (cancelled, expired).
      db.recorded.set(opId(frame), { closed: true });
      db.decisions.set(frame.decisionId, '(none)');
      return refuse(frame.reqId, { state: 'cancelled', code: 'decisionClosed', message: 'closed', retry: 'never' });
    }
    // A backend that threw: the responder's `internal`, retry after reading state.
    if (!was && r < 0.31) return refuse(frame.reqId, { code: 'internal', message: 'threw', retry: 'afterState' });
    // A provider signed out or not installed: nothing stored, try again after the person fixes it.
    if (!was && frame.type !== 'answerDecision' && r < 0.4) {
      return refuse(frame.reqId, { code: r < 0.36 ? 'providerNotSignedIn' : 'providerUnsupported', message: 'openai-codex is not signed in on this host.', retry: 'afterState', provider: 'openai-codex' });
    }
    return okFor(db, frame);
  }

  function statusFor(db: XDb, ref: HostOperationRef): HostOperationStatus {
    if (ref.op === 'createSession') return db.recorded.has(ref.requestId) ? { ...ref, recorded: true, sessionId: `S-${ref.requestId}` } : { ...ref, recorded: false };
    if (ref.op === 'submitPrompt') return db.recorded.has(ref.promptId) ? { ...ref, recorded: true, status: 'queued' } : { ...ref, recorded: false };
    const record = db.recorded.get(ref.answerId);
    if (!record) return { ...ref, outcome: 'notRecorded' };
    return record.closed ? { ...ref, outcome: 'closedWithoutThisAnswer', decisionState: 'answered' } : { ...ref, outcome: 'applied', decisionState: 'answered' };
  }

  function hostState(conn: XConn, sessionId: string): HostSessionState {
    conn.db.rev += 1;
    return state(sessionId, conn.db.rev, { epoch: X_EPOCH, bootId: conn.bootId });
  }

  function pageReply(conn: XConn, frame: AnyFrame): HostFrame {
    const all = conn.db.rows.get(frame.sessionId);
    if (!all) return { type: 'unavailable', reqId: frame.reqId, sessionId: frame.sessionId, reason: 'unknownSession' } as HostFrame;
    const headSeq = all.at(-1)!.seq;
    if (frame.type === 'pull') {
      const after = all.filter((r) => r.seq > frame.cursor);
      const messages = after.slice(0, X_PAGE_LIMIT);
      const hasNewer = after.length > X_PAGE_LIMIT;
      const sub = conn.subs.get(frame.sessionId);
      if (sub && !hasNewer) { sub.live = true; sub.lastDelivered = messages.at(-1)?.seq ?? frame.cursor; }
      return { ...page(frame.reqId, frame.sessionId, messages, { epoch: X_EPOCH, prevSeq: frame.cursor, hasNewer, headSeq }) };
    }
    const have = frame.have as { epoch: string; headSeq: number; headCreatedAt: number } | undefined;
    const anchored = have && have.epoch === X_EPOCH && all.some((r) => r.seq === have.headSeq && r.createdAt === have.headCreatedAt);
    let messages: HostTranscriptEntry[];
    let extra: Partial<HostPageFrame>;
    if (anchored) {
      const after = all.filter((r) => r.seq > have.headSeq);
      messages = after.slice(0, X_PAGE_LIMIT);
      extra = { prevSeq: have.headSeq, hasNewer: after.length > X_PAGE_LIMIT };
    } else {
      messages = all.slice(-X_PAGE_LIMIT);
      extra = { prevSeq: all[all.length - messages.length - 1]?.seq ?? 0, hasOlder: all.length > messages.length, reset: Boolean(have) };
    }
    conn.subs.set(frame.sessionId, { live: !extra.hasNewer, lastDelivered: messages.at(-1)?.seq ?? extra.prevSeq ?? 0 });
    return { ...page(frame.reqId, frame.sessionId, messages, { epoch: X_EPOCH, headSeq, ...extra }), ...(chance(0.5) ? { state: hostState(conn, frame.sessionId) } : {}) };
  }

  function commitRow(db: XDb, sessionId: string): void {
    const all = db.rows.get(sessionId)!;
    const next = row(all.at(-1)!.seq + 1);
    all.push(next);
    note(`host ${db.hostId} commits ${sessionId} row ${next.seq}`);
    for (const conn of conns) {
      const sub = conn.subs.get(sessionId);
      if (conn.db !== db || conn.host.closed || !sub?.live) continue;
      const prevSeq = sub.lastDelivered;
      sub.lastDelivered = next.seq;
      conn.host.send({ type: 'live', sessionId, epoch: X_EPOCH, messages: all.filter((r) => r.seq > prevSeq), prevSeq, headSeq: next.seq } as HostFrame);
    }
  }

  function answer(conn: XConn, frame: AnyFrame, good: boolean): void {
    let out: HostFrame;
    if (frame.type === 'hello') {
      if (!good && chance(0.02)) {
        // As the responder does it: the refusal, then the pipe closed right behind it.
        const action = pick(['updateHost', 'updateClient'] as const);
        note(`host ${conn.n} refuses hello: ${action}`);
        refusedHello = action;
        conn.host.send(refuse(frame.reqId, { hostRange: { min: 1, max: 1 }, action, code: 'protocolUnsupported', message: 'no overlap', retry: 'never' }));
        conn.held.length = 0;
        conn.host.close({ code: 'protocolUnsupported' });
        return;
      }
      out = helloReply(frame.reqId, { hostId: conn.db.hostId, bootId: conn.bootId, epoch: X_EPOCH });
    } else if (isOp(frame)) {
      out = opReply(conn.db, frame, good);
    } else if (frame.type === 'getOperationStatus') {
      out = !good && chance(0.25) ? busyReply(frame.reqId) : reply(frame.reqId, { results: (frame.ops as HostOperationRef[]).map((ref) => statusFor(conn.db, ref)) });
    } else if (frame.type === 'open' || frame.type === 'pull') {
      out = pageReply(conn, frame);
    } else {
      out = reply(frame.reqId, { sessions: [] });
    }
    const o = out as AnyFrame;
    if (isOp(frame) && o.type === 'reply' && !o.ok && o.error.code === 'busy') busyWait.add(opId(frame));
    note(`host ${conn.n} answers ${frame.type}${isOp(frame) ? ` ${opId(frame)}` : ''}: ${o.type === 'reply' ? (o.ok ? 'ok' : o.error.code) : o.type}${o.type === 'page' ? ` [${o.messages.map((r: HostTranscriptEntry) => r.seq).join(',')}]${o.hasNewer ? ' hasNewer' : ''}` : ''}`);
    conn.host.send(out);
    // A page that reaches the head, with a live frame right behind it.
    if (o.type === 'page' && conn.subs.get(o.sessionId)?.live && chance(good ? 0.1 : 0.4)) commitRow(conn.db, o.sessionId);
    // A reply with the pipe closing right behind it, in the same tick.
    if (!good && chance(0.05)) closeFromHost(conn);
  }

  function acceptConnect(): void {
    const waiter = connects.shift()!;
    const pair = createMemoryPipePair();
    const conn: XConn = { n: conns.length + 1, db: serving, bootId: bootName(serving), host: pair.host, held: [], subs: new Map(), afterFrame: null };
    pair.host.onFrame((frame) => {
      if (frame.type === 'close') { conn.subs.delete((frame as { sessionId: string }).sessionId); return; }
      conn.held.push(frame);
    });
    const raw = pair.client;
    const wrapped: HostPipe = {
      get closed() { return raw.closed; },
      send(frame) { if (!raw.closed) onClientSend(conn, frame as unknown as AnyFrame); return raw.send(frame); },
      onFrame: (cb) => {
        const off = raw.onFrame(cb);
        raw.onFrame((frame) => {
          const hook = conn.afterFrame;
          if (!hook || !hook.match(frame)) return;
          conn.afterFrame = null;
          hook.run();
        });
        return off;
      },
      onClose: (cb) => raw.onClose(cb),
      close: (reason) => raw.close(reason),
    };
    conns.push(conn);
    note(`connect ${conn.n} accepted on ${conn.bootId}`);
    waiter.resolve(wrapped);
  }

  function closeFromHost(conn: XConn, forced?: 'restart'): void {
    // Some held operations were processed and their replies lost.
    for (const frame of conn.held as AnyFrame[]) if (isOp(frame) && chance(0.5)) okFor(conn.db, frame);
    conn.held.length = 0;
    const r = rng();
    const world = forced ?? (r < 0.25 ? 'restart' : r < 0.3 ? 'replace' : 'drop');
    if (world === 'restart') conn.db.boot += 1;
    if (world === 'replace') serving = serving.hostId === 'host-b' ? dbs.get('host-c')! : dbs.get('host-b')!;
    note(`host closes pipe ${conn.n} (${world})`);
    if (chance(0.3)) conn.host.send({ type: 'error', code: 'badFrame', message: 'A line was not valid JSON.' } as HostFrame);
    for (const other of conns) if (other === conn || (world === 'restart' && other.db === conn.db)) other.host.close({ code: 'closed' });
  }

  // ---- client-side checks at the moment of sending ----

  function onClientSend(conn: XConn, frame: AnyFrame): void {
    clientFrames += 1;
    if (isOp(frame)) {
      const id = opId(frame);
      if (refused.has(opId(frame)) && !resendAllowed.has(id)) violate('refusedSentBySelf', `${id} was refused afterState and sent without Send again`);
      refused.delete(id);
      lastWire.set(id, ++seq);
      busyWait.delete(id);
      const prev = lastSentBoot.get(id);
      if (prev && prev !== conn.bootId && !resendAllowed.has(id)) violate('resentAcrossBoots', `${id} was sent on ${prev}, then on ${conn.bootId} without Send again`);
      lastSentBoot.set(id, conn.bootId);
      resendAllowed.delete(id);
      const home = origin.get(id)?.read().binding?.hostId;
      if (home !== undefined && home !== conn.db.hostId) violate('sentToOtherHost', `${id} from ${home}'s store sent to ${conn.db.hostId}`);
      if (terminated.has(id)) violate('sentAfterOutcome', id);
      const first = bodies.get(id);
      if ((frame.type === 'submitPrompt' || frame.type === 'createSession') && first !== undefined && first !== bodyOf(frame)) violate('bodyReplaced', `${id} sent as ${bodyOf(frame)}, first given as ${first}`);
    }
    if ((frame.type === 'pull' || frame.type === 'open') && sessionOpen.get(frame.sessionId) !== true) violate('requestForClosedSession', `${frame.type} ${frame.sessionId}`);
  }

  // ---- the client ----

  client = createHostClient({
    connect: () => new Promise<HostPipe>((resolve, reject) => { connects.push({ resolve, reject }); }),
    store: current,
    client: { name: 'x', version: '0', instanceId: 'x' },
    hostLabel: 'lab',
    now: () => clock,
    random: rng,
    setTimer,
    clearTimer,
  });
  const c = client;

  let terminalSeen: string | null = null;
  c.onEvent((event) => {
    note(`  event ${describeEvent(event)}`);
    if (terminalSeen === 'closed' || (terminalSeen === 'incompatible' && !(event.type === 'status' && event.status.state === 'closed'))) {
      violate('eventAfterTerminal', `${describeEvent(event)} after ${terminalSeen}`);
    }
    if (event.type === 'status') {
      const st = event.status;
      if (st.state === 'closed' || st.state === 'incompatible') { terminalSeen = st.state; log.push(st.state === 'closed' ? { kind: 'closed' } : { kind: 'incompatible' }); }
      if (st.state === 'ready') {
        for (const entry of innerOf.get(current)!.read().outbox) {
          // An entry a person chose Send again for may wait in the send queue.
          if (entry.state === 'pending' && entry.sentOnBootId !== null && entry.sentOnBootId !== st.binding.bootId && !resendAllowed.has(entry.id)) {
            violate('readyBeforeReconciled', `${entry.id} sent on ${entry.sentOnBootId} unchecked at ready on ${st.binding.bootId}`);
          }
        }
      }
    }
    if (event.type === 'outboxResolved' || event.type === 'outboxFailed' || event.type === 'outboxNeedsUser') {
      const id = event.entry.id;
      if (terminated.has(id)) violate('outcomeAfterOutcome', `${event.type} for ${id}`);
      if (event.type !== 'outboxNeedsUser') terminated.add(id);
      // A refusal to retry after the state changes stored nothing; ending the entry loses the request.
      if (event.type === 'outboxFailed' && event.error.retry === 'afterState') violate('refusalDropped', `${id} ended by an afterState ${event.error.code}`);
      if (event.type === 'outboxNeedsUser' && event.entry.state === 'refused') {
        refused.add(id);
        // The host stored nothing: the store must hold the whole request, as given.
        const kept = innerOf.get(current)!.read().outbox.find((entry) => entry.id === id);
        if (!kept || kept.state !== 'refused' || !kept.refusal || !isDeepStrictEqual(kept.request, event.entry.request)) violate('refusalLost', `${id} refused but not kept as it was given`);
      }
      log.push({ kind: 'outbox', id, event });
      const result = event.type === 'outboxResolved' ? event.result as { outcome?: string; decisionId?: string; answerId?: string } : null;
      if (result?.decisionId && result.answerId && (result.outcome === 'applied' || result.outcome === 'appliedUnconfirmed')) {
        // Decisions belong to a host: a replaced host's d1 is another decision.
        const key = `${innerOf.get(current)!.read().binding?.hostId}:${result.decisionId}`;
        const other = appliedAnswer.get(key);
        if (other !== undefined && other !== result.answerId) violate('twoAnswersApplied', `${key}: ${other} and ${result.answerId}`);
        appliedAnswer.set(key, result.answerId);
      }
    }
    if (event.type === 'transcript' && sessionOpen.get(event.sessionId) !== true) violate('transcriptForClosedSession', event.sessionId);
    if (event.type === 'paused') sessionOpen.set(event.sessionId, false);
    if (event.type === 'unavailable') unavailable.add(event.sessionId);
  });

  function judge(caller: XCaller): void {
    const s = caller.settled!;
    const shown = s.ok ? `resolved ${JSON.stringify(s.value)}` : `rejected ${s.error?.name}: ${s.error?.message}`;
    const bad = (why: string) => violate('wrongOutcome', `${caller.label} ${shown}; ${why}`);
    if (caller.terminalAtCall) { if (s.ok) bad('called on a terminal client'); return; }
    if (caller.op === 'request' || caller.op === 'whenReady') return;
    const e = s.error;
    // An id reused for another body is refused; a repeat of an entry that needs
    // the person is told so at once. Anything else about a reuse is a join.
    const conflictRefusal = !s.ok && /different request/.test(e?.message ?? '');
    if (caller.reuse === 'conflict') { if (!conflictRefusal) bad('expected the conflicting reuse to be refused'); return; }
    if (conflictRefusal) { bad('refused as a conflict'); return; }
    if (caller.reuse && caller.reuse !== 'pending') {
      // Told at once what the entry already says; an answer gets it as its outcome.
      if (caller.op === 'answer') {
        const outcome = (s.value as { outcome?: string } | undefined)?.outcome;
        const want = caller.reuse === 'notConfirmed' || caller.reuse === 'refused' ? caller.reuse : 'notRecorded';
        if (!s.ok || outcome !== want) bad(`expected the entry's ${caller.reuse} outcome`);
        return;
      }
      if (s.ok || e?.name !== 'HostOutboxUnconfirmedError' || e.state !== caller.reuse) bad(`expected the entry's ${caller.reuse} refusal`);
      return;
    }
    // Refused at the call; seen a microtask later, possibly after other facts.
    if (!s.ok && (e?.name === 'HostOutboxFullError' || e?.message?.startsWith('No outbox entry') || e?.reason?.code === 'notConnected')) return;
    const fact = log.slice(caller.at, s.at).find((f) => f.kind !== 'outbox' || f.id === caller.id);
    if (!fact) {
      // A status read that failed, with nothing else settling the entry meanwhile.
      const readFailed = caller.op === 'checkStatus' && (e?.name === 'HostConnectionLostError' || e?.name === 'HostRequestError');
      if (s.ok || !readFailed) bad('no outcome event preceded it');
      return;
    }
    if (fact.kind === 'closed') { if (s.ok || e?.name !== 'HostConnectionLostError' || e.reason?.code !== 'closed') bad('expected closed'); return; }
    if (fact.kind === 'incompatible') { if (s.ok || e?.name !== 'HostConnectionLostError') bad('expected incompatible'); return; }
    if (fact.kind === 'replaced') { if (s.ok || e?.state !== 'hostReplaced') bad('expected hostReplaced'); return; }
    const event = fact.event;
    if (event.type === 'outboxResolved') { if (!s.ok || !isDeepStrictEqual(s.value, event.result)) bad(`expected ${JSON.stringify(event.result)}`); return; }
    if (event.type === 'outboxFailed') { if (s.ok || e?.name !== 'HostRequestError' || e.error?.code !== event.error.code) bad(`expected failure ${event.error.code}`); return; }
    if (event.entry.op === 'answerDecision') {
      const outcome = (s.value as { outcome?: string } | undefined)?.outcome;
      const allowed = event.entry.state === 'refused' ? ['refused'] : ['notConfirmed', 'notRecorded'];
      if (!s.ok || !allowed.includes(outcome ?? '')) bad('expected a needs-user outcome');
      return;
    }
    const want = event.entry.state === 'notConfirmed' ? 'notConfirmed' : event.entry.state === 'refused' ? 'refused' : 'needsUser';
    if (s.ok || e?.name !== 'HostOutboxUnconfirmedError' || e.state !== want) bad(`expected ${want}`);
    if (want === 'refused' && e?.refusal?.retry !== 'afterState') bad('a refused entry names its refusal');
  }

  function track(op: XOp, run: () => Promise<unknown>, id?: string, reuse?: XCaller['reuse']): void {
    const caller: XCaller = { label: `${op}${id ? ` ${id}` : ''} (step ${step})`, op, id, at: log.length, terminalAtCall: terminal() !== null, ...(reuse ? { reuse } : {}) };
    callers.push(caller);
    let promise: Promise<unknown>;
    try { promise = run(); } catch (error) { violate('threw', `${caller.label}: ${String(error)}`); return; }
    promise.then(
      (value) => { caller.settled = { ok: true, value, at: log.length }; judge(caller); },
      (error) => {
        caller.settled = { ok: false, error, at: log.length };
        // Refused at the call: that Send again sends nothing.
        const refusedAtCall = caller.terminalAtCall || error?.message?.startsWith('No outbox entry') || error?.reason?.code === 'notConnected';
        if (op === 'sendAgain' && id && refusedAtCall) resendAllowed.delete(id);
        judge(caller);
      },
    );
  }

  // Mostly what a person would be shown Send again or Check status for.
  const pickEntry = (): string | null => {
    const entries = innerOf.get(current)!.read().outbox;
    const waiting = entries.filter((entry) => entry.state !== 'pending').map((entry) => entry.id);
    if (waiting.length > 0 && chance(0.6)) return pick(waiting);
    if (entries.length > 0 && chance(0.85)) return pick(entries).id;
    return terminated.size > 0 ? pick([...terminated]) : null;
  };
  /** An id of this op still in the outbox, to submit again: mostly the same body, sometimes another. */
  const reusable = (op: OutboxEntry['op']) => innerOf.get(current)!.read().outbox.filter((entry) => entry.op === op && bodies.has(entry.id));
  const doSubmit = () => {
    const again = reusable('submitPrompt');
    let id: string;
    let sessionId = pick(['s1', 's2']);
    let text = 'x';
    let reuse: XCaller['reuse'];
    if (again.length > 0 && chance(0.25)) {
      const entry = pick(again);
      id = entry.id;
      const request = entry.request as { sessionId: string; text: string };
      sessionId = request.sessionId;
      text = chance(0.8) ? request.text : `${request.text}!`;
      reuse = text === request.text ? entry.state : 'conflict';
    } else {
      id = `p${++idSeq}`;
      origin.set(id, innerOf.get(current)!);
      bodies.set(id, `submit ${sessionId} ${text}`);
    }
    note(`submitPrompt ${id}${reuse ? ` (again, ${reuse})` : ''}`);
    track('submit', () => c.submitPrompt({ sessionId, text, promptId: id }), id, reuse);
  };
  const doCreate = () => {
    const again = reusable('createSession');
    let id: string;
    let projectId = 'prj';
    let reuse: XCaller['reuse'];
    if (again.length > 0 && chance(0.25)) {
      const entry = pick(again);
      id = entry.id;
      projectId = chance(0.8) ? (entry.request as { projectId: string }).projectId : 'prj-other';
      reuse = projectId === (entry.request as { projectId: string }).projectId ? entry.state : 'conflict';
    } else {
      id = `c${++idSeq}`;
      origin.set(id, innerOf.get(current)!);
      bodies.set(id, `create ${projectId}`);
    }
    note(`createSession ${id}${reuse ? ` (again, ${reuse})` : ''}`);
    track('create', () => c.createSession({ requestId: id, projectId, provider: 'claude-code' } as never), id, reuse);
  };
  const doSendAgain = (target?: string) => {
    const id = target ?? pickEntry();
    if (!id) return;
    note(`sendAgain ${id}`);
    resendAllowed.add(id);
    track('sendAgain', () => c.sendAgain(id), id);
  };
  const doOpen = (sessionId: string) => { note(`openSession ${sessionId}`); sessionOpen.set(sessionId, true); unavailable.delete(sessionId); c.openSession(sessionId); };
  const doCloseSession = (sessionId: string) => { note(`closeSession ${sessionId}`); sessionOpen.set(sessionId, false); c.closeSession(sessionId); };
  const doClose = () => { note('close'); c.close(); };
  const doConfirm = () => {
    const next = watch(newInner());
    note('confirmReplacedHost');
    current = next;
    log.push({ kind: 'replaced' });
    c.confirmReplacedHost(next);
  };

  // Half the seeds call back into the client from inside events: more often
  // inside status changes, where a transition is most likely half done.
  if (chance(0.5)) {
    note('listener calls back into the client');
    c.onEvent((event) => {
      if (openingRunning) return;
      const transition = event.type === 'status' || event.type === 'hostRestarted' || event.type === 'epochChanged';
      // A person pressing Send again the moment an entry needs them is the
      // likeliest re-entry; give it its own weight.
      const needsUser = event.type === 'outboxNeedsUser';
      if (!chance(transition ? 0.3 : needsUser ? 0.5 : 0.12)) return;
      const act = needsUser && chance(0.7) ? 'sendAgain' : pick(['close', 'sendAgain', 'sendAgain', 'closeSession', 'openSession', 'submit']);
      note(`  listener ${act} inside ${describeEvent(event)}`);
      const sessionId = 'sessionId' in event && typeof event.sessionId === 'string' ? event.sessionId : pick(['s1', 's2']);
      if (act === 'close') doClose();
      else if (act === 'sendAgain') doSendAgain('entry' in event ? event.entry.id : undefined);
      else if (act === 'closeSession') doCloseSession(sessionId);
      else if (act === 'openSession') doOpen(sessionId);
      else doSubmit();
    });
  }

  function checkStep(): void {
    // A host that refused hello is shown as that refusal, never retried.
    if (refusedHello) {
      const shown = c.status();
      if (shown.state !== 'closed' && !(shown.state === 'incompatible' && shown.action === refusedHello)) violate('refusalNotShown', `${refusedHello} refused, status ${JSON.stringify(shown)}`);
    }
    for (const id of terminated) {
      if (origin.get(id)?.read().outbox.some((entry) => entry.id === id)) violate('resurrected', `${id} is back in the outbox after its outcome`);
    }
    if (c.status().state === 'closed' && liveTimers().length > 0) violate('timerAfterClose', liveTimers().map((t) => `${t.ms} ms`).join(', '));
    for (const caller of callers) if (caller.terminalAtCall && !caller.settled) violate('terminalAcceptedWork', `${caller.label} is still waiting`);
    const inner = innerOf.get(current)!;
    if (inner.read().outbox.length > 100) violate('outboxOverBound', String(inner.read().outbox.length));
    // On a ready client with a live connection, an entry made due to send
    // (new, or Send again) has gone out, unless the send limit holds it back.
    const conn = conns.at(-1);
    if (c.status().state === 'ready' && conn && !conn.host.closed) {
      const inFlight = (conn.held as AnyFrame[]).filter((frame) => isOp(frame)).length;
      for (const entry of inner.read().outbox) {
        if (entry.state !== 'pending' || inFlight >= 16) continue;
        if (busyWait.has(entry.id) && liveTimers().some((t) => t.ms === 1_000)) continue;
        const due = dueAt.get(entry.id) ?? 0;
        if (due > (lastWire.get(entry.id) ?? 0) && !(conn.held as AnyFrame[]).some((frame) => isOp(frame) && opId(frame) === entry.id)) {
          violate('notSent', `${entry.id} is due on a ready connection and was not sent`);
        }
      }
    }
    const db = dbs.get(inner.read().binding?.hostId ?? '');
    if (!db) return;
    for (const [sessionId, all] of db.rows) {
      const range = inner.getRange(sessionId);
      if (!range || range.rows.length === 0) continue;
      const have = range.rows.map((r) => r.seq);
      const want = all.filter((r) => r.seq >= have[0] && r.seq <= range.cursor).map((r) => r.seq);
      if (!isDeepStrictEqual(have, want)) violate('rangeHasHole', `${sessionId} holds [${have}] of [${want}]`);
    }
  }

  // ---- the run ----

  c.start();
  if (chance(0.6)) doOpen('s1');
  if (pinned) await pinnedOpening(pinned);
  for (step = 1; step <= steps; step++) {
    for (const conn of conns) if (conn.host.closed) conn.held.length = 0;
    const live = conns.filter((conn) => !conn.host.closed);
    const held = live.filter((conn) => conn.held.length > 0);
    const subscribed = live.filter((conn) => conn.subs.size > 0);
    const st = c.status().state;
    const options: Array<[number, () => void]> = [];
    if (connects.length > 0) {
      options.push([4, acceptConnect]);
      options.push([1, () => { note('connect fails'); connects.shift()!.reject(new Error('refused')); }]);
      options.push([0.05, () => {
        note('connect fails: framing');
        connects.shift()!.reject(Object.assign(new Error('newer'), { name: 'HostFramingError', failure: { code: 'framingUnsupported', framing: 9, action: 'updateClient', message: 'newer' } }));
      }]);
    }
    if (held.length > 0) {
      options.push([6, () => {
        const conn = pick(held);
        // Control replies come back in any order. The host serves open and
        // pull synchronously, so on one connection those keep their order.
        let index = Math.floor(rng() * conn.held.length);
        const transcript = (frame: HostFrame) => frame.type === 'open' || frame.type === 'pull';
        if (transcript(conn.held[index])) index = conn.held.findIndex(transcript);
        answer(conn, conn.held.splice(index, 1)[0], false);
      }]);
      // Two host frames back to back, or a reply and a client action right
      // after the client handled it: no microtask drain between them, so the
      // second lands before the first reply's continuation runs.
      options.push([2, () => {
        const conn = pick(held);
        const frame = conn.held.shift()! as AnyFrame;
        const r = rng();
        if (r < 0.45) {
          const act = pick(['close', 'sendAgain', 'checkStatus', 'submit', 'closeSession'] as const);
          note(`(then ${act} right after the client takes this reply)`);
          conn.afterFrame = {
            match: (f) => (f as AnyFrame).reqId === frame.reqId,
            run: () => {
              note(`  ${act} right after the reply to ${frame.type}`);
              const target = isOp(frame) ? opId(frame) : undefined;
              if (act === 'close') doClose();
              else if (act === 'sendAgain') doSendAgain(target);
              else if (act === 'checkStatus') { const id = target ?? pickEntry(); if (id) { note(`checkStatus ${id}`); track('checkStatus', () => c.checkStatus(id), id); } }
              else if (act === 'submit') doSubmit();
              else doCloseSession(pick(['s1', 's2']));
            },
          };
          answer(conn, frame, false);
          return;
        }
        answer(conn, frame, false);
        if (conn.host.closed) return;
        const sessions = [...conn.subs.keys()];
        if (r < 0.65 && conn.held.length > 0) { note('(and right behind it)'); answer(conn, conn.held.shift()!, false); }
        else if (r < 0.85) { const sessionId = sessions.length > 0 ? pick(sessions) : 's1'; note(`(and right behind it) host pushes state ${sessionId}`); conn.host.send({ type: 'sessionState', state: hostState(conn, sessionId) } as HostFrame); }
        else if (r < 0.93 && sessions.length > 0) { const sessionId = pick(sessions); note(`(and right behind it) host evicts ${sessionId}`); conn.subs.delete(sessionId); conn.host.send({ type: 'paused', sessionId } as HostFrame); }
        else { note('(and right behind it)'); closeFromHost(conn); }
      }]);
    }
    if (live.length > 0) {
      options.push([1, () => { const db = pick(live).db; commitRow(db, pick([...db.rows.keys()])); }]);
      options.push([0.8, () => closeFromHost(pick(live))]);
    }
    if (subscribed.length > 0) {
      options.push([0.4, () => { const conn = pick(subscribed); const sessionId = pick([...conn.subs.keys()]); note(`host pushes state ${sessionId}`); conn.host.send({ type: 'sessionState', state: hostState(conn, sessionId) } as HostFrame); }]);
      options.push([0.3, () => { const conn = pick(subscribed); const sessionId = pick([...conn.subs.keys()]); note(`host evicts ${sessionId}`); conn.subs.delete(sessionId); conn.host.send({ type: 'paused', sessionId } as HostFrame); }]);
    }
    if (liveTimers().length > 0) options.push([2, fireNextTimer]);
    options.push([0.3, () => { clock += 10 * 60_000; note('clock +10 min'); }]);
    options.push([1, doSubmit]);
    options.push([0.4, doCreate]);
    options.push([0.6, () => {
      // The same answer again, in any state: it joins a pending entry, and an
      // entry that needs the person keeps its boot stamp and is not sent.
      const answers = innerOf.get(current)!.read().outbox.filter((entry) => entry.op === 'answerDecision');
      const again = answers.length > 0 && chance(0.4) ? pick(answers) : null;
      const id = again ? again.id : `a${++idSeq}`;
      if (!again) origin.set(id, innerOf.get(current)!);
      note(`answerDecision ${id}${again ? ` (same answer again, ${again.state})` : ''}`);
      const decisionId = again ? (again.request as { decisionId: string }).decisionId : pick(['d1', 'd1', 'd2']);
      track('answer', () => c.answerDecision({ sessionId: 's1', decisionId, answerId: id, answer: { type: 'decline' } }), id, again?.state);
    }]);
    options.push([1, () => doSendAgain()]);
    options.push([0.8, () => { const id = pickEntry(); if (!id) return; note(`checkStatus ${id}`); track('checkStatus', () => c.checkStatus(id), id); }]);
    options.push([0.5, () => doOpen(pick(['s1', 's2']))]);
    options.push([0.3, () => doCloseSession(pick(['s1', 's2']))]);
    options.push([0.2, () => { note('request listSessions'); track('request', () => c.request({ type: 'listSessions' })); }]);
    options.push([0.2, () => { note('whenReady'); track('whenReady', () => c.whenReady()); }]);
    options.push([0.04, doClose]);
    if (st === 'replacedHost') options.push([2, doConfirm]);
    if (st === 'unreachable') options.push([2, () => { note('retry'); c.retry(); }]);
    let roll = rng() * options.reduce((sum, [weight]) => sum + weight, 0);
    const chosen = options.find(([weight]) => (roll -= weight) < 0) ?? options[options.length - 1];
    chosen[1]();
    await drain();
    checkStep();
  }

  async function pinnedOpening({ closeOn }: XPinned): Promise<void> {
    note(`-- pinned: refused entry, host restart, close inside ${closeOn ?? 'nothing'} --`);
    /** Accept, answer well and fire due timers until `until` holds or nothing is left to do. */
    const settleWell = async (until: () => boolean) => {
      for (let i = 0; i < 40 && !until(); i++) {
        for (const conn of conns) if (conn.host.closed) conn.held.length = 0;
        const conn = conns.find((candidate) => !candidate.host.closed && candidate.held.length > 0);
        if (connects.length > 0) acceptConnect();
        else if (conn) answer(conn, conn.held.shift()!, true);
        else if (liveTimers().length > 0) fireNextTimer();
        else break;
        await drain();
        checkStep();
      }
    };
    await settleWell(() => c.status().state === 'ready');
    if (c.status().state !== 'ready') { violate('pinnedNotReached', `not ready before the submit: ${c.status().state}`); openingRunning = false; return; }

    // 1. A submit the host refuses as signed out: kept, refused, not sent again.
    doSubmit();
    const id = [...bodies.keys()].at(-1)!;
    forceRefusal = id;
    await drain();
    await settleWell(() => refused.has(id));
    const refusedEntry = () => innerOf.get(current)!.read().outbox.find((entry) => entry.id === id);
    if (!refused.has(id) || refusedEntry()?.state !== 'refused') { violate('pinnedNotReached', `${id} was not refused: ${refusedEntry()?.state}`); openingRunning = false; return; }

    // 2. The host restarts; 3. a listener closes the client inside the restart.
    let closedInside = false;
    if (closeOn) {
      c.onEvent((event) => {
        if (closedInside) return;
        const hit = closeOn === 'hostRestarted' ? event.type === 'hostRestarted'
          : event.type === 'status' && event.status.state === (closeOn === 'reconnecting' ? 'connecting' : 'ready');
        if (!hit) return;
        closedInside = true;
        note(`  pinned listener closes inside ${describeEvent(event)}`);
        doClose();
      });
    }
    const sendsBefore = lastWire.get(id);
    closeFromHost(conns.at(-1)!, 'restart');
    await drain();
    checkStep();
    await settleWell(() => (closeOn ? closedInside : c.status().state === 'ready' && conns.at(-1)!.bootId !== `${conns[0]!.db.hostId}-boot-1`));
    if (closeOn && !closedInside) violate('pinnedNotReached', `no ${closeOn} after the restart`);
    if (closeOn && c.status().state !== 'closed') violate('pinnedNotClosed', `status ${c.status().state} after the listener closed it`);
    if (!closeOn && c.status().state !== 'ready') violate('pinnedNotReached', `not ready after the restart: ${c.status().state}`);
    // Across the restart and the close: still refused, with its refusal and its body, and not sent again.
    const after = refusedEntry();
    if (!after || after.state !== 'refused' || after.refusal?.code !== 'providerNotSignedIn') violate('pinnedRefusalLost', `${id} is ${after ? after.state : 'gone'} after the restart`);
    if (lastWire.get(id) !== sendsBefore) violate('pinnedRefusalResent', `${id} went out again by itself after the restart`);
    note('-- pinned opening done --');
    openingRunning = false;
  }

  // Quiescence: no more faults; answer everything well and let timers run.
  note('-- quiescence --');
  let retried = 0;
  let confirmed = 0;
  let quiet = false;
  for (let i = 0; i < 600 && !quiet; i++, step++) {
    for (const conn of conns) if (conn.host.closed) conn.held.length = 0;
    const conn = conns.find((candidate) => candidate.held.length > 0);
    const st = c.status().state;
    if (connects.length > 0) acceptConnect();
    else if (conn) answer(conn, conn.held.shift()!, true);
    else if (liveTimers().length > 0) fireNextTimer();
    else if (st === 'unreachable' && retried++ < 3) { note('retry'); c.retry(); }
    else if (st === 'replacedHost' && confirmed++ < 3) doConfirm();
    else quiet = true;
    await drain();
    checkStep();
  }
  const st = c.status().state;
  if (!quiet) violate('notQuiescent', `still busy as ${st}`);
  if (clientFrames > 40 * steps) violate('unbounded', `${clientFrames} frames`);
  if (st === 'ready' || st === 'closed' || st === 'incompatible') {
    for (const caller of callers) if (!caller.settled) violate('callerNeverSettled', `${caller.label} with the client ${st}`);
  }
  if (st === 'ready') {
    const inner = innerOf.get(current)!;
    for (const entry of inner.read().outbox) if (entry.state === 'pending') violate('strandedEntry', `${entry.id} pending on a quiet, ready client`);
    const db = dbs.get(inner.read().binding!.hostId)!;
    for (const [sessionId, open] of sessionOpen) {
      if (!open || unavailable.has(sessionId) || !db.rows.has(sessionId)) continue;
      const head = db.rows.get(sessionId)!.at(-1)!.seq;
      if (inner.getRange(sessionId)?.cursor !== head) violate('transcriptBehind', `${sessionId} at ${inner.getRange(sessionId)?.cursor} of ${head}`);
    }
  }
  // What each file store held is what a new process reads back from its directory.
  for (const store of fileStores) {
    const held = { binding: store.read().binding, outbox: store.read().outbox, cursors: store.cachedSessionIds().sort().map((id) => [id, store.getRange(id)?.cursor]) };
    store.close();
    const again = createFileHostClientStore(store.dir, { fs: FAST_FS });
    resources.reopened.push(again);
    const read = { binding: again.read().binding, outbox: again.read().outbox, cursors: again.cachedSessionIds().sort().map((id) => [id, again.getRange(id)?.cursor]) };
    again.close();
    if (!isDeepStrictEqual(held, read)) violate('diskDiffers', `${store.dir}: held ${JSON.stringify(held)}, read ${JSON.stringify(read)}`);
    if (again.reports.length > 0) violate('diskReports', JSON.stringify(again.reports));
  }
  note(`-- end: ${st}`);
  if (process.env.HOST_CLIENT_EXPLORE_TRACE === String(seed) || process.env.HOST_CLIENT_EXPLORE_TRACE === 'all') console.log(`== seed ${seed}\n${trace.join('\n')}`);
  return { violations, trace };
}

function exploreReport(failures: Array<{ seed: number; violations: XViolation[]; trace: string[] }>): string {
  const firstByKind = new Map<string, { seed: number; step: number; detail: string; trace: string[] }>();
  const seedsByKind = new Map<string, number[]>();
  for (const run of failures) {
    for (const v of run.violations) {
      seedsByKind.set(v.kind, [...new Set([...(seedsByKind.get(v.kind) ?? []), run.seed])]);
      const best = firstByKind.get(v.kind);
      if (!best || v.step < best.step) firstByKind.set(v.kind, { seed: run.seed, step: v.step, detail: v.detail, trace: run.trace });
    }
  }
  const lines: string[] = [];
  if (process.env.HOST_CLIENT_EXPLORE_ALL) for (const run of failures) for (const v of run.violations) lines.push(`ALL ${run.seed} ${v.step} ${v.kind}: ${v.detail}`);
  for (const [kind, first] of firstByKind) {
    lines.push(`== ${kind}: seeds ${seedsByKind.get(kind)!.join(',')}`);
    lines.push(`   seed ${first.seed}, step ${first.step}: ${first.detail}`);
    const end = first.trace.findIndex((line) => line.includes(`!! ${kind}: ${first.detail}`));
    lines.push(...first.trace.slice(0, end + 1).map((line) => `   | ${line}`));
  }
  return lines.join('\n');
}

describe('interleaving explorer', () => {
  // The two defects below need more than the committed seed count to reach
  // (seeds 597 and 1041, and 176, on the client before the restructure).

  /** Every event delivered after the first `closed` status. */
  async function eventsAfterCloseOn(trigger: HostClientEvent['type'] | 'ready', bootBefore: string) {
    const store = createMemoryHostClientStore();
    seedBinding(store, { hostId: ids.hostId, hostName: 'lab', epoch: ids.epoch, bootId: bootBefore, protocol: 1 });
    // Sent the most times the bound allows on this boot: the pass marks it not confirmed.
    seedEntry(store, { ...outboxEntry(1, 'boot-1'), sends: 5 });
    const host = scriptedHost(() => {});
    const timers = manualTimers();
    const c = makeClient(async () => host.pair.client, { store, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    const after: string[] = [];
    let closed = false;
    c.client.onEvent((event) => {
      if (closed) after.push(event.type === 'status' ? `status ${event.status.state}` : event.type);
      if (event.type === 'status' && event.status.state === 'closed') closed = true;
      if ((trigger === 'ready' ? event.type === 'status' && event.status.state === 'ready' : event.type === trigger)) c.client.close();
    });
    c.client.start();
    await settle();
    return { after, status: c.client.status().state };
  }

  it('a listener that closes the client on ready or hostRestarted ends it there', async () => {
    expect(await eventsAfterCloseOn('ready', 'boot-1')).toEqual({ after: [], status: 'closed' });
    expect(await eventsAfterCloseOn('hostRestarted', 'boot-0')).toEqual({ after: [], status: 'closed' });
  });

  it('Check status adopts the outcome of a Send again that settled while its read was out', async () => {
    let heldStatus: { reqId: string; pipe: HostPipe } | null = null;
    const host = scriptedHost((frame, pipe) => {
      const { reqId, promptId } = frame as unknown as { reqId: string; promptId: string };
      if (frame.type === 'getOperationStatus') heldStatus = { reqId, pipe };
      if (frame.type === 'submitPrompt') pipe.send({ type: 'reply', reqId, ok: true, result: { promptId, status: 'queued', duplicate: false } });
    });
    const store = createMemoryHostClientStore();
    seedBinding(store, { hostId: ids.hostId, hostName: 'lab', epoch: ids.epoch, bootId: ids.bootId, protocol: 1 });
    seedEntry(store, { ...outboxEntry(1, ids.bootId), sends: 5, state: 'notConfirmed', message: 'Not confirmed by lab.' });
    const c = makeClient(async () => host.pair.client, { store });
    c.client.start();
    await c.client.whenReady();
    const checked = c.client.checkStatus('p1');
    await settle();
    await expect(c.client.sendAgain('p1')).resolves.toEqual({ promptId: 'p1', status: 'queued', duplicate: false });
    // The read was sent before the resend: its "no record" is older than the outcome.
    heldStatus!.pipe.send({ type: 'reply', reqId: heldStatus!.reqId, ok: true, result: { results: [{ op: 'submitPrompt', sessionId: 's1', promptId: 'p1', recorded: false }] } });
    await expect(checked).resolves.toEqual({ promptId: 'p1', status: 'queued', duplicate: false });
    await settle();
    expect(store.read().outbox).toEqual([]);
    expect(c.events.filter((event) => event.type === 'outboxNeedsUser')).toEqual([]);
  });

  it('keeps a refused entry through a host restart and a close from inside it, on every seed', async () => {
    const failures: Array<{ seed: number; violations: XViolation[]; trace: string[] }> = [];
    for (const closeOn of ['hostRestarted', 'reconnecting', 'ready', null] as const) {
      for (let seed = 1; seed <= 10; seed++) {
        const run = await explore(seed, 30, { closeOn });
        if (run.violations.length > 0) failures.push({ seed, ...run });
      }
    }
    expect(exploreReport(failures)).toBe('');
  }, 60_000);

  it('holds the client invariants over the desktop file store on every seed', async () => {
    const seeds = Number(process.env.HOST_CLIENT_EXPLORE_SEEDS ?? 30);
    const failures: Array<{ seed: number; violations: XViolation[]; trace: string[] }> = [];
    for (let seed = 1; seed <= seeds; seed++) {
      const run = await explore(seed, Number(process.env.HOST_CLIENT_EXPLORE_STEPS ?? 50), undefined, 'file');
      if (run.violations.length > 0) failures.push({ seed, ...run });
    }
    expect(exploreReport(failures)).toBe('');
  }, 60_000);

  it('holds the client invariants on every seed', async () => {
    const seeds = Number(process.env.HOST_CLIENT_EXPLORE_SEEDS ?? 80);
    const failures: Array<{ seed: number; violations: XViolation[]; trace: string[] }> = [];
    for (let seed = 1; seed <= seeds; seed++) {
      const run = await explore(seed, Number(process.env.HOST_CLIENT_EXPLORE_STEPS ?? 50));
      if (run.violations.length > 0) failures.push({ seed, ...run });
    }
    expect(exploreReport(failures)).toBe('');
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Catch-up is bounded, whatever the route
// ---------------------------------------------------------------------------

describe('catch-up requests', () => {
  type CatchUp = { type: string; sessionId: string; reqId: string; cursor?: number };
  const heads = 3;

  /**
   * A host that answers a catch-up request only when the test says so, over
   * the memory pipe or over the line framing ssh uses. Each session has three
   * rows and gives one per page.
   */
  function heldHost(route: 'memory' | 'lines') {
    const waiting: CatchUp[] = [];
    const others: string[] = [];
    let most = 0;
    let answer: (frame: HostFrame) => void = () => {};
    const respond = (frame: HostFrame) => {
      if (frame.type === 'open' || frame.type === 'pull') {
        waiting.push(frame as unknown as CatchUp);
        most = Math.max(most, waiting.length);
      } else {
        others.push(frame.type);
        if (frame.type === 'answerDecision') answer({ type: 'reply', reqId: (frame as unknown as { reqId: string }).reqId, ok: true, result: { outcome: 'applied', state: 'answered', decisionId: 'd1', answerId: 'a1' } } as HostFrame);
      }
    };
    let connect: () => Promise<HostPipe>;
    if (route === 'memory') {
      const host = scriptedHost((frame) => respond(frame));
      answer = (frame) => { host.pair.host.send(frame); };
      connect = async () => host.pair.client;
    } else {
      const bytes = byteHost((frame, push) => { answer = push; respond(frame); });
      connect = () => bytes.connect();
    }
    return {
      connect, waiting, others, most: () => most,
      async serve(index = 0) {
        const [request] = waiting.splice(index, 1);
        const next = (request.cursor ?? 0) + 1;
        answer(page(request.reqId, request.sessionId, [row(next)], { hasNewer: next < heads, headSeq: heads, prevSeq: next - 1 }));
        await settle();
      },
    };
  }

  it.each(['memory', 'lines'] as const)('at most two are out over a %s pipe, the session on screen first, and an answer does not wait for one', async (route) => {
    const host = heldHost(route);
    const c = makeClient(host.connect);
    const sessions = Array.from({ length: 8 }, (_, i) => `s${i}`);
    for (const id of sessions) c.client.openSession(id);
    // The person goes back to one opened earlier.
    c.client.openSession('s3');
    c.client.start();
    await c.client.whenReady();
    await settle();
    expect(host.waiting.map((request) => `${request.type} ${request.sessionId}`)).toEqual(['open s3', 'open s7']);
    // Both places are taken; an answer goes out and comes back all the same.
    await expect(c.client.answerDecision({ sessionId: 's3', decisionId: 'd1', answer: { type: 'answer', value: {} }, answerId: 'a1' })).resolves.toMatchObject({ outcome: 'applied' });
    const served: string[] = [];
    while (host.waiting.length > 0) { served.push(`${host.waiting[0].type} ${host.waiting[0].sessionId}`); await host.serve(); }
    expect(host.most()).toBe(2);
    // On screen first to its end, then what every other session shows first, then the rest of each.
    expect(served.filter((one) => one.endsWith('s3'))).toEqual(['open s3', 'pull s3', 'pull s3']);
    expect(served.lastIndexOf('pull s3')).toBeLessThanOrEqual(4);
    const others = served.filter((one) => !one.endsWith('s3'));
    expect(others.slice(0, 7).every((one) => one.startsWith('open'))).toBe(true);
    expect(others).toHaveLength(21);
    for (const id of sessions) expect(c.client.range(id)?.rows.map((r) => r.seq)).toEqual([1, 2, 3]);
  });

  it('a session opened while both places are taken goes next, and one closed before its turn is never asked for', async () => {
    const host = heldHost('memory');
    const c = makeClient(host.connect);
    for (const id of ['a', 'b', 'c', 'd']) c.client.openSession(id);
    c.client.start();
    await c.client.whenReady();
    await settle();
    expect(host.waiting.map((request) => request.sessionId)).toEqual(['d', 'c']);
    c.client.closeSession('b');
    c.client.openSession('new');
    await settle();
    expect(host.waiting).toHaveLength(2);
    await host.serve();
    expect(host.waiting.at(-1)).toMatchObject({ type: 'open', sessionId: 'new' });
    const asked = new Set<string>();
    while (host.waiting.length > 0) { asked.add(host.waiting[0].sessionId); await host.serve(); }
    expect(asked.has('b')).toBe(false);
    expect(c.client.range('a')?.rows).toHaveLength(3);
  });

  it('waiting for a turn does not use up the time a catch-up may take', async () => {
    let now = 1_000;
    const host = heldHost('memory');
    // Its request timeouts never fire: what is measured is the client's own count of the time.
    const timers = manualTimers();
    const d = makeClient(host.connect, { now: () => now, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    for (const id of ['slow', 'x', 'y']) d.client.openSession(id);
    d.client.start();
    await d.client.whenReady();
    await settle();
    // `slow` is third in line behind two sessions that take longer than one catch-up may.
    for (let i = 0; i < 4; i++) { now += 4 * 60_000; await host.serve(); }
    while (host.waiting.length > 0) await host.serve();
    expect(d.events.filter((event) => event.type === 'paused')).toEqual([]);
    expect(d.client.range('slow')?.rows).toHaveLength(3);
  });

  it('a place held when the connection goes is not lost to the next one', async () => {
    const hosts = [heldHost('memory'), heldHost('memory')];
    let at = 0;
    const pipes: HostPipe[] = [];
    const c = makeClient(async () => { const pipe = await hosts[at++].connect(); pipes.push(pipe); return pipe; }, { random: () => 0 });
    for (const id of ['a', 'b', 'c']) c.client.openSession(id);
    c.client.start();
    await c.client.whenReady();
    await settle();
    expect(hosts[0].waiting).toHaveLength(2);
    const again = nextEvent(c.client, (event) => event.type === 'status' && event.status.state === 'ready');
    pipes[0].close();
    await again;
    await settle();
    expect(hosts[1].waiting).toHaveLength(2);
    while (hosts[1].waiting.length > 0) await hosts[1].serve();
    for (const id of ['a', 'b', 'c']) expect(c.client.range(id)?.rows).toHaveLength(3);
  });
});

describe('what a transport and its owner are told', () => {
  it('keeps what the last hello said of the host, and replaces it on each connect (T7.2)', async () => {
    const offers = [
      { capabilities: ['transcript.v1', 'devices.v1'], decisionKinds: ['askUserQuestion', 'exitPlanMode'], providers: ['claude-code'] },
      { capabilities: ['transcript.v1'], decisionKinds: [] },
    ];
    let at = 0;
    const pipes: HostPipe[] = [];
    const c = makeClient(async () => {
      const pair = createMemoryPipePair();
      const offer = offers[at++];
      pair.host.onFrame((frame) => {
        if (frame.type !== 'hello') return;
        const reply = helloReply((frame as { reqId: string }).reqId, ids) as { result: object };
        pair.host.send({ ...reply, result: { ...reply.result, ...offer } } as unknown as HostFrame);
      });
      pipes.push(pair.client);
      return pair.client;
    }, { random: () => 0 });
    expect(c.client.hostFeatures()).toBeNull();
    c.client.start();
    await c.client.whenReady();
    expect(c.client.hostFeatures()).toEqual(offers[0]);
    const again = nextEvent(c.client, (event) => event.type === 'status' && event.status.state === 'ready');
    pipes[0].close();
    expect(c.client.hostFeatures()).toEqual(offers[0]);
    await again;
    expect(c.client.hostFeatures()).toEqual(offers[1]);
  });

  it('does not take up what another host said until the person accepts that host, and lends nobody its lists (T7.4)', async () => {
    const mine = { capabilities: ['transcript.v1', 'devices.v1'], decisionKinds: ['askUserQuestion'], providers: ['claude-code'] };
    const theirs = { capabilities: ['other.v1'], decisionKinds: [] };
    let answers: [typeof ids, object] = [ids, mine];
    const pipes: HostPipe[] = [];
    const c = makeClient(async () => {
      const pair = createMemoryPipePair();
      const [who, offer] = answers;
      pair.host.onFrame((frame) => {
        if (frame.type !== 'hello') return;
        const reply = helloReply((frame as { reqId: string }).reqId, who) as { result: object };
        pair.host.send({ ...reply, result: { ...reply.result, ...offer } } as unknown as HostFrame);
      });
      pipes.push(pair.client);
      return pair.client;
    }, { random: () => 0 });
    c.client.start();
    await c.client.whenReady();
    const lent = c.client.hostFeatures()!;
    lent.capabilities.push('x');
    lent.decisionKinds.length = 0;
    lent.providers!.push('y');
    expect(c.client.hostFeatures()).toEqual(mine);

    answers = [{ ...ids, hostId: 'host-other' }, theirs];
    const replaced = nextEvent(c.client, (event) => event.type === 'status' && event.status.state === 'replacedHost');
    pipes[0].close();
    await replaced;
    expect(c.client.hostFeatures()).toEqual(mine);
    // Accepted on the connection that brought it: there is no second hello to learn this from.
    c.client.confirmReplacedHost(createMemoryHostClientStore());
    await c.client.whenReady();
    expect(pipes).toHaveLength(2);
    expect(c.client.hostFeatures()).toEqual(theirs);
    c.client.close();
  });

  it('is told when the first session opens and the last closes, and at no other time (T7.3)', async () => {
    const told: boolean[] = [];
    const pipes: HostPipe[] = [];
    const host = realHost(fakeBackend());
    const c = makeClient(async () => { const pipe = await host.connect(); pipes.push(pipe); return pipe; }, { random: () => 0, onSessionsOpen: (open) => told.push(open) });
    c.client.start();
    await c.client.whenReady();
    expect(told).toEqual([]);
    c.client.openSession('s1');
    expect(told).toEqual([true]);
    c.client.openSession('s1');
    c.client.openSession('s2');
    await settle();
    const again = nextEvent(c.client, (event) => event.type === 'status' && event.status.state === 'ready');
    pipes[0].close();
    await again;
    c.client.closeSession('s1');
    c.client.closeSession('s1');
    expect(told).toEqual([true]);
    c.client.closeSession('s2');
    expect(told).toEqual([true, false]);
    c.client.closeSession('s2');
    c.client.openSession('s2');
    expect(told).toEqual([true, false, true]);
  });
});
