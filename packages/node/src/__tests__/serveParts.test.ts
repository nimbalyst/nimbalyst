// @vitest-environment node
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { createCommitNotifier, createPromptIdStamps, createSqliteTranscriptSource, stampingPromptIds, withCommitNotifications, withPromptIds } from '../serve/hostBackend.js';
import { projectTranscriptRow } from '@nimbalyst/runtime/sync/hostSession/transcriptPages';
import { execFile, execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createLocalHost, createLocalSessionRow, openLocalHost, type LocalNodeHandle } from '../serve/startLocalHost.js';
import type { RunTurnInput } from '../serve/serveRuntime.js';
import { deriveEpoch } from '../serve/hostIdentity.js';
import { connectLocalSocket, listenLocalSocket } from '../serve/localSocket.js';
import { resolveHostProjectPath } from '../serve/projects.js';
import { runBridge } from '../serve/sshBridge.js';
import { createSshConnect, liveSshChildCount, startSupervisedSsh, type SshProcess } from '@nimbalyst/runtime/sync/hostSession/sshTransport';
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

describe('prompt ids on a local host turn', () => {
  it('stamps the turn\'s prompt id on its first plain input row only, and nothing outside a turn', async () => {
    const written: Array<{ sessionId: string; direction: string; metadata?: Record<string, unknown> }> = [];
    const base = {
      create: async (message: (typeof written)[number]) => { written.push(message); },
      createMany: async (messages: (typeof written)) => { written.push(...messages); },
      list: async () => [],
    };
    const stamps = createPromptIdStamps();
    const store = withPromptIds(base as never, stamps);
    const row = (sessionId: string, direction: string, metadata?: Record<string, unknown>) => ({ sessionId, source: 'claude-code', direction, content: '{}', ...(metadata ? { metadata } : {}) }) as never;
    // Outside a turn: written as it was.
    await store.create(row('s1', 'input'));
    const turn = stampingPromptIds(stamps, async (input: { sessionId: string; promptId?: string }) => {
      await store.create(row(input.sessionId, 'input', { deliveredMidTurn: true }));
      await store.createMany!([row(input.sessionId, 'input', { mode: 'agent' }), row(input.sessionId, 'output'), row(input.sessionId, 'input')]);
      await store.create(row('s2', 'input'));
      return {};
    });
    await turn({ sessionId: 's1', promptId: 'decision:toolu_1' });
    // After the turn: written as it was.
    await store.create(row('s1', 'input'));
    expect(written.map((m) => m.metadata ?? null)).toEqual([
      null,
      { deliveredMidTurn: true },
      { mode: 'agent', promptId: 'decision:toolu_1' },
      null,
      null,
      null,
      null,
    ]);
    // A turn with no prompt id stamps nothing.
    await stampingPromptIds(stamps, async () => { await store.create(row('s3', 'input')); return {}; })({ sessionId: 's3' });
    expect(written.at(-1)!.metadata).toBeUndefined();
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
      // Both providers, as the production local host runs; neither check can say signed out.
      providers: {
        names: ['claude-code', 'openai-codex'],
        statusOf: async (provider) => ({ provider, installed: true, signIn: 'unknown', checkedAt: 0 }),
        statusAll: async () => ['claude-code', 'openai-codex'].map((provider) => ({ provider, installed: true, signIn: 'unknown' as const, checkedAt: 0 })),
      },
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
    expect(c.store.read().outbox).toEqual([expect.objectContaining({ id: 'p-recorded', sentOnBootId: firstBoot.host.bootId })]);
    // A second entry the same boot was sent but never stored (lost on the way in),
    // as the client's persisted outbox records it.
    c.store.update((state) => ({ next: { ...state, outbox: [...state.outbox, { id: 'p-lost', op: 'submitPrompt', request: { type: 'submitPrompt', sessionId, promptId: 'p-lost', text: 'lost' }, sentOnBootId: firstBoot.host.bootId, sends: 1, state: 'pending', createdAt: 1 }] }, result: undefined }));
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
    expect(await c.client.request({ type: 'cancelPrompt', sessionId, epoch: c.store.read().binding!.epoch, promptId: 'p-queued' })).toEqual({ status: 'cancelled' });
    const epoch = c.store.read().binding!.epoch;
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
    // Every viewer held the row saying how it closed when it heard that it closed.
    for (const viewer of [b, c]) {
      const closedAt = viewer.events.findIndex((event) => event.type === 'sessionState' && event.state.decisions.length === 0);
      const heldAt = viewer.events.findIndex((event) => event.type === 'transcript' && event.sessionId === sessionId && event.range.rows.some((row) => row.content.includes('"nimbalyst_tool_result"')));
      expect(heldAt).toBeGreaterThan(-1);
      expect(heldAt).toBeLessThan(closedAt);
    }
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
    const epoch = c.store.read().binding!.epoch;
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

  it('a stopping host leaves the socket name alone once a later host has it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nimbalyst-sock-later-'));
    const stateDir = join(root, 'state');
    mkdirSync(stateDir, { mode: 0o700 });
    const old = await listenLocalSocket({ stateDir, onPipe: () => {} });
    // The directory's files were removed while the old host ran, and a later host bound the same name.
    rmSync(old.socketPath);
    const later = net.createServer((socket) => socket.end('later'));
    await new Promise<void>((resolve) => later.listen(old.socketPath, resolve));
    try {
      await old.close();
      expect(existsSync(old.socketPath)).toBe(true);
      const said = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(old.socketPath);
        let text = '';
        socket.on('data', (chunk) => { text += chunk.toString(); });
        socket.once('close', () => resolve(text));
        socket.once('error', reject);
      });
      expect(said).toBe('later');
    } finally {
      await new Promise<void>((resolve) => later.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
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

// ---------------------------------------------------------------------------
// The SSH route: a fake ssh first on PATH, the real bridge and host
// ---------------------------------------------------------------------------

/**
 * Everything real but the network. `ssh` here is a script first on a
 * test-only PATH that parses its arguments the way ssh does, refuses to go on
 * without BatchMode (it would prompt), and then either prints one of ssh's
 * own failures or runs the remote command through `/bin/sh -c` with a
 * scenario's PATH, as sshd does. The remote `nimbalyst-node` is the real bin,
 * bundled from source. Scenarios are files keyed by alias.
 */
async function buildSshLab() {
  const root = mkdtempSync(join(tmpdir(), 'nimbalyst-ssh-lab-'));
  const fakeBin = join(root, 'bin');
  const remoteBin = join(root, 'remote-bin');
  const oldRemoteBin = join(root, 'old-remote-bin');
  const scenarios = join(fakeBin, 'scenarios');
  mkdirSync(scenarios, { recursive: true });
  mkdirSync(remoteBin);
  mkdirSync(oldRemoteBin);
  const { build } = await import('esbuild');
  const bundle = join(root, 'nimbalyst-node.cjs');
  await build({
    entryPoints: [join(NODE_SRC, 'bin/nimbalyst-node.ts')],
    bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'silent',
    // Native and SDK modules are never loaded on the bridge path.
    external: ['better-sqlite3', '@anthropic-ai/*', '@openai/*'],
    alias: { '@nimbalyst/collab-protocol': join(COLLAB_SRC, 'index.ts'), '@nimbalyst/runtime': RUNTIME_SRC },
  });
  writeFileSync(join(remoteBin, 'nimbalyst-node'), `#!/bin/sh\nexec "${process.execPath}" "${bundle}" "$@"\n`, { mode: 0o755 });
  // A host from before the bridge existed: the bin's own refusal of an unknown argument.
  writeFileSync(join(oldRemoteBin, 'nimbalyst-node'), `#!/bin/sh\necho "Error: unknown argument: $1" >&2\nexit 1\n`, { mode: 0o755 });
  writeFileSync(join(fakeBin, 'ssh'), `#!${process.execPath}
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const dir = path.dirname(__filename);
const args = process.argv.slice(2);
const withValue = new Set(['-o', '-e', '-F', '-p', '-i', '-l', '-J', '-b', '-c', '-D', '-E', '-I', '-L', '-m', '-O', '-Q', '-R', '-S', '-W', '-w', '-B']);
const opts = [];
let i = 0;
for (; i < args.length; ) {
  const a = args[i];
  if (a === '--') { i++; break; }
  if (!a.startsWith('-')) break;
  if (withValue.has(a)) { opts.push(a, args[i + 1]); i += 2; } else { opts.push(a); i++; }
}
const alias = args[i];
const command = args.slice(i + 1).join(' ');
const done = (code, text) => process.stderr.write(text, () => process.exit(code));
const started = [];
// No test may leave this behind, whatever happens to the test: it ends
// itself, and what it started through each child's own handle while that
// child shows no exit, after 20 seconds.
setTimeout(() => { for (const child of started) { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); } process.exit(99); }, 20000).unref();
// A test "kills ssh from outside" by naming it in a file; ssh ends itself
// with SIGKILL, so the test never signals a pid it does not own.
const dieFile = path.join(dir, 'die-' + process.pid);
setInterval(() => { if (fs.existsSync(dieFile)) { fs.rmSync(dieFile, { force: true }); process.kill(process.pid, 'SIGKILL'); } }, 10).unref();
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ pid: process.pid, opts, alias, command }) + '\\n');
const file = path.join(dir, 'scenarios', String(alias).replace(/[^A-Za-z0-9._-]/g, '_') + '.json');
if (!fs.existsSync(file)) return done(255, 'ssh: Could not resolve hostname ' + alias + ': nodename nor servname provided, or not known\\r\\n');
const scenario = JSON.parse(fs.readFileSync(file, 'utf8'));
// Without BatchMode a real ssh would ask on the terminal; this one just waits.
if (!opts.includes('BatchMode=yes')) { process.stderr.write(alias + "'s password: "); setInterval(() => {}, 1e6); return; }
if (scenario.stderr !== undefined) return done(scenario.exit ?? 255, scenario.stderr);
if (scenario.stubborn) {
  // An ssh that ignores SIGTERM and stdin ending, with a ProxyCommand-like
  // descendant that ignores SIGTERM too: only SIGKILL to the group ends them.
  process.on('SIGTERM', () => {});
  process.stdin.resume();
  const descendant = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setTimeout(() => process.exit(0), 20000); setInterval(() => {}, 1e6)", dir], { stdio: 'ignore' });
  started.push(descendant);
  fs.appendFileSync(path.join(dir, 'descendants.jsonl'), JSON.stringify({ ssh: process.pid, descendant: descendant.pid }) + '\\n');
}
if (scenario.banner) process.stdout.write(scenario.banner);
if (scenario.hang) { setInterval(() => {}, 1e6); return; }
// sshd starts the command in the remote home.
const child = spawn('/bin/sh', ['-c', command], { cwd: scenario.home || dir, env: { PATH: scenario.remotePath, HOME: scenario.home || process.env.HOME }, stdio: ['pipe', 'pipe', 'pipe'] });
started.push(child);
fs.appendFileSync(path.join(dir, 'remote.jsonl'), JSON.stringify({ ssh: process.pid, remote: child.pid }) + '\\n');
child.stdin.on('error', () => {});
process.stdin.pipe(child.stdin);
child.stderr.pipe(process.stderr);
let forwarded = 0;
child.stdout.on('data', (chunk) => {
  if (scenario.dropAfterBytes !== undefined && forwarded + chunk.length > scenario.dropAfterBytes) {
    process.stdout.write(chunk.subarray(0, Math.max(0, scenario.dropAfterBytes - forwarded)));
    child.kill('SIGKILL');
    return done(255, 'Connection to ' + alias + ' closed by remote host.\\r\\n');
  }
  forwarded += chunk.length;
  process.stdout.write(chunk);
});
child.on('close', (code, signal) => { process.exitCode = code === null ? 255 : code; process.stdin.destroy(); });
`, { mode: 0o755 });
  const readLines = (name: string) => {
    const file = join(fakeBin, name);
    try { return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
  };
  return {
    root,
    bundle,
    remotePath: `${remoteBin}:/usr/bin:/bin`,
    oldRemotePath: `${oldRemoteBin}:/usr/bin:/bin`,
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
    scenario(alias: string, scenario: { banner?: string; stderr?: string; exit?: number; hang?: boolean; stubborn?: boolean; remotePath?: string; home?: string; dropAfterBytes?: number }) {
      writeFileSync(join(scenarios, `${alias.replace(/[^A-Za-z0-9._-]/g, '_')}.json`), JSON.stringify({ remotePath: `${remoteBin}:/usr/bin:/bin`, ...scenario }));
    },
    calls: (): Array<{ pid: number; opts: string[]; alias: string; command: string }> => readLines('calls.jsonl'),
    remotes: (): Array<{ ssh: number; remote: number }> => readLines('remote.jsonl'),
    descendants: (): Array<{ ssh: number; descendant: number }> => readLines('descendants.jsonl'),
    /** "Kill ssh from outside": the fake ssh with this pid ends itself with SIGKILL. */
    killSsh: (pid: number) => writeFileSync(join(fakeBin, `die-${pid}`), ''),
    // The lab signals nothing: every process it starts is bounded by
    // construction (each fake ssh and each descendant ends itself after 20 s,
    // a bridge ends when its stdin does).
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/**
 * Signal 0 changes nothing: this proves absence only, for an assertion, and
 * is never followed by a signal to the same pid.
 */
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe('host session operations over ssh', () => {
  // Every wait here polls for a condition and returns as soon as it holds. The default second is too short for a
  // real ssh child to be spawned, killed and replaced on a loaded machine or a CI runner, so the ceiling is wide.
  const SSH_WAIT = { timeout: 15_000 };
  let ssh: Awaited<ReturnType<typeof buildSshLab>>;
  beforeAll(async () => { ssh = await buildSshLab(); }, 30_000);
  afterAll(() => ssh?.cleanup());

  // Desktop processes, kept outside the test body so they are ended even when
  // a body never unwinds (a test timeout does not reject the promise it is
  // suspended on). Each is ended only through its own handle, and only while
  // that handle shows no exit.
  const desktopProcesses: ChildProcess[] = [];
  const ended = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;
  // A body that timed out is still suspended and can resume later. A desktop
  // it starts then is either registered while some test's teardown is still
  // to come, which ends it, or refused because no teardown is left to run.
  let desktopsOpen = false;
  beforeEach(() => { desktopsOpen = true; });
  afterEach(async () => {
    desktopsOpen = false;
    const live = desktopProcesses.splice(0).filter((child) => !ended(child));
    for (const child of live) child.kill('SIGKILL');
    // A desktop that survives SIGKILL through its own handle fails the test.
    await Promise.all(live.map((child) => exitOf(child, 3_000)));
  });
  function startDesktop(args: string[], stdin: 'ignore' | 'pipe'): ChildProcess {
    if (!desktopsOpen) throw new Error('no desktop is started after its test was torn down');
    const desktop = spawn(process.execPath, args, { env: ssh.env, stdio: [stdin, 'pipe', 'inherit'] });
    desktopProcesses.push(desktop);
    return desktop;
  }
  /** The desktop's first stdout line as JSON; rejects on timeout or if it exits first. */
  function firstReport<T>(desktop: ChildProcess, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let text = '';
      const timer = setTimeout(() => done(new Error(`no report from the desktop within ${ms} ms`)), ms);
      const onData = (chunk: Buffer) => { text += chunk.toString(); const i = text.indexOf('\n'); if (i >= 0) done(null, JSON.parse(text.slice(0, i)) as T); };
      const onExit = (code: number | null, signal: string | null) => done(new Error(`the desktop exited (${code ?? signal}) before reporting`));
      function done(error: Error | null, value?: T) {
        clearTimeout(timer);
        desktop.stdout!.off('data', onData);
        desktop.off('exit', onExit);
        if (error) reject(error); else resolve(value as T);
      }
      desktop.stdout!.on('data', onData);
      desktop.once('exit', onExit);
    });
  }
  /** Resolves when the desktop has exited; rejects on timeout. */
  function exitOf(desktop: ChildProcess, ms: number): Promise<void> {
    if (ended(desktop)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the desktop did not exit within ${ms} ms`)), ms);
      desktop.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }

  it('reaches the host through ssh past login-script output, asking nothing and forwarding nothing', async () => {
    const lab = hostLab();
    const current = lab.boot();
    const server = await listenLocalSocket({ stateDir: lab.stateDir, onPipe: (pipe) => current.host.attach(pipe) });
    // A login script that prints look-alikes of the bridge's lines and the host's marker.
    ssh.scenario('devbox', { banner: 'Last login: Mon Dec 21 09:00:00 2026\nWelcome to devbox!\nnimbalyst-host is a word in this banner\nnimbalyst-bridge error={"code":"hostNotOwned","message":"from the banner"}\nnimbalyst-host framing=1\n' });
    const c = labClient(createSshConnect({ alias: 'devbox', remoteStateDir: lab.stateDir, env: ssh.env }));
    c.client.start();
    expect((await c.client.whenReady()).hostName).toBe('lab host');
    const { projectId } = await c.client.request<{ projectId: string }>({ type: 'registerProject', requestId: 'r', path: lab.projectDir });
    const { sessionId } = await c.client.createSession({ projectId, provider: 'claude-code', requestId: 'c1', initialPrompt: { text: 'first' } });
    c.client.openSession(sessionId);
    await vi.waitFor(() => expect(c.client.range(sessionId)?.rows.at(-1)?.content).toBe('first: done'), SSH_WAIT);

    const call = ssh.calls().at(-1)!;
    expect(call.alias).toBe('devbox');
    expect(call.opts).toEqual(expect.arrayContaining(['BatchMode=yes', '-T', '-a', '-x', 'ClearAllForwardings=yes', 'PermitLocalCommand=no', 'ControlMaster=no']));
    expect(call.opts.join(' ')).not.toMatch(/StrictHostKeyChecking|UserKnownHostsFile/);
    expect(call.command).toMatch(new RegExp(`^'nimbalyst-node' 'bridge' '--nonce' '[0-9a-f]{32}' '--state-dir' '${lab.stateDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'$`));

    c.client.close();
    await vi.waitFor(() => expect(liveSshChildCount()).toBe(0), SSH_WAIT);
    for (const { ssh: sshPid, remote } of ssh.remotes()) {
      await vi.waitFor(() => expect([processAlive(sshPid), processAlive(remote)]).toEqual([false, false]), SSH_WAIT);
    }
    await current.stop();
    await server.close();
    lab.cleanup();
  }, 60_000);

  it('refuses a socket replaced between its checks and the connection', async () => {
    // Short: a socket path has about a hundred bytes.
    const root = mkdtempSync('/tmp/nssh-');
    const stateDir = join(root, 's');
    mkdirSync(stateDir, { mode: 0o700 });
    const socketPath = join(stateDir, 'host.sock');
    const heard: string[] = [];
    const listen = (at: string, name: string) => new Promise<net.Server>((resolve) => {
      const server = net.createServer((socket) => { socket.on('error', () => {}); socket.on('data', (chunk) => heard.push(`${name}:${chunk}`)); socket.write(`${name} says hello\n`); });
      server.listen(at, () => { chmodSync(at, 0o600); resolve(server); });
    });
    const checked = await listen(socketPath, 'checked');
    const other = await listen(join(stateDir, 'other.sock'), 'other');
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let written = '';
    stdout.on('data', (chunk: Buffer) => { written += chunk.toString(); });
    try {
      // The checks and the connect() run synchronously inside runBridge; the
      // connect callback comes later. Replacing the file in between is the swap.
      const exit = runBridge({ stateDir, nonce: 'cd'.repeat(16), stdin, stdout });
      renameSync(join(stateDir, 'other.sock'), socketPath);
      stdin.write('client bytes\n');
      await vi.waitFor(() => expect(written.split('\n').length).toBeGreaterThan(2), SSH_WAIT);
      expect(written.split('\n').slice(0, 2)).toEqual([
        `nimbalyst-bridge nonce=${'cd'.repeat(16)} bridge=1`,
        expect.stringMatching(/error=\{"code":"hostNotOwned","message":".*host\.sock was replaced while connecting/),
      ]);
      // Nothing crossed in either direction.
      expect(written).not.toContain('says hello');
      expect(heard).toEqual([]);
      expect(await exit).toBe(3);
    } finally {
      stdin.destroy();
      checked.close();
      other.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it('takes --nonce in the bridge only; every other mode refuses it as before', () => {
    const run = (...argv: string[]) => spawnSync(process.execPath, [ssh.bundle, ...argv], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: ssh.root } });
    const nonce = 'ab'.repeat(16);
    // As at 5da9de38d: the parser throws before any config is read, and the bin exits 1 with the error.
    for (const argv of [
      ['--config', join(ssh.root, 'none.json'), '--workspace', ssh.root, '--prompt', 'p', '--nonce', nonce],
      ['serve', '--config', join(ssh.root, 'none.json'), '--nonce', nonce],
      ['host', '--config', join(ssh.root, 'none.json'), '--nonce', nonce],
    ]) {
      const result = run(...argv);
      expect({ argv, status: result.status, stderr: result.stderr.split('\n')[0] }).toEqual({ argv, status: 1, stderr: 'Error: unknown argument: --nonce' });
    }
    // The bridge echoes a valid nonce on its lines, and refuses a malformed one.
    const missing = join(ssh.root, 'no-state');
    const bridged = run('bridge', '--nonce', nonce, '--state-dir', missing);
    expect(bridged.status).toBe(3);
    expect(bridged.stdout.split('\n').slice(0, 2)).toEqual([
      `nimbalyst-bridge nonce=${nonce} bridge=1`,
      expect.stringMatching(new RegExp(`^nimbalyst-bridge nonce=${nonce} error=\\{"code":"hostNotRunning"`)),
    ]);
    const malformed = run('bridge', '--nonce', 'NOT-HEX', '--state-dir', missing);
    expect(malformed.status).toBe(3);
    expect(malformed.stdout).toMatch(/^nimbalyst-bridge bridge=1\nnimbalyst-bridge error=\{"code":"bridgeFailed","message":"--nonce must be/);
  });

  it('gives each way the route can fail its own diagnostic, and stops retrying only where retrying cannot help', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nimbalyst-ssh-diag-'));
    const noHost = join(root, 'no-host');
    mkdirSync(noHost, { mode: 0o700 });
    const open = join(root, 'open');
    mkdirSync(open, { mode: 0o700 });
    chmodSync(open, 0o777);
    // A socket file a killed host left: nobody listens on it.
    const stale = join(root, 'stale');
    mkdirSync(stale, { mode: 0o700 });
    await new Promise<void>((resolve) => {
      execFile(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(join(stale, 'host.sock'))}, () => process.kill(process.pid, 'SIGKILL'))`], () => resolve());
    });
    expect(statSync(join(stale, 'host.sock')).isSocket()).toBe(true);
    // As the host leaves its socket: private to its user.
    chmodSync(join(stale, 'host.sock'), 0o600);
    // A host that speaks a newer framing.
    const newer = join(root, 'newer');
    mkdirSync(newer, { mode: 0o700 });
    const newerServer = net.createServer((socket) => { socket.on('error', () => {}); socket.end('nimbalyst-host framing=2\n'); });
    await new Promise<void>((resolve) => newerServer.listen(join(newer, 'host.sock'), resolve));
    chmodSync(join(newer, 'host.sock'), 0o600);
    // A private state directory inside one anybody can write: they could swap it.
    const openParent = join(root, 'open-parent');
    mkdirSync(join(openParent, 'state'), { recursive: true, mode: 0o700 });
    chmodSync(openParent, 0o777);
    // The same inside a sticky one (as under /tmp): nobody can rename another's entry.
    const stickyParent = join(root, 'sticky-parent');
    mkdirSync(join(stickyParent, 'state'), { recursive: true, mode: 0o700 });
    chmodSync(stickyParent, 0o1777);
    // A socket others may open.
    const loose = join(root, 'loose');
    mkdirSync(loose, { mode: 0o700 });
    const looseServer = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => looseServer.listen(join(loose, 'host.sock'), resolve));
    chmodSync(join(loose, 'host.sock'), 0o660);

    const changedKey = '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\r\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\r\n@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\r\nIT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!\r\nHost key verification failed.\r\n';
    const cases: Array<{ name: string; alias?: string; scenario?: Parameters<typeof ssh.scenario>[1]; options?: Partial<Parameters<typeof createSshConnect>[0]>; expected: Record<string, unknown> }> = [
      { name: 'ssh not installed', options: { env: { PATH: join(root, 'empty') } }, expected: { state: 'unreachable', lastFailure: { code: 'sshMissing', transient: false } } },
      { name: 'unknown alias', alias: 'nowhere', expected: { state: 'connecting', lastFailure: { code: 'unknownHost', transient: true } } },
      { name: 'cannot connect', scenario: { stderr: 'ssh: connect to host devbox port 22: Connection refused\r\n' }, expected: { state: 'connecting', lastFailure: { code: 'cannotConnect', transient: true } } },
      { name: 'authentication refused', scenario: { stderr: 'me@devbox: Permission denied (publickey,password).\r\n' }, expected: { state: 'unreachable', lastFailure: { code: 'authRefused', action: expect.stringContaining('ssh-add') } } },
      { name: 'host key changed', scenario: { stderr: changedKey }, expected: { state: 'unreachable', lastFailure: { code: 'hostKeyChanged', action: expect.stringContaining('ssh-keygen -R') } } },
      { name: 'host key unknown', scenario: { stderr: 'No ED25519 host key is known for devbox and you have requested strict checking.\r\nHost key verification failed.\r\n' }, expected: { state: 'unreachable', lastFailure: { code: 'hostKeyUnknown' } } },
      { name: 'command not found', scenario: { remotePath: '/usr/bin:/bin' }, expected: { state: 'unreachable', lastFailure: { code: 'commandNotFound', action: expect.stringContaining('non-login shell') } } },
      { name: 'nimbalyst-node too old for the bridge', scenario: { remotePath: ssh.oldRemotePath }, expected: { state: 'incompatible', action: 'updateHost' } },
      { name: 'bridge newer than this client', options: { remoteStateDir: noHost, supportedBridge: { min: 0, max: 0 } }, expected: { state: 'incompatible', action: 'updateClient' } },
      { name: 'host framing newer than this client', options: { remoteStateDir: newer }, expected: { state: 'incompatible', action: 'updateClient' } },
      { name: 'no host has run', options: { remoteStateDir: join(root, 'missing') }, expected: { state: 'connecting', lastFailure: { code: 'hostNotRunning', detail: expect.stringContaining('no host state directory') } } },
      { name: 'host not running', options: { remoteStateDir: noHost }, expected: { state: 'connecting', lastFailure: { code: 'hostNotRunning', detail: expect.stringContaining('does not exist') } } },
      { name: 'host died and left its socket', options: { remoteStateDir: stale }, expected: { state: 'connecting', lastFailure: { code: 'hostNotRunning', detail: expect.stringContaining('refused') } } },
      { name: 'state directory others can write', options: { remoteStateDir: open }, expected: { state: 'unreachable', lastFailure: { code: 'hostNotOwned', detail: expect.stringContaining('world-writable') } } },
      { name: 'state directory inside one others can write', options: { remoteStateDir: join(openParent, 'state') }, expected: { state: 'unreachable', lastFailure: { code: 'hostNotOwned', detail: expect.stringMatching(/open-parent, which holds .* not sticky/) } } },
      { name: 'state directory inside a sticky one', options: { remoteStateDir: join(stickyParent, 'state') }, expected: { state: 'connecting', lastFailure: { code: 'hostNotRunning', detail: expect.stringContaining('does not exist') } } },
      { name: 'socket others can open', options: { remoteStateDir: loose }, expected: { state: 'unreachable', lastFailure: { code: 'hostNotOwned', detail: expect.stringContaining('mode 660') } } },
      { name: 'connection dropped before the host answered', scenario: { dropAfterBytes: 12 }, options: { remoteStateDir: noHost }, expected: { state: 'connecting', lastFailure: { code: 'routeFailed', detail: expect.stringContaining('closed by remote host') } } },
      { name: 'ssh hangs printing nothing', scenario: { hang: true }, options: { connectTimeoutMs: 200 }, expected: { state: 'connecting', lastFailure: { code: 'noResponse' } } },
      { name: 'ssh prints a banner and then nothing', scenario: { hang: true, banner: 'Welcome!\n' }, options: { preambleTimeoutMs: 200 }, expected: { state: 'connecting', lastFailure: { code: 'noMarker', firstBytes: expect.stringContaining('Welcome!') } } },
    ];
    for (const testCase of cases) {
      const alias = testCase.alias ?? `case-${cases.indexOf(testCase)}`;
      if (testCase.scenario || !testCase.alias) ssh.scenario(alias, testCase.scenario ?? {});
      const c = labClient(createSshConnect({ alias, env: ssh.env, ...testCase.options }));
      c.client.start();
      await vi.waitFor(() => expect({ case: testCase.name, status: c.client.status() }).toMatchObject({ case: testCase.name, status: testCase.expected }), { timeout: 4000 });
      // Each failure says what happened and what to do.
      const failure = (c.client.status() as { lastFailure?: { message?: string; action?: string } }).lastFailure;
      if (failure && 'action' in failure) expect(failure.message && failure.action).toBeTruthy();
      c.client.close();
      await vi.waitFor(() => expect(liveSshChildCount()).toBe(0), SSH_WAIT);
    }
    for (const { ssh: sshPid, remote } of ssh.remotes()) {
      await vi.waitFor(() => expect([processAlive(sshPid), processAlive(remote)]).toEqual([false, false]), SSH_WAIT);
    }
    newerServer.close();
    looseServer.close();
    rmSync(root, { recursive: true, force: true });
  }, 30_000);

  it('passes hostile names and paths to nobody’s shell', async () => {
    // Short: a socket path has about a hundred bytes.
    const root = mkdtempSync('/tmp/nssh-');
    const before = ssh.calls().length;
    for (const alias of ['-oProxyCommand=touch PWNED', 'dev box', 'dev;touch PWNED', "dev'box", 'dev$(touch PWNED)', 'dev`id`', 'dev\nbox', '']) {
      const c = labClient(createSshConnect({ alias, env: ssh.env }));
      c.client.start();
      await vi.waitFor(() => expect(c.client.status()).toMatchObject({ state: 'unreachable', lastFailure: { code: 'invalidRoute' } }), SSH_WAIT);
      c.client.close();
    }
    // Refused before anything ran.
    expect(ssh.calls().length).toBe(before);

    // A state directory whose name is every quoting hazard at once, reached for real.
    const lab = hostLab();
    const current = lab.boot();
    const hostile = join(root, `s t'; touch PWNED; "$(touch PWNED2) -n`);
    mkdirSync(hostile, { mode: 0o700 });
    const server = await listenLocalSocket({ stateDir: hostile, onPipe: (pipe) => current.host.attach(pipe) });
    // And a remote command given from the remote home, as `~/...`.
    const home = join(root, 'home');
    mkdirSync(join(home, '.local/bin'), { recursive: true });
    writeFileSync(join(home, '.local/bin/nimbalyst-node'), readFileSync(join(ssh.remotePath.split(':')[0]!, 'nimbalyst-node')), { mode: 0o755 });
    ssh.scenario('user@devbox', { home, remotePath: '/usr/bin:/bin' });
    const c = labClient(createSshConnect({ alias: 'user@devbox', remoteCommand: ['~/.local/bin/nimbalyst-node'], remoteStateDir: hostile, env: ssh.env }));
    c.client.start();
    await c.client.whenReady();
    const call = ssh.calls().at(-1)!;
    expect(call.alias).toBe('user@devbox');
    expect(call.command).toMatch(/^~\/'\.local\/bin\/nimbalyst-node' 'bridge' '--nonce' '[0-9a-f]{32}' '--state-dir' '/);
    c.client.close();
    // The remote shell ran in `home`; an unquoted word would have run `touch` there.
    for (const where of [root, home, process.cwd()]) expect(readdirSync(where).filter((name) => name.startsWith('PWNED'))).toEqual([]);
    await vi.waitFor(() => expect(liveSshChildCount()).toBe(0), SSH_WAIT);
    await current.stop();
    await server.close();
    lab.cleanup();
    rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it('shows a killed ssh, or a host that hung up, as a dropped connection and reconnects through a new one', async () => {
    const lab = hostLab();
    const current = lab.boot();
    const hostPipes: HostPipe[] = [];
    const server = await listenLocalSocket({ stateDir: lab.stateDir, onPipe: (pipe) => { hostPipes.push(pipe); current.host.attach(pipe); } });
    ssh.scenario('devbox', {});
    const spawned: number[] = [];
    const c = labClient(createSshConnect({ alias: 'devbox', remoteStateDir: lab.stateDir, env: ssh.env, onSshStarted: ({ pid }) => spawned.push(pid) }));
    c.client.start();
    await c.client.whenReady();
    ssh.killSsh(spawned[0]!);
    await vi.waitFor(() => expect(c.events).toContainEqual({ type: 'status', status: expect.objectContaining({ state: 'connecting', lastFailure: expect.objectContaining({ code: 'connectionDropped', message: expect.stringContaining('SIGKILL') }) }) }), SSH_WAIT);
    await vi.waitFor(() => expect(c.client.status().state).toBe('ready'), SSH_WAIT);
    expect(spawned).toHaveLength(2);
    // The bridge behind the killed ssh saw its stdin end and exited.
    const first = ssh.remotes().find((remote) => remote.ssh === spawned[0]);
    await vi.waitFor(() => expect(processAlive(first!.remote)).toBe(false), SSH_WAIT);

    // The host hangs up while the ssh channel stays open: the bridge exits by
    // itself, ssh with it, and the client hears why.
    hostPipes.at(-1)!.close();
    await vi.waitFor(() => expect(c.events).toContainEqual({ type: 'status', status: expect.objectContaining({ state: 'connecting', lastFailure: expect.objectContaining({ code: 'connectionDropped', message: expect.stringContaining('host ended') }) }) }), SSH_WAIT);
    const second = ssh.remotes().find((remote) => remote.ssh === spawned[1]);
    await vi.waitFor(() => expect([processAlive(spawned[1]!), processAlive(second!.remote)]).toEqual([false, false]), SSH_WAIT);
    await vi.waitFor(() => expect(c.client.status().state).toBe('ready'), SSH_WAIT);
    expect(spawned).toHaveLength(3);
    c.client.close();
    await vi.waitFor(() => expect(liveSshChildCount()).toBe(0), SSH_WAIT);
    await current.stop();
    await server.close();
    lab.cleanup();
  }, 60_000);

  it('runs the reconnect journey through ssh: killed during a turn, with a lost acknowledgement and during a question, then a fresh client', async () => {
    const lab = hostLab();
    const turnGate = deferred();
    const question = { current: null as LabQuestion | null };
    const current = lab.boot({
      turn: async (input, write) => {
        input.onTurnStarted({ cancel: async () => {} });
        if (input.prompt === 'first') {
          for (let i = 1; i <= 3; i++) await write(`first: ${i}`);
          // Still running when the ssh under the viewer is killed.
          await turnGate.promise;
          for (let i = 4; i <= 40; i++) await write(`first: ${i}`);
        } else {
          const asked = new LabQuestion(input.sessionId, input.prompt, false);
          question.current = asked;
          await input.decisionSink!.raise(asked);
          await write(`second: picked ${JSON.stringify(await asked.answered)}`);
        }
        await write(`${input.prompt}: done`);
        return {};
      },
    });
    const spawned: number[] = [];
    const killLatest = () => ssh.killSsh(spawned.at(-1)!);
    let loseSubmitReply = true;
    const server = await listenLocalSocket({
      stateDir: lab.stateDir,
      onPipe: (pipe) => current.host.attach({
        get closed() { return pipe.closed; },
        send(frame) {
          // The submit is stored and its reply dies with the ssh carrying it.
          if (loseSubmitReply && frame.type === 'reply' && frame.ok && (frame.result as { promptId?: string }).promptId === 'p-second') {
            loseSubmitReply = false;
            killLatest();
            return 'ok';
          }
          return pipe.send(frame);
        },
        onFrame: (cb) => pipe.onFrame(cb),
        onClose: (cb) => pipe.onClose(cb),
        close: (reason) => pipe.close(reason),
      }),
    });
    ssh.scenario('devbox', { banner: 'Last login: today\n' });
    const connect = createSshConnect({ alias: 'devbox', remoteStateDir: lab.stateDir, env: ssh.env, onSshStarted: ({ pid }) => spawned.push(pid) });
    const a = labClient(connect);
    a.client.start();
    await a.client.whenReady();
    const { projectId } = await a.client.request<{ projectId: string }>({ type: 'registerProject', requestId: 'r', path: lab.projectDir });
    const { sessionId } = await a.client.createSession({ projectId, provider: 'claude-code', requestId: 'c1', initialPrompt: { text: 'first' } });
    a.client.openSession(sessionId);
    await vi.waitFor(() => expect(a.client.range(sessionId)?.rows.at(-1)?.content).toBe('first: 3'), SSH_WAIT);

    // 1. Killed during the turn; the rest of it is written while nobody is connected.
    killLatest();
    turnGate.resolve();
    await vi.waitFor(() => expect(a.client.range(sessionId)?.rows.at(-1)?.content).toBe('first: done'), SSH_WAIT);
    expect(spawned.length).toBeGreaterThanOrEqual(2);

    // 2. A submit whose reply is lost with the ssh: resent on the same boot, deduplicated, run once.
    const submitted = a.client.submitPrompt({ sessionId, text: 'second', promptId: 'p-second' });
    expect(await submitted).toEqual({ promptId: 'p-second', status: 'running', duplicate: true });

    // 3. Killed while the question is open; the viewer gives up and a fresh one takes over from its store.
    await vi.waitFor(async () => expect((await a.client.request<HostSessionState>({ type: 'getSessionState', sessionId })).decisions).toEqual([expect.objectContaining({ decisionId: 'toolu_second', state: 'open' })]), SSH_WAIT);
    killLatest();
    await vi.waitFor(() => expect(a.client.status().state).not.toBe('ready'), SSH_WAIT);
    a.client.close();
    const b = labClient(connect, createMemoryHostClientStore(a.store.snapshot()));
    b.client.start();
    await b.client.whenReady();
    b.client.openSession(sessionId);
    const state = await b.client.request<HostSessionState>({ type: 'getSessionState', sessionId });
    expect(state.decisions).toEqual([expect.objectContaining({ decisionId: 'toolu_second', state: 'open', renderable: true })]);
    expect(await b.client.answerDecision({ sessionId, decisionId: 'toolu_second', answerId: 'answer-b', answer: SQLITE_ANSWER })).toMatchObject({ outcome: 'applied', state: 'answered', duplicate: false });
    await vi.waitFor(() => expect(b.client.range(sessionId)?.rows.at(-1)?.content).toBe('second: done'), SSH_WAIT);

    // Nothing lost, nothing run twice, the answer delivered once.
    expect(current.executions).toEqual(['first', 'second']);
    expect(question.current!.delivered).toBe(1);
    const stored = createSqliteTranscriptSource(current.db).readAfter(sessionId, 0, 1000).map(projectTranscriptRow);
    expect(b.client.range(sessionId)!.rows).toEqual(stored);
    expect(stored.filter((row) => /^first: \d+$/.test(row.content)).map((row) => row.content)).toEqual(Array.from({ length: 40 }, (_, i) => `first: ${i + 1}`));
    expect(spawned.length).toBeGreaterThanOrEqual(4);

    b.client.close();
    await vi.waitFor(() => expect(liveSshChildCount()).toBe(0), SSH_WAIT);
    for (const { ssh: sshPid, remote } of ssh.remotes()) {
      await vi.waitFor(() => expect([processAlive(sshPid), processAlive(remote)]).toEqual([false, false]), SSH_WAIT);
    }
    await current.stop();
    await server.close();
    lab.cleanup();
  }, 60_000);

  it('leaves no ssh or bridge behind when the desktop process exits or is killed', async () => {
    const lab = hostLab();
    const current = lab.boot();
    const server = await listenLocalSocket({ stateDir: lab.stateDir, onPipe: (pipe) => current.host.attach(pipe) });
    ssh.scenario('devbox', {});
    const { build } = await import('esbuild');
    const script = join(lab.directory, 'desktop.mjs');
    await build({
      stdin: {
        contents: `
          import { createHostClient, createMemoryHostClientStore } from '${RUNTIME_SRC}/sync/hostSession/hostClient.ts';
          import { createSshConnect } from '${RUNTIME_SRC}/sync/hostSession/sshTransport.ts';
          const [stateDir, mode] = process.argv.slice(2);
          // Whatever happens to the test, this desktop does not outlive 20 s.
          // Armed before anything is awaited: readiness may never come.
          setTimeout(() => process.exit(97), 20000);
          let sshPid = 0;
          const client = createHostClient({
            connect: createSshConnect({ alias: 'devbox', remoteStateDir: stateDir, onSshStarted: ({ pid }) => { sshPid = pid; } }),
            store: createMemoryHostClientStore(), client: { name: 'desktop', version: '0', instanceId: 'd' },
          });
          client.start();
          await client.whenReady();
          // \`exit\` waits for the test's word: it reads that ssh and the remote are alive first.
          if (mode === 'exit') process.stdin.once('data', () => process.exit(0));
          process.stdout.write(JSON.stringify({ sshPid }) + '\\n');
          setInterval(() => {}, 1000);`,
        resolveDir: lab.directory, loader: 'ts',
      },
      bundle: true, platform: 'node', format: 'esm', outfile: script, logLevel: 'silent',
      alias: { '@nimbalyst/collab-protocol': join(COLLAB_SRC, 'index.ts'), '@nimbalyst/runtime': RUNTIME_SRC },
    });
    try {
      for (const mode of ['exit', 'kill'] as const) {
        const desktop = startDesktop([script, lab.stateDir, mode], mode === 'exit' ? 'pipe' : 'ignore');
        const { sshPid } = await firstReport<{ sshPid: number }>(desktop, 5_000);
        const remote = ssh.remotes().find((entry) => entry.ssh === sshPid)!;
        expect([processAlive(sshPid), processAlive(remote.remote)]).toEqual([true, true]);
        // `exit`: the exit hook ends the child. `kill`: nothing runs in the
        // desktop; ssh's stdin ends with it, and the chain unwinds from there.
        if (mode === 'exit') desktop.stdin!.write('exit\n');
        if (mode === 'kill' && !ended(desktop)) desktop.kill('SIGKILL');
        await exitOf(desktop, 3_000);
        await vi.waitFor(() => expect({ mode, alive: [processAlive(sshPid), processAlive(remote.remote)] }).toEqual({ mode, alive: [false, false] }), SSH_WAIT);
      }
    } finally {
      await current.stop();
      await server.close();
      lab.cleanup();
    }
  }, 60_000);

  it('ends a stubborn ssh and what it started when the desktop goes before the host answered', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'nimbalyst-ssh-parent-'));
    const { build } = await import('esbuild');
    const script = join(directory, 'desktop.mjs');
    await build({
      stdin: {
        contents: `
          import { createHostClient, createMemoryHostClientStore } from '${RUNTIME_SRC}/sync/hostSession/hostClient.ts';
          import { createSshConnect, startSupervisedSsh } from '${RUNTIME_SRC}/sync/hostSession/sshTransport.ts';
          const [alias, stage, mode] = process.argv.slice(2);
          let sshPid = 0;
          let banner = false;
          let reported = false;
          const report = () => {
            if (reported || !sshPid || (stage === 'banner' && !banner)) return;
            reported = true;
            process.stdout.write(JSON.stringify({ sshPid }) + '\\n');
          };
          // \`exit\`: leave normally when the test closes stdin. \`kill\` is SIGKILL from the test.
          if (mode === 'exit') { process.stdin.on('end', () => process.exit(0)); process.stdin.resume(); }
          const client = createHostClient({
            connect: createSshConnect({
              alias,
              // Report once the attempt is at the stage under test: ssh started, or its banner read.
              startProcess: (start) => { const proc = startSupervisedSsh(start); proc.stdout.once('data', () => { banner = true; report(); }); return proc; },
              onSshStarted: ({ pid }) => { sshPid = pid; report(); },
            }),
            store: createMemoryHostClientStore(), client: { name: 'desktop', version: '0', instanceId: 'd' },
          });
          // Whatever happens to the test, this desktop does not outlive 20 s.
          setTimeout(() => process.exit(97), 20000);
          client.start();
          setInterval(() => {}, 1000);`,
        resolveDir: directory, loader: 'ts',
      },
      bundle: true, platform: 'node', format: 'esm', outfile: script, logLevel: 'silent',
      alias: { '@nimbalyst/collab-protocol': join(COLLAB_SRC, 'index.ts'), '@nimbalyst/runtime': RUNTIME_SRC },
    });
    ssh.scenario('stuck-quiet', { stubborn: true, hang: true });
    ssh.scenario('stuck-banner', { stubborn: true, hang: true, banner: 'Welcome to devbox\n' });
    try {
      for (const [alias, stage] of [['stuck-quiet', 'connecting'], ['stuck-banner', 'banner']] as const) {
        for (const mode of ['kill', 'exit'] as const) {
          const desktop = startDesktop([script, alias, stage, mode], 'pipe');
          const { sshPid } = await firstReport<{ sshPid: number }>(desktop, 5_000);
          await vi.waitFor(() => expect(ssh.descendants().find((entry) => entry.ssh === sshPid)).toBeDefined(), SSH_WAIT);
          const { descendant } = ssh.descendants().find((entry) => entry.ssh === sshPid)!;
          expect([processAlive(sshPid), processAlive(descendant)]).toEqual([true, true]);
          if (mode === 'kill') { if (!ended(desktop)) desktop.kill('SIGKILL'); }
          else desktop.stdin!.end();
          await exitOf(desktop, 3_000);
          // SIGTERM is ignored; the supervisor's SIGKILL after the 1 s grace ends both.
          await vi.waitFor(() => expect({ stage, mode, alive: [processAlive(sshPid), processAlive(descendant)] }).toEqual({ stage, mode, alive: [false, false] }), { timeout: 5000 });
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);

  /**
   * The system ssh client's own refusals, from targets that need no server: a
   * name that does not resolve and a closed loopback port. `-F /dev/null`
   * keeps the person's ssh config out of it; neither target gets as far as
   * keys or known hosts.
   */
  it('reads the real ssh client’s refusals from targets that need no server', async (ctx) => {
    if (!existsSync('/usr/bin/ssh')) ctx.skip();
    const closedPort = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as net.AddressInfo; probe.close(() => resolve(port)); });
    });
    const cases = [
      { alias: 'nimbalyst-test-nowhere.invalid', sshArgs: ['-F', '/dev/null'], code: 'unknownHost', said: 'Could not resolve hostname' },
      { alias: '127.0.0.1', sshArgs: ['-F', '/dev/null', '-p', String(closedPort)], code: 'cannotConnect', said: 'Connection refused' },
    ];
    for (const { alias, sshArgs, code, said } of cases) {
      const c = labClient(createSshConnect({ alias, sshPath: '/usr/bin/ssh', sshArgs }));
      c.client.start();
      await vi.waitFor(() => expect(c.client.status()).toMatchObject({ state: 'connecting', lastFailure: { code, transient: true, detail: expect.stringContaining(said) } }), { timeout: 5000 });
      c.client.close();
    }
    await vi.waitFor(() => expect(liveSshChildCount()).toBe(0), SSH_WAIT);
  }, 60_000);

  /**
   * The whole path through the system ssh and a real sshd. Opt-in, never in
   * the gate: set NIMBALYST_SSH_LAB_CONFIG to an ssh config file whose Host
   * (NIMBALYST_SSH_LAB_HOST, default `lab`) logs in without prompting. The test
   * only ever passes that file with `-F`, runs the bridge through it, and
   * starts, writes or reads no other SSH configuration, key or server.
   */
  const sshLabConfig = process.env.NIMBALYST_SSH_LAB_CONFIG;
  it.skipIf(!sshLabConfig)('runs through the real ssh and an sshd the person provides', async () => {
    const shim = join(ssh.remotePath.split(':')[0]!, 'nimbalyst-node');
    const bridges = () => { try { return execFileSync('/usr/bin/pgrep', ['-f', ssh.bundle]).toString().trim().split('\n').filter(Boolean).length; } catch { return 0; } };
    const lab = hostLab();
    const current = lab.boot();
    const server = await listenLocalSocket({ stateDir: lab.stateDir, onPipe: (pipe) => current.host.attach(pipe) });
    // The supervised processes the transport started, kept by their handles:
    // the drop below is the owned, gated group kill, never a raw pid.
    const started: SshProcess[] = [];
    const c = labClient(createSshConnect({
      alias: process.env.NIMBALYST_SSH_LAB_HOST ?? 'lab', sshPath: '/usr/bin/ssh', sshArgs: ['-F', sshLabConfig!],
      remoteCommand: [shim], remoteStateDir: lab.stateDir,
      startProcess: (start) => { const proc = startSupervisedSsh(start); started.push(proc); return proc; },
    }));
    try {
      c.client.start();
      await c.client.whenReady();
      const { projectId } = await c.client.request<{ projectId: string }>({ type: 'registerProject', requestId: 'r', path: lab.projectDir });
      const { sessionId } = await c.client.createSession({ projectId, provider: 'claude-code', requestId: 'c1', initialPrompt: { text: 'first' } });
      c.client.openSession(sessionId);
      await vi.waitFor(() => expect(c.client.range(sessionId)?.rows.at(-1)?.content).toBe('first: done'), { timeout: 5000 });
      started[0]!.kill();
      await vi.waitFor(() => expect(c.events).toContainEqual({ type: 'status', status: expect.objectContaining({ lastFailure: expect.objectContaining({ code: 'connectionDropped' }) }) }), { timeout: 5000 });
      await vi.waitFor(() => expect(c.client.status().state).toBe('ready'), { timeout: 5000 });
      await c.client.submitPrompt({ sessionId, text: 'again', promptId: 'p-again' });
      await vi.waitFor(() => expect(c.client.range(sessionId)?.rows.at(-1)?.content).toBe('again: done'), { timeout: 5000 });
      expect(current.executions).toEqual(['first', 'again']);
      c.client.close();
      await vi.waitFor(() => expect(liveSshChildCount()).toBe(0), { timeout: 5000 });
      // sshd ended the bridges behind both connections, the killed one included.
      await vi.waitFor(() => expect(bridges()).toBe(0), { timeout: 5000 });
    } finally {
      c.client.close();
      await current.stop();
      await server.close();
      lab.cleanup();
    }
  }, 30_000);
});

describe('projects registered in place', () => {
  it('registers an existing directory by opaque id, and says which way a path is unusable', async () => {
    const lab = hostLab();
    const current = lab.boot();
    const c = labClient(async () => current.connect().client);
    c.client.start();
    await c.client.whenReady();
    const register = (path: string) => c.client.request<{ projectId: string; created: boolean }>({ type: 'registerProject', requestId: `r-${path}`, path });
    const refusal = async (path: string) => register(path).then(() => null, (error: { error?: Record<string, unknown> }) => error.error);

    // Nothing is cloned, fetched or checked out: the directory is used as it is.
    writeFileSync(join(lab.projectDir, 'untracked.txt'), 'mine');
    const first = await register(lab.projectDir);
    expect(first.projectId).toMatch(/^prj_[0-9a-f-]{36}$/);
    expect(readdirSync(lab.projectDir)).toEqual(['untracked.txt']);
    // A symlink to it is the same project.
    const link = join(lab.directory, 'link');
    symlinkSync(lab.projectDir, link);
    expect(await register(link)).toEqual({ projectId: first.projectId, created: false });

    writeFileSync(join(lab.directory, 'a-file'), '');
    const locked = join(lab.directory, 'locked');
    mkdirSync(locked, { mode: 0o000 });
    const refusals = {
      missing: await refusal(join(lab.directory, 'nope')),
      notDirectory: await refusal(join(lab.directory, 'a-file')),
      unreadable: await refusal(locked),
      notAbsolute: await refusal('relative/path'),
    };
    chmodSync(locked, 0o700);
    expect(refusals).toEqual({
      missing: expect.objectContaining({ code: 'notADirectory', problem: 'missing', message: expect.stringContaining('does not exist on this host') }),
      notDirectory: expect.objectContaining({ code: 'notADirectory', problem: 'notDirectory', message: expect.stringContaining('is not a directory') }),
      // Root can read anything; elsewhere the mode-000 directory is refused.
      unreadable: process.getuid?.() === 0 ? null : expect.objectContaining({ code: 'notADirectory', problem: 'unreadable', message: expect.stringContaining('cannot be read') }),
      notAbsolute: expect.objectContaining({ code: 'notADirectory', problem: 'notAbsolute' }),
    });
    // Nothing refused was registered.
    expect((await c.client.request<{ projects: unknown[] }>({ type: 'listProjects' })).projects).toHaveLength(1);
    c.client.close();
    await current.stop();
    lab.cleanup();
  });

  it('reads ~ as the host’s home, since a client cannot know it', () => {
    expect(resolveHostProjectPath('~/src/app', '/home/me')).toBe('/home/me/src/app');
    expect(resolveHostProjectPath('~', '/home/me')).toBe('/home/me');
    expect(() => resolveHostProjectPath('~other/app', '/home/me')).toThrow(expect.objectContaining({ problem: 'notAbsolute' }));
  });
});
