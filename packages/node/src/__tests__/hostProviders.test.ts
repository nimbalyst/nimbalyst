// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostFrame, HostProviderStatus } from '@nimbalyst/collab-protocol';
import { createMemoryPipePair } from '@nimbalyst/runtime/sync/hostSession/pipe';
import { openDatabase } from '../db/openDatabase.js';
import { createNodeSessionStore } from '../store/NodeSessionStore.js';
import { createCommitNotifier } from '../serve/hostBackend.js';
import { createLocalHost } from '../serve/startLocalHost.js';
import { createQueuedPromptStore } from '../serve/queuedPrompts.js';
import { createProviderStatusChecker, type ProviderCheck } from '../serve/providerStatus.js';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { CODEX_CHECK_DETAIL, checkCodexSignIn, codexChildEnvironment, createOwnedCheckChildren } from '../host/codexDeps.js';

/**
 * A host's provider choice: which providers it runs, their sign-in status,
 * and that a session keeps the provider it was created with. Kept out of
 * `serveParts.test.ts`, which another writer is editing in this effort.
 */

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe('provider status checker', () => {
  it('reuses a result within the window, shares one check in flight and reports a failed check as unknown', async () => {
    let now = 1000;
    let calls = 0;
    const gate = deferred<void>();
    const codex: ProviderCheck = async () => { calls += 1; await gate.promise; return { installed: true, signIn: 'signedIn' }; };
    const checker = createProviderStatusChecker({
      checks: { 'openai-codex': codex, broken: async () => { throw new Error('spawn EACCES'); } },
      ttlMs: 30_000,
      now: () => now,
    });
    const first = checker.statusOf('openai-codex');
    const second = checker.statusOf('openai-codex');
    gate.resolve();
    expect(await first).toEqual({ provider: 'openai-codex', installed: true, signIn: 'signedIn', checkedAt: 1000 });
    expect(await second).toBe(await first);
    expect(calls).toBe(1);
    now += 29_999;
    await checker.statusOf('openai-codex');
    expect(calls).toBe(1);
    now += 1;
    await checker.statusOf('openai-codex');
    expect(calls).toBe(2);
    // A thrown check reports a fixed text, never the error's own message.
    expect(await checker.statusOf('broken')).toEqual({ provider: 'broken', installed: true, signIn: 'unknown', detail: 'The sign-in check failed.', checkedAt: now });
    expect(await checker.statusOf('nope')).toBeNull();
    expect(checker.names).toEqual(['openai-codex', 'broken']);
  });

  it('keeps only OS and runtime locations in the Codex child environment', () => {
    expect(codexChildEnvironment({
      HOME: '/home/me', PATH: '/usr/bin', LANG: 'C', OPENAI_API_KEY: 'sk-x', CODEX_API_KEY: 'k', CODEX_HOME: '/elsewhere', OPENAI_BASE_URL: 'http://proxy', AWS_SECRET_ACCESS_KEY: 's', UNSET: undefined,
    })).toEqual({ HOME: '/home/me', PATH: '/usr/bin', LANG: 'C' });
  });
});

/**
 * A scripted stand-in for `codex app-server`: it ignores SIGTERM, starts a
 * grandchild that ignores SIGTERM too, records both pids, and then answers
 * (or not) as `MODE` says.
 */
function scriptedCodex(directory: string): string {
  const file = join(directory, 'fake-codex.cjs');
  writeFileSync(file, `#!${process.execPath}
const { spawn } = require('node:child_process');
const fs = require('node:fs');
process.on('SIGTERM', () => {});
// Whatever happens to the test, neither outlives 15 s.
setTimeout(() => process.exit(0), 15000);
const grandchild = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setTimeout(() => process.exit(0), 15000); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
fs.writeFileSync(process.env.PIDS_FILE, JSON.stringify([process.pid, grandchild.pid]));
// Codex ends by itself before answering; its stubborn grandchild stays behind.
if (process.env.MODE === 'exitEarly') setTimeout(() => process.exit(3), 50);
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let i;
  while ((i = buffer.indexOf('\\n')) >= 0) {
    const frame = JSON.parse(buffer.slice(0, i));
    buffer = buffer.slice(i + 1);
    if (process.env.MODE === 'silent' || process.env.MODE === 'exitEarly') continue;
    if (process.env.MODE === 'flood' && frame.id === 1) { process.stdout.write('x'.repeat(4 * 1024 * 1024)); continue; }
    if (frame.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\\n');
    if (frame.id === 2 && process.env.MODE === 'crossing') {
      // A signed-in reply over the limit, whose newline arrives in the chunk that crosses it.
      const line = JSON.stringify({ id: 2, result: { account: { type: 'chatgpt' } }, pad: 'x'.repeat(1200) });
      process.stdout.write(line.slice(0, 900));
      setTimeout(() => process.stdout.write(line.slice(900) + '\\n'), 50);
      continue;
    }
    if (frame.id === 2 && process.env.MODE === 'oversizeThenValid') {
      // One write: an oversized signed-in reply, then a valid signed-out one.
      process.stdout.write(JSON.stringify({ id: 2, result: { account: { type: 'chatgpt' } }, pad: 'x'.repeat(1200) }) + '\\n' + JSON.stringify({ id: 2, result: { account: null } }) + '\\n');
      continue;
    }
    if (frame.id === 2 && process.env.MODE === 'refuse') process.stdout.write(JSON.stringify({ id: 2, error: { code: -32603, message: 'token sk-secret-value expired for me@example.com' } }) + '\\n');
    else if (frame.id === 2) process.stdout.write(JSON.stringify({ id: 2, result: { account: { type: 'chatgpt', email: 'me@example.com' } } }) + '\\n');
  }
});
setInterval(() => {}, 1000);
`);
  chmodSync(file, 0o755);
  return file;
}

/**
 * Signal 0 changes nothing: this proves absence only, for an assertion, and
 * is never followed by a signal to the same pid.
 */
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Rejects if `promise` has not settled within `ms`. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: not settled within ${ms} ms`)), ms); })]).finally(() => clearTimeout(timer));
}

// The test signals nothing itself. Each check's supervisor is ended by the
// check (or, after a failed test, by `closeAll` on the check's own registry,
// the same gated path host shutdown uses); Codex and its grandchild sit in the
// supervisor's group and each ends itself after 15 s whatever happens.
describe('Codex sign-in check child', () => {
  /** A registry the check records its child in, ended in afterEach before the directory goes. */
  function ownedForTest() {
    const owned = createOwnedCheckChildren();
    cleanups.push(() => within(owned.closeAll(), 3_000, 'closing the check\'s children'));
    return owned;
  }

  async function runCheck(mode: string, extra: Partial<Parameters<typeof checkCodexSignIn>[0]> = {}) {
    const owned = ownedForTest();
    const directory = mkdtempSync(join(tmpdir(), 'nimbalyst-codex-check-'));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const pidsFile = join(directory, 'pids.json');
    const result = await within(checkCodexSignIn({ binary: scriptedCodex(directory), env: { PATH: process.env.PATH ?? '', PIDS_FILE: pidsFile, MODE: mode }, cwd: directory, timeoutMs: 1_000, killGraceMs: 200, owned, ...extra }), 4_000, 'the check');
    for (let i = 0; i < 100 && !existsSync(pidsFile); i++) await new Promise((r) => setTimeout(r, 10));
    const pids = JSON.parse(readFileSync(pidsFile, 'utf8')) as number[];
    return { result, pids };
  }

  async function goneWithin(pids: number[], ms: number) {
    for (let waited = 0; waited < ms && pids.some(alive); waited += 20) await new Promise((r) => setTimeout(r, 20));
    return pids.filter(alive);
  }

  it('ends a child that ignores SIGTERM, and its descendants, after a timeout and after an answer', async () => {
    const silent = await runCheck('silent');
    expect(silent.result).toMatchObject({ installed: true, signIn: 'unknown' });
    expect(await goneWithin(silent.pids, 2_000)).toEqual([]);
    const answered = await runCheck('answer');
    expect(answered.result).toEqual({ installed: true, signIn: 'signedIn' });
    expect(await goneWithin(answered.pids, 2_000)).toEqual([]);
  });

  it('ends the check on an oversized reply and reports Codex errors only as fixed text and a code', async () => {
    const flood = await runCheck('flood');
    expect(flood.result).toEqual({ installed: true, signIn: 'unknown', detail: CODEX_CHECK_DETAIL.outputTooLarge });
    expect(await goneWithin(flood.pids, 2_000)).toEqual([]);
    const refused = await runCheck('refuse');
    expect(refused.result).toEqual({ installed: true, signIn: 'unknown', detail: `${CODEX_CHECK_DETAIL.accountReadFailed} (code -32603)` });
    expect(JSON.stringify(refused.result)).not.toMatch(/sk-secret|example\.com|expired/);
    expect(await goneWithin(refused.pids, 2_000)).toEqual([]);
  });

  it('refuses a complete reply over the line limit, whether its newline crosses the limit or it shares a chunk with a valid reply', async () => {
    const crossing = await runCheck('crossing', { maxLineBytes: 1_000 });
    expect(crossing.result).toEqual({ installed: true, signIn: 'unknown', detail: CODEX_CHECK_DETAIL.outputTooLarge });
    const shared = await runCheck('oversizeThenValid', { maxLineBytes: 1_000 });
    expect(shared.result).toEqual({ installed: true, signIn: 'unknown', detail: CODEX_CHECK_DETAIL.outputTooLarge });
  });

  it('when Codex exits by itself before answering, its stubborn grandchild goes with it', async () => {
    const early = await runCheck('exitEarly');
    expect(early.result).toEqual({ installed: true, signIn: 'unknown', detail: CODEX_CHECK_DETAIL.exited });
    expect(await goneWithin(early.pids, 2_000)).toEqual([]);
  });

  it('host shutdown ends a check still waiting on Codex, within the kill grace', async () => {
    const owned = ownedForTest();
    const directory = mkdtempSync(join(tmpdir(), 'nimbalyst-codex-check-'));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const pidsFile = join(directory, 'pids.json');
    const check = checkCodexSignIn({ binary: scriptedCodex(directory), env: { PATH: process.env.PATH ?? '', PIDS_FILE: pidsFile, MODE: 'silent' }, cwd: directory, timeoutMs: 60_000, killGraceMs: 200, owned });
    for (let i = 0; i < 200 && !existsSync(pidsFile); i++) await new Promise((r) => setTimeout(r, 10));
    const pids = JSON.parse(readFileSync(pidsFile, 'utf8')) as number[];
    expect(owned.size).toBe(1);
    const started = Date.now();
    await within(owned.closeAll(), 3_000, 'host shutdown');
    expect(Date.now() - started).toBeLessThan(1_500);
    // closeAll() returns when the supervisor is reaped. Its group was sent
    // SIGKILL in the same call, but the members finish dying a moment later.
    expect(await goneWithin(pids, 2_000)).toEqual([]);
    expect(owned.size).toBe(0);
    expect(await within(check, 3_000, 'the check')).toEqual({ installed: true, signIn: 'unknown', detail: CODEX_CHECK_DETAIL.exited });
  });

  it('with an API key configured for Codex, reports the key the turn will use, without starting Codex', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'nimbalyst-codex-check-'));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const pidsFile = join(directory, 'pids.json');
    const result = await within(checkCodexSignIn({ binary: scriptedCodex(directory), env: { PATH: process.env.PATH ?? '', PIDS_FILE: pidsFile, MODE: 'silent' }, cwd: directory, apiKeyConfigured: true }), 3_000, 'the check');
    expect(result).toEqual({ installed: true, signIn: 'signedIn', detail: CODEX_CHECK_DETAIL.apiKey });
    await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(pidsFile)).toBe(false);
  });
});

type Harness = Awaited<ReturnType<typeof makeHost>>;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

async function makeHost(options: { statuses?: Record<string, () => Promise<Omit<HostProviderStatus, 'provider' | 'checkedAt'>>>; directory?: string; close?: () => Promise<void> } = {}) {
  const directory = options.directory ?? mkdtempSync(join(tmpdir(), 'nimbalyst-host-providers-'));
  const stateDir = join(directory, 'state');
  mkdirSync(stateDir, { mode: 0o700, recursive: true });
  const projectDir = join(directory, 'project');
  mkdirSync(projectDir, { recursive: true });
  const db = openDatabase(join(directory, 'nimbalyst.sqlite')).db;
  const sessionStore = createNodeSessionStore(db);
  const turns: Array<{ sessionId: string; provider: string | undefined }> = [];
  const providers = options.statuses ? createProviderStatusChecker({ checks: options.statuses, ttlMs: 0, ...(options.close ? { close: options.close } : {}) }) : undefined;
  const host = createLocalHost({
    db, stateDir, commits: createCommitNotifier(), log: () => {},
    ...(providers ? { providers } : {}),
    createSession: async (input) => {
      const id = randomUUID();
      await sessionStore.create({ id, workspaceId: input.projectId, provider: input.provider, metadata: input.metadata } as Parameters<typeof sessionStore.create>[0]);
      return { id };
    },
    runTurn: async (input) => {
      input.onTurnStarted({ cancel: async () => {} });
      // The provider the route passed, not one the runner read for itself.
      turns.push({ sessionId: input.sessionId, provider: input.provider });
      return {};
    },
  });
  await host.recover();
  const pair = createMemoryPipePair();
  host.attach(pair.host);
  const replies = new Map<string, HostFrame>();
  pair.client.onFrame((frame) => { if (frame.type === 'reply') replies.set(frame.reqId, frame); });
  let n = 0;
  const send = async (frame: Record<string, unknown>): Promise<any> => {
    const reqId = `r${++n}`;
    pair.client.send({ ...frame, reqId } as HostFrame);
    for (let i = 0; i < 400 && !replies.has(reqId); i++) await new Promise((r) => setTimeout(r, 5));
    return replies.get(reqId);
  };
  const hello = await send({ type: 'hello', protocol: { min: 1, max: 1 }, client: { name: 't', version: '0', instanceId: 'c' } });
  const epoch = hello.result.epoch as string;
  const project = (await send({ type: 'registerProject', requestId: 'reg', path: projectDir })).result.projectId as string;
  const sessionCount = () => Number((db.prepare('SELECT COUNT(*) AS n FROM ai_sessions').get() as { n: number }).n);
  let stopped = false;
  const stop = async () => { if (stopped) return; stopped = true; await host.shutdown(); db.close(); };
  cleanups.push(async () => { await stop(); rmSync(directory, { recursive: true, force: true }); });
  return { host, send, hello, epoch, project, turns, sessionCount, db, directory, stop };
}

async function waitForTurns(h: Harness, count: number) {
  for (let i = 0; i < 400 && h.turns.length < count; i++) await new Promise((r) => setTimeout(r, 5));
}

describe('provider choice on a local host', () => {
  const signedIn = async () => ({ installed: true, signIn: 'signedIn' as const });
  const unknown = async () => ({ installed: true, signIn: 'unknown' as const });

  it('without providers configured, advertises none and runs claude-code only, as before', async () => {
    const h = await makeHost();
    expect(h.hello.result.providers).toBeUndefined();
    expect(h.hello.result.capabilities).not.toContain('providers.v1');
    expect((await h.send({ type: 'listProviders' })).error.code).toBe('unknownType');
    const refused = await h.send({ type: 'createSession', requestId: 'c1', epoch: h.epoch, projectId: h.project, provider: 'openai-codex' });
    expect(refused.error.code).toBe('providerUnsupported');
    expect(h.sessionCount()).toBe(0);
  });

  it('advertises its providers, reports their status, and keeps each session on the provider it was created with', async () => {
    const h = await makeHost({ statuses: { 'claude-code': unknown, 'openai-codex': signedIn } });
    expect(h.hello.result.providers).toEqual(['claude-code', 'openai-codex']);
    expect(h.hello.result.capabilities).toContain('providers.v1');
    const listed = await h.send({ type: 'listProviders' });
    expect(listed.result.providers.map((p: HostProviderStatus) => [p.provider, p.installed, p.signIn])).toEqual([
      ['claude-code', true, 'unknown'], ['openai-codex', true, 'signedIn'],
    ]);
    const codex = await h.send({ type: 'createSession', requestId: 'c-codex', epoch: h.epoch, projectId: h.project, provider: 'openai-codex', initialPrompt: { text: 'hi' } });
    const claude = await h.send({ type: 'createSession', requestId: 'c-claude', epoch: h.epoch, projectId: h.project, provider: 'claude-code', initialPrompt: { text: 'hi' } });
    await waitForTurns(h, 2);
    await h.send({ type: 'submitPrompt', sessionId: codex.result.sessionId, epoch: h.epoch, promptId: 'p-2', text: 'again' });
    await waitForTurns(h, 3);
    const bySession = (id: string) => h.turns.filter((t) => t.sessionId === id).map((t) => t.provider);
    expect(bySession(codex.result.sessionId)).toEqual(['openai-codex', 'openai-codex']);
    expect(bySession(claude.result.sessionId)).toEqual(['claude-code']);
    const unsupported = await h.send({ type: 'createSession', requestId: 'c-x', epoch: h.epoch, projectId: h.project, provider: 'gemini' });
    expect(unsupported.error.code).toBe('providerUnsupported');
    expect(h.sessionCount()).toBe(2);
  });

  it('refuses work for a provider that is signed out or not installed, and still answers repeats of what it recorded', async () => {
    let codexStatus: 'signedIn' | 'notSignedIn' = 'signedIn';
    let claudeInstalled = true;
    const h = await makeHost({ statuses: {
      'claude-code': async () => ({ installed: claudeInstalled, signIn: 'unknown' }),
      'openai-codex': async () => (codexStatus === 'signedIn' ? { installed: true, signIn: 'signedIn' } : { installed: true, signIn: 'notSignedIn', detail: 'Run `codex login` on this host.' }),
    } });
    const created = await h.send({ type: 'createSession', requestId: 'c1', epoch: h.epoch, projectId: h.project, provider: 'openai-codex', initialPrompt: { text: 'hi' } });
    await waitForTurns(h, 1);
    const accepted = await h.send({ type: 'submitPrompt', sessionId: created.result.sessionId, epoch: h.epoch, promptId: 'p-2', text: 'again' });
    expect(accepted.ok).toBe(true);
    codexStatus = 'notSignedIn';

    const refusedCreate = await h.send({ type: 'createSession', requestId: 'c2', epoch: h.epoch, projectId: h.project, provider: 'openai-codex' });
    expect(refusedCreate.error).toMatchObject({ code: 'providerNotSignedIn', retry: 'afterState', provider: 'openai-codex', detail: 'Run `codex login` on this host.' });
    expect(h.sessionCount()).toBe(1);
    const refusedSubmit = await h.send({ type: 'submitPrompt', sessionId: created.result.sessionId, epoch: h.epoch, promptId: 'p-3', text: 'more' });
    expect(refusedSubmit.error.code).toBe('providerNotSignedIn');
    // Repeats return what was recorded, whatever the sign-in is now.
    const repeatCreate = await h.send({ type: 'createSession', requestId: 'c1', epoch: h.epoch, projectId: h.project, provider: 'openai-codex', initialPrompt: { text: 'hi' } });
    expect(repeatCreate.result).toMatchObject({ sessionId: created.result.sessionId, created: false });
    const repeatSubmit = await h.send({ type: 'submitPrompt', sessionId: created.result.sessionId, epoch: h.epoch, promptId: 'p-2', text: 'again' });
    expect(repeatSubmit.result).toMatchObject({ promptId: 'p-2', duplicate: true });

    claudeInstalled = false;
    const notInstalled = await h.send({ type: 'createSession', requestId: 'c3', epoch: h.epoch, projectId: h.project, provider: 'claude-code' });
    expect(notInstalled.error).toMatchObject({ code: 'providerUnsupported', provider: 'claude-code' });
    expect(h.sessionCount()).toBe(1);
  });

  it('answers listProviders and a signed-out refusal with the shapes the golden fixtures fix', async () => {
    const shapeOf = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.length > 0 ? [shapeOf(value[0])] : [];
      if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, shapeOf((value as Record<string, unknown>)[key])]));
      return value === null ? 'null' : typeof value;
    };
    const fixture = (name: string) => JSON.parse(readFileSync(join(fileURLToPath(new URL('.', import.meta.url)), '../../../collab-protocol/fixtures/hostSession', `${name}.json`), 'utf8'));
    const h = await makeHost({ statuses: { 'claude-code': unknown, 'openai-codex': async () => ({ installed: true, signIn: 'notSignedIn', detail: 'Run `codex login` on this host.' }) } });
    const listed = await h.send({ type: 'listProviders' });
    const { reqId: _a, ...listedShape } = listed;
    const { reqId: _b, ...listedFixture } = fixture('listProvidersReply');
    // The fixture's second entry carries `detail`; compare that entry's shape.
    expect(shapeOf(listedShape.result.providers[1])).toEqual(shapeOf(listedFixture.result.providers[1]));
    expect(shapeOf({ ...listedShape, result: {} })).toEqual(shapeOf({ ...listedFixture, result: {} }));
    const refused = await h.send({ type: 'createSession', requestId: 'c', epoch: h.epoch, projectId: h.project, provider: 'openai-codex' });
    expect(shapeOf({ ...refused, reqId: 'x' })).toEqual(shapeOf({ ...fixture('providerNotSignedInReply'), reqId: 'x' }));
  });

  it('two creates with one request id while the sign-in check is held make one session', async () => {
    const gate = deferred<void>();
    let checks = 0;
    const h = await makeHost({ statuses: {
      'claude-code': unknown,
      'openai-codex': async () => { checks += 1; await gate.promise; return { installed: true, signIn: 'signedIn' }; },
    } });
    const frame = { type: 'createSession', requestId: 'same', epoch: h.epoch, projectId: h.project, provider: 'openai-codex', initialPrompt: { text: 'once' } };
    const a = h.send(frame);
    const b = h.send(frame);
    for (let i = 0; i < 100 && checks < 1; i++) await new Promise((r) => setTimeout(r, 5));
    expect(h.sessionCount()).toBe(0);
    gate.resolve();
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.result.sessionId).toBe(rb.result.sessionId);
    expect([ra.result.created, rb.result.created].sort()).toEqual([false, true]);
    expect(h.sessionCount()).toBe(1);
    await waitForTurns(h, 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(h.turns).toHaveLength(1);
  });

  it('after Codex is removed from a host, keeps its session and queued prompts, refuses new prompts and still answers a repeated create', async () => {
    const both = { 'claude-code': unknown, 'openai-codex': signedIn };
    const first = await makeHost({ statuses: both });
    const created = await first.send({ type: 'createSession', requestId: 'c-codex', epoch: first.epoch, projectId: first.project, provider: 'openai-codex' });
    const sessionId = created.result.sessionId as string;
    // A prompt the previous process accepted and did not run.
    createQueuedPromptStore(first.db).offer({ id: 'p-left', sessionId, prompt: 'left over', createdAt: 1 });
    await first.stop();

    const second = await makeHost({ statuses: { 'claude-code': unknown }, directory: first.directory });
    expect(second.hello.result.providers).toEqual(['claude-code']);
    await new Promise((r) => setTimeout(r, 30));
    expect(second.turns).toEqual([]);
    const left = await second.send({ type: 'getOperationStatus', ops: [{ op: 'submitPrompt', sessionId, promptId: 'p-left' }] });
    expect(left.result.results[0]).toMatchObject({ recorded: true, status: 'queued' });
    const refused = await second.send({ type: 'submitPrompt', sessionId, epoch: second.epoch, promptId: 'p-new', text: 'more' });
    expect(refused.error.code).toBe('providerUnsupported');
    const repeat = await second.send({ type: 'createSession', requestId: 'c-codex', epoch: second.epoch, projectId: second.project, provider: 'openai-codex' });
    expect(repeat.result).toMatchObject({ sessionId, created: false });
    expect(second.sessionCount()).toBe(1);
    expect((second.db.prepare('SELECT provider FROM ai_sessions WHERE id = ?').get(sessionId) as { provider: string }).provider).toBe('openai-codex');
    expect(createQueuedPromptStore(second.db).get('p-left')).toMatchObject({ status: 'pending' });
    expect(createQueuedPromptStore(second.db).get('p-new')).toBeNull();
  });

  it('ends the provider checks with the host', async () => {
    const close = vi.fn(async () => {});
    const h = await makeHost({ statuses: { 'claude-code': unknown }, close });
    await h.stop();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('a sign-out during a held check refuses the create and writes nothing', async () => {
    const gate = deferred<Omit<HostProviderStatus, 'provider' | 'checkedAt'>>();
    const h = await makeHost({ statuses: { 'claude-code': unknown, 'openai-codex': () => gate.promise } });
    const pending = h.send({ type: 'createSession', requestId: 'held', epoch: h.epoch, projectId: h.project, provider: 'openai-codex' });
    await new Promise((r) => setTimeout(r, 20));
    gate.resolve({ installed: true, signIn: 'notSignedIn' });
    expect((await pending).error.code).toBe('providerNotSignedIn');
    expect(h.sessionCount()).toBe(0);
    expect((await h.send({ type: 'getOperationStatus', ops: [{ op: 'createSession', requestId: 'held' }] })).result.results[0]).toMatchObject({ recorded: false });
  });
});
