// @vitest-environment node
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostConnections, type HostConnections, type HostConnectionsDeps, type HostSessionSnapshot } from '../HostConnections';
import { createMemoryHostList } from '../hostList';
import { checkAddHostInput } from '../addHostInput';
import { createFileHostClientStore, HostStoreLockedError, type FileStoreReport } from '@nimbalyst/runtime/sync/hostSession/fileHostClientStore';
import { FAST_FS, faultFs, lostTexts, textsOnDisk, type FaultSpec } from '../../../../../../runtime/src/sync/hostSession/__tests__/storeFaults';
import { createMemoryPipePair, HostRouteError, type HostPipe } from '@nimbalyst/runtime/sync/hostSession/pipe';
import type { OutboxEntry } from '@nimbalyst/runtime/sync/hostSession/hostClient';
import { startLocalHostLab, type LocalHostLab } from './localHostLab';

/**
 * The production client, passed through unchanged unless a test sets
 * `clientHooks.request`: then each public request goes through the hook,
 * which can hold it before it is sent or hold what follows its reply (the
 * continuation of the caller's await), to interleave a switch exactly there.
 */
const clientHooks = vi.hoisted(() => ({
  request: null as null | ((frame: Record<string, unknown>, send: () => Promise<unknown>) => Promise<unknown>),
  /** Runs in a confirmed host change after whatever the client does before it switches, and before it switches. */
  beforeSwitch: null as null | (() => void),
}));
vi.mock('@nimbalyst/runtime/sync/hostSession/hostClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@nimbalyst/runtime/sync/hostSession/hostClient')>();
  return {
    ...actual,
    createHostClient: (...args: Parameters<typeof actual.createHostClient>) => {
      const client = actual.createHostClient(...args);
      const request = client.request;
      client.request = ((frame: Record<string, unknown> & { type: string }) => (clientHooks.request ? clientHooks.request(frame, () => request(frame)) : request(frame))) as typeof client.request;
      const confirm = client.confirmReplacedHost;
      client.confirmReplacedHost = (store, beforeSwitch) => confirm(store, () => { beforeSwitch?.(); clientHooks.beforeSwitch?.(); });
      return client;
    },
  };
});

/**
 * HostConnections against the production local host (responder, runtime and
 * decision broker over SQLite) with a fake turn runner, over the in-memory
 * pipe. Waits are bounded polls; nothing here sleeps for a fixed time to make
 * an ordering happen.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  clientHooks.request = null;
  clientHooks.beforeSwitch = null;
  // Every cleanup runs, newest first, even after one fails; the failures are reported together.
  const failures: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch (error) { failures.push(error); }
  }
  if (failures.length > 0) throw new AggregateError(failures, `${failures.length} cleanup(s) failed`);
});

async function waitFor<T>(what: string, check: () => T | undefined | null | false | Promise<T | undefined | null | false>, ms = 4_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nimbalyst-host-connections-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function lab(): Promise<LocalHostLab> {
  // The directory's cleanup is registered before anything is allocated in it.
  const directory = scratch();
  const holder: { lab: LocalHostLab | null } = { lab: null };
  cleanups.push(() => holder.lab?.stop());
  holder.lab = await startLocalHostLab({ directory });
  return holder.lab;
}

function service(root: string, l: LocalHostLab, hostList: HostConnectionsDeps['hostList'], extra: Partial<HostConnectionsDeps> = {}): HostConnections & { logs: string[] } {
  const logs: string[] = [];
  const s = createHostConnections({
    root,
    hostList,
    connectFor: () => l.connect,
    client: { name: 'desktop-test', version: '0', instanceId: 'test' },
    log: (message, data) => { logs.push(`${message} ${data ? JSON.stringify(data) : ''}`); },
    broadcastStatus: () => {},
    snapshotDelayMs: 0,
    readyTimeoutMs: 4_000,
    ...extra,
  });
  cleanups.push(() => s.shutdown());
  return Object.assign(s, { logs });
}

describe('restart journey', () => {
  it('adds a host, runs a session through a question and a stop, and reconciles lost replies across two restarts without running anything twice', async () => {
    const root = scratch();
    const l = await lab();
    const hostList = createMemoryHostList();

    // Add, list, create, open.
    const first = service(root, l, hostList);
    const added = await first.add({ label: 'lab', sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    // Adding returns once the host is saved and connecting; the folder is registered when the host is reached.
    await waitFor('the folder to be registered', () => first.status(added.routeId).projectId);
    expect(first.status(added.routeId).projectId).toMatch(/^prj_/);
    expect(first.status(added.routeId).status.state).toBe('ready');
    expect((await first.listSessions(added.routeId)).sessions).toEqual([]);
    const created = await first.createSession(added.routeId, { provider: 'claude-code' });
    expect(created.sessionKey).toBe(`host:${added.routeId}:${created.sessionId}`);
    expect((await first.listSessions(added.routeId)).sessions.map((s) => s.sessionKey)).toEqual([created.sessionKey]);

    const snapshots: HostSessionSnapshot[] = [];
    const unwatch = first.watch(created.sessionKey, 'w1:a', (snapshot) => snapshots.push(snapshot));

    // A question, answered once.
    const asked = await first.submitPrompt(created.sessionKey, { text: 'ask me' });
    expect(asked).toMatchObject({ ok: true, result: { status: expect.any(String) } });
    const open = await waitFor('the question', () => snapshots.at(-1)?.host.state?.decisions.find((d) => d.state === 'open'));
    const answered = await first.answerDecision(created.sessionKey, { decisionId: open.decisionId, answer: { type: 'answer', value: { answers: { 'Red or blue?': 'Blue' } } } });
    expect(answered).toMatchObject({ outcome: 'applied', state: 'answered' });
    await waitFor('the asking turn to end', () => l.turns[0]?.outcome === 'completed');
    expect(l.questions[0].delivered).toHaveLength(1);

    // A turn that runs until stopped.
    await first.submitPrompt(created.sessionKey, { text: 'hold on' });
    await waitFor('the held turn to run', () => snapshots.at(-1)?.host.state?.status === 'running' && snapshots.at(-1)?.host.state?.turn?.promptId);
    expect(await first.stop(created.sessionKey)).toMatchObject({ stopped: true });
    await waitFor('the stop to land', () => l.turns[1]?.outcome === 'stopped');
    await waitFor('the transcript to show both turns', () => snapshots.at(-1)!.session.messages.filter((m) => m.type === 'assistant_message').length >= 2);
    expect(snapshots.at(-1)!.session.id).toBe(created.sessionKey);
    // Projected by the desktop's transcript runtime: the prompt, the host's question rows as the tool call they answer, the reply.
    const projected = snapshots.at(-1)!.session.messages;
    expect(projected.slice(0, 3).map((m) => [m.type, m.type === 'tool_call' ? m.toolCall?.toolName : m.text])).toEqual([['user_message', 'ask me'], ['tool_call', 'AskUserQuestion'], ['assistant_message', 'done: ask me']]);

    // A prompt whose reply is lost, then the app goes away before it reconnects.
    const release = l.holdConnects();
    l.loseNextReply((frame) => (frame.result as { promptId?: string } | undefined)?.promptId === 'p-again');
    const lost = first.submitPrompt(created.sessionKey, { text: 'ask again', promptId: 'p-again' });
    await waitFor('the prompt to reach the host', () => l.turns.length === 3);
    await waitFor('the connection to drop', () => first.status(added.routeId).status.state === 'connecting');
    unwatch();
    await first.shutdown();
    await expect(lost).resolves.toMatchObject({ ok: false, state: 'closed' });
    release();

    // Second launch: the unconfirmed prompt brings the host up by itself.
    const second = service(root, l, hostList);
    second.startAtLaunch();
    await waitFor('the outbox to drain', () => second.outbox(added.routeId).length === 0);
    expect(second.logs.some((line) => line.startsWith('remote-hosts:outbox-resolved'))).toBe(true);
    const again: HostSessionSnapshot[] = [];
    second.watch(created.sessionKey, 'w2:a', (snapshot) => again.push(snapshot));
    const question = await waitFor('the second question', () => again.at(-1)?.host.state?.decisions.find((d) => d.state === 'open'));
    expect(again.at(-1)!.host.cached).toBe(false);

    // An answer whose reply is lost, then the app goes away again.
    const releaseAgain = l.holdConnects();
    l.loseNextReply((frame) => (frame.result as { answerId?: string } | undefined)?.answerId === 'a-again');
    const lostAnswer = second.answerDecision(created.sessionKey, { decisionId: question.decisionId, answerId: 'a-again', answer: { type: 'answer', value: { answers: { 'Red or blue?': 'Red' } } } });
    await waitFor('the answer to reach the turn', () => l.questions[1]?.delivered.length === 1);
    await waitFor('the connection to drop', () => second.status(added.routeId).status.state === 'connecting');
    await second.shutdown();
    // Main answers with what is true of the entry: kept, checked on the next connection.
    await expect(lostAnswer).resolves.toMatchObject({ outcome: 'connectionClosed' });
    releaseAgain();

    // Third launch: the answer is reconciled, not delivered again.
    const third = service(root, l, hostList);
    third.startAtLaunch();
    await waitFor('the answer to be reconciled', () => third.outbox(added.routeId).length === 0);
    await waitFor('the third turn to end', () => l.turns[2]?.outcome === 'completed');
    expect(l.turns.map((turn) => turn.prompt)).toEqual(['ask me', 'hold on', 'ask again']);
    expect(l.questions.map((q) => q.delivered.length)).toEqual([1, 1]);
    expect((await third.listSessions(added.routeId)).sessions).toHaveLength(1);
  });
});

describe('ref-counted opens and the service lifecycle', () => {
  async function connected() {
    const root = scratch();
    const l = await lab();
    const hostList = createMemoryHostList();
    const s = service(root, l, hostList);
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    const created = await s.createSession(added.routeId, { provider: 'claude-code' });
    return { root, l, hostList, s, added, key: created.sessionKey, sessionId: created.sessionId };
  }

  it('opens a session once for two windows, keeps it open across a disconnect while one still watches, and closes it with the last', async () => {
    const { l, s, added, key, sessionId } = await connected();
    const a: HostSessionSnapshot[] = [];
    const b: HostSessionSnapshot[] = [];
    const offA = s.watch(key, '1:a', (snapshot) => a.push(snapshot));
    const offB = s.watch(key, '2:b', (snapshot) => b.push(snapshot));
    await waitFor('both windows to get a snapshot', () => a.length > 0 && b.length > 0 && a.at(-1)!.host.cached === false);
    expect(l.opensAndCloses(sessionId)).toEqual([['open']]);

    l.dropConnection();
    await waitFor('the reconnect', () => l.pairs.length === 2 && s.status(added.routeId).status.state === 'ready');
    offA();
    const seenByA = a.length;
    await waitFor('the session to be reopened', () => l.opensAndCloses(sessionId)[1]?.includes('open'));
    await s.submitPrompt(key, { text: 'after the drop' });
    await waitFor('the turn to reach the window still watching', () => JSON.stringify(b.at(-1)!.session.messages).includes('after the drop'));
    expect(a.length).toBe(seenByA);
    expect(l.opensAndCloses(sessionId)).toEqual([['open'], ['open']]);

    offB();
    await waitFor('the close', () => l.opensAndCloses(sessionId)[1]?.includes('close'));
    expect(l.opensAndCloses(sessionId)).toEqual([['open'], ['open', 'close']]);
    // A second call for a watcher that already left changes nothing.
    offB();
    expect(l.opensAndCloses(sessionId)).toEqual([['open'], ['open', 'close']]);
  });

  it('sends nothing to a window destroyed while its open was in flight, and closes the session', async () => {
    const { l, s, key, sessionId } = await connected();
    const shown: HostSessionSnapshot[] = [];
    const off = s.watch(key, '3:gone', (snapshot) => shown.push(snapshot));
    off();
    await waitFor('the open and close to reach the host', () => l.opensAndCloses(sessionId)[0]?.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shown).toEqual([]);
    expect(l.opensAndCloses(sessionId)).toEqual([['open', 'close']]);
    // A later window gets it fresh.
    const next: HostSessionSnapshot[] = [];
    s.watch(key, '4:next', (snapshot) => next.push(snapshot));
    await waitFor('the next window', () => next.at(-1)?.host.cached === false);
  });

  it('ends a connect attempt in flight on shutdown, and refuses work after it', async () => {
    const root = scratch();
    const l = await lab();
    const hostList = createMemoryHostList();
    const s = service(root, l, hostList);
    const release = l.holdConnects();
    const adding = s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    await waitFor('the connect attempt', () => s.list()[0]?.status.state === 'connecting');
    await s.shutdown();
    expect(l.aborted).toHaveLength(1);
    const added = await adding;
    // Adding did not wait for the connection: it was saved and connecting when the service shut down.
    expect(added.error).toBeUndefined();
    expect(added.projectId).toBeNull();
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(l.pairs).toHaveLength(0);
    expect(() => s.watch('host:x:y', '5:a', () => {})).toThrow(/quitting/);
    await expect(s.listSessions(added.routeId)).rejects.toThrow(/quitting/);
    // The record stays for the next launch.
    expect(hostList.list()).toHaveLength(1);
  });

  it('refuses a prompt it could not save without sending it, and keeps working once writes succeed', async () => {
    const root = scratch();
    const l = await lab();
    const hostList = createMemoryHostList();
    let failWrites = false;
    const s = service(root, l, hostList, {
      openStore: (dir, onReport) => createFileHostClientStore(dir, { onReport, fs: { renameSync: (from, to) => { if (failWrites && String(to).endsWith('client.json')) throw new Error('ENOSPC: no space left on device'); renameSync(from, to); } } }),
    });
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    const created = await s.createSession(added.routeId, { provider: 'claude-code' });
    const shown: HostSessionSnapshot[] = [];
    s.watch(created.sessionKey, '6:a', (snapshot) => shown.push(snapshot));
    failWrites = true;
    const refused = await s.submitPrompt(created.sessionKey, { text: 'not saved', promptId: 'p-unsaved' });
    expect(refused).toMatchObject({ ok: false, id: 'p-unsaved', state: 'notSaved', message: expect.stringContaining('ENOSPC') });
    expect(s.outbox(added.routeId)).toEqual([]);
    expect(s.logs.some((line) => line.startsWith('remote-hosts:store-error'))).toBe(true);
    failWrites = false;
    await expect(s.submitPrompt(created.sessionKey, { text: 'saved' })).resolves.toMatchObject({ ok: true });
    await waitFor('the saved prompt to run', () => l.turns.length === 1);
    expect(l.turns.map((turn) => turn.prompt)).toEqual(['saved']);
    await waitFor('the window to see it', () => JSON.stringify(shown.at(-1)?.session.messages ?? []).includes('done: saved'));
  });

  it('reports a prompt that is saved but whose send could not be recorded as queued, and runs it once on the next connection', async () => {
    const root = scratch();
    const l = await lab();
    const hostList = createMemoryHostList();
    // Fail the nth client.json replacement from when it is armed.
    let failAt = 0;
    let replacements = 0;
    const s = service(root, l, hostList, {
      openStore: (dir, onReport) => createFileHostClientStore(dir, { onReport, fs: { ...FAST_FS, renameSync: (from, to) => { if (String(to).endsWith('client.json') && failAt > 0 && ++replacements === failAt) throw new Error('EIO: i/o error'); renameSync(from, to); } } }),
    });
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    const created = await s.createSession(added.routeId, { provider: 'claude-code' });
    // The entry's first write lands; the write recording its send does not.
    failAt = 2;
    const outcome = await s.submitPrompt(created.sessionKey, { text: 'queued once', promptId: 'p-queued' });
    expect(outcome).toMatchObject({ ok: false, id: 'p-queued', state: 'queued', message: expect.stringMatching(/was saved on this computer, but it was not sent then\./) });
    expect((outcome as { message: string }).message).not.toMatch(/keeps trying|at the latest|your decision/);
    expect(s.outbox(added.routeId)).toEqual([expect.objectContaining({ id: 'p-queued', state: 'pending' })]);
    expect(l.turns).toEqual([]);
    // The next connection sends it, once; a desktop restart after that sends nothing more.
    l.dropConnection();
    await waitFor('the queued prompt to run', () => l.turns.length === 1);
    await waitFor('the outbox to empty', () => s.outbox(added.routeId).length === 0);
    await s.shutdown();
    const next = service(root, l, hostList);
    next.startAtLaunch();
    await waitFor('a status read after the restart', () => next.status(added.routeId));
    expect(l.turns.map((turn) => turn.prompt)).toEqual(['queued once']);
  });

  it('reports a prompt whose save could not be confirmed as unverified, never as not saved, and sends nothing', async () => {
    const root = scratch();
    const l = await lab();
    const hostList = createMemoryHostList();
    // The rename lands but reports failure, and reading client.json back right after fails.
    let fail = false;
    let readBackFails = false;
    const s = service(root, l, hostList, {
      openStore: (dir, onReport) => createFileHostClientStore(dir, {
        onReport,
        fs: {
          ...FAST_FS,
          renameSync: (from, to) => { renameSync(from, to); if (fail && String(to).endsWith('client.json')) { fail = false; readBackFails = true; throw new Error('EIO: i/o error, rename'); } },
          readFileSync: ((file: string, ...rest: unknown[]) => {
            if (readBackFails && String(file).endsWith('client.json')) { readBackFails = false; throw new Error('EIO: i/o error, read'); }
            return (readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
          }) as typeof readFileSync,
        },
      }),
    });
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    const created = await s.createSession(added.routeId, { provider: 'claude-code' });
    fail = true;
    const outcome = await s.submitPrompt(created.sessionKey, { text: 'maybe saved', promptId: 'p-unknown' });
    expect(outcome).toMatchObject({ ok: false, id: 'p-unknown', state: 'unverified', message: expect.stringMatching(/Could not confirm whether/) });
    // Nothing was sent for it on this call; the saved entry goes out on a later connection.
    expect(l.turns).toEqual([]);
  });

  it('N9: shows the outbox as unknown, never empty, while a save could not be confirmed and the file cannot be read', async () => {
    const root = scratch();
    const l = await lab();
    const hostList = createMemoryHostList();
    let fail = false;
    let unreadable = false;
    const s = service(root, l, hostList, {
      openStore: (dir, onReport) => createFileHostClientStore(dir, {
        onReport,
        fs: {
          ...FAST_FS,
          renameSync: (from, to) => { renameSync(from, to); if (fail && String(to).endsWith('client.json')) { fail = false; unreadable = true; throw new Error('EIO: i/o error, rename'); } },
          readFileSync: ((file: string, ...rest: unknown[]) => {
            if (unreadable && String(file).endsWith('client.json')) throw new Error('EIO: i/o error, read');
            return (readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
          }) as typeof readFileSync,
        },
      }),
    });
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    const created = await s.createSession(added.routeId, { provider: 'claude-code' });
    const snapshots: HostSessionSnapshot[] = [];
    s.watch(created.sessionKey, 'n9', (snapshot) => snapshots.push(snapshot as HostSessionSnapshot));
    fail = true;
    const outcome = await s.submitPrompt(created.sessionKey, { text: 'typed: maybe saved', promptId: 'p-unknown' });
    expect(outcome).toMatchObject({ ok: false, id: 'p-unknown', state: 'unverified' });
    // The person checks the outbox, as the message says: unknown, not an empty list.
    expect(() => s.outbox(added.routeId)).toThrow(expect.objectContaining({ code: 'storeUnavailable' }));
    expect(s.status(added.routeId)).toMatchObject({ outbox: null, outboxError: expect.stringContaining('i/o error') });
    const unknownSnapshot = await waitFor('a snapshot with the outbox unknown', () => snapshots.find((snap) => snap.host.outbox === null));
    expect(unknownSnapshot.host.outboxError).toEqual(expect.stringContaining('i/o error'));
    // Readable again: the saved entry is there.
    unreadable = false;
    expect(s.outbox(added.routeId)).toEqual([expect.objectContaining({ id: 'p-unknown', state: 'pending' })]);
    expect(s.status(added.routeId).outbox).toBe(1);
  });

  it('serves a host whose binding could not be saved from its live connection', async () => {
    const root = scratch();
    const l = await lab();
    const hostList = createMemoryHostList();
    // The first client.json write is the binding; it fails.
    let failBinding = true;
    const s = service(root, l, hostList, {
      openStore: (dir, onReport) => createFileHostClientStore(dir, { onReport, fs: { ...FAST_FS, renameSync: (from, to) => { if (failBinding && String(to).endsWith('client.json')) { failBinding = false; throw new Error('EIO: i/o error'); } renameSync(from, to); } } }),
    });
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    const created = await s.createSession(added.routeId, { provider: 'claude-code' });
    await expect(s.submitPrompt(created.sessionKey, { text: 'bound live' })).resolves.toMatchObject({ ok: true });
    await waitFor('the prompt to run', () => l.turns.length === 1);
  });

  it('removes a host whose cached tail cannot be flushed on close', async () => {
    const root = scratch();
    const l = await lab();
    const hostList = createMemoryHostList();
    let failRanges = false;
    const s = service(root, l, hostList, {
      openStore: (dir, onReport) => createFileHostClientStore(dir, {
        onReport,
        fs: { ...FAST_FS, mkdirSync: ((target: string, options?: unknown) => { if (failRanges && String(target).endsWith('ranges')) throw Object.assign(new Error('EIO: i/o error, mkdir'), { code: 'EIO' }); return (mkdirSync as (...args: unknown[]) => unknown)(target, options); }) as typeof mkdirSync },
      }),
    });
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    const created = await s.createSession(added.routeId, { provider: 'claude-code' });
    const shown: HostSessionSnapshot[] = [];
    const off = s.watch(created.sessionKey, '9:a', (snapshot) => shown.push(snapshot));
    // A page is cached and not yet flushed (the flush waits a second).
    await waitFor('a page', () => shown.at(-1)?.host.cached === false);
    off();
    failRanges = true;
    await expect(s.remove(added.routeId)).resolves.toMatchObject({ removed: true });
    expect(hostList.list()).toEqual([]);
    expect(() => s.status(added.routeId)).toThrow(/not configured/);
  });

  it('shows a host whose saved state another service holds as unavailable, without connecting', async () => {
    const { root, l, hostList, added } = await connected();
    const other = service(root, l, hostList);
    expect(() => other.outbox(added.routeId)).toThrow(/Another Nimbalyst/);
    expect(other.status(added.routeId).status).toMatchObject({ state: 'storeUnavailable' });
    expect(l.pairs).toHaveLength(1);
  });

  it('with no host configured, starting at launch creates nothing and connects nothing', async () => {
    const root = join(scratch(), 'remote-hosts');
    const l = await lab();
    const s = service(root, l, createMemoryHostList());
    s.startAtLaunch();
    expect(existsSync(root)).toBe(false);
    expect(l.pairs).toHaveLength(0);
    // Nor does a host with nothing unsent.
    const hosts = createMemoryHostList([{ routeId: 'rh_00000000-0000-4000-8000-000000000000', label: 'lab', sshAlias: 'lab-mac', remoteFolder: l.projectDir, createdAt: 1 }]);
    service(root, l, hosts).startAtLaunch();
    expect(existsSync(root)).toBe(false);
    expect(l.pairs).toHaveLength(0);
  });
});

describe('removing a host', () => {
  it('a removal whose store close throws publishes the stopped route it leaves, says why it is stopped, and can be tried again', async () => {
    const root = scratch();
    const l = await lab();
    const hostList = createMemoryHostList();
    const shown: Array<{ routeId: string; status: { state: string; after?: string }; retryActs: boolean }> = [];
    let closeThrows = true;
    const s = service(root, l, hostList, {
      broadcastStatus: (view) => shown.push(view as never),
      openStore: (dir, onReport) => {
        const store = createFileHostClientStore(dir, { fs: FAST_FS, onReport });
        const close = store.close.bind(store);
        store.close = () => { close(); if (closeThrows) throw new Error('EIO: i/o error, close'); };
        return store;
      },
    });
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    await waitFor('registered', () => s.status(added.routeId).projectId);
    expect(shown.at(-1)!.status.state).toBe('ready');
    await expect(s.remove(added.routeId)).rejects.toThrow(/EIO/);
    expect(shown.at(-1)).toMatchObject({ routeId: added.routeId, status: { state: 'stopped', after: 'removalFailed' }, retryActs: true });
    // Connecting again is an ordinary connection; stopping for another reason is not a failed removal.
    s.retry(added.routeId);
    await waitFor('ready again', () => s.status(added.routeId).status.state === 'ready');
    closeThrows = false;
    const said = shown.length;
    await expect(s.remove(added.routeId)).resolves.toMatchObject({ removed: true });
    // A removed route is not described again.
    expect(shown.slice(said)).toEqual([]);
  });

  it('drops its record and cached tails, and keeps client.json while it holds an unsent prompt', async () => {
    const root = scratch();
    const l = await lab();
    const hostList = createMemoryHostList();
    const s = service(root, l, hostList);
    const kept = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    const created = await s.createSession(kept.routeId, { provider: 'claude-code' });
    const shown: HostSessionSnapshot[] = [];
    const off = s.watch(created.sessionKey, '8:a', (snapshot) => shown.push(snapshot));
    await waitFor('a page', () => shown.at(-1)?.host.cached === false);
    off();
    // An unsent prompt: the connection is down and the next one is held.
    l.holdConnects();
    l.dropConnection();
    await waitFor('the drop', () => s.status(kept.routeId).status.state === 'connecting');
    void s.submitPrompt(created.sessionKey, { text: 'keep me', promptId: 'p-keep' });
    await waitFor('the outbox entry', () => s.outbox(kept.routeId).length === 1);
    const hostDir = join(root, kept.routeId, 'unbound');
    await expect(s.remove(kept.routeId)).resolves.toEqual({ removed: true, keptUnconfirmed: 1, keptRecovered: 0 });
    expect(hostList.list()).toEqual([]);
    expect(existsSync(join(hostDir, 'ranges'))).toBe(false);
    expect(readFileSync(join(hostDir, 'client.json'), 'utf8')).toContain('keep me');
    expect(() => s.status(kept.routeId)).toThrow(/not configured/);
  });

  it('tells every window when a host is added and when it is removed (live check, 2026-12-22)', async () => {
    const root = scratch();
    const l = await lab();
    const statuses: Array<{ routeId: string }> = [];
    const removed: Array<{ routeId: string }> = [];
    const s = service(root, l, createMemoryHostList(), {
      broadcastStatus: (view) => statuses.push(view),
      broadcastRemoved: (routeId: string) => removed.push({ routeId }),
    } as Partial<HostConnectionsDeps>);
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    expect(statuses.some((v) => v.routeId === added.routeId)).toBe(true);
    await waitFor('the host id', () => s.status(added.routeId).hostId !== null);
    await s.remove(added.routeId);
    // The route is all a window needs: every session key it owns names it.
    expect(removed).toEqual([{ routeId: added.routeId }]);
    // Nothing describes the removed host afterwards.
    const after = statuses.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(statuses.slice(after).filter((v) => v.routeId === added.routeId)).toEqual([]);
  });

  it('removes the whole route directory when nothing is unsent', async () => {
    const root = scratch();
    const l = await lab();
    const s = service(root, l, createMemoryHostList());
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    expect(existsSync(join(root, added.routeId))).toBe(true);
    await expect(s.remove(added.routeId)).resolves.toEqual({ removed: true, keptUnconfirmed: 0, keptRecovered: 0 });
    expect(existsSync(join(root, added.routeId))).toBe(false);
  });
});

/**
 * `remove()` through the service, in the durability table's terms: for each
 * directory a crash or damage can leave, and for a fault at each file system
 * call the removal makes, nothing the person typed is deleted (it is in a
 * kept `client.json` or in a copy a report named, and that report was logged
 * before anything was deleted), and the directory goes only when nothing the
 * person typed is in it.
 */
describe('removing a host, by directory condition and fault', () => {
  const OLD_TEXT = 'typed: the old prompt';
  const NEW_TEXT = 'typed: the new prompt';
  const binding = { hostId: 'host-1', hostName: 'lab', epoch: 'm:1', bootId: 'boot-1', protocol: 1 };
  const typed = (id: string, text: string): OutboxEntry => ({ id, op: 'submitPrompt', request: { type: 'submitPrompt', sessionId: 's1', promptId: id, text } as OutboxEntry['request'], sentOnBootId: null, sends: 0, state: 'pending', createdAt: 1 });
  const clientFile = (outbox: unknown) => JSON.stringify({ format: 1, binding, outbox, sessions: null });

  const CONDITIONS: Record<string, { setup(hostDir: string): void; typedKept: boolean }> = {
    'nothing typed': {
      setup: (hostDir) => { const s = createFileHostClientStore(hostDir, { fs: FAST_FS }); s.update((st) => ({ next: { ...st, binding }, result: undefined })); s.close(); },
      typedKept: false,
    },
    'an unsent prompt': {
      setup: (hostDir) => { const s = createFileHostClientStore(hostDir, { fs: FAST_FS }); s.update((st) => ({ next: { binding, outbox: [...st.outbox, typed('old-1', OLD_TEXT)] }, result: undefined })); s.close(); },
      typedKept: true,
    },
    'an interrupted write with an empty outbox': {
      setup: (hostDir) => {
        const s = createFileHostClientStore(hostDir, { fs: FAST_FS });
        s.update((st) => ({ next: { ...st, binding }, result: undefined }));
        s.close();
        writeFileSync(join(hostDir, 'client.json.tmp-999-1'), clientFile([typed('new-1', NEW_TEXT)]));
      },
      typedKept: true,
    },
    'an unparsable client.json': {
      setup: (hostDir) => { mkdirSync(hostDir, { recursive: true }); writeFileSync(join(hostDir, 'client.json'), clientFile([typed('old-1', OLD_TEXT)]).slice(0, -12)); },
      typedKept: true,
    },
    'a client.json with a wrong envelope': {
      setup: (hostDir) => { mkdirSync(hostDir, { recursive: true }); writeFileSync(join(hostDir, 'client.json'), JSON.stringify({ format: 1, binding, outbox: { 'new-1': typed('new-1', NEW_TEXT) }, sessions: null })); },
      typedKept: true,
    },
    'a client.json with one invalid entry': {
      setup: (hostDir) => { mkdirSync(hostDir, { recursive: true }); writeFileSync(join(hostDir, 'client.json'), clientFile([{ id: 'bad', op: 'mystery', request: { text: NEW_TEXT } }])); },
      typedKept: true,
    },
  };

  function setupRoute(root: string, condition: string): { hostList: ReturnType<typeof createMemoryHostList>; routeId: string; hostDir: string } {
    const hostList = createMemoryHostList();
    const routeId = 'rh_00000000-0000-4000-8000-000000000001';
    hostList.put({ routeId, label: 'lab', sshAlias: 'lab-mac', remoteFolder: '/work', createdAt: 1 });
    mkdirSync(join(root, routeId), { recursive: true });
    writeFileSync(join(root, routeId, 'route.json'), JSON.stringify({ current: 'unbound' }));
    const hostDir = join(root, routeId, 'unbound');
    CONDITIONS[condition].setup(hostDir);
    return { hostList, routeId, hostDir };
  }

  const neverConnect: HostConnectionsDeps['connectFor'] = () => () => new Promise(() => {});

  async function removeCell(condition: string, fault?: FaultSpec): Promise<string[]> {
    const problems: string[] = [];
    const root = scratch();
    const { hostList, routeId, hostDir } = setupRoute(root, condition);
    const required = textsOnDisk(root, [OLD_TEXT, NEW_TEXT]);
    const shim = faultFs(fault);
    const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
    const s = createHostConnections({
      root, hostList, connectFor: neverConnect, client: { name: 't', version: '0', instanceId: 't' },
      log: (event, data) => logs.push({ event, data: (data ?? {}) as Record<string, unknown> }), broadcastStatus: () => {},
      storeOptions: { fs: shim.fs },
    });
    cleanups.push(() => s.shutdown());
    let removed = false;
    try { await s.remove(routeId); removed = true; } catch { /* checked below */ }
    if (fault && !shim.hit) problems.push('the fault was never reached');
    const reports = logs.filter((l) => l.event === 'remote-hosts:store-report').map((l) => l.data as unknown as FileStoreReport);
    const removedAt = logs.findIndex((l) => l.event === 'remote-hosts:removed');
    const lastReport = logs.map((l) => l.event).lastIndexOf('remote-hosts:store-report');
    if (removedAt >= 0 && lastReport > removedAt) problems.push('a report was logged after the removal');
    if (removed && hostList.list().length !== 0) problems.push('returned, but the host is still configured');
    if (!removed && !shim.dead && hostList.list().length !== 1) problems.push('failed, but the host is no longer configured');
    // Nothing typed is lost. After a removal that returned: it is in a kept
    // client.json or in a copy a report named. After one that failed or died:
    // it is still on disk (where it was, or kept), for the next attempt.
    if (removed && !shim.dead) {
      const lost = lostTexts(hostDir, required, reports);
      if (lost.length > 0) problems.push(`lost what the person typed: ${lost.join(', ')}`);
    } else {
      const still = textsOnDisk(root, required);
      const gone = [...required].filter((text) => !still.has(text));
      if (gone.length > 0) problems.push(`a failed removal deleted what the person typed: ${gone.join(', ')}`);
    }
    const left = existsSync(hostDir);
    if (removed && !shim.dead && CONDITIONS[condition].typedKept && !left) problems.push('deleted a directory that held what the person typed');
    if (removed && !shim.dead && !CONDITIONS[condition].typedKept && existsSync(join(root, routeId))) problems.push('left a route directory that held nothing the person typed');
    // A later removal (or open) still finds whatever is left, and loses nothing.
    if (left) {
      const again = createHostConnections({ root, hostList: hostList.list().length ? hostList : (() => { const h = createMemoryHostList(); h.put({ routeId, label: 'lab', sshAlias: 'lab-mac', remoteFolder: '/work', createdAt: 1 }); return h; })(), connectFor: neverConnect, client: { name: 't', version: '0', instanceId: 't' }, log: (event, data) => logs.push({ event, data: (data ?? {}) as Record<string, unknown> }), broadcastStatus: () => {}, storeOptions: { fs: FAST_FS } });
      cleanups.push(() => again.shutdown());
      try { await again.remove(routeId); } catch (error) { problems.push(`a second removal failed: ${(error as Error).message}`); }
      const allReports = logs.filter((l) => l.event === 'remote-hosts:store-report').map((l) => l.data as unknown as FileStoreReport);
      const lostAgain = lostTexts(hostDir, required, allReports);
      if (lostAgain.length > 0) problems.push(`a second removal lost: ${lostAgain.join(', ')}`);
    }
    return problems;
  }

  const summary = (cells: Array<[string, string[]]>) => cells.filter(([, p]) => p.length > 0).map(([name, p]) => `${name}:\n    ${p.join('\n    ')}`).join('\n');

  it('keeps what the person typed and reports it before deleting anything, for every directory condition', async () => {
    const cells: Array<[string, string[]]> = [];
    for (const condition of Object.keys(CONDITIONS)) cells.push([condition, await removeCell(condition)]);
    expect(summary(cells)).toBe('');
  });

  it('keeps it when the removal fails or dies at any one of its file system calls', async () => {
    const cells: Array<[string, string[]]> = [];
    for (const condition of ['an unsent prompt', 'an interrupted write with an empty outbox', 'an unparsable client.json', 'nothing typed']) {
      // How many calls a removal makes here, then a fault at each.
      const probeRoot = scratch();
      const probe = setupRoute(probeRoot, condition);
      const counting = faultFs();
      const s = createHostConnections({ root: probeRoot, hostList: probe.hostList, connectFor: neverConnect, client: { name: 't', version: '0', instanceId: 't' }, log: () => {}, broadcastStatus: () => {}, storeOptions: { fs: counting.fs } });
      await s.remove(probe.routeId);
      for (let at = 1; at <= counting.calls.length; at++) {
        for (const kind of ['throw', 'dieAfter'] as const) cells.push([`${condition} / ${kind} at call ${at} (${counting.calls[at - 1].op} ${counting.calls[at - 1].path?.split('/').slice(-2).join('/') ?? ''})`, await removeCell(condition, { at, kind })]);
      }
    }
    expect(cells.length).toBeGreaterThan(20);
    expect(summary(cells)).toBe('');
  });
});

describe('snapshots', () => {
  /** A host scripted frame by frame, one per connection, over the production memory pipe. */
  function scriptedHosts(respond: (frame: Record<string, any>, send: (frame: unknown) => void, connection: number) => void) {
    const pipes: HostPipe[] = [];
    const connect = async () => {
      const pair = createMemoryPipePair();
      const n = pipes.length + 1;
      pipes.push(pair.host);
      pair.host.onFrame((frame) => {
        const f = frame as Record<string, any>;
        const send = (out: unknown) => pair.host.send(out as never);
        if (f.type === 'hello') {
          send({ type: 'reply', reqId: f.reqId, ok: true, result: { protocol: 1, host: { hostId: 'host-s', name: 'lab', version: '0', bootId: 'boot-1', platform: 'test' }, epoch: 'm:e1', capabilities: [], decisionKinds: [], limits: { maxFrameBytes: 655360, maxOpenSessions: 8, maxPageMessages: 100, maxPageBytes: 524288 } } });
          return;
        }
        if (f.type === 'registerProject') { send({ type: 'reply', reqId: f.reqId, ok: true, result: { projectId: 'prj_s', created: true } }); return; }
        respond(f, send, n);
      });
      return pair.client;
    };
    return { pipes, connect };
  }
  const row = (seq: number, text: string) => ({ seq, createdAt: 1_000 + seq, source: 'claude-code', direction: 'input', content: JSON.stringify({ prompt: text }), hidden: false });
  const page = (reqId: string, rows: ReturnType<typeof row>[], reset: boolean, more: { hasOlder?: boolean; hasNewer?: boolean } = {}) => ({ type: 'page', reqId, sessionId: 's1', epoch: 'm:e1', messages: rows, oldestSeq: rows[0].seq, newestSeq: rows.at(-1)!.seq, prevSeq: 0, hasOlder: false, hasNewer: false, headSeq: rows.at(-1)!.seq, reset, ...more });

  it('starts the projection over when the host replaces the range in the same epoch, so no old row survives and none is skipped', async () => {
    const root = scratch();
    const hostList = createMemoryHostList([{ routeId: 'rh_00000000-0000-4000-8000-000000000002', label: 'lab', sshAlias: 'lab-mac', remoteFolder: '/work', projectId: 'prj_s', createdAt: 1 }]);
    const hosts = scriptedHosts((f, send, n) => {
      if (f.type !== 'open') return;
      // First connection: rows 5 and 6. Second: the host reset the session's history in the same epoch.
      if (n === 1) send(page(f.reqId, [row(5, 'old five'), row(6, 'old six')], false));
      else send(page(f.reqId, [row(6, 'new six'), row(7, 'seven'), row(8, 'eight')], true));
    });
    const s = createHostConnections({ root, hostList, connectFor: () => hosts.connect, client: { name: 't', version: '0', instanceId: 't' }, log: () => {}, broadcastStatus: () => {}, snapshotDelayMs: 0, storeOptions: { fs: FAST_FS } });
    cleanups.push(() => s.shutdown());
    s.retry('rh_00000000-0000-4000-8000-000000000002');
    await waitFor('ready', () => s.status('rh_00000000-0000-4000-8000-000000000002').status.state === 'ready');
    const shown: HostSessionSnapshot[] = [];
    s.watch('host:rh_00000000-0000-4000-8000-000000000002:s1', '5:a', (snapshot) => shown.push(snapshot));
    const texts = (snapshot: HostSessionSnapshot | undefined) => JSON.stringify(snapshot?.session.messages ?? []);
    await waitFor('the first page', () => texts(shown.at(-1)).includes('old six'));
    hosts.pipes[0].close({ code: 'closed' } as never);
    await waitFor('the reset page', () => texts(shown.at(-1)).includes('eight'));
    const last = shown.at(-1)!;
    // The raw rows are not sent to windows; the projected messages are what a window shows.
    expect('rows' in last.host).toBe(false);
    expect(last.session.messages).toHaveLength(3);
    expect(texts(last)).toContain('new six');
    expect(texts(last)).not.toContain('old five');
    expect(texts(last)).not.toContain('old six');
  });

  it('reads a session the cached list does not hold yet with its rows\' own provider, so a new Codex session shows its reply (shapes from a real host, 2026-12-22)', async () => {
    const root = scratch();
    const routeId = 'rh_00000000-0000-4000-8000-000000000012';
    const hostList = createMemoryHostList([{ routeId, label: 'lab', sshAlias: 'lab-mac', remoteFolder: '/work', projectId: 'prj_s', createdAt: 1 }]);
    // The shapes a Codex app-server turn left on a real host: the prompt, its echo, then the reply.
    const item = (seq: number, body: Record<string, unknown>) => ({ seq, createdAt: 1_000 + seq, source: 'openai-codex', direction: 'output', content: JSON.stringify({ method: 'item/completed', params: { item: body, threadId: 't1', turnId: 'u1' } }), metadata: { eventType: 'item/completed', codexProvider: true, transport: 'app-server' }, hidden: false });
    const codexRows = [
      { seq: 9, createdAt: 1_009, source: 'openai-codex', direction: 'input', content: 'say codex ready', metadata: { mode: 'agent', promptId: 'request:r1' }, hidden: false },
      item(10, { type: 'userMessage', id: 'i1', content: [{ type: 'text', text: 'say codex ready', text_elements: [] }] }),
      item(11, { type: 'agentMessage', id: 'msg_1', text: 'codex ready', phase: 'final_answer' }),
    ];
    // The session was just created: no session list has been fetched, so the store cannot name its provider.
    const hosts = scriptedHosts((f, send) => { if (f.type === 'open') send(page(f.reqId, codexRows as never, false)); });
    const s = createHostConnections({ root, hostList, connectFor: () => hosts.connect, client: { name: 't', version: '0', instanceId: 't' }, log: () => {}, broadcastStatus: () => {}, snapshotDelayMs: 0, storeOptions: { fs: FAST_FS } });
    cleanups.push(() => s.shutdown());
    s.retry(routeId);
    await waitFor('ready', () => s.status(routeId).status.state === 'ready');
    const shown: HostSessionSnapshot[] = [];
    s.watch(`host:${routeId}:s1`, '12:a', (snapshot) => shown.push(snapshot));
    await waitFor('the page', () => (shown.at(-1)?.session.messages.length ?? 0) > 0);
    const last = shown.at(-1)!;
    expect(last.session.messages.map((m) => [m.type, m.text])).toEqual([['user_message', 'say codex ready'], ['assistant_message', 'codex ready']]);
    expect(last.session.provider).toBe('openai-codex');
  });

  const sessionState = (decisions: Array<{ decisionId: string; kind: string }>, rev = 1) => ({
    type: 'sessionState',
    state: { sessionId: 's1', epoch: 'm:e1', bootId: 'boot-1', rev, status: decisions.length ? 'waiting' : 'idle', turn: null, queue: [], queueTotal: 0, lastTurn: null, headSeq: 0,
      decisions: decisions.map((d) => ({ decisionId: d.decisionId, kind: d.kind, title: 'Color', promptId: 'p1', state: 'open', openedAt: 1, bodyBytes: 10, renderable: true, declineAvailable: true })) },
  });
  const QUESTION = { questions: [{ header: 'Color', question: 'Red or blue?', options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }], multiSelect: false }] };
  const questionRow = (seq: number) => ({ seq, createdAt: 1_000 + seq, source: 'claude-code', direction: 'output', content: JSON.stringify({ type: 'nimbalyst_tool_use', id: 'toolu_q', name: 'AskUserQuestion', input: QUESTION }), metadata: { decisionId: 'toolu_q', kind: 'askUserQuestion' }, hidden: false });
  const olderPage = (reqId: string, rows: ReturnType<typeof row>[], hasOlder: boolean) => ({ type: 'page', reqId, sessionId: 's1', epoch: 'm:e1', messages: rows, oldestSeq: rows[0]?.seq ?? 0, newestSeq: rows.at(-1)?.seq ?? 0, prevSeq: 0, hasOlder, hasNewer: true, headSeq: 12, reset: false });

  /** One route over scripted hosts, on a clock the test advances: a timer of 0 ms runs by itself, any longer one only when `advance` reaches it. */
  function clocked(routeId: string, hosts: ReturnType<typeof scriptedHosts>, extra: Partial<HostConnectionsDeps> = {}) {
    const root = scratch();
    let at = 1_000_000;
    let ids = 0;
    const timers = new Map<number, { due: number; cb: () => void }>();
    const hostList = createMemoryHostList([{ routeId, label: 'lab', sshAlias: 'lab-mac', remoteFolder: '/work', projectId: 'prj_s', createdAt: 1 }]);
    const broadcasts: Array<{ routeId: string; titles: string[] }> = [];
    const s = createHostConnections({
      root, hostList, connectFor: () => hosts.connect, client: { name: 't', version: '0', instanceId: 't' }, log: () => {}, broadcastStatus: () => {}, snapshotDelayMs: 0, storeOptions: { fs: FAST_FS },
      now: () => at,
      setTimer: (cb, ms) => { if (ms <= 0) return setTimeout(cb, 0); timers.set(++ids, { due: at + ms, cb }); return ids; },
      clearTimer: (handle) => { if (typeof handle === 'number') timers.delete(handle); else clearTimeout(handle as ReturnType<typeof setTimeout>); },
      broadcastSessions: (id, sessions) => broadcasts.push({ routeId: id, titles: sessions.map((x) => x.title) }),
      ...extra,
    });
    cleanups.push(() => s.shutdown());
    return {
      s, root, broadcasts, timers,
      advance: (ms: number) => { at += ms; for (const [id, t] of [...timers]) if (t.due <= at && timers.delete(id)) t.cb(); },
    };
  }
  const summary = (over: Record<string, unknown> = {}) => ({ sessionId: 's1', projectId: 'prj_s', title: 'Fix the build', provider: 'claude-code', model: 'claude-code:opus', createdAt: 1, updatedAt: 2, status: 'idle', openDecisions: 0, queued: 0, ...over });
  const statusFrame = (rev: number, status: string) => ({ type: 'sessionState', state: { ...sessionState([], rev).state, status } });
  /** Time for something that should not happen to happen; what should happen is waited for with `waitFor`. */
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 30));

  it('does not certify a view until its catch-up has ended: between two pages nothing the host said reads as current', async () => {
    const routeId = 'rh_00000000-0000-4000-8000-000000000021';
    let last: (() => void) | null = null;
    const hosts = scriptedHosts((f, send) => {
      if (f.type === 'open') {
        send(page(f.reqId, [row(5, 'five')], false, { hasNewer: true }));
        send(sessionState([]));
      }
      if (f.type === 'pull') last = () => send(page(f.reqId, [row(6, 'six')], false));
    });
    const { s } = clocked(routeId, hosts);
    s.retry(routeId);
    await waitFor('ready', () => s.status(routeId).status.state === 'ready');
    const shown: HostSessionSnapshot[] = [];
    s.watch(`host:${routeId}:s1`, '21:a', (snapshot) => shown.push(snapshot));
    await waitFor('the first page and the pull for the next', () => last && JSON.stringify(shown.at(-1)?.session.messages ?? []).includes('five'));
    await quiet();
    expect(shown.at(-1)!.host).toMatchObject({ state: null, cached: true });
    last!();
    await waitFor('the last page', () => JSON.stringify(shown.at(-1)!.session.messages).includes('six'));
    expect(shown.at(-1)!.host).toMatchObject({ cached: false, state: { status: 'idle' } });
    expect(shown.filter((x) => x.host.state).every((x) => JSON.stringify(x.session.messages).includes('six'))).toBe(true);
  });

  it('says there is nothing older when the page a session opened on said so', async () => {
    const routeId = 'rh_00000000-0000-4000-8000-000000000022';
    const hosts = scriptedHosts((f, send) => { if (f.type === 'open') { send(page(f.reqId, [row(1, 'one')], false)); send(sessionState([])); } });
    const { s } = clocked(routeId, hosts);
    s.retry(routeId);
    await waitFor('ready', () => s.status(routeId).status.state === 'ready');
    const shown: HostSessionSnapshot[] = [];
    s.watch(`host:${routeId}:s1`, '22:a', (snapshot) => shown.push(snapshot));
    const open = await waitFor('the page', () => shown.find((x) => x.host.state));
    expect(open.host.older).toEqual({ loaded: 0, oldestSeq: 1, hasOlder: false, limitReached: false });
  });

  it('a watched session that stops running leads to one list fetch and one broadcast, and the open view takes the title and model the list brought', async () => {
    const routeId = 'rh_00000000-0000-4000-8000-000000000023';
    let lists = 0;
    let push: ((frame: unknown) => void) | null = null;
    let title = 'New conversation';
    const hosts = scriptedHosts((f, send) => {
      if (f.type === 'open') { push = send; send(page(f.reqId, [row(1, 'one')], false)); send(statusFrame(1, 'running')); }
      if (f.type === 'listSessions') { lists++; send({ type: 'reply', reqId: f.reqId, ok: true, result: { sessions: [summary({ title })] } }); }
    });
    const { s, broadcasts, timers, advance } = clocked(routeId, hosts);
    s.retry(routeId);
    await waitFor('ready', () => s.status(routeId).status.state === 'ready');
    s.showList(routeId, 'w1');
    const shown: HostSessionSnapshot[] = [];
    s.watch(`host:${routeId}:s1`, '23:a', (snapshot) => shown.push(snapshot));
    // Opening a session the saved list does not hold asks once; its header stops being a placeholder with nobody touching anything.
    await waitFor('the title from the first fetch', () => shown.at(-1)?.session.title === 'New conversation' && shown.at(-1)?.session.model === 'claude-code:opus');
    advance(10_000);
    // The 30 second timer alone: it is armed again only once no fetch is out, waiting or due.
    await waitFor('the fetches of the opening to end', () => broadcasts.length === lists && timers.size === 1);
    const [before, told] = [lists, broadcasts.length];
    title = 'Fix the build';
    push!(statusFrame(2, 'idle'));
    await waitFor('the broadcast', () => broadcasts.length > told);
    await waitFor('the new title in the open view', () => shown.at(-1)!.session.title === 'Fix the build');
    advance(5_000);
    await quiet();
    expect(lists - before).toBe(1);
    expect(broadcasts.slice(told)).toEqual([{ routeId, titles: ['Fix the build'] }]);
    // A burst of changes is one fetch now and at most one more once two seconds have passed.
    const burst = lists;
    for (let rev = 3; rev < 9; rev++) {
      push!(statusFrame(rev, rev % 2 ? 'running' : 'idle'));
      await waitFor(`state ${rev} in the view`, () => shown.at(-1)!.host.state?.rev === rev);
    }
    // The one that waits for the two seconds, beside the 30 second one.
    await waitFor('the first fetch, and the next one due', () => lists - burst === 1 && timers.size === 2);
    advance(2_000);
    await waitFor('the second', () => lists - burst === 2);
    advance(2_000);
    await quiet();
    expect(lists - burst).toBe(2);
  });

  it('a list request that was waiting when its route was removed ends, and leaves no record of the route\'s list', async () => {
    const routeId = 'rh_00000000-0000-4000-8000-000000000026';
    let asked = 0;
    const hosts = scriptedHosts((f) => { if (f.type === 'listSessions') asked++; });
    const { s } = clocked(routeId, hosts);
    s.retry(routeId);
    await waitFor('ready', () => s.status(routeId).status.state === 'ready');
    const out = s.listSessions(routeId);
    await waitFor('the first request', () => asked === 1);
    const waits = s.listSessions(routeId);
    await quiet();
    const removed = s.remove(routeId);
    // What main keeps per route is in maps keyed by its id; a list record is the one with `watchers`.
    const records: unknown[] = [];
    const set = Map.prototype.set;
    const spy = vi.spyOn(Map.prototype, 'set').mockImplementation(function (this: Map<unknown, unknown>, key, value) {
      if (key === routeId && value && typeof value === 'object' && 'watchers' in value) records.push(value);
      return set.call(this, key, value);
    });
    try {
      await removed;
      await Promise.allSettled([out, waits]);
      await quiet();
    } finally { spy.mockRestore(); }
    expect(records).toEqual([]);
    expect(asked).toBe(1);
  });

  it('fetches a shown list every 30 seconds, never two at once, and stops with the last group, the connection or the route', async () => {
    const routeId = 'rh_00000000-0000-4000-8000-000000000024';
    let lists = 0;
    let hold: Array<() => void> | null = null;
    const hosts = scriptedHosts((f, send) => {
      if (f.type !== 'listSessions') return;
      lists++;
      const reply = () => send({ type: 'reply', reqId: f.reqId, ok: true, result: { sessions: [summary()] } });
      if (hold) hold.push(reply); else reply();
    });
    const { s, broadcasts, timers, advance } = clocked(routeId, hosts);
    s.retry(routeId);
    await waitFor('ready', () => s.status(routeId).status.state === 'ready');
    // Nothing shows the route: no fetch and no timer.
    advance(120_000);
    await quiet();
    expect([lists, timers.size]).toEqual([0, 0]);
    s.showList(routeId, 'w1');
    s.showList(routeId, 'w2');
    advance(30_000);
    await waitFor('the first', () => broadcasts.length === 1);
    advance(29_000);
    await quiet();
    expect(lists).toBe(1);
    // The next one's reply is held: no other starts while it is out, however long that is.
    hold = [];
    advance(1_000);
    await waitFor('the second', () => lists === 2);
    advance(120_000);
    await quiet();
    expect(lists).toBe(2);
    for (const reply of hold.splice(0)) reply();
    hold = null;
    await waitFor('its reply', () => broadcasts.length === 2);
    // One group closing leaves the other's; the last one closing leaves nothing.
    s.hideList(routeId, 'w1');
    expect(timers.size).toBe(1);
    s.hideList(routeId, 'w2');
    expect(timers.size).toBe(0);
    // A dropped connection leaves none either, and the route's removal ends it for good.
    s.showList(routeId, 'w1');
    expect(timers.size).toBe(1);
    await s.remove(routeId);
    expect(timers.size).toBe(0);
    expect(lists).toBe(2);
  });

  it('a list asked for while main\'s own fetch is out waits for it and then asks again: every asker gets a list newer than its request, and nothing goes back to the older one', async () => {
    const routeId = 'rh_00000000-0000-4000-8000-000000000025';
    const held: Array<(title: string) => void> = [];
    const hosts = scriptedHosts((f, send) => {
      if (f.type === 'listSessions') held.push((title) => send({ type: 'reply', reqId: f.reqId, ok: true, result: { sessions: [summary({ title })] } }));
    });
    const { s, root, broadcasts, advance } = clocked(routeId, hosts);
    const saved = () => (JSON.parse(readFileSync(join(root, routeId, 'unbound', 'client.json'), 'utf8')) as { sessions: { sessions: Array<{ title: string }> } | null }).sessions?.sessions[0].title;
    s.retry(routeId);
    await waitFor('ready', () => s.status(routeId).status.state === 'ready');
    s.showList(routeId, 'w1');
    advance(30_000);
    await waitFor('main\'s own fetch', () => held.length === 1);
    // The refresh button here, and another window's first request.
    const asked = [s.listSessions(routeId), s.listSessions(routeId)];
    await quiet();
    held.slice(1).forEach((reply) => reply('new'));
    await quiet();
    expect(held).toHaveLength(1);
    held[0]('old');
    await waitFor('the one that waited', () => held.length === 2);
    held[1]('new');
    for (const reply of await Promise.all(asked)) expect(reply).toMatchObject({ cached: false, sessions: [{ title: 'new' }] });
    expect(broadcasts.map((b) => b.titles[0])).toEqual(['old', 'new']);
    expect(saved()).toBe('new');
    expect(held).toHaveLength(2);
    // Asked with none out: at once, and every window learns it.
    const alone = s.listSessions(routeId);
    await waitFor('its fetch', () => held.length === 3);
    held[2]('newest');
    await expect(alone).resolves.toMatchObject({ cached: false, sessions: [{ title: 'newest' }] });
    expect(broadcasts.at(-1)!.titles).toEqual(['newest']);
  });

  it('pairs a question card with its open decision, and loads older rows into the view until its bound', async () => {
    const root = scratch();
    const routeId = 'rh_00000000-0000-4000-8000-000000000004';
    const hostList = createMemoryHostList([{ routeId, label: 'lab', sshAlias: 'lab-mac', remoteFolder: '/work', projectId: 'prj_s', createdAt: 1 }]);
    const hosts = scriptedHosts((f, send) => {
      if (f.type === 'open') {
        send(page(f.reqId, [row(10, 'ask me'), questionRow(12)], false, { hasOlder: true }));
        send(sessionState([{ decisionId: 'toolu_q', kind: 'askUserQuestion' }]));
      }
      if (f.type === 'pull' && f.direction === 'older') {
        if (f.cursor === 10) send(olderPage(f.reqId, [row(6, 'old six'), row(8, 'old eight')], true));
        else send(olderPage(f.reqId, [row(2, 'old two'), row(4, 'old four')], false));
      }
    });
    const s = createHostConnections({ root, hostList, connectFor: () => hosts.connect, client: { name: 't', version: '0', instanceId: 't' }, log: () => {}, broadcastStatus: () => {}, snapshotDelayMs: 0, storeOptions: { fs: FAST_FS }, viewBounds: { maxRows: 5, maxBytes: 1_000_000 } });
    cleanups.push(() => s.shutdown());
    s.retry(routeId);
    await waitFor('ready', () => s.status(routeId).status.state === 'ready');
    const shown: HostSessionSnapshot[] = [];
    s.watch(`host:${routeId}:s1`, '6:a', (snapshot) => shown.push(snapshot));
    const first = await waitFor('the open question', () => shown.find((x) => x.host.decisionCards.length > 0 && x.host.state));
    expect(first.host.decisionCards).toEqual([{ toolCallId: 'toolu_q', kind: 'askUserQuestion', provenance: { kind: 'paired', decisionId: 'toolu_q', rowSeq: 12, raisedRowHeld: true }, decisionState: 'open', closedBy: null, callEnded: false }]);
    // An answer from a card the window did not draw paired with this decision, or from another epoch, is not sent.
    await expect(s.answerDecision(`host:${routeId}:s1`, { decisionId: 'toolu_q', answer: { type: 'decline' }, card: { toolCallId: 'toolu_other', epoch: 'm:e1' } })).resolves.toMatchObject({ outcome: 'notThisCard' });
    await expect(s.answerDecision(`host:${routeId}:s1`, { decisionId: 'toolu_q', answer: { type: 'decline' }, card: { toolCallId: 'toolu_q', epoch: 'm:e0' } })).resolves.toMatchObject({ outcome: 'notThisCard' });
    await expect(s.answerDecision(`host:${routeId}:s1`, { decisionId: 'toolu_x', answer: { type: 'decline' }, card: { toolCallId: 'toolu_q', epoch: 'm:e1' } })).resolves.toMatchObject({ outcome: 'notThisCard' });
    expect(s.outbox(routeId)).toEqual([]);
    expect(first.host.label).toBe('lab');
    expect(first.host.older).toEqual({ loaded: 0, oldestSeq: 10, hasOlder: true, limitReached: false });

    const loaded = await s.loadOlder(`host:${routeId}:s1`, 10);
    expect(loaded).toMatchObject({ added: 2, limitReached: false, hasOlder: true });
    const withOlder = await waitFor('the older rows', () => shown.find((x) => x.host.older.loaded === 2));
    expect(withOlder.host.older).toEqual({ loaded: 2, oldestSeq: 6, hasOlder: true, limitReached: false });
    expect(withOlder.session.messages.filter((m) => m.type === 'user_message').map((m) => m.text)).toEqual(['old six', 'old eight', 'ask me']);
    expect(withOlder.host.decisionCards).toHaveLength(1);

    // Four held; two more would pass the bound of five, so nothing is added.
    expect(await s.loadOlder(`host:${routeId}:s1`, 6)).toMatchObject({ added: 0, limitReached: true });
    const full = await waitFor('the bound', () => shown.find((x) => x.host.older.limitReached));
    expect(full.host.older.loaded).toBe(2);
    // A page that does not join what is shown is not added.
    expect(await s.loadOlder(`host:${routeId}:s1`, 10)).toMatchObject({ added: 0 });
  });

  it('shows a prompt waiting while its reply is out, then remembers it as resolved', async () => {
    const root = scratch();
    const routeId = 'rh_00000000-0000-4000-8000-000000000005';
    const hostList = createMemoryHostList([{ routeId, label: 'lab', sshAlias: 'lab-mac', remoteFolder: '/work', projectId: 'prj_s', createdAt: 1 }]);
    let reply: (() => void) | null = null;
    const hosts = scriptedHosts((f, send) => {
      if (f.type === 'open') send(page(f.reqId, [row(1, 'one')], false));
      if (f.type === 'submitPrompt') reply = () => send({ type: 'reply', reqId: f.reqId, ok: true, result: { promptId: f.promptId, status: 'queued', duplicate: false } });
    });
    const s = createHostConnections({ root, hostList, connectFor: () => hosts.connect, client: { name: 't', version: '0', instanceId: 't' }, log: () => {}, broadcastStatus: () => {}, snapshotDelayMs: 0, storeOptions: { fs: FAST_FS } });
    cleanups.push(() => s.shutdown());
    s.retry(routeId);
    await waitFor('ready', () => s.status(routeId).status.state === 'ready');
    const shown: HostSessionSnapshot[] = [];
    s.watch(`host:${routeId}:s1`, '7:a', (snapshot) => shown.push(snapshot));
    await waitFor('the first page', () => shown.length > 0);
    const sent = s.submitPrompt(`host:${routeId}:s1`, { text: 'two', promptId: 'p-two' });
    const waiting = await waitFor('the waiting prompt', () => shown.find((x) => x.host.outbox?.some((e) => e.id === 'p-two')));
    expect(waiting.host.outbox).toEqual([expect.objectContaining({ id: 'p-two', op: 'submitPrompt', state: 'pending', sessionId: 's1' })]);
    expect(waiting.host.resolvedIds).toEqual([]);
    await waitFor('the send', () => reply !== null);
    reply!();
    await expect(sent).resolves.toMatchObject({ ok: true, id: 'p-two' });
    const after = await waitFor('the resolved prompt', () => shown.find((x) => x.host.resolvedIds.includes('p-two')));
    expect(after.host.outbox).toEqual([]);
  });

  it('names an answer entry\'s decision and whether the client is sending it, publishes settling while the state read after an outcome is out, and shows Send again pending while its reply is out', async () => {
    const root = scratch();
    const routeId = 'rh_00000000-0000-4000-8000-000000000007';
    const hostList = createMemoryHostList([{ routeId, label: 'lab', sshAlias: 'lab-mac', remoteFolder: '/work', projectId: 'prj_s', createdAt: 1 }]);
    const held = new Map<string, () => void>();
    const reads: Array<() => void> = [];
    let refuseNext = true;
    let rev = 1;
    const hosts = scriptedHosts((f, send) => {
      if (f.type === 'open') {
        send(page(f.reqId, [row(10, 'ask me'), questionRow(12)], false));
        send(sessionState([{ decisionId: 'toolu_q', kind: 'askUserQuestion' }]));
      }
      // Each read is held until the test releases it; the host still lists the question open.
      if (f.type === 'getSessionState') reads.push(() => send({ type: 'reply', reqId: f.reqId, ok: true, result: sessionState([{ decisionId: 'toolu_q', kind: 'askUserQuestion' }], ++rev).state }));
      if (f.type !== 'answerDecision') return;
      if (f.answerId === 'ans-2' && refuseNext) {
        refuseNext = false;
        send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'providerNotSignedIn', message: 'Claude is not signed in.', retry: 'afterState' } });
        return;
      }
      held.set(f.answerId, () => send({ type: 'reply', reqId: f.reqId, ok: true, result: { outcome: 'applied', state: 'answered', decisionId: f.decisionId, answerId: f.answerId } }));
    });
    const s = createHostConnections({ root, hostList, connectFor: () => hosts.connect, client: { name: 't', version: '0', instanceId: 't' }, log: () => {}, broadcastStatus: () => {}, snapshotDelayMs: 0, storeOptions: { fs: FAST_FS } });
    cleanups.push(() => s.shutdown());
    s.retry(routeId);
    await waitFor('ready', () => s.status(routeId).status.state === 'ready');
    const shown: HostSessionSnapshot[] = [];
    s.watch(`host:${routeId}:s1`, '9:a', (snapshot) => shown.push(snapshot));
    await waitFor('the open question', () => shown.find((x) => x.host.decisionCards.length > 0 && x.host.state));

    const first = s.answerDecision(`host:${routeId}:s1`, { decisionId: 'toolu_q', answerId: 'ans-1', answer: { type: 'answer', value: { answers: { q: 'Yes' } } }, card: { toolCallId: 'toolu_q', epoch: 'm:e1' } });
    const waiting = await waitFor('the waiting answer', () => shown.find((x) => x.host.outbox?.some((e) => e.id === 'ans-1')));
    // Asked of the client: it is sending it, and its send record is on disk.
    expect(waiting.host.outbox).toEqual([expect.objectContaining({ id: 'ans-1', op: 'answerDecision', state: 'pending', decisionId: 'toolu_q', active: true, wasSent: true })]);
    expect(waiting.host.settling).toEqual([]);
    await waitFor('the answer sent', () => held.has('ans-1'));
    held.get('ans-1')!();
    const reply = await first;
    expect(reply).toMatchObject({ outcome: 'applied' });
    // The publication that follows the reply is numbered after it, and carries main's settling record while its read is out.
    const settling = await waitFor('settling published', () => shown.find((x) => x.host.settling.length === 1));
    expect(settling.host.settling).toEqual([{ decisionId: 'toolu_q', kind: 'answerSent' }]);
    expect(settling.host.pubSeq).toBeGreaterThan(reply.afterPubSeq);
    expect(settling.host.resolvedIds).toEqual(['ans-1']);
    expect(reads).toHaveLength(1);
    const stateBefore = settling.host.state!.rev;
    reads.shift()!();
    // The read's state and the record's removal land in one publication.
    const settled = await waitFor('settled', () => shown.find((x) => x.host.settling.length === 0 && x.host.state!.rev > stateBefore));
    expect(settled.host.state!.rev).toBeGreaterThan(stateBefore);
    expect(shown.some((x) => x.host.settling.length === 1 && x.host.state!.rev > stateBefore)).toBe(false);

    // Refused until the cause is fixed: the entry waits for Send again, and no read is asked for it.
    await expect(s.answerDecision(`host:${routeId}:s1`, { decisionId: 'toolu_q', answerId: 'ans-2', answer: { type: 'decline' } })).resolves.toMatchObject({ outcome: 'refused' });
    await waitFor('the refused entry', () => shown.find((x) => x.host.outbox?.some((e) => e.id === 'ans-2' && e.state === 'refused')));
    expect(reads).toHaveLength(0);
    const before = shown.length;
    const again = s.sendAgain(routeId, 'ans-2');
    // Pending again while the reply is out, before anything resolves it.
    const pending = await waitFor('Send again shown pending', () => shown.slice(before).find((x) => x.host.outbox?.some((e) => e.id === 'ans-2' && e.state === 'pending')));
    expect(pending.host.outbox?.find((e) => e.id === 'ans-2')).toMatchObject({ decisionId: 'toolu_q', active: true });
    await waitFor('the second send', () => held.has('ans-2'));
    held.get('ans-2')!();
    const sent = await again;
    expect(sent).toMatchObject({ ok: true, result: expect.objectContaining({ outcome: 'applied', answerId: 'ans-2' }) });
    expect(typeof sent.afterPubSeq).toBe('number');
    await waitFor('settling for Send again', () => shown.find((x) => x.host.settling.length === 1 && x.host.pubSeq > sent.afterPubSeq!));
    reads.shift()!();
    await waitFor('settled again', () => shown.at(-1)!.host.settling.length === 0);
    expect(shown.at(-1)!.host.resolvedIds).toEqual(['ans-1', 'ans-2']);
  });

  it('a settling record carries no host text: a 600 KiB reason appears nowhere in what is published', async () => {
    const root = scratch();
    const routeId = 'rh_00000000-0000-4000-8000-000000000009';
    const hostList = createMemoryHostList([{ routeId, label: 'lab', sshAlias: 'lab-mac', remoteFolder: '/work', projectId: 'prj_s', createdAt: 1 }]);
    const reason = `HUGE-REASON-${'x'.repeat(600 * 1024)}`;
    let release: (() => void) | null = null;
    const hosts = scriptedHosts((f, send) => {
      if (f.type === 'open') {
        send(page(f.reqId, [row(10, 'ask me'), questionRow(12)], false));
        send(sessionState([{ decisionId: 'toolu_q', kind: 'askUserQuestion' }]));
      }
      if (f.type === 'getSessionState') release = () => send({ type: 'reply', reqId: f.reqId, ok: true, result: sessionState([], 2).state });
      if (f.type === 'answerDecision') send({ type: 'reply', reqId: f.reqId, ok: false, error: { code: 'decisionClosed', message: 'Closed.', retry: 'never', state: 'cancelled', reason } });
    });
    const s = createHostConnections({ root, hostList, connectFor: () => hosts.connect, client: { name: 't', version: '0', instanceId: 't' }, log: () => {}, broadcastStatus: () => {}, snapshotDelayMs: 0, storeOptions: { fs: FAST_FS } });
    cleanups.push(() => s.shutdown());
    s.retry(routeId);
    await waitFor('ready', () => s.status(routeId).status.state === 'ready');
    const shown: HostSessionSnapshot[] = [];
    s.watch(`host:${routeId}:s1`, '11:a', (snapshot) => shown.push(snapshot));
    await waitFor('the open question', () => shown.find((x) => x.host.decisionCards.length > 0 && x.host.state));
    await expect(s.answerDecision(`host:${routeId}:s1`, { decisionId: 'toolu_q', answerId: 'big-1', answer: { type: 'decline' }, card: { toolCallId: 'toolu_q', epoch: 'm:e1' } })).resolves.toMatchObject({ outcome: 'decisionClosed', state: 'cancelled' });
    const settling = await waitFor('the settling record', () => shown.find((x) => x.host.settling.length === 1));
    expect(settling.host.settling).toEqual([{ decisionId: 'toolu_q', kind: 'closed', closedState: 'cancelled' }]);
    const published = JSON.stringify(settling.host);
    expect(published).not.toContain('HUGE-REASON');
    expect(published.length).toBeLessThan(64 * 1024);
    release!();
    await waitFor('settled', () => shown.at(-1)!.host.settling.length === 0);
  });

  it('refreshView publishes a watched view again, and does nothing for a key nobody watches or a host that is not configured', async () => {
    const root = scratch();
    const routeId = 'rh_00000000-0000-4000-8000-000000000008';
    const hostList = createMemoryHostList([{ routeId, label: 'lab', sshAlias: 'lab-mac', remoteFolder: '/work', projectId: 'prj_s', createdAt: 1 }]);
    const frames: string[] = [];
    const hosts = scriptedHosts((f, send) => {
      frames.push(`${f.type}:${f.sessionId ?? ''}`);
      if (f.type === 'open') send(page(f.reqId, [row(1, 'one')], false));
    });
    const s = createHostConnections({ root, hostList, connectFor: () => hosts.connect, client: { name: 't', version: '0', instanceId: 't' }, log: () => {}, broadcastStatus: () => {}, snapshotDelayMs: 0, storeOptions: { fs: FAST_FS } });
    cleanups.push(() => s.shutdown());
    s.retry(routeId);
    await waitFor('ready', () => s.status(routeId).status.state === 'ready');
    const shown: HostSessionSnapshot[] = [];
    s.watch(`host:${routeId}:s1`, '10:a', (snapshot) => shown.push(snapshot));
    await waitFor('the first page', () => shown.length > 0);
    // Settled: nothing else is scheduled.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const before = shown.length;
    const framesBefore = frames.length;

    s.refreshView(`host:${routeId}:s1`);
    await waitFor('the refreshed publication', () => shown.length > before);

    const after = shown.length;
    expect(() => s.refreshView(`host:${routeId}:s2`)).not.toThrow();
    expect(() => s.refreshView('host:rh_no-such-route:s1')).not.toThrow();
    expect(() => s.refreshView('not a key')).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shown.length).toBe(after);
    // No session was opened for them on the host.
    expect(frames.slice(framesBefore)).toEqual([]);
  });

  it('keeps a resolved id for as long as its entry stays in the outbox (not listed: the client owes its removal), however many others resolve after it; the next save drops it', async () => {
    const root = scratch();
    const routeId = 'rh_00000000-0000-4000-8000-000000000006';
    const hostList = createMemoryHostList([{ routeId, label: 'lab', sshAlias: 'lab-mac', remoteFolder: '/work', projectId: 'prj_s', createdAt: 1 }]);
    let failWrites = false;
    const held: Array<() => void> = [];
    const hosts = scriptedHosts((f, send) => {
      if (f.type === 'open') send(page(f.reqId, [row(1, 'one')], false));
      if (f.type !== 'submitPrompt') return;
      const reply = () => send({ type: 'reply', reqId: f.reqId, ok: true, result: { promptId: f.promptId, status: 'queued', duplicate: false } });
      if (f.promptId.startsWith('p-stale')) held.push(reply);
      else reply();
    });
    const s = createHostConnections({
      root, hostList, connectFor: () => hosts.connect, client: { name: 't', version: '0', instanceId: 't' }, log: () => {}, broadcastStatus: () => {}, snapshotDelayMs: 0,
      resolvedIdsKept: 1,
      openStore: (dir, onReport) => createFileHostClientStore(dir, { onReport, fs: { ...FAST_FS, renameSync: (from, to) => { if (failWrites && String(to).endsWith('client.json')) throw new Error('ENOSPC: no space left on device'); renameSync(from, to); } } }),
    });
    cleanups.push(() => s.shutdown());
    s.retry(routeId);
    await waitFor('ready', () => s.status(routeId).status.state === 'ready');
    const shown: HostSessionSnapshot[] = [];
    s.watch(`host:${routeId}:s1`, '8:a', (snapshot) => shown.push(snapshot));
    await waitFor('the first page', () => shown.length > 0);
    const clientJson = () => readFileSync(join(root, readdirSync(root, { recursive: true }).map(String).find((p) => p.endsWith('client.json'))!), 'utf8');
    // Two saved, then both removals fail once the host has answered: resolved, and still in the outbox, past the bound of one.
    const stale = [s.submitPrompt(`host:${routeId}:s1`, { text: 'stale 1', promptId: 'p-stale-1' }), s.submitPrompt(`host:${routeId}:s1`, { text: 'stale 2', promptId: 'p-stale-2' })];
    await waitFor('the stale prompts sent', () => held.length === 2);
    failWrites = true;
    held.splice(0).forEach((reply) => reply());
    for (const p of stale) await expect(p).resolves.toMatchObject({ ok: true });
    const both = await waitFor('both stale entries resolved', () => shown.find((x) => x.host.resolvedIds.includes('p-stale-2')));
    failWrites = false;
    expect(both.host.resolvedIds).toEqual(['p-stale-1', 'p-stale-2']);
    // Still on disk, and neither listed nor counted: the client settled them and owes their removal.
    expect(clientJson()).toContain('p-stale-1');
    expect(s.outbox(routeId).map((e) => e.id)).toEqual([]);
    expect(s.status(routeId).outbox).toBe(0);
    // The next save drops both leftovers; then they are bounded like any other id.
    await s.submitPrompt(`host:${routeId}:s1`, { text: 'a', promptId: 'p-a' });
    expect(clientJson()).not.toContain('p-stale');
    const last = await waitFor('p-a resolved', () => shown.find((x) => x.host.resolvedIds.includes('p-a')));
    expect(last.host.outbox?.map((e) => e.id)).toEqual([]);
    expect(last.host.resolvedIds).toEqual(['p-a']);
  });

  it('gives nothing to the watchers after one that shut the service down during a publication', async () => {
    const root = scratch();
    const hostList = createMemoryHostList([{ routeId: 'rh_00000000-0000-4000-8000-000000000003', label: 'lab', sshAlias: 'lab-mac', remoteFolder: '/work', projectId: 'prj_s', createdAt: 1 }]);
    const hosts = scriptedHosts((f, send) => { if (f.type === 'open') send(page(f.reqId, [row(1, 'one')], false)); });
    const s = createHostConnections({ root, hostList, connectFor: () => hosts.connect, client: { name: 't', version: '0', instanceId: 't' }, log: () => {}, broadcastStatus: () => {}, snapshotDelayMs: 0, storeOptions: { fs: FAST_FS } });
    cleanups.push(() => s.shutdown());
    s.retry('rh_00000000-0000-4000-8000-000000000003');
    await waitFor('ready', () => s.status('rh_00000000-0000-4000-8000-000000000003').status.state === 'ready');
    const order: string[] = [];
    let quit: Promise<void> | null = null;
    s.watch('host:rh_00000000-0000-4000-8000-000000000003:s1', '5:first', () => { order.push('first'); quit ??= s.shutdown(); });
    s.watch('host:rh_00000000-0000-4000-8000-000000000003:s1', '5:second', () => { order.push('second'); });
    await waitFor('the first watcher', () => order.length > 0);
    await quit;
    expect(order).toEqual(['first']);
  });
});

// ---------------------------------------------------------------------------
// Setting up a host: the settings page's operations
// ---------------------------------------------------------------------------

describe('setting up a host', () => {
  /** A connect function that fails like an ssh that cannot reach the machine, until healed; then the lab answers. */
  function flakyRoute(l: LocalHostLab) {
    let healthy = false;
    let connects = 0;
    return {
      connects: () => connects,
      heal: () => { healthy = true; },
      connect: (signal?: AbortSignal) => {
        connects += 1;
        if (!healthy) return Promise.reject(new HostRouteError({ code: 'cannotConnect', message: 'Could not connect to lab-mac.', action: 'Check that the machine is on and reachable from this network. Nimbalyst keeps trying.', transient: true }));
        return l.connect(signal);
      },
    };
  }

  it('refuses what cannot work with main\'s reason and the field it is about, and saves nothing', async () => {
    const root = scratch();
    const l = await lab();
    const hostList = createMemoryHostList();
    const s = service(root, l, hostList, { validateAlias: (alias) => { if (alias.startsWith('-')) throw new Error('A host name cannot start with "-".'); } });
    const cases: Array<[Parameters<HostConnections['add']>[0], string, RegExp]> = [
      [{ sshAlias: '', remoteFolder: '/srv/app' }, 'sshAlias', /SSH destination/],
      [{ sshAlias: '-oProxyCommand=x', remoteFolder: '/srv/app' }, 'sshAlias', /cannot start/],
      [{ sshAlias: 'devbox', remoteFolder: '' }, 'remoteFolder', /folder/],
      [{ sshAlias: 'devbox', remoteFolder: 'srv/app' }, 'remoteFolder', /full path/],
      [{ sshAlias: 'devbox', remoteFolder: '/srv/app', remoteCommandText: '"/opt/node bin' }, 'remoteCommand', /unclosed/],
      [{ sshAlias: 'devbox', remoteFolder: '/srv/app', remoteStateDir: 'state\ndir' }, 'remoteStateDir', /control character/],
      [{ label: 'a\tb', sshAlias: 'devbox', remoteFolder: '/srv/app' }, 'label', /control character/],
    ];
    for (const [input, field, message] of cases) {
      await expect(s.add(input)).rejects.toMatchObject({ code: 'invalidInput', field, message: expect.stringMatching(message) });
    }
    expect(hostList.list()).toEqual([]);
    expect(existsSync(root) ? readdirSync(root) : []).toEqual([]);
    // What the form sends for the stand-in: an absolute program and script as one line.
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir, remoteCommandText: ' /opt/node   "/opt/my tools/nimbalyst-node.js" ', remoteStateDir: '~/.nimbalyst-node' });
    expect(hostList.list()[0]).toMatchObject({ routeId: added.routeId, label: 'lab-mac', remoteCommand: ['/opt/node', '/opt/my tools/nimbalyst-node.js'], remoteStateDir: '~/.nimbalyst-node' });
  });

  it('the validator refuses only what could never work or the plan names, never rewrites a value, and the typed command agrees with the word list', () => {
    const base = { sshAlias: 'devbox', remoteFolder: '/srv/app' };
    const value = (input: Parameters<typeof checkAddHostInput>[0]) => { const c = checkAddHostInput(input); if (!c.ok) throw new Error(`${c.field}: ${c.message}`); return c.value; };
    // What worked before stays accepted, as given.
    expect(value({ ...base, remoteCommand: ['wrapper', '', 'argument'] }).remoteCommand).toEqual(['wrapper', '', 'argument']);
    expect(value({ ...base, remoteCommand: Array.from({ length: 40 }, (_, i) => `w${i}`) }).remoteCommand).toHaveLength(40);
    expect(value({ ...base, remoteCommand: ['x'.repeat(5_000)] }).remoteCommand).toEqual(['x'.repeat(5_000)]);
    // A relative state directory works: the bridge resolves it against its remote working directory.
    expect(value({ ...base, remoteStateDir: 'state' }).remoteStateDir).toBe('state');
    expect(value({ ...base, remoteFolder: '/srv/my app ' }).remoteFolder).toBe('/srv/my app ');
    // No name length cap, typed or defaulted (a long name is cut off where it is shown).
    expect(value({ ...base, label: 'h'.repeat(500) }).label).toHaveLength(500);
    expect(value({ sshAlias: 'h'.repeat(255), remoteFolder: '/srv/app' })).toEqual({ sshAlias: 'h'.repeat(255), remoteFolder: '/srv/app' });
    // The typed form and the word list agree on everything both can express: each word written out with quotes.
    const typed = (words: string[]) => words.map((w) => (w === '' ? "''" : [...w].map((c) => (c === "'" ? `"'"` : `'${c}'`)).join(''))).join(' ');
    const lists: string[][] = [['a'], ['a', '', 'b'], [''], ['/opt/my tools/x', '--flag=1'], ["it's"], ['a"b', "c'd\"e"], Array.from({ length: 40 }, (_, i) => `w${i}`), ['x'.repeat(5_000)], ['bad\u0001word'], ['tab\there']];
    for (const words of lists) {
      const asList = checkAddHostInput({ ...base, remoteCommand: words });
      const asText = checkAddHostInput({ ...base, remoteCommandText: typed(words) });
      expect(asText, JSON.stringify(words)).toEqual(asList);
    }
  });

  it('a host whose saved state cannot be opened when added still gets its card, and main publishes and throws the cause only (the card adds what to do)', async () => {
    const root = scratch();
    const l = await lab();
    const shown: Array<{ routeId: string; status: { state: string; message?: string } }> = [];
    let locked = true;
    const s = service(root, l, createMemoryHostList(), {
      broadcastStatus: (view) => shown.push(view as never),
      openStore: (dir, onReport) => { if (locked) throw new HostStoreLockedError(dir, 'open'); return createFileHostClientStore(dir, { fs: FAST_FS, onReport }); },
    });
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    expect(added.error).toBeDefined();
    // Every window learns the saved host, so it has a card with Retry and Remove.
    expect(shown.some((v) => v.routeId === added.routeId && v.status.state === 'storeUnavailable')).toBe(true);
    const card = s.status(added.routeId);
    expect(card).toMatchObject({ status: { state: 'storeUnavailable' }, retryActs: true });
    expect((card.status as { message: string }).message).toBe('Another Nimbalyst window or process is using this host\'s saved state.');
    // What Retry throws is the cause, without an instruction that may be stale by the time it is read.
    expect(() => s.retry(added.routeId)).toThrow(/^Another Nimbalyst window or process is using this host's saved state\.$/);
    locked = false;
    s.retry(added.routeId);
    await waitFor('ready', () => s.status(added.routeId).status.state === 'ready');
  });

  it('a removal refused because the saved state is in use says the cause only, and the host stays for another try', async () => {
    const root = scratch();
    const l = await lab();
    const hostList = createMemoryHostList();
    const s = service(root, l, hostList);
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    await waitFor('ready', () => s.status(added.routeId).status.state === 'ready');
    await s.shutdown();
    const again = service(root, l, hostList);
    // Something else in this process holds the host's directory.
    const holder = createFileHostClientStore(join(root, added.routeId, 'unbound'), { fs: FAST_FS });
    cleanups.push(() => holder.close());
    await expect(again.remove(added.routeId)).rejects.toThrow(/^Another Nimbalyst window or process is using this host's saved state\.$/);
    expect(hostList.list().map((r) => r.routeId)).toEqual([added.routeId]);
    holder.close();
    await expect(again.remove(added.routeId)).resolves.toMatchObject({ removed: true });
  });

  it('returns as soon as the host is saved and connecting, then shows a folder the host refused, and Retry opens it once it exists', async () => {
    const root = scratch();
    const l = await lab();
    const hostList = createMemoryHostList();
    const statuses: Array<{ routeId: string; status: { state: string }; projectId: string | null; projectError?: string }> = [];
    const s = service(root, l, hostList, { broadcastStatus: (view) => statuses.push(view as never) });
    const release = l.holdConnects();
    const missing = join(l.directory, 'not-yet');
    const added = await s.add({ label: 'lab', sshAlias: 'lab-mac', remoteFolder: missing });
    // Saved, and started (its first attempt is the next step) while the connection is still held.
    expect(['idle', 'connecting']).toContain(added.status.state);
    expect(hostList.list()).toHaveLength(1);
    release();
    const refused = await waitFor('the folder refusal', () => statuses.find((v) => v.routeId === added.routeId && v.status.state === 'ready' && v.projectError));
    expect(refused.projectError).toMatch(/not-yet|director/i);
    expect(s.status(added.routeId)).toMatchObject({ status: { state: 'ready' }, projectId: null, projectError: refused.projectError });
    mkdirSync(missing);
    s.retry(added.routeId);
    await waitFor('the folder to be registered', () => s.status(added.routeId).projectId !== null);
    expect(s.status(added.routeId).projectError).toBeUndefined();
  });

  it('Retry while the route waits out a reconnect delay connects now (live check, 2026-12-21)', async () => {
    const root = scratch();
    const l = await lab();
    const route = flakyRoute(l);
    const s = service(root, l, createMemoryHostList(), { connectFor: () => route.connect });
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    // Two failed attempts: the third waits at least a second.
    await waitFor('the second failure', () => route.connects() === 2 && (s.status(added.routeId).status as { waiting?: boolean }).waiting === true, 4_000);
    const view = s.status(added.routeId);
    expect(view.status).toMatchObject({ state: 'connecting', waiting: true, lastFailure: { code: 'cannotConnect' } });
    route.heal();
    const asked = Date.now();
    s.retry(added.routeId);
    await waitFor('ready', () => s.status(added.routeId).status.state === 'ready', 4_000);
    expect(Date.now() - asked).toBeLessThan(900);
    expect(route.connects()).toBe(3);
  });

  it('wakes every route when the network comes back: a waiting route connects now, and nothing listens after shutdown', async () => {
    const root = scratch();
    const l = await lab();
    const route = flakyRoute(l);
    const listeners = new Set<() => void>();
    const s = service(root, l, createMemoryHostList(), {
      connectFor: () => route.connect,
      onNetworkAvailable: (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
    } as Partial<HostConnectionsDeps>);
    expect(listeners.size).toBe(1);
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    await waitFor('the second failure', () => route.connects() === 2 && (s.status(added.routeId).status as { waiting?: boolean }).waiting === true, 4_000);
    route.heal();
    const asked = Date.now();
    for (const cb of listeners) cb();
    await waitFor('ready', () => s.status(added.routeId).status.state === 'ready', 4_000);
    expect(Date.now() - asked).toBeLessThan(900);
    expect(s.logs.some((line) => line.startsWith('remote-hosts:network-available'))).toBe(true);
    await s.shutdown();
    expect(listeners.size).toBe(0);
  });

  it('after setup, connects with the new command from any state, keeps what windows watch, and stores nothing else', async () => {
    const root = scratch();
    const l = await lab();
    const hostList = createMemoryHostList();
    const launcher = '/home/me/.nimbalyst-node/bin/nimbalyst-node';
    const commands: Array<string[] | undefined> = [];
    let tooOld = false;
    const views: Array<{ installed?: unknown }> = [];
    const s = service(root, l, hostList, {
      broadcastStatus: (view) => { views.push(view); },
      // As `createSshConnect` does, the connect function keeps the command it was made with.
      connectFor: (record) => (signal) => {
        commands.push(record.remoteCommand);
        if (tooOld) return Promise.reject(new HostRouteError({ code: 'bridgeUnsupported', message: 'Too old.', action: 'Update it.', transient: false, incompatible: 'updateHost' }));
        if (record.remoteCommand?.[0] !== launcher) return Promise.reject(new HostRouteError({ code: 'commandNotFound', message: 'No command.', action: 'Install it.', transient: false }));
        return l.connect(signal);
      },
    });
    const added = await s.add({ label: 'lab', sshAlias: 'lab-mac', remoteFolder: l.projectDir, remoteCommandText: '/opt/typed' });
    await waitFor('the missing command', () => s.status(added.routeId).status.state === 'unreachable');
    expect(s.status(added.routeId)).not.toHaveProperty('installed');

    s.setInstall(added.routeId, { command: [launcher], installed: { version: '0.1.0', at: 7 }, rebuild: true });
    await waitFor('ready and registered', () => s.status(added.routeId).status.state === 'ready' && s.status(added.routeId).projectId);
    expect(commands).toEqual([['/opt/typed'], [launcher]]);
    const { projectId, ...record } = hostList.list()[0];
    expect(record).toEqual({ routeId: added.routeId, label: 'lab', sshAlias: 'lab-mac', remoteFolder: l.projectDir, remoteCommand: [launcher], installed: { version: '0.1.0', at: 7 }, createdAt: expect.any(Number) });
    expect(views.at(-1)).toMatchObject({ installed: { version: '0.1.0' } });

    // A watched session, then a host found too old: that client is finished for good, and an update brings a new one.
    const created = await s.createSession(added.routeId, { provider: 'claude-code' });
    const shown: HostSessionSnapshot[] = [];
    const unwatch = s.watch(created.sessionKey, 'w:1', (snapshot) => shown.push(snapshot));
    await waitFor('the session', () => shown.at(-1)?.host.state);
    tooOld = true;
    l.dropConnection();
    await waitFor('too old', () => s.status(added.routeId).status.state === 'incompatible');
    s.retry(added.routeId);
    expect(s.status(added.routeId).status.state).toBe('incompatible');
    tooOld = false;
    // An update keeps the command and still connects anew.
    s.setInstall(added.routeId, { installed: { version: '0.2.0', at: 8 }, rebuild: true });
    expect(s.records()).toMatchObject([{ remoteCommand: [launcher], installed: { version: '0.2.0' } }]);
    await waitFor('ready again', () => s.status(added.routeId).status.state === 'ready');
    await s.submitPrompt(created.sessionKey, { text: 'after the update' });
    await waitFor('the turn in the same window', () => JSON.stringify(shown.at(-1)!.session.messages).includes('done: after the update'));
    // The last watcher closes the session on the connection it is open on now.
    unwatch();
    await waitFor('the close', () => l.opensAndCloses(created.sessionId).at(-1)?.join() === 'open,close');

    // Taking the note back changes neither the command nor the connection.
    const attempts = commands.length;
    s.setInstall(added.routeId, { installed: null });
    expect(hostList.list()[0]).not.toHaveProperty('installed');
    expect(hostList.list()[0]).toMatchObject({ remoteCommand: [launcher], projectId });
    expect(s.status(added.routeId).status.state).toBe('ready');
    expect(commands).toHaveLength(attempts);
  });

  it('a replaced host, once confirmed, ends the old views, keeps the old host\'s unsent prompt on disk unsent, and starts fresh on the new host', async () => {
    const root = scratch();
    const first = await lab();
    const second = await lab();
    let current = first;
    let down = false;
    const hostList = createMemoryHostList();
    const replaced: string[] = [];
    const s = service(root, first, hostList, {
      connectFor: () => (signal?: AbortSignal) => (down
        ? Promise.reject(new HostRouteError({ code: 'cannotConnect', message: 'Could not connect to lab-mac.', action: 'Nimbalyst keeps trying.', transient: true }))
        : current.connect(signal)),
      broadcastHostReplaced: (routeId: string) => replaced.push(routeId),
    } as Partial<HostConnectionsDeps>);
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: first.projectDir });
    const created = await s.createSession(added.routeId, { provider: 'claude-code' });
    const firstHostId = s.status(added.routeId).hostId;
    const firstProject = hostList.list()[0].projectId;
    const shown: HostSessionSnapshot[] = [];
    let closed = 0;
    s.watch(created.sessionKey, '9:a', (snapshot) => shown.push(snapshot), () => { closed += 1; });
    await waitFor('a page', () => shown.at(-1)?.host.cached === false);
    // Confirming is refused unless the route reaches a different host.
    await expect(s.confirmReplacedHost(added.routeId, 'host_any')).resolves.toMatchObject({ ok: false, reason: 'notReplaced' });
    // An unsent prompt for the first host, then the route reaches another one.
    down = true;
    first.dropConnection();
    await waitFor('the drop', () => s.status(added.routeId).status.state !== 'ready');
    void s.submitPrompt(created.sessionKey, { text: 'only for the first host', promptId: 'p-old' });
    await waitFor('the outbox entry', () => s.outbox(added.routeId).length === 1);
    // Saved and pending: the client sends it by itself once connected.
    expect(s.status(added.routeId)).toMatchObject({ outbox: 1, outboxPending: 1, earlierHostsUnsent: false });
    await waitFor('a reconnect wait', () => (s.status(added.routeId).status as { waiting?: boolean }).waiting === true);
    current = second;
    down = false;
    s.retry(added.routeId);
    await waitFor('the replaced host', () => s.status(added.routeId).status.state === 'replacedHost', 8_000);
    const shownHost = (s.status(added.routeId).status as { hostId: string }).hostId;
    // A card that showed another host is refused with the one the route reaches, and nothing changes.
    await expect(s.confirmReplacedHost(added.routeId, 'host_stale')).resolves.toEqual({ ok: false, reason: 'differentHost', hostId: shownHost, message: expect.any(String) });
    expect(s.status(added.routeId).status.state).toBe('replacedHost');
    expect(closed).toBe(0);
    const result = await s.confirmReplacedHost(added.routeId, shownHost);
    expect(result).toEqual({ ok: true, hostId: shownHost, keptUnconfirmed: 1 });
    // The old view ended with one terminal publication and main let go of the watch.
    expect(shown.at(-1)).toMatchObject({ host: { removed: true, connection: { state: 'closed' } } });
    expect(closed).toBe(1);
    expect(replaced).toEqual([added.routeId]);
    await waitFor('ready on the new host', () => s.status(added.routeId).status.state === 'ready' && s.status(added.routeId).hostId !== firstHostId, 8_000);
    // The old host's state is still on disk, unsent; the new one has its own directory.
    expect(readFileSync(join(root, added.routeId, 'unbound', 'client.json'), 'utf8')).toContain('only for the first host');
    const routeFile = JSON.parse(readFileSync(join(root, added.routeId, 'route.json'), 'utf8')) as { current: string };
    expect(routeFile.current).toMatch(/^host-[0-9a-f]{32}$/);
    expect(s.outbox(added.routeId)).toEqual([]);
    // The folder is registered again, on the new host.
    await waitFor('the folder on the new host', () => hostList.list()[0].projectId && hostList.list()[0].projectId !== firstProject ? true : null, 8_000);
    expect(first.turns.map((t) => t.prompt)).not.toContain('only for the first host');
    expect(second.turns.map((t) => t.prompt)).not.toContain('only for the first host');
    // The old host's session was never asked for on the new host.
    expect(second.opensAndCloses(created.sessionId).flat()).not.toContain('open');
    // The route says that a host it reached before still holds a saved request (live check: the Remove confirmation
    // said nothing of it, since the current outbox was empty), and removing it keeps that request.
    expect(s.status(added.routeId)).toMatchObject({ outbox: 0, outboxPending: 0, earlierHostsUnsent: true });
    // The next launch (a fresh service over the same folder) opens the confirmed host's directory and is ready there,
    // with no second confirmation; route.json still names that directory (live check, 2026-12-22: read as unbound).
    await s.shutdown();
    const seen: string[] = [];
    const next = service(root, second, hostList, { broadcastStatus: (view) => seen.push(view.status.state) });
    next.retry(added.routeId);
    await waitFor('ready after the restart', () => next.status(added.routeId).status.state === 'ready', 8_000);
    expect(next.status(added.routeId).hostId).toBe(shownHost);
    expect(seen).not.toContain('replacedHost');
    expect(JSON.parse(readFileSync(join(root, added.routeId, 'route.json'), 'utf8'))).toEqual(routeFile);
    expect(JSON.parse(readFileSync(join(root, added.routeId, routeFile.current, 'client.json'), 'utf8')).binding.hostId).toBe(shownHost);
    await expect(next.remove(added.routeId)).resolves.toMatchObject({ removed: true, keptUnconfirmed: 1 });
    expect(readFileSync(join(root, added.routeId, 'unbound', 'client.json'), 'utf8')).toContain('only for the first host');
  });

  it('confirming refuses, before changing anything, a directory for the new host that is bound to another host, and says so without host ids', async () => {
    const root = scratch();
    const a = await lab();
    const b = await lab();
    let current = a;
    const s = service(root, a, createMemoryHostList(), { connectFor: () => (signal?: AbortSignal) => current.connect(signal) });
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: a.projectDir });
    await waitFor('bound to A', () => s.status(added.routeId).projectId);
    current = b;
    a.dropConnection();
    await waitFor('B observed', () => s.status(added.routeId).status.state === 'replacedHost', 8_000);
    const bHostId = (s.status(added.routeId).status as { hostId: string }).hostId;
    // B's directory already exists, bound to some other host.
    const dir = join(root, added.routeId, `host-${createHash('sha256').update(bHostId).digest('hex').slice(0, 32)}`);
    const other = createFileHostClientStore(dir, { fs: FAST_FS });
    other.update((state) => ({ next: { ...state, binding: { hostId: 'host_other', hostName: 'other', epoch: 'e', bootId: 'b', protocol: 1 } }, result: undefined }));
    other.close();
    const error = await s.confirmReplacedHost(added.routeId, bHostId).then(() => null, (e: Error) => e);
    expect(error?.message).toBe('The saved state kept for the new host belongs to another host.');
    expect(error?.message).not.toContain(bHostId);
    // Nothing changed: still deciding, the old folder project kept, route.json still the first host's.
    expect(s.status(added.routeId)).toMatchObject({ status: { state: 'replacedHost' }, projectId: expect.any(String) });
    expect(JSON.parse(readFileSync(join(root, added.routeId, 'route.json'), 'utf8'))).toEqual({ current: 'unbound' });
  });

  it('S13: a removal that fails after closing the connection publishes the stopped route it leaves, and Retry brings it back', async () => {
    const root = scratch();
    const a = await lab();
    const b = await lab();
    let current = a;
    const hostList = createMemoryHostList();
    const shown: Array<{ routeId: string; status: { state: string }; retryActs: boolean }> = [];
    const s = service(root, a, hostList, { connectFor: () => (signal?: AbortSignal) => current.connect(signal), broadcastStatus: (view) => shown.push(view as never) });
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: a.projectDir });
    await waitFor('bound to A', () => s.status(added.routeId).projectId);
    current = b;
    a.dropConnection();
    await waitFor('B observed', () => s.status(added.routeId).status.state === 'replacedHost', 8_000);
    const bHostId = (s.status(added.routeId).status as { hostId: string }).hostId;
    await s.confirmReplacedHost(added.routeId, bHostId);
    await waitFor('ready on B', () => s.status(added.routeId).status.state === 'ready' && s.status(added.routeId).projectId);
    // Another holder has A's earlier directory open.
    const holder = createFileHostClientStore(join(root, added.routeId, 'unbound'), { fs: FAST_FS });
    cleanups.push(() => holder.close());
    await expect(s.remove(added.routeId)).rejects.toThrow(/is using this host's saved state/);
    const last = shown.filter((v) => v.routeId === added.routeId).at(-1)!;
    expect(last).toMatchObject({ status: { state: s.status(added.routeId).status.state }, retryActs: s.status(added.routeId).retryActs });
    expect(last).toMatchObject({ status: { state: 'stopped' }, retryActs: true });
    holder.close();
    s.retry(added.routeId);
    await waitFor('ready again', () => s.status(added.routeId).status.state === 'ready');
    expect(shown.filter((v) => v.routeId === added.routeId).at(-1)!.status.state).toBe('ready');
  });

  it('an action that fails opening the saved state publishes the state it leaves (listing sessions on a route whose store is in use)', async () => {
    const root = scratch();
    const l = await lab();
    const hostList = createMemoryHostList();
    hostList.put({ routeId: 'rh_held', label: 'lab', sshAlias: 'lab-mac', remoteFolder: l.projectDir, createdAt: 1 });
    const shown: Array<{ routeId: string; status: { state: string } }> = [];
    const s = service(root, l, hostList, {
      broadcastStatus: (view) => shown.push(view as never),
      openStore: (dir) => { throw new HostStoreLockedError(dir, 'open'); },
    });
    await s.listSessions('rh_held').catch(() => null);
    expect(s.status('rh_held').status.state).toBe('storeUnavailable');
    expect(shown.filter((v) => v.routeId === 'rh_held').at(-1)?.status.state).toBe('storeUnavailable');
  });

  it('confirming while the new host\'s directory is held elsewhere says the cause only, without its path, and changes nothing', async () => {
    const root = scratch();
    const a = await lab();
    const b = await lab();
    let current = a;
    const s = service(root, a, createMemoryHostList(), { connectFor: () => (signal?: AbortSignal) => current.connect(signal) });
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: a.projectDir });
    await waitFor('bound to A', () => s.status(added.routeId).projectId);
    current = b;
    a.dropConnection();
    await waitFor('B observed', () => s.status(added.routeId).status.state === 'replacedHost', 8_000);
    const bHostId = (s.status(added.routeId).status as { hostId: string }).hostId;
    const holder = createFileHostClientStore(join(root, added.routeId, `host-${createHash('sha256').update(bHostId).digest('hex').slice(0, 32)}`), { fs: FAST_FS });
    cleanups.push(() => holder.close());
    await expect(s.confirmReplacedHost(added.routeId, bHostId)).rejects.toThrow(/^Another Nimbalyst window or process is using this host's saved state\.$/);
    expect(s.status(added.routeId).status.state).toBe('replacedHost');
  });

  it('S1: a confirmation made after the replacement\'s connection ended keeps the directory for that host: a different next peer is a new replacement, and the real host later opens its own directory', async () => {
    const root = scratch();
    const a = await lab();
    const b = await lab();
    const c = await lab();
    let current = a;
    const hostList = createMemoryHostList();
    const s = service(root, a, hostList, { connectFor: () => (signal?: AbortSignal) => current.connect(signal) });
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: a.projectDir });
    await waitFor('bound to A', () => s.status(added.routeId).projectId);
    // B answers next: a replacement for the person to decide.
    current = b;
    a.dropConnection();
    await waitFor('B observed', () => s.status(added.routeId).status.state === 'replacedHost', 8_000);
    const bHostId = (s.status(added.routeId).status as { hostId: string }).hostId;
    // B's connection ends while the decision is open; C will answer the next attempt.
    current = c;
    b.dropConnection();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(s.status(added.routeId).status.state).toBe('replacedHost');
    await expect(s.confirmReplacedHost(added.routeId, bHostId)).resolves.toMatchObject({ ok: true, hostId: bHostId });
    // C is not B: a new replacement, never ready in the directory chosen for B.
    await waitFor('C observed', () => (s.status(added.routeId).status as { hostId?: string }).hostId !== bHostId && s.status(added.routeId).status.state === 'replacedHost', 8_000);
    const view = s.status(added.routeId).status as { previousHostId: string; hostId: string };
    expect(view.previousHostId).toBe(bHostId);
    const routeFile = JSON.parse(readFileSync(join(root, added.routeId, 'route.json'), 'utf8')) as { current: string };
    expect(JSON.parse(readFileSync(join(root, added.routeId, routeFile.current, 'client.json'), 'utf8')).binding.hostId).toBe(bHostId);
    expect(c.pairs.length).toBeGreaterThan(0);
    // Later the route reaches B again: the next launch opens B's own directory and is ready there.
    await s.shutdown();
    current = b;
    const next = service(root, b, hostList, { connectFor: () => (signal?: AbortSignal) => current.connect(signal) });
    next.retry(added.routeId);
    await waitFor('ready on B', () => next.status(added.routeId).status.state === 'ready', 8_000);
    expect(next.status(added.routeId).hostId).toBe(bHostId);
  });

  it('counts saved requests that belong to no session (a create the host refused) apart from the rest', async () => {
    const root = scratch();
    const l = await lab();
    // The host refuses a create until the person fixes something on it; nothing else changes.
    const refusing = (signal?: AbortSignal) => l.connect(signal).then((pipe): HostPipe => {
      const creates = new Set<string>();
      return {
        send: (frame) => {
          if (frame.type === 'createSession') {
            creates.add((frame as { reqId: string }).reqId);
            queueMicrotask(() => listeners.forEach((cb) => cb({ type: 'reply', reqId: (frame as { reqId: string }).reqId, ok: false, error: { code: 'providerNotSignedIn', message: 'Claude is not signed in.', retry: 'afterState' } } as never)));
            return { ok: true } as never;
          }
          return pipe.send(frame);
        },
        onFrame: (cb) => { listeners.add(cb); const off = pipe.onFrame(cb); return () => { listeners.delete(cb); off(); }; },
        onClose: (cb) => pipe.onClose(cb),
        close: (reason) => pipe.close(reason),
        get closed() { return pipe.closed; },
      };
    });
    const listeners = new Set<(frame: never) => void>();
    const s = service(root, l, createMemoryHostList(), { connectFor: () => refusing });
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    await waitFor('registered', () => s.status(added.routeId).projectId);
    await s.createSession(added.routeId, { provider: 'claude-code' }).catch(() => null);
    const view = await waitFor('the refused create', () => { const v = s.status(added.routeId); return v.outbox === 1 && v; });
    expect(view).toMatchObject({ outbox: 1, outboxPending: 0, outboxNoSession: 1 });
  });

  it('publishes a new session saved while connecting, sends it by itself once, and Send again on a refused one keeps its request id', async () => {
    const root = scratch();
    const l = await lab();
    const s = service(root, l, createMemoryHostList());
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    await waitFor('registered', () => s.status(added.routeId).projectId);
    expect(s.status(added.routeId).pendingCreates).toEqual([]);
    const release = l.holdConnects();
    l.dropConnection();
    await waitFor('the drop', () => s.status(added.routeId).status.state === 'connecting');
    const creating = s.createSession(added.routeId, { provider: 'claude-code', requestId: 'c-one', initialPrompt: { text: 'start here' } });
    const waiting = await waitFor('the saved request', () => { const v = s.status(added.routeId); return v.pendingCreates?.length === 1 && v; });
    expect(waiting.pendingCreates).toEqual([{ id: 'c-one', provider: 'claude-code', text: 'start here', createdAt: expect.any(Number), state: 'pending', active: false }]);
    release();
    await expect(creating).resolves.toMatchObject({ created: true });
    expect(s.status(added.routeId).pendingCreates).toEqual([]);

    // The host refuses the next one until something is fixed on it: it stays, says why by code, and is sent again as it was.
    const sent: string[] = [];
    l.pairs.at(-1)!.host.onFrame((frame) => { if (frame.type === 'createSession') sent.push((frame as unknown as { requestId: string }).requestId); });
    let refuse = true;
    const send = l.pairs.at(-1)!.host.send.bind(l.pairs.at(-1)!.host);
    const creates = new Set<string>();
    l.pairs.at(-1)!.host.onFrame((frame) => { if (frame.type === 'createSession') creates.add((frame as unknown as { reqId: string }).reqId); });
    l.pairs.at(-1)!.host.send = (frame) => (refuse && frame.type === 'reply' && creates.has(frame.reqId) ? send({ type: 'reply', reqId: frame.reqId, ok: false, error: { code: 'providerNotSignedIn', message: 'secret host words', retry: 'afterState' } } as never) : send(frame));
    await s.createSession(added.routeId, { provider: 'claude-code', requestId: 'c-two' }).catch(() => null);
    expect(s.status(added.routeId).pendingCreates).toEqual([{ id: 'c-two', provider: 'claude-code', createdAt: expect.any(Number), state: 'refused', active: false, refusalCode: 'providerNotSignedIn' }]);
    refuse = false;
    await expect(s.sendAgain(added.routeId, 'c-two')).resolves.toMatchObject({ ok: true });
    expect(sent).toEqual(['c-two', 'c-two']);
    expect(s.status(added.routeId).pendingCreates).toEqual([]);
    expect((await s.listSessions(added.routeId)).sessions).toHaveLength(2);
  });

  it('counts a saved request the client is not sending now apart from those it sends by itself, and publishes the count when that changes', async () => {
    const root = scratch();
    const l = await lab();
    const shown: Array<{ outbox: number | null; outboxPending: number | null; outboxIdle: number | null }> = [];
    let failWrites = false;
    let replacements = 0;
    const s = service(root, l, createMemoryHostList(), {
      broadcastStatus: (view) => shown.push(view as never),
      // The entry is saved; every record of its send fails until the disk is well again.
      openStore: (dir, onReport) => createFileHostClientStore(dir, { onReport, fs: { ...FAST_FS, renameSync: (from, to) => { if (String(to).endsWith('client.json') && failWrites && ++replacements > 1) throw new Error('EIO: i/o error'); renameSync(from, to); } } }),
    });
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    const created = await s.createSession(added.routeId, { provider: 'claude-code' });
    failWrites = true;
    await expect(s.submitPrompt(created.sessionKey, { text: 'later', promptId: 'p-idle' })).resolves.toMatchObject({ ok: false, state: 'queued' });
    await waitFor('the count of what is not being sent', () => shown.at(-1)?.outboxIdle === 1);
    expect(shown.at(-1)).toMatchObject({ outbox: 1, outboxPending: 1, outboxIdle: 1 });
    failWrites = false;
    // The client's own retry sends it: nothing is left to count, and the windows hear of it.
    await waitFor('the retry', () => l.turns.length === 1, 8_000);
    await waitFor('an empty outbox', () => shown.at(-1)?.outbox === 0 && shown.at(-1)?.outboxIdle === 0);
  });

  it('a client.json a newer Nimbalyst wrote: says so, connects nothing, is left as it was by Retry, and the host can be removed', async () => {
    const root = scratch();
    const l = await lab();
    const hostList = createMemoryHostList([{ routeId: 'rh_newer', label: 'lab', sshAlias: 'lab-mac', remoteFolder: l.projectDir, projectId: 'prj_s', createdAt: 1 }]);
    const dir = join(root, 'rh_newer', 'unbound');
    mkdirSync(dir, { recursive: true });
    const text = JSON.stringify({ format: 2, binding: null, outbox: [], sessions: null, later: true });
    writeFileSync(join(dir, 'client.json'), text);
    let connects = 0;
    const s = service(root, l, hostList, { connectFor: () => (signal) => { connects += 1; return l.connect(signal); } });
    expect(() => s.retry('rh_newer')).toThrow(/newer version/);
    const view = s.status('rh_newer');
    expect(view.status).toEqual({ state: 'storeUnavailable', message: 'This host\'s saved state could not be opened. The reason given was: “It was saved by a newer version of Nimbalyst.”' });
    // What is saved there is not known, which is never said as "nothing".
    expect(view).toMatchObject({ retryActs: true, outbox: null, outboxPending: null, outboxIdle: null, pendingCreates: null });
    expect(() => s.retry('rh_newer')).toThrow(/newer version/);
    expect(readFileSync(join(dir, 'client.json'), 'utf8')).toBe(text);
    expect(connects).toBe(0);
    await expect(s.remove('rh_newer')).resolves.toMatchObject({ removed: true });
    expect(hostList.list()).toEqual([]);
    expect(readFileSync(join(dir, 'client.json'), 'utf8')).toBe(text);
  });

  /** A route bound to host A that now reaches B, waiting for the person. */
  async function reachesAnother(extra: Partial<HostConnectionsDeps> = {}) {
    const root = scratch();
    const a = await lab();
    const b = await lab();
    let current = a;
    const hostList = createMemoryHostList();
    const s = service(root, a, hostList, { connectFor: () => (signal?: AbortSignal) => current.connect(signal), ...extra });
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: a.projectDir });
    await waitFor('bound to A', () => s.status(added.routeId).projectId);
    current = b;
    a.dropConnection();
    await waitFor('B observed', () => s.status(added.routeId).status.state === 'replacedHost', 8_000);
    const bHostId = (s.status(added.routeId).status as { hostId: string }).hostId;
    const pointer = () => (JSON.parse(readFileSync(join(root, added.routeId, 'route.json'), 'utf8')) as { current: string }).current;
    return { root, a, b, hostList, s, routeId: added.routeId, bHostId, pointer };
  }

  it('a confirmed host is on disk before the switch: the app dying in between opens the confirmed host at the next launch, bound to it, with no second question', async () => {
    const { root, b, hostList, s, routeId, bHostId } = await reachesAnother();
    const crashed = join(scratch(), 'as-it-was');
    let records: ReturnType<typeof hostList.list> = [];
    clientHooks.beforeSwitch = () => { cpSync(root, crashed, { recursive: true }); records = hostList.list(); };
    await expect(s.confirmReplacedHost(routeId, bHostId)).resolves.toMatchObject({ ok: true });
    await s.shutdown();
    const seen: string[] = [];
    const next = service(crashed, b, createMemoryHostList(records), { broadcastStatus: (view) => seen.push(view.status.state) });
    const dir = (JSON.parse(readFileSync(join(crashed, routeId, 'route.json'), 'utf8')) as { current: string }).current;
    // Bound already, so another host answering at the next launch would be a question and not a silent choice.
    expect(JSON.parse(readFileSync(join(crashed, routeId, dir, 'client.json'), 'utf8')).binding.hostId).toBe(bHostId);
    next.retry(routeId);
    await waitFor('ready', () => next.status(routeId).status.state === 'ready', 8_000);
    expect(next.status(routeId).hostId).toBe(bHostId);
    expect(seen).not.toContain('replacedHost');
  });

  it('a new host whose binding could not be written is not what the pointer names: the app dying then, and a third host answering next, is asked about and never silently ready', async () => {
    const crashed = join(scratch(), 'as-it-was');
    let writes = 0;
    let died = false;
    let records: ReturnType<ReturnType<typeof createMemoryHostList>['list']> = [];
    const { root, hostList, s, routeId, bHostId, pointer } = await reachesAnother({
      openStore: (dir, onReport) => createFileHostClientStore(dir, {
        onReport,
        fs: {
          ...FAST_FS,
          renameSync: (from, to) => {
            if (/host-[0-9a-f]+[\\/]client\.json$/.test(String(to))) {
              writes += 1;
              if (writes === 1) throw new Error('EIO: i/o error, rename');
              // The next write of the new store comes after the pointer would have been written: the app dies before it lands.
              if (!died) { died = true; cpSync(root, crashed, { recursive: true }); records = hostList.list(); }
            }
            renameSync(from, to);
          },
        },
      }),
    });
    const before = pointer();
    // Nothing is refused: the switch holds for this run, and what was not written is logged.
    await expect(s.confirmReplacedHost(routeId, bHostId)).resolves.toMatchObject({ ok: true });
    await waitFor('ready on B', () => s.status(routeId).status.state === 'ready' && s.status(routeId).hostId === bHostId);
    expect(died).toBe(true);
    const logs = (s as unknown as { logs: string[] }).logs;
    expect(logs.some((line) => line.startsWith('remote-hosts:store-error') && line.includes('setBinding'))).toBe(true);
    expect(pointer()).toBe(before);
    await s.shutdown();
    const c = await lab();
    const seen: string[] = [];
    const next = service(crashed, c, createMemoryHostList(records), { broadcastStatus: (view) => seen.push(view.status.state) });
    next.retry(routeId);
    await waitFor('C observed', () => ['ready', 'replacedHost'].includes(next.status(routeId).status.state), 8_000);
    expect(next.status(routeId).status.state).toBe('replacedHost');
    expect(seen).not.toContain('ready');
    await expect(next.confirmReplacedHost(routeId, (next.status(routeId).status as { hostId: string }).hostId)).resolves.toMatchObject({ ok: true });
  });

  it('a switch that throws leaves the route as it was, on disk too, with the new store closed, and can be confirmed again', async () => {
    const { s, routeId, bHostId, pointer } = await reachesAnother();
    clientHooks.beforeSwitch = () => { throw new Error('the switch failed'); };
    await expect(s.confirmReplacedHost(routeId, bHostId)).rejects.toThrow('the switch failed');
    expect(s.status(routeId).status.state).toBe('replacedHost');
    expect(pointer()).toBe('unbound');
    clientHooks.beforeSwitch = null;
    await expect(s.confirmReplacedHost(routeId, bHostId)).resolves.toMatchObject({ ok: true });
    await waitFor('ready on the new host', () => s.status(routeId).status.state === 'ready' && s.status(routeId).hostId === bHostId);
    expect(pointer()).toMatch(/^host-/);
  });

  it('a switch that throws, whose pointer then cannot be put back, says that the choice stayed recorded', async () => {
    const { root, s, routeId, bHostId, pointer } = await reachesAnother();
    clientHooks.beforeSwitch = () => {
      // The pointer names B already; its temporary file cannot be written a second time.
      mkdirSync(join(root, routeId, `route.json.tmp-${process.pid}`, 'in-the-way'), { recursive: true });
      throw new Error('the switch failed');
    };
    await expect(s.confirmReplacedHost(routeId, bHostId)).rejects.toThrow('the switch failed');
    expect(pointer()).toMatch(/^host-/);
    expect((s as unknown as { logs: string[] }).logs.filter((line) => line.startsWith('remote-hosts:route-file-failed'))).toEqual([expect.stringContaining('"stillNames":"confirmedHost"')]);
  });

  it('a failure after the new host\'s store opened and before the client is asked closes that store', async () => {
    const memory = createMemoryHostList();
    let failPut = false;
    const hostList = { ...memory, put: (record: Parameters<typeof memory.put>[0]) => { if (failPut) { failPut = false; throw new Error('EIO: host list'); } memory.put(record); } };
    const { s, routeId, bHostId } = await reachesAnother({ hostList });
    failPut = true;
    await expect(s.confirmReplacedHost(routeId, bHostId)).rejects.toThrow('EIO: host list');
    expect(s.status(routeId).status.state).toBe('replacedHost');
    // Left open, its directory would now be reported as in use.
    await expect(s.confirmReplacedHost(routeId, bHostId)).resolves.toMatchObject({ ok: true });
  });

  it('a pointer that cannot be written does not refuse the switch: it holds for this run and the failure is logged', async () => {
    const { root, s, routeId, bHostId } = await reachesAnother();
    const file = join(root, routeId, 'route.json');
    rmSync(file);
    mkdirSync(join(file, 'in-the-way'), { recursive: true });
    await expect(s.confirmReplacedHost(routeId, bHostId)).resolves.toMatchObject({ ok: true });
    await waitFor('ready on the new host', () => s.status(routeId).status.state === 'ready' && s.status(routeId).hostId === bHostId);
    expect((s as unknown as { logs: string[] }).logs.filter((line) => line.startsWith('remote-hosts:route-file-failed'))).toHaveLength(1);
  });

  it.each([
    ['damaged', (file: string) => writeFileSync(file, '{"current":')],
    ['naming no folder', (file: string) => writeFileSync(file, '{"current":"../../elsewhere"}')],
    ['unreadable', (file: string) => { rmSync(file, { force: true }); mkdirSync(file); }],
  ])('a route.json %s after a confirmed switch is a saved state that cannot be opened, never the earlier host\'s, until Retry reads it', async (_name, damage) => {
    const { root, b, hostList, s, routeId, bHostId } = await reachesAnother();
    await s.confirmReplacedHost(routeId, bHostId);
    await waitFor('ready on B', () => s.status(routeId).status.state === 'ready');
    await s.shutdown();
    const file = join(root, routeId, 'route.json');
    const good = readFileSync(file, 'utf8');
    damage(file);
    const seen: string[] = [];
    const next = service(root, b, hostList, { broadcastStatus: (view) => seen.push(view.status.state) });
    next.startAtLaunch();
    expect(() => next.retry(routeId)).toThrow(/could not be opened/);
    expect(next.status(routeId)).toMatchObject({ status: { state: 'storeUnavailable', message: expect.stringContaining('route.json') }, retryActs: true });
    expect((next.status(routeId).status as { message: string }).message).not.toContain(root);
    rmSync(file, { recursive: true });
    writeFileSync(file, good);
    next.retry(routeId);
    await waitFor('ready', () => next.status(routeId).status.state === 'ready');
    expect(next.status(routeId).hostId).toBe(bHostId);
    expect(seen).not.toContain('replacedHost');
    // Removing works from that state as well.
    await next.shutdown();
    rmSync(file);
    damage(file);
    const last = service(root, b, hostList);
    expect(() => last.retry(routeId)).toThrow(/could not be opened/);
    await expect(last.remove(routeId)).resolves.toMatchObject({ removed: true });
    expect(existsSync(join(root, routeId))).toBe(false);
  });

  it('a registration that starts clears the previous refusal, and Retry is not offered or acted on while it runs', async () => {
    const root = scratch();
    const l = await lab();
    const s = service(root, l, createMemoryHostList());
    const missing = join(l.directory, 'later');
    let registrations = 0;
    let hold: Promise<void> | null = null;
    clientHooks.request = (frame, send) => {
      if (frame.type !== 'registerProject') return send();
      registrations += 1;
      return hold ? hold.then(send) : send();
    };
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: missing });
    await waitFor('the refusal', () => s.status(added.routeId).projectError);
    expect(s.status(added.routeId)).toMatchObject({ projectRegistering: false, retryActs: true });
    expect(registrations).toBe(1);
    // The session list asks again (as a refresh or a create does) while the reply is held.
    let release!: () => void;
    hold = new Promise<void>((resolve) => { release = resolve; });
    const listed = s.listSessions(added.routeId).catch(() => null);
    await waitFor('the second registration', () => registrations === 2 && s.status(added.routeId).projectRegistering);
    const during = s.status(added.routeId);
    expect(during.projectError).toBeUndefined();
    expect(during.retryActs).toBe(false);
    s.retry(added.routeId);
    expect(registrations).toBe(2);
    mkdirSync(missing);
    hold = null;
    release();
    await waitFor('registered', () => s.status(added.routeId).projectId);
    await listed;
    expect(registrations).toBe(2);
    expect(s.status(added.routeId)).toMatchObject({ projectRegistering: false, retryActs: false });
  });

  it('a registration whose reply arrived before a replaced host was confirmed, and whose continuation runs after, does not give the new host the old host\'s project', async () => {
    const root = scratch();
    const a = await lab();
    const b = await lab();
    let current = a;
    const hostList = createMemoryHostList();
    const s = service(root, a, hostList, { connectFor: () => (signal?: AbortSignal) => current.connect(signal) });
    // The first registration (on A) gets its reply, then what follows the reply waits until released.
    let continueA!: () => void;
    const aContinues = new Promise<void>((resolve) => { continueA = resolve; });
    let aReplied = false;
    const registered: string[] = [];
    clientHooks.request = (frame, send) => {
      if (frame.type !== 'registerProject') return send();
      const first = registered.length === 0;
      return send().then(async (reply) => {
        registered.push((reply as { projectId: string }).projectId);
        if (first) { aReplied = true; await aContinues; }
        return reply;
      });
    };
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: a.projectDir });
    await waitFor('A answered the registration', () => aReplied);
    expect(s.status(added.routeId)).toMatchObject({ projectId: null, projectRegistering: true });
    // Meanwhile the route reaches B, and the person confirms it.
    current = b;
    a.dropConnection();
    await waitFor('B observed', () => s.status(added.routeId).status.state === 'replacedHost', 8_000);
    const bHostId = (s.status(added.routeId).status as { hostId: string }).hostId;
    await expect(s.confirmReplacedHost(added.routeId, bHostId)).resolves.toMatchObject({ ok: true });
    await waitFor('registered on B', () => s.status(added.routeId).projectId);
    const onB = s.status(added.routeId).projectId;
    expect(registered).toHaveLength(2);
    expect(onB).toBe(registered[1]);
    // A's continuation runs now, after the switch: it is refused and changes nothing.
    continueA();
    await waitFor('A\'s registration to end', () => s.logs.some((line) => line.startsWith('remote-hosts:register-failed') && line.includes('different host')));
    expect(s.status(added.routeId)).toMatchObject({ projectId: onB, hostId: bHostId });
    expect(hostList.list()[0].projectId).toBe(onB);
    expect(s.logs.filter((line) => line.startsWith('remote-hosts:project-registered'))).toHaveLength(1);
  });

  it('removing the last host removes the host list file and an empty remote-hosts folder; removing one of two does not', async () => {
    const root = join(scratch(), 'remote-hosts');
    const l = await lab();
    const memory = createMemoryHostList();
    let fileRemoved = 0;
    const hostList = { ...memory, removeFile: () => { fileRemoved += 1; } };
    const s = service(root, l, hostList);
    const a = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    const b = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    await waitFor('both connected', () => s.status(a.routeId).status.state === 'ready' && s.status(b.routeId).status.state === 'ready');
    await s.remove(a.routeId);
    expect(fileRemoved).toBe(0);
    expect(existsSync(root)).toBe(true);
    await s.remove(b.routeId);
    expect(fileRemoved).toBe(1);
    expect(existsSync(root)).toBe(false);
  });

  it('G26: a session list write that makes the store readable again wakes the watched views; an ordinary one publishes nothing', async () => {
    const root = scratch();
    const l = await lab();
    const hostList = createMemoryHostList();
    let fail = false;
    let unreadable = false;
    const s = service(root, l, hostList, {
      openStore: (dir, onReport) => createFileHostClientStore(dir, {
        onReport,
        fs: {
          ...FAST_FS,
          renameSync: (from, to) => { renameSync(from, to); if (fail && String(to).endsWith('client.json')) { fail = false; unreadable = true; throw new Error('EIO: i/o error, rename'); } },
          readFileSync: ((file: string, ...rest: unknown[]) => {
            if (unreadable && String(file).endsWith('client.json')) throw new Error('EIO: i/o error, read');
            return (readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
          }) as typeof readFileSync,
        },
      }),
    });
    const added = await s.add({ sshAlias: 'lab-mac', remoteFolder: l.projectDir });
    const created = await s.createSession(added.routeId, { provider: 'claude-code' });
    const snapshots: HostSessionSnapshot[] = [];
    s.watch(created.sessionKey, 'g26', (snapshot) => snapshots.push(snapshot));
    await waitFor('a current page', () => snapshots.at(-1)?.host.cached === false && snapshots.at(-1)?.host.outbox !== null);
    // The list main asked for when the session opened gave its header a title.
    await waitFor('the title', () => snapshots.at(-1)?.session.title !== 'Remote session');
    // An ordinary refresh publishes nothing.
    await s.listSessions(added.routeId);
    const quiet = snapshots.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(snapshots.length).toBe(quiet);
    // A list write that lands but reports failure, then reads that fail: the view shows the outbox as unknown.
    fail = true;
    await s.listSessions(added.routeId);
    await waitFor('the outbox unknown', () => snapshots.at(-1)?.host.outbox === null);
    // Reads are healthy again and the next refresh's write succeeds: the view is told, with nobody pressing Check again.
    unreadable = false;
    const before = snapshots.length;
    await s.listSessions(added.routeId);
    await waitFor('the outbox known again', () => snapshots.length > before && snapshots.at(-1)?.host.outbox !== null, 1_000);
    expect(snapshots.at(-1)?.host.outbox).toEqual([]);
  });
});
