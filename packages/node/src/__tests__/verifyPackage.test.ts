// @vitest-environment node
/**
 * How `scripts/verify-package.mjs` ends what it starts. A run that passes
 * cannot show this. First against real processes and broken packages: whatever
 * the installed command does, the script has to report it, end, and leave no
 * process and no folder behind (a real install is over 800 MB). The packages
 * are a few lines with no dependencies, so npm installs them without a
 * download. Then against a fake process table, for who signals what and for
 * the endings a real process cannot be made to have.
 */
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeProcessTable, settleFake, type FakeProcessTable } from '../../../runtime/src/ai/server/protocols/__tests__/fakeProcessTable';
import { createProcesses, main } from '../../scripts/verify-package.mjs';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/verify-package.mjs');

describe('verify-package on a broken package', () => {
  let scratch: string;
  beforeAll(() => { scratch = mkdtempSync(path.join(os.tmpdir(), 'nimbalyst-verify-')); });
  afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });

  /** A tarball whose command is `source`, or points at no file. */
  function pack(name: string, source?: string): string {
    const root = path.join(scratch, name, 'package');
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@nimbalyst/agent-host', version: '0.0.1', bin: { 'nimbalyst-node': 'command.js' } }));
    if (source) writeFileSync(path.join(root, 'command.js'), `#!/usr/bin/env node\n${source}`);
    const tarball = path.join(scratch, `${name}.tgz`);
    execFileSync('tar', ['-czf', tarball, '-C', path.join(scratch, name), 'package']);
    return tarball;
  }

  /** A host that serves its socket, has a child of its own, records both pids, and neither stops when asked. */
  const stubbornHost = (pidFile: string) => `
    if (process.argv[2] === 'host') {
      process.on('SIGTERM', () => {});
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
      child.stdout.once('data', () => {
        require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, process.pid + ' ' + child.pid);
        require('node:net').createServer().listen(process.env.HOME + '/.nimbalyst-node/host.sock');
      });
    }`;

  function verify(tarball: string, args: string[] = []) {
    const child = spawn(process.execPath, [SCRIPT, '--tarball', tarball, '--no-pnpm', ...args], {
      env: { ...process.env, npm_config_update_notifier: 'false' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
    const limit = setTimeout(() => child.kill('SIGKILL'), 12_000);
    const ended = new Promise<{ code: number | null; output: string }>((resolve) => {
      child.once('exit', (code) => { clearTimeout(limit); resolve({ code, output }); });
    });
    return { child, ended };
  }

  async function expectNothingLeft(output: string, pidFile?: string) {
    const work = /^working in (\/\S+)$/m.exec(output)?.[1];
    expect(work, output).toBeTruthy();
    expect(existsSync(work!), `${work} is still there`).toBe(false);
    if (!pidFile) return;
    const pids = readFileSync(pidFile, 'utf8').split(' ').map(Number);
    expect(pids).toHaveLength(2);
    const alive = () => pids.filter((pid) => { try { return process.kill(pid, 0); } catch { return false; } });
    // Both were killed before the script ended; the system may still be reaping the orphan.
    await vi.waitFor(() => expect(alive()).toEqual([]), { timeout: 2_000 });
  }

  it.concurrent('reports a command that cannot start as failed checks', async () => {
    const { code, output } = await verify(pack('missing-bin')).ended;
    expect(output).toMatch(/FAIL {2}b\. host starts.*\n.*ENOENT/);
    expect(output).toMatch(/FAIL {2}c\. a hello.*\n.*ENOENT/);
    expect(output).toMatch(/^\d+ failed$/m);
    expect(code).toBe(1);
    await expectNothingLeft(output);
  });

  it.concurrent('kills a host that ignores SIGTERM and says so', async () => {
    const pidFile = path.join(scratch, 'stubborn.pid');
    const { code, output } = await verify(pack('stubborn', stubbornHost(pidFile)), ['--stop-timeout-ms', '300']).ended;
    expect(output).toMatch(/FAIL {2}b\. the host stops cleanly.*\n.*did not stop within 300 ms/);
    expect(code).toBe(1);
    await expectNothingLeft(output, pidFile);
  });

  it.concurrent('cleans up when it is interrupted', async () => {
    const pidFile = path.join(scratch, 'interrupted.pid');
    // `bridge` never answers, so the script is waiting for it when the signal comes.
    const source = `${stubbornHost(pidFile)} else if (process.argv[2] === 'bridge') setInterval(() => {}, 1000);`;
    const { child, ended } = verify(pack('interrupted', source), ['--stop-timeout-ms', '300']);
    await expect.poll(() => existsSync(pidFile), { timeout: 10_000 }).toBe(true);
    child.kill('SIGINT');
    const { code, output } = await ended;
    expect(code).toBe(130);
    await expectNothingLeft(output, pidFile);
  });
});

describe('verify-package process ownership, against a fake process table', () => {
  const WORK = '/fake/work';
  let table: FakeProcessTable;
  let removed: string[];
  let printed: string[];
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    table = createFakeProcessTable();
    removed = [];
    printed = [];
    vi.spyOn(console, 'log').mockImplementation((line) => { printed.push(line); });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** What the script is given in place of the system. `remove` notes the folder and what was alive at that moment. */
  const fakeSystem = () => ({
    spawn: table.spawnForParent as never,
    kill: table.killForParent,
    remove: (dir: string) => { removed.push(dir, ...table.running()); table.order.push('removed'); },
  });
  const fakeProcesses = (overrides = {}) => createProcesses({ work: WORK, stopTimeoutMs: 300, ...fakeSystem(), ...overrides });

  async function advance(ms: number) {
    for (let t = 0; t < ms; t += 50) { await vi.advanceTimersByTimeAsync(50); await settleFake(4); }
  }

  it('signals nothing that was reaped and handed to someone else: a whole run whose first command ends normally', async () => {
    const realRemove = (dir: string) => { removed.push(dir); rmSync(dir, { recursive: true }); };
    const done = main(['--tarball', '/fake/package.tgz', '--no-pnpm'], { ...fakeSystem(), remove: realRemove });
    await settleFake();
    expect(table.alive('tar')).toBe(true);
    table.exitTarget('tar', 0);
    expect(await done).toBe(1); // the fake `tar` unpacked nothing
    expect(removed).toHaveLength(1);
    expect(table.violations).toEqual([]);
    expect(table.signals.filter(({ by }) => by === 'parent')).toEqual([]);
    expect(table.running()).toEqual([]);
  });

  it.each([
    ['a timeout', false, { code: null, why: 'no end within 1000 ms' }],
    ['an interrupt', true, { code: null, why: 'did not stop within 300 ms of SIGTERM and was killed' }],
  ])('after %s, the supervisor ends a command that ignores SIGTERM and what it started, and nothing is signalled after it is reaped', async (_name, interrupt, expected) => {
    table.behaviors.set('npm', { onSigterm: 'ignore', descendants: 2 });
    const processes = fakeProcesses();
    const result = processes.run('npm', ['install'], { timeout: 1_000 });
    await settleFake();
    expect(table.running()).toEqual(['supervisor', 'npm', 'npm-descendant-0', 'npm-descendant-1']);
    if (interrupt) void processes.cleanUp();
    await advance(3_000);
    expect(await result).toMatchObject(expected);
    await processes.cleanUp();
    expect(table.running()).toEqual([]);
    expect(table.violations).toEqual([]);
    // This side asked once, through the live handle. The group was signalled by its own leader.
    expect(table.signals.filter(({ by }) => by === 'parent')).toMatchObject([{ target: 500, signal: 'SIGTERM' }]);
    expect(table.signals.filter(({ by }) => by === 'supervisor')).toMatchObject([{ target: -500, signal: 'SIGTERM' }, { target: -500, signal: 'SIGKILL' }]);
    expect(removed).toEqual([WORK]);
  });

  it('kills the group itself when the supervisor does nothing', async () => {
    table = createFakeProcessTable({ hangSupervisor: true });
    const processes = fakeProcesses({
      // It hears no SIGTERM either.
      spawn: ((...args: Parameters<FakeProcessTable['spawnForParent']>) => Object.assign(table.spawnForParent(...args), { kill: () => true })) as never,
    });
    const owned = processes.start('npm', []);
    const cleaned = processes.cleanUp();
    await advance(6_000);
    await cleaned;
    expect(owned.result).toMatchObject({ code: 'SIGKILL', killed: expect.any(String) });
    expect(table.signals).toMatchObject([{ by: 'parent', target: -500, signal: 'SIGKILL', verdict: 'ours' }]);
    expect(table.violations).toEqual([]);
    expect(removed).toEqual([WORK]);
  });

  /** A supervisor whose `exit` never comes. */
  function stuckChild(pid: number) {
    const lifeline = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
    const streams = [new PassThrough(), new PassThrough(), new PassThrough(), lifeline];
    return Object.assign(new EventEmitter(), {
      pid, exitCode: null, signalCode: null, stdio: streams, stdin: streams[0], stdout: streams[1], stderr: streams[2],
      kill: vi.fn(() => true), unref: vi.fn(), lifeline,
    });
  }

  // The command's end and the need to kill are separate facts: neither may hide the other.
  it.each([
    ['reported exit 0', [{ starting: true }, { exit: 0 }], { code: 0 }],
    ['reported exit 0, and ends just before the signal,', [{ starting: true }, { exit: 0 }], { code: 0 }, 'kill ESRCH'],
    ['reported exit 3', [{ starting: true }, { exit: 3 }], { code: 3 }],
    ['reported that the command could not start', [{ starting: true }, { error: 'spawn npm ENOENT' }], { code: null, error: new Error('spawn npm ENOENT') }],
    ['reported that it was killing the command', [{ starting: true }, { killed: true }], { code: 'SIGKILL' }],
  ])('counts it as a failure when a supervisor %s and then had to be killed from here', async (_name, reports, result, sendError?: string) => {
    const child = stuckChild(700);
    const kill = vi.fn(() => {
      const end = () => { child.emit('exit', null, 'SIGKILL'); child.emit('close', null, 'SIGKILL'); };
      if (!sendError) return end();
      setImmediate(end);
      throw new Error(sendError);
    });
    const processes = fakeProcesses({ spawn: (() => child) as never, kill });
    const owned = processes.start('npm', ['install']);
    for (const event of reports) child.lifeline.push(`${JSON.stringify(event)}\n`);
    await settleFake();
    const cleaned = processes.cleanUp();
    await advance(6_000);
    expect(kill.mock.calls).toEqual([[-700, 'SIGKILL']]);
    expect.soft(await cleaned).toBe(1);
    expect.soft(owned.result).toMatchObject({ ...result, killed: expect.any(String) });
    expect(removed).toEqual([WORK]); // it is known to have ended
  });

  it('does not let `run` pass an exit 0 whose supervisor had to be killed', async () => {
    const child = stuckChild(700);
    const kill = () => { child.emit('exit', null, 'SIGKILL'); child.emit('close', null, 'SIGKILL'); };
    const processes = fakeProcesses({ spawn: (() => child) as never, kill });
    const ran = processes.run('npm', ['install']);
    child.lifeline.push('{"starting":true}\n{"exit":0}\n');
    await settleFake();
    void processes.cleanUp(); // an interrupt, while `run` still waits
    await advance(6_000);
    expect(await ran).toMatchObject({ code: null, why: expect.stringContaining('killed') });
  });

  it('counts no failure when a supervisor kills its own group because the command has ended', async () => {
    const processes = fakeProcesses();
    const ran = processes.run('npm', ['install']);
    const host = processes.start('host', []); // ends when asked
    await settleFake();
    table.exitTarget('npm', 0);
    await settleFake();
    expect(await ran).toMatchObject({ code: 0 });
    expect((await processes.stop(host)).killed).toBeUndefined();
    expect(table.signals.filter(({ by, signal }) => by === 'supervisor' && signal === 'SIGKILL')).toHaveLength(2);
    expect(await processes.cleanUp()).toBe(0);
    expect(removed).toEqual([WORK]);
  });

  it.each([
    ['cannot be sent', () => { throw new Error('kill EPERM'); }, /kill EPERM/],
    ['ends nothing', () => true, /not seen to end/],
  ])('when SIGKILL %s, gives up after one wait, keeps the folder and fails', async (_name, kill, why) => {
    const child = stuckChild(700);
    const killed = vi.fn(kill);
    const processes = fakeProcesses({ spawn: (() => child) as never, kill: killed });
    processes.start('npm', ['install']);
    let problems: number | undefined;
    void processes.cleanUp().then((count) => { problems = count; });
    await advance(300 + 5_000); // the grace, then the supervisor's own time to act on it
    expect(killed.mock.calls).toEqual([[-700, 'SIGKILL']]);
    await advance(4_900);
    expect(problems).toBeUndefined();
    await advance(200);
    expect(problems).toBe(1);
    await advance(60_000);
    expect(killed).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.unref).toHaveBeenCalled();
    expect(child.stdio.every((stream) => stream.destroyed)).toBe(true);
    expect(removed).toEqual([]);
    expect(printed.join('\n')).toMatch(new RegExp(`FAIL  kept ${WORK}\\n.*process group 700.*${why.source}`));
  });

  it('removes the folder only after the last process has gone', async () => {
    for (const name of ['npm', 'pnpm', 'host']) table.behaviors.set(name, { onSigterm: name === 'npm' ? 'exit' : 'ignore' });
    const processes = fakeProcesses();
    for (const name of ['npm', 'pnpm', 'host']) processes.start(name, []);
    await settleFake();
    const cleaned = processes.cleanUp();
    await settleFake();
    expect(table.alive('npm')).toBe(false);
    expect(removed).toEqual([]);
    await advance(400);
    expect(await cleaned).toBe(2); // two had to be killed
    expect(removed).toEqual([WORK]); // and nothing was alive when it went
    expect(table.order.at(-1)).toBe('removed');
  });

  it('keeps the folder when a supervisor is killed from outside, since its command may live on', async () => {
    table.behaviors.set('host', { onSigterm: 'ignore', onStdinEnd: 'ignore' });
    const processes = fakeProcesses();
    const host = processes.start('host', []);
    await settleFake();
    table.externalKill('supervisor', 'SIGKILL');
    processes.start('npm', []); // ends when asked, which does not make the folder safe
    await advance(1_100); // the command still holds the output pipes
    expect(host.result).toMatchObject({ code: null, unconfirmed: true });
    expect(await processes.cleanUp()).toBe(1);
    expect(table.running()).toEqual(['host']);
    expect(table.violations).toEqual([]);
    expect(removed).toEqual([]);
  });
});
