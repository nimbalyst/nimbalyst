// @vitest-environment node
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeProcessTable, settleFake, type FakeProcessTable } from '../../../runtime/src/ai/server/protocols/__tests__/fakeProcessTable';

/**
 * The Codex sign-in check against a fake process table that hands every
 * reaped id to an unrelated process before the `exit` callback runs. A signal
 * of any kind (0 included) at an unrelated id fails the test. No real process
 * starts; the real processes are in hostProviders.test.ts.
 */

const h = vi.hoisted(() => ({ table: null as null | { spawnForParent: (...args: any[]) => unknown } }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: (...args: any[]) => (h.table ? h.table.spawnForParent(...args) : (actual.spawn as any)(...args)) };
});

// The node tests load the runtime from dist-node, which the child_process mock
// does not reach; the supervisor module comes from source here so it does.
vi.mock('@nimbalyst/runtime/ai/server/protocols/supervisedProcess', () => import('../../../runtime/src/ai/server/protocols/supervisedProcess'));

import { checkCodexSignIn, createOwnedCheckChildren } from '../host/codexDeps.js';

// The check imports this on first use. Loaded here, so that real work is not
// racing the bounded number of turns `settled` waits on a busy machine.
beforeAll(async () => { await import('@nimbalyst/runtime/ai/server/protocols/supervisedProcess'); });

let table: FakeProcessTable;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  table = createFakeProcessTable();
  h.table = table;
  vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => table.killForParent(pid, signal)) as typeof process.kill);
});
afterEach(() => {
  h.table = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Advance the fake clock in small steps, letting the table's event chains run between them. */
async function advance(ms: number, step = 20): Promise<void> {
  for (let t = 0; t < ms; t += step) { await vi.advanceTimersByTimeAsync(step); await settleFake(4); }
}

/** The check's result, letting its event chains run until it settles. */
async function settled<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  void promise.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 400 && !done; i++) {
    await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
    await settleFake(4);
    if (!done) await new Promise((resolve) => setImmediate(resolve));
  }
  if (!done) throw new Error('the check did not settle in the modelled run');
  return promise;
}

const answering = (onSigterm: 'exit' | 'ignore' = 'exit') => ({
  onSigterm,
  onLine: (line: string, io: { print(text: string): void }) => {
    const frame = JSON.parse(line) as { id?: number };
    if (frame.id === 1) io.print(`${JSON.stringify({ id: 1, result: {} })}\n`);
    if (frame.id === 2) io.print(`${JSON.stringify({ id: 2, result: { account: { type: 'chatgpt' } } })}\n`);
  },
});

describe('Codex sign-in check, against a fake process table', () => {
  it('signals no id that was reaped and handed to someone else, after an answer', async () => {
    table.behaviors.set('codex', answering());
    const owned = createOwnedCheckChildren();
    const check = checkCodexSignIn({ binary: '/fake/codex', env: { PATH: '/usr/bin' }, cwd: '/tmp', timeoutMs: 1_000, killGraceMs: 200, owned });
    expect(await settled(check)).toEqual({ installed: true, signIn: 'signedIn' });
    await advance(1_500);
    await owned.closeAll();
    expect(table.violations).toEqual([]);
    expect(table.running()).toEqual([]);
    expect(owned.size).toBe(0);
  });

  it('after a timeout, ends a Codex that ignores SIGTERM and its descendants through the supervisor, and signals nothing from here', async () => {
    table.behaviors.set('codex', { onSigterm: 'ignore', onStdinEnd: 'ignore', descendants: 2 });
    const owned = createOwnedCheckChildren();
    const check = checkCodexSignIn({ binary: '/fake/codex', env: { PATH: '/usr/bin' }, cwd: '/tmp', timeoutMs: 1_000, killGraceMs: 200, owned });
    const result = settled(check);
    await advance(1_100);
    expect(await result).toMatchObject({ installed: true, signIn: 'unknown' });
    await advance(1_500);
    await owned.closeAll();
    expect(table.violations).toEqual([]);
    expect(table.signals.filter((s) => s.by === 'parent')).toEqual([]);
    expect(table.running()).toEqual([]);
  });

  it('host shutdown during a check: everything ends, and nothing is signalled once the supervisor has gone', async () => {
    table.behaviors.set('codex', { onSigterm: 'ignore', onStdinEnd: 'ignore', descendants: 1 });
    const owned = createOwnedCheckChildren();
    const check = checkCodexSignIn({ binary: '/fake/codex', env: { PATH: '/usr/bin' }, cwd: '/tmp', timeoutMs: 60_000, killGraceMs: 200, owned });
    await settled(Promise.race([check, new Promise((resolve) => setImmediate(resolve))]));
    for (let i = 0; i < 50 && !table.alive('codex'); i++) await settleFake();
    expect(table.alive('codex')).toBe(true);
    const closing = owned.closeAll();
    await advance(2_000);
    await closing;
    expect(await settled(check)).toEqual({ installed: true, signIn: 'unknown', detail: 'Codex exited before answering its sign-in check.' });
    expect(table.violations).toEqual([]);
    expect(table.signals.filter((s) => s.by === 'parent')).toEqual([]);
    expect(table.running()).toEqual([]);
    expect(owned.size).toBe(0);
  });
});
