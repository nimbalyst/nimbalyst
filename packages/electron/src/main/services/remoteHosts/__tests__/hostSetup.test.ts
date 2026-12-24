// @vitest-environment node
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { liveSshChildCount, type SshProcess, type SshStart } from '@nimbalyst/runtime/sync/hostSession/sshTransport';
import { createHostSetup, SETUP_LINES_KEPT, type HostSetupDeps } from '../hostSetup';
import { runSetupAction, SETUP_CONNECT_MS, SETUP_STEP_BOUNDS_MS, type SetupActionRequest, type SetupActionResult } from '../hostSetupStep';
import { createMemoryHostList, hostOfRecord, sshHostOf, validRecords, type RemoteHostRecord } from '../hostList';
import { HOST_PACKAGE_VERSION, HOST_SETUP_SCRIPT } from '../hostSetupScript';
import type { HostView } from '../HostConnections';
import type { HostSetupState, HostSetupStepName } from '../../../../shared/remoteHostSetup';
import { remoteHostSetupView } from '../../../../renderer/components/Settings/panels/remoteHostSetupView';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };

function clock() {
  const timers = new Map<number, { cb: () => void; ms: number }>();
  let next = 1;
  return {
    setTimer: (cb: () => void, ms: number) => { timers.set(next, { cb, ms }); return next++; },
    clearTimer: (handle: unknown) => { timers.delete(handle as number); },
    pending: () => [...timers.values()].map((timer) => timer.ms),
    fire(ms: number) {
      const found = [...timers].find(([, timer]) => timer.ms === ms);
      if (!found) throw new Error(`no ${ms} ms timer; pending: ${[...timers.values()].map((t) => t.ms)}`);
      timers.delete(found[0]);
      found[1].cb();
    },
  };
}

/** A supervised ssh whose far side the test writes. */
class ScriptedSsh extends EventEmitter implements SshProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 1;
  ended = false;
  sent = '';
  constructor(readonly start: SshStart) { super(); this.stdin.on('data', (chunk) => { this.sent += chunk; }); }
  owned() { return !this.ended; }
  terminate() { this.end(null, 'SIGTERM'); }
  kill() { this.end(null, 'SIGKILL'); }
  terminateSync() {}
  /** Prints as the script does, with the run id it was given. */
  say(...facts: string[]) {
    const [, action, run] = /'--' '(\w+)' '(\w+)'/.exec(this.start.args.at(-1)!)!;
    for (const fact of facts) this.stdout.write(`nimbalyst-setup action=${action} run=${run} ${fact}\n`);
  }
  end(code: number | null, signal: string | null = null) {
    if (this.ended) return;
    this.ended = true;
    this.stdout.end(); this.stderr.end();
    setImmediate(() => { this.emit('exit', code, signal); setImmediate(() => this.emit('close')); });
  }
}

describe('one setup action over ssh', () => {
  function start(action: SetupActionRequest['action'], extra: Partial<SetupActionRequest> = {}) {
    const time = clock();
    const lines: string[] = [];
    const steps: string[] = [];
    const abort = new AbortController();
    let ssh!: ScriptedSsh;
    const result = runSetupAction({ alias: 'devbox', action, signal: abort.signal, onLine: (line) => lines.push(line), onStep: (step) => steps.push(step), onStepFailed: (step) => steps.push(`${step} failed`), ...time, startProcess: (process_) => (ssh = new ScriptedSsh(process_)), ...extra });
    return { time, lines, steps, abort, result, ssh };
  }

  it('runs the real script through a supervised ssh and the remote shell, with values as arguments only', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'e16s-run-')));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, 'home');
    mkdirSync(home);
    const ssh = join(root, 'ssh');
    // sshd gives the words to the user's shell, in their home.
    writeFileSync(ssh, `#!/bin/sh\necho "$*" > '${root}/args'\nfor last; do :; done\necho 'Welcome!'\ncd '${home}' && HOME='${home}' PATH=/usr/bin:/bin exec sh -c "$last"\n`);
    chmodSync(ssh, 0o755);
    const lines: string[] = [];
    const node = join(root, "no'de $(touch pwned)");
    writeFileSync(node, `#!/bin/sh\nexec '${process.execPath}' "$@"\n`);
    chmodSync(node, 0o755);
    const result = await runSetupAction({ alias: 'devbox', action: 'look', stateDir: '~/state $HOME', node, sshPath: ssh, signal: new AbortController().signal, onLine: (line) => lines.push(line) });
    expect(result).toMatchObject({ ok: true, facts: { node, stateDir: join(home, 'state $HOME'), host: 'notServing' } });
    expect(readFileSync(join(root, 'args'), 'utf8')).toContain('BatchMode=yes');
    expect(lines).toEqual([]);
    expect(liveSshChildCount()).toBe(0);
  });

  it('shows npm and host output and notes as lines, and only the script itself can say what step it is at and how it ended', async () => {
    const s = start('setup', { packageSpec: '~/host.tgz', node: '/opt/node' });
    await settle();
    expect(s.ssh.sent).toBe(HOST_SETUP_SCRIPT);
    expect(s.ssh.start.args.at(-1)).toMatch(/^'sh' '-s' '--' 'setup' '[0-9a-f]{16}' '' '\/opt\/node' ~\/'host.tgz' 'person'$/);
    s.ssh.stdout.write('motd\nnimbalyst-setup action=setup run=0000000000000000 outcome=ok\n');
    s.ssh.say('begin=1', 'stage=install', 'note=npm install');
    // Node's own warning is a line like any other, not a failure.
    s.ssh.stderr.write('(node:1) ExperimentalWarning: SQLite is an experimental feature\n\u001b[31mnimbalyst-setup action=setup stage=start outcome=ok\u001b[0m\npartial');
    await settle();
    s.ssh.end(0);
    // Exit code 0 without a word from the script is no success.
    expect(await s.result).toMatchObject({ ok: false, failure: { code: 'stepFailed', step: 'install', uncertain: true } });
    expect(s.lines).toEqual(['npm install', '(node:1) ExperimentalWarning: SQLite is an experimental feature', 'nimbalyst-setup action=setup stage=start outcome=ok', 'partial']);
    expect(s.steps).toEqual(['install']);
    expect(s.time.pending()).toEqual([]);

    const update = start('update');
    update.ssh.say('begin=1', 'stage=install', 'stage=stop', 'stageFailed=install', 'stage=start', 'started=yes', 'failedStage=install', 'reason=npmFailed', 'message=npm install ended with code 1.', 'outcome=failed');
    update.ssh.end(1);
    expect(await update.result).toMatchObject({ ok: false, facts: { started: 'yes' }, failure: { code: 'npmFailed', step: 'install', message: 'npm install ended with code 1.' } });
    expect(update.steps).toEqual(['install', 'stop', 'install failed', 'start']);
  });

  it('stops waiting at each bound, never as success, and does not claim that work it cannot see has ended', async () => {
    const never = start('setup');
    never.time.fire(SETUP_CONNECT_MS);
    // Not even that it began is known.
    expect(await never.result).toMatchObject({ ok: false, failure: { code: 'noResponse', step: 'install', uncertain: true, message: expect.stringContaining('does not know what was done on devbox') } });
    expect(never.ssh.ended).toBe(true);

    const silent = start('setup');
    silent.ssh.say('begin=1', 'stage=install');
    await settle();
    // Output starts the wait again: one timer, not two.
    silent.ssh.stderr.write('npm http fetch\n');
    await settle();
    expect(silent.time.pending().sort()).toEqual([SETUP_STEP_BOUNDS_MS.install.silent, SETUP_STEP_BOUNDS_MS.install.total].sort());
    silent.time.fire(SETUP_STEP_BOUNDS_MS.install.silent);
    const unsure = await silent.result;
    expect(unsure).toMatchObject({ ok: false, failure: { code: 'stepSilent', step: 'install', uncertain: true, message: expect.stringMatching(/^devbox printed nothing for 10 minutes\. Nimbalyst stopped waiting; this may still be running on devbox\. .*busy until it ends\.$/) } });

    // Each step has its own time, and the script's last word may have been lost with the connection.
    const long = start('update');
    long.ssh.say('begin=1', 'stage=install', 'stage=stop', 'stage=start', 'outcome=ok');
    await settle();
    long.time.fire(SETUP_STEP_BOUNDS_MS.start.total);
    expect(await long.result).toMatchObject({ ok: false, failure: { code: 'stepTooLong', step: 'start', uncertain: true } });

    const cancelled = start('setup');
    cancelled.abort.abort();
    expect(await cancelled.result).toMatchObject({ ok: false, failure: { code: 'cancelled' } });
    // A look changes nothing, so nothing is left in doubt.
    const look = start('look');
    look.ssh.say('begin=1');
    await settle();
    look.time.fire(SETUP_STEP_BOUNDS_MS.look.silent);
    expect(((await look.result) as Extract<SetupActionResult, { ok: false }>).failure).not.toHaveProperty('uncertain');
    const unheard = start('look');
    unheard.time.fire(SETUP_CONNECT_MS);
    const { failure: plain } = (await unheard.result) as Extract<SetupActionResult, { ok: false }>;
    expect(plain).toMatchObject({ code: 'noResponse' });
    expect(plain).not.toHaveProperty('uncertain');
    await settle();
    for (const s of [never, silent, long, cancelled, look, unheard]) expect(s.time.pending()).toEqual([]);
    expect(liveSshChildCount()).toBe(0);
  });

  it('gives ssh\'s own diagnosis before the script runs, and a lost connection after', async () => {
    const refused = start('look');
    refused.ssh.stderr.write('me@devbox: Permission denied (publickey).\r\n');
    refused.ssh.end(255);
    expect(await refused.result).toMatchObject({ ok: false, failure: { code: 'authRefused', step: 'look', action: expect.stringContaining('ssh devbox') } });
    const noShell = start('look');
    noShell.ssh.stderr.write('sh: command not found\n');
    noShell.ssh.end(127);
    expect(await noShell.result).toMatchObject({ ok: false, failure: { code: 'commandNotFound', message: expect.not.stringContaining('PATH') } });
    const lost = start('update');
    lost.ssh.say('begin=1', 'stage=install');
    await settle();
    lost.ssh.stderr.write('client_loop: send disconnect: Broken pipe\r\n');
    lost.ssh.end(255);
    expect(await lost.result).toMatchObject({ ok: false, failure: { code: 'connectionLost', step: 'install', uncertain: true, detail: expect.stringContaining('Broken pipe') } });
  });

  it('calls a change failed only on the script\'s word or when it cannot have run there', async () => {
    type Way = { say?: string[]; out?: string; err?: string; code?: number | null; signal?: string };
    const end = async (action: SetupActionRequest['action'], way: Way) => {
      const s = start(action);
      if (way.say) s.ssh.say(...way.say);
      if (way.out) s.ssh.stdout.write(way.out);
      if (way.err) s.ssh.stderr.write(way.err);
      await settle();
      s.ssh.end(way.code ?? null, way.signal ?? null);
      const result = await s.result;
      if (result.ok) throw new Error('not a success');
      return result.failure;
    };
    const BEGUN = ['begin=1', 'stage=install'];
    const unknown: Way[] = [
      // The helper was killed there, or ended without a word, whatever the code.
      ...[137, 1, 0, 127, 143].map((code) => ({ say: BEGUN, code })),
      { say: BEGUN, signal: 'SIGKILL' },
      { say: ['begin=1'], code: 255, err: 'me@devbox: Permission denied (publickey).\r\n' },
      // Nothing heard, and nothing that says it did not run.
      { code: 137 }, { code: 0 }, { code: 255 }, { signal: 'SIGKILL' },
      { code: 255, err: 'client_loop: send disconnect: Connection reset by peer\r\n' },
      { code: 255, err: 'Read from remote host devbox: Operation timed out\r\n' },
      { code: 255, err: 'Connection closed by 10.0.0.1 port 22\r\n' },
      { code: 1, err: 'bash: fortune: command not found\n' },
      // Text of a login script over there, not ssh's.
      { code: 255, out: 'Welcome!\n', err: 'git@example.com: Permission denied (publickey).\n' },
    ];
    for (const way of unknown) for (const action of ['setup', 'update', 'start', 'uninstall'] as const) expect(await end(action, way), JSON.stringify([action, way])).toMatchObject({ uncertain: true });
    const never: Array<[string, Way]> = [
      ['authRefused', { code: 255, err: 'me@devbox: Permission denied (publickey).\r\n' }],
      ['hostKeyUnknown', { code: 255, err: 'Host key verification failed.\r\n' }],
      ['unknownHost', { code: 255, err: 'ssh: Could not resolve hostname devbox: nodename nor servname provided\r\n' }],
      ['cannotConnect', { code: 255, err: 'ssh: connect to host devbox port 22: Connection refused\r\n' }],
      ['cannotConnect', { code: 255, err: 'kex_exchange_identification: Connection closed by remote host\r\n' }],
      ['commandNotFound', { code: 127, out: 'Welcome!\n', err: 'sh: not found\n' }],
      ['npmFailed', { say: [...BEGUN, 'reason=npmFailed', 'message=x', 'outcome=failed'], code: 1 }],
    ];
    for (const [code, way] of never) {
      const failure = await end('update', way);
      expect(failure, JSON.stringify(way)).toMatchObject({ code });
      expect(failure, JSON.stringify(way)).not.toHaveProperty('uncertain');
    }
    // Looking changes nothing.
    for (const way of unknown) expect(await end('look', way), JSON.stringify(way)).not.toHaveProperty('uncertain');

    const missing = await start('update', { startProcess: undefined, sshPath: '/nonexistent/ssh' }).result;
    expect(missing).toMatchObject({ ok: false, failure: { code: 'sshMissing' } });
    expect((missing as { failure: object }).failure).not.toHaveProperty('uncertain');
    // An error of the process that runs ssh, after ssh had started.
    const helper = start('update');
    helper.ssh.emit('target', 2);
    helper.ssh.emit('error', Object.assign(new Error('x'), { source: 'supervisor' }));
    expect(await helper.result).toMatchObject({ ok: false, failure: { uncertain: true } });
  });
});

// ---------------------------------------------------------------------------

const LAUNCHER = '/home/me/.nimbalyst-node/install/nimbalyst-node';
const LOOKED = { node: '/usr/bin/node', nodeVersion: '22.20.0', nodeSupported: 'yes', npm: '/usr/bin/npm', host: 'notServing', working: 'no' };
const INSTALLED = { launcher: LAUNCHER, installedVersion: '0.1.0' };
const INSTALL = { version: '0.1.0', at: 1 };
const MANAGED = { installed: INSTALL, remoteCommand: [LAUNCHER] };

function routeId(n: number) { return `rh_00000000-0000-4000-8000-00000000000${n}`; }

type Answer = SetupActionResult | 'hold' | { steps: string[]; result: SetupActionResult };

function setupLab(records: Array<Partial<RemoteHostRecord>> = [{}], answers: Partial<Record<string, Answer>> = {}) {
  const hosts = createMemoryHostList(records.map((record, i) => hostOfRecord({ routeId: routeId(i), label: 'dev', sshAlias: 'devbox', remoteFolder: '/srv', createdAt: 1, ...record })));
  const list = { list: () => hosts.list().map((host) => sshHostOf(host)!), remove: hosts.remove };
  const time = clock();
  const ran: string[] = [];
  const requests: Array<Parameters<HostSetupDeps['run']>[1]> = [];
  const published: HostSetupState[] = [];
  const reconnects: string[] = [];
  const installs: unknown[] = [];
  const release: Array<(result: SetupActionResult) => void> = [];
  const setup = createHostSetup({
    record: (id) => { const found = list.list().find((r) => r.routeId === id); if (!found) throw new Error('not configured'); return found; },
    records: () => list.list(),
    setInstall: (id, change) => { installs.push(change); const host = hosts.list().find((r) => r.hostKey === id)!; const { installed: _was, ...ssh } = host.transports.ssh!; hosts.put({ ...host, transports: { ssh: { ...ssh, ...(change.command ? { command: change.command } : {}), ...(change.installed ? { installed: change.installed } : {}) } } }); },
    reconnect: (id) => { reconnects.push(id); },
    run: (record, request) => {
      ran.push(request.action === 'start' ? `start ${request.authority}` : request.action);
      requests.push(request);
      const answer = answers[request.action];
      if (answer === 'hold') return new Promise((resolve) => {
        release.push(resolve);
        request.signal.addEventListener('abort', () => resolve({ ok: false, facts: {}, failure: { code: 'cancelled', step: 'start', message: 'x' } }));
      });
      if (answer && 'steps' in answer) {
        for (const step of answer.steps) if (step.endsWith(' failed')) request.onStepFailed!(step.split(' ')[0] as 'install'); else request.onStep!(step as 'install');
        return Promise.resolve(answer.result);
      }
      return Promise.resolve(answer ?? { ok: true, facts: request.action === 'look' ? LOOKED : request.action === 'setup' || request.action === 'update' ? INSTALLED : {} });
    },
    publish: (state) => { published.push(state); },
    log: () => {},
    now: () => 1_000_000,
    ...time,
  });
  cleanups.push(() => setup.close());
  const view = (status: Record<string, unknown>, n = 0) => { setup.onRouteView({ routeId: routeId(n), status } as unknown as HostView); };
  const notRunning = { state: 'connecting', attempt: 2, waiting: true, lastFailure: { code: 'hostNotRunning' } };
  /** One whole connect attempt that finds no host, as a route publishes it. */
  const outage = async (n = 0) => { view({ state: 'connecting', attempt: 1 }, n); view(notRunning, n); await settle(); };
  return { list, time, ran, requests, published, reconnects, installs, release, setup, view, notRunning, outage, run: (n = 0) => setup.state(routeId(n)).run };
}

const failure = (step: HostSetupStepName, code: string, more: { facts?: Record<string, string>; uncertain?: true } = {}): SetupActionResult => ({ ok: false, facts: more.facts ?? {}, failure: { code, step, message: 'why', ...(more.uncertain ? { uncertain: true } : {}) } });

describe('the actions', () => {
  it('sets up a host, publishes each step and the last lines, then changes the stored command once', async () => {
    const l = setupLab([{ remoteCommand: ['/opt/typed'], remoteStateDir: '/srv/state' }], { setup: { steps: ['install', 'configure', 'start'], result: { ok: true, facts: INSTALLED } } });
    const reply = l.setup.act(routeId(0), 'setup', { node: '/opt/node' });
    expect(reply).toMatchObject({ ok: true, state: { run: { state: 'running', startedBy: 'person', steps: [{ step: 'look', state: 'running' }, { step: 'install', state: 'waiting' }, { step: 'configure' }, { step: 'start' }] } } });
    // The route itself is untouched until everything has worked.
    expect(l.list.list()[0].remoteCommand).toEqual(['/opt/typed']);
    for (let i = 0; i < SETUP_LINES_KEPT + 5; i++) l.requests[0].onLine(`line ${i}`);
    // Lines wait for one timer; they do not each go to every window.
    expect(l.published).toHaveLength(1);
    await settle();
    expect(l.requests.map((r) => [r.action, r.node, r.packageSpec])).toEqual([['look', '/opt/node', undefined], ['setup', '/opt/node', `@nimbalyst/agent-host@${HOST_PACKAGE_VERSION}`]]);
    expect(l.published.map((state) => state.run!.steps.find((step) => step.state === 'running')?.step)).toEqual(['look', 'install', 'configure', 'start', undefined]);
    expect(l.installs).toEqual([{ command: [LAUNCHER], installed: { version: '0.1.0', at: 1_000_000 }, rebuild: true }]);
    const last = l.published.at(-1)!;
    expect(last).toMatchObject({ installed: { version: '0.1.0' }, look: { node: { version: '22.20.0' }, working: false }, run: { state: 'done', endedAt: 1_000_000 }, interruptsTurns: { update: true, setup: false } });
    expect(last.run!.steps.every((step) => step.state === 'done')).toBe(true);
    expect(last.run!.lines).toHaveLength(SETUP_LINES_KEPT);
    expect(last.run!.lines.at(-1)).toBe(`line ${SETUP_LINES_KEPT + 4}`);
    expect(l.time.pending()).toEqual([]);
  });

  it.each([
    ['noNode', { host: 'unknown' }, undefined, /no Node on the PATH ssh commands get/],
    ['nodeNotUsable', { host: 'unknown' }, '/opt/node', /\/opt\/node did not run as Node/],
    ['nodeTooOld', { ...LOOKED, nodeVersion: '18.20.4', nodeSupported: 'no' }, undefined, /Node 18\.20\.4 at \/usr\/bin\/node/],
    ['noNpm', { node: '/usr/bin/node', nodeVersion: '22.20.0', nodeSupported: 'yes' }, undefined, /no npm/],
  ])('stops after looking: %s', async (code, facts, node, message) => {
    const l = setupLab([{}], { look: { ok: true, facts: facts as unknown as Record<string, string> } });
    l.setup.act(routeId(0), 'setup', node ? { node } : {});
    await settle();
    expect(l.ran).toEqual(['look']);
    expect(l.run()).toMatchObject({ state: 'failed', failure: { code, step: 'look', message: expect.stringMatching(message) }, steps: [{ state: 'failed' }, { state: 'waiting' }, { state: 'waiting' }, { state: 'waiting' }] });
    expect(l.installs).toEqual([]);
  });

  it('changes nothing when a setup fails, is cut off, or does not say where it installed, and does not try again by itself', async () => {
    for (const [setup, state] of [
      [failure('start', 'hostDidNotStart', { facts: INSTALLED }), 'failed'],
      [failure('install', 'stepSilent', { uncertain: true }), 'uncertain'],
      [{ ok: true as const, facts: { launcher: 'relative/install/nimbalyst-node', installedVersion: '0.1.0' } }, 'failed'],
    ] as const) {
      const l = setupLab([{}], { setup });
      l.setup.act(routeId(0), 'setup');
      await settle();
      expect(l.run()).toMatchObject({ state });
      expect(l.run()!.steps.some((step) => step.state === state)).toBe(true);
      expect(l.installs).toEqual([]);
      expect(l.time.pending()).toEqual([]);
      expect(l.ran).toEqual(['look', 'setup']);
    }
  });

  it('answers busy for this entry\'s own action and a node that is no path; what another entry is doing is for the machine to say', async () => {
    const l = setupLab([{}, {}], { look: 'hold', update: failure('install', 'busy') });
    expect(l.setup.act(routeId(0), 'setup', { node: 'node' })).toMatchObject({ ok: false, reason: 'invalidInput' });
    expect(l.setup.act(routeId(0), 'setup')).toMatchObject({ ok: true });
    expect(l.setup.act(routeId(0), 'uninstall')).toMatchObject({ ok: false, reason: 'busy' });
    // This entry never ran Set up, and asks all the same.
    expect(l.setup.act(routeId(1), 'update')).toMatchObject({ ok: true });
    await settle();
    expect(l.run(1)).toMatchObject({ state: 'failed', failure: { code: 'busy' } });
    // Removing the route ends its run, and nothing is published for it.
    l.setup.onRouteRemoved(routeId(0));
    l.list.remove(routeId(0));
    const count = l.published.length;
    await settle();
    expect(l.published).toHaveLength(count);
    expect(l.installs).toEqual([]);
  });

  it('records what an update installed even when the host then does not start, and never changes a command by it', async () => {
    const updated = { ok: true as const, facts: { ...INSTALLED, installedVersion: '0.2.0' } };
    const l = setupLab([MANAGED, { remoteCommand: ['/opt/typed'] }], { update: { ...failure('start', 'hostDidNotStart'), facts: updated.facts } });
    l.setup.act(routeId(0), 'update');
    await settle();
    expect(l.run()).toMatchObject({ state: 'failed', failure: { code: 'hostDidNotStart' }, steps: [{ step: 'install' }, { step: 'stop' }, { step: 'start', state: 'failed' }] });
    l.setup.act(routeId(1), 'update');
    await settle();
    expect(l.installs).toEqual([{ installed: { version: '0.2.0', at: 1_000_000 }, rebuild: true }, { installed: null, rebuild: true }]);
    expect(l.list.list().map((record) => record.remoteCommand)).toEqual([[LAUNCHER], ['/opt/typed']]);
  });

  it('shows an update that could not replace the program and the start of what was there, connects again, and keeps that failure on the card', async () => {
    const l = setupLab([MANAGED], { update: { steps: ['install', 'stop', 'install failed', 'start'], result: failure('install', 'stepFailed') } });
    l.setup.act(routeId(0), 'update');
    await settle();
    expect(l.run()).toMatchObject({ state: 'failed', failure: { code: 'stepFailed', step: 'install' }, steps: [{ step: 'install', state: 'failed' }, { step: 'stop', state: 'done' }, { step: 'start', state: 'done' }] });
    expect(l.reconnects).toEqual([routeId(0)]);
    expect(l.installs).toEqual([]);
    await l.outage();
    expect(l.ran).toEqual(['update']);
  });

  it('reads an update put back after its new host was started and stopped again as one failed install with the old host running', async () => {
    // As the helper prints it: no installed facts, since the new program did not stay.
    const l = setupLab([MANAGED], { update: { steps: ['install', 'stop', 'start', 'stop', 'install failed', 'start'], result: failure('install', 'hostDidNotStart', { facts: { started: 'yes' } }) } });
    l.setup.act(routeId(0), 'update');
    await settle();
    expect(l.run()).toMatchObject({ state: 'failed', failure: { code: 'hostDidNotStart', step: 'install' } });
    expect(l.run()!.steps).toEqual([{ step: 'install', state: 'failed' }, { step: 'stop', state: 'done' }, { step: 'start', state: 'done' }]);
    expect(l.reconnects).toEqual([routeId(0)]);
    expect(l.installs).toEqual([]);
    expect(l.list.list()[0].installed).toEqual(INSTALL);
    const view = remoteHostSetupView({ routeId: routeId(0), label: 'dev', sshAlias: 'devbox', folders: [], status: { state: 'ready' }, installed: INSTALL }, { state: l.setup.state(routeId(0)), providers: null }, null);
    expect(view!.outcome!.text).toBe('Updating the host on devbox failed while installing the host. why The program that was there before was started again.');
  });

  it('leaves the connection alone when an update\'s install failed, and the next outage still has its start', async () => {
    const l = setupLab([MANAGED], { update: failure('install', 'npmFailed') });
    l.view({ state: 'ready' });
    l.setup.act(routeId(0), 'update');
    await settle();
    expect(l.run()).toMatchObject({ state: 'failed', steps: [{ step: 'install', state: 'failed' }, { step: 'stop', state: 'waiting' }, { step: 'start', state: 'waiting' }] });
    expect(l.reconnects).toEqual([]);
    expect(l.installs).toEqual([]);
    await l.outage();
    expect(l.ran).toEqual(['update', 'start connect']);
  });

  it('says which agents are not installed, in the run and in the look, and calls it done', async () => {
    const facts = { ...INSTALLED, missingAgents: 'Claude, Codex' };
    const l = setupLab([{}], { look: { ok: true, facts: { ...LOOKED, missingAgents: 'Codex' } }, setup: { ok: true, facts } });
    l.setup.act(routeId(0), 'setup');
    await settle();
    expect(l.run()).toMatchObject({ state: 'done', missingAgents: ['Claude', 'Codex'] });
    expect(l.setup.state(routeId(0)).look).toMatchObject({ missingAgents: ['Codex'] });
    l.setup.act(routeId(0), 'uninstall');
    await settle();
    expect(l.run()).not.toHaveProperty('missingAgents');
  });

  it('after an update was cut off, the next attempt may ask for a start; after an uninstall it may not', async () => {
    for (const [action, asks] of [['update', ['start connect']], ['uninstall', []]] as const) {
      const l = setupLab([MANAGED], { [action]: failure('stop', 'connectionLost', { uncertain: true }) });
      l.setup.act(routeId(0), action);
      await settle();
      await l.outage();
      expect(l.ran, action).toEqual([action, ...asks]);
    }
  });

  it('publishes with a look what Set up would stop on and where the agents\' programs are, and says when the look is from before a change', async () => {
    const program = '/home/me/.nimbalyst-node/install/node_modules/@openai/codex-linux-arm64/vendor/t/bin/codex';
    const facts: Record<string, string> = { ...LOOKED, codexProgram: program, claudeProgram: 'claude' };
    const answers = { look: { ok: true as const, facts } };
    // Whose command it is comes from the install records, not from how it is spelled.
    const l = setupLab([{ remoteCommand: ['/opt/typed'] }, MANAGED, {}, { remoteCommand: ['/opt/team/install/nimbalyst-node'] }, { remoteCommand: [LAUNCHER] }], answers);
    const state = (n = 0) => l.setup.state(routeId(n));
    expect([0, 1, 2, 3, 4].map((n) => state(n).typedCommand)).toEqual([true, false, false, true, false]);
    l.setup.act(routeId(0), 'look');
    await settle();
    // A program that is no full path is none.
    expect(state()).toMatchObject({ lookStale: false, look: { problem: null, programs: { claude: null, codex: program } } });
    l.setup.act(routeId(0), 'setup');
    await settle();
    expect(state()).toMatchObject({ lookStale: true, typedCommand: false });
    // A path too long to be kept whole is not a path to run.
    answers.look.facts = { host: 'unknown', codexProgram: `/${'x'.repeat(2_000)}` };
    l.setup.act(routeId(0), 'look');
    await settle();
    expect(state()).toMatchObject({ lookStale: false, run: { action: 'look', state: 'done' }, look: { problem: { code: 'noNode', message: expect.stringMatching(/no Node on the PATH/) }, programs: { codex: null } } });
  });

  it('shows the start of the host again after an uninstall refused once it had stopped it, and connects again once; a plain uninstall has no such step', async () => {
    const l = setupLab([MANAGED], { uninstall: { steps: ['stop', 'uninstall', 'uninstall failed', 'start'], result: failure('uninstall', 'protectedData') } });
    expect(await l.setup.uninstallFirst(routeId(0))).toMatchObject({ removed: false, uninstall: 'failed' });
    expect(l.run()).toMatchObject({ state: 'failed', failure: { code: 'protectedData', step: 'uninstall' } });
    expect(l.run()!.steps).toEqual([{ step: 'stop', state: 'done' }, { step: 'uninstall', state: 'failed' }, { step: 'start', state: 'done' }]);
    expect(l.reconnects).toEqual([routeId(0)]);
    // Still the entry's install.
    expect(l.installs).toEqual([]);

    const plain = setupLab([MANAGED], { uninstall: { steps: ['stop', 'uninstall'], result: { ok: true, facts: {} } } });
    expect(await plain.setup.uninstallFirst(routeId(0))).toBeNull();
    expect(plain.run()!.steps).toEqual([{ step: 'stop', state: 'done' }, { step: 'uninstall', state: 'done' }]);
    expect(plain.reconnects).toEqual([]);
  });

  it('publishes whether npm ran or the host that was there was kept, from the script\'s own notes', async () => {
    // The notes this reads are the helper's.
    for (const note of ['"npm install --prefix "', '"a host is running from "']) expect(HOST_SETUP_SCRIPT).toContain(note);
    const l = setupLab([{}], { setup: 'hold' });
    l.setup.act(routeId(0), 'setup');
    await settle();
    expect(l.run()).not.toHaveProperty('program');
    const { onLine } = l.requests[1];
    onLine('npm install --prefix /home/me/.nimbalyst-node/install/next @nimbalyst/agent-host@0.1.0');
    onLine('npm http cache x');
    expect(l.run()).toMatchObject({ program: 'installed' });
    // A person started a host from there while npm ran.
    onLine(`a host is running from ${'/home/long'.repeat(40)}`);
    expect(l.run()).toMatchObject({ program: 'kept' });
    l.release[0]({ ok: true, facts: INSTALLED });
    await settle();
    expect(l.run()).toMatchObject({ state: 'done', program: 'kept' });
  });

  it('names the other entries that run the same install, and none for a host installed another way', () => {
    const typed = { remoteCommand: ['/opt/typed'] };
    const l = setupLab([{ ...MANAGED, label: 'a' }, { ...MANAGED, label: 'b' }, { remoteCommand: [LAUNCHER], label: 'c' }, { ...MANAGED, label: 'elsewhere', sshAlias: 'other' }, { ...MANAGED, label: 'own', remoteCommand: ['/srv/other/install/nimbalyst-node'] }, { ...typed, label: 'x' }, { ...typed, label: 'y' }, { label: 'default' }, { label: 'default 2' }]);
    expect(l.list.list().map((record) => l.setup.state(record.routeId).sharedWith)).toEqual([['b', 'c'], ['a', 'c'], ['a', 'b'], [], [], [], [], [], []]);
    // As it is now, not as it was when something was last published.
    l.list.remove(routeId(1));
    expect(l.setup.state(routeId(0)).sharedWith).toEqual(['c']);
  });

  it('uninstalls for a removal and says what became of it, with the path to node', async () => {
    const ok = setupLab([MANAGED]);
    expect(await ok.setup.uninstallFirst(routeId(0), { node: '/opt/node' })).toBeNull();
    expect(ok.requests.map((r) => [r.action, r.node])).toEqual([['uninstall', '/opt/node']]);
    for (const [uninstall, uninstalled] of [[failure('stop', 'hostNotKeeperOwned'), 'failed'], [failure('stop', 'connectionLost', { uncertain: true }), 'uncertain']] as const) {
      expect(await setupLab([MANAGED], { uninstall }).setup.uninstallFirst(routeId(0))).toEqual({ removed: false, uninstall: uninstalled, message: 'why' });
    }
    const busy = setupLab([MANAGED], { update: 'hold' });
    busy.setup.act(routeId(0), 'update');
    expect(await busy.setup.uninstallFirst(routeId(0))).toMatchObject({ removed: false, uninstall: 'notStarted' });
    expect(busy.ran).toEqual(['update']);
  });

  it('forgets the install after an uninstall and leaves the command', async () => {
    const l = setupLab([MANAGED]);
    l.setup.act(routeId(0), 'uninstall');
    await settle();
    expect(l.installs).toEqual([{ installed: null }]);
    expect(l.list.list()[0]).toMatchObject({ remoteCommand: [LAUNCHER] });
    await l.outage();
    expect(l.ran).toEqual(['uninstall']);
  });
});

describe('the look a page asks for by itself', () => {
  const missing = { state: 'unreachable', since: 1, lastFailure: { code: 'commandNotFound' } };

  it('runs once per outage where there is no host command, whoever asks and however often the attempts end the same way', async () => {
    const l = setupLab();
    expect(l.setup.lookByItself(routeId(0))).toBe(false);
    l.view(missing);
    // Two windows, or a page opened again.
    expect([l.setup.lookByItself(routeId(0)), l.setup.lookByItself(routeId(0))]).toEqual([true, false]);
    await settle();
    l.view({ state: 'connecting', attempt: 1 });
    l.view({ ...missing, since: 2 });
    expect(l.setup.lookByItself(routeId(0))).toBe(false);
    // A person's own look is not counted or held back.
    expect(l.setup.act(routeId(0), 'look')).toMatchObject({ ok: true });
    await settle();
    l.view({ state: 'ready' });
    expect(l.setup.lookByItself(routeId(0))).toBe(false);
    l.view(missing);
    expect(l.setup.lookByItself(routeId(0))).toBe(true);
    await settle();
    expect(l.ran).toEqual(['look', 'look', 'look']);
  });

  it('runs once per app start and once after each Set up or Update of a connected installed entry, also when it failed', async () => {
    const answers = { look: failure('look', 'cannotConnect') as Answer };
    const l = setupLab([MANAGED], answers);
    l.view({ state: 'ready' });
    expect(l.setup.lookByItself(routeId(0))).toBe(true);
    await settle();
    expect(l.setup.lookByItself(routeId(0))).toBe(false);
    answers.look = { ok: true, facts: LOOKED };
    l.setup.act(routeId(0), 'update');
    await settle();
    expect(l.setup.lookByItself(routeId(0))).toBe(true);
    await settle();
    l.view({ state: 'connecting', attempt: 1 });
    l.view({ state: 'ready' });
    expect(l.setup.lookByItself(routeId(0))).toBe(false);
    expect(l.ran).toEqual(['look', 'update', 'look']);
  });

  it('says that the look for a connected entry failed until one works, and leaves looking again to the person', async () => {
    const answers = { look: failure('look', 'cannotConnect') as Answer, update: failure('install', 'npmFailed') };
    const l = setupLab([MANAGED], answers);
    const failed = () => l.setup.state(routeId(0)).lookFailed;
    l.view({ state: 'ready' });
    expect(failed()).toBeNull();
    l.setup.lookByItself(routeId(0));
    await settle();
    expect(l.published.at(-1)!.lookFailed).toBe('why');
    // Pressed: not held back by the look already spent. It fails again, and nothing follows by itself.
    for (let i = 0; i < 2; i++) {
      expect(l.setup.act(routeId(0), 'look')).toMatchObject({ ok: true });
      await settle();
      expect(failed()).toBe('why');
      expect(l.setup.lookByItself(routeId(0))).toBe(false);
    }
    // Another run in between does not take the message away.
    l.setup.act(routeId(0), 'update');
    await settle();
    expect(failed()).toBe('why');
    answers.look = { ok: true, facts: LOOKED };
    l.setup.act(routeId(0), 'look');
    await settle();
    expect(failed()).toBeNull();
    expect(l.ran).toEqual(['look', 'look', 'look', 'update', 'look']);
  });

  it('keeps saying that the look failed until a look has worked: an update or a setup that names an install is no look', async () => {
    const PROGRAM = '/home/me/.nimbalyst-node/install/node_modules/@openai/codex-linux-arm64/vendor/t/bin/codex';
    const found: Answer = { ok: true, facts: { ...LOOKED, codexProgram: PROGRAM } };
    const answers: Partial<Record<string, Answer>> = { look: failure('look', 'cannotConnect') };
    const l = setupLab([MANAGED], answers);
    const state = () => l.setup.state(routeId(0));
    const card = () => remoteHostSetupView({ routeId: routeId(0), label: 'dev', sshAlias: 'devbox', folders: [], status: { state: 'ready' }, installed: state().installed! }, { state: state(), providers: [{ provider: 'openai-codex', installed: true, signIn: 'notSignedIn' }] }, null)!;
    const act = async (action: 'look' | 'setup' | 'update') => { l.setup.act(routeId(0), action); await settle(); };
    l.view({ state: 'ready' });
    l.setup.lookByItself(routeId(0));
    await settle();
    // The new host could not be stopped, so the new program stays and is named, and the failure on the card holds back a look.
    answers.update = failure('start', 'hostDidNotStart', { facts: INSTALLED });
    await act('update');
    l.view({ state: 'ready' });
    expect(l.setup.lookByItself(routeId(0))).toBe(false);
    expect(card()).toMatchObject({ signIn: [], lookAgain: expect.stringContaining('why') });
    // The same where nobody knows how it ended, and for a setup that failed after its own look had worked.
    answers.update = failure('start', 'connectionLost', { facts: INSTALLED, uncertain: true });
    await act('update');
    expect(state().lookFailed).toBe('why');
    answers.look = found;
    answers.setup = failure('start', 'hostDidNotStart', { facts: INSTALLED });
    await act('setup');
    expect(state().lookFailed).toBe('why');
    // One that worked, but found no program before it installed them, leaves that to the look that follows.
    answers.setup = { ok: true, facts: INSTALLED };
    answers.look = { ok: true, facts: LOOKED };
    await act('setup');
    expect(state()).toMatchObject({ run: { state: 'done' }, lookFailed: 'why' });
    answers.look = found;
    await act('setup');
    expect(state()).toMatchObject({ run: { state: 'done' }, lookFailed: null });
    expect(card().signIn).toHaveLength(1);
  });

  it('never replaces a failure that is shown, or a run that is going, whatever the window that asked still had on screen', async () => {
    const l = setupLab([{}], { setup: failure('install', 'npmFailed') });
    l.view(missing);
    l.setup.act(routeId(0), 'setup');
    expect(l.setup.lookByItself(routeId(0))).toBe(false);
    await settle();
    expect(l.setup.lookByItself(routeId(0))).toBe(false);
    expect(l.run()).toMatchObject({ action: 'setup', state: 'failed' });
    expect(l.ran).toEqual(['look', 'setup']);
    // One the card no longer shows does not stand in the way: the busy start of an entry that is connected.
    const lost = setupLab([MANAGED], { start: failure('start', 'busy') });
    await lost.outage();
    expect(lost.setup.lookByItself(routeId(0))).toBe(false);
    lost.view({ state: 'ready' });
    expect(lost.setup.lookByItself(routeId(0))).toBe(true);
  });
});

describe('start on connect', () => {
  it('asks only for an entry whose command is a launcher setup returned, whichever entry ran the setup', async () => {
    const l = setupLab([MANAGED, { remoteCommand: [LAUNCHER] }, {}, { remoteCommand: ['/opt/typed'] }, { sshAlias: 'other', remoteCommand: [LAUNCHER] }]);
    for (const n of [2, 3, 4]) await l.outage(n);
    expect(l.ran).toEqual([]);
    await l.outage(1);
    expect(l.ran).toEqual(['start connect']);
    expect(l.reconnects).toEqual([routeId(1)]);
    // Starting changes no entry.
    expect(l.installs).toEqual([]);
  });

  it('asks once until the route has connected again, whatever the machine answered, and as the person after Retry', async () => {
    for (const start of [undefined, failure('start', 'startSpent'), failure('start', 'newerSetup'), failure('start', 'connectionLost', { uncertain: true })]) {
      const l = setupLab([MANAGED], { ...(start ? { start } : {}) });
      // Only an attempt that ended and says so counts.
      l.view(l.notRunning);
      l.view({ state: 'connecting', attempt: 1, lastFailure: { code: 'hostNotRunning' } });
      l.view({ state: 'connecting', attempt: 1, waiting: true, lastFailure: { code: 'cannotConnect' } });
      expect(l.ran).toEqual([]);
      for (let i = 0; i < 5; i++) await l.outage();
      l.view({ state: 'connecting', attempt: 9 });
      l.view({ state: 'unreachable', since: 1, lastFailure: { code: 'hostNotRunning' } });
      await settle();
      expect(l.ran).toEqual(['start connect']);
      expect(l.run()).toMatchObject({ startedBy: 'connect', state: !start ? 'done' : 'uncertain' in (start as { failure: object }).failure ? 'uncertain' : 'failed' });

      l.setup.onRetry(routeId(0));
      // The route says its old failure again before it attempts.
      l.view(l.notRunning);
      await settle();
      expect(l.ran).toHaveLength(1);
      await l.outage();
      await l.outage();
      expect(l.ran).toEqual(['start connect', 'start person']);
      l.view({ state: 'ready' });
      await l.outage();
      expect(l.ran).toEqual(['start connect', 'start person', 'start connect']);
    }
  });

  it('asks again at the next attempt while the machine is busy, still as the person after Retry, since busy started nothing', async () => {
    const answers: Record<string, Answer> = { start: failure('start', 'busy') };
    const l = setupLab([MANAGED], answers);
    // As after an update was cut off: its helper is still ending npm there.
    await l.outage();
    await l.outage();
    expect(l.ran).toEqual(['start connect', 'start connect']);
    l.setup.onRetry(routeId(0));
    await l.outage();
    answers.start = failure('start', 'startSpent');
    await l.outage();
    await l.outage();
    expect(l.ran.slice(2)).toEqual(['start person', 'start person']);
  });

  it('lets a start already under way finish before what the person asks for, and starts nothing during an action', async () => {
    const l = setupLab([MANAGED], { start: 'hold', update: 'hold' });
    await l.outage();
    expect(l.setup.act(routeId(0), 'update')).toMatchObject({ ok: true, state: { run: { action: 'update', startedBy: 'person', lines: [expect.stringContaining('Waiting')] } } });
    await settle();
    expect(l.ran).toEqual(['start connect']);
    expect(l.requests[0].signal.aborted).toBe(false);
    l.release[0]({ ok: true, facts: {} });
    await settle();
    expect(l.ran).toEqual(['start connect', 'update']);
    // The host an update stopped is not an outage.
    await l.outage();
    expect(l.ran).toHaveLength(2);
    expect(l.run()).toMatchObject({ action: 'update', state: 'running' });
    // Quitting ends it, changes no route and leaves no timer.
    l.setup.close();
    await settle();
    expect(l.installs).toEqual([]);
    expect(l.time.pending()).toEqual([]);
  });
});

describe('the stored note', () => {
  it('survives a read, and a malformed one is no note rather than a lost host', () => {
    const record = { routeId: routeId(0), label: 'dev', sshAlias: 'devbox', remoteFolder: '/srv', createdAt: 1 };
    expect(validRecords([{ ...record, installed: { ...INSTALL, extra: 1 } }])).toEqual([{ ...record, installed: INSTALL }]);
    expect(validRecords([{ ...record, installed: 'yes' }])).toEqual([record]);
  });
});
