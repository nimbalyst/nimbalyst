// @vitest-environment node
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import { openDatabase } from '../db/openDatabase.js';
import { createQueuedPromptStore } from '../serve/queuedPrompts.js';
import { createHeadlessDeviceInfo } from '../serve/deviceIdentity.js';
import { ensureCheckout } from '../serve/repoCheckout.js';
import { findWorkspace, loadWorkspaces } from '../serve/workspaces.js';
import { createStderrLogger } from '../serve/log.js';
import { createRefreshLoop, shutdownServe } from '../serve/lifecycle.js';
import { CredentialRevokedError } from '../serve/credentials.js';
import { createSyncedAgentMessagesStore } from '../serve/syncedAgentMessagesStore.js';
import { ensureIndexSynced } from '../serve/indexEligibility.js';
import { withHostAttribution } from '../serve/hostAttributionStore.js';
import {
  createMessageSyncHandler,
  createSyncedSessionStore,
} from '@nimbalyst/runtime/sync/SyncedSessionStore';

import type { HostFrame, HostSessionState } from '@nimbalyst/collab-protocol';
import { createHostLinePipe, createMemoryPipePair, openClientLinePipe, type ByteDuplex, type HostPipe } from '@nimbalyst/runtime/sync/hostSession/pipe';
import { createHostClient, createMemoryHostClientStore, type HostClientEvent } from '@nimbalyst/runtime/sync/hostSession/hostClient';
import { createNodeSessionStore } from '../store/NodeSessionStore.js';
import { createNodeAgentMessagesStore } from '../store/NodeAgentMessagesStore.js';
import { createCommitNotifier, createSqliteTranscriptSource, withCommitNotifications } from '../serve/hostBackend.js';
import { projectTranscriptRow } from '@nimbalyst/runtime/sync/hostSession/transcriptPages';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createLocalHost, createLocalSessionRow, openLocalHost, type LocalNodeHandle } from '../serve/startLocalHost.js';
import type { RunTurnInput } from '../serve/serveRuntime.js';
import { deriveEpoch } from '../serve/hostIdentity.js';
import { connectLocalSocket, listenLocalSocket } from '../serve/localSocket.js';
import type { DeliveryOutcome, LiveDecisionHandle, ProviderAnswer, ProviderClosure } from '@nimbalyst/runtime/ai/server/decisionSink';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const NODE_SRC = join(HERE, '..');
const RUNTIME_SRC = join(HERE, '../../../runtime/src');
const COLLAB_SRC = join(HERE, '../../../collab-protocol/src');

const PROJECT_ID_FOR_ATTRIBUTION = '/Users/someone/sources/stravu-editor';

describe('queued prompt store', () => {
  let directory: string;
  let db: SqliteDatabase;

  beforeAll(() => {
    // The real shared schema, not a hand-written table: `queued_prompts` has a
    // status CHECK constraint and a session foreign key, and a fixture that
    // omits either would certify transitions the desktop's database rejects.
    directory = mkdtempSync(join(tmpdir(), 'nimbalyst-node-queue-'));
    db = openDatabase(join(directory, 'nimbalyst.sqlite')).db;
    db.prepare(`
      INSERT INTO ai_sessions (id, workspace_id, provider, created_at, updated_at)
      VALUES ('session-1', '/project', 'claude-code',
              '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    `).run();
  });

  afterAll(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it('retains encrypted attachments through queue reload without replaying an accepted id', () => {
    const attachments = [{id: 'image', filename: 'image.png', mimeType: 'image/png', encryptedData: 'cipher', iv: 'nonce', size: 5}];
    const queue = createQueuedPromptStore(db);
    const row = {id: 'attachment-prompt', sessionId: 'session-1', prompt: 'read image', createdAt: 10, attachments};
    queue.offer(row);
    expect(createQueuedPromptStore(db).listPending('session-1')).toContainEqual(row);
    queue.claim(row.id); queue.complete(row.id);
    expect(queue.offer(row)).toBe(false);
  });

  it('runs a replayed prompt id exactly once, whatever status it reached', () => {
    const queue = createQueuedPromptStore(db);
    const prompt = { id: 'p1', sessionId: 'session-1', prompt: 'first', createdAt: 1_000 };

    expect(queue.offer(prompt)).toBe(true);
    // A reconnect replays the same broadcast. The row already exists, so the
    // second offer is a no-op -- this is what stops a re-run.
    expect(queue.offer(prompt)).toBe(false);

    expect(queue.claim('p1')).toBe(true);
    // A second claimer loses; only the winner runs the turn.
    expect(queue.claim('p1')).toBe(false);
    expect(queue.listPending('session-1')).toEqual([]);

    queue.complete('p1');
    // Completed is still "seen": the id must never come back as pending.
    expect(queue.offer(prompt)).toBe(false);
    expect(queue.listPending('session-1')).toEqual([]);
  });

  it('lists pending rows in acceptance order, not by the sender timestamp', () => {
    // Its own database: pending rows left here would show up in the other tests' lists.
    const own = mkdtempSync(join(tmpdir(), 'nimbalyst-node-queue-order-'));
    const orderDb = openDatabase(join(own, 'nimbalyst.sqlite')).db;
    try {
      orderDb.prepare(`
        INSERT INTO ai_sessions (id, workspace_id, provider, created_at, updated_at)
        VALUES ('session-1', '/project', 'claude-code',
                '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
      `).run();
      const queue = createQueuedPromptStore(orderDb);
      // The sender's clock is behind: the follow-up is stamped before the prompt it follows.
      queue.offer({ id: 'accepted-first', sessionId: 'session-1', prompt: 'first', createdAt: 5_000 });
      queue.offer({ id: 'accepted-second', sessionId: 'session-1', prompt: 'second', createdAt: 1_000 });
      expect(queue.listPending('session-1').map((row) => row.id)).toEqual(['accepted-first', 'accepted-second']);
    } finally {
      orderDb.close();
      rmSync(own, { recursive: true, force: true });
    }
  });

  it('fails rows stranded in executing rather than replaying them', () => {
    const queue = createQueuedPromptStore(db);
    queue.offer({ id: 'p2', sessionId: 'session-1', prompt: 'second', createdAt: 2_000 });
    queue.offer({ id: 'p3', sessionId: 'session-1', prompt: 'third', createdAt: 3_000 });
    queue.claim('p2');

    // p2's turn wrote files and ran commands before the process died. Putting it
    // back in the queue would be a second uncoordinated attempt, not a retry.
    const interrupted = queue.failInterrupted();
    expect(interrupted).toEqual([
      { id: 'p2', sessionId: 'session-1', prompt: 'second', createdAt: 2_000 },
    ]);

    // p3 never started, so it is still safe to run.
    expect(queue.listPending('session-1').map((row) => row.id)).toEqual(['p3']);
    expect(queue.listPendingSessions()).toEqual(['session-1']);

    // Idempotent across restarts: a second recovery pass finds nothing to fail.
    expect(queue.failInterrupted()).toEqual([]);
  });
});

describe('headless device identity', () => {
  it('announces the configured device id as a headless, unfocused host', () => {
    let clock = 1_000;
    const getDeviceInfo = createHeadlessDeviceInfo(
      { deviceId: 'sandbox-abc', deviceName: 'Cloudflare sandbox' },
      { now: () => clock, platform: 'linux', appVersion: '0.1.0' },
    );

    expect(getDeviceInfo()).toEqual({
      deviceId: 'sandbox-abc',
      name: 'Cloudflare sandbox',
      // 'headless' is what makes this node an eligible execution host and keeps
      // it out of the desktop's "your other Mac" grouping.
      type: 'headless',
      platform: 'linux',
      appVersion: '0.1.0',
      connectedAt: 1_000,
      lastActiveAt: 1_000,
      // Reporting focus would let the server suppress the push notifications
      // meant for the user's phone.
      isFocused: false,
      status: 'active',
    });

    // Re-announced every 30s: a frozen lastActiveAt renders as a stale device.
    clock = 31_000;
    expect(getDeviceInfo()).toMatchObject({ connectedAt: 1_000, lastActiveAt: 31_000 });
  });
});

describe('repo checkout', () => {
  const MAPPING = {
    projectId: '/Users/someone/repo',
    repoUrl: 'https://github.com/nimbalyst/nimbalyst.git',
    branch: 'main',
    checkoutDir: '/workspace/repo',
  };

  it('clones on first sight and fast-forwards afterwards, never through a shell', async () => {
    const calls: Array<{ args: string[]; cwd?: string }> = [];
    const runGit = vi.fn(async (args: string[], cwd?: string) => { calls.push({ args, cwd }); });

    expect(await ensureCheckout(MAPPING, {
      runGit, exists: () => false, makeDirectory: () => {},
    })).toBe('cloned');

    expect(await ensureCheckout(MAPPING, {
      runGit, exists: () => true, makeDirectory: () => {},
    })).toBe('updated');

    // argv arrays only, plus `--end-of-options` where git accepts it (verified
    // against git 2.50 for clone and fetch). Not on `checkout`, where that
    // region is a pathspec and would change what the command means.
    expect(calls).toEqual([
      {
        args: ['clone', '--depth', '1', '--branch', 'main', '--end-of-options',
               'https://github.com/nimbalyst/nimbalyst.git', '/workspace/repo'],
        cwd: undefined,
      },
      { args: ['fetch', '--depth', '1', '--end-of-options', 'origin', 'main'], cwd: '/workspace/repo' },
      { args: ['checkout', '-B', 'main', 'FETCH_HEAD'], cwd: '/workspace/repo' },
    ]);
  });

  it('refuses an option-shaped branch before git can execute it', async () => {
    const runGit = vi.fn(async () => {});
    // argv arrays stop the SHELL, not git's own option parsing: git reads
    // `--upload-pack=` as an option and runs the command it names.
    await expect(ensureCheckout(
      { ...MAPPING, branch: '--upload-pack=/bin/sh' },
      { runGit, exists: () => true, makeDirectory: () => {} },
    )).rejects.toThrow(/starts with "-", which git parses as an option/);

    for (const branch of ['../../etc', 'main..evil', 'a b', 'refs/heads/x.lock', '']) {
      await expect(ensureCheckout(
        { ...MAPPING, branch },
        { runGit, exists: () => true, makeDirectory: () => {} },
      )).rejects.toThrow(/invalid branch/);
    }

    expect(runGit).not.toHaveBeenCalled();
  });

  it('refuses a non-https remote', async () => {
    const runGit = vi.fn(async () => {});
    for (const repoUrl of ['file:///etc', 'ssh://git@host/x.git', 'git@github.com:x/y.git', '--upload-pack=x']) {
      await expect(ensureCheckout(
        { ...MAPPING, repoUrl },
        { runGit, exists: () => false, makeDirectory: () => {} },
      )).rejects.toThrow(/invalid repoUrl/);
    }
    expect(runGit).not.toHaveBeenCalled();
  });

  it('confines the checkout to its root, including through a symlink', async () => {
    const runGit = vi.fn(async () => {});

    for (const checkoutDir of ['/etc/passwd', '/workspace/../etc', 'relative/path', '/workspace']) {
      await expect(ensureCheckout(
        { ...MAPPING, checkoutDir },
        { runGit, exists: () => true, makeDirectory: () => {} },
      )).rejects.toThrow(/invalid checkoutDir/);
    }

    // A real symlink: `<root>/escape` points outside the root, so the path is
    // lexically contained but physically is not. The update path resets a git
    // tree, so following this resets a tree nobody authorised.
    const directory = mkdtempSync(join(tmpdir(), 'nimbalyst-node-root-'));
    try {
      const root = join(directory, 'root');
      const outside = join(directory, 'outside');
      mkdirSync(root);
      mkdirSync(outside);
      symlinkSync(outside, join(root, 'escape'));

      await expect(ensureCheckout(
        { ...MAPPING, checkoutDir: join(root, 'escape', 'repo') },
        { runGit, exists: () => true, makeDirectory: () => {}, checkoutRoot: root },
      )).rejects.toThrow(/symlink/);

      // The same shape without the symlink is fine, so the guard is discriminating.
      mkdirSync(join(root, 'legit'), { recursive: true });
      await expect(ensureCheckout(
        { ...MAPPING, checkoutDir: join(root, 'legit') },
        { runGit, exists: () => true, makeDirectory: () => {}, checkoutRoot: root },
      )).resolves.toBe('updated');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }

    // Only the legitimate path reached git.
    expect(runGit).toHaveBeenCalledTimes(2);
  });
});

describe('workspaces file', () => {
  it('maps a requester projectId to a checkout and rejects a malformed entry', () => {
    const directory = mkdtempSync(join(tmpdir(), 'nimbalyst-node-workspaces-'));
    const file = join(directory, 'workspaces.json');
    try {
      writeFileSync(file, JSON.stringify({
        workspaces: [{
          projectId: '/Users/someone/sources/stravu-editor',
          repoUrl: 'https://github.com/nimbalyst/nimbalyst.git',
          branch: 'main',
          checkoutDir: '/workspace/stravu-editor',
        }],
      }));

      const mappings = loadWorkspaces(file);
      // A trailing separator is not a different project.
      expect(findWorkspace(mappings, '/Users/someone/sources/stravu-editor/')?.checkoutDir)
        .toBe('/workspace/stravu-editor');
      expect(findWorkspace(mappings, '/Users/someone/sources/other')).toBeUndefined();

      writeFileSync(file, JSON.stringify({ workspaces: [{ projectId: '/p', branch: 'main' }] }));
      expect(() => loadWorkspaces(file)).toThrow(/entry 0 is missing "repoUrl"/);

      writeFileSync(file, JSON.stringify({ projects: [] }));
      expect(() => loadWorkspaces(file)).toThrow(/must contain a "workspaces" array/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('host attribution', () => {
  it('carries hostDeviceId in the FIRST publication, through the real synced store', async () => {
    const pushes: Array<{ sessionId: string; change: any }> = [];
    const created: Array<Record<string, unknown>> = [];

    const base = {
      ensureReady: async () => {},
      create: async (payload: any) => { created.push(payload); },
      updateMetadata: async () => {},
      get: async () => null,
      list: async () => [],
      search: async () => [],
      delete: async () => {},
    } as any;

    const syncProvider = {
      connect: async () => {},
      disconnect: () => {},
      disconnectAll: () => {},
      isConnected: () => true,
      getStatus: () => ({ connected: true, syncing: false, lastSyncedAt: null, error: null }),
      onStatusChange: () => () => {},
      onRemoteChange: () => () => {},
      pushChange: (sessionId: string, change: any) => { pushes.push({ sessionId, change }); },
    } as any;

    // The real runtime decorator, in the real order serve uses. Wrapping the
    // other way round would stamp the database and miss the wire.
    const store = withHostAttribution(
      createSyncedSessionStore(base, syncProvider),
      'sandbox-abc',
    );

    await store.create({
      id: 'session-1',
      workspaceId: PROJECT_ID_FOR_ATTRIBUTION,
      provider: 'claude-code',
    } as any);

    // The index entry is built from the create payload. A hostDeviceId written
    // afterwards is a second write racing the first -- and if it loses, the
    // session is published unattributed and the desktop offers it to nobody.
    expect(pushes).toHaveLength(1);
    expect(pushes[0].change.metadata).toMatchObject({ hostDeviceId: 'sandbox-abc' });
    expect((created[0] as any).metadata).toMatchObject({ hostDeviceId: 'sandbox-abc' });

    // And a later metadata write cannot drop it.
    pushes.length = 0;
    await store.updateMetadata('session-1', { metadata: { phase: 'implementing' } } as any);
    expect(pushes[0].change.metadata).toMatchObject({
      hostDeviceId: 'sandbox-abc',
      phase: 'implementing',
    });
  });
});

describe('execution-host eligibility', () => {
  it('reads the index after the socket settles, because announcing alone is not enough', async () => {
    const order: string[] = [];
    const log = vi.fn();

    const synced = await ensureIndexSynced({
      provider: {
        waitForIndexReady: async () => { order.push('ready'); },
        // The server marks the socket `synced` when it answers this, and
        // `selectExecutionHost` skips a socket that is not. CollabV3Sync issues
        // it from fetchIndex() and nowhere on connect.
        fetchIndex: async () => { order.push('fetch'); return { sessions: [{}, {}] }; },
      },
      log,
    });

    expect(synced).toBe(true);
    expect(order).toEqual(['ready', 'fetch']);
    expect(log).toHaveBeenCalledWith('index-synced', { sessions: 2 });
  });

  it('reports the consequence rather than throwing when the index read fails', async () => {
    const log = vi.fn();
    const synced = await ensureIndexSynced({
      provider: {
        waitForIndexReady: async () => {},
        fetchIndex: async () => { throw new Error('Index connection not available'); },
      },
      log,
    });

    expect(synced).toBe(false);
    expect(log).toHaveBeenCalledWith('index-sync-failed', expect.objectContaining({
      error: 'Index connection not available',
      consequence: 'this node is not yet eligible to host sessions',
    }));
  });
});

describe('credential rotation loop', () => {
  /**
   * A timer that never fires on its own. The point of every test here is WHEN
   * the next attempt was scheduled for, and a real timer would either make the
   * suite wait minutes or make the assertion about `vi.advanceTimersByTime`
   * rather than about the policy.
   */
  function fakeTimers() {
    const scheduled: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    return {
      scheduled,
      setTimer: (fn: () => void, ms: number) => {
        scheduled.push({ fn, ms, cleared: false });
        return scheduled.length - 1;
      },
      clearTimer: (handle: unknown) => {
        const entry = scheduled[handle as number];
        if (entry) entry.cleared = true;
      },
      /** Fire the most recently scheduled timer, as the event loop would. */
      fire: async () => {
        const entry = scheduled[scheduled.length - 1];
        entry.fn();
        // Let the async tick behind the timer settle.
        await new Promise((resolve) => { setImmediate(resolve); });
        await new Promise((resolve) => { setImmediate(resolve); });
      },
    };
  }

  it('backs off on an unreachable server and never reports a revocation', async () => {
    const timers = fakeTimers();
    const log = vi.fn();
    const rotate = vi.fn(async () => { throw new Error('fetch failed'); });
    const onRevoked = vi.fn();

    const loop = createRefreshLoop({
      rotate,
      onRevoked,
      log,
      intervalMs: 720_000,
      retryBaseMs: 5_000,
      retryMaxMs: 20_000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    loop.start();
    // Steady state first: the rotation is scheduled well inside the token's life.
    expect(loop.nextDelayMs()).toBe(720_000);

    // A blip must not wait out the next rotation cycle: the access token expires
    // at fifteen minutes and rotation runs at twelve, so "retry next cycle" is
    // nine minutes of a node that is up and answering nothing.
    await timers.fire();
    expect(loop.nextDelayMs()).toBe(5_000);
    await timers.fire();
    expect(loop.nextDelayMs()).toBe(10_000);
    await timers.fire();
    expect(loop.nextDelayMs()).toBe(20_000);
    await timers.fire();
    // Capped, not unbounded.
    expect(loop.nextDelayMs()).toBe(20_000);

    expect(onRevoked).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('credential-refresh-failed', expect.objectContaining({
      error: 'fetch failed',
      retryInMs: 5_000,
    }));

    // And a recovery returns to the steady cadence rather than staying in backoff.
    rotate.mockImplementationOnce(async () => {});
    await timers.fire();
    expect(loop.nextDelayMs()).toBe(720_000);
  });

  it('stops for good on a revoked credential and schedules nothing further', async () => {
    const timers = fakeTimers();
    const onRevoked = vi.fn();

    const loop = createRefreshLoop({
      rotate: async () => {
        throw new CredentialRevokedError('invalid_grant', 'rejected');
      },
      onRevoked,
      log: vi.fn(),
      intervalMs: 720_000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    loop.start();
    await timers.fire();

    expect(onRevoked).toHaveBeenCalledWith('invalid_grant');
    expect(onRevoked).toHaveBeenCalledTimes(1);
    // Nothing pending: every further attempt is another chance to destroy a
    // replacement credential the desktop has since issued.
    expect(loop.nextDelayMs()).toBeUndefined();
    expect(timers.scheduled).toHaveLength(1);
  });
});

describe('serve shutdown', () => {
  function shutdownHarness(idle: () => Promise<void>) {
    const calls: string[] = [];
    return {
      calls,
      runtime: {
        stopIntake: () => { calls.push('stopIntake'); },
        cancelAll: async () => { calls.push('cancelAll'); },
        idle: async () => { calls.push('idle'); await idle(); },
      },
      disconnect: () => { calls.push('disconnect'); },
    };
  }

  it('cuts turns off before draining when the credential is revoked', async () => {
    const harness = shutdownHarness(async () => {});
    const unsubscribed = vi.fn();

    await shutdownServe({
      runtime: harness.runtime,
      unsubscribes: [
        () => { throw new Error('listener already gone'); },
        unsubscribed,
      ],
      disconnect: harness.disconnect,
      revoked: true,
      log: vi.fn(),
    });

    // cancelAll BEFORE idle: a dead socket cannot publish, so waiting for the
    // turn to finish streaming only burns the container's grace period.
    expect(harness.calls).toEqual(['stopIntake', 'cancelAll', 'idle', 'disconnect']);
    // A listener that throws must not strand the ones after it.
    expect(unsubscribed).toHaveBeenCalled();
  });

  it('holds cancellation to the same deadline as the drain', async () => {
    // A `cancel()` that never settles -- an SDK generator wedged on a socket
    // read -- used to sit OUTSIDE the timeout race and hold shutdown open until
    // the container's grace period ran out into a SIGKILL mid-write.
    const calls: string[] = [];
    const log = vi.fn();

    const started = Date.now();
    await shutdownServe({
      runtime: {
        stopIntake: () => { calls.push('stopIntake'); },
        cancelAll: () => new Promise<void>(() => { calls.push('cancelAll'); }),
        idle: async () => { calls.push('idle'); },
      },
      unsubscribes: [],
      disconnect: () => { calls.push('disconnect'); },
      revoked: true,
      graceMs: 20,
      log,
    });

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(calls).toContain('disconnect');
    expect(log).toHaveBeenCalledWith('drain-timeout', expect.objectContaining({ timeoutMs: 20 }));
    // A tight per-test timeout on purpose: the regression this guards is a
    // shutdown that never returns, and the default 20s would be paid on every
    // future run that reintroduces it.
  }, 2_000);

  it('bounds the drain and still disconnects when work will not finish', async () => {
    const harness = shutdownHarness(() => new Promise<void>(() => {}));
    const log = vi.fn();

    await shutdownServe({
      runtime: harness.runtime,
      unsubscribes: [],
      disconnect: harness.disconnect,
      revoked: false,
      graceMs: 20,
      log,
    });

    expect(harness.calls).toEqual(['stopIntake', 'idle', 'cancelAll', 'disconnect']);
    expect(log).toHaveBeenCalledWith('drain-timeout', expect.objectContaining({ timeoutMs: 20 }));
  });
});

describe('transcript publication', () => {
  it('preserves provider message identity through the node publication adapter', async () => {
    const onMessageCreated = vi.fn(async () => ({ published: true }));
    const store = createSyncedAgentMessagesStore(baseStore().store, { onMessageCreated }, vi.fn());
    await store.create({ ...message('answer'), providerMessageId: 'sdk-uuid' });
    await store.flushPending();
    expect(onMessageCreated).toHaveBeenCalledWith(expect.objectContaining({ providerMessageId: 'sdk-uuid' }), expect.any(Number));
  });
  function baseStore() {
    const written: string[] = [];
    return {
      written,
      store: {
        create: async (message: { content: string }) => { written.push(message.content); },
        list: async () => [],
      } as unknown as Parameters<typeof createSyncedAgentMessagesStore>[0],
    };
  }

  function message(content: string) {
    return {
      sessionId: 'session-1',
      source: 'assistant' as const,
      direction: 'output' as const,
      content,
      createdAt: new Date(1_700_000_000_000),
    };
  }

  it('waits for the REAL send, not just the decision to send', async () => {
    // Deliberately the production `createMessageSyncHandler`, not a stub. The
    // handler used to call `pushChange` without awaiting it, so every flush here
    // resolved while encryption and the socket write were still outstanding --
    // and a stub that resolves when it is called cannot tell the difference. If
    // the runtime's `await syncProvider.pushChange(...)` is removed, this test
    // is the one that goes red.
    const base = baseStore();
    const log = vi.fn();
    let release: (() => void) | undefined;
    const sent: string[] = [];

    const provider = {
      isConnected: () => true,
      connect: async () => {},
      pushChange: async (_sessionId: string, change: { type: string }) => {
        if (change.type !== 'message_added') return;
        await new Promise<void>((resolve) => { release = resolve; });
        sent.push('message_added');
      },
    } as unknown as Parameters<typeof createMessageSyncHandler>[0];

    const store = createSyncedAgentMessagesStore(
      base.store,
      createMessageSyncHandler(provider),
      log,
    );

    await store.create(message('first'));
    // The local write is done and the row is NOT on the wire. Disconnecting here
    // strands it: correct in this container's database, invisible on every
    // device the user owns.
    expect(base.written).toEqual(['first']);
    expect(sent).toEqual([]);

    expect(await store.flushPending(10)).toBe(1);

    release!();
    expect(await store.flushPending(200)).toBe(0);
    expect(sent).toEqual(['message_added']);
  });

  it('retains a row the REAL handler could not connect for', async () => {
    // The handler reports a failed connect by RETURNING `{ published: false }`
    // -- it never threw, and it still does not. A store that only watched for a
    // rejection therefore recorded zero failures while sending nothing, which
    // is the worst possible shape: a node that looks healthy and is silent.
    const base = baseStore();
    const log = vi.fn();
    let reachable = false;
    const pushed: string[] = [];

    const provider = {
      isConnected: () => reachable,
      connect: async () => {
        if (!reachable) throw new Error('index socket is not open');
      },
      pushChange: async (_sessionId: string, change: { type: string }) => {
        pushed.push(change.type);
      },
    } as unknown as Parameters<typeof createMessageSyncHandler>[0];

    const store = createSyncedAgentMessagesStore(
      base.store,
      createMessageSyncHandler(provider),
      log,
    );

    await store.create(message('stranded'));
    expect(await store.flushPending(50)).toBe(0);
    expect(pushed).toEqual([]);
    expect(store.failedCount()).toBe(1);

    reachable = true;
    expect(await store.retryFailed()).toBe(0);
    expect(pushed).toContain('message_added');
  });

  it('keeps the flush open while a reconnect retry is still publishing', async () => {
    // The retry runs on a reconnect, and shutdown can begin at any point after
    // that. A retry that is not registered as pending makes `flushPending()`
    // report zero while rows are still on their way out, and the socket is then
    // torn down underneath them -- the exact loss the flush exists to prevent.
    const base = baseStore();
    const log = vi.fn();
    let connected = false;
    let release: (() => void) | undefined;
    const sent: string[] = [];

    const store = createSyncedAgentMessagesStore(
      base.store,
      {
        onMessageCreated: async (published) => {
          if (!connected) throw new Error('socket closed');
          await new Promise<void>((resolve) => { release = resolve; });
          sent.push(published.content);
        },
      },
      log,
    );

    await store.create(message('slow-retry'));
    expect(await store.flushPending(50)).toBe(0);
    expect(store.failedCount()).toBe(1);

    connected = true;
    const retrying = store.retryFailed();
    // Give the batch a tick to start and park on the deferred publication.
    await new Promise((resolve) => { setImmediate(resolve); });

    expect(await store.flushPending(10)).toBe(1);
    expect(sent).toEqual([]);

    release!();
    expect(await retrying).toBe(0);
    expect(await store.flushPending(200)).toBe(0);
    expect(sent).toEqual(['slow-retry']);
  });

  it('does not retain a row the provider deliberately did not send', async () => {
    // Filtered content and sync-disabled sessions come back `published: false`
    // too. Retaining those means retrying forever something that will be
    // refused identically every time.
    const base = baseStore();
    const log = vi.fn();

    const store = createSyncedAgentMessagesStore(
      base.store,
      {
        onMessageCreated: async () => ({
          published: false,
          reason: 'filtered from session-room sync',
          retryable: false,
        }),
      },
      log,
    );

    await store.create(message('filtered'));
    expect(await store.flushPending(50)).toBe(0);
    expect(store.failedCount()).toBe(0);
    expect(log).toHaveBeenCalledWith('transcript-not-published', expect.objectContaining({
      reason: 'filtered from session-room sync',
    }));
  });

  it('retains a failed publication and retries it when the socket comes back', async () => {
    const base = baseStore();
    const log = vi.fn();
    let connected = false;
    const sent: string[] = [];

    const store = createSyncedAgentMessagesStore(
      base.store,
      {
        onMessageCreated: async (published) => {
          if (!connected) throw new Error('socket closed');
          sent.push(published.content);
        },
      },
      log,
    );

    // The local write still succeeds: a sync failure must never fail a write
    // that already landed.
    await expect(store.create(message('orphan'))).resolves.toBeUndefined();
    expect(await store.flushPending(50)).toBe(0);
    expect(base.written).toEqual(['orphan']);
    expect(store.failedCount()).toBe(1);
    expect(log).toHaveBeenCalledWith('transcript-sync-failed', expect.objectContaining({
      sessionId: 'session-1',
      error: 'socket closed',
    }));

    // The usual cause is a send that raced the twelve-minute rotation, so the
    // reconnect is exactly when a retry can work.
    connected = true;
    expect(await store.retryFailed()).toBe(0);
    expect(sent).toEqual(['orphan']);
    expect(store.failedCount()).toBe(0);
  });
});

describe('serve log', () => {
  it('renders one line per transition and never breaks it across a multi-line value', () => {
    const lines: string[] = [];
    const log = createStderrLogger((line) => lines.push(line));

    log('turn-finished', {
      sessionId: 'session-1',
      error: 'fatal: could not read\nUsername for https://github.com',
      absent: undefined,
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      '[nimbalyst-node] turn-finished sessionId=session-1 '
      + 'error="fatal: could not read Username for https://github.com"\n',
    );
    expect(lines[0]).not.toContain('absent');
  });
});

// ---------------------------------------------------------------------------
// Host session operations against real SQLite
// ---------------------------------------------------------------------------

/**
 * A local host over a real database file. `crash` drops it without teardown:
 * its timers stop (a dead process has none) and the database handle closes
 * with whatever was committed; nothing drains, nothing is cancelled. A new
 * `boot` over the same file then runs recovery against what is actually there.
 */
function hostLab() {
  const directory = mkdtempSync(join(tmpdir(), 'nimbalyst-host-lab-'));
  const stateDir = join(directory, 'state');
  mkdirSync(stateDir, { mode: 0o700 });
  const projectDir = join(directory, 'project');
  mkdirSync(projectDir);
  const dbPath = join(directory, 'nimbalyst.sqlite');

  function boot(options: {
    hang?: Set<string>; hangCreate?: boolean; ask?: Set<string>; hangDelivery?: boolean;
    /** Replaces the scripted turn; `write` commits a transcript row through the notifying store. */
    turn?: (input: RunTurnInput, write: (content: string) => Promise<void>) => Promise<{ error?: string }>;
    shutdownGraceMs?: number;
  } = {}) {
    const db = openDatabase(dbPath).db;
    const commits = createCommitNotifier();
    const sessionStore = createNodeSessionStore(db);
    const messages = withCommitNotifications(createNodeAgentMessagesStore(db), commits);
    const executions: string[] = [];
    const notes: string[] = [];
    /** Every decision's state at the moment each prompt's turn began. */
    const decisionStatesAtStart = new Map<string, string[]>();
    const never = new Promise<never>(() => {});
    const host = createLocalHost({
      db, stateDir, commits, log: () => {}, hostName: 'lab host',
      ...(options.shutdownGraceMs !== undefined ? { shutdownGraceMs: options.shutdownGraceMs } : {}),
      createSession: async (input) => {
        const id = randomUUID();
        await sessionStore.create({ id, workspaceId: input.projectId, provider: input.provider, ...(input.metadata ? { metadata: input.metadata } : {}) } as Parameters<typeof sessionStore.create>[0]);
        if (options.hangCreate) await never;
        return { id };
      },
      runTurn: async (input) => {
        if (options.turn) {
          executions.push(input.prompt);
          return options.turn(input, (content) => messages.create({ sessionId: input.sessionId, source: 'claude-code', direction: 'output', content, createdAt: new Date() }));
        }
        executions.push(input.prompt);
        decisionStatesAtStart.set(input.prompt, (db.prepare('SELECT decision_id, state FROM host_decisions ORDER BY opened_at').all() as Array<{ decision_id: string; state: string }>).map((row) => `${row.decision_id}=${row.state}`));
        let stop!: () => void;
        const stopped = new Promise<'stopped'>((resolve) => { stop = () => resolve('stopped'); });
        input.onTurnStarted({ cancel: async () => { stop(); } });
        await messages.create({ sessionId: input.sessionId, source: 'claude-code', direction: 'output', content: `${input.prompt}: working`, createdAt: new Date() });
        if (options.hang?.has(input.prompt)) await never;
        if (options.ask?.has(input.prompt)) {
          // A provider waiting on a person: raise through the real broker and
          // wait for the answer or a stop. On a stop this handle never reports
          // a closure, so only the turn's end can close the decision.
          const question = new LabQuestion(input.sessionId, input.prompt, options.hangDelivery ?? false);
          await input.decisionSink!.raise(question);
          const answer = await Promise.race([question.answered, stopped]);
          if (answer === 'stopped') return { error: 'Stopped by the user' };
          await messages.create({ sessionId: input.sessionId, source: 'claude-code', direction: 'output', content: `${input.prompt}: picked ${JSON.stringify(answer)}`, createdAt: new Date() });
        }
        await messages.create({ sessionId: input.sessionId, source: 'claude-code', direction: 'output', content: `${input.prompt}: done`, createdAt: new Date() });
        return {};
      },
      noteInterrupted: async (sessionId, prompt) => {
        notes.push(prompt);
        await messages.create({ sessionId, source: 'system', direction: 'output', content: `interrupted: ${prompt}`, createdAt: new Date() });
      },
    });
    const fromClients: string[] = [];
    let dropNext: ((frame: HostFrame) => boolean) | null = null;
    let dropReply: ((frame: HostFrame) => boolean) | null = null;
    /** Connect a pipe; `drop` loses one matching frame in the given direction and closes. */
    function connect() {
      const pair = createMemoryPipePair();
      const hostSide: HostPipe = {
        get closed() { return pair.host.closed; },
        send: (frame) => {
          if (dropReply?.(frame)) { dropReply = null; pair.host.close(); return 'ok'; }
          return pair.host.send(frame);
        },
        onFrame: (cb) => pair.host.onFrame((frame) => {
          fromClients.push(frame.type);
          if (dropNext?.(frame)) { dropNext = null; pair.host.close(); return; }
          cb(frame);
        }),
        onClose: (cb) => pair.host.onClose(cb),
        close: (reason) => pair.host.close(reason),
      };
      host.attach(hostSide);
      return pair;
    }
    return {
      db, host, executions, notes, fromClients, connect, decisionStatesAtStart,
      dropIncoming(match: (frame: HostFrame) => boolean) { dropNext = match; },
      /** Lose one matching frame on its way to the client, then close the pipe. */
      dropOutgoing(match: (frame: HostFrame) => boolean) { dropReply = match; },
      crash() { host.responder.close(); db.close(); },
      async stop() { await host.shutdown(); db.close(); },
    };
  }
  return { directory, stateDir, projectDir, dbPath, boot, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

/**
 * A question raised the way the Claude adapter raises one: an in-process waiter
 * that `deliver` settles synchronously. With `hangDelivery` the provider never
 * acknowledges, the case of an answer crossing a boundary when the host dies.
 */
class LabQuestion implements LiveDecisionHandle {
  readonly provider = 'claude-code';
  readonly generation = 'lab-generation';
  readonly kind = 'askUserQuestion';
  readonly title = 'Which database?';
  readonly request = { questions: [{ question: 'Which database?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }] };
  readonly providerRequestId: string;
  closed: ProviderClosure | null = null;
  delivered = 0;
  readonly answered: Promise<unknown>;
  private settle!: (value: unknown) => void;
  constructor(readonly sessionId: string, prompt: string, private readonly hang: boolean) {
    this.providerRequestId = `toolu_${prompt}`;
    this.answered = new Promise((resolve) => { this.settle = resolve; });
  }
  deliver(answer: ProviderAnswer): DeliveryOutcome | Promise<DeliveryOutcome> {
    this.delivered += 1;
    if (this.hang) return new Promise<DeliveryOutcome>(() => {});
    this.settle(answer.type === 'answer' ? answer.value : 'declined');
    return { outcome: 'accepted' };
  }
  onClosed(): () => void { return () => {}; }
}

const SQLITE_ANSWER = { type: 'answer' as const, value: { answers: { 'Which database?': 'SQLite' } } };

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function labClient(connect: () => Promise<HostPipe>, store = createMemoryHostClientStore(), renders: string[] = ['askUserQuestion', 'exitPlanMode']) {
  // Jitter at its low end keeps reconnects inside the test budget.
  const client = createHostClient({ connect, store, client: { name: 'lab', version: '0', instanceId: 'lab' }, random: () => 0, renders: { decisionKinds: renders } });
  const events: HostClientEvent[] = [];
  client.onEvent((event) => events.push(event));
  return { client, store, events };
}

describe('host session operations across restarts', () => {
  it('resends only within one host boot', async () => {
    const lab = hostLab();
    let current = lab.boot({ hang: new Set(['recorded']) });
    let hostDown = false;
    const c = labClient(async () => {
      if (hostDown) throw new Error('connection refused');
      return current.connect().client;
    });
    c.client.start();
    await c.client.whenReady();
    const { projectId } = await c.client.request<{ projectId: string }>({ type: 'registerProject', requestId: 'r', path: lab.projectDir });
    const { sessionId } = await c.client.createSession({ projectId, provider: 'claude-code' });

    // Stored by the host, reply lost, and the host stops before the client can reconnect.
    const firstBoot = current;
    hostDown = true;
    firstBoot.dropOutgoing((frame) => frame.type === 'reply' && frame.ok && (frame.result as { promptId?: string }).promptId === 'p-recorded');
    const recorded = c.client.submitPrompt({ sessionId, text: 'recorded', promptId: 'p-recorded' });
    await vi.waitFor(() => expect(firstBoot.executions).toEqual(['recorded']));
    await vi.waitFor(() => expect(c.client.status().state).toBe('connecting'));
    expect(c.store.listOutbox()).toEqual([expect.objectContaining({ id: 'p-recorded', sentOnBootId: firstBoot.host.bootId })]);
    // A second entry the same boot was sent but never stored (lost on the way in),
    // as the client's persisted outbox records it.
    c.store.putOutbox({ id: 'p-lost', op: 'submitPrompt', request: { type: 'submitPrompt', sessionId, promptId: 'p-lost', text: 'lost' }, sentOnBootId: firstBoot.host.bootId, sends: 1, state: 'pending', createdAt: 1 });
    expect(firstBoot.host.queue.get('p-lost')).toBeNull();
    firstBoot.crash();

    // Recovery runs before the new boot accepts connections, as startLocalHost does.
    const secondBoot = lab.boot();
    await secondBoot.host.recover();
    current = secondBoot;
    hostDown = false;
    await expect(recorded).resolves.toEqual({ promptId: 'p-recorded', status: 'interrupted', duplicate: true });
    await vi.waitFor(() => expect(c.events).toContainEqual(expect.objectContaining({ type: 'outboxNeedsUser', entry: expect.objectContaining({ id: 'p-lost', message: 'lab host has no record of this. It restarted before confirming it.' }) })));
    // Nothing was resent to the new boot, and nothing ran there.
    expect(current.fromClients).not.toContain('submitPrompt');
    expect(current.fromClients).toContain('getOperationStatus');
    expect(current.executions).toEqual([]);

    // The user chooses Send again: it runs once.
    await expect(c.client.sendAgain('p-lost')).resolves.toMatchObject({ promptId: 'p-lost', duplicate: false });
    await current.host.runtime.idle();
    expect(current.executions).toEqual(['lost']);
    c.client.close();
    await current.stop();
    lab.cleanup();
  });

  it('creates one session per request id across a restart and keeps the initial prompt with its session across a crash', async () => {
    const lab = hostLab();
    let current = lab.boot();
    let c = labClient(async () => current.connect().client);
    c.client.start();
    await c.client.whenReady();
    const { projectId } = await c.client.request<{ projectId: string }>({ type: 'registerProject', requestId: 'r', path: lab.projectDir });
    const first = await c.client.createSession({ projectId, provider: 'claude-code', requestId: 'same', initialPrompt: { text: 'hello' } });
    await current.host.runtime.idle();
    c.client.close();
    await current.stop();

    current = lab.boot();
    await current.host.recover();
    c = labClient(async () => current.connect().client);
    c.client.start();
    await c.client.whenReady();
    const again = await c.client.createSession({ projectId, provider: 'claude-code', requestId: 'same', initialPrompt: { text: 'hello' } });
    expect(again).toEqual({ sessionId: first.sessionId, created: false, initialPromptId: 'request:same' });
    expect((current.db.prepare('SELECT COUNT(*) AS n FROM ai_sessions').get() as { n: number }).n).toBe(1);
    expect(current.executions).toEqual([]);
    c.client.close();
    await current.stop();

    // The session row and its create record are committed; the host dies before queueing the prompt.
    current = lab.boot({ hangCreate: true });
    c = labClient(async () => current.connect().client);
    c.client.start();
    await c.client.whenReady();
    void c.client.createSession({ projectId, provider: 'claude-code', requestId: 'interrupted-create', initialPrompt: { text: 'never queued' } }).catch(() => {});
    await vi.waitFor(() => expect((current.db.prepare('SELECT COUNT(*) AS n FROM ai_sessions').get() as { n: number }).n).toBe(2));
    expect(current.host.queue.get('request:interrupted-create')).toBeNull();
    current.crash();
    c.client.close();

    current = lab.boot();
    await current.host.recover();
    await current.host.runtime.idle();
    expect(current.executions).toEqual(['never queued']);
    expect(current.host.queue.get('request:interrupted-create')?.status).toBe('completed');
    await current.stop();
    lab.cleanup();
  });

  it('reports a restart mid-turn as interrupted and never runs it again, including the initial prompt', async () => {
    const lab = hostLab();
    let current = lab.boot({ hang: new Set(['first']) });
    const c = labClient(async () => current.connect().client);
    c.client.start();
    await c.client.whenReady();
    const { projectId } = await c.client.request<{ projectId: string }>({ type: 'registerProject', requestId: 'r', path: lab.projectDir });
    const { sessionId } = await c.client.createSession({ projectId, provider: 'claude-code', requestId: 'c1', initialPrompt: { text: 'first' } });
    await vi.waitFor(() => expect(current.executions).toEqual(['first']));
    await c.client.submitPrompt({ sessionId, text: 'queued', promptId: 'p-queued' });
    expect(await c.client.request({ type: 'cancelPrompt', sessionId, epoch: c.store.getBinding()!.epoch, promptId: 'p-queued' })).toEqual({ status: 'cancelled' });
    const epoch = c.store.getBinding()!.epoch;
    current.crash();

    const secondBoot = lab.boot();
    await secondBoot.host.recover();
    current = secondBoot;
    await vi.waitFor(() => expect(c.events.some((event) => event.type === 'hostRestarted')).toBe(true), { timeout: 5000 });
    await vi.waitFor(() => expect(c.client.status().state).toBe('ready'));
    await current.host.runtime.idle();
    expect(current.executions).toEqual([]);
    expect(current.notes).toEqual(['first']);
    expect(await c.client.getOperationStatus([{ op: 'submitPrompt', sessionId, promptId: 'request:c1' }])).toEqual([
      { op: 'submitPrompt', sessionId, promptId: 'request:c1', recorded: true, status: 'interrupted' },
    ]);
    // A delayed stop and a duplicate cancel, after the restart, change nothing.
    expect(await c.client.request({ type: 'stop', sessionId, epoch, promptId: 'request:c1' })).toEqual({ stopped: false, status: 'interrupted' });
    expect(await c.client.request({ type: 'cancelPrompt', sessionId, epoch, promptId: 'p-queued' })).toEqual({ status: 'cancelled' });
    const state = await c.client.request<HostSessionState>({ type: 'getSessionState', sessionId });
    expect(state).toMatchObject({ status: 'interrupted', turn: null, queue: [], decisions: [], lastTurn: { promptId: 'request:c1', outcome: 'interrupted' } });
    expect(current.executions).toEqual([]);
    c.client.close();
    await current.stop();
    lab.cleanup();
  });

  it('lets a fresh client see and answer a question asked while nobody was connected, exactly once', async () => {
    const lab = hostLab();
    const current = lab.boot({ ask: new Set(['first']) });

    // Client A creates the session and is gone before the agent asks.
    const a = labClient(async () => current.connect().client);
    a.client.start();
    await a.client.whenReady();
    const { projectId } = await a.client.request<{ projectId: string }>({ type: 'registerProject', requestId: 'r', path: lab.projectDir });
    const { sessionId } = await a.client.createSession({ projectId, provider: 'claude-code', requestId: 'c1', initialPrompt: { text: 'first' } });
    a.client.close();
    await vi.waitFor(() => expect(current.db.prepare(`SELECT state FROM host_decisions`).all()).toEqual([{ state: 'open' }]));

    // Client B: nothing cached, connects, catches up.
    const b = labClient(async () => current.connect().client);
    b.client.start();
    await b.client.whenReady();
    const state = await b.client.request<HostSessionState>({ type: 'getSessionState', sessionId });
    expect(state.status).toBe('waiting');
    expect(state.decisions).toEqual([expect.objectContaining({
      decisionId: 'toolu_first', kind: 'askUserQuestion', promptId: 'request:c1', state: 'open',
      renderable: true, declineAvailable: true, request: new LabQuestion(sessionId, 'first', false).request,
    })]);
    b.client.openSession(sessionId);
    await vi.waitFor(() => expect(b.client.range(sessionId)?.rows.some((row) => row.content.includes('"nimbalyst_tool_use"') && row.content.includes('toolu_first'))).toBe(true));

    const answered = await b.client.answerDecision({ sessionId, decisionId: 'toolu_first', answerId: 'answer-b', answer: SQLITE_ANSWER });
    expect(answered).toMatchObject({ outcome: 'applied', state: 'answered', decisionId: 'toolu_first', answerId: 'answer-b', duplicate: false });
    await current.host.runtime.idle();
    await vi.waitFor(() => expect(b.client.range(sessionId)?.rows.at(-1)?.content).toBe('first: done'));

    // B holds exactly what the host stored, the question and its result included.
    const stored = createSqliteTranscriptSource(current.db).readAfter(sessionId, 0, 1000).map(projectTranscriptRow);
    expect(b.client.range(sessionId)!.rows).toEqual(stored);
    expect(stored.map((row) => row!.content)).toEqual(expect.arrayContaining([
      expect.stringContaining('"nimbalyst_tool_use"'),
      expect.stringContaining('"nimbalyst_tool_result"'),
      'first: picked {"answers":{"Which database?":"SQLite"}}',
    ]));
    expect(current.executions).toEqual(['first']);

    // A later answer is told the truth; a repeat of B's own id is told it applied.
    expect(await b.client.answerDecision({ sessionId, decisionId: 'toolu_first', answerId: 'answer-late', answer: SQLITE_ANSWER }))
      .toMatchObject({ outcome: 'decisionClosed', state: 'answered' });
    expect(await b.client.answerDecision({ sessionId, decisionId: 'toolu_first', answerId: 'answer-b', answer: SQLITE_ANSWER }))
      .toMatchObject({ outcome: 'applied', state: 'answered', duplicate: true });
    expect((await b.client.request<HostSessionState>({ type: 'getSessionState', sessionId })).decisions).toEqual([]);
    b.client.close();
    await current.stop();
    lab.cleanup();
  });

  /** Register a project, create a session whose initial prompt asks, and wait for the question to be open. */
  async function sessionWithQuestion(lab: ReturnType<typeof hostLab>, current: ReturnType<ReturnType<typeof hostLab>['boot']>, c: ReturnType<typeof labClient>) {
    const { projectId } = await c.client.request<{ projectId: string }>({ type: 'registerProject', requestId: 'r', path: lab.projectDir });
    const { sessionId } = await c.client.createSession({ projectId, provider: 'claude-code', requestId: 'c1', initialPrompt: { text: 'first' } });
    await vi.waitFor(() => expect(current.db.prepare(`SELECT state FROM host_decisions`).all()).toEqual([{ state: 'open' }]));
    return sessionId;
  }

  const resultRow = (rows: Array<{ content: string }> | undefined, outcome: string) => (rows ?? []).find((row) => row.content.includes('"nimbalyst_tool_result"') && row.content.includes(`\\"outcome\\":\\"${outcome}\\"`));

  it('tells every other viewer a decision closed without being asked, and offers decline for a kind a client cannot show', async () => {
    const lab = hostLab();
    const current = lab.boot({ ask: new Set(['first']) });
    const b = labClient(async () => current.connect().client);
    b.client.start();
    await b.client.whenReady();
    const sessionId = await sessionWithQuestion(lab, current, b);
    // C declares no decision kind: it gets the decision without its body, decline only.
    const c = labClient(async () => current.connect().client, createMemoryHostClientStore(), []);
    c.client.start();
    await c.client.whenReady();
    b.client.openSession(sessionId);
    c.client.openSession(sessionId);

    const seenByC = (await c.client.request<HostSessionState>({ type: 'getSessionState', sessionId })).decisions;
    expect(seenByC).toEqual([expect.objectContaining({ decisionId: 'toolu_first', renderable: false, needs: ['decisionKind:askUserQuestion'], declineAvailable: true })]);
    expect(seenByC[0]).not.toHaveProperty('request');
    await expect(c.client.request({ type: 'getDecision', sessionId, decisionId: 'toolu_first' })).rejects.toMatchObject({ error: { code: 'decisionNotRenderable' } });
    expect(await b.client.request({ type: 'getDecision', sessionId, decisionId: 'toolu_first' })).toMatchObject({ decision: { decisionId: 'toolu_first', state: 'open', request: { questions: [expect.objectContaining({ question: 'Which database?' })] } } });

    const sentBefore = current.fromClients.length;
    expect(await b.client.answerDecision({ sessionId, decisionId: 'toolu_first', answerId: 'answer-b', answer: SQLITE_ANSWER })).toMatchObject({ outcome: 'applied' });
    // C learns from a push, not from asking.
    await vi.waitFor(() => expect(c.events.some((event) => event.type === 'sessionState' && event.state.decisions.length === 0)).toBe(true));
    expect(current.fromClients.slice(sentBefore)).not.toContain('getSessionState');
    expect(current.fromClients.slice(sentBefore).filter((type) => type === 'answerDecision')).toHaveLength(1);
    b.client.close();
    c.client.close();
    await current.stop();
    lab.cleanup();
  });

  it('reports a question open when the host died as interrupted, everywhere, and runs nothing again', async () => {
    const lab = hostLab();
    let current = lab.boot({ ask: new Set(['first']) });
    const c = labClient(async () => current.connect().client);
    c.client.start();
    await c.client.whenReady();
    const sessionId = await sessionWithQuestion(lab, current, c);
    c.client.openSession(sessionId);
    await vi.waitFor(() => expect(c.client.range(sessionId)?.rows.some((row) => row.content.includes('"nimbalyst_tool_use"'))).toBe(true));
    current.crash();

    const second = lab.boot();
    await second.host.recover();
    current = second;
    await vi.waitFor(() => expect(c.events.some((event) => event.type === 'hostRestarted')).toBe(true), { timeout: 5000 });
    await vi.waitFor(() => expect(c.client.status().state).toBe('ready'));

    expect(await c.client.request<HostSessionState>({ type: 'getSessionState', sessionId })).toMatchObject({ status: 'interrupted', decisions: [], lastTurn: { outcome: 'interrupted' } });
    expect(await c.client.getOperationStatus([{ op: 'answerDecision', sessionId, decisionId: 'toolu_first', answerId: 'never-sent' }])).toEqual([
      { op: 'answerDecision', sessionId, decisionId: 'toolu_first', answerId: 'never-sent', outcome: 'closedWithoutThisAnswer', decisionState: 'interrupted', reason: expect.stringContaining('restarted') },
    ]);
    await vi.waitFor(() => expect(resultRow(c.client.range(sessionId)?.rows, 'interrupted')).toBeDefined());
    expect(await c.client.answerDecision({ sessionId, decisionId: 'toolu_first', answerId: 'too-late', answer: SQLITE_ANSWER })).toMatchObject({ outcome: 'decisionClosed', state: 'interrupted' });
    await current.host.runtime.idle();
    expect(current.executions).toEqual([]);
    c.client.close();
    await current.stop();
    lab.cleanup();
  });

  it('reports an answer the host died delivering as unknown, everywhere, and never sends it again', async () => {
    const lab = hostLab();
    let current = lab.boot({ ask: new Set(['first']), hangDelivery: true });
    const c = labClient(async () => current.connect().client);
    c.client.start();
    await c.client.whenReady();
    const sessionId = await sessionWithQuestion(lab, current, c);
    c.client.openSession(sessionId);
    const answering = c.client.answerDecision({ sessionId, decisionId: 'toolu_first', answerId: 'answer-1', answer: SQLITE_ANSWER });
    await vi.waitFor(() => expect(current.db.prepare(`SELECT state, answer_id FROM host_decisions`).all()).toEqual([{ state: 'delivering', answer_id: 'answer-1' }]));
    current.crash();

    const second = lab.boot();
    await second.host.recover();
    current = second;
    // The client asks what became of it; it does not resend to the new boot.
    await expect(answering).resolves.toEqual({ decisionId: 'toolu_first', answerId: 'answer-1', outcome: 'appliedUnknown', reason: expect.stringContaining('may or may not'), duplicate: true });
    expect(current.fromClients).toContain('getOperationStatus');
    expect(current.fromClients).not.toContain('answerDecision');

    expect(await c.client.request<HostSessionState>({ type: 'getSessionState', sessionId })).toMatchObject({ status: 'interrupted', decisions: [] });
    expect(await c.client.getOperationStatus([{ op: 'answerDecision', sessionId, decisionId: 'toolu_first', answerId: 'answer-1' }])).toEqual([
      expect.objectContaining({ op: 'answerDecision', outcome: 'unknown', decisionState: 'unknown' }),
    ]);
    await vi.waitFor(() => expect(resultRow(c.client.range(sessionId)?.rows, 'unknown')).toBeDefined());
    expect(current.db.prepare(`SELECT state, answer_id FROM host_decisions`).all()).toEqual([{ state: 'unknown', answer_id: 'answer-1' }]);
    await current.host.runtime.idle();
    expect(current.executions).toEqual([]);
    c.client.close();
    await current.stop();
    lab.cleanup();
  });

  it('closes a question left open by a stopped turn before the next queued prompt starts', async () => {
    const lab = hostLab();
    const current = lab.boot({ ask: new Set(['first']) });
    const c = labClient(async () => current.connect().client);
    c.client.start();
    await c.client.whenReady();
    const sessionId = await sessionWithQuestion(lab, current, c);
    await c.client.submitPrompt({ sessionId, text: 'second', promptId: 'p-second' });
    const epoch = c.store.getBinding()!.epoch;
    expect(await c.client.request({ type: 'stop', sessionId, epoch, promptId: 'request:c1' })).toMatchObject({ stopped: true });
    await vi.waitFor(() => expect(current.executions).toEqual(['first', 'second']));
    await current.host.runtime.idle();
    // The handle never reported a closure; the turn's end closed it, before 'second' began.
    expect(current.decisionStatesAtStart.get('second')).toEqual(['toolu_first=cancelled']);
    expect((await c.client.request<HostSessionState>({ type: 'getSessionState', sessionId })).decisions).toEqual([]);
    expect(await c.client.answerDecision({ sessionId, decisionId: 'toolu_first', answerId: 'late', answer: SQLITE_ANSWER })).toMatchObject({ outcome: 'decisionClosed', state: 'cancelled' });
    c.client.close();
    await current.stop();
    lab.cleanup();
  });

  it('shuts down within its deadline while a turn is still starting, and the turn was told to stop', async () => {
    const lab = hostLab();
    let signal: AbortSignal | undefined;
    const starting = deferred();
    // The worst case: a turn wedged in preparation that never looks at its signal.
    const current = lab.boot({ shutdownGraceMs: 50, turn: async (input) => { signal = input.signal; starting.resolve(); return new Promise(() => {}); } });
    const c = labClient(async () => current.connect().client);
    c.client.start();
    await c.client.whenReady();
    const { projectId } = await c.client.request<{ projectId: string }>({ type: 'registerProject', requestId: 'r', path: lab.projectDir });
    await c.client.createSession({ projectId, provider: 'claude-code', requestId: 'c1', initialPrompt: { text: 'wedged' } });
    await starting.promise;
    await current.host.shutdown();
    expect(signal?.aborted).toBe(true);
    expect(current.host.responder.connectionCount()).toBe(0);
    c.client.close();
    current.db.close();
    lab.cleanup();
  });

  it('runs every turn of a session created in planning mode in planning, with no mode on any prompt', async () => {
    const { registerNodeHostEnvironment } = await import('../host/nodeHost.js');
    registerNodeHostEnvironment();
    const { SessionManager } = await import('@nimbalyst/runtime/ai/server/SessionManager');
    const lab = hostLab();
    const db = openDatabase(lab.dbPath).db;
    const store = createNodeSessionStore(db);
    const manager = new SessionManager(store);
    await manager.initialize();
    const turnModes: Array<[string, string]> = [];
    const host = createLocalHost({
      db, stateDir: lab.stateDir, commits: createCommitNotifier(), log: () => {},
      createSession: (input) => createLocalSessionRow(manager, input),
      runTurn: async (input) => {
        input.onTurnStarted({ cancel: async () => {} });
        // What NimbalystNode.runTurn decides from the stored row (per-prompt mode first).
        const session = await store.get(input.sessionId);
        turnModes.push([input.prompt, input.options?.mode ?? session?.mode ?? 'agent']);
        return {};
      },
    });
    await host.recover();
    const pair = createMemoryPipePair();
    host.attach(pair.host);
    const c = labClient(async () => pair.client);
    c.client.start();
    await c.client.whenReady();
    const { projectId } = await c.client.request<{ projectId: string }>({ type: 'registerProject', requestId: 'r', path: lab.projectDir });
    const planning = await c.client.createSession({ projectId, provider: 'claude-code', requestId: 'c1', mode: 'planning', initialPrompt: { text: 'plan it' } });
    await host.runtime.idle();
    await c.client.submitPrompt({ sessionId: planning.sessionId, text: 'and then' });
    await host.runtime.idle();
    // `auto` cannot be stored (the schema admits planning and agent); on a host it is agent.
    const auto = await c.client.createSession({ projectId, provider: 'claude-code', requestId: 'c2', mode: 'auto', initialPrompt: { text: 'auto' } });
    await host.runtime.idle();
    // A per-prompt `auto` runs as agent too. The wire type admits only planning
    // and agent per prompt and the responder does not check, so only an untyped
    // client can send it.
    await c.client.submitPrompt({ sessionId: auto.sessionId, text: 'auto prompt', options: { mode: 'auto' } as unknown as { mode: 'agent' } });
    await host.runtime.idle();
    expect((await store.get(planning.sessionId))?.mode).toBe('planning');
    expect((await store.get(auto.sessionId))?.mode).toBe('agent');
    expect(turnModes).toEqual([['plan it', 'planning'], ['and then', 'planning'], ['auto', 'agent'], ['auto prompt', 'agent']]);
    c.client.close();
    await host.shutdown();
    db.close();
    lab.cleanup();
  });

  it('answers with the shapes the golden fixtures fix', async () => {
    // A value's shape: object keys with their shapes, an array's first element, a primitive's type.
    const shapeOf = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.length > 0 ? [shapeOf(value[0])] : [];
      if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, shapeOf((value as Record<string, unknown>)[key])]));
      return value === null ? 'null' : typeof value;
    };
    const fixture = (name: string) => JSON.parse(readFileSync(join(HERE, '../../../collab-protocol/fixtures/hostSession', `${name}.json`), 'utf8')) as Record<string, any>;
    const lab = hostLab();
    const current = lab.boot({ ask: new Set(['first']) });
    const pair = current.connect();
    const received: HostFrame[] = [];
    pair.client.onFrame((frame) => received.push(frame));
    let n = 0;
    const request = async (frame: Record<string, unknown>): Promise<Record<string, any>> => {
      const reqId = `fx-${++n}`;
      pair.client.send({ ...frame, reqId } as unknown as HostFrame);
      await vi.waitFor(() => expect(received.some((f) => (f as { reqId?: string }).reqId === reqId)).toBe(true));
      return received.find((f) => (f as { reqId?: string }).reqId === reqId) as unknown as Record<string, any>;
    };
    const same = (produced: unknown, name: string, pick: (f: Record<string, any>) => unknown = (f) => f) =>
      expect(shapeOf(produced), name).toEqual(shapeOf(pick(fixture(name))));

    const hello = await request({ type: 'hello', protocol: { min: 1, max: 1 }, client: { name: 'fx', version: '0', instanceId: 'fx' }, renders: { decisionKinds: ['askUserQuestion'] } });
    same(hello, 'helloReply');
    expect(hello.result.capabilities).toEqual(fixture('helloReply').result.capabilities);
    expect(hello.result.decisionKinds).toEqual(fixture('helloReply').result.decisionKinds);
    const registered = await request({ type: 'registerProject', requestId: 'r', path: lab.projectDir });
    same(registered, 'registerProjectReply');
    const epoch = hello.result.epoch;
    const created = await request({ type: 'createSession', requestId: 'c1', epoch, projectId: registered.result.projectId, provider: 'claude-code', initialPrompt: { text: 'first' } });
    same(created, 'createSessionReply');
    const sessionId = created.result.sessionId;
    // The create status names the initial prompt, as the create reply does.
    const createStatus = await request({ type: 'getOperationStatus', ops: [{ op: 'createSession', requestId: 'c1' }] });
    same(createStatus.result.results[0], 'getOperationStatusReply', (f) => f.result.results[0]);
    expect(createStatus.result.results[0].initialPromptId).toBe(created.result.initialPromptId);

    await vi.waitFor(() => expect(current.db.prepare(`SELECT state FROM host_decisions`).all()).toEqual([{ state: 'open' }]));
    const state = await request({ type: 'getSessionState', sessionId });
    expect(Object.keys(state.result).sort()).toEqual(Object.keys(fixture('getSessionStateReply').result).sort());
    // `request` is the provider's own body (opaque here); the summary around it is fixed.
    const withoutBody = ({ request: body, ...rest }: Record<string, unknown>) => ({ ...rest, hasBody: body !== undefined });
    same(withoutBody(state.result.decisions[0]), 'getSessionStateReply', (f) => withoutBody(f.result.decisions[0]));
    const submitted = await request({ type: 'submitPrompt', sessionId, epoch, promptId: 'p2', text: 'later' });
    const again = await request({ type: 'submitPrompt', sessionId, epoch, promptId: 'p2', text: 'later' });
    same(again, 'submitPromptReply');
    void submitted;

    const answer = { type: 'answerDecision', sessionId, epoch, decisionId: 'toolu_first', answerId: 'a1', answer: SQLITE_ANSWER };
    await request(answer);
    same(await request(answer), 'answerDecisionReply');
    const answerStatus = await request({ type: 'getOperationStatus', ops: [{ op: 'answerDecision', sessionId, decisionId: 'toolu_first', answerId: 'a1' }] });
    same(answerStatus.result.results[0], 'getOperationStatusAnswerReply', (f) => f.result.results[3]);
    const notFound = await request({ ...answer, decisionId: 'nope', answerId: 'a2' });
    same(notFound, 'decisionNotFoundReply');

    pair.client.close();
    await current.stop();
    lab.cleanup();
  });

  it('derives the epoch from the database\u2019s first migration', () => {
    const lab = hostLab();
    const one = lab.boot();
    const epoch = deriveEpoch(one.db);
    expect(epoch).toMatch(/^m:/);
    one.db.close();
    const reopened = openDatabase(lab.dbPath).db;
    expect(deriveEpoch(reopened)).toBe(epoch);
    reopened.close();
    const other = openDatabase(join(lab.directory, 'other.sqlite')).db;
    other.prepare("UPDATE _migrations SET applied_at = '2000-01-01 00:00:00' WHERE version = (SELECT MIN(version) FROM _migrations)").run();
    expect(deriveEpoch(other)).not.toBe(epoch);
    other.close();
    lab.cleanup();
  });
});

// ---------------------------------------------------------------------------
// One owner per database and state directory
// ---------------------------------------------------------------------------

/**
 * The node half of the real startup sequence over a database file: what
 * `startLocalHost` gets from `NimbalystNode.open`, with a turn runner that asks
 * a question on `ask` prompts and then waits for its answer.
 */
function labNode(dbPath: string, opened: { count: number } = { count: 0 }): () => Promise<LocalNodeHandle> {
  return async () => {
    const db = openDatabase(dbPath, undefined, { exclusive: true }).db;
    opened.count += 1;
    const commits = createCommitNotifier();
    const sessionStore = createNodeSessionStore(db);
    const messages = withCommitNotifications(createNodeAgentMessagesStore(db), commits);
    return {
      db, commits, close: () => db.close(),
      parts: {
        hostName: 'owner host',
        createSession: async (input) => {
          const id = randomUUID();
          await sessionStore.create({ id, workspaceId: input.projectId, provider: input.provider, ...(input.metadata ? { metadata: input.metadata } : {}) } as Parameters<typeof sessionStore.create>[0]);
          return { id };
        },
        runTurn: async (input) => {
          input.onTurnStarted({ cancel: async () => {} });
          const question = new LabQuestion(input.sessionId, input.prompt, false);
          await input.decisionSink!.raise(question);
          await messages.create({ sessionId: input.sessionId, source: 'claude-code', direction: 'output', content: `picked ${JSON.stringify(await question.answered)}`, createdAt: new Date() });
          return {};
        },
      },
    };
  };
}

function ownershipDirs() {
  const directory = mkdtempSync(join(tmpdir(), 'nimbalyst-owner-'));
  const dir = (name: string) => { const d = join(directory, name); mkdirSync(d, { mode: 0o700 }); return d; };
  return { directory, dir, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

describe('host ownership', () => {
  it('refuses a second host before it touches the running host’s database or state', async () => {
    const dirs = ownershipDirs();
    const stateDir = dirs.dir('state');
    const otherState = dirs.dir('other-state');
    const projectDir = dirs.dir('project');
    const dbPath = join(dirs.directory, 'host.sqlite');
    const first = await openLocalHost({ stateDir, log: () => {}, openNode: labNode(dbPath) });
    const c = labClient(() => connectLocalSocket(first.server.socketPath));
    c.client.start();
    await c.client.whenReady();
    const { projectId } = await c.client.request<{ projectId: string }>({ type: 'registerProject', requestId: 'r', path: projectDir });
    const { sessionId } = await c.client.createSession({ projectId, provider: 'claude-code', requestId: 'c1', initialPrompt: { text: 'first' } });
    await vi.waitFor(() => expect(first.db.prepare(`SELECT state FROM host_decisions`).all()).toEqual([{ state: 'open' }]));
    const live = () => ({
      decisions: first.db.prepare(`SELECT decision_id, state FROM host_decisions`).all(),
      queue: first.db.prepare(`SELECT id, status FROM queued_prompts`).all(),
      messages: (first.db.prepare(`SELECT COUNT(*) AS n FROM ai_agent_messages`).get() as { n: number }).n,
    });
    const before = live();
    expect(before.queue).toEqual([{ id: 'request:c1', status: 'executing' }]);

    // Same state directory and database; another state directory on the same
    // database; the same state directory on another database. Each is refused,
    // and the refused start opened no database of its own or never got past it.
    const opened = { count: 0 };
    await expect(openLocalHost({ stateDir, log: () => {}, openNode: labNode(dbPath, opened) })).rejects.toThrow(/another host/);
    await expect(openLocalHost({ stateDir: otherState, log: () => {}, openNode: labNode(dbPath) })).rejects.toThrow(/another host/);
    await expect(openLocalHost({ stateDir, log: () => {}, openNode: labNode(join(dirs.directory, 'other.sqlite'), opened) })).rejects.toThrow(/another host/);
    expect(opened.count).toBe(0);
    expect(readdirSync(otherState)).not.toContain('host-identity.json');
    expect(readdirSync(otherState)).not.toContain('projects.json');

    // The running host's work is exactly as it was, and it still finishes.
    expect(live()).toEqual(before);
    expect(await c.client.answerDecision({ sessionId, decisionId: 'toolu_first', answerId: 'a1', answer: SQLITE_ANSWER })).toMatchObject({ outcome: 'applied' });
    await first.host.runtime.idle();
    expect(first.db.prepare(`SELECT status FROM queued_prompts`).all()).toEqual([{ status: 'completed' }]);
    c.client.close();
    await first.stop();

    // Released at shutdown: the next start owns both.
    const next = await openLocalHost({ stateDir, log: () => {}, openNode: labNode(dbPath) });
    await next.stop();
    dirs.cleanup();
  });

  it('gives two starts at the same moment exactly one owner', async () => {
    const dirs = ownershipDirs();
    const stateDir = dirs.dir('state');
    const dbPath = join(dirs.directory, 'host.sqlite');
    const results = await Promise.allSettled([
      openLocalHost({ stateDir, log: () => {}, openNode: labNode(dbPath) }),
      openLocalHost({ stateDir, log: () => {}, openNode: labNode(dbPath) }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(String((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason)).toMatch(/another host/);
    await (results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<typeof openLocalHost>>>).value.stop();
    dirs.cleanup();
  });

  it('releases the lock, the database and the socket when a start or a stop fails part way', async () => {
    const dirs = ownershipDirs();
    const stateDir = dirs.dir('state');
    const dbPath = join(dirs.directory, 'host.sqlite');
    const reacquire = async () => { const next = await openLocalHost({ stateDir, log: () => {}, openNode: labNode(dbPath) }); await next.stop(); };

    // The database open fails after the connection took its exclusive lock.
    expect(() => openDatabase(dbPath, join(dirs.directory, 'no-schemas'), { exclusive: true })).toThrow();
    openDatabase(dbPath, undefined, { exclusive: true }).db.close();
    await expect(openLocalHost({ stateDir, log: () => {}, openNode: async () => { openDatabase(dbPath, join(dirs.directory, 'no-schemas'), { exclusive: true }); throw new Error('unreachable'); } })).rejects.toThrow();
    await reacquire();

    // A failure after the socket is listening, inside and after listenLocalSocket.
    for (const failing of ['local-socket-listening', 'host-serving']) {
      const log = (event: string) => { if (event === failing) throw new Error(`log failed at ${failing}`); };
      await expect(openLocalHost({ stateDir, log, openNode: labNode(dbPath) })).rejects.toThrow(failing);
      await expect(connectLocalSocket(join(stateDir, 'host.sock'))).rejects.toThrow();
      await reacquire();
    }

    // A stop whose first step throws still runs the rest.
    const running = await openLocalHost({ stateDir, log: () => {}, openNode: labNode(dbPath) });
    running.host.shutdown = async () => { throw new Error('shutdown failed'); };
    await expect(running.stop()).rejects.toThrow('shutdown failed');
    await reacquire();
    dirs.cleanup();
  });

  it('is not blocked by an owner that was killed', async () => {
    const dirs = ownershipDirs();
    const stateDir = dirs.dir('state');
    const dbPath = join(dirs.directory, 'host.sqlite');
    // The child takes both locks the production way, says so, and waits to be killed.
    const { build } = await import('esbuild');
    const script = join(dirs.directory, 'owner.cjs');
    await build({
      stdin: {
        contents: `
          import { acquireStateDirectory } from '${NODE_SRC}/serve/hostOwnership.ts';
          import { openDatabase } from '${NODE_SRC}/db/openDatabase.ts';
          const [stateDir, dbPath, schemaDir] = process.argv.slice(2);
          acquireStateDirectory(stateDir);
          openDatabase(dbPath, schemaDir, { exclusive: true });
          process.stdout.write('owned\\n');
          setInterval(() => {}, 1000);`,
        resolveDir: dirs.directory, loader: 'ts',
      },
      bundle: true, platform: 'node', format: 'cjs', outfile: script, logLevel: 'silent', external: ['better-sqlite3'],
      alias: { '@nimbalyst/collab-protocol': join(COLLAB_SRC, 'index.ts'), '@nimbalyst/runtime': RUNTIME_SRC },
    });
    const schemaDir = join(HERE, '../../../electron/src/main/database/sqlite/schemas');
    const child = spawn(process.execPath, [script, stateDir, dbPath, schemaDir], { env: { NODE_PATH: join(HERE, '../../../../node_modules') }, stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once('data', () => resolve());
      child.once('exit', (code) => reject(new Error(`owner exited early with ${code}`)));
    });
    await expect(openLocalHost({ stateDir, log: () => {}, openNode: labNode(dbPath) })).rejects.toThrow(/another host owns the state directory/);
    const otherState = dirs.dir('other-state');
    await expect(openLocalHost({ stateDir: otherState, log: () => {}, openNode: labNode(dbPath) })).rejects.toThrow(/another host owns the database/);

    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
    // No cleanup ran in the dead owner; its stale lock file is still there and does not matter.
    expect(readdirSync(stateDir)).toContain('host.lock');
    const next = await openLocalHost({ stateDir, log: () => {}, openNode: labNode(dbPath) });
    await next.stop();
    dirs.cleanup();
  });
});

// ---------------------------------------------------------------------------
// Framing, slow consumers and the local socket
// ---------------------------------------------------------------------------

function fakeDuplex() {
  const written: Uint8Array[] = [];
  let onData: (bytes: Uint8Array) => void = () => {};
  let onEnd: () => void = () => {};
  const state = { buffered: 0, ended: false };
  const duplex: ByteDuplex = {
    write: (bytes) => { written.push(bytes); },
    bufferedBytes: () => state.buffered,
    onData: (cb) => { onData = cb; },
    onEnd: (cb) => { onEnd = cb; },
    end: () => { state.ended = true; },
  };
  return {
    duplex, state,
    feed: (text: string | Uint8Array) => onData(typeof text === 'string' ? new TextEncoder().encode(text) : text),
    end: () => onEnd(),
    text: () => new TextDecoder().decode(Buffer.concat(written.map((bytes) => Buffer.from(bytes)))),
  };
}

describe('host framing and the local socket', () => {
  it('reads frames only after a supported marker and fails readably otherwise', async () => {
    // Login-script noise, then the marker, then a frame split across chunks.
    const ok = fakeDuplex();
    const opening = openClientLinePipe(ok.duplex);
    ok.feed('Last login: Mon\nwelcome!\nnimbalyst-host framing=1\n{"type":"pa');
    const pipe = await opening;
    const frames: HostFrame[] = [];
    pipe.onFrame((frame) => frames.push(frame));
    ok.feed('used","sessionId":"s1"}\n');
    expect(frames).toEqual([{ type: 'paused', sessionId: 's1' }]);

    for (const [marker, action] of [['nimbalyst-host framing=2\n', 'updateClient'], ['nimbalyst-host framing=0\n', 'updateHost']] as const) {
      const wrong = fakeDuplex();
      const failing = openClientLinePipe(wrong.duplex);
      wrong.feed(marker);
      await expect(failing).rejects.toMatchObject({ failure: { code: 'framingUnsupported', action } });
    }

    // No marker within the byte bound: the message carries what arrived instead.
    const silent = fakeDuplex();
    const noMarker = openClientLinePipe(silent.duplex, { routeName: 'ssh devbox', preambleMaxBytes: 1024 });
    silent.feed(`bash: nimbalyst-node: command not found\n${'x'.repeat(2000)}`);
    await expect(noMarker).rejects.toMatchObject({ failure: { code: 'noMarker', firstBytes: expect.stringContaining('command not found') } });
    await expect(noMarker).rejects.toThrow('ssh devbox did not answer as a Nimbalyst host');

    // No marker within the time bound.
    let fire: () => void = () => {};
    const slow = fakeDuplex();
    const timed = openClientLinePipe(slow.duplex, { setTimer: (cb) => { fire = cb; return 1; }, clearTimer: () => {} });
    fire();
    await expect(timed).rejects.toMatchObject({ failure: { code: 'noMarker' } });

    // After the marker: malformed JSON, a non-frame and an oversize line each close with badFrame.
    for (const line of ['{not json}\n', '[1,2]\n', `${'y'.repeat(700 * 1024)}`]) {
      const host = fakeDuplex();
      const hostPipe = createHostLinePipe(host.duplex);
      let reason: unknown;
      hostPipe.onClose((r) => { reason = r; });
      host.feed(line);
      expect(reason).toMatchObject({ code: 'badFrame' });
      expect(host.text()).toMatch(/^nimbalyst-host framing=1\n\{"type":"error","code":"badFrame"/);
    }

    // A frame of exactly 640 KiB goes out; one byte more is refused without closing the pipe.
    const overhead = '{"type":"paused","sessionId":""}'.length;
    const atCap = { type: 'paused' as const, sessionId: 'z'.repeat(640 * 1024 - overhead) };
    const overCap = { ...atCap, sessionId: `${atCap.sessionId}z` };
    const sender = fakeDuplex();
    const senderPipe = createHostLinePipe(sender.duplex);
    const memory = createMemoryPipePair();
    expect([senderPipe.send(atCap), memory.host.send(atCap)]).toEqual(['ok', 'ok']);
    expect([senderPipe.send(overCap), memory.host.send(overCap)]).toEqual(['tooLarge', 'tooLarge']);
    expect([senderPipe.closed, memory.host.closed]).toEqual([false, false]);
    // And the receiver accepts the line at the cap.
    const receiver = fakeDuplex();
    const receiverPipe = createHostLinePipe(receiver.duplex);
    const got: HostFrame[] = [];
    receiverPipe.onFrame((frame) => got.push(frame));
    receiver.feed(`${JSON.stringify(atCap)}\n`);
    expect(got).toHaveLength(1);
  });

  it('closes a viewer that stops reading instead of buffering for it', () => {
    const viewer = fakeDuplex();
    const pipe = createHostLinePipe(viewer.duplex);
    let reason: unknown;
    pipe.onClose((r) => { reason = r; });
    expect(pipe.send({ type: 'paused', sessionId: 'a' })).toBe('ok');
    viewer.state.buffered = 8 * 1024 * 1024 + 1;
    pipe.send({ type: 'paused', sessionId: 'b' });
    expect(reason).toMatchObject({ code: 'slowConsumer' });
    expect(viewer.state.ended).toBe(true);
  });

  it('serves only from a safe state directory, never steals a live socket, and refuses the seventeenth connection', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nimbalyst-sock-'));
    const open = join(root, 'open');
    mkdirSync(open, { mode: 0o777 });
    chmodSync(open, 0o777);
    await expect(listenLocalSocket({ stateDir: open, onPipe: () => {} })).rejects.toThrow('group- or world-writable');

    const stateDir = join(root, 'state');
    mkdirSync(stateDir, { mode: 0o700 });
    // A symlink where the socket goes is never followed.
    symlinkSync(join(root, 'elsewhere'), join(stateDir, 'host.sock'));
    await expect(listenLocalSocket({ stateDir, onPipe: () => {} })).rejects.toThrow('symlink');
    rmSync(join(stateDir, 'host.sock'));

    const pipes: HostPipe[] = [];
    const server = await listenLocalSocket({ stateDir, onPipe: (pipe) => pipes.push(pipe), maxConnections: 2 });
    expect(statSync(server.socketPath).mode & 0o777).toBe(0o600);
    // A second host on the same state directory refuses to start.
    await expect(listenLocalSocket({ stateDir, onPipe: () => {} })).rejects.toThrow('another host is serving');

    const clients = [await connectLocalSocket(server.socketPath), await connectLocalSocket(server.socketPath)];
    const third = await connectLocalSocket(server.socketPath);
    const thirdFrames: HostFrame[] = [];
    third.onFrame((frame) => thirdFrames.push(frame));
    await vi.waitFor(() => expect(third.closed).toBe(true));
    expect(thirdFrames).toEqual([{ type: 'error', code: 'busy', message: 'More than 2 local connections.' }]);
    // The probe from the refused second host also connected and left; two remain.
    expect(pipes.filter((pipe) => !pipe.closed)).toHaveLength(2);
    for (const client of clients) client.close();
    await server.close();

    // The socket file left behind by a dead host is cleared and reused.
    const stale = net.createServer();
    await new Promise<void>((resolve) => stale.listen(join(stateDir, 'host.sock'), resolve));
    await new Promise<void>((resolve) => { (stale as unknown as { _handle: { close(): void } })._handle.close(); resolve(); });
    const reused = await listenLocalSocket({ stateDir, onPipe: () => {} });
    await reused.close();
    rmSync(root, { recursive: true, force: true });
  });
});

describe('local socket disposal', () => {
  function socketDir() {
    const root = mkdtempSync(join(tmpdir(), 'nimbalyst-sock-dispose-'));
    const stateDir = join(root, 'state');
    mkdirSync(stateDir, { mode: 0o700 });
    return { root, stateDir };
  }

  it('drops a refused connection that never reads, contains its socket errors, and frees its slot', async () => {
    const { root, stateDir } = socketDir();
    const accepted: Array<{ socket: net.Socket; admitted: boolean; errorHandlers: number }> = [];
    const server = await listenLocalSocket({
      stateDir, onPipe: () => {}, maxConnections: 1, flushMs: 50,
      onConnection: (socket, admitted) => accepted.push({ socket, admitted, errorHandlers: socket.listenerCount('error') }),
    });
    const first = await connectLocalSocket(server.socketPath);
    // A peer that connects, never reads and never closes its side.
    const silent = net.connect(server.socketPath);
    silent.on('error', () => {});
    silent.pause();
    await vi.waitFor(() => expect(accepted).toHaveLength(2));
    const refused = accepted[1]!;
    expect(refused.admitted).toBe(false);
    // Its error handler was in place before the first write.
    expect(refused.errorHandlers).toBeGreaterThan(0);
    expect(() => refused.socket.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow();
    // Gone when the flush window ends, though the peer never read or closed.
    if (!refused.socket.destroyed) await new Promise((resolve) => refused.socket.once('close', resolve));
    expect(server.connectionCount()).toBe(1);
    first.close();
    silent.destroy();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('destroys a viewer that stops reading instead of waiting for it to drain', async () => {
    const { root, stateDir } = socketDir();
    let serverSocket: net.Socket | undefined;
    let pipe: HostPipe | undefined;
    const server = await listenLocalSocket({ stateDir, onPipe: (p) => { pipe = p; }, onConnection: (socket) => { serverSocket = socket; } });
    const viewer = net.connect(server.socketPath);
    viewer.on('error', () => {});
    viewer.pause();
    await vi.waitFor(() => expect(pipe).toBeDefined());
    let reason: unknown;
    pipe!.onClose((r) => { reason = r; });
    const frame = { type: 'paused' as const, sessionId: 'x'.repeat(600 * 1024) };
    for (let i = 0; i < 64 && !pipe!.closed; i++) pipe!.send(frame);
    expect(reason).toMatchObject({ code: 'slowConsumer' });
    // Destroyed, not ended: an end would wait on a flush this peer never reads.
    expect(serverSocket!.destroyed).toBe(true);
    if (server.connectionCount() > 0) await new Promise((resolve) => serverSocket!.once('close', resolve));
    expect(server.connectionCount()).toBe(0);
    viewer.destroy();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// The first journey with each client in its own process
// ---------------------------------------------------------------------------

/**
 * The client process. Mode `a` registers, creates, waits for the first turn,
 * submits, and writes its persisted store once the pipe drops. Mode `b` starts
 * from that store, waits for the resend to resolve, finds the question the
 * second turn asked in session state and the transcript, answers it, follows
 * the transcript to the end and prints what it holds. Nothing is shared with the host but the
 * socket and the store file the test hands from one process to the next.
 */
const CLIENT_PROCESS = `
import { readFileSync, writeFileSync } from 'node:fs';
import { createHostClient, createMemoryHostClientStore } from '${RUNTIME_SRC}/sync/hostSession/hostClient.ts';
import { connectLocalSocket } from '${NODE_SRC}/serve/localSocket.ts';

const [mode, socketPath, storeFile, projectDir] = process.argv.slice(2);
const store = createMemoryHostClientStore(mode === 'b' ? JSON.parse(readFileSync(storeFile, 'utf8')) : undefined);
let connected = 0;
const client = createHostClient({
  connect: async () => {
    // Client A connects once; afterwards it cannot reach the host.
    if (mode === 'a' && connected++ > 0) throw new Error('unreachable');
    return connectLocalSocket(socketPath);
  },
  store, client: { name: 'process-' + mode, version: '0', instanceId: mode }, random: () => 0,
  renders: { decisionKinds: ['askUserQuestion'] },
});
const events = [];
client.onEvent((event) => events.push(event));
// Re-checked on every client event (status, transcript, outbox, state); one overall bound, no polling.
const until = (check) => new Promise((resolve, reject) => {
  const first = check();
  if (first) { resolve(first); return; }
  const timer = setTimeout(() => { off(); reject(new Error('timed out waiting')); }, 6000);
  const off = client.onEvent(() => {
    const value = check();
    if (value) { clearTimeout(timer); off(); resolve(value); }
  });
});
client.start();
await client.whenReady();
if (mode === 'a') {
  const { projectId } = await client.request({ type: 'registerProject', requestId: 'reg', path: projectDir });
  const { sessionId } = await client.createSession({ projectId, provider: 'claude-code', requestId: 'create', initialPrompt: { text: 'first' } });
  client.openSession(sessionId);
  await until(() => client.range(sessionId)?.rows.at(-1)?.content === 'first: done');
  client.submitPrompt({ sessionId, text: 'second', promptId: 'p-second' }).catch(() => {});
  await until(() => client.status().state !== 'ready');
  writeFileSync(storeFile, JSON.stringify(store.snapshot()));
  process.stdout.write(JSON.stringify({ sessionId }) + '\\n');
} else {
  const resolved = await until(() => events.find((event) => event.type === 'outboxResolved'));
  const sessionId = resolved.entry.request.sessionId;
  client.openSession(sessionId);
  const state = await client.request({ type: 'getSessionState', sessionId });
  const decision = state.decisions[0];
  await until(() => client.range(sessionId)?.rows.some((row) => row.content.includes('nimbalyst_tool_use') && row.content.includes(decision.decisionId)));
  const answered = await client.answerDecision({ sessionId, decisionId: decision.decisionId, answerId: 'answer-b', answer: { type: 'answer', value: { answers: { 'Which database?': 'SQLite' } } } });
  await until(() => client.range(sessionId)?.rows.at(-1)?.content === 'second: done');
  process.stdout.write(JSON.stringify({ result: resolved.result, status: state.status, decisions: state.decisions, answered, rows: client.range(sessionId).rows }) + '\\n');
}
client.close();
process.exit(0);
`;

describe('host session operations across processes', () => {
  it('runs the reconnect journey across two processes over the local socket', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'nimbalyst-two-proc-'));
    const stateDir = join(directory, 'state');
    mkdirSync(stateDir, { mode: 0o700 });
    const projectDir = join(directory, 'project');
    mkdirSync(projectDir);
    const db = openDatabase(join(directory, 'nimbalyst.sqlite')).db;
    const commits = createCommitNotifier();
    const sessionStore = createNodeSessionStore(db);
    const messages = withCommitNotifications(createNodeAgentMessagesStore(db), commits);
    const executions: string[] = [];
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    const write = (sessionId: string, content: string) => messages.create({ sessionId, source: 'claude-code', direction: 'output', content, createdAt: new Date() });
    const host = createLocalHost({
      db, stateDir, commits, log: () => {},
      createSession: async (input) => {
        const id = randomUUID();
        await sessionStore.create({ id, workspaceId: input.projectId, provider: input.provider, metadata: input.metadata } as Parameters<typeof sessionStore.create>[0]);
        return { id };
      },
      runTurn: async (input) => {
        executions.push(input.prompt);
        input.onTurnStarted({ cancel: async () => {} });
        const rows = input.prompt === 'second' ? 120 : 2;
        for (let i = 1; i <= rows; i++) await write(input.sessionId, `${input.prompt}: ${i}`);
        if (input.prompt === 'second') {
          // Asked while client A is gone and before client B exists.
          const question = new LabQuestion(input.sessionId, input.prompt, false);
          await input.decisionSink!.raise(question);
          await write(input.sessionId, `second: picked ${JSON.stringify(await question.answered)}`);
          await secondGate;
        }
        await write(input.sessionId, `${input.prompt}: done`);
        return {};
      },
    });
    await host.recover();

    let connection = 0;
    let pulled = false;
    const server = await listenLocalSocket({
      stateDir,
      onPipe: (pipe) => {
        const index = ++connection;
        let sessionId = '';
        let finalPageSent = false;
        const wrapped: HostPipe = {
          get closed() { return pipe.closed; },
          send(frame) {
            // A's submit is stored and its reply is lost with the connection.
            if (index === 1 && frame.type === 'reply' && frame.ok && (frame.result as { promptId?: string }).promptId === 'p-second') {
              pipe.close();
              return 'ok';
            }
            const outcome = pipe.send(frame);
            if (index > 1 && frame.type === 'page' && !frame.hasNewer && !finalPageSent) {
              finalPageSent = true;
              void write(frame.sessionId, 'committed after the final page');
            }
            // The second turn ends only after that row has gone out live.
            if (index > 1 && frame.type === 'live' && frame.messages.some((m) => m.content === 'committed after the final page')) {
              releaseSecond();
            }
            return outcome;
          },
          onFrame: (cb) => pipe.onFrame((frame) => {
            if (frame.type === 'open') sessionId = frame.sessionId;
            if (index > 1 && frame.type === 'pull' && !pulled) { pulled = true; void write(sessionId, 'committed during the pull'); }
            cb(frame);
          }),
          onClose: (cb) => pipe.onClose(cb),
          close: (reason) => pipe.close(reason),
        };
        host.attach(wrapped);
      },
    });

    const { build } = await import('esbuild');
    const script = join(directory, 'client.mjs');
    await build({
      stdin: { contents: CLIENT_PROCESS, resolveDir: directory, loader: 'ts' },
      bundle: true, platform: 'node', format: 'esm', outfile: script, logLevel: 'silent',
      alias: { '@nimbalyst/collab-protocol': join(COLLAB_SRC, 'index.ts'), '@nimbalyst/runtime': RUNTIME_SRC },
    });
    const run = (mode: 'a' | 'b') => new Promise<Record<string, unknown>>((resolve, reject) => {
      execFile(process.execPath, [script, mode, server.socketPath, join(directory, 'store.json'), projectDir], { timeout: 8000 }, (error, stdout, stderr) => {
        if (error) { reject(new Error(`client ${mode} failed: ${stderr || error.message}`)); return; }
        resolve(JSON.parse(stdout.trim().split('\n').at(-1)!));
      });
    });

    const a = await run('a');
    expect(executions).toEqual(['first', 'second']);
    const b = await run('b');
    expect(b.result).toEqual({ promptId: 'p-second', status: 'running', duplicate: true });
    expect(b.status).toBe('waiting');
    expect(b.decisions).toEqual([expect.objectContaining({ decisionId: 'toolu_second', renderable: true, state: 'open' })]);
    expect(b.answered).toEqual({ decisionId: 'toolu_second', answerId: 'answer-b', outcome: 'applied', state: 'answered', duplicate: false });
    expect(pulled).toBe(true);
    const stored = createSqliteTranscriptSource(db).readAfter(a.sessionId as string, 0, 1000).map(projectTranscriptRow);
    // 3 rows for the first turn; 122 for the second (with its answer); the
    // question and its result; and the two committed around B's paging.
    expect((b.rows as Array<{ content: string }>).map((row) => row.content)).toEqual(expect.arrayContaining([
      'committed during the pull', 'committed after the final page', 'second: picked {"answers":{"Which database?":"SQLite"}}',
    ]));
    expect((b.rows as Array<{ content: string }>).filter((row) => row.content.includes('toolu_second'))).toHaveLength(2);
    expect((b.rows as unknown[]).length).toBe(129);
    expect(b.rows).toEqual(stored);
    expect(executions).toEqual(['first', 'second']);

    await host.shutdown();
    await server.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }, 15_000);
});

// ---------------------------------------------------------------------------
// The real Claude decision path inside the host's turn runner
// ---------------------------------------------------------------------------

describe('host decisions through the real Claude provider', () => {
  /**
   * No model turn: the turn runner builds the real `ClaudeCodeProvider`,
   * installs the sink the host passes it, and calls the provider's own
   * `canUseTool` handler with the input the SDK would send for an
   * AskUserQuestion. Everything after that (the handle, the broker, the wire,
   * the answer reaching the waiter) is production code.
   */
  it('allows EnterPlanMode and an ordinary tool on a host without asking anyone', async () => {
    const { registerNodeHostEnvironment } = await import('../host/nodeHost.js');
    registerNodeHostEnvironment();
    const { registerClaudeCodeDeps } = await import('../host/claudeCodeDeps.js');
    // The policy NimbalystNode.open installs on every host.
    registerClaudeCodeDeps({ trustMode: 'bypass-all', logSecurity: () => {} });
    const { ClaudeCodeProvider } = await import('@nimbalyst/runtime/ai/server/providers/ClaudeCodeProvider');
    const provider = new ClaudeCodeProvider();
    (provider as unknown as { logAgentMessage: () => Promise<void> }).logAgentMessage = async () => {};
    const workspace = mkdtempSync(join(tmpdir(), 'nimbalyst-policy-'));
    const canUseTool = (provider as unknown as { createCanUseToolHandler(s: string, a: string, b: string): (tool: string, input: unknown, options: unknown) => Promise<{ behavior: string }> })
      .createCanUseToolHandler('session-policy', workspace, workspace);
    const decide = async (tool: string, input: unknown) => {
      const decision = canUseTool(tool, input, { signal: new AbortController().signal, toolUseID: `toolu_${tool}` });
      // Settles on its own, or is waiting for a person.
      // Allowed by policy, it settles with no person involved; a regression waits here until the test times out.
      return decision;
    };
    expect(await decide('Read', { file_path: join(workspace, 'a.txt') })).toMatchObject({ behavior: 'allow' });
    expect(await decide('EnterPlanMode', {})).toMatchObject({ behavior: 'allow' });
    expect((provider as unknown as { currentMode: string }).currentMode).toBe('planning');
    rmSync(workspace, { recursive: true, force: true });
  });

  it('carries a Claude AskUserQuestion from the provider to a remote client and the answer back', async () => {
    const { registerNodeHostEnvironment } = await import('../host/nodeHost.js');
    registerNodeHostEnvironment();
    const { ClaudeCodeProvider } = await import('@nimbalyst/runtime/ai/server/providers/ClaudeCodeProvider');
    const question = { questions: [{ question: 'Which database?', header: 'DB', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }] };
    let providerRows = 0;
    const lab = hostLab();
    const current = lab.boot({
      turn: async (input, write) => {
        const provider = new ClaudeCodeProvider();
        provider.setDecisionSink(input.decisionSink ?? null);
        // Rows the provider would write itself on the desktop path; there must be none.
        (provider as unknown as { logAgentMessage: () => Promise<void> }).logAgentMessage = async () => { providerRows += 1; };
        input.onTurnStarted({ cancel: async () => {} });
        const canUseTool = (provider as unknown as { createCanUseToolHandler(s: string, a: string, b: string): (tool: string, input: unknown, options: unknown) => Promise<unknown> })
          .createCanUseToolHandler(input.sessionId, input.workspacePath, input.workspacePath);
        const result = await canUseTool('AskUserQuestion', question, { signal: new AbortController().signal, toolUseID: 'toolu_real' });
        await write(`tool result: ${JSON.stringify(result)}`);
        return {};
      },
    });
    const c = labClient(async () => current.connect().client);
    c.client.start();
    await c.client.whenReady();
    const { projectId } = await c.client.request<{ projectId: string }>({ type: 'registerProject', requestId: 'r', path: lab.projectDir });
    const { sessionId } = await c.client.createSession({ projectId, provider: 'claude-code', requestId: 'c1', initialPrompt: { text: 'ask' } });
    await vi.waitFor(async () => expect((await c.client.request<HostSessionState>({ type: 'getSessionState', sessionId })).decisions)
      .toEqual([expect.objectContaining({ decisionId: 'toolu_real', kind: 'askUserQuestion', title: 'DB', renderable: true, request: question })]));

    expect(await c.client.answerDecision({ sessionId, decisionId: 'toolu_real', answerId: 'answer-1', answer: SQLITE_ANSWER })).toMatchObject({ outcome: 'applied', state: 'answered' });
    await current.host.runtime.idle();
    const contents = createSqliteTranscriptSource(current.db).readAfter(sessionId, 0, 100).map((row) => row.content);
    expect(contents.at(-1)).toBe(`tool result: ${JSON.stringify({ behavior: 'allow', updatedInput: { ...question, answers: { 'Which database?': 'SQLite' } } })}`);
    expect(contents.filter((content) => content.includes('toolu_real'))).toHaveLength(2);
    expect(providerRows).toBe(0);
    c.client.close();
    await current.stop();
    lab.cleanup();
  });
});
