// @vitest-environment node
import { EventEmitter, getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import { hostFramingMarker, type HostFrame } from '@nimbalyst/collab-protocol';
import { createHostClient, createMemoryHostClientStore, type HostClientStatus } from '../hostClient';
import { formatBridgeErrorLine, formatBridgeVersionLine } from '../pipe';
import { buildSshArgs, buildSshCommandArgs, classifySshExit, createSshConnect, DEFAULT_SSH_POLICY, liveSshChildCount, quoteRemoteWord, runSshCommand, sshChildEnv, type SshExitFacts, type SshProcess, type SshStart } from '../sshTransport';

/**
 * The SSH transport with a scripted child process and recorded timers, so
 * every boundary of one connect attempt can be held and a fault injected
 * there. The real-process path (a fake ssh first on PATH, the real bridge and
 * host) is in packages/node's serveParts.test.ts.
 */

const settle = async (rounds = 6): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

describe('ssh arguments', () => {
  it('quotes every remote word for the remote shell and refuses what cannot be quoted', () => {
    expect(quoteRemoteWord('/srv/my app')).toBe(`'/srv/my app'`);
    expect(quoteRemoteWord(`it's; rm -rf ~ $(id) \`id\` "x"`)).toBe(`'it'\\''s; rm -rf ~ $(id) \`id\` "x"'`);
    expect(quoteRemoteWord('~/.local/bin/nimbalyst-node')).toBe(`~/'.local/bin/nimbalyst-node'`);
    expect(quoteRemoteWord('-n')).toBe(`'-n'`);
    expect(() => quoteRemoteWord('a\nb')).toThrow(/control character/);
  });

  it('puts the alias after -- and refuses one ssh would read as an option or a shell would split', () => {
    const args = buildSshArgs({ alias: 'user@devbox', remoteStateDir: '/home/me/state dir' }, { connectTimeoutSeconds: 10 });
    expect(args.slice(-3)).toEqual(['--', 'user@devbox', `'nimbalyst-node' 'bridge' '--state-dir' '/home/me/state dir'`]);
    expect(buildSshArgs({ alias: 'devbox' }, { connectTimeoutSeconds: 10, nonce: 'ab'.repeat(16) }).at(-1)).toBe(`'nimbalyst-node' 'bridge' '--nonce' '${'ab'.repeat(16)}'`);
    expect(args).toEqual(expect.arrayContaining(['BatchMode=yes', 'ConnectTimeout=10', '-T', '-a', '-x', 'ClearAllForwardings=yes', 'PermitLocalCommand=no', 'ControlMaster=no']));
    expect(args.join(' ')).not.toMatch(/StrictHostKeyChecking|UserKnownHostsFile|ForwardAgent=yes/);
    for (const alias of ['-oProxyCommand=id', 'a b', 'a;b', "a'b", 'a$(id)', 'a`id`', 'a|b', 'a\tb', '']) {
      expect(() => buildSshArgs({ alias }, { connectTimeoutSeconds: 10 }), alias).toThrow(expect.objectContaining({ name: 'HostRouteError', failure: expect.objectContaining({ code: 'invalidRoute' }) }));
    }
  });

  it('gives ssh only the allowlisted environment', () => {
    expect(sshChildEnv({ HOME: '/home/me', PATH: '/usr/bin', SSH_AUTH_SOCK: '/tmp/agent', ANTHROPIC_API_KEY: 'k', GITHUB_TOKEN: 't', LANG: 'C', NODE_OPTIONS: '--require x' }))
      .toEqual({ HOME: '/home/me', PATH: '/usr/bin', SSH_AUTH_SOCK: '/tmp/agent', SSH_ASKPASS_REQUIRE: 'never' });
  });

  // ssh -G prints the configuration ssh would use and connects to nothing.
  // The config is synthetic and ssh's environment minimal; nothing under ~/.ssh is read.
  const sshG = spawnSync('ssh', ['-G', '-F', '/dev/null', 'probe'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
  it.skipIf(sshG.status !== 0)('wins over a config that would background, share, silence or redirect the connection', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'nssh-g-'));
    try {
      const config = [
        'Host devbox',
        '  HostName devbox.invalid',
        '  ForkAfterAuthentication yes', '  ControlMaster auto', '  ControlPath /tmp/cm-%r', '  ControlPersist yes',
        '  StdinNull yes', '  SessionType none', '  RemoteCommand echo hi', '  LogLevel QUIET', '  Tunnel yes',
        '  SetEnv FOO=bar', '  ForwardAgent yes', '  ForwardX11 yes', '  LocalForward 8080 localhost:80',
        '  PermitLocalCommand yes', '  BatchMode no', '  RequestTTY force', '  EscapeChar ~',
        '',
      ].join('\n');
      // A file, not /dev/stdin: on Linux a child's piped stdin is a socket, which ssh cannot open by path.
      const configFile = path.join(home, 'config');
      writeFileSync(configFile, config, { mode: 0o600 });
      const args = buildSshArgs({ alias: 'devbox' }, { connectTimeoutSeconds: 10, extra: ['-G', '-F', configFile], nonce: 'ab'.repeat(16) });
      const result = spawnSync('ssh', args, { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: home } });
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      const seen = new Map(result.stdout.split('\n').filter(Boolean).map((line) => { const at = line.indexOf(' '); return [line.slice(0, at), line.slice(at + 1)] as const; }));
      expect(Object.fromEntries(['batchmode', 'forkafterauthentication', 'controlmaster', 'controlpersist', 'stdinnull', 'sessiontype', 'loglevel', 'tunnel', 'setenv', 'forwardagent', 'forwardx11', 'permitlocalcommand', 'requesttty', 'escapechar', 'clearallforwardings'].map((key) => [key, seen.get(key)]))).toEqual({
        batchmode: 'yes', forkafterauthentication: 'no', controlmaster: 'false', controlpersist: 'no', stdinnull: 'no', sessiontype: 'default',
        loglevel: 'INFO', tunnel: 'false', setenv: 'NIMBALYST_BRIDGE=1', forwardagent: 'no', forwardx11: 'no', permitlocalcommand: 'no',
        requesttty: 'false', escapechar: 'none', clearallforwardings: 'yes',
      });
      // Absent means none: no shared socket, no command of the config's own, no forward.
      expect([...seen.keys()].filter((key) => ['controlpath', 'remotecommand', 'localforward'].includes(key))).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('ssh exit diagnosis', () => {
  const base: SshExitFacts = { alias: 'devbox', remoteCommand: `'nimbalyst-node' 'bridge'`, exitCode: 255, signal: null, stderr: '', stdout: '', sawBridge: false, established: false, local: false };

  it('reads a dropped connection as a drop whatever ssh says about it', () => {
    expect(classifySshExit({ ...base, established: true, sawBridge: true, stderr: 'Connection reset by 10.0.0.2 port 22\r\n' })).toMatchObject({ code: 'connectionDropped', transient: true });
    expect(classifySshExit({ ...base, established: true, exitCode: 0 })).toMatchObject({ code: 'connectionDropped', message: expect.stringContaining('host ended') });
  });

  it('tells a changed key from an unknown one, and a missing command from a failed connection', () => {
    expect(classifySshExit({ ...base, stderr: 'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\r\nHost key verification failed.\r\n' }).code).toBe('hostKeyChanged');
    expect(classifySshExit({ ...base, stderr: 'Host key verification failed.\r\n' }).code).toBe('hostKeyUnknown');
    expect(classifySshExit({ ...base, exitCode: 127, stderr: 'zsh:1: command not found: nimbalyst-node\n' }).code).toBe('commandNotFound');
    expect(classifySshExit({ ...base, exitCode: 126, stderr: 'zsh:1: permission denied: /opt/nimbalyst-node\n' })).toMatchObject({ code: 'commandNotFound', message: expect.stringContaining('could not run') });
    expect(classifySshExit({ ...base, stderr: 'ssh: connect to host devbox port 22: Operation timed out\r\n' }).code).toBe('cannotConnect');
    expect(classifySshExit({ ...base, stderr: '/Users/me/.ssh/config: line 3: Bad configuration option: hostnme\r\n' }).code).toBe('sshConfig');
    // Escape sequences from a remote banner never reach the person.
    expect(classifySshExit({ ...base, exitCode: 1, stderr: '\u001b[31mboom\u001b[0m\u0007\n' }).detail).toBe('boom');
    // A bridge from before --nonce refuses the argument: too old, not missing.
    expect(classifySshExit({ ...base, exitCode: 1, stderr: 'unknown argument: --nonce\n' })).toMatchObject({ code: 'bridgeUnsupported', incompatible: 'updateHost' });
  });
});

// ---------------------------------------------------------------------------
// Lifecycle matrix
// ---------------------------------------------------------------------------

interface Timer { id: number; owner: 'client' | 'transport'; ms: number; cb: () => void }

function clock() {
  const pending = new Map<number, Timer>();
  let next = 1;
  const forOwner = (owner: Timer['owner']) => ({
    setTimer: (cb: () => void, ms: number) => { const id = next++; pending.set(id, { id, owner, ms, cb }); return id; },
    clearTimer: (handle: unknown) => { pending.delete(handle as number); },
  });
  return {
    client: forOwner('client'),
    transport: forOwner('transport'),
    pending: () => [...pending.values()],
    /** Fire the earliest-due pending timer of an owner (ties: oldest). */
    fire(owner?: Timer['owner'], ms?: number): boolean {
      const candidates = [...pending.values()].filter((t) => (!owner || t.owner === owner) && (ms === undefined || t.ms === ms)).sort((a, b) => a.ms - b.ms || a.id - b.id);
      const timer = candidates[0];
      if (!timer) return false;
      pending.delete(timer.id);
      timer.cb();
      return true;
    },
  };
}

/**
 * A supervised ssh as `startProcess` returns one. `cooperative` exits when
 * its stdin ends or when told to terminate, as ssh does; a stubborn one (its
 * supervisor wedged) only dies of `kill()`. Signals are recorded as the
 * group would get them: terminate is SIGTERM, kill is SIGKILL.
 */
class FakeChild extends EventEmitter implements SshProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid: number;
  readonly signals: string[] = [];
  /** Anything asked of it after its `exit`: the transport must not. */
  readonly afterExit: string[] = [];
  exited = false;
  /** `exit` has been emitted: the supervisor is no longer this side's to signal. */
  reported = false;
  stdinEnded = false;
  /** When set, `close` waits for `releaseClose()` (a holder of the pipes outside the group). */
  closeLag = false;
  private pendingClose = false;
  /** What the client wrote, as lines. */
  readonly written: string[] = [];
  constructor(pid: number, readonly cooperative: boolean, readonly start: SshStart) {
    super();
    this.pid = pid;
    let buffer = '';
    this.stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      this.written.push(...lines);
      this.emit('wrote');
    });
    this.stdin.on('finish', () => { this.stdinEnded = true; if (this.cooperative) this.die(0, null); });
  }
  owned(): boolean { return !this.reported; }
  terminate(): void {
    if (this.reported) { this.afterExit.push('terminate'); return; }
    this.signals.push('SIGTERM');
    if (this.cooperative) this.die(null, 'SIGTERM');
  }
  kill(): void {
    if (this.reported) { this.afterExit.push('kill'); return; }
    this.signals.push('SIGKILL');
    this.die(null, 'SIGKILL');
  }
  terminateSync(): void {
    if (this.reported) { this.afterExit.push('terminateSync'); return; }
    this.signals.push('SIGTERM');
  }
  releaseClose(): void { this.closeLag = false; if (this.pendingClose) { this.pendingClose = false; this.emit('close'); } }
  print(text: string): void { this.stdout.write(text); }
  die(code: number | null, signal: string | null, stderr?: string): void {
    if (this.exited) return;
    this.exited = true;
    if (stderr) this.stderr.write(stderr);
    // As the supervisor reports it: exit, then the streams end, then close.
    setImmediate(() => {
      this.reported = true;
      this.emit('exit', code, signal);
      this.stdout.end();
      this.stderr.end();
      setImmediate(() => { if (this.closeLag) this.pendingClose = true; else this.emit('close'); });
    });
  }
}

const NONCE = '0123456789abcdef0123456789abcdef';

const HELLO_RESULT = {
  protocol: 1,
  host: { hostId: 'host-1', name: 'devbox host', version: '0', bootId: 'boot-1', platform: 'linux' },
  epoch: 'm:1',
  capabilities: [],
  decisionKinds: [],
  limits: { maxFrameBytes: 655360, maxOpenSessions: 8, maxPageMessages: 100, maxPageBytes: 524288 },
};

type Boundary = 'spawned' | 'firstBytes' | 'marker' | 'hello';
type Fault = 'close' | 'exit' | 'error' | 'transportTimeout' | 'clientTimeout';

function lab(cooperative: boolean, extra: Partial<Parameters<typeof createSshConnect>[0]> = {}) {
  const time = clock();
  const children: FakeChild[] = [];
  const signals: AbortSignal[] = [];
  const connect = createSshConnect({
    alias: 'devbox',
    ...time.transport,
    newNonce: () => NONCE,
    startProcess: (start) => { const child = new FakeChild(1000 + children.length, cooperative, start); children.push(child); return child; },
    ...extra,
  });
  const client = createHostClient({
    connect: (signal) => { signals.push(signal!); return connect(signal); },
    store: createMemoryHostClientStore(),
    client: { name: 'matrix', version: '0', instanceId: 'm' },
    random: () => 0,
    ...time.client,
  });
  const statuses: HostClientStatus[] = [];
  client.onEvent((event) => { if (event.type === 'status') statuses.push(event.status); });
  return { time, children, signals, client, statuses };
}

/** Nothing of the lab's attempts may remain. */
function expectNothingLeft(l: ReturnType<typeof lab>, before: { exitListeners: number; live: number }): void {
  expect(l.time.pending()).toEqual([]);
  expect(l.children.every((child) => child.exited)).toBe(true);
  expect(l.children.flatMap((child) => child.afterExit)).toEqual([]);
  expect(liveSshChildCount()).toBe(before.live);
  expect(process.listenerCount('exit')).toBe(before.exitListeners);
  for (const signal of l.signals) expect(getEventListeners(signal, 'abort')).toHaveLength(0);
}

async function reach(l: ReturnType<typeof lab>, boundary: Boundary): Promise<void> {
  l.client.start();
  l.time.fire('client', 0); // the first attempt is scheduled at once
  await settle();
  const child = l.children[0]!;
  if (boundary === 'spawned') return;
  child.print(`Last login: today\n${formatBridgeVersionLine(undefined, NONCE)}`);
  await settle();
  if (boundary === 'firstBytes') return;
  child.print(hostFramingMarker());
  await settle();
  expect(child.written.map((line) => (JSON.parse(line) as HostFrame).type)).toEqual(['hello']);
  if (boundary === 'marker') return;
  const hello = JSON.parse(child.written[0]!) as { reqId: string };
  child.print(`${JSON.stringify({ type: 'reply', reqId: hello.reqId, ok: true, result: HELLO_RESULT })}\n`);
  await settle();
  expect(l.client.status().state).toBe('ready');
}

async function inject(l: ReturnType<typeof lab>, boundary: Boundary, fault: Fault): Promise<void> {
  const child = l.children[0]!;
  switch (fault) {
    case 'close': l.client.close(); break;
    case 'exit': child.die(255, null, 'Connection to devbox closed by remote host.\r\n'); break;
    case 'error': child.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' })); break;
    case 'transportTimeout': l.time.fire('transport'); break;
    // Before the pipe is handed over, the client's 30 s attempt deadline; after, its hello timeout.
    case 'clientTimeout': l.time.fire('client', boundary === 'spawned' || boundary === 'firstBytes' ? 30_000 : undefined); break;
  }
  await settle();
  // Whatever is due now runs on its own in a real process (the first
  // reconnect after a drop is immediate); nothing later does.
  while (l.time.fire(undefined, 0)) await settle();
}

/** What the client shows after the fault, before the person does anything. */
function expected(boundary: Boundary, fault: Fault): Partial<HostClientStatus> & Record<string, unknown> {
  if (fault === 'close') return { state: 'closed' };
  if (boundary === 'hello') {
    if (fault === 'exit' || fault === 'error') return { state: 'connecting', lastFailure: expect.objectContaining({ code: 'connectionDropped' }) };
    return { state: 'ready' }; // nothing is pending on an idle, ready connection
  }
  if (boundary === 'marker') {
    if (fault === 'exit' || fault === 'error') return { state: 'connecting', lastFailure: expect.objectContaining({ code: 'connectionDropped' }) };
    if (fault === 'transportTimeout') return { state: 'connecting' }; // no transport timer: the attempt is over
    return { state: 'connecting' }; // hello timed out: the client closed the pipe
  }
  if (fault === 'exit') return { state: 'connecting', lastFailure: expect.objectContaining({ code: 'routeFailed', detail: expect.stringContaining('closed by remote host') }) };
  if (fault === 'error') return { state: 'connecting', lastFailure: expect.objectContaining({ code: 'routeFailed' }) };
  if (fault === 'clientTimeout') return { state: 'connecting', lastFailure: expect.objectContaining({ code: 'connectTimeout' }) };
  return boundary === 'spawned'
    ? { state: 'connecting', lastFailure: expect.objectContaining({ code: 'noResponse' }) }
    : { state: 'connecting', lastFailure: expect.objectContaining({ code: 'noMarker', firstBytes: expect.stringContaining('Last login') }) };
}

/** Close the client and run timers out; then nothing of the attempt may remain. */
async function closeAndDrain(l: ReturnType<typeof lab>): Promise<void> {
  l.client.close();
  await settle();
  for (let i = 0; i < 10 && l.time.pending().length > 0; i++) { l.time.fire(); await settle(); }
}

describe('ssh transport lifecycle', () => {
  const boundaries: Boundary[] = ['spawned', 'firstBytes', 'marker', 'hello'];
  const faults: Fault[] = ['close', 'exit', 'error', 'transportTimeout', 'clientTimeout'];

  for (const cooperative of [true, false]) {
    for (const boundary of boundaries) {
      for (const fault of faults) {
        it(`${cooperative ? 'cooperative' : 'stubborn'} child, ${fault} at ${boundary}`, async () => {
          const exitListeners = process.listenerCount('exit');
          const liveBefore = liveSshChildCount();
          const l = lab(cooperative);
          await reach(l, boundary);
          await inject(l, boundary, fault);
          expect(l.client.status()).toMatchObject(expected(boundary, fault));
          // An attempt or connection that is over has already told its child
          // to stop, rather than leaving it to a timer of its own.
          const stillRunning = (fault === 'transportTimeout' && (boundary === 'marker' || boundary === 'hello')) || (fault === 'clientTimeout' && boundary === 'hello');
          if (!stillRunning) {
            const first = l.children[0]!;
            expect(first.exited || first.stdinEnded || first.signals.length > 0).toBe(true);
          }
          // A refusal the person must act on is never what a drop or a timeout shows.
          expect(l.statuses.some((status) => status.state === 'unreachable' || status.state === 'incompatible')).toBe(false);

          await closeAndDrain(l);
          expect(l.client.status().state).toBe('closed');
          expectNothingLeft(l, { exitListeners, live: liveBefore });
          // Only the stubborn child needed SIGKILL, and only after SIGTERM.
          for (const child of l.children) {
            if (child.signals.includes('SIGKILL')) expect(child.signals.indexOf('SIGTERM')).toBeLessThan(child.signals.indexOf('SIGKILL'));
            if (cooperative) expect(child.signals).not.toContain('SIGKILL');
          }
        });
      }
    }
  }

  it('reports what the bridge said instead of a host, and spawns nothing for a refused alias', async () => {
    const l = lab(true);
    l.client.start();
    l.time.fire('client', 0);
    await settle();
    l.children[0]!.print(`${formatBridgeVersionLine(undefined, NONCE)}${formatBridgeErrorLine('hostNotOwned', '/home/me/.nimbalyst-node is group- or world-writable', NONCE)}`);
    await settle();
    expect(l.client.status()).toMatchObject({ state: 'unreachable', lastFailure: { code: 'hostNotOwned', transient: false, detail: expect.stringContaining('world-writable') } });
    // Retry starts the schedule again.
    l.client.retry();
    l.time.fire('client', 0);
    await settle();
    expect(l.children).toHaveLength(2);
    await closeAndDrain(l);
    expect(l.time.pending()).toEqual([]);
    expect(liveSshChildCount()).toBe(0);

    const spawned: SshStart[] = [];
    const refused = createSshConnect({ alias: '-oProxyCommand=id', startProcess: (start) => { spawned.push(start); throw new Error('must not start'); } });
    await expect(refused()).rejects.toMatchObject({ failure: { code: 'invalidRoute' } });
    expect(spawned).toEqual([]);
  });

  it('acts only on bridge lines and a marker that follow this attempt\'s own bridge line', async () => {
    const l = lab(true);
    l.client.start();
    l.time.fire('client', 0);
    await settle();
    const child = l.children[0]!;
    expect(child.start.args.at(-1)).toContain(`'--nonce' '${NONCE}'`);
    // A login script printing look-alikes: an error with no nonce, one with
    // another nonce, and a marker before the bridge has spoken.
    child.print([
      formatBridgeErrorLine('hostNotOwned', 'banner says no'),
      formatBridgeErrorLine('hostNotRunning', 'banner says down', 'f'.repeat(32)),
      formatBridgeVersionLine(99, 'e'.repeat(32)),
      hostFramingMarker(),
    ].join(''));
    await settle();
    expect(child.written).toEqual([]);
    expect(l.client.status().state).toBe('connecting');
    child.print(`${formatBridgeVersionLine(undefined, NONCE)}${hostFramingMarker()}`);
    await settle();
    expect(child.written.map((line) => (JSON.parse(line) as HostFrame).type)).toEqual(['hello']);
    await closeAndDrain(l);
  });

  it('shows the bridge\'s message as printable text of a bounded length', async () => {
    const l = lab(true);
    l.client.start();
    l.time.fire('client', 0);
    await settle();
    const message = `\u001b]0;owned\u0007\u001b[2J/srv/state\u202e is writable\u0000 ${'x'.repeat(2000)}`;
    l.children[0]!.print(`${formatBridgeVersionLine(undefined, NONCE)}${formatBridgeErrorLine('hostNotOwned', message, NONCE)}`);
    await settle();
    const detail = (l.client.status() as { lastFailure?: { detail?: string } }).lastFailure!.detail!;
    expect(detail.startsWith('/srv/state is writable x')).toBe(true);
    expect(detail).not.toMatch(/[\u0000-\u001f\u007f\u202e]/);
    expect([...detail]).toHaveLength(600);
    await closeAndDrain(l);

    // A banner and nothing else: what it printed is shown the same way.
    const m = lab(true);
    m.client.start();
    m.time.fire('client', 0);
    await settle();
    m.children[0]!.print(`\u001b[1;31mWelcome\u001b[0m to‮ devbox\u0007\r\n${'y'.repeat(400)}\n`);
    await settle();
    m.time.fire('transport'); // the preamble's 10 s
    await settle();
    const firstBytes = (m.client.status() as { lastFailure?: { code?: string; firstBytes?: string } }).lastFailure!;
    expect(firstBytes.code).toBe('noMarker');
    expect(firstBytes.firstBytes!.startsWith('Welcome to devbox\nyyy')).toBe(true);
    expect([...firstBytes.firstBytes!]).toHaveLength(200);
    await closeAndDrain(m);
  });

  it('asks nothing of the process after its exit, even while something outside the group holds its pipes open', async () => {
    const before = { exitListeners: process.listenerCount('exit'), live: liveSshChildCount() };
    for (const graceful of [false, true]) {
      const l = lab(false);
      l.client.start();
      l.time.fire('client', 0);
      await settle();
      const child = l.children[0]!;
      child.closeLag = true;
      if (graceful) {
        // Open, then closed: stdin ends and the close grace starts.
        await reach(l, 'hello').catch(() => {});
      } else {
        // A failed attempt: stopped at once, with the hard-kill timer armed.
        l.time.fire('transport');
        await settle();
        expect(child.signals).toEqual(['SIGTERM']);
      }
      if (graceful) { l.client.close(); await settle(); }
      // The supervisor exits by itself; its streams stay open a while longer.
      child.die(0, null);
      await settle();
      for (let i = 0; i < 10 && l.time.pending().length > 0; i++) { l.time.fire(); await settle(); }
      expect({ graceful, afterExit: child.afterExit }).toEqual({ graceful, afterExit: [] });
      child.releaseClose();
      await settle();
      await closeAndDrain(l);
      expectNothingLeft(l, before);
    }
  });

  it('keeps hold of the process when an observer closes the client or throws', async () => {
    const before = { exitListeners: process.listenerCount('exit'), live: liveSshChildCount() };
    let client: ReturnType<typeof lab>['client'] | null = null;
    const l = lab(false, { onSpawn: () => { client?.close(); throw new Error('observer bug'); } });
    client = l.client;
    l.client.start();
    l.time.fire('client', 0);
    await settle();
    expect(l.client.status().state).toBe('closed');
    // Told to stop at once, then killed when it would not.
    expect(l.children[0]!.signals).toEqual(['SIGTERM']);
    for (let i = 0; i < 10 && l.time.pending().length > 0; i++) { l.time.fire(); await settle(); }
    expect(l.children[0]!.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expectNothingLeft(l, before);

    // An observer that only throws does not stop the attempt.
    const m = lab(true, { onSpawn: () => { throw new Error('observer bug'); }, onSshStarted: () => { throw new Error('observer bug'); } });
    await reach(m, 'hello');
    m.children[0]!.emit('target', 4242);
    await settle();
    expect(m.client.status().state).toBe('ready');
    await closeAndDrain(m);
    expectNothingLeft(m, before);
  });
});

describe('ssh policy', () => {
  const args = (policy?: Parameters<typeof buildSshArgs>[1]['policy']) => buildSshArgs({ alias: 'devbox' }, { connectTimeoutSeconds: 10, nonce: NONCE, ...(policy ? { policy } : {}) });
  const option = (list: string[], name: string) => list.filter((word, i) => list[i - 1] === '-o' && word.startsWith(`${name}=`));

  it('by default shares no connection and leaves Kerberos delegation to the config, as before', () => {
    expect(DEFAULT_SSH_POLICY).toEqual({ permanentFailures: 'stopUntilRetry', shareConnection: 'never', kerberosDelegation: 'followConfig' });
    expect(args()).toEqual(args(DEFAULT_SSH_POLICY));
    expect(option(args(), 'ControlPath')).toEqual(['ControlPath=none']);
    expect(option(args(), 'ControlMaster')).toEqual(['ControlMaster=no']);
    expect(option(args(), 'GSSAPIDelegateCredentials')).toEqual([]);
  });

  it('useExisting uses a master connection the config names but never creates one', () => {
    const shared = args({ shareConnection: 'useExisting' });
    expect(option(shared, 'ControlPath')).toEqual([]);
    expect(option(shared, 'ControlMaster')).toEqual(['ControlMaster=no']);
    expect(option(shared, 'ControlPersist')).toEqual(['ControlPersist=no']);
  });

  it('never delegation turns credential delegation off whatever the config says', () => {
    expect(option(args({ kerberosDelegation: 'never' }), 'GSSAPIDelegateCredentials')).toEqual(['GSSAPIDelegateCredentials=no']);
    expect(option(args({ kerberosDelegation: 'followConfig' }), 'GSSAPIDelegateCredentials')).toEqual([]);
  });

  const sshG = spawnSync('ssh', ['-G', '-F', '/dev/null', 'probe'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
  it.skipIf(sshG.status !== 0)('is what ssh itself resolves against a config that shares connections and delegates', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'nssh-policy-'));
    try {
      const config = ['Host devbox', '  HostName devbox.invalid', '  ControlMaster auto', '  ControlPath /tmp/cm-test-%h', '  GSSAPIAuthentication yes', '  GSSAPIDelegateCredentials yes', ''].join('\n');
      // A file, not /dev/stdin: on Linux a child's piped stdin is a socket, which ssh cannot open by path.
      const configFile = path.join(home, 'config');
      writeFileSync(configFile, config, { mode: 0o600 });
      const resolve = (policy: Parameters<typeof buildSshArgs>[1]['policy']) => {
        const list = buildSshArgs({ alias: 'devbox' }, { connectTimeoutSeconds: 10, extra: ['-G', '-F', configFile], nonce: NONCE, policy });
        const result = spawnSync('ssh', list, { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: home } });
        expect(result.status).toBe(0);
        return new Map(result.stdout.split('\n').filter(Boolean).map((line) => { const at = line.indexOf(' '); return [line.slice(0, at), line.slice(at + 1)] as const; }));
      };
      const defaults = resolve(DEFAULT_SSH_POLICY);
      expect([defaults.get('controlmaster'), defaults.get('controlpath'), defaults.get('gssapidelegatecredentials')]).toEqual(['false', undefined, 'yes']);
      const changed = resolve({ shareConnection: 'useExisting', kerberosDelegation: 'never' });
      expect([changed.get('controlmaster'), changed.get('controlpath'), changed.get('gssapidelegatecredentials')]).toEqual(['false', '/tmp/cm-test-devbox.invalid', 'no']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  /** Attempts until the client stops trying, each one refused as a login ssh cannot make. */
  async function refusedAttempts(l: ReturnType<typeof lab>, max: number): Promise<number> {
    let attempts = 0;
    while (attempts < max) {
      const before = l.children.length;
      while (l.children.length === before && l.time.fire('client')) await settle();
      if (l.children.length === before) break;
      attempts += 1;
      l.children.at(-1)!.die(255, null, 'devbox: Permission denied (publickey).\r\n');
      await settle();
      if (l.client.status().state === 'unreachable') break;
    }
    return attempts;
  }

  it('stopUntilRetry stops at the first refused login and Retry tries once more', async () => {
    const l = lab(true);
    l.client.start();
    expect(await refusedAttempts(l, 5)).toBe(1);
    expect(l.client.status()).toMatchObject({ state: 'unreachable', lastFailure: { code: 'authRefused', transient: false } });
    l.client.retry();
    expect(await refusedAttempts(l, 5)).toBe(1);
    await closeAndDrain(l);
  });

  it('retryAll keeps trying a refused login on the reconnect schedule, showing why', async () => {
    const l = lab(true, { policy: { permanentFailures: 'retryAll' } });
    l.client.start();
    expect(await refusedAttempts(l, 6)).toBe(6);
    expect(l.client.status()).toMatchObject({ state: 'connecting', lastFailure: { code: 'authRefused' } });
    await closeAndDrain(l);
  });

  it('retries n gives a refused login n more attempts, and Retry gives it n more again', async () => {
    const l = lab(true, { policy: { permanentFailures: { retries: 2 } } });
    l.client.start();
    expect(await refusedAttempts(l, 6)).toBe(3);
    expect(l.client.status()).toMatchObject({ state: 'unreachable', lastFailure: { code: 'authRefused', transient: false } });
    l.client.retry();
    expect(await refusedAttempts(l, 6)).toBe(3);
    await closeAndDrain(l);
  });
});

describe('one command of our own (runSshCommand)', () => {
  function command(cooperative: boolean) {
    const time = clock();
    const abort = new AbortController();
    const heard = { out: '', err: '' };
    let child!: FakeChild;
    const end = runSshCommand({
      alias: 'devbox', words: ['sh', '-s', '--', '~/state dir', "it's"], input: 'echo hi\n', signal: abort.signal, ...time.transport,
      env: { HOME: '/home/me', SECRET: 'x' },
      startProcess: (start) => (child = new FakeChild(1, cooperative, start)),
      onStdout: (text) => { heard.out += text; },
      onStderr: (text) => { heard.err += text; },
    });
    return { time, abort, heard, end, child };
  }

  it('has the bridge\'s options, quoting and environment, keeps stdin open, and reports the exit once everything is read', async () => {
    const before = liveSshChildCount();
    const c = command(true);
    const bridge = buildSshArgs({ alias: 'devbox' }, { connectTimeoutSeconds: 10 });
    expect(c.child.start.args.slice(0, -1)).toEqual(bridge.slice(0, -1));
    expect(c.child.start.args.at(-1)).toBe(`'sh' '-s' '--' ~/'state dir' 'it'\\''s'`);
    expect(c.child.start.env).toEqual({ HOME: '/home/me', SSH_ASKPASS_REQUIRE: 'never' });
    expect(() => buildSshCommandArgs('-oProxyCommand=id', ['sh'], { connectTimeoutSeconds: 10 })).toThrow(expect.objectContaining({ name: 'HostRouteError' }));
    await settle();
    expect(c.child.written).toEqual(['echo hi']);
    expect(c.child.stdinEnded).toBe(false);
    // A character split over two chunks arrives whole.
    c.child.stdout.write(Buffer.from('caf\u00e9').subarray(0, 4));
    c.child.stdout.write(Buffer.from('caf\u00e9').subarray(4));
    c.child.die(3, null, 'last words');
    await expect(c.end).resolves.toEqual({ ended: 'exit', exitCode: 3, signal: null });
    expect(c.heard).toEqual({ out: 'caf\u00e9', err: 'last words' });
    expect(c.time.pending()).toEqual([]);
    expect(liveSshChildCount()).toBe(before);
  });

  it.each([true, false])('answers at once when the caller ends it, stops ssh, and asks nothing of it after its exit (cooperative: %s)', async (cooperative) => {
    const before = liveSshChildCount();
    const c = command(cooperative);
    await settle();
    c.abort.abort();
    await expect(c.end).resolves.toEqual({ ended: 'stopped' });
    if (!cooperative) {
      // Tracked until it has gone, then killed after the grace.
      await settle();
      expect(liveSshChildCount()).toBe(before + 1);
      expect(c.time.fire('transport')).toBe(true);
    }
    await settle();
    expect(c.child.signals).toEqual(cooperative ? ['SIGTERM'] : ['SIGTERM', 'SIGKILL']);
    expect(c.child.afterExit).toEqual([]);
    expect(c.time.pending()).toEqual([]);
    expect(liveSshChildCount()).toBe(before);
    expect(getEventListeners(c.abort.signal, 'abort')).toHaveLength(0);
  });

  it('says ssh is missing', async () => {
    const c = command(true);
    c.child.emit('error', Object.assign(new Error('spawn ssh ENOENT'), { code: 'ENOENT', source: 'target' }));
    c.child.die(null, null);
    await expect(c.end).resolves.toMatchObject({ ended: 'notStarted', failure: { code: 'sshMissing' } });
  });
});
