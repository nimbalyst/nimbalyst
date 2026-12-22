// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeProcessTable, settleFake, type FakeProcessTable } from './fakeProcessTable';

/**
 * Who may signal what, against a fake process table that hands every reaped
 * id to an unrelated process before the `exit` callback runs. A signal of any
 * kind at an unrelated id fails the test. The real supervisor source runs
 * inside the table; nothing here starts a real process.
 */

const h = vi.hoisted(() => ({ table: null as null | { spawnForParent: (...args: any[]) => unknown } }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: (...args: any[]) => (h.table ? h.table.spawnForParent(...args) : (actual.spawn as any)(...args)) };
});

import { startSupervisedSsh } from '../../../../sync/hostSession/sshTransport';
import { SUPERVISOR_MAIN_SOURCE, startSupervisedProcess, type SupervisedProcess, type SupervisedProcessDeps, type SupervisorDeps } from '../supervisedProcess';
import { terminateOwnedProcessTree } from '../processTreeTermination';

let table: FakeProcessTable;
/** A fresh table (the default one, or with options), wired in as the machine. */
function useTable(options?: Parameters<typeof createFakeProcessTable>[0]): FakeProcessTable {
  table = createFakeProcessTable(options);
  h.table = table;
  return table;
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  useTable();
  vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => table.killForParent(pid, signal)) as typeof process.kill);
});
afterEach(() => {
  h.table = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const advance = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await settleFake(); };

describe('ssh under its supervisor, against a fake process table', () => {
  it('signals no id that was reaped and handed to someone else, when ssh exits by itself', async () => {
    table.behaviors.set('ssh', { onSigterm: 'exit', onStdinEnd: 'exit' });
    const proc = startSupervisedSsh({ sshPath: 'ssh', args: ['--', 'devbox', 'cmd'], env: {}, nonce: 'n', killGraceMs: 1000 });
    const exits: Array<[unknown, unknown]> = [];
    proc.on('exit', (code, signal) => exits.push([code, signal]));
    proc.on('error', () => {});
    await settleFake();
    expect(table.alive('ssh')).toBe(true);

    // ssh ends by itself; its id goes to someone else the moment it is reaped.
    table.exitTarget('ssh', 255);
    await settleFake();
    await advance(5_000);
    // And the parent's last resorts, after the supervisor is gone.
    proc.kill();
    proc.terminate();
    proc.terminateSync();
    await advance(5_000);

    expect(table.violations).toEqual([]);
    expect(exits).toEqual([[255, null]]);
    expect(table.running()).toEqual([]);
  });
});

/** One supervised target in the table, with what it reported. */
function start(command = 'target', deps: SupervisedProcessDeps = {}, nodePath?: string) {
  const proc = startSupervisedProcess({ command, args: [], env: {}, killGraceMs: 1000, ...(nodePath ? { nodePath } : {}) }, deps);
  const seen = { exits: [] as Array<[unknown, unknown]>, errors: [] as Array<{ source?: string; code?: string }>, closed: 0, target: [] as number[] };
  proc.on('exit', (code, signal) => seen.exits.push([code, signal]));
  proc.on('error', (error: { source?: string; code?: string }) => seen.errors.push({ source: error.source, code: error.code }));
  proc.on('close', () => { seen.closed += 1; });
  proc.on('target', (pid: number) => seen.target.push(pid));
  return { proc, seen };
}

/** Every last resort from the parent's side, as a caller's late timer would make them. */
function lastResorts(proc: SupervisedProcess): void {
  proc.kill();
  proc.terminate();
  proc.terminateSync();
}

const by = (who: string) => table.signals.filter((signal) => signal.by === who);

describe('the supervisor\'s start gate', () => {
  /** The supervisor's logic with recorded effects: no process, no table. */
  function gated() {
    const effects: string[] = [];
    let onData: (text: string) => void = () => {};
    let onEnd: () => void = () => {};
    const deps: SupervisorDeps = {
      argv: ['1000', 'target'], pid: 700, platform: 'darwin', env: {},
      spawnTarget: () => { effects.push('spawn'); return { pid: 701, on: () => undefined, kill: () => true }; },
      spawnTaskkill: () => { throw new Error('not on POSIX'); },
      kill: (pid, signal) => { effects.push(`kill ${pid} ${signal}`); },
      onLifeline: (data, end) => { onData = data; onEnd = end; },
      writeLifeline: (line) => { effects.push(`say ${line.trim()}`); },
      onSignal: () => {},
      setTimer: () => 1,
      clearTimer: () => {},
      exit: (code) => { effects.push(`exit ${code}`); },
    };
    // The same program text the supervisor runs, evaluated on its own.
    const supervisorMain = new Function(`return (${SUPERVISOR_MAIN_SOURCE});`)() as (d: SupervisorDeps) => void;
    supervisorMain(deps);
    return { effects, data: (text: string) => onData(text), end: () => onEnd() };
  }

  it('starts the target only after go; a lifeline that ends or a stop before go exits without starting it', () => {
    const ended = gated();
    ended.end();
    ended.data('go\n');
    expect(ended.effects).toEqual(['exit 0']);

    const stopped = gated();
    stopped.data('stop\ngo\n');
    expect(stopped.effects).toEqual(['exit 0']);

    const went = gated();
    went.data('go\n');
    expect(went.effects).toEqual(['spawn', 'say {"target":701}']);
  });
});

describe('the supervised process, against a fake process table', () => {
  it('1. the target exits while the SIGTERM to SIGKILL escalation is pending: one SIGKILL, to the supervisor\'s own group', async () => {
    table.behaviors.set('target', { onSigterm: 'ignore', onStdinEnd: 'ignore' });
    const { proc, seen } = start();
    await settleFake();
    const supervisorPid = proc.pid!;
    const targetPid = seen.target[0]!;
    expect(targetPid).toBeGreaterThan(0);
    proc.terminate();
    await settleFake();
    table.exitTarget('target', 0);
    await settleFake();
    await advance(5_000);
    lastResorts(proc);
    await advance(5_000);
    expect(table.violations).toEqual([]);
    // The supervisor signalled only its own group: SIGTERM, then (on the exit) SIGKILL. The grace timer was cancelled.
    expect(by('supervisor').map((s) => [s.target, s.signal])).toEqual([[-supervisorPid, 'SIGTERM'], [-supervisorPid, 'SIGKILL']]);
    expect(table.signals.some((s) => Math.abs(s.target) === targetPid)).toBe(false);
    expect(by('parent')).toEqual([]);
    expect(seen.exits).toEqual([[0, null]]);
    expect(seen.closed).toBe(1);
  });

  it('2. the supervisor is killed from outside while the parent lives: no signal from the parent, its pipes closed, a cooperative target ends', async () => {
    table.behaviors.set('target', { onSigterm: 'ignore', onStdinEnd: 'exit' });
    const { proc, seen } = start();
    await settleFake();
    table.externalKill('supervisor', 'SIGKILL');
    await settleFake();
    lastResorts(proc);
    await advance(5_000);
    lastResorts(proc);
    expect(table.violations).toEqual([]);
    expect(by('parent')).toEqual([]);
    expect(seen.exits).toEqual([[null, 'supervisor SIGKILL']]);
    expect(seen.closed).toBe(1);
    expect([proc.stdin!.writableEnded, proc.stdout!.destroyed, proc.stderr!.destroyed]).toEqual([true, true, true]);
    // stdin's end reached the target, which ended by itself.
    expect(table.running()).toEqual([]);
  });

  it('2b. the same with a target that ignores the end of stdin: it is left running, by decision, and nothing signals it', async () => {
    table.behaviors.set('target', { onSigterm: 'ignore', onStdinEnd: 'ignore' });
    const { proc, seen } = start();
    await settleFake();
    table.externalKill('supervisor', 'SIGKILL');
    await settleFake();
    await advance(5_000);
    lastResorts(proc);
    expect(table.violations).toEqual([]);
    expect(by('parent')).toEqual([]);
    expect(seen.exits).toEqual([[null, 'supervisor SIGKILL']]);
    expect(seen.closed).toBe(1);
    expect(table.running()).toEqual(['target']);
  });

  it('3a. a supervisor that cannot start: an error, a close, no exit and no signal', async () => {
    table.behaviors.set('missing-node', { missing: true });
    const { proc, seen } = start('target', {}, '/fake/missing-node');
    await settleFake();
    lastResorts(proc);
    await advance(5_000);
    expect(table.signals).toEqual([]);
    expect(seen.errors).toEqual([{ source: 'supervisor', code: 'ENOENT' }]);
    expect(seen.exits).toEqual([]);
    expect(seen.closed).toBe(1);
  });

  it('3b. a target that cannot start: reported, and the supervisor exits without signalling anything', async () => {
    table.behaviors.set('target', { missing: true });
    const { proc, seen } = start();
    await settleFake();
    await advance(5_000);
    lastResorts(proc);
    expect(table.signals).toEqual([]);
    expect(seen.errors).toEqual([{ source: 'target', code: 'ENOENT' }]);
    expect(seen.exits).toEqual([[null, null]]);
    expect(seen.closed).toBe(1);
  });

  it('3c. a supervisor that hangs before saying anything: the hard kill reaches its group while it is still ours', async () => {
    useTable({ hangSupervisor: true });
    const { proc, seen } = start();
    await settleFake();
    expect(seen.target).toEqual([]);
    proc.kill();
    await settleFake();
    await advance(1_000);
    lastResorts(proc);
    expect(table.violations).toEqual([]);
    expect(by('parent').map((s) => [s.target, s.signal, s.verdict])).toEqual([[-proc.pid!, 'SIGKILL', 'ours']]);
    expect(seen.exits).toEqual([[null, 'supervisor SIGKILL']]);
    expect(seen.closed).toBe(1);
  });

  it('3d. a supervisor that dies before saying anything, its id handed on: no signal, and a clean end', async () => {
    useTable({ hangSupervisor: true });
    const { proc, seen } = start();
    await settleFake();
    table.externalKill('supervisor', 'SIGKILL');
    await settleFake();
    lastResorts(proc);
    await advance(5_000);
    lastResorts(proc);
    expect(table.violations).toEqual([]);
    expect(by('parent')).toEqual([]);
    expect(seen.exits).toEqual([[null, 'supervisor SIGKILL']]);
    expect(seen.closed).toBe(1);
  });

  it('4. the supervisor\'s exit arrives before its last lifeline line: the target\'s own exit code is reported, and nothing is signalled after', async () => {
    useTable({ lifelineAfterExit: true });
    table.behaviors.set('target', {});
    const { proc, seen } = start();
    await settleFake();
    table.exitTarget('target', 255);
    await settleFake();
    lastResorts(proc);
    await advance(5_000);
    expect(table.violations).toEqual([]);
    expect(by('parent')).toEqual([]);
    expect(seen.exits).toEqual([[255, null]]);
    expect(seen.closed).toBe(1);
  });

  describe('5. Windows', () => {
    const windowsDeps: SupervisedProcessDeps = { platform: 'win32', terminateTree: (child) => terminateOwnedProcessTree(child, { platform: 'win32' }) };

    it('runs taskkill on the target while it runs, and none once it has exited', async () => {
      useTable({ platform: 'win32' });
      table.behaviors.set('target', { onSigterm: 'ignore', onStdinEnd: 'ignore' });
      const { proc, seen } = start('target', windowsDeps);
      await settleFake();
      proc.terminate();
      await settleFake();
      expect(table.taskkills.map((t) => [t.pid, t.by])).toEqual([[seen.target[0], 'supervisor']]);
      table.completeTaskkill(0, 0);
      await settleFake();
      await advance(10_000);
      lastResorts(proc);
      expect(seen.exits).toEqual([[1, null]]);
      expect(table.taskkills).toHaveLength(1);
      expect(table.violations).toEqual([]);

      // A target that already exited: no taskkill at all.
      useTable({ platform: 'win32' });
      table.behaviors.set('target', {});
      const second = start('target', windowsDeps);
      await settleFake();
      table.exitTarget('target', 0);
      await settleFake();
      second.proc.terminate();
      lastResorts(second.proc);
      await advance(10_000);
      expect(table.taskkills).toEqual([]);
      expect(second.seen.exits).toEqual([[0, null]]);
      expect(table.violations).toEqual([]);
    });

    it('falls back to the target\'s own handle when taskkill fails, only while it is still running', async () => {
      useTable({ platform: 'win32' });
      table.behaviors.set('target', { onSigterm: 'exit', onStdinEnd: 'ignore' });
      const { proc, seen } = start('target', windowsDeps);
      await settleFake();
      const targetPid = seen.target[0]!;
      proc.terminate();
      await settleFake();
      table.completeTaskkill(0, 1);
      await settleFake();
      expect(by('supervisor').map((s) => [s.target, s.signal])).toEqual([[targetPid, 'SIGTERM']]);
      await advance(10_000);
      expect(seen.exits).toEqual([[null, 'SIGTERM']]);
      expect(table.violations).toEqual([]);

      // The parent's hard kill on Windows: taskkill on the supervisor, while it is ours; nothing after its exit.
      useTable({ platform: 'win32' });
      table.behaviors.set('target', { onSigterm: 'ignore', onStdinEnd: 'ignore' });
      const hung = start('target', windowsDeps);
      await settleFake();
      hung.proc.kill();
      expect(table.taskkills.map((t) => [t.pid, t.by])).toEqual([[hung.proc.pid, 'parent']]);
      table.completeTaskkill(0, 0);
      await settleFake();
      await advance(10_000);
      lastResorts(hung.proc);
      expect(table.taskkills).toHaveLength(1);
      expect(table.violations).toEqual([]);
    });
  });
});

/**
 * The few things only real processes can show: the supervisor's own source
 * under Node, real pipes, a real process group and a real fd 3. No ssh, no
 * server, no keys.
 *
 * Ownership, as production does it: the test signals only a supervisor it
 * started, through that supervisor's own `ChildProcess` handle or the
 * wrapper's gated `kill()` (SIGKILL to the group it leads), and only while
 * the handle shows no exit. It never signals a recorded pid. The targets and
 * grandchildren sit in the supervisor's group and each ends itself after
 * 15 s, so a failed test leaves nothing for longer than that.
 */
describe('the supervised process, with real processes', () => {
  let directory: string;
  // Kept outside each test body so afterEach can end them even when a body
  // never unwinds.
  // `end` is the owned, gated way to end each one.
  const started: Array<{ end: () => void; handle: () => ChildProcess | null }> = [];
  const recorded: number[] = [];
  beforeEach(() => {
    // Real timers, real spawn, real process.kill.
    h.table = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
    directory = mkdtempSync(join(tmpdir(), 'nimbalyst-supervised-'));
  });
  afterEach(async () => {
    for (const { end } of started) end();
    const allEnded = await until(() => started.every(({ handle }) => { const child = handle(); return !child || !unreaped(child); }), 3_000);
    started.splice(0);
    // Absence only: nothing below signals anything.
    const left = await until(() => !recorded.some(alive), 3_000) ? [] : recorded.filter(alive);
    recorded.splice(0);
    rmSync(directory, { recursive: true, force: true });
    expect({ allEnded, left }).toEqual({ allEnded: true, left: [] });
  });

  /** A supervised process whose supervisor's handle the test keeps. */
  function supervised(start: Parameters<typeof startSupervisedProcess>[0]): { proc: SupervisedProcess; handle: () => ChildProcess } {
    let handle: ChildProcess | null = null;
    const proc = startSupervisedProcess(start, {
      spawn: ((...args: unknown[]) => { handle = (spawn as (...a: unknown[]) => ChildProcess)(...args); return handle; }) as typeof spawn,
    });
    // The wrapper's kill is SIGKILL to the group the supervisor leads, sent only while it is unreaped.
    started.push({ end: () => { if (proc.owned()) proc.kill(); }, handle: () => handle });
    if (proc.pid !== undefined) recorded.push(proc.pid);
    return { proc, handle: () => handle! };
  }

  function unreaped(child: ChildProcess): boolean {
    return child.exitCode === null && child.signalCode === null;
  }

  /**
   * Signal 0 changes nothing: this proves absence only, for an assertion, and
   * is never followed by a signal to the same pid.
   */
  function alive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch { return false; }
  }

  async function until(check: () => boolean, ms: number): Promise<boolean> {
    for (let waited = 0; waited < ms && !check(); waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    return check();
  }

  /** A child that ignores SIGTERM and stdin ending, with a grandchild that ignores SIGTERM. */
  function stubbornChild(): { script: string; pidsFile: string } {
    const script = join(directory, 'child.cjs');
    const pidsFile = join(directory, 'pids.json');
    writeFileSync(script, `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
process.on('SIGTERM', () => {});
setTimeout(() => process.exit(0), 15000);
const grandchild = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setTimeout(() => process.exit(0), 15000); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
fs.writeFileSync(process.env.PIDS_FILE, JSON.stringify([process.pid, grandchild.pid]));
if (process.env.MODE === 'exit42') setTimeout(() => process.exit(42), 50);
else setInterval(() => {}, 1000);
`);
    return { script, pidsFile };
  }

  async function pidsOf(pidsFile: string): Promise<number[]> {
    expect(await until(() => existsSync(pidsFile), 3_000)).toBe(true);
    const pids = JSON.parse(readFileSync(pidsFile, 'utf8')) as number[];
    recorded.push(...pids);
    return pids;
  }

  it('reports the exit code of a child that exits first, and takes its stubborn grandchild with it', async () => {
    const { script, pidsFile } = stubbornChild();
    const { proc } = supervised({ command: process.execPath, args: [script], env: { PIDS_FILE: pidsFile, MODE: 'exit42' }, killGraceMs: 200 });
    const exits: Array<[unknown, unknown]> = [];
    let closed = false;
    proc.on('exit', (code, signal) => exits.push([code, signal]));
    proc.on('close', () => { closed = true; });
    const pids = await pidsOf(pidsFile);
    expect(await until(() => closed, 3_000)).toBe(true);
    expect(exits).toEqual([[42, null]]);
    expect(await until(() => ![...pids, proc.pid!].some(alive), 3_000)).toBe(true);
  });

  it('kills the whole group from here before the supervisor has said anything about its child', async () => {
    const { script, pidsFile } = stubbornChild();
    const { proc } = supervised({ command: process.execPath, args: [script], env: { PIDS_FILE: pidsFile, MODE: 'hang' }, killGraceMs: 200 });
    // Not waiting for its report: the group is the supervisor's pid, known since spawn.
    proc.removeAllListeners('target');
    const exits: Array<[unknown, unknown]> = [];
    proc.on('exit', (code, signal) => exits.push([code, signal]));
    const pids = await pidsOf(pidsFile);
    expect(proc.owned()).toBe(true);
    proc.kill();
    expect(await until(() => exits.length > 0, 3_000)).toBe(true);
    expect(exits).toEqual([[null, 'supervisor SIGKILL']]);
    expect(proc.owned()).toBe(false);
    expect(await until(() => ![...pids, proc.pid!].some(alive), 3_000)).toBe(true);
  });

  it('keeps the lifeline from the child, and closes promptly when the supervisor is killed from outside', async () => {
    // A node target: it tries to write on its fd 3, which is /dev/null opened
    // for reading, then waits for stdin to end, and ends itself after 15 s.
    const target = join(directory, 'target.cjs');
    writeFileSync(target, `
const fs = require('node:fs');
setTimeout(() => process.exit(0), 15000);
let sealed = false;
try { fs.writeSync(3, 'spoof'); } catch { sealed = true; }
process.stdout.write(sealed ? 'sealed\\n' : 'leaked\\n');
process.stdin.on('end', () => process.exit(0));
process.stdin.resume();
`);
    const { proc, handle } = supervised({ command: process.execPath, args: [target], env: {}, killGraceMs: 200 });
    let out = '';
    proc.stdout!.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    let targetPid = 0;
    proc.on('target', (pid: number) => { targetPid = pid; recorded.push(pid); });
    const exits: Array<[unknown, unknown]> = [];
    let closed = false;
    proc.on('exit', (code, signal) => exits.push([code, signal]));
    proc.on('close', () => { closed = true; });
    expect(await until(() => out.includes('\n') && targetPid > 0, 3_000)).toBe(true);
    expect(out.trim()).toBe('sealed');
    // "Someone else" kills the supervisor alone: the test, through the
    // supervisor's own handle, while it shows no exit. The target is still
    // waiting on stdin.
    expect(unreaped(handle())).toBe(true);
    handle().kill('SIGKILL');
    expect(await until(() => closed, 3_000)).toBe(true);
    expect(exits).toEqual([[null, 'supervisor SIGKILL']]);
    // Its stdin ended with the supervisor's end; the target read EOF and exited.
    expect(await until(() => !alive(targetPid), 3_000)).toBe(true);
  });

  /**
   * The program `node -e` runs must not depend on any identifier a bundler
   * injects or renames: the module bundled the way an app would bundle
   * it, minified with names kept, in CJS and ESM, still starts its target and
   * reports its exit code.
   */
  it('runs its supervisor from a minified bundle that keeps names, in CJS and ESM', async () => {
    const { build } = await import('esbuild');
    const entry = `
      import { startSupervisedProcess } from ${JSON.stringify(join(__dirname, '..', 'supervisedProcess.ts'))};
      // Bounded whatever happens: this runner ends itself after 5 s.
      setTimeout(() => process.exit(98), 5000).unref();
      const proc = startSupervisedProcess({ command: process.execPath, args: ['-e', 'setTimeout(() => process.exit(0), 5000); process.exit(7)'], env: {}, killGraceMs: 200 });
      let line = '';
      proc.on('exit', (code, signal) => { line = JSON.stringify({ code, signal }); });
      proc.on('close', () => { process.stdout.write(line + '\\n', () => process.exit(0)); });
    `;
    const runs: Array<{ format: string; out: string; code: number | null }> = [];
    for (const format of ['cjs', 'esm'] as const) {
      const outfile = join(directory, `runner.${format === 'cjs' ? 'cjs' : 'mjs'}`);
      await build({ stdin: { contents: entry, resolveDir: directory, loader: 'ts' }, bundle: true, platform: 'node', format, minify: true, keepNames: true, outfile, logLevel: 'silent' });
      const runner = spawn(process.execPath, [outfile], { stdio: ['ignore', 'pipe', 'pipe'] });
      started.push({ end: () => { if (unreaped(runner)) runner.kill('SIGKILL'); }, handle: () => runner });
      let out = '';
      runner.stdout!.on('data', (chunk: Buffer) => { out += chunk.toString(); });
      runner.stderr!.on('data', (chunk: Buffer) => { out += chunk.toString(); });
      const code = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => { if (unreaped(runner)) runner.kill('SIGKILL'); reject(new Error(`${format} runner did not finish: ${out}`)); }, 4_000);
        runner.once('exit', (exitCode) => { clearTimeout(timer); resolve(exitCode); });
      });
      runs.push({ format, out: out.trim(), code });
    }
    expect(runs).toEqual([
      { format: 'cjs', out: '{"code":7,"signal":null}', code: 0 },
      { format: 'esm', out: '{"code":7,"signal":null}', code: 0 },
    ]);
  });
});
