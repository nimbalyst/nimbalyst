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
import { answerPromptText } from '../serve/decisionBroker.js';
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

type HostRunTurn = Parameters<typeof createLocalHost>[0]['runTurn'];

async function makeHost(options: { statuses?: Record<string, () => Promise<Omit<HostProviderStatus, 'provider' | 'checkedAt'>>>; directory?: string; close?: () => Promise<void>; runTurn?: HostRunTurn } = {}) {
  const directory = options.directory ?? mkdtempSync(join(tmpdir(), 'nimbalyst-host-providers-'));
  const stateDir = join(directory, 'state');
  mkdirSync(stateDir, { mode: 0o700, recursive: true });
  const projectDir = join(directory, 'project');
  mkdirSync(projectDir, { recursive: true });
  const db = openDatabase(join(directory, 'nimbalyst.sqlite')).db;
  const sessionStore = createNodeSessionStore(db);
  const turns: Array<{ sessionId: string; provider: string | undefined; prompt?: string }> = [];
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
      // The provider the route passed, not one the runner read for itself.
      turns.push({ sessionId: input.sessionId, provider: input.provider, prompt: input.prompt });
      if (options.runTurn) return options.runTurn(input);
      input.onTurnStarted({ cancel: async () => {} });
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

/**
 * A Codex-style question on a local host: raised through the turn's sink,
 * answered through `turn/steer` while its turn runs, and closed `turnEnded`
 * when the turn's stream ends (what `OpenAICodexProvider` does in its
 * `finally`). The runner here plays that provider.
 */
class AskingHandle {
  readonly provider = 'openai-codex';
  readonly generation = `gen-${randomUUID()}`;
  readonly kind = 'askUserQuestion';
  readonly survivesTurn = true;
  closed: { reason: string; detail?: string } | null = null;
  steered: string[] = [];
  turnRunning = true;
  private listeners = new Set<(c: any) => void>();
  constructor(readonly sessionId: string, readonly providerRequestId: string, readonly title: string, readonly request: any) {}
  async deliver(answer: any) {
    if (!this.turnRunning) return { outcome: 'notDelivered' as const, reason: 'closed' as const };
    this.steered.push(JSON.stringify(answer));
    return { outcome: 'accepted' as const };
  }
  onClosed(cb: (c: any) => void) { if (this.closed) return () => {}; this.listeners.add(cb); return () => { this.listeners.delete(cb); }; }
  close(closure: { reason: any; detail?: string }) {
    if (this.closed) return;
    this.turnRunning = false;
    this.closed = closure;
    for (const l of [...this.listeners]) l(closure);
    this.listeners.clear();
  }
}

const RED_OR_BLUE = { questions: [{ question: 'Red or blue?', options: [{ label: 'Red' }, { label: 'Blue' }], multiSelect: false }] };

/** A runner whose prompts starting with "ask" raise one question, and whose turn then ends without waiting for it. */
function askingRunner(handles: AskingHandle[], hold?: Promise<void>): HostRunTurn {
  return async (input) => {
    let stopped = false;
    input.onTurnStarted({ cancel: async () => { stopped = true; handles.at(-1)?.close({ reason: 'aborted' }); } });
    if (input.prompt.startsWith('ask')) {
      const handle = new AskingHandle(input.sessionId, `item-${handles.length + 1}`, 'Red or blue?', RED_OR_BLUE);
      handles.push(handle);
      await input.decisionSink!.raise(handle as any);
      if (hold) await hold;
      // The stream ended (Codex stopped sleeping, or the turn was stopped).
      handle.close({ reason: stopped ? 'aborted' : 'turnEnded' });
    }
    return {};
  };
}

async function waitFor(what: string, check: () => boolean | Promise<boolean>, ms = 2_000) {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('a question that outlives the turn that asked it', () => {
  const codexOnly = { 'openai-codex': async () => ({ installed: true, signIn: 'signedIn' as const }) };

  async function askedAndEnded(options: { directory?: string } = {}) {
    const handles: AskingHandle[] = [];
    const h = await makeHost({ statuses: codexOnly, runTurn: askingRunner(handles), ...options });
    const created = await h.send({ type: 'createSession', requestId: 'c1', epoch: h.epoch, projectId: h.project, provider: 'openai-codex', initialPrompt: { text: 'ask me' } });
    const sessionId = created.result.sessionId as string;
    const state = async () => (await h.send({ type: 'getSessionState', sessionId })).result;
    await waitFor('the asking turn to end', async () => (await state()).lastTurn?.outcome === 'completed');
    return { h, handles, sessionId, state };
  }

  it('stays open after its turn ends, and the answer runs once as the next prompt', async () => {
    const { h, handles, sessionId, state } = await askedAndEnded();
    const after = await state();
    expect(after.decisions).toHaveLength(1);
    expect(after.decisions[0]).toMatchObject({ kind: 'askUserQuestion', state: 'open', title: 'Red or blue?' });
    expect(after.status).toBe('waiting');
    expect(after.turn).toBeNull();
    const decisionId = after.decisions[0].decisionId as string;

    const answered = await h.send({ type: 'answerDecision', epoch: h.epoch, sessionId, decisionId, answerId: 'a1', answer: { type: 'answer', value: { answers: { 'Red or blue?': 'Blue' } } } });
    expect(answered.error).toBeUndefined();
    expect(answered.result).toMatchObject({ outcome: 'applied', state: 'answered' });
    const second = await h.send({ type: 'answerDecision', epoch: h.epoch, sessionId, decisionId, answerId: 'a2', answer: { type: 'answer', value: { answers: { 'Red or blue?': 'Red' } } } });
    expect(second.error).toMatchObject({ code: 'decisionClosed', state: 'answered' });

    await waitForTurns(h, 2);
    await waitFor('the answer turn to end', async () => (await state()).lastTurn?.promptId === `decision:${decisionId}`);
    expect(h.turns.map((t) => t.prompt)).toEqual(['ask me', expect.stringContaining('Blue')]);
    expect(h.turns[1].prompt).toContain('Red or blue?');
    expect(handles[0].steered).toEqual([]);
    const ended = await state();
    expect(ended.decisions).toEqual([]);
    expect(ended.status).toBe('idle');
    const status = await h.send({ type: 'getOperationStatus', ops: [{ op: 'answerDecision', sessionId, decisionId, answerId: 'a1' }, { op: 'submitPrompt', sessionId, promptId: `decision:${decisionId}` }] });
    expect(status.result.results[0]).toMatchObject({ outcome: 'applied', decisionState: 'answered' });
    expect(status.result.results[1]).toMatchObject({ recorded: true, status: 'completed' });
    await new Promise((r) => setTimeout(r, 30));
    expect(h.turns).toHaveLength(2);
  });
});

describe('a question that outlives its turn: restarts, races, order and stop', () => {
  const codexOnly = { 'openai-codex': async () => ({ installed: true, signIn: 'signedIn' as const }) };
  const BLUE = { type: 'answer', value: { answers: { 'Red or blue?': 'Blue' } } };

  /** Prompts named in `gates` wait for their gate (or a stop); "ask" prompts raise a question first. */
  function gatedRunner(handles: AskingHandle[], gates: Map<string, Promise<void>>): HostRunTurn {
    return async (input) => {
      let stop!: () => void;
      const stopped = new Promise<void>((r) => { stop = r; });
      let wasStopped = false;
      let handle: AskingHandle | undefined;
      input.onTurnStarted({ cancel: async () => { wasStopped = true; handle?.close({ reason: 'aborted' }); stop(); } });
      if (input.prompt.startsWith('ask')) {
        handle = new AskingHandle(input.sessionId, `item-${handles.length + 1}`, 'Red or blue?', RED_OR_BLUE);
        handles.push(handle);
        await input.decisionSink!.raise(handle as any);
        // The provider's turn ended (Codex stopped sleeping) while the host is
        // still finishing it: the next prompt has not started yet.
        if (input.prompt.startsWith('ask-linger')) handle.close({ reason: 'turnEnded' });
      }
      const gate = gates.get(input.prompt);
      if (gate) await Promise.race([gate, stopped]);
      handle?.close({ reason: wasStopped ? 'aborted' : 'turnEnded' });
      return {};
    };
  }

  async function start(h: Harness) {
    const created = await h.send({ type: 'createSession', requestId: 'c1', epoch: h.epoch, projectId: h.project, provider: 'openai-codex', initialPrompt: { text: 'ask me' } });
    return created.result.sessionId as string;
  }
  const stateOf = async (h: Harness, sessionId: string) => (await h.send({ type: 'getSessionState', sessionId })).result;
  const answer = (h: Harness, sessionId: string, decisionId: string, answerId: string, value: unknown = BLUE) =>
    h.send({ type: 'answerDecision', epoch: h.epoch, sessionId, decisionId, answerId, answer: value });

  it('answered while its turn still runs, it is steered into that turn and no prompt is queued', async () => {
    const handles: AskingHandle[] = [];
    const release = deferred<void>();
    const h = await makeHost({ statuses: codexOnly, runTurn: gatedRunner(handles, new Map([['ask me', release.promise]])) });
    const sessionId = await start(h);
    await waitFor('the question', async () => (await stateOf(h, sessionId)).decisions?.length === 1);
    const live = await stateOf(h, sessionId);
    expect(live.status).toBe('waiting');
    const decisionId = live.decisions[0].decisionId;
    expect((await answer(h, sessionId, decisionId, 'a1')).result).toMatchObject({ outcome: 'applied', state: 'answered' });
    expect(handles[0].steered).toHaveLength(1);
    release.resolve();
    await waitFor('the turn to end', async () => (await stateOf(h, sessionId)).lastTurn?.outcome === 'completed');
    await new Promise((r) => setTimeout(r, 30));
    expect(h.turns.map((t) => t.prompt)).toEqual(['ask me']);
    expect(createQueuedPromptStore(h.db).get(`decision:${decisionId}`)).toBeNull();
  });

  it('two answers racing after the turn ended: one is applied, the other refused, one turn runs', async () => {
    const handles: AskingHandle[] = [];
    const h = await makeHost({ statuses: codexOnly, runTurn: gatedRunner(handles, new Map()) });
    const sessionId = await start(h);
    await waitFor('the asking turn to end', async () => (await stateOf(h, sessionId)).lastTurn?.outcome === 'completed');
    const decisionId = (await stateOf(h, sessionId)).decisions[0].decisionId;
    const [a, b] = await Promise.all([
      answer(h, sessionId, decisionId, 'a1'),
      answer(h, sessionId, decisionId, 'a2', { type: 'answer', value: { answers: { 'Red or blue?': 'Red' } } }),
    ]);
    const outcomes = [a, b].map((r) => r.result?.outcome ?? r.error?.code).sort();
    expect(outcomes).toEqual(['applied', 'decisionClosed']);
    await waitForTurns(h, 2);
    await new Promise((r) => setTimeout(r, 30));
    expect(h.turns).toHaveLength(2);
    const winner = a.result ? 'Blue' : 'Red';
    expect(h.turns[1].prompt).toContain(`My answer: ${winner}`);
  });

  it('an answer runs ahead of prompts already queued, after the turn that is running', async () => {
    const handles: AskingHandle[] = [];
    const release = deferred<void>();
    const h = await makeHost({ statuses: codexOnly, runTurn: gatedRunner(handles, new Map([['ask-linger me', release.promise]])) });
    const created = await h.send({ type: 'createSession', requestId: 'c1', epoch: h.epoch, projectId: h.project, provider: 'openai-codex', initialPrompt: { text: 'ask-linger me' } });
    const sessionId = created.result.sessionId as string;
    await waitFor('the question', async () => (await stateOf(h, sessionId)).decisions?.length === 1);
    await h.send({ type: 'submitPrompt', sessionId, epoch: h.epoch, promptId: 'p-later', text: 'later' });
    const during = await stateOf(h, sessionId);
    expect(during.turn?.promptId).toBe(created.result.initialPromptId);
    const decisionId = during.decisions[0].decisionId;
    // The provider's turn is gone, so the answer is queued, not steered.
    expect((await answer(h, sessionId, decisionId, 'a1')).result).toMatchObject({ outcome: 'applied' });
    expect(handles[0].steered).toEqual([]);
    expect((await stateOf(h, sessionId)).queue.map((q: { promptId: string }) => q.promptId)).toEqual([`decision:${decisionId}`, 'p-later']);
    release.resolve();
    await waitForTurns(h, 3);
    expect(h.turns.map((t) => t.prompt.split('\n')[0])).toEqual(['ask-linger me', 'You asked me: "Red or blue?"', 'later']);
  });

  it('a stop by the person while the question is open closes it as before', async () => {
    const handles: AskingHandle[] = [];
    const never = new Promise<void>(() => {});
    const h = await makeHost({ statuses: codexOnly, runTurn: gatedRunner(handles, new Map([['ask me', never]])) });
    const sessionId = await start(h);
    await waitFor('the question', async () => (await stateOf(h, sessionId)).decisions?.length === 1);
    const { decisionId, promptId } = (await stateOf(h, sessionId)).decisions[0];
    expect((await h.send({ type: 'stop', sessionId, epoch: h.epoch, promptId })).result).toMatchObject({ stopped: true });
    await waitFor('the turn to end', async () => (await stateOf(h, sessionId)).turn === null);
    const after = await stateOf(h, sessionId);
    expect(after.decisions).toEqual([]);
    expect(after.status).toBe('idle');
    expect((await answer(h, sessionId, decisionId, 'a1')).error).toMatchObject({ code: 'decisionClosed', state: 'cancelled' });
    expect(h.turns).toHaveLength(1);
  });

  it('answered, then a clean shutdown before the answer runs: it runs once on the next host', async () => {
    const handles: AskingHandle[] = [];
    const first = await makeHost({ statuses: codexOnly, runTurn: gatedRunner(handles, new Map([['ask-linger me', new Promise<void>(() => {})]])) });
    const created = await first.send({ type: 'createSession', requestId: 'c1', epoch: first.epoch, projectId: first.project, provider: 'openai-codex', initialPrompt: { text: 'ask-linger me' } });
    const sessionId = created.result.sessionId as string;
    await waitFor('the question', async () => (await stateOf(first, sessionId)).decisions?.length === 1);
    const decisionId = (await stateOf(first, sessionId)).decisions[0].decisionId;
    // Queued behind the turn the host is still finishing.
    expect((await answer(first, sessionId, decisionId, 'a1')).result).toMatchObject({ outcome: 'applied' });
    await first.stop();
    expect(first.turns.map((t) => t.prompt)).toEqual(['ask-linger me']);

    const second = await makeHost({ statuses: codexOnly, runTurn: gatedRunner([], new Map()), directory: first.directory });
    await waitForTurns(second, 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(second.turns.map((t) => t.prompt.split('\n')[0])).toEqual(['You asked me: "Red or blue?"']);
    const status = await second.send({ type: 'getOperationStatus', ops: [{ op: 'answerDecision', sessionId, decisionId, answerId: 'a1' }] });
    expect(status.result.results[0]).toMatchObject({ outcome: 'applied', decisionState: 'answered' });
    expect((await answer(second, sessionId, decisionId, 'a2')).error).toMatchObject({ code: 'decisionClosed', state: 'answered' });
  });

  it('stored state reopened by a second host while the answer prompt runs: that prompt fails as interrupted and never runs again', async () => {
    const handles: AskingHandle[] = [];
    // The answer's turn never returns, as if the process died during it.
    const hang = new Map([[answerPromptText(RED_OR_BLUE, BLUE as any), new Promise<void>(() => {})]]);
    const first = await makeHost({ statuses: codexOnly, runTurn: gatedRunner(handles, hang) });
    const sessionId = await start(first);
    await waitFor('the asking turn to end', async () => (await stateOf(first, sessionId)).lastTurn?.outcome === 'completed');
    const decisionId = (await stateOf(first, sessionId)).decisions[0].decisionId;
    const answerPrompt = `decision:${decisionId}`;
    expect((await answer(first, sessionId, decisionId, 'a1')).result).toMatchObject({ outcome: 'applied' });
    await waitFor('the answer turn', async () => (await stateOf(first, sessionId)).turn?.promptId === answerPrompt);

    // A second process on the same database, without the first shutting down.
    const second = await makeHost({ statuses: codexOnly, runTurn: gatedRunner([], new Map()), directory: first.directory });
    await new Promise((r) => setTimeout(r, 50));
    expect(second.turns).toEqual([]);
    expect(createQueuedPromptStore(second.db).get(answerPrompt)).toMatchObject({ status: 'failed' });
    expect((await stateOf(second, sessionId)).lastTurn).toMatchObject({ promptId: answerPrompt, outcome: 'interrupted' });
    expect((await answer(second, sessionId, decisionId, 'a2')).error).toMatchObject({ code: 'decisionClosed', state: 'answered' });
  });

  it('an answer whose prompt the queue claimed before the host stopped is reported interrupted, never re-run (stored boundary)', async () => {
    const handles: AskingHandle[] = [];
    const first = await makeHost({ statuses: codexOnly, runTurn: gatedRunner(handles, new Map([['ask-linger me', new Promise<void>(() => {})]])) });
    const created = await first.send({ type: 'createSession', requestId: 'c1', epoch: first.epoch, projectId: first.project, provider: 'openai-codex', initialPrompt: { text: 'ask-linger me' } });
    const sessionId = created.result.sessionId as string;
    await waitFor('the question', async () => (await stateOf(first, sessionId)).decisions?.length === 1);
    const decisionId = (await stateOf(first, sessionId)).decisions[0].decisionId;
    const answerPrompt = `decision:${decisionId}`;
    expect((await answer(first, sessionId, decisionId, 'a1')).result).toMatchObject({ outcome: 'applied' });
    // The stored state a host leaves when it dies between the queue's claim
    // and handing the prompt to the provider.
    expect(createQueuedPromptStore(first.db).claim(answerPrompt)).toBe(true);

    const second = await makeHost({ statuses: codexOnly, runTurn: gatedRunner([], new Map()), directory: first.directory });
    const state = await stateOf(second, sessionId);
    expect(state.lastTurn).toMatchObject({ promptId: answerPrompt, outcome: 'interrupted' });
    expect(state.decisions).toEqual([]);
    const status = await second.send({ type: 'getOperationStatus', ops: [{ op: 'submitPrompt', sessionId, promptId: answerPrompt }, { op: 'answerDecision', sessionId, decisionId, answerId: 'a1' }] });
    expect(status.result.results[0]).toMatchObject({ recorded: true, status: 'interrupted' });
    expect(status.result.results[1]).toMatchObject({ outcome: 'applied', decisionState: 'answered' });
    await new Promise((r) => setTimeout(r, 30));
    expect(second.turns).toEqual([]);
    expect((await answer(second, sessionId, decisionId, 'a2')).error).toMatchObject({ code: 'decisionClosed', state: 'answered' });
  });

  it('listQueue returns the order the queue runs in: answers first', async () => {
    const handles: AskingHandle[] = [];
    const h = await makeHost({ statuses: codexOnly, runTurn: gatedRunner(handles, new Map([['ask-linger me', new Promise<void>(() => {})]])) });
    const created = await h.send({ type: 'createSession', requestId: 'c1', epoch: h.epoch, projectId: h.project, provider: 'openai-codex', initialPrompt: { text: 'ask-linger me' } });
    const sessionId = created.result.sessionId as string;
    await waitFor('the question', async () => (await stateOf(h, sessionId)).decisions?.length === 1);
    await h.send({ type: 'submitPrompt', sessionId, epoch: h.epoch, promptId: 'p-later', text: 'later' });
    const decisionId = (await stateOf(h, sessionId)).decisions[0].decisionId;
    expect((await answer(h, sessionId, decisionId, 'a1')).result).toMatchObject({ outcome: 'applied' });
    const listed = (await h.send({ type: 'listQueue', sessionId })).result.queue.map((q: { promptId: string }) => q.promptId);
    expect(listed).toEqual([`decision:${decisionId}`, 'p-later']);
    expect((await stateOf(h, sessionId)).queue.map((q: { promptId: string }) => q.promptId)).toEqual(listed);
  });

  it('asked, then a second host opens the stored state with the turn still waiting: it keeps the question open and runs its answer', async () => {
    const handles: AskingHandle[] = [];
    const first = await makeHost({ statuses: codexOnly, runTurn: gatedRunner(handles, new Map([['ask me', new Promise<void>(() => {})]])) });
    const sessionId = await start(first);
    await waitFor('the question', async () => (await stateOf(first, sessionId)).decisions?.length === 1);
    const decisionId = (await stateOf(first, sessionId)).decisions[0].decisionId;

    const second = await makeHost({ statuses: codexOnly, runTurn: gatedRunner([], new Map()), directory: first.directory });
    const recovered = await stateOf(second, sessionId);
    expect(recovered.lastTurn).toMatchObject({ outcome: 'interrupted' });
    expect(recovered.decisions).toHaveLength(1);
    expect(recovered.decisions[0]).toMatchObject({ decisionId, state: 'open' });
    expect(recovered.status).toBe('waiting');
    expect((await answer(second, sessionId, decisionId, 'a1')).result).toMatchObject({ outcome: 'applied', state: 'answered' });
    await waitForTurns(second, 1);
    expect(second.turns[0].prompt).toBe('You asked me: "Red or blue?"\n\nMy answer: Blue');
    expect(handles[0].steered).toEqual([]);
  });

  it('asked, then the host shuts down cleanly: the question survives the shutdown', async () => {
    const handles: AskingHandle[] = [];
    const first = await makeHost({ statuses: codexOnly, runTurn: gatedRunner(handles, new Map([['ask me', new Promise<void>(() => {})]])) });
    const sessionId = await start(first);
    await waitFor('the question', async () => (await stateOf(first, sessionId)).decisions?.length === 1);
    const decisionId = (await stateOf(first, sessionId)).decisions[0].decisionId;
    await first.stop();
    const second = await makeHost({ statuses: codexOnly, runTurn: gatedRunner([], new Map()), directory: first.directory });
    expect((await stateOf(second, sessionId)).decisions.map((d: { decisionId: string }) => d.decisionId)).toEqual([decisionId]);
    expect((await answer(second, sessionId, decisionId, 'a1')).result).toMatchObject({ outcome: 'applied' });
    await waitForTurns(second, 1);
    expect(second.turns).toHaveLength(1);
  });
});

describe('a new prompt skips the questions left open by earlier turns', () => {
  const codexOnly = { 'openai-codex': async () => ({ installed: true, signIn: 'signedIn' as const }) };
  const BLUE = { type: 'answer', value: { answers: { 'Red or blue?': 'Blue' } } };
  const stateOf = async (h: Harness, sessionId: string) => (await h.send({ type: 'getSessionState', sessionId })).result;
  const answer = (h: Harness, sessionId: string, decisionId: string, answerId: string) =>
    h.send({ type: 'answerDecision', epoch: h.epoch, sessionId, decisionId, answerId, answer: BLUE });
  const submit = (h: Harness, sessionId: string, promptId: string, text: string) =>
    h.send({ type: 'submitPrompt', sessionId, epoch: h.epoch, promptId, text });
  const resultRow = (h: Harness, decisionId: string) =>
    (h.db.prepare(`SELECT content FROM ai_agent_messages WHERE provider_message_id = ?`).get(`hd:res:${decisionId}`) as { content: string } | undefined)?.content;

  /** Like `gatedRunner` above: "ask" prompts raise a question; gated prompts wait for their gate or a stop. */
  function runner(handles: AskingHandle[], gates: Map<string, Promise<void>>): HostRunTurn {
    return async (input) => {
      let stop!: () => void;
      const stopped = new Promise<void>((r) => { stop = r; });
      let handle: AskingHandle | undefined;
      input.onTurnStarted({ cancel: async () => { handle?.close({ reason: 'aborted' }); stop(); } });
      if (input.prompt.startsWith('ask')) {
        handle = new AskingHandle(input.sessionId, `item-${handles.length + 1}`, 'Red or blue?', RED_OR_BLUE);
        handles.push(handle);
        await input.decisionSink!.raise(handle as any);
      }
      const gate = gates.get(input.prompt);
      if (gate) await Promise.race([gate, stopped]);
      handle?.close({ reason: 'turnEnded' });
      return {};
    };
  }

  async function asked(gates = new Map<string, Promise<void>>(), directory?: string) {
    const handles: AskingHandle[] = [];
    const h = await makeHost({ statuses: codexOnly, runTurn: runner(handles, gates), ...(directory ? { directory } : {}) });
    const created = await h.send({ type: 'createSession', requestId: 'c1', epoch: h.epoch, projectId: h.project, provider: 'openai-codex', initialPrompt: { text: 'ask me' } });
    const sessionId = created.result.sessionId as string;
    await waitFor('the question', async () => (await stateOf(h, sessionId)).decisions?.length === 1);
    const decisionId = (await stateOf(h, sessionId)).decisions[0].decisionId as string;
    return { h, handles, sessionId, decisionId };
  }

  it('closes it as skipped when the prompt starts; a later answer is refused', async () => {
    const { h, sessionId, decisionId } = await asked();
    await waitFor('the asking turn to end', async () => (await stateOf(h, sessionId)).turn === null);
    await submit(h, sessionId, 'p-new', 'something else');
    await waitForTurns(h, 2);
    await waitFor('the new turn to end', async () => (await stateOf(h, sessionId)).lastTurn?.promptId === 'p-new');
    const after = await stateOf(h, sessionId);
    expect(after.decisions).toEqual([]);
    expect(after.status).toBe('idle');
    expect((await answer(h, sessionId, decisionId, 'late')).error).toMatchObject({ code: 'decisionClosed', state: 'cancelled', reason: 'The person sent a new message instead of answering' });
    // The row the question widget reads: a structured cancel with reason `superseded` renders "Question Skipped".
    const row = JSON.parse(resultRow(h, decisionId)!);
    expect(row).toMatchObject({ type: 'nimbalyst_tool_result', is_error: true });
    expect(JSON.parse(row.result)).toMatchObject({ cancelled: true, reason: 'superseded' });
    expect(h.turns.map((t) => t.prompt)).toEqual(['ask me', 'something else']);
  });

  it('a prompt queued while the asking turn still runs leaves the question answerable until that prompt starts', async () => {
    const release = deferred<void>();
    const busy = deferred<void>();
    const { h, sessionId, decisionId } = await asked(new Map([['ask me', release.promise], ['busy', busy.promise]]));
    await submit(h, sessionId, 'p-busy', 'busy');
    await submit(h, sessionId, 'p-new', 'something else');
    expect((await stateOf(h, sessionId)).decisions.map((d: { decisionId: string }) => d.decisionId)).toEqual([decisionId]);
    release.resolve();
    await waitFor('the busy turn', async () => (await stateOf(h, sessionId)).turn?.promptId === 'p-busy');
    // The busy prompt started, so it skipped the question.
    expect((await stateOf(h, sessionId)).decisions).toEqual([]);
    busy.resolve();
    await waitForTurns(h, 3);
    expect((await answer(h, sessionId, decisionId, 'late')).error).toMatchObject({ code: 'decisionClosed', state: 'cancelled' });
  });

  it('an answer given before the next prompt starts wins: it runs first and nothing is skipped', async () => {
    const { h, sessionId, decisionId } = await asked();
    await waitFor('the asking turn to end', async () => (await stateOf(h, sessionId)).turn === null);
    expect((await answer(h, sessionId, decisionId, 'a1')).result).toMatchObject({ outcome: 'applied' });
    await submit(h, sessionId, 'p-new', 'something else');
    await waitForTurns(h, 3);
    expect(h.turns.map((t) => t.prompt.split('\n')[0])).toEqual(['ask me', 'You asked me: "Red or blue?"', 'something else']);
    expect(h.db.prepare('SELECT state FROM host_decisions WHERE decision_id = ?').get(decisionId)).toEqual({ state: 'answered' });
  });

  it('an answer and a new prompt racing: exactly one of them settles the question', async () => {
    const branches = new Set<string>();
    // Measured on this in-memory pipe: with both frames sent in the same tick
    // the answer lands before the prompt's turn starts (the prompt passes
    // several awaits first); one timer tick later the prompt's turn has
    // started and the answer lands after it.
    for (const answerAfterTick of [false, true, false, true]) {
      const { h, sessionId, decisionId } = await asked();
      await waitFor('the asking turn to end', async () => (await stateOf(h, sessionId)).turn === null);
      const submitted = submit(h, sessionId, 'p-new', 'something else');
      if (answerAfterTick) await new Promise((r) => setTimeout(r, 0));
      const [answered] = await Promise.all([answer(h, sessionId, decisionId, 'a1'), submitted]);
      branches.add(answered.result ? 'answer won' : 'prompt won');
      await waitFor('both turns', async () => {
        const s = await stateOf(h, sessionId);
        return s.turn === null && s.queue.length === 0 && h.turns.length >= 2;
      });
      await new Promise((r) => setTimeout(r, 20));
      const row = h.db.prepare('SELECT state, answer_prompt_id FROM host_decisions WHERE decision_id = ?').get(decisionId) as { state: string; answer_prompt_id: string | null };
      const answerTurns = h.turns.filter((t) => t.prompt.startsWith('You asked me')).length;
      if (answered.result) {
        expect(row).toEqual({ state: 'answered', answer_prompt_id: `decision:${decisionId}` });
        expect(answerTurns).toBe(1);
      } else {
        expect(answered.error).toMatchObject({ code: 'decisionClosed', state: 'cancelled' });
        expect(row).toEqual({ state: 'cancelled', answer_prompt_id: null });
        expect(answerTurns).toBe(0);
        expect(createQueuedPromptStore(h.db).get(`decision:${decisionId}`)).toBeNull();
      }
      await h.stop();
    }
    // Both orders occurred, so both branches above were checked.
    expect([...branches].sort()).toEqual(['answer won', 'prompt won']);
  });

  it('stored state with a prompt accepted but not started, reopened by a second host: it skips the question when it starts the prompt', async () => {
    const { h: first, sessionId, decisionId } = await asked();
    await waitFor('the asking turn to end', async () => (await stateOf(first, sessionId)).turn === null);
    // Accepted just before the host died: in the queue, never started by this host.
    createQueuedPromptStore(first.db).offer({ id: 'p-new', sessionId, prompt: 'something else', createdAt: 1 });
    expect((await stateOf(first, sessionId)).decisions.map((d: { decisionId: string }) => d.decisionId)).toEqual([decisionId]);
    const second = await makeHost({ statuses: codexOnly, runTurn: runner([], new Map()), directory: first.directory });
    await waitFor('the accepted prompt to run', async () => second.turns.length === 1);
    await waitFor('the question to close', async () => (await stateOf(second, sessionId)).decisions.length === 0);
    expect(second.turns.map((t) => t.prompt)).toEqual(['something else']);
    expect((await answer(second, sessionId, decisionId, 'late')).error).toMatchObject({ code: 'decisionClosed', state: 'cancelled' });
  });
});

describe('an accepted Stop decides the question from the stored prompt row', () => {
  const codexOnly = { 'openai-codex': async () => ({ installed: true, signIn: 'signedIn' as const }) };
  const BLUE = { type: 'answer', value: { answers: { 'Red or blue?': 'Blue' } } };
  const stateOf = async (h: Harness, sessionId: string) => (await h.send({ type: 'getSessionState', sessionId })).result;
  const answer = (h: Harness, sessionId: string, decisionId: string, answerId: string) =>
    h.send({ type: 'answerDecision', epoch: h.epoch, sessionId, decisionId, answerId, answer: BLUE });
  const stop = (h: Harness, sessionId: string, promptId: string) => h.send({ type: 'stop', sessionId, epoch: h.epoch, promptId });

  /**
   * "ask" prompts raise one question per word after "ask" ("ask two" raises
   * two). A stop is acknowledged at once, but the provider's closure of the
   * question waits for `closeGate`; the turn then ends.
   */
  function slowClosingRunner(handles: AskingHandle[], options: { closeGate?: Promise<void>; holds?: Map<string, Promise<void>> } = {}): HostRunTurn {
    return async (input) => {
      let stopped = false;
      let stopSignal!: () => void;
      const stopSeen = new Promise<void>((r) => { stopSignal = r; });
      const mine: AskingHandle[] = [];
      input.onTurnStarted({ cancel: async () => { stopped = true; stopSignal(); } });
      if (input.prompt.startsWith('ask')) {
        const count = input.prompt === 'ask two' ? 2 : 1;
        for (let i = 0; i < count; i++) {
          const handle = new AskingHandle(input.sessionId, `item-${handles.length + 1}`, 'Red or blue?', RED_OR_BLUE);
          handles.push(handle); mine.push(handle);
          await input.decisionSink!.raise(handle as any);
        }
      }
      const hold = options.holds?.get(input.prompt);
      if (hold) await Promise.race([hold, stopSeen]);
      if (stopped && options.closeGate) await options.closeGate;
      for (const handle of mine) handle.close({ reason: stopped ? 'aborted' : 'turnEnded' });
      return {};
    };
  }

  async function begin(h: Harness, text = 'ask me') {
    const created = await h.send({ type: 'createSession', requestId: 'c1', epoch: h.epoch, projectId: h.project, provider: 'openai-codex', initialPrompt: { text } });
    const sessionId = created.result.sessionId as string;
    await waitFor('the question', async () => (await stateOf(h, sessionId)).decisions?.length >= 1);
    return { sessionId, promptId: created.result.initialPromptId as string };
  }

  it('an accepted Stop, then the host is reopened from stored state before the question closed: the question is cancelled and a late answer refused', async () => {
    const never = new Promise<void>(() => {});
    // Released after the test, so the first host's shutdown is not held by its turn.
    const closeGate = deferred<void>();
    cleanups.unshift(() => closeGate.resolve());
    const first = await makeHost({ statuses: codexOnly, runTurn: slowClosingRunner([], { closeGate: closeGate.promise, holds: new Map([['ask me', never]]) }) });
    const { sessionId, promptId } = await begin(first);
    const decisionId = (await stateOf(first, sessionId)).decisions[0].decisionId;
    expect((await stop(first, sessionId, promptId)).result).toMatchObject({ stopped: true });
    // The provider has not closed the question; the stop is in the prompt row only.
    expect(createQueuedPromptStore(first.db).get(promptId)).toMatchObject({ status: 'failed', errorMessage: 'Stopped by the user' });
    expect((first.db.prepare('SELECT state FROM host_decisions WHERE decision_id = ?').get(decisionId) as { state: string }).state).toBe('open');

    const second = await makeHost({ statuses: codexOnly, runTurn: slowClosingRunner([]), directory: first.directory });
    expect((await stateOf(second, sessionId)).decisions).toEqual([]);
    expect((await answer(second, sessionId, decisionId, 'late')).error).toMatchObject({ code: 'decisionClosed', state: 'cancelled' });
    await new Promise((r) => setTimeout(r, 30));
    expect(second.turns).toEqual([]);
  });
});

/**
 * Stop against answer, every path an answer can take (Fix round 2, the
 * consult's host-level table). One scripted provider: its `deliver` can be
 * held on a gate with a scripted outcome, and its closure after a stop can be
 * held on another gate.
 */
describe('Stop against answer: every entry path by stop pattern by closure timing', () => {
  const codexOnly = { 'openai-codex': async () => ({ installed: true, signIn: 'signedIn' as const }) };
  type Outcome = 'accepted' | 'closed' | 'invalid' | 'indeterminate';

  class TableHandle {
    readonly provider = 'openai-codex';
    readonly generation = `gen-${randomUUID()}`;
    closed: { reason: string } | null = null;
    deliverCount = 0;
    deliverEntered = deferred<void>();
    private listeners = new Set<(c: any) => void>();
    constructor(
      readonly sessionId: string,
      readonly providerRequestId: string,
      readonly kind: string,
      readonly title: string,
      readonly request: any,
      readonly survivesTurn: boolean,
      private readonly script: { outcome: Outcome; gate?: Promise<void> },
    ) {}
    async deliver(_answer: unknown) {
      if (this.closed) return { outcome: 'notDelivered' as const, reason: 'closed' as const };
      this.deliverCount += 1;
      this.deliverEntered.resolve();
      if (this.script.gate) await this.script.gate;
      switch (this.script.outcome) {
        case 'accepted': return { outcome: 'accepted' as const };
        case 'indeterminate': return { outcome: 'indeterminate' as const, reason: 'no reply' };
        case 'invalid': return { outcome: 'notDelivered' as const, reason: 'invalid' as const, detail: 'refused' };
        case 'closed':
          // As the Codex adapter does for a refused steer: the turn is gone.
          this.close({ reason: 'turnEnded' });
          return { outcome: 'notDelivered' as const, reason: 'closed' as const };
      }
    }
    onClosed(cb: (c: any) => void) { if (this.closed) return () => {}; this.listeners.add(cb); return () => { this.listeners.delete(cb); }; }
    close(closure: { reason: string }) {
      if (this.closed) return;
      this.closed = closure;
      for (const l of [...this.listeners]) l(closure);
      this.listeners.clear();
    }
  }

  type Row = {
    n: number;
    path: 'live' | 'refused-steer' | 'refused-invalid' | 'orphan' | 'reopened-host' | 'retry-same-id' | 'later-turn';
    stop: 'none' | 'single' | 'duplicate' | 'during-deliver' | 'later-turn';
    closure: 'immediate' | 'delayed' | 'never' | 'before-stop';
    survives: boolean;
    outcome?: Outcome;
    expect: { reply: string; state?: string; deliveries: number; queued: number; turns?: number };
  };

  const rows: Row[] = [
    { n: 1, path: 'live', stop: 'none', closure: 'delayed', survives: true, expect: { reply: 'applied', state: 'answered', deliveries: 1, queued: 0, turns: 1 } },
    { n: 2, path: 'live', stop: 'single', closure: 'delayed', survives: true, expect: { reply: 'decisionClosed', state: 'cancelled', deliveries: 0, queued: 0, turns: 1 } },
    { n: 3, path: 'live', stop: 'duplicate', closure: 'delayed', survives: true, expect: { reply: 'decisionClosed', state: 'cancelled', deliveries: 0, queued: 0, turns: 1 } },
    { n: 4, path: 'live', stop: 'single', closure: 'delayed', survives: false, expect: { reply: 'decisionClosed', state: 'cancelled', deliveries: 0, queued: 0, turns: 1 } },
    { n: 5, path: 'live', stop: 'single', closure: 'immediate', survives: true, expect: { reply: 'decisionClosed', state: 'cancelled', deliveries: 0, queued: 0, turns: 1 } },
    { n: 6, path: 'refused-steer', stop: 'none', closure: 'immediate', survives: true, outcome: 'closed', expect: { reply: 'applied', state: 'answered', deliveries: 1, queued: 1, turns: 2 } },
    { n: 7, path: 'refused-steer', stop: 'during-deliver', closure: 'delayed', survives: true, outcome: 'closed', expect: { reply: 'decisionClosed', state: 'cancelled', deliveries: 1, queued: 0, turns: 1 } },
    { n: 8, path: 'refused-invalid', stop: 'during-deliver', closure: 'delayed', survives: true, outcome: 'invalid', expect: { reply: 'decisionClosed', state: 'cancelled', deliveries: 1, queued: 0, turns: 1 } },
    { n: 9, path: 'live', stop: 'during-deliver', closure: 'delayed', survives: true, outcome: 'accepted', expect: { reply: 'applied', state: 'answered', deliveries: 1, queued: 0, turns: 1 } },
    { n: 10, path: 'live', stop: 'during-deliver', closure: 'delayed', survives: true, outcome: 'indeterminate', expect: { reply: 'appliedUnknown', state: 'unknown', deliveries: 1, queued: 0, turns: 1 } },
    { n: 11, path: 'orphan', stop: 'single', closure: 'before-stop', survives: true, expect: { reply: 'decisionClosed', state: 'cancelled', deliveries: 0, queued: 0, turns: 1 } },
    { n: 12, path: 'orphan', stop: 'duplicate', closure: 'before-stop', survives: true, expect: { reply: 'decisionClosed', state: 'cancelled', deliveries: 0, queued: 0, turns: 1 } },
    { n: 13, path: 'reopened-host', stop: 'single', closure: 'never', survives: true, expect: { reply: 'decisionClosed', state: 'cancelled', deliveries: 0, queued: 0, turns: 0 } },
    { n: 14, path: 'reopened-host', stop: 'none', closure: 'never', survives: true, expect: { reply: 'applied', state: 'answered', deliveries: 0, queued: 1, turns: 1 } },
    { n: 15, path: 'later-turn', stop: 'later-turn', closure: 'before-stop', survives: true, expect: { reply: 'applied', state: 'answered', deliveries: 0, queued: 2, turns: 3 } },
    { n: 16, path: 'retry-same-id', stop: 'single', closure: 'delayed', survives: true, expect: { reply: 'decisionClosed', state: 'cancelled', deliveries: 0, queued: 0, turns: 1 } },
  ];

  it.each(rows.map((r) => [`${r.n}: ${r.path} / ${r.stop} / ${r.closure} / survives ${r.survives}`, r] as const))('%s', async (_label, row) => {
    const handles: TableHandle[] = [];
    const deliverGate = deferred<void>();
    const closeGate = deferred<void>();
    const askHold = deferred<void>();
    cleanups.unshift(() => { deliverGate.resolve(); closeGate.resolve(); askHold.resolve(); });
    const asksTwo = row.path === 'later-turn';
    const lingers = row.closure === 'before-stop';
    const plan = !row.survives;
    const runner: HostRunTurn = async (input) => {
      let stopped = false;
      let stopSeen!: () => void;
      const stoppedP = new Promise<void>((r) => { stopSeen = r; });
      const mine: TableHandle[] = [];
      input.onTurnStarted({ cancel: async () => {
        stopped = true;
        if (row.closure === 'immediate') for (const h of mine) h.close({ reason: 'aborted' });
        stopSeen();
      } });
      if (input.prompt === 'ask') {
        for (let i = 0; i < (asksTwo ? 2 : 1); i++) {
          const handle = plan
            ? new TableHandle(input.sessionId, `item-${handles.length + 1}`, 'exitPlanMode', 'Plan', { plan: '# P', planFilePath: '/p.md' }, false, { outcome: row.outcome ?? 'accepted', gate: row.stop === 'during-deliver' ? deliverGate.promise : undefined })
            : new TableHandle(input.sessionId, `item-${handles.length + 1}`, 'askUserQuestion', 'Red or blue?', RED_OR_BLUE, true, { outcome: row.outcome ?? 'accepted', gate: row.stop === 'during-deliver' ? deliverGate.promise : undefined });
          handles.push(handle); mine.push(handle);
          await input.decisionSink!.raise(handle as any);
          if (lingers) handle.close({ reason: 'turnEnded' });
        }
        // The asking turn stays running until released or stopped.
        if (!lingers || row.stop !== 'none') await Promise.race([askHold.promise, stoppedP]);
      } else if (input.prompt.startsWith('You asked me') && row.path === 'later-turn' && h.turns.length === 2) {
        // The first answer's turn: held until it is stopped.
        await stoppedP;
      }
      if (stopped && row.closure !== 'immediate') await closeGate.promise;
      for (const handle of mine) handle.close({ reason: stopped ? 'aborted' : 'turnEnded' });
      return {};
    };
    const h = await makeHost({ statuses: codexOnly, runTurn: runner });
    const stateOf = async (host: Harness = h) => (await host.send({ type: 'getSessionState', sessionId })).result;
    const answerValue = plan ? { approved: true } : { answers: { 'Red or blue?': 'Blue' } };
    const answer = (host: Harness, decisionId: string, answerId: string) =>
      host.send({ type: 'answerDecision', epoch: host.epoch, sessionId, decisionId, answerId, answer: { type: 'answer', value: answerValue } });
    const stop = (host: Harness, promptId: string) => host.send({ type: 'stop', sessionId, epoch: host.epoch, promptId });
    const answerRows = (host: Harness) => (host.db.prepare(`SELECT COUNT(*) AS n FROM queued_prompts WHERE id LIKE 'decision:%'`).get() as { n: number }).n;
    const replyKind = (r: any) => r.result?.outcome ?? r.error?.code;

    const created = await h.send({ type: 'createSession', requestId: 'c1', epoch: h.epoch, projectId: h.project, provider: 'openai-codex', initialPrompt: { text: 'ask' } });
    const sessionId = created.result.sessionId as string;
    const askPrompt = created.result.initialPromptId as string;
    await waitFor('the question', async () => (await stateOf()).decisions?.length === (asksTwo ? 2 : 1));
    const decisionId = (await stateOf()).decisions[0].decisionId as string;
    const deliveries = () => handles.reduce((n, x) => n + x.deliverCount, 0);

    let reply: any;
    let host = h;
    if (row.path === 'reopened-host') {
      if (row.stop === 'single') expect((await stop(h, askPrompt)).result).toMatchObject({ stopped: true });
      host = await makeHost({ statuses: codexOnly, runTurn: async (input) => { input.onTurnStarted({ cancel: async () => {} }); return {}; }, directory: h.directory });
      reply = await answer(host, decisionId, 'a1');
    } else if (row.path === 'later-turn') {
      // Two questions; the turn ends; the first is answered; its answer turn is stopped.
      askHold.resolve();
      await waitFor('the asking turn to end', async () => (await stateOf()).turn === null);
      const [, q2] = (await stateOf()).decisions.map((d: { decisionId: string }) => d.decisionId);
      expect(replyKind(await answer(h, decisionId, 'a1'))).toBe('applied');
      await waitFor('the answer turn', async () => (await stateOf()).turn?.promptId === `decision:${decisionId}`);
      expect((await stop(h, `decision:${decisionId}`)).result).toMatchObject({ stopped: true });
      closeGate.resolve();
      await waitFor('the answer turn to end', async () => (await stateOf()).turn === null);
      expect((await stateOf()).decisions.map((d: { decisionId: string }) => d.decisionId)).toEqual([q2]);
      reply = await answer(h, q2, 'a2');
      await waitForTurns(h, 3);
      expect(replyKind(reply)).toBe(row.expect.reply);
      expect(answerRows(h)).toBe(row.expect.queued);
      return;
    } else if (row.stop === 'during-deliver') {
      const pending = answer(h, decisionId, 'a1');
      await within(handles[0].deliverEntered.promise, 2_000, 'deliver entered');
      expect((await stop(h, askPrompt)).result).toMatchObject({ stopped: true });
      deliverGate.resolve();
      reply = await pending;
      if (row.path === 'refused-invalid') {
        // A valid retry after the refusal must not be handed over again.
        const retry = await answer(h, decisionId, 'a2');
        expect(replyKind(retry)).toBe('decisionClosed');
      }
    } else {
      if (row.stop === 'single' || row.stop === 'duplicate') expect((await stop(h, askPrompt)).result).toMatchObject({ stopped: true });
      if (row.stop === 'duplicate') expect((await stop(h, askPrompt)).result).toMatchObject({ stopped: false });
      if (row.closure === 'immediate' && row.stop !== 'none') await waitFor('the turn to end', async () => (await stateOf()).turn === null);
      reply = await answer(h, decisionId, 'a1');
      if (row.path === 'retry-same-id') {
        const again = await answer(h, decisionId, 'a1');
        expect(replyKind(again)).toBe(replyKind(reply));
      }
      if (row.stop === 'none' && row.path === 'live') askHold.resolve();
    }

    expect(replyKind(reply)).toBe(row.expect.reply);
    if (row.expect.reply === 'decisionClosed') expect(reply.error.state).toBe(row.expect.state);
    expect(deliveries()).toBe(row.expect.deliveries);
    // Everything settles: the provider closes, the turn ends, an answer prompt runs.
    closeGate.resolve();
    askHold.resolve();
    await waitFor('quiet', async () => { const s = await stateOf(host); return s.turn === null && s.queue.length === 0; });
    await new Promise((r) => setTimeout(r, 20));
    const stored = host.db.prepare('SELECT state FROM host_decisions WHERE decision_id = ?').get(decisionId) as { state: string };
    expect(stored.state).toBe(row.expect.state);
    expect(answerRows(host)).toBe(row.expect.queued);
    if (row.expect.state !== 'answered' || row.expect.queued === 0) expect((await stateOf(host)).decisions).toEqual([]);
    if (row.expect.turns !== undefined) expect(host.turns.length).toBe(row.expect.turns);
    if (row.n === 10) expect(replyKind(await answer(h, decisionId, 'a3'))).toBe('decisionClosed');
  });
});
