// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { CreateSessionRequest, SessionControlMessage } from '@nimbalyst/runtime/sync/types';
import { createServeRuntime, type ServeRuntimeDeps } from '../serve/serveRuntime.js';
import type { PendingPrompt, QueuedPromptStore, QueueRowRecord, QueueRowStatus } from '../serve/queuedPrompts.js';
import type { WorkspaceMapping } from '../serve/workspaces.js';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostFrame } from '@nimbalyst/collab-protocol';
import { createMemoryPipePair, type HostPipe } from '@nimbalyst/runtime/sync/hostSession/pipe';
import { createHostResponder } from '@nimbalyst/runtime/sync/hostSession/hostResponder';
import { createHostClient, createMemoryHostClientStore, type HostClientEvent } from '@nimbalyst/runtime/sync/hostSession/hostClient';
import { projectTranscriptRow, type TranscriptRow, type TranscriptSource } from '@nimbalyst/runtime/sync/hostSession/transcriptPages';
import { createCommitNotifier, createHostBackend, type CommitNotifier, type HostDecisionPort, type HostSessionIndex } from '../serve/hostBackend.js';
import type { AnswerDecisionResult } from '../serve/decisionBroker.js';
import { createProjectRegistry } from '../serve/projects.js';
import { createHostRuntime, type CreateRequestRecord, type HostRuntimeDeps } from '../serve/hostRuntime.js';
import { openDatabase } from '../db/openDatabase.js';
import { createQueuedPromptStore } from '../serve/queuedPrompts.js';

const DEVICE_ID = 'sandbox-abc123';
const PROJECT_ID = '/Users/someone/sources/stravu-editor';
const CHECKOUT_DIR = '/workspace/stravu-editor';

const MAPPING: WorkspaceMapping = {
  projectId: PROJECT_ID,
  repoUrl: 'https://github.com/nimbalyst/nimbalyst.git',
  branch: 'main',
  checkoutDir: CHECKOUT_DIR,
};

/**
 * An in-memory stand-in for the SQLite queue with the same transition rules:
 * ids are remembered forever and a row is never removed, which is what makes a
 * replayed prompt a no-op instead of a re-run.
 */
function fakeQueue() {
  type Row = PendingPrompt & { status: QueueRowStatus; errorMessage?: string; claimedAt?: number; completedAt?: number };
  const rows = new Map<string, Row>();
  let clock = 0;
  const record = (row: Row): QueueRowRecord => ({
    id: row.id, sessionId: row.sessionId, status: row.status, createdAt: row.createdAt,
    ...(row.errorMessage ? { errorMessage: row.errorMessage } : {}),
    ...(row.claimedAt ? { claimedAt: row.claimedAt } : {}),
    ...(row.completedAt ? { completedAt: row.completedAt } : {}),
  });
  return {
    statuses: new Map<string, string>(),
    offer(prompt) {
      if (rows.has(prompt.id)) return false;
      rows.set(prompt.id, { ...prompt, status: 'pending' });
      return true;
    },
    // Acceptance order, like the real store's rowid order.
    listPending(sessionId) {
      return [...rows.values()]
        .filter((row) => row.sessionId === sessionId && row.status === 'pending')
        .map(({ status: _status, errorMessage: _e, claimedAt: _c, completedAt: _d, ...row }) => row);
    },
    get(id) {
      const row = rows.get(id);
      return row ? record(row) : null;
    },
    cancelPending(sessionId, id, message) {
      const row = rows.get(id);
      if (!row || row.sessionId !== sessionId || row.status !== 'pending') return false;
      Object.assign(row, { status: 'failed', errorMessage: message, completedAt: ++clock });
      return true;
    },
    lastFinishedTurn(sessionId) {
      const done = [...rows.values()].filter((row) => row.sessionId === sessionId && row.claimedAt && (row.status === 'completed' || row.status === 'failed'));
      done.sort((a, b) => (a.completedAt ?? 0) - (b.completedAt ?? 0));
      return done.length ? record(done[done.length - 1]) : null;
    },
    claim(id) {
      const row = rows.get(id);
      if (!row || row.status !== 'pending') return false;
      row.status = 'executing';
      row.claimedAt = ++clock;
      return true;
    },
    complete(id) {
      const row = rows.get(id);
      if (row) Object.assign(row, { status: 'completed', completedAt: ++clock, errorMessage: undefined });
      this.statuses.set(id, 'completed');
    },
    fail(id, message) {
      const row = rows.get(id);
      if (row) Object.assign(row, { status: 'failed', errorMessage: message, completedAt: ++clock });
      this.statuses.set(id, `failed:${message}`);
    },
    listPendingSessions() {
      return [...new Set(
        [...rows.values()].filter((row) => row.status === 'pending').map((row) => row.sessionId),
      )];
    },
    failInterrupted() {
      const interrupted = [...rows.values()].filter((row) => row.status === 'executing');
      for (const row of interrupted) {
        Object.assign(row, { status: 'failed', errorMessage: 'Interrupted: the node stopped while this prompt was running.', completedAt: ++clock });
        this.statuses.set(row.id, 'failed:interrupted');
      }
      return interrupted.map(({ status: _status, errorMessage: _e, claimedAt: _c, completedAt: _d, ...row }) => row);
    },
    /** Test-only: seed a row in a given state, as a previous process would have left it. */
    seed(row: PendingPrompt, status: QueueRowStatus) {
      rows.set(row.id, { ...row, status, ...(status === 'executing' ? { claimedAt: ++clock } : {}) });
    },
  } as QueuedPromptStore & {
    statuses: Map<string, string>;
    seed(row: PendingPrompt, status: QueueRowStatus): void;
  };
}

function makeRuntime(overrides: Partial<ServeRuntimeDeps> = {}) {
  const queue = overrides.queue ?? fakeQueue();
  const notes: Array<{ sessionId: string; prompt: string }> = [];
  let generation = 0;
  const responses: Array<{ requestId: string; success: boolean; sessionId?: string; error?: string }> = [];
  const pushes: Array<{ sessionId: string; change: unknown }> = [];
  const events: Array<{ event: string; fields?: Record<string, unknown> }> = [];
  const turns: Array<{ sessionId: string; workspacePath: string; prompt: string }> = [];
  const created: Array<Record<string, unknown>> = [];
  const sessionProjects = new Map<string, string>();

  const deps: ServeRuntimeDeps = {
    deviceId: DEVICE_ID,
    sync: {
      pushChange: (sessionId, change) => { pushes.push({ sessionId, change }); },
      sendCreateSessionResponse: async (response) => { responses.push(response); },
    },
    queue,
    log: (event, fields) => { events.push({ event, fields }); },
    loadWorkspaces: () => [MAPPING],
    ensureCheckout: vi.fn(async () => 'cloned' as const),
    confineCheckout: (mapping) => mapping.checkoutDir,
    createSession: vi.fn(async (input) => {
      created.push(input as unknown as Record<string, unknown>);
      const id = `session-${created.length}`;
      sessionProjects.set(id, input.projectId);
      return { id };
    }),
    getSessionProjectId: async (sessionId) => sessionProjects.get(sessionId) ?? null,
    runTurn: vi.fn(async (input) => {
      turns.push({
        sessionId: input.sessionId,
        workspacePath: input.workspacePath,
        prompt: input.prompt,
      });
      input.onTurnStarted({ cancel: async () => {} });
      return {};
    }),
    now: () => 1_700_000_000_000,
    connectionGeneration: () => generation,
    noteInterrupted: async (sessionId, prompt) => { notes.push({ sessionId, prompt }); },
    ...overrides,
  };

  return {
    runtime: createServeRuntime(deps),
    deps,
    queue,
    responses,
    pushes,
    events,
    turns,
    created,
    sessionProjects,
    notes,
    /** Simulate the index socket being replaced under us. */
    bumpGeneration: () => { generation += 1; },
  };
}

/** The local host's runtime over the same fake queue, with in-memory session records. */
function makeHostRuntime(overrides: Partial<HostRuntimeDeps> = {}) {
  const queue = overrides.queue ?? fakeQueue();
  const events: Array<{ event: string; fields?: Record<string, unknown> }> = [];
  const sessions = new Map<string, Record<string, unknown>>();
  const deps: HostRuntimeDeps = {
    hostId: 'host-test',
    queue,
    log: (event, fields) => { events.push({ event, fields }); },
    now: () => 1_700_000_000_000,
    createSession: vi.fn(async (input) => {
      const id = `session-${sessions.size + 1}`;
      sessions.set(id, input.metadata);
      return { id };
    }),
    getSessionProjectId: async (sessionId) => (sessions.has(sessionId) ? 'prj' : null),
    resolveSessionWorkspace: async (sessionId) => (sessions.has(sessionId) ? '/workspace' : null),
    findSessionByCreateRequest: async (requestId) => [...sessions].find(([, m]) => (m.createRequest as CreateRequestRecord | undefined)?.requestId === requestId)?.[0] ?? null,
    getCreateRequest: async (sessionId) => (sessions.get(sessionId)?.createRequest as CreateRequestRecord | undefined) ?? null,
    listUnqueuedCreateRequests: async () => [],
    runTurn: vi.fn(async (input) => { input.onTurnStarted({ cancel: async () => {} }); return {}; }),
    ...overrides,
  };
  return { runtime: createHostRuntime(deps), deps, queue, events, sessions };
}

it('awaits queue publication before the next execution and reports failed outcomes with reasons', async () => {
  let finishQueue!: (value: { published: false; reason: string }) => void;
  const pendingQueue = new Promise<{ published: false; reason: string }>((resolve) => { finishQueue = resolve; });
  const pushChange = vi.fn(async (_sessionId, change) => {
    if (change.metadata.queuedPrompts) return pendingQueue;
    return { published: false, reason: 'execution disconnected' };
  });
  const f = makeRuntime({ sync: { pushChange } });
  f.sessionProjects.set('s1', PROJECT_ID);
  for (const id of ['q1', 'q2']) f.queue.offer({ id, sessionId: 's1', prompt: id, createdAt: 1 });
  await f.runtime.recoverPersistedQueue();
  await vi.waitFor(() => expect(pushChange).toHaveBeenCalledWith('s1', expect.objectContaining({ metadata: expect.objectContaining({ queuedPrompts: expect.any(Array) }) })));
  expect(f.turns).toHaveLength(1);
  finishQueue({ published: false, reason: 'queue disconnected' });
  await f.runtime.idle();
  expect(f.turns).toHaveLength(2);
  expect(f.events).toEqual(expect.arrayContaining([
    { event: 'queue-publish-failed', fields: expect.objectContaining({ sessionId: 's1', reason: 'queue disconnected' }) },
    { event: 'execution-state-not-published', fields: expect.objectContaining({ sessionId: 's1', reason: 'execution disconnected' }) },
  ]));
});

function request(overrides: Partial<CreateSessionRequest> = {}): CreateSessionRequest {
  return {
    requestId: 'req-1',
    projectId: PROJECT_ID,
    targetDeviceId: DEVICE_ID,
    timestamp: 1_700_000_000_000,
    ...overrides,
  };
}

describe('remote composer routing', () => {
  it('returns workspace context only for the targeted host and its owned session', async () => {
    const sendSessionControlMessage = vi.fn(async () => {});
    const workspaceContext = vi.fn(async () => ({encrypted: 'cipher', iv: 'nonce'}));
    const f = makeRuntime({workspaceContext, sync: {pushChange: vi.fn(), sendSessionControlMessage}});
    f.sessionProjects.set('owned', PROJECT_ID);
    const message: SessionControlMessage = {sessionId: 'owned', type: 'workspace-context-request', targetDeviceId: DEVICE_ID, sentByDeviceId: 'viewer', sentBy: 'desktop', timestamp: 1, payload: {requestId: 'request'}};
    await f.runtime.handleSessionControlMessage({...message, targetDeviceId: 'other'});
    await f.runtime.handleSessionControlMessage({...message, sessionId: 'foreign'});
    expect(workspaceContext).not.toHaveBeenCalled();
    await f.runtime.handleSessionControlMessage(message);
    expect(workspaceContext).toHaveBeenCalledWith(CHECKOUT_DIR);
    expect(sendSessionControlMessage).toHaveBeenCalledWith(expect.objectContaining({targetDeviceId: 'viewer', sentByDeviceId: DEVICE_ID, sessionId: 'owned', payload: {encrypted: 'cipher', iv: 'nonce', requestId: 'request'}}));
  });
  it('publishes preparation failures in the transcript and releases Working', async () => {
    const noteFailed = vi.fn(async () => {});
    const f = makeRuntime({noteFailed, runTurn: vi.fn(async () => {throw new Error('Attachment could not be decrypted');})});
    f.sessionProjects.set('owned', PROJECT_ID);
    await f.runtime.handleIndexChange('owned', {queuedPrompts: [{id: 'bad', prompt: 'Read image', timestamp: 1}]});
    await f.runtime.idle();
    expect(noteFailed).toHaveBeenCalledWith('owned', 'Read image', 'Attachment could not be decrypted');
    expect(f.pushes).toContainEqual({sessionId: 'owned', change: {type: 'metadata_updated', metadata: {isExecuting: false}}});
  });

  it('carries attachments/options to the owned turn without touching another host session', async () => {
    const runTurn = vi.fn(async () => ({}));
    const f = makeRuntime({runTurn});
    const attachment = {id: 'image', filename: 'image.png', mimeType: 'image/png', size: 4, encryptedData: 'cipher', iv: 'nonce'};
    await f.runtime.handleCreateSessionRequest({requestId: 'request', projectId: PROJECT_ID, targetDeviceId: DEVICE_ID, timestamp: 1});
    const queuedPrompts = [{id: 'with-image', prompt: 'Read it', timestamp: 2, attachments: [attachment], options: {mode: 'planning' as const}}];
    await f.runtime.handleIndexChange('not-owned', {queuedPrompts});
    await f.runtime.handleIndexChange('session-1', {queuedPrompts});
    await f.runtime.idle();
    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({sessionId: 'session-1', workspacePath: CHECKOUT_DIR, attachments: [attachment], options: {mode: 'planning'}}));
  });
});

describe('serve: create-session requests', () => {
  it('clones the mapped repo, hosts the session under the requester projectId, and runs the initial prompt', async () => {
    const harness = makeRuntime();
    await harness.runtime.handleCreateSessionRequest(
      request({ initialPrompt: 'summarize the README', model: 'claude-code:opus' }),
    );
    await harness.runtime.idle();

    expect(harness.deps.ensureCheckout).toHaveBeenCalledWith(MAPPING);

    // The session is filed under the REQUESTER's path so the desktop groups it
    // with that project; the checkout dir is only ever the agent's cwd.
    expect(harness.created).toEqual([
      expect.objectContaining({
        projectId: PROJECT_ID,
        provider: 'claude-code',
        model: 'claude-code:opus',
        hostDeviceId: DEVICE_ID,
      }),
    ]);
    expect(harness.turns).toEqual([
      { sessionId: 'session-1', workspacePath: CHECKOUT_DIR, prompt: 'summarize the README' },
    ]);

    expect(harness.responses).toEqual([
      { requestId: 'req-1', success: true, sessionId: 'session-1' },
    ]);
  });

  it('answers before the turn runs, so a slow turn cannot time the requester out', async () => {
    let released: () => void;
    const turnStarted = new Promise<void>((resolve) => { released = resolve; });
    const harness = makeRuntime({
      runTurn: async (input) => {
        input.onTurnStarted({ cancel: async () => {} });
        released();
        await new Promise((resolve) => setTimeout(resolve, 50));
        return {};
      },
    });

    await harness.runtime.handleCreateSessionRequest(request({ initialPrompt: 'go' }));
    await turnStarted;

    // Response already delivered while the turn is still streaming.
    expect(harness.responses).toEqual([
      { requestId: 'req-1', success: true, sessionId: 'session-1' },
    ]);
    await harness.runtime.idle();
  });

  it('refuses an unmapped projectId with the reason, and creates nothing', async () => {
    const harness = makeRuntime();
    await harness.runtime.handleCreateSessionRequest(
      request({ projectId: '/Users/someone/sources/other-repo' }),
    );

    expect(harness.responses).toEqual([
      {
        requestId: 'req-1',
        success: false,
        error: expect.stringContaining('no workspace mapping for project /Users/someone/sources/other-repo'),
      },
    ]);
    expect(harness.deps.createSession).not.toHaveBeenCalled();
    expect(harness.deps.ensureCheckout).not.toHaveBeenCalled();
  });

  it('refuses when the checkout fails rather than creating a session with no tree', async () => {
    const harness = makeRuntime({
      ensureCheckout: async () => { throw new Error('fatal: could not read Username'); },
    });
    await harness.runtime.handleCreateSessionRequest(request());

    expect(harness.responses[0]).toMatchObject({
      success: false,
      error: expect.stringContaining('fatal: could not read Username'),
    });
    expect(harness.deps.createSession).not.toHaveBeenCalled();
  });

  it('ignores a request targeted at another device and answers a redelivered one only once', async () => {
    const harness = makeRuntime();

    await harness.runtime.handleCreateSessionRequest(request({ targetDeviceId: 'someone-elses-laptop' }));
    expect(harness.responses).toEqual([]);
    expect(harness.deps.createSession).not.toHaveBeenCalled();

    await harness.runtime.handleCreateSessionRequest(request());
    await harness.runtime.handleCreateSessionRequest(request());
    await harness.runtime.idle();

    // A redelivered broadcast must not produce a second session or a second
    // checkout for the same requestId.
    expect(harness.deps.createSession).toHaveBeenCalledTimes(1);
    expect(harness.responses).toHaveLength(1);
  });

  it('refuses a request whose projectId could not be decrypted', async () => {
    const harness = makeRuntime();
    // CollabV3Sync substitutes 'unknown' when decryption fails -- a key
    // mismatch, which is not the same failure as a missing mapping.
    await harness.runtime.handleCreateSessionRequest(request({ projectId: 'unknown' }));

    expect(harness.responses[0]).toMatchObject({
      success: false,
      error: expect.stringContaining('could not be read'),
    });
  });
});

describe('serve: queued prompts', () => {
  it('runs each queued prompt exactly once across redelivery and republishes the remaining queue', async () => {
    const harness = makeRuntime();
    harness.sessionProjects.set('session-1', PROJECT_ID);

    const queued = [
      { id: 'p1', prompt: 'first', timestamp: 10 },
      { id: 'p2', prompt: 'second', timestamp: 20 },
    ];
    await harness.runtime.handleIndexChange('session-1', { queuedPrompts: queued });
    await harness.runtime.idle();

    // The same broadcast replays on every reconnect.
    await harness.runtime.handleIndexChange('session-1', { queuedPrompts: queued });
    await harness.runtime.idle();

    expect(harness.turns.map((turn) => turn.prompt)).toEqual(['first', 'second']);

    // Each drained prompt republishes what is left, ending at an empty queue so
    // the requester's "N queued" indicator clears.
    const published = harness.pushes.filter(push => 'queuedPrompts' in (push.change as { metadata: object }).metadata).map((push) => (push.change as {
      metadata: { queuedPrompts: Array<{ id: string }> };
    }).metadata.queuedPrompts.map((entry) => entry.id));
    expect(published).toEqual([['p2'], []]);
  });

  it('ignores queued prompts for a session this node does not host', async () => {
    const harness = makeRuntime();
    await harness.runtime.handleIndexChange('someone-elses-session', {
      queuedPrompts: [{ id: 'p1', prompt: 'first', timestamp: 10 }],
    });
    await harness.runtime.idle();

    expect(harness.turns).toEqual([]);
  });

  it('records a failed turn and keeps draining the rest of the queue', async () => {
    const queue = fakeQueue();
    const harness = makeRuntime({
      queue,
      runTurn: async (input) => {
        input.onTurnStarted({ cancel: async () => {} });
        return input.prompt === 'first' ? { error: 'provider exploded' } : {};
      },
    });
    harness.sessionProjects.set('session-1', PROJECT_ID);

    await harness.runtime.handleIndexChange('session-1', {
      queuedPrompts: [
        { id: 'p1', prompt: 'first', timestamp: 10 },
        { id: 'p2', prompt: 'second', timestamp: 20 },
      ],
    });
    await harness.runtime.idle();

    expect(queue.statuses.get('p1')).toBe('failed:provider exploded');
    expect(queue.statuses.get('p2')).toBe('completed');
  });
});

describe('serve: single submission path for the initial prompt', () => {
  it('runs the initial prompt directly, recorded as already satisfied', async () => {
    const queue = fakeQueue();
    const harness = makeRuntime({ queue });

    await harness.runtime.handleCreateSessionRequest(request({ initialPrompt: 'do the thing' }));
    await harness.runtime.idle();

    expect(harness.turns.map((turn) => turn.prompt)).toEqual(['do the thing']);
    // Never pending -- it is not drained, it is run. But it IS recorded, under
    // an id derived from the requestId, so a replayed copy has something
    // durable to collide with.
    expect(queue.listPendingSessions()).toEqual([]);
    expect(queue.statuses.get('request:req-1')).toBe('completed');
  });

  it('skips a queued copy carrying the submission id, however late it arrives', async () => {
    let clock = 1_700_000_000_000;
    const harness = makeRuntime({ now: () => clock });

    await harness.runtime.handleCreateSessionRequest(request({ initialPrompt: 'do the thing' }));
    await harness.runtime.idle();

    // An hour later -- far outside any window a heuristic would have used.
    // Identity does not expire.
    clock += 3_600_000;
    await harness.runtime.handleIndexChange('session-1', {
      queuedPrompts: [{ id: 'request:req-1', prompt: 'do the thing', timestamp: clock }],
    });
    await harness.runtime.idle();

    expect(harness.turns.map((turn) => turn.prompt)).toEqual(['do the thing']);
    expect(harness.events.map((entry) => entry.event)).toContain('initial-prompt-duplicate-skipped');
  });

  it('runs a deliberate repeat of the same words as its own submission', async () => {
    const harness = makeRuntime();

    await harness.runtime.handleCreateSessionRequest(request({ initialPrompt: 'again' }));
    await harness.runtime.idle();

    // The user meant it twice, seconds apart. A text-and-clock heuristic
    // swallowed this; identity does not -- a different id is a different ask.
    await harness.runtime.handleIndexChange('session-1', {
      queuedPrompts: [{ id: 'user-typed-again', prompt: 'again', timestamp: 1_700_000_001_000 }],
    });
    await harness.runtime.idle();

    expect(harness.turns.map((turn) => turn.prompt)).toEqual(['again', 'again']);
  });
});

describe('serve: claims are bound to the socket that received them', () => {
  it('abandons a claim when the index socket is replaced mid-clone', async () => {
    const harness = makeRuntime({
      ensureCheckout: async () => {
        // The twelve-minute credential rotation lands here.
        harness.bumpGeneration();
        return 'cloned' as const;
      },
    });

    await harness.runtime.handleCreateSessionRequest(request({ initialPrompt: 'go' }));
    await harness.runtime.idle();

    // The server already told the requester the host vanished. Answering and
    // running now produces a turn nobody is listening to.
    expect(harness.responses).toEqual([]);
    expect(harness.deps.createSession).not.toHaveBeenCalled();
    expect(harness.turns).toEqual([]);
    expect(harness.events.map((entry) => entry.event)).toContain('claim-abandoned');
  });

  it('binds to the generation at RECEIPT, not the one it sees on delivery', async () => {
    // The provider decrypts a broadcast asynchronously and the socket can go
    // away during that await. Sampling the generation here reads the NEW
    // socket's, so every later check compares new-against-new and passes --
    // the node runs a turn against a claim the server already released.
    const harness = makeRuntime();
    harness.bumpGeneration();

    await harness.runtime.handleCreateSessionRequest(
      request({ initialPrompt: 'go', receiptGeneration: 0 }),
    );
    await harness.runtime.idle();

    expect(harness.responses).toEqual([]);
    expect(harness.deps.createSession).not.toHaveBeenCalled();
    expect(harness.turns).toEqual([]);
    expect(harness.events.some((entry) => entry.event === 'claim-abandoned')).toBe(true);
  });

  it('lets the requester retry an abandoned claim that created nothing', async () => {
    // The requestId is only "handled" once something exists for it. Suppressing
    // a retry as a duplicate after abandoning the claim leaves the requester
    // waiting on a session nobody will ever create.
    const harness = makeRuntime();
    harness.bumpGeneration();

    await harness.runtime.handleCreateSessionRequest(
      request({ initialPrompt: 'go', receiptGeneration: 0 }),
    );
    await harness.runtime.idle();
    expect(harness.responses).toEqual([]);

    // Re-delivered on the socket that now holds the claim.
    await harness.runtime.handleCreateSessionRequest(
      request({ initialPrompt: 'go', receiptGeneration: 1 }),
    );
    await harness.runtime.idle();

    expect(harness.responses).toEqual([
      { requestId: 'req-1', success: true, sessionId: 'session-1' },
    ]);
    expect(harness.turns.map((turn) => turn.prompt)).toEqual(['go']);
  });

  it('abandons a claim when the socket is replaced during createSession', async () => {
    // The window the earlier check missed: `createSession` writes to the
    // database and publishes an index entry, and the rotation lands inside it.
    const harness = makeRuntime();
    harness.deps.createSession = async (input) => {
      harness.bumpGeneration();
      harness.sessionProjects.set('session-1', input.projectId);
      return { id: 'session-1' };
    };

    await harness.runtime.handleCreateSessionRequest(request({ initialPrompt: 'go' }));
    await harness.runtime.idle();

    // The session exists locally -- it cannot be un-created -- but the response
    // would be rejected by the server, so neither it nor the turn goes out.
    expect(harness.responses).toEqual([]);
    expect(harness.turns).toEqual([]);
    expect(harness.events.map((entry) => entry.event)).toContain('claim-abandoned');
  });
});

describe('serve: checkout confinement on every execution path', () => {
  it('refuses to run a queued turn in a checkout that is no longer confined', async () => {
    // The workspaces file is re-read from disk on every resolution, so the
    // mapping in force for a follow-up turn is not necessarily the one the
    // session was created against. A queued turn runs no git at all, so
    // `ensureCheckout`'s validation never sees this path.
    const harness = makeRuntime({
      confineCheckout: (mapping) => {
        if (mapping.checkoutDir !== CHECKOUT_DIR) {
          throw new Error(`invalid checkoutDir "${mapping.checkoutDir}": outside the checkout root`);
        }
        return mapping.checkoutDir;
      },
    });

    await harness.runtime.handleCreateSessionRequest(request());
    await harness.runtime.idle();

    harness.deps.loadWorkspaces = () => [{ ...MAPPING, checkoutDir: '/etc' }];
    await harness.runtime.handleIndexChange('session-1', {
      queuedPrompts: [{ id: 'q1', prompt: 'rm the thing', timestamp: 1 }],
    });
    await harness.runtime.idle();

    expect(harness.turns).toEqual([]);
    expect(harness.events.some((entry) => entry.event === 'drain-skipped')).toBe(true);
  });
});

describe('serve: restart recovery', () => {
  it('drives prompts the previous process left pending', async () => {
    const queue = fakeQueue();
    queue.seed({ id: 'p1', sessionId: 'session-1', prompt: 'unfinished', createdAt: 10 }, 'pending');

    const harness = makeRuntime({ queue });
    harness.sessionProjects.set('session-1', PROJECT_ID);

    await harness.runtime.recoverPersistedQueue();
    await harness.runtime.idle();

    // Nothing re-broadcasts a prompt the server considers delivered, so without
    // this the row sits pending forever and the user waits on a dead session.
    expect(harness.turns.map((turn) => turn.prompt)).toEqual(['unfinished']);
  });

  it('fails an interrupted turn with a transcript note instead of replaying it', async () => {
    const queue = fakeQueue();
    queue.seed({ id: 'p1', sessionId: 'session-1', prompt: 'half done', createdAt: 10 }, 'executing');

    const harness = makeRuntime({ queue });
    harness.sessionProjects.set('session-1', PROJECT_ID);

    await harness.runtime.recoverPersistedQueue();
    await harness.runtime.idle();

    // A turn's side effects are not once-only: files were written and commands
    // ran. Re-running is a second uncoordinated attempt, not a retry.
    expect(harness.turns).toEqual([]);
    expect(queue.statuses.get('p1')).toBe('failed:interrupted');
    expect(harness.notes).toEqual([{ sessionId: 'session-1', prompt: 'half done' }]);
    expect(harness.events.map((entry) => entry.event)).toContain('prompt-interrupted');
  });
});

describe('serve: shutdown', () => {
  it('stops intake and cancels streaming turns', async () => {
    const cancel = vi.fn(async () => {});
    let turnStarted: () => void;
    const started = new Promise<void>((resolve) => { turnStarted = resolve; });
    let finishTurn: () => void;
    const finished = new Promise<void>((resolve) => { finishTurn = resolve; });

    const harness = makeRuntime({
      runTurn: async (input) => {
        input.onTurnStarted({ cancel });
        turnStarted();
        await finished;
        return {};
      },
    });
    harness.sessionProjects.set('session-1', PROJECT_ID);

    void harness.runtime.handleIndexChange('session-1', {
      queuedPrompts: [{ id: 'p1', prompt: 'long', timestamp: 1 }],
    });
    await started;

    harness.runtime.stopIntake();
    await harness.runtime.cancelAll();
    expect(cancel).toHaveBeenCalledTimes(1);

    // Intake is closed: a request arriving during shutdown must not start work
    // we are about to abandon.
    await harness.runtime.handleCreateSessionRequest(request({ requestId: 'late' }));
    expect(harness.deps.createSession).not.toHaveBeenCalled();

    finishTurn!();
    await harness.runtime.idle();
  });

  it('waits for transcript publication before reporting idle', async () => {
    const flushTranscripts = vi.fn(async () => 0);
    const harness = makeRuntime({ flushTranscripts });
    harness.sessionProjects.set('session-1', PROJECT_ID);

    await harness.runtime.handleIndexChange('session-1', {
      queuedPrompts: [{ id: 'p1', prompt: 'go', timestamp: 1 }],
    });
    await harness.runtime.idle();

    // A row written locally but never published is a turn the user cannot see
    // from any device they own.
    expect(flushTranscripts).toHaveBeenCalled();
  });
});

describe('serve: session control', () => {
  function control(overrides: Partial<SessionControlMessage>): SessionControlMessage {
    return {
      sessionId: 'session-1',
      type: 'cancel',
      timestamp: 1,
      sentBy: 'mobile',
      ...overrides,
    };
  }

  it('cancels the turn that is actually streaming', async () => {
    const cancel = vi.fn(async () => {});
    let turnStarted: () => void;
    const started = new Promise<void>((resolve) => { turnStarted = resolve; });
    let finishTurn: () => void;
    const finished = new Promise<void>((resolve) => { finishTurn = resolve; });

    const harness = makeRuntime({
      runTurn: async (input) => {
        input.onTurnStarted({ cancel });
        turnStarted();
        await finished;
        return {};
      },
    });
    harness.sessionProjects.set('session-1', PROJECT_ID);

    void harness.runtime.handleIndexChange('session-1', {
      queuedPrompts: [{ id: 'p1', prompt: 'long', timestamp: 1 }],
    });
    await started;

    await harness.runtime.handleSessionControlMessage(control({}));
    expect(harness.pushes).toContainEqual({ sessionId: 'session-1', change: { type: 'metadata_updated', metadata: { isExecuting: true } } });
    expect(cancel).toHaveBeenCalledTimes(1);

    finishTurn!();
    await harness.runtime.idle();
    expect(harness.pushes).toContainEqual({ sessionId: 'session-1', change: { type: 'metadata_updated', metadata: { isExecuting: false } } });
  });

  it('records a cancel that lands while the turn publishes its execution state, and recovery leaves it cancelled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'serve-early-cancel-'));
    const file = join(dir, 'nimbalyst.sqlite');
    let db = openDatabase(file).db;
    db.prepare(`INSERT INTO ai_sessions (id, provider) VALUES ('session-1', 'claude-code')`).run();
    const published = deferred();
    const releasePublish = deferred();
    const harness = makeRuntime({
      queue: createQueuedPromptStore(db),
      sync: {
        pushChange: async (_sessionId, change) => {
          if ((change as { metadata?: { isExecuting?: boolean } }).metadata?.isExecuting === true) {
            published.resolve();
            await releasePublish.promise;
          }
        },
        sendCreateSessionResponse: async () => {},
      },
    });
    harness.sessionProjects.set('session-1', PROJECT_ID);
    try {
      void harness.runtime.handleIndexChange('session-1', { queuedPrompts: [{ id: 'p1', prompt: 'early', timestamp: 1 }] });
      await published.promise;
      await harness.runtime.handleSessionControlMessage(control({}));
      releasePublish.resolve();
      await harness.runtime.idle();

      expect(harness.turns).toEqual([]);
      expect(harness.queue.get('p1')).toMatchObject({ status: 'failed', errorMessage: 'Stopped by the user' });
      // Nothing is left active: a second cancel finds no turn.
      await harness.runtime.handleSessionControlMessage(control({}));
      expect(harness.events.at(-1)).toEqual({ event: 'cancel-ignored', fields: { sessionId: 'session-1', reason: 'no active turn' } });

      // Reopen: the row is terminal, so recovery neither re-runs it nor calls it a restart.
      db.close();
      db = openDatabase(file).db;
      const reopened = makeRuntime({ queue: createQueuedPromptStore(db) });
      reopened.sessionProjects.set('session-1', PROJECT_ID);
      await reopened.runtime.recoverPersistedQueue();
      await reopened.runtime.idle();
      expect(reopened.turns).toEqual([]);
      expect(reopened.notes).toEqual([]);
      expect(reopened.queue.get('p1')).toMatchObject({ status: 'failed', errorMessage: 'Stopped by the user' });
    } finally {
      releasePublish.resolve();
      db.close();
    }
  });

  it('delivers every cancel to a turn that has its handle, and logs a cancel only when it reached something', async () => {
    const started = deferred();
    const finish = deferred();
    let calls = 0;
    // The first delivery fails; a repeat must still reach the handle, as it did before the executor.
    const cancel = vi.fn(async () => { calls += 1; if (calls === 1) throw new Error('interrupt failed'); finish.resolve(); });
    const harness = makeRuntime({
      runTurn: async (input) => {
        input.onTurnStarted({ cancel });
        started.resolve();
        await finish.promise;
        return {};
      },
    });
    harness.sessionProjects.set('session-1', PROJECT_ID);
    void harness.runtime.handleIndexChange('session-1', { queuedPrompts: [{ id: 'p1', prompt: 'long', timestamp: 1 }] });
    await started.promise;
    await harness.runtime.handleSessionControlMessage(control({}));
    await harness.runtime.handleSessionControlMessage(control({}));
    await harness.runtime.idle();
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(harness.events.filter((e) => e.event === 'turn-cancelled' || e.event === 'cancel-failed').map((e) => e.event))
      .toEqual(['turn-cancelled', 'cancel-failed', 'turn-cancelled']);

    // cancelAll reaches the handle on every pass too.
    const again = deferred();
    const allCancel = vi.fn(async () => {});
    const second = makeRuntime({
      runTurn: async (input) => { input.onTurnStarted({ cancel: allCancel }); again.resolve(); await new Promise<void>(() => {}); return {}; },
    });
    second.sessionProjects.set('session-1', PROJECT_ID);
    void second.runtime.handleIndexChange('session-1', { queuedPrompts: [{ id: 'p1', prompt: 'long', timestamp: 1 }] });
    await again.promise;
    await second.runtime.cancelAll();
    await second.runtime.cancelAll();
    expect(allCancel).toHaveBeenCalledTimes(2);

    // Before the handle exists, a repeat has nothing new to do and says so.
    const publishing = deferred();
    const releasePublish = deferred();
    const third = makeRuntime({
      sync: {
        pushChange: async (_sessionId, change) => {
          if ((change as { metadata?: { isExecuting?: boolean } }).metadata?.isExecuting === true) { publishing.resolve(); await releasePublish.promise; }
        },
      },
    });
    third.sessionProjects.set('session-1', PROJECT_ID);
    void third.runtime.handleIndexChange('session-1', { queuedPrompts: [{ id: 'p1', prompt: 'early', timestamp: 1 }] });
    await publishing.promise;
    await third.runtime.handleSessionControlMessage(control({}));
    await third.runtime.handleSessionControlMessage(control({}));
    releasePublish.resolve();
    await third.runtime.idle();
    expect(third.turns).toEqual([]);
    expect(third.events.filter((e) => e.event === 'turn-cancelled' || e.event === 'cancel-ignored').map((e) => e.event))
      .toEqual(['turn-cancelled', 'cancel-ignored']);
  });

  it('reaches the handle of a turn that failed while its failure is still being noted, by cancel and by cancelAll', async () => {
    for (const via of ['cancel', 'cancelAll'] as const) {
      const noting = deferred();
      const releaseNote = deferred();
      const cancel = vi.fn(async () => {});
      const harness = makeRuntime({
        runTurn: async (input) => {
          input.onTurnStarted({ cancel });
          throw new Error('provider crashed');
        },
        noteFailed: async () => { noting.resolve(); await releaseNote.promise; },
      });
      harness.sessionProjects.set('session-1', PROJECT_ID);
      void harness.runtime.handleIndexChange('session-1', { queuedPrompts: [{ id: 'p1', prompt: 'boom', timestamp: 1 }] });
      await noting.promise;
      if (via === 'cancel') await harness.runtime.handleSessionControlMessage(control({}));
      else await harness.runtime.cancelAll();
      releaseNote.resolve();
      await harness.runtime.idle();
      expect(cancel, via).toHaveBeenCalledTimes(1);
      if (via === 'cancel') expect(harness.events.map((e) => e.event)).toContain('turn-cancelled');
      // Reaching the handle records nothing: the row keeps the failure.
      expect(harness.queue.get('p1'), via).toMatchObject({ status: 'failed', errorMessage: 'provider crashed' });
    }
  });

  it('logs an unsupported control kind instead of throwing', async () => {
    const harness = makeRuntime();
    await harness.runtime.handleSessionControlMessage(control({ type: 'prompt_response' }));
    await harness.runtime.handleSessionControlMessage(control({ type: 'cancel' }));

    expect(harness.events.map((entry) => entry.event)).toEqual([
      'control-unsupported',
      'cancel-ignored',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Host session operations over a pipe
// ---------------------------------------------------------------------------

/** A transcript held in memory with the same keyset semantics as the SQLite reader. */
function fakeTranscript(commits: CommitNotifier) {
  const rows: TranscriptRow[] = [];
  let seq = 0;
  let clock = 1_700_000_000_000;
  /** The highest row any `readAfter` has returned: proof the host has scanned that far. */
  let scannedTo = 0;
  const source: TranscriptSource = {
    headSeq: (sessionId) => rows.filter((row) => (row as TranscriptRow & { sessionId: string }).sessionId === sessionId).at(-1)?.seq ?? 0,
    readAfter: (sessionId, afterSeq, limit) => {
      const read = rows.filter((row) => (row as TranscriptRow & { sessionId: string }).sessionId === sessionId && row.seq > afterSeq).slice(0, limit);
      scannedTo = Math.max(scannedTo, read.at(-1)?.seq ?? 0);
      return read;
    },
    readBefore: (sessionId, beforeSeq, limit) => {
      const below = rows.filter((row) => (row as TranscriptRow & { sessionId: string }).sessionId === sessionId && row.seq < beforeSeq);
      return below.slice(Math.max(0, below.length - limit));
    },
    hasRow: (sessionId, s, createdAt) => rows.some((row) => (row as TranscriptRow & { sessionId: string }).sessionId === sessionId && row.seq === s && row.createdAt === createdAt),
  };
  return {
    source,
    rows: (sessionId: string) => rows.filter((row) => (row as TranscriptRow & { sessionId: string }).sessionId === sessionId),
    scannedTo: () => scannedTo,
    lastSeq: () => seq,
    commit(sessionId: string, text: string, options: { hidden?: boolean } = {}) {
      // Sparse ids, as a shared table across sessions produces.
      seq += 2;
      rows.push(Object.assign({ seq, createdAt: clock += 10, source: 'claude-code', direction: 'output', content: text, hidden: options.hidden ?? false }, { sessionId }));
      commits.notify(sessionId);
    },
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

/**
 * A host over `makeHostRuntime`: the host runtime over the same fake queue every
 * other test here uses, with in-memory session and transcript
 * readers behind the backend. `gates` holds a turn open until the test
 * releases it.
 */
function makeHost(options: {
  bootId?: string;
  decisions?: HostDecisionPort;
  /** Replaces the gated turn runner below. */
  runTurn?: HostRuntimeDeps['runTurn'];
  /** Replaces the (otherwise absent) publication, to hold a turn inside its execution-state publish. */
  pushChange?: NonNullable<HostRuntimeDeps['sync']>['pushChange'];
} = {}) {
  const commits = createCommitNotifier();
  const transcript = fakeTranscript(commits);
  const sessions = new Map<string, { metadata: Record<string, unknown>; workspacePath: string; createdAt: number }>();
  const executions: string[] = [];
  const gates = new Map<string, ReturnType<typeof deferred>>();
  const turnRows = new Map<string, number>();
  const stateDir = mkdtempSync(join(tmpdir(), 'nimbalyst-host-'));
  const projectDir = join(stateDir, 'project');
  mkdirSync(projectDir);

  const f = makeHostRuntime({
    createSession: vi.fn(async (input) => {
      const id = `session-${sessions.size + 1}`;
      sessions.set(id, { metadata: input.metadata ?? {}, workspacePath: input.projectId, createdAt: Date.now() });
      return { id };
    }),
    getSessionProjectId: async (sessionId) => (sessions.get(sessionId)?.metadata.hostProjectId as string | undefined) ?? null,
    resolveSessionWorkspace: async (sessionId) => sessions.get(sessionId)?.workspacePath ?? null,
    findSessionByCreateRequest: async (requestId) => [...sessions].find(([, s]) => (s.metadata.createRequest as CreateRequestRecord | undefined)?.requestId === requestId)?.[0] ?? null,
    getCreateRequest: async (sessionId) => (sessions.get(sessionId)?.metadata.createRequest as CreateRequestRecord | undefined) ?? null,
    listUnqueuedCreateRequests: async () => [...sessions].flatMap(([sessionId, s]) => {
      const createRequest = s.metadata.createRequest as CreateRequestRecord | undefined;
      return createRequest?.initialPrompt && !f.queue.get(createRequest.initialPrompt.promptId) ? [{ sessionId, createRequest }] : [];
    }),
    ...(options.pushChange ? { sync: { pushChange: options.pushChange } } : {}),
    runTurn: options.runTurn ?? vi.fn(async (input) => {
      executions.push(input.prompt);
      input.onTurnStarted({ cancel: async () => { gates.get(input.prompt)?.resolve(); } });
      const count = turnRows.get(input.prompt) ?? 2;
      for (let i = 1; i <= count; i++) transcript.commit(input.sessionId, `${input.prompt}: ${i}`);
      await gates.get(input.prompt)?.promise;
      transcript.commit(input.sessionId, `${input.prompt}: done`);
      return {};
    }),
  });

  const index: HostSessionIndex = {
    exists: (sessionId) => sessions.has(sessionId),
    list: ({ hostProjectId, offset, limit }) => [...sessions]
      .filter(([, s]) => !hostProjectId || s.metadata.hostProjectId === hostProjectId)
      .reverse()
      .slice(offset, offset + limit)
      .map(([sessionId, s]) => ({ sessionId, hostProjectId: String(s.metadata.hostProjectId), title: 'New conversation', provider: 'claude-code', createdAt: s.createdAt, updatedAt: s.createdAt })),
    findByCreateRequest: (requestId) => [...sessions].find(([, s]) => (s.metadata.createRequest as CreateRequestRecord | undefined)?.requestId === requestId)?.[0] ?? null,
  };

  const backend = createHostBackend({
    hostId: 'host-test', hostName: 'test host', version: '0.0.0', platform: 'test',
    epoch: () => 'm:epoch-1',
    runtime: f.runtime, queue: f.queue,
    projects: createProjectRegistry(stateDir),
    sessions: index,
    transcript: transcript.source,
    commits,
    ...(options.decisions ? { decisions: { broker: options.decisions, kinds: ['askUserQuestion'] } } : {}),
  });
  const responder = createHostResponder({ backend, bootId: options.bootId ?? 'boot-1' });

  /** A fresh pipe pair into this host. `hooks` see each frame before the responder does. */
  function connect(hooks: { beforeHost?: (frame: HostFrame) => void; afterHostSend?: (frame: HostFrame) => void } = {}) {
    const pair = createMemoryPipePair();
    const hostSide: HostPipe = {
      get closed() { return pair.host.closed; },
      send(frame) {
        const outcome = pair.host.send(frame);
        hooks.afterHostSend?.(frame);
        return outcome;
      },
      onFrame: (cb) => pair.host.onFrame((frame) => { hooks.beforeHost?.(frame); cb(frame); }),
      onClose: (cb) => pair.host.onClose(cb),
      close: (reason) => pair.host.close(reason),
    };
    responder.attach(hostSide);
    return pair;
  }

  return { ...f, commits, transcript, sessions, executions, gates, turnRows, backend, responder, stateDir, projectDir, connect };
}

function clientFor(connectPipe: () => Promise<HostPipe>, store = createMemoryHostClientStore()) {
  const client = createHostClient({
    connect: connectPipe,
    store,
    client: { name: 'test', version: '0.0.0', instanceId: 'instance' },
    hostLabel: 'test host',
  });
  const events: HostClientEvent[] = [];
  client.onEvent((event) => events.push(event));
  return { client, store, events };
}

describe('host session operations', () => {
  it('reconnects to a session on a local host and loses nothing', async () => {
    const host = makeHost();
    host.gates.set('second', deferred());
    host.turnRows.set('second', 120);

    // Client A: connects once, then cannot reach the host again.
    const pairA = host.connect();
    let aConnected = false;
    const a = clientFor(async () => {
      if (aConnected) throw new Error('unreachable');
      aConnected = true;
      return pairA.client;
    });
    a.client.start();
    await a.client.whenReady();
    const { projectId } = await a.client.request<{ projectId: string }>({ type: 'registerProject', requestId: 'reg-1', path: host.projectDir });
    const created = await a.client.createSession({ projectId, provider: 'claude-code', initialPrompt: { text: 'first' }, requestId: 'create-1' });
    expect(created).toMatchObject({ created: true, initialPromptId: 'request:create-1' });
    await vi.waitFor(() => expect(host.transcript.rows(created.sessionId).map((row) => row.content)).toContain('first: done'));

    // A caches what exists so far, then submits; the reply is lost and the pipe closes.
    a.client.openSession(created.sessionId);
    await vi.waitFor(() => expect(a.client.range(created.sessionId)?.rows.at(-1)?.content).toBe('first: done'));
    pairA.faults.dropNext('toClient', (frame) => frame.type === 'reply' && frame.ok && (frame.result as { promptId?: string })?.promptId === 'p-second', { thenClose: true });
    void a.client.submitPrompt({ sessionId: created.sessionId, text: 'second', promptId: 'p-second' }).catch(() => {});
    await vi.waitFor(() => expect(pairA.client.closed).toBe(true));
    await vi.waitFor(() => expect(host.executions).toEqual(['first', 'second']));
    const persisted = (a.store as ReturnType<typeof createMemoryHostClientStore>).snapshot();
    a.client.close();
    expect(persisted.outbox.map((entry) => entry.id)).toEqual(['p-second']);

    // Client B: fresh, same host boot, A's persisted state copied in.
    let pulls = 0;
    let finalPageSeen = false;
    const fromB: string[] = [];
    const pairB = host.connect({
      beforeHost: (frame) => {
        fromB.push(frame.type);
        // A row committed while B is still paging: it must land in a page.
        if (frame.type === 'pull' && pulls++ === 0) host.transcript.commit(created.sessionId, 'committed during the pull');
      },
      afterHostSend: (frame) => {
        // A row committed right after the final page: it must arrive live.
        if (frame.type === 'page' && !frame.hasNewer && !finalPageSeen) {
          finalPageSeen = true;
          host.transcript.commit(created.sessionId, 'committed after the final page');
        }
      },
    });
    const b = clientFor(async () => pairB.client, createMemoryHostClientStore(persisted));
    b.client.start();
    await b.client.whenReady();
    await vi.waitFor(() => expect(b.events).toContainEqual(expect.objectContaining({
      type: 'outboxResolved',
      result: { promptId: 'p-second', status: 'running', duplicate: true },
    })));
    // Same boot: resent with the same key, not resolved by a status query.
    expect(fromB.filter((type) => type === 'submitPrompt')).toHaveLength(1);
    expect(fromB).not.toContain('getOperationStatus');

    b.client.openSession(created.sessionId);
    await vi.waitFor(() => expect(b.client.range(created.sessionId)?.rows.at(-1)?.content).toBe('committed after the final page'));
    expect(b.events.some((event) => event.type === 'transcript' && event.live)).toBe(true);
    expect(pulls).toBeGreaterThan(0);

    host.gates.get('second')!.resolve();
    await vi.waitFor(() => expect(b.client.range(created.sessionId)?.rows.at(-1)?.content).toBe('second: done'));

    const stored = host.transcript.rows(created.sessionId).map(projectTranscriptRow);
    expect(stored.every(Boolean)).toBe(true);
    expect(b.client.range(created.sessionId)!.rows).toEqual(stored);
    expect(host.executions).toEqual(['first', 'second']);
    b.client.close();
    host.responder.close();
  });

  /** A raw client pipe: frames in, frames out, no client logic. */
  function raw(host: ReturnType<typeof makeHost>) {
    const pair = host.connect();
    const received: HostFrame[] = [];
    pair.client.onFrame((frame) => received.push(frame));
    let n = 0;
    async function request(frame: Record<string, unknown>): Promise<HostFrame> {
      const reqId = `raw-${++n}`;
      pair.client.send({ ...frame, reqId } as unknown as HostFrame);
      await vi.waitFor(() => expect(received.some((f) => (f as { reqId?: string }).reqId === reqId)).toBe(true));
      return received.find((f) => (f as { reqId?: string }).reqId === reqId)!;
    }
    const hello = () => request({ type: 'hello', protocol: { min: 1, max: 1 }, client: { name: 'raw', version: '0', instanceId: 'raw' } });
    return { pair, received, request, hello };
  }

  async function hostWithSession(initial = 'first') {
    const host = makeHost();
    const c = raw(host);
    await c.hello();
    const reg = await c.request({ type: 'registerProject', requestId: 'r', path: host.projectDir }) as { result: { projectId: string } };
    const created = await c.request({ type: 'createSession', requestId: 'create-1', epoch: 'm:epoch-1', projectId: reg.result.projectId, provider: 'claude-code', initialPrompt: { text: initial } }) as { result: { sessionId: string } };
    return { host, c, projectId: reg.result.projectId, sessionId: created.result.sessionId };
  }

  it('accepts a prompt once however many times it is submitted', async () => {
    const { host, c, sessionId } = await hostWithSession();
    const submit = () => c.request({ type: 'submitPrompt', sessionId, epoch: 'm:epoch-1', promptId: 'shared', text: 'shared' });
    expect(await submit()).toMatchObject({ ok: true, result: { duplicate: false } });
    expect(await submit()).toMatchObject({ ok: true, result: { duplicate: true } });
    await host.runtime.idle();
    expect(host.executions).toEqual(['first', 'shared']);
    host.responder.close();
  });

  it('refuses a client prompt id in the range the host keeps for answers, and queues nothing for it', async () => {
    const { host, c, sessionId } = await hostWithSession();
    const reply = await c.request({ type: 'submitPrompt', sessionId, epoch: 'm:epoch-1', promptId: 'decision:toolu_1', text: 'hello' });
    expect(reply).toMatchObject({ ok: false, error: { code: 'invalidRequest', message: expect.stringContaining('decision:') } });
    expect(host.queue.get('decision:toolu_1')).toBeNull();
    // Only the prefix is reserved: an id that merely contains it is a prompt like any other.
    expect(await c.request({ type: 'submitPrompt', sessionId, epoch: 'm:epoch-1', promptId: 'p-decision:1', text: 'later' })).toMatchObject({ ok: true, result: { duplicate: false } });
    await host.runtime.idle();
    expect(host.executions).toEqual(['first', 'later']);
    host.responder.close();
  });

  it('runs the initial prompt before a follow-up that races it, whatever its sender timestamp', async () => {
    for (const route of ['submitPrompt'] as const) {
      const host = makeHost();
      const insertDone = deferred();
      const release = deferred();
      const create = host.deps.createSession as ReturnType<typeof vi.fn>;
      const original = create.getMockImplementation()!;
      // The create's row exists, but its initial prompt is not queued yet.
      create.mockImplementationOnce(async (input) => {
        const session = await original(input);
        insertDone.resolve();
        await release.promise;
        return session;
      });
      const c = raw(host);
      await c.hello();
      const reg = await c.request({ type: 'registerProject', requestId: 'r', path: host.projectDir }) as { result: { projectId: string } };
      const creating = c.request({ type: 'createSession', requestId: 'race', epoch: 'm:epoch-1', projectId: reg.result.projectId, provider: 'claude-code', initialPrompt: { text: 'first' } });
      await insertDone.promise;
      await c.request({ type: 'submitPrompt', sessionId: 'session-1', epoch: 'm:epoch-1', promptId: 'follow', text: 'follow-up', sentAt: 1 });
      release.resolve();
      await creating;
      await host.runtime.idle();
      expect(host.executions, route).toEqual(['first', 'follow-up']);
      host.responder.close();
    }
  });

  it('stops only the prompt it names, and a delayed or duplicate stop ends nothing else', async () => {
    const { host, c, sessionId } = await hostWithSession();
    host.gates.set('second', deferred());
    host.gates.set('third', deferred());
    const other = raw(host);
    await other.hello();
    await c.request({ type: 'submitPrompt', sessionId, epoch: 'm:epoch-1', promptId: 'p2', text: 'second' });
    await c.request({ type: 'submitPrompt', sessionId, epoch: 'm:epoch-1', promptId: 'p3', text: 'third' });
    await vi.waitFor(() => expect(host.executions).toEqual(['first', 'second']));

    // A stop for a prompt that already finished, and one for a queued prompt: nothing stops.
    expect(await c.request({ type: 'stop', sessionId, epoch: 'm:epoch-1', promptId: 'request:create-1' })).toMatchObject({ ok: true, result: { stopped: false, status: 'completed' } });
    expect(await c.request({ type: 'stop', sessionId, epoch: 'm:epoch-1', promptId: 'p3' })).toMatchObject({ ok: true, result: { stopped: false, status: 'queued' } });

    expect(await c.request({ type: 'stop', sessionId, epoch: 'm:epoch-1', promptId: 'p2' })).toMatchObject({ ok: true, result: { stopped: true, status: 'cancelled' } });
    await vi.waitFor(() => expect(host.executions).toEqual(['first', 'second', 'third']));
    // The same stop, delayed, from a second connection, while p3 runs: p3 keeps running.
    expect(await other.request({ type: 'stop', sessionId, epoch: 'm:epoch-1', promptId: 'p2' })).toMatchObject({ ok: true, result: { stopped: false, status: 'cancelled' } });
    expect(host.runtime.sessionState(sessionId).turn?.promptId).toBe('p3');
    host.gates.get('third')!.resolve();
    await host.runtime.idle();
    expect(host.queue.get('p3')?.status).toBe('completed');
    expect(host.queue.get('p2')?.errorMessage).toBe('Stopped by the user');
    expect(host.runtime.sessionState(sessionId).lastTurn).toMatchObject({ promptId: 'p3', outcome: 'completed' });
    host.responder.close();
  });

  it('never runs a prompt whose stop was reported, wherever in its preparation the stop lands', async () => {
    let holdNextPublish = false;
    const published = deferred();
    const releasePublish = deferred();
    const inPreparation = deferred();
    const releasePreparation = deferred();
    const invoked: string[] = [];
    const ran: string[] = [];
    const signals = new Map<string, AbortSignal>();
    const host = makeHost({
      pushChange: async (_sessionId, change) => {
        if (holdNextPublish && (change as { metadata?: { isExecuting?: boolean } }).metadata?.isExecuting === true) {
          holdNextPublish = false;
          published.resolve();
          await releasePublish.promise;
        }
      },
      runTurn: async (input) => {
        invoked.push(input.prompt);
        signals.set(input.prompt, input.signal!);
        if (input.prompt === 'prepares') {
          // Session load, command expansion, provider start: no cancel handle yet.
          inPreparation.resolve();
          await releasePreparation.promise;
        }
        // The node checks the latched stop at each boundary (see NimbalystNode.runTurn).
        if (input.signal?.aborted) return { error: 'Stopped by the user' };
        input.onTurnStarted({ cancel: async () => {} });
        ran.push(input.prompt);
        return {};
      },
    });
    const c = raw(host);
    await c.hello();
    const reg = await c.request({ type: 'registerProject', requestId: 'r', path: host.projectDir }) as { result: { projectId: string } };
    const created = await c.request({ type: 'createSession', requestId: 'c1', epoch: 'm:epoch-1', projectId: reg.result.projectId, provider: 'claude-code' }) as { result: { sessionId: string } };
    const sessionId = created.result.sessionId;

    // Boundary 1: the turn is visible as running and still publishing its
    // execution state; the runner has not been called.
    holdNextPublish = true;
    await c.request({ type: 'submitPrompt', sessionId, epoch: 'm:epoch-1', promptId: 'p-publishing', text: 'publishing' });
    await published.promise;
    expect(await c.request({ type: 'stop', sessionId, epoch: 'm:epoch-1', promptId: 'p-publishing' })).toMatchObject({ ok: true, result: { stopped: true, status: 'cancelled' } });
    releasePublish.resolve();
    await host.runtime.idle();
    expect(invoked).not.toContain('publishing');

    // Boundary 2: the runner is preparing and has handed out no cancel handle.
    await c.request({ type: 'submitPrompt', sessionId, epoch: 'm:epoch-1', promptId: 'p-preparing', text: 'prepares' });
    await inPreparation.promise;
    expect(await c.request({ type: 'stop', sessionId, epoch: 'm:epoch-1', promptId: 'p-preparing' })).toMatchObject({ ok: true, result: { stopped: true, status: 'cancelled' } });
    expect(signals.get('prepares')?.aborted).toBe(true);
    releasePreparation.resolve();
    await host.runtime.idle();
    expect(ran).toEqual([]);
    expect(host.queue.get('p-preparing')?.errorMessage).toBe('Stopped by the user');
    host.responder.close();
  });

  it('cancels a turn that has no cancel handle yet when the host cancels everything', async () => {
    const inPreparation = deferred();
    let signal: AbortSignal | undefined;
    const host = makeHost({
      runTurn: async (input) => {
        signal = input.signal;
        inPreparation.resolve();
        await new Promise<void>((resolve) => input.signal!.addEventListener('abort', () => resolve(), { once: true }));
        return { error: 'Stopped by the user' };
      },
    });
    const c = raw(host);
    await c.hello();
    const reg = await c.request({ type: 'registerProject', requestId: 'r', path: host.projectDir }) as { result: { projectId: string } };
    await c.request({ type: 'createSession', requestId: 'c1', epoch: 'm:epoch-1', projectId: reg.result.projectId, provider: 'claude-code', initialPrompt: { text: 'first' } });
    await inPreparation.promise;
    host.runtime.stopIntake();
    await host.runtime.cancelAll();
    expect(signal?.aborted).toBe(true);
    await host.runtime.idle();
    host.responder.close();
  });

  it('creates at most one session for one request id when concurrent creates follow one that fails', async () => {
    const sessions = new Map<string, Record<string, unknown>>();
    const firstInsert = deferred();
    let inserts = 0;
    const f = makeHostRuntime({
      createSession: vi.fn(async (input) => {
        inserts += 1;
        if (inserts === 1) {
          await firstInsert.promise;
          throw new Error('disk full');
        }
        const id = `session-${inserts}`;
        sessions.set(id, input.metadata ?? {});
        return { id };
      }),
      findSessionByCreateRequest: async (requestId) => [...sessions].find(([, m]) => (m.createRequest as CreateRequestRecord).requestId === requestId)?.[0] ?? null,
      getCreateRequest: async (sessionId) => (sessions.get(sessionId)?.createRequest as CreateRequestRecord | undefined) ?? null,
      getSessionProjectId: async (sessionId) => (sessions.has(sessionId) ? 'prj' : null),
      resolveSessionWorkspace: async () => '/workspace',
    });
    const input = { requestId: 'same', workspacePath: '/workspace', hostProjectId: 'prj', provider: 'claude-code' };
    const results = Promise.allSettled([1, 2, 3].map(() => f.runtime.createHostSession(input)));
    await vi.waitFor(() => expect(inserts).toBe(1));
    firstInsert.resolve();
    const settled = await results;
    expect(settled[0]).toMatchObject({ status: 'rejected' });
    const created = settled.slice(1).map((r) => (r as PromiseFulfilledResult<{ sessionId: string; created: boolean }>).value);
    expect(new Set(created.map((r) => r.sessionId)).size).toBe(1);
    expect(created.filter((r) => r.created)).toHaveLength(1);
    expect(sessions.size).toBe(1);
  });

  it('reports a duplicate cancel as cancelled and a running prompt as running', async () => {
    const { host, c, sessionId } = await hostWithSession();
    host.gates.set('second', deferred());
    await c.request({ type: 'submitPrompt', sessionId, epoch: 'm:epoch-1', promptId: 'p2', text: 'second' });
    await c.request({ type: 'submitPrompt', sessionId, epoch: 'm:epoch-1', promptId: 'p3', text: 'third' });
    await vi.waitFor(() => expect(host.executions).toEqual(['first', 'second']));
    const cancel = (promptId: string) => c.request({ type: 'cancelPrompt', sessionId, epoch: 'm:epoch-1', promptId });
    expect(await cancel('p3')).toMatchObject({ ok: true, result: { status: 'cancelled' } });
    expect(await cancel('p3')).toMatchObject({ ok: true, result: { status: 'cancelled' } });
    expect(await cancel('p2')).toMatchObject({ ok: true, result: { status: 'running' } });
    expect(await cancel('never-sent')).toMatchObject({ ok: false, error: { code: 'unknownPrompt' } });
    host.gates.get('second')!.resolve();
    await host.runtime.idle();
    expect(host.executions).toEqual(['first', 'second']);
    host.responder.close();
  });

  it('repairs a skipped live frame from its cursor and resets a cache whose head no longer exists', async () => {
    const { host, sessionId } = await hostWithSession();
    await host.runtime.idle();
    const liveSent: string[][] = [];
    const pair = host.connect({ afterHostSend: (frame) => { if (frame.type === 'live') liveSent.push(frame.messages.map((m) => m.content)); } });
    const b = clientFor(async () => pair.client);
    b.client.start();
    await b.client.whenReady();
    b.client.openSession(sessionId);
    await vi.waitFor(() => expect(b.client.range(sessionId)?.rows.at(-1)?.content).toBe('first: done'));

    // The next live frame never reaches the client; the one after it starts past its cursor.
    pair.faults.dropNext('toClient', (frame) => frame.type === 'live');
    host.transcript.commit(sessionId, 'lost live row');
    // The host sent it (and the pipe dropped it) before the next row exists.
    await vi.waitFor(() => expect(liveSent).toContainEqual(['lost live row']));
    host.transcript.commit(sessionId, 'next live row');
    await vi.waitFor(() => expect(b.client.range(sessionId)?.rows.at(-1)?.content).toBe('next live row'));
    expect(b.client.range(sessionId)!.rows).toEqual(host.transcript.rows(sessionId).map(projectTranscriptRow));
    b.client.close();

    // A cache from a database that no longer has its head row: same epoch, wrong createdAt.
    const stale = createMemoryHostClientStore();
    stale.setRange(sessionId, { epoch: 'm:epoch-1', rows: [{ seq: 9999, createdAt: 1, source: 'claude-code', direction: 'output', content: 'from before the restore', hidden: false }], cursor: 9999, tailSeq: 9999, anchor: { seq: 9999, createdAt: 1 } });
    const pair2 = host.connect();
    const c = clientFor(async () => pair2.client, stale);
    c.client.start();
    await c.client.whenReady();
    c.client.openSession(sessionId);
    await vi.waitFor(() => expect(c.client.range(sessionId)?.rows.at(-1)?.content).toBe('next live row'));
    expect(c.client.range(sessionId)!.rows.map((row) => row.content)).not.toContain('from before the restore');
    expect(c.client.range(sessionId)!.rows).toEqual(host.transcript.rows(sessionId).map(projectTranscriptRow));
    c.client.close();
    host.responder.close();
  });

  it('carries visible rows across more than a page of filtered rows with no repair pull and no empty frame', async () => {
    const { host, sessionId } = await hostWithSession();
    await host.runtime.idle();
    const first = host.connect();
    const a = clientFor(async () => first.client);
    a.client.start();
    await a.client.whenReady();
    a.client.openSession(sessionId);
    await vi.waitFor(() => expect(a.client.range(sessionId)?.rows.at(-1)?.content).toBe('first: done'));
    const cached = (a.store as ReturnType<typeof createMemoryHostClientStore>).snapshot();
    a.client.close();

    // Catch-up: two visible rows with 150 filtered rows between them, more than a page.
    host.transcript.commit(sessionId, 'catch-up 1');
    for (let i = 0; i < 150; i++) host.transcript.commit(sessionId, `hidden ${i}`, { hidden: true });
    host.transcript.commit(sessionId, 'catch-up 2');

    const fromClient: string[] = [];
    const toClient: HostFrame[] = [];
    const second = host.connect({ beforeHost: (frame) => fromClient.push(frame.type), afterHostSend: (frame) => toClient.push(frame) });
    const b = clientFor(async () => second.client, createMemoryHostClientStore(cached));
    b.client.start();
    await b.client.whenReady();
    b.client.openSession(sessionId);
    await vi.waitFor(() => expect(b.client.range(sessionId)?.rows.at(-1)?.content).toBe('catch-up 2'));

    // Live: the same shape, the visible rows in different ticks from the filtered run.
    host.transcript.commit(sessionId, 'live 1');
    await vi.waitFor(() => expect(b.client.range(sessionId)?.rows.at(-1)?.content).toBe('live 1'));
    for (let i = 0; i < 150; i++) host.transcript.commit(sessionId, `hidden live ${i}`, { hidden: true });
    // A tick of its own: the host has scanned the whole hidden run before 'live 2' exists.
    const lastHidden = host.transcript.lastSeq();
    await vi.waitFor(() => expect(host.transcript.scannedTo()).toBeGreaterThanOrEqual(lastHidden));
    host.transcript.commit(sessionId, 'live 2');
    await vi.waitFor(() => expect(b.client.range(sessionId)?.rows.at(-1)?.content).toBe('live 2'));

    expect(fromClient).not.toContain('pull');
    const transcriptFrames = toClient.filter((frame) => frame.type === 'page' || frame.type === 'live') as Array<{ messages: unknown[] }>;
    expect(transcriptFrames.every((frame) => frame.messages.length > 0)).toBe(true);
    expect(toClient.filter((frame) => frame.type === 'live')).toHaveLength(2);
    const visible = host.transcript.rows(sessionId).map(projectTranscriptRow).filter(Boolean);
    expect(b.client.range(sessionId)!.rows).toEqual(visible);
    expect(b.client.range(sessionId)!.rows.map((row) => row.content)).toEqual(['first: 1', 'first: 2', 'first: done', 'catch-up 1', 'catch-up 2', 'live 1', 'live 2']);
    b.client.close();
    host.responder.close();
  });

  it('pauses the least recently opened session instead of refusing a ninth', async () => {
    const host = makeHost();
    const c = raw(host);
    await c.hello();
    const reg = await c.request({ type: 'registerProject', requestId: 'r', path: host.projectDir }) as { result: { projectId: string } };
    for (let i = 1; i <= 9; i++) {
      await c.request({ type: 'createSession', requestId: `c${i}`, epoch: 'm:epoch-1', projectId: reg.result.projectId, provider: 'claude-code' });
    }
    for (let i = 1; i <= 9; i++) expect((await c.request({ type: 'open', sessionId: `session-${i}` })).type).toBe('page');
    expect(c.received).toContainEqual({ type: 'paused', sessionId: 'session-1' });
    host.responder.close();
  });

  it('refuses what it cannot serve with a reason the client can act on', async () => {
    const { host, c, sessionId } = await hostWithSession();
    const fresh = raw(host);
    expect(await fresh.request({ type: 'listSessions' })).toMatchObject({ ok: false, error: { code: 'notReady' } });
    expect(await c.request({ type: 'open', sessionId: 'nope' })).toEqual({ type: 'unavailable', reqId: expect.any(String), sessionId: 'nope', reason: 'unknownSession' });
    expect(await c.request({ type: 'submitPrompt', sessionId: 'nope', epoch: 'm:epoch-1', promptId: 'x', text: 'x' })).toMatchObject({ ok: false, error: { code: 'unknownSession' } });
    expect(await c.request({ type: 'submitPrompt', sessionId, epoch: 'm:other', promptId: 'x', text: 'x' })).toMatchObject({ ok: false, error: { code: 'epochChanged', retry: 'never' } });
    expect(await c.request({ type: 'teleport' })).toMatchObject({ ok: false, error: { code: 'unknownType' } });
    expect(host.queue.get('x')).toBeNull();

    for (const [range, action] of [[{ min: 2, max: 3 }, 'updateHost'], [{ min: 0, max: 0 }, 'updateClient']] as const) {
      const old = raw(host);
      expect(await old.request({ type: 'hello', protocol: range, client: { name: 'x', version: '0', instanceId: 'x' } })).toMatchObject({
        ok: false, error: { code: 'protocolUnsupported', action, hostRange: { min: 1, max: 1 } },
      });
      await vi.waitFor(() => expect(old.pair.client.closed).toBe(true));
    }

    // The client side of the same refusal: a terminal state with what to update, and no retry loop.
    const pair = host.connect();
    const newer = createHostClient({ connect: async () => pair.client, store: createMemoryHostClientStore(), client: { name: 't', version: '0', instanceId: 't' }, protocol: { min: 2, max: 2 } });
    newer.start();
    await vi.waitFor(() => expect(newer.status()).toMatchObject({ state: 'incompatible', action: 'updateHost' }));
    host.responder.close();
  });

  it('client refuses to act on a different host', async () => {
    const host = makeHost();
    const store = createMemoryHostClientStore({
      binding: { hostId: 'some-other-host', hostName: 'old', epoch: 'm:epoch-1', bootId: 'boot-1', protocol: 1 },
      outbox: [{ id: 'p1', op: 'submitPrompt', request: { type: 'submitPrompt', sessionId: 's', promptId: 'p1', text: 'x' }, sentOnBootId: 'boot-1', sends: 1, state: 'pending', createdAt: 1 }],
    });
    const sent: string[] = [];
    const pair = host.connect({ beforeHost: (frame) => sent.push(frame.type) });
    const c = clientFor(async () => pair.client, store);
    c.client.start();
    await vi.waitFor(() => expect(c.client.status()).toEqual({ state: 'replacedHost', previousHostId: 'some-other-host', hostId: 'host-test', hostName: 'test host' }));
    // The memory pipe delivers in microtasks: one macrotask later, anything the
    // client was going to send has arrived.
    await new Promise((resolve) => setImmediate(resolve));
    expect(sent).toEqual(['hello']);
    // The new host gets its own store; the old one keeps the old binding and outbox.
    const fresh = createMemoryHostClientStore();
    c.client.confirmReplacedHost(fresh);
    await vi.waitFor(() => expect(c.client.status().state).toBe('ready'));
    expect(fresh.read().binding?.hostId).toBe('host-test');
    expect(store.read().binding?.hostId).toBe('some-other-host');
    expect(store.read().outbox.map((entry) => entry.id)).toEqual(['p1']);
    expect(sent).not.toContain('submitPrompt');
    c.client.close();
    host.responder.close();
  });

  it('treats a lost reply on an open pipe as a broken pipe, and bounds every repeat', async () => {
    const host = makeHost();
    const timers: Array<{ cb: () => void; ms: number; cleared: boolean }> = [];
    const setTimer = (cb: () => void, ms: number) => { const t = { cb, ms, cleared: false }; timers.push(t); if (ms === 0) queueMicrotask(() => { if (!t.cleared) cb(); }); return t; };
    const clearTimer = (t: unknown) => { (t as { cleared: boolean }).cleared = true; };
    let clock = 0;
    let connects = 0;
    const pairs: ReturnType<ReturnType<typeof makeHost>['connect']>[] = [];
    const store = createMemoryHostClientStore();
    const client = createHostClient({
      connect: async () => {
        connects += 1;
        if (connects > 1) throw new Error('unreachable');
        const pair = host.connect();
        pairs.push(pair);
        return pair.client;
      },
      store, client: { name: 't', version: '0', instanceId: 't' }, now: () => clock, random: () => 1, setTimer, clearTimer,
    });
    client.start();
    await client.whenReady();

    // The reply to this request is lost but the pipe stays open.
    pairs[0].faults.dropNext('toClient', (frame) => frame.type === 'reply');
    const listing = client.request({ type: 'listSessions' });
    await vi.waitFor(() => expect(timers.some((t) => t.ms === 30_000 && !t.cleared)).toBe(true));
    const timeout = timers.find((t) => t.ms === 30_000 && !t.cleared)!;
    timeout.cb();
    await expect(listing).rejects.toMatchObject({ reason: { code: 'timeout' } });
    expect(pairs[0].client.closed).toBe(true);

    // Reconnect: exponential from 1 s to 60 s, then a visible end after 30 minutes.
    const delays: number[] = [];
    for (let i = 0; i < 40 && client.status().state !== 'unreachable'; i++) {
      // Let the failed connect settle and schedule its retry; every timer is injected.
      await new Promise((resolve) => setImmediate(resolve));
      const next = timers.find((t) => !t.cleared && t.ms > 0 && t.ms !== 30_000 && !(t as { fired?: boolean }).fired);
      if (!next) continue;
      (next as { fired?: boolean }).fired = true;
      delays.push(next.ms);
      clock += next.ms;
      next.cb();
    }
    expect(delays.slice(0, 7)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000]);
    expect(Math.max(...delays)).toBe(60_000);
    expect(client.status().state).toBe('unreachable');
    const attempts = connects;
    await new Promise((resolve) => setImmediate(resolve));
    expect(timers.filter((t) => !t.cleared && t.ms > 0 && t.ms !== 30_000 && !(t as { fired?: boolean }).fired)).toEqual([]);
    expect(connects).toBe(attempts);

    // Outbox: at most 100 unconfirmed; the 101st is refused, not discarded silently.
    store.update((state) => ({ next: { ...state, outbox: Array.from({ length: 100 }, (_, i) => ({ id: `o${i}`, op: 'submitPrompt' as const, request: { type: 'submitPrompt', sessionId: 's', promptId: `o${i}`, text: 'x' }, sentOnBootId: null, sends: 0, state: 'pending' as const, createdAt: 1 })) }, result: undefined }));
    await expect(client.submitPrompt({ sessionId: 's', text: 'one more' })).rejects.toThrow('100 requests to this host are unconfirmed');
    client.close();
    host.responder.close();
  });

  it('gives the caller every answer result as its own outcome, and resends an answer only to the boot it was sent to', async () => {
    // A broker scripted per answer id: one of each result it can return.
    const scripted: Record<string, AnswerDecisionResult> = {
      'a-applied': { ok: true, outcome: 'applied', state: 'answered', decisionId: 'd1', answerId: 'a-applied' },
      'a-unknown': { ok: true, outcome: 'appliedUnknown', state: 'unknown', decisionId: 'd1', answerId: 'a-unknown', reason: 'crossed the boundary' },
      'a-unconfirmed': { ok: true, outcome: 'appliedUnconfirmed', state: 'declined', decisionId: 'd1', answerId: 'a-unconfirmed', reason: null },
      'a-closed': { ok: false, code: 'decisionClosed', state: 'cancelled', reason: 'The turn ended', retry: 'never' },
      'a-inflight': { ok: false, code: 'answerInFlight', byThisAnswer: false, retry: 'afterState' },
      'a-rejected': { ok: false, code: 'answerRejected', detail: 'hostStorageFailed', retry: 'sameId' },
      'a-notfound': { ok: false, code: 'decisionNotFound', retry: 'never' },
    };
    const delivered: string[] = [];
    const decisions: HostDecisionPort = {
      listOpen: () => [],
      answerDecision: async (request) => { delivered.push(request.answerId); return scripted[request.answerId] ?? { ok: true, outcome: 'applied', state: 'answered', decisionId: request.decisionId, answerId: request.answerId }; },
      getOperationStatus: () => ({ op: 'answerDecision', outcome: 'notRecorded' }),
      getDecision: () => ({ ok: false, code: 'decisionNotFound' }),
      subscribe: () => () => {},
    };
    const host = makeHost({ decisions });
    const fromClients: string[] = [];
    const pairs: ReturnType<typeof host.connect>[] = [];
    const c = clientFor(async () => {
      const pair = host.connect({ beforeHost: (frame) => fromClients.push(frame.type === 'answerDecision' ? `answerDecision:${(frame as { answerId: string }).answerId}` : frame.type) });
      pairs.push(pair);
      return pair.client;
    });
    c.client.start();
    const hello = await c.client.whenReady();
    expect(hello).toMatchObject({ bootId: 'boot-1' });
    const { projectId } = await c.client.request<{ projectId: string }>({ type: 'registerProject', requestId: 'r', path: host.projectDir });
    const { sessionId } = await c.client.createSession({ projectId, provider: 'claude-code' });

    const ask = (answerId: string) => c.client.answerDecision({ sessionId, decisionId: 'd1', answerId, answer: { type: 'decline' } });
    const ids = (answerId: string) => ({ decisionId: 'd1', answerId });
    expect(await ask('a-applied')).toEqual({ ...ids('a-applied'), outcome: 'applied', state: 'answered', duplicate: false });
    expect(await ask('a-unknown')).toEqual({ ...ids('a-unknown'), outcome: 'appliedUnknown', reason: 'crossed the boundary', duplicate: false });
    expect(await ask('a-unconfirmed')).toEqual({ ...ids('a-unconfirmed'), outcome: 'appliedUnconfirmed', state: 'declined' });
    expect(await ask('a-closed')).toEqual({ ...ids('a-closed'), outcome: 'decisionClosed', state: 'cancelled', reason: 'The turn ended' });
    expect(await ask('a-inflight')).toEqual({ ...ids('a-inflight'), outcome: 'answerInFlight', byThisAnswer: false });
    expect(await ask('a-rejected')).toEqual({ ...ids('a-rejected'), outcome: 'answerRejected', detail: 'hostStorageFailed', retry: 'sameId' });
    expect(await ask('a-notfound')).toEqual({ ...ids('a-notfound'), outcome: 'decisionNotFound' });
    // An answer to an unknown session is not an answer outcome; it is a request error.
    await expect(c.client.answerDecision({ sessionId: 'nope', decisionId: 'd1', answerId: 'x', answer: { type: 'decline' } })).rejects.toMatchObject({ error: { code: 'unknownSession' } });
    expect(c.store.read().outbox).toEqual([]);

    // The reply to an answer is lost and the pipe closes: the same boot gets
    // the same answer id again, and the host's dedupe decides.
    pairs.at(-1)!.faults.dropNext('toClient', (frame) => frame.type === 'reply' && frame.ok && (frame.result as { answerId?: string })?.answerId === 'a-resent', { thenClose: true });
    const resent = ask('a-resent');
    await expect(resent).resolves.toMatchObject({ outcome: 'applied', answerId: 'a-resent' });
    expect(fromClients.filter((type) => type === 'answerDecision:a-resent')).toHaveLength(2);
    expect(delivered.filter((id) => id === 'a-resent')).toHaveLength(2);
    expect(fromClients).not.toContain('getOperationStatus');
    c.client.close();
    host.responder.close();
  });

  it('stops resending to the same boot after five connections and says it is not confirmed', async () => {
    const host = makeHost();
    const store = createMemoryHostClientStore({
      binding: { hostId: 'host-test', hostName: 'test host', epoch: 'm:epoch-1', bootId: 'boot-1', protocol: 1 },
      outbox: [{ id: 'p1', op: 'submitPrompt', request: { type: 'submitPrompt', sessionId: 'session-x', promptId: 'p1', text: 'x' }, sentOnBootId: 'boot-1', sends: 5, state: 'pending', createdAt: 1 }],
    });
    const pair = host.connect();
    const c = clientFor(async () => pair.client, store);
    c.client.start();
    await c.client.whenReady();
    await vi.waitFor(() => expect(store.read().outbox).toEqual([expect.objectContaining({ id: 'p1', state: 'notConfirmed', message: 'Not confirmed by test host.' })]));
    c.client.close();
    host.responder.close();
  });
});

// ---------------------------------------------------------------------------
// Async-boundary barrier matrix
//
// Every interleaving defect review found was one async gate held open while a
// second event arrived. This holds each gate with a deferred promise, injects
// each competing event, releases, and checks the invariants at quiescence. No
// sleeps: every step is a resolved promise.
// ---------------------------------------------------------------------------

type BarrierGate =
  | 'ensureCheckout'
  | 'createSession'
  | 'sendCreateSessionResponse'
  | 'publishExecution'
  | 'runTurnPreHandle'
  | 'runTurnPostHandle'
  | 'finishTurnDecisions'
  /** The local host create's durable request lookup. */
  | 'createLookup'
  /** The local host submit's create-record lookup. */
  | 'submitLookup'
  /** A failed turn's transcript note: the row is settled, the turn still holds its handle. */
  | 'noteFailed';

/** Holds the first passage through one gate until released; every other passage goes straight through. */
function barrierAt(gate: BarrierGate) {
  const reached = deferred();
  const release = deferred();
  let held = false;
  return {
    reached: reached.promise,
    release: () => release.resolve(),
    async pass(at: BarrierGate): Promise<void> {
      if (at !== gate || held) return;
      held = true;
      reached.resolve();
      await release.promise;
    },
  };
}

/**
 * A runner that passes the two turn gates and starts its stream only when no
 * cancel reached it. `honourSignal` is the local host's node, which checks the
 * latched signal; the sandbox's `startServe` passes no signal, so its runner
 * sees only the cancel handle.
 */
function barrierRunner(barrier: ReturnType<typeof barrierAt>, honourSignal: boolean, options: { throwAfterHandle?: boolean } = {}) {
  const started: string[] = [];
  const invoked: string[] = [];
  const workspaces = new Map<string, string>();
  /** Calls to any turn's cancel handle. */
  const handleCalls = { count: 0 };
  const runTurn: ServeRuntimeDeps['runTurn'] = async (input) => {
    invoked.push(input.prompt);
    await barrier.pass('runTurnPreHandle');
    if (honourSignal && input.signal?.aborted) return { error: 'Stopped by the user' };
    let cancelled = false;
    input.onTurnStarted({ cancel: async () => { cancelled = true; handleCalls.count += 1; } });
    if (options.throwAfterHandle) throw new Error('provider crashed');
    await barrier.pass('runTurnPostHandle');
    if (cancelled || (honourSignal && input.signal?.aborted)) return { error: 'Stopped by the user' };
    started.push(input.prompt);
    workspaces.set(input.prompt, input.workspacePath);
    return {};
  };
  return { runTurn, started, invoked, workspaces, handleCalls };
}

/** Resolves when the gate is reached; rejects when the scenario settles without reaching it. */
async function untilReached(barrier: ReturnType<typeof barrierAt>, settled: Promise<unknown>): Promise<void> {
  await Promise.race([
    barrier.reached,
    settled.then(() => barrier.reached.then(() => {}, () => {})).then(() => Promise.race([
      barrier.reached,
      Promise.reject(new Error('gate never reached')),
    ])),
  ]);
}

type SandboxEvent = 'bump' | 'bump+index' | 'index' | 'remap' | 'cancel' | 'cancelAll' | 'redeliver';

async function runSandboxCase(gate: BarrierGate, event: SandboxEvent): Promise<string[]> {
  const violations: string[] = [];
  const barrier = barrierAt(gate);
  const runner = barrierRunner(barrier, false, { throwAfterHandle: gate === 'noteFailed' });
  let mappings: WorkspaceMapping[] = [MAPPING];
  const f = makeRuntime({
    loadWorkspaces: () => mappings,
    ensureCheckout: async () => { await barrier.pass('ensureCheckout'); return 'cloned' as const; },
    sync: {
      pushChange: async (_sessionId, change) => {
        if ((change as { metadata?: { isExecuting?: boolean } }).metadata?.isExecuting === true) await barrier.pass('publishExecution');
      },
      sendCreateSessionResponse: async (response) => {
        f.responses.push(response);
        await barrier.pass('sendCreateSessionResponse');
      },
    },
    runTurn: runner.runTurn,
    noteFailed: async () => { await barrier.pass('noteFailed'); },
  });
  const original = f.deps.createSession;
  f.deps.createSession = async (input) => {
    // Held after the insert: the session exists and is discoverable.
    const session = await original(input);
    await barrier.pass('createSession');
    return session;
  };

  const create = f.runtime.handleCreateSessionRequest(request({ initialPrompt: 'initial' }));
  const settled = create.then(() => f.runtime.idle());
  try {
    await untilReached(barrier, settled);
  } catch {
    return [`${gate} x ${event}: gate never reached`];
  }

  // A crash now must leave nothing a restart would run for a claim that may be lost.
  if (gate === 'sendCreateSessionResponse' && f.queue.listPendingSessions().length > 0) {
    violations.push(`${gate} x ${event}: a runnable row exists while the create response is in flight`);
  }

  let claimLost = false;
  let cancelled = false;
  switch (event) {
    case 'bump': f.bumpGeneration(); claimLost = true; break;
    case 'bump+index':
      f.bumpGeneration(); claimLost = true;
      await f.runtime.handleIndexChange('session-1', { queuedPrompts: [{ id: 'follow', prompt: 'follow', timestamp: 1 }] });
      break;
    case 'index':
      await f.runtime.handleIndexChange('session-1', { queuedPrompts: [{ id: 'follow', prompt: 'follow', timestamp: 1 }] });
      break;
    case 'remap':
      mappings = [{ ...MAPPING, checkoutDir: '/workspace/replacement' }];
      break;
    case 'cancel':
      await f.runtime.handleSessionControlMessage({ sessionId: 'session-1', type: 'cancel', timestamp: 1, sentBy: 'mobile' });
      cancelled = true;
      break;
    case 'cancelAll':
      await f.runtime.cancelAll();
      cancelled = true;
      break;
    case 'redeliver':
      void f.runtime.handleCreateSessionRequest(request({ initialPrompt: 'initial' }));
      break;
  }
  barrier.release();
  await create;
  await f.runtime.idle();
  await f.runtime.idle();

  const label = `${gate} x ${event}`;
  const turnGate = gate === 'publishExecution' || gate === 'runTurnPreHandle' || gate === 'runTurnPostHandle';
  // (1) No prompt runs after a lost claim.
  if (claimLost && (gate === 'ensureCheckout' || gate === 'createSession' || gate === 'sendCreateSessionResponse') && runner.invoked.includes('initial')) {
    violations.push(`${label}: the initial prompt ran after its claim was lost`);
  }
  // (2) No turn starts after a cancel reached it before its stream.
  if (cancelled && turnGate && runner.started.includes('initial')) {
    violations.push(`${label}: the turn started after it was cancelled`);
  }
  // A cancel while the turn holds its handle reaches it, until the turn has fully ended.
  if (cancelled && (gate === 'runTurnPreHandle' || gate === 'runTurnPostHandle' || gate === 'noteFailed') && runner.handleCalls.count === 0) {
    violations.push(`${label}: the cancel never reached the turn's handle`);
  }
  // (3) At quiescence nothing is left executing.
  for (const id of ['request:req-1', 'follow']) {
    if (f.queue.get(id)?.status === 'executing') violations.push(`${label}: ${id} left executing at quiescence`);
  }
  if (runner.invoked.length > 0 && f.events.filter((e) => e.event === 'turn-started').length !== f.events.filter((e) => e.event === 'turn-finished' || e.event === 'turn-failed' || e.event === 'turn-not-started').length) {
    violations.push(`${label}: a turn neither finished nor failed`);
  }
  // (4) At most one session per request id.
  if (f.created.length > 1) violations.push(`${label}: ${f.created.length} sessions for one request id`);
  // Each prompt at most once, the initial prompt first, in the checkout validated at creation.
  if (new Set(runner.invoked).size !== runner.invoked.length) violations.push(`${label}: a prompt ran twice (${runner.invoked.join(', ')})`);
  // The initial prompt first once it is scheduled. Before that (the session
  // exists but the create has not answered) a follow-up from the index runs
  // first, exactly as at HEAD: only the requester knows the session id then,
  // and it learns it from that answer.
  if (turnGate && runner.invoked.includes('follow') && runner.invoked.includes('initial') && runner.invoked.indexOf('follow') < runner.invoked.indexOf('initial')) {
    violations.push(`${label}: the follow-up ran before the initial prompt`);
  }
  const initialDir = runner.workspaces.get('initial');
  if (initialDir && initialDir !== CHECKOUT_DIR) violations.push(`${label}: the initial prompt ran in ${initialDir}, not the checkout validated at creation`);
  return violations;
}

type HostEvent = 'stop' | 'cancelAll' | 'submit' | 'cancelPrompt' | 'concurrentCreates' | 'failFirstInsert' | 'shutdown';

async function runHostCase(gate: BarrierGate, event: HostEvent): Promise<string[]> {
  const violations: string[] = [];
  const label = `${gate} x ${event}`;
  const barrier = barrierAt(gate);
  const runner = barrierRunner(barrier, true, { throwAfterHandle: gate === 'noteFailed' });
  const sessions = new Map<string, Record<string, unknown>>();
  let inserts = 0;
  let failFirst = false;
  /** Set once `idle` has resolved: nothing may write after that. */
  let idleResolved = false;
  const queue = fakeQueue();
  for (const method of ['offer', 'claim', 'complete', 'fail', 'cancelPending'] as const) {
    const original = queue[method] as (...args: unknown[]) => unknown;
    (queue as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
      if (idleResolved) violations.push(`${label}: queue.${method} after idle resolved`);
      return original.apply(queue, args);
    };
  }
  const f = makeHostRuntime({
    queue,
    sync: {
      pushChange: async (_sessionId, change) => {
        if ((change as { metadata?: { isExecuting?: boolean } }).metadata?.isExecuting === true) await barrier.pass('publishExecution');
      },
    },
    createSession: async (input) => {
      if (idleResolved) violations.push(`${label}: a session was inserted after idle resolved`);
      inserts += 1;
      if (inserts === 1 && failFirst) {
        await barrier.pass('createSession');
        throw new Error('disk full');
      }
      const id = `session-${sessions.size + 1}`;
      sessions.set(id, input.metadata);
      await barrier.pass('createSession');
      return { id };
    },
    findSessionByCreateRequest: async (requestId) => {
      await barrier.pass('createLookup');
      return [...sessions].find(([, m]) => (m.createRequest as CreateRequestRecord).requestId === requestId)?.[0] ?? null;
    },
    getCreateRequest: async (sessionId) => {
      await barrier.pass('submitLookup');
      return (sessions.get(sessionId)?.createRequest as CreateRequestRecord | undefined) ?? null;
    },
    listUnqueuedCreateRequests: async () => [],
    getSessionProjectId: async (sessionId) => (sessions.has(sessionId) ? 'prj' : null),
    resolveSessionWorkspace: async (sessionId) => (sessions.has(sessionId) ? '/workspace' : null),
    runTurn: runner.runTurn,
    decisionSinkForTurn: () => ({}) as never,
    finishTurnDecisions: async () => { await barrier.pass('finishTurnDecisions'); },
    noteFailed: async () => { await barrier.pass('noteFailed'); },
  });
  if (event === 'failFirstInsert') failFirst = true;
  const input = { requestId: 'c1', workspacePath: '/workspace', hostProjectId: 'prj', provider: 'claude-code', initialPrompt: { text: 'initial' } };
  const creates: Array<Promise<unknown>> = [f.runtime.createHostSession(input)];
  // The submit gate needs a submit: it follows the create, as a client's would.
  if (gate === 'submitLookup') creates.push(creates[0].then(() => f.runtime.submitPrompt({ sessionId: 'session-1', promptId: 'follow', text: 'follow' })));
  const settled = Promise.allSettled(creates).then(() => f.runtime.idle());
  try {
    await untilReached(barrier, settled);
  } catch {
    return [`${label}: gate never reached`];
  }

  let stopReported = false;
  let cancelledAll = false;
  const sessionId = 'session-1';
  switch (event) {
    case 'stop': {
      const result = await f.runtime.stopPrompt({ sessionId, promptId: 'request:c1' }).catch(() => null);
      stopReported = result?.stopped === true;
      break;
    }
    case 'cancelAll': await f.runtime.cancelAll(); cancelledAll = true; break;
    case 'submit':
      await f.runtime.submitPrompt({ sessionId, promptId: 'follow', text: 'follow' }).catch(() => null);
      break;
    case 'cancelPrompt': {
      const result = await f.runtime.cancelPrompt({ sessionId, promptId: 'request:c1' }).catch(() => null);
      if (result?.status === 'cancelled') stopReported = true;
      break;
    }
    case 'concurrentCreates':
    case 'failFirstInsert':
      creates.push(f.runtime.createHostSession(input), f.runtime.createHostSession(input));
      break;
    case 'shutdown': {
      // The host's shutdown order: intake, turns, then wait. `idle` must not
      // resolve while admitted work can still write.
      f.runtime.stopIntake();
      await f.runtime.cancelAll();
      const idling = f.runtime.idle().then(() => { idleResolved = true; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      creates.push(idling);
      break;
    }
  }
  barrier.release();
  const results = await Promise.allSettled(creates);
  await f.runtime.idle();
  await f.runtime.idle();

  const turnGate = gate === 'publishExecution' || gate === 'runTurnPreHandle' || gate === 'runTurnPostHandle';
  // (2) A reported stop, or a cancel-all before the stream, means the prompt does not run.
  if ((stopReported || (cancelledAll && turnGate)) && runner.started.includes('initial')) {
    violations.push(`${label}: the turn started after it was stopped`);
  }
  // (3) Durable status and session state agree at quiescence.
  const createdIds = [...sessions.keys()];
  for (const id of createdIds) {
    const state = f.runtime.sessionState(id);
    if (state.turn !== null || state.status === 'running') violations.push(`${label}: ${id} still reads running at quiescence`);
    if (state.queueTotal !== f.queue.listPending(id).length) violations.push(`${label}: ${id} queue count disagrees with the store`);
  }
  for (const promptId of ['request:c1', 'follow']) {
    const row = f.queue.get(promptId);
    if (!row) continue;
    if (row.status === 'executing') violations.push(`${label}: ${promptId} left executing at quiescence`);
    const ran = runner.started.includes(promptId === 'request:c1' ? 'initial' : 'follow');
    const status = f.runtime.promptStatus(row.sessionId, promptId);
    if (ran && status !== 'completed') violations.push(`${label}: ${promptId} ran to completion but reads ${status}`);
    if (!ran && status === 'completed') violations.push(`${label}: ${promptId} never ran but reads completed`);
  }
  // (4) At most one session per request id, and every successful create names it.
  if (sessions.size > 1) violations.push(`${label}: ${sessions.size} sessions for one request id`);
  const named = new Set(results.flatMap((r) => (r.status === 'fulfilled' && (r.value as { created?: boolean } | undefined)?.created !== undefined ? [(r.value as { sessionId: string }).sessionId] : [])));
  if (named.size > 1) violations.push(`${label}: creates answered with different sessions`);
  if (new Set(runner.invoked).size !== runner.invoked.length) violations.push(`${label}: a prompt ran twice (${runner.invoked.join(', ')})`);
  if (runner.invoked.includes('follow') && runner.invoked.includes('initial') && runner.invoked.indexOf('follow') < runner.invoked.indexOf('initial')) {
    violations.push(`${label}: the follow-up ran before the initial prompt`);
  }
  return violations;
}

describe('async-boundary barrier matrix', () => {
  it('sandbox route: no lost-claim run, no start after cancel, nothing left executing, one session per request', async () => {
    const gates: BarrierGate[] = ['ensureCheckout', 'createSession', 'sendCreateSessionResponse', 'publishExecution', 'runTurnPreHandle', 'runTurnPostHandle', 'noteFailed'];
    const events: SandboxEvent[] = ['bump', 'bump+index', 'index', 'remap', 'cancel', 'cancelAll', 'redeliver'];
    const violations: string[] = [];
    for (const gate of gates) for (const event of events) violations.push(...await runSandboxCase(gate, event));
    expect(violations).toEqual([]);
  });

  it('local host route: a reported stop never runs, state agrees with the store, one session per request', async () => {
    const turnGates: BarrierGate[] = ['publishExecution', 'runTurnPreHandle', 'runTurnPostHandle', 'noteFailed', 'finishTurnDecisions'];
    const cases: Array<[BarrierGate, HostEvent]> = [
      ...(['concurrentCreates', 'failFirstInsert', 'submit', 'shutdown'] as HostEvent[]).map((event): [BarrierGate, HostEvent] => ['createSession', event]),
      ['createLookup', 'shutdown'], ['createLookup', 'concurrentCreates'], ['submitLookup', 'shutdown'], ['submitLookup', 'stop'],
      ...turnGates.flatMap((gate) => (['stop', 'cancelAll', 'submit', 'cancelPrompt', 'concurrentCreates', 'shutdown'] as HostEvent[]).map((event): [BarrierGate, HostEvent] => [gate, event])),
    ];
    const violations: string[] = [];
    for (const [gate, event] of cases) violations.push(...await runHostCase(gate, event));
    expect(violations).toEqual([]);
  });

  it('terminal-write faults: one successful terminal write per row, nothing left executing, recovery replays nothing', async () => {
    const violations: string[] = [];
    for (const route of ['sandbox', 'host'] as const) {
      for (const fault of ['complete', 'recordedStop'] as const) {
        if (route === 'sandbox' && fault === 'recordedStop') continue;
        violations.push(...await runWriteFaultCase(route, fault));
      }
    }
    expect(violations).toEqual([]);
  });
});

/** A queue whose first completion write, or first recorded-stop write, throws once. Counts the terminal writes that succeeded. */
function faultingQueue(fault: 'complete' | 'recordedStop') {
  const queue = fakeQueue();
  const succeeded = new Map<string, number>();
  let thrown = false;
  const complete = queue.complete.bind(queue);
  const fail = queue.fail.bind(queue);
  queue.complete = (id) => {
    if (fault === 'complete' && !thrown) { thrown = true; throw new Error('disk I/O error'); }
    complete(id);
    succeeded.set(id, (succeeded.get(id) ?? 0) + 1);
  };
  queue.fail = (id, message) => {
    if (fault === 'recordedStop' && message === 'Stopped by the user' && !thrown) { thrown = true; throw new Error('disk I/O error'); }
    fail(id, message);
    succeeded.set(id, (succeeded.get(id) ?? 0) + 1);
  };
  return { queue, succeeded, thrown: () => thrown };
}

async function runWriteFaultCase(route: 'sandbox' | 'host', fault: 'complete' | 'recordedStop'): Promise<string[]> {
  const label = `${route} x ${fault} write throws`;
  const violations: string[] = [];
  const { queue, succeeded, thrown } = faultingQueue(fault);
  const ran: string[] = [];
  const hold = deferred();
  const running = deferred();
  const runTurn: ServeRuntimeDeps['runTurn'] = async (input) => {
    input.onTurnStarted({ cancel: async () => {} });
    if (fault === 'recordedStop' && input.prompt === 'p') { running.resolve(); await hold.promise; }
    ran.push(input.prompt);
    return {};
  };
  let stopReported = false;
  if (route === 'sandbox') {
    const f = makeRuntime({ queue, runTurn });
    f.sessionProjects.set('session-1', PROJECT_ID);
    await f.runtime.handleIndexChange('session-1', { queuedPrompts: [{ id: 'p', prompt: 'p', timestamp: 1 }, { id: 'q', prompt: 'q', timestamp: 2 }] });
    await f.runtime.idle();
  } else {
    const f = makeHostRuntime({ queue, runTurn });
    const { sessionId } = await f.runtime.createHostSession({ requestId: 'c1', workspacePath: '/workspace', hostProjectId: 'prj', provider: 'claude-code' });
    await f.runtime.submitPrompt({ sessionId, promptId: 'p', text: 'p' });
    await f.runtime.submitPrompt({ sessionId, promptId: 'q', text: 'q' });
    if (fault === 'recordedStop') {
      await running.promise;
      const result = await f.runtime.stopPrompt({ sessionId, promptId: 'p' }).catch(() => null);
      stopReported = result?.stopped === true;
      hold.resolve();
    }
    await f.runtime.idle();
    const state = f.runtime.sessionState(sessionId);
    if (state.turn !== null) violations.push(`${label}: the session still reads running`);
  }
  if (!thrown()) violations.push(`${label}: the fault never fired`);
  for (const id of ['p', 'q']) {
    const row = queue.get(id);
    if (row?.status === 'executing') violations.push(`${label}: ${id} left executing at quiescence`);
    if ((succeeded.get(id) ?? 0) !== 1) violations.push(`${label}: ${id} had ${succeeded.get(id) ?? 0} successful terminal writes`);
  }
  if (stopReported && ran.includes('p')) violations.push(`${label}: a reported stop ran`);
  if (!ran.includes('q')) violations.push(`${label}: the next prompt never ran`);

  // A restart over the same queue has nothing to call interrupted and nothing to run.
  const notes: string[] = [];
  const turns: string[] = [];
  const restartRunTurn: ServeRuntimeDeps['runTurn'] = async (input) => { turns.push(input.prompt); return {}; };
  if (route === 'sandbox') {
    const r = makeRuntime({ queue, runTurn: restartRunTurn, noteInterrupted: async (_s, prompt) => { notes.push(prompt); } });
    r.sessionProjects.set('session-1', PROJECT_ID);
    await r.runtime.recoverPersistedQueue();
    await r.runtime.idle();
  } else {
    const r = makeHostRuntime({ queue, runTurn: restartRunTurn, noteInterrupted: async (_s, prompt) => { notes.push(prompt); } });
    await r.runtime.recoverPersistedQueue();
    await r.runtime.idle();
  }
  if (notes.length > 0) violations.push(`${label}: recovery called ${notes.join(', ')} interrupted`);
  if (turns.length > 0) violations.push(`${label}: recovery ran ${turns.join(', ')} again`);
  return violations;
}
