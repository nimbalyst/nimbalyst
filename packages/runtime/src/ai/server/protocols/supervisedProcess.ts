/**
 * A child process (the target: `ssh`, or `codex` for a sign-in check) run
 * under a supervisor that owns its process group, so the target and
 * everything it starts can be ended without ever signalling a process or
 * group this process does not own.
 *
 *   parent --spawn(detached)--> supervisor (node -e SUPERVISOR_SOURCE)
 *                               pid = pgid = sid = S, no controlling terminal
 *                               --spawn(not detached)--> target, pgid S
 *                                                        and its descendants, pgid S
 *
 * fds 0-2 of the supervisor are the target's stdin, stdout and stderr (the
 * target inherits them); fd 3 is a private lifeline between the parent and
 * the supervisor, which the target does not inherit (its fd 3 is /dev/null).
 *
 * Who signals what, and why each is safe (POSIX, macOS and Linux):
 *
 * - The supervisor signals only its own group, `-process.pid`. It leads that
 *   group, and a live process keeps its pid and group id from being reused,
 *   so the group is always its own. On stop (a `stop` line, the lifeline
 *   ending for any reason, SIGTERM/SIGINT/SIGHUP) it sends the group SIGTERM,
 *   which it survives, then SIGKILL after the grace, which ends it too. When
 *   the target exits it writes the exit on the lifeline (`fs.writeSync`, so
 *   the bytes are in the kernel before it dies) and SIGKILLs its group at
 *   once, so a leftover ProxyCommand or MCP server goes with it.
 * - The parent signals only `-supervisor.pid`, and only while it owns it: the
 *   pid is a number and no `exit` has been seen (`exitCode` and `signalCode`
 *   both null). Until the parent's event loop reaps the supervisor, its pid and
 *   group are pinned (alive or a zombie), so the group cannot be someone
 *   else's. After `exit` the parent sends no signal of any kind. It never
 *   stores or signals the target's pid; a reported target pid is for
 *   diagnostics only.
 * - Start-up: the supervisor installs its handlers and opens the lifeline
 *   before anything else, and starts the target only after the parent writes
 *   `go`. A lifeline that ends, or a `stop`, before `go` exits without
 *   starting the target.
 *
 * Left running, by decision (no signal, no process scan, no retry, because
 * none of them can prove the process is still ours): a supervisor killed
 * from outside while the parent lives (a stubborn target keeps running; the
 * parent ends its stdin and closes its output), the parent and the supervisor
 * killed together, a descendant that moves itself to another process group or
 * session, and a task stuck in the kernel. This relies on nothing in the
 * process setting SIGCHLD to SIG_IGN or SA_NOCLDWAIT, which would reap the
 * supervisor before `exit` is seen.
 *
 * Windows has no process groups. The supervisor is not detached there; on
 * stop it runs `taskkill /PID <target> /T /F` while the target is still
 * running, and falls back to the target's handle (`kill()`) only while it has
 * not exited, as `processTreeTermination.ts` does. The parent's hard kill is
 * `terminateOwnedProcessTree` on the supervisor, gated the same way.
 * Descendants of a target that already exited are left. Unproven on Windows.
 */

import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { Duplex, Readable, Writable } from 'node:stream';
import { terminateOwnedProcessTree } from './processTreeTermination';

// ---------------------------------------------------------------------------
// The supervisor. Its program is plain JavaScript in string constants, not
// TypeScript turned into source with `Function.prototype.toString`: a bundler
// that keeps names or minifies injects and renames helpers inside compiled
// functions, and the stringified copy then calls a helper the supervisor does
// not have. A string constant reaches `node -e` byte for byte under any
// bundler. The tests evaluate these same strings with a fake process table.
// The program refers to nothing but its own names and the globals `process`,
// `setTimeout`, `clearTimeout`, `JSON`, `Number`, `String` and `Object`.
// ---------------------------------------------------------------------------

/** What the supervisor's logic touches, so a test can provide all of it. */
export interface SupervisorDeps {
  /** `[killGraceMs, command, ...args]`. */
  argv: string[];
  pid: number;
  platform: string;
  env: Record<string, string | undefined>;
  /** Start the target: not detached, stdio 0-2 inherited, fd 3 not inherited. */
  spawnTarget(command: string, args: string[], env: Record<string, string | undefined>): SupervisorTarget;
  /** Windows only: `taskkill /PID <pid> /T /F`. */
  spawnTaskkill(pid: number): { once(event: string, cb: (code?: number | null) => void): unknown; kill(): unknown };
  kill(pid: number, signal: string): void;
  /** Lifeline input as text, and its end (or error, or close). */
  onLifeline(onData: (text: string) => void, onEnd: () => void): void;
  /** Synchronous write on the lifeline. */
  writeLifeline(line: string): void;
  onSignal(signal: string, cb: () => void): void;
  setTimer(cb: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  exit(code: number): void;
}

export interface SupervisorTarget {
  readonly pid: number | undefined;
  on(event: 'exit', cb: (code: number | null, signal: string | null) => void): unknown;
  on(event: 'error', cb: (error: { code?: string; message?: string }) => void): unknown;
  kill(signal?: string): unknown;
}

/**
 * A function expression `(d: SupervisorDeps) => void`: the supervisor's
 * state machine. It signals only `-d.pid`, its own group.
 */
export const SUPERVISOR_MAIN_SOURCE = `function supervisorMain(d) {
  var grace = Number(d.argv[0]) || 1000;
  var command = d.argv[1];
  var args = d.argv.slice(2);
  var win = d.platform === 'win32';
  var target = null;
  var started = false;
  var targetExited = false;
  var stopping = false;
  var killTimer = null;
  var buffer = '';
  function report(event) { try { d.writeLifeline(JSON.stringify(event) + '\\n'); } catch (e) { /* the parent is gone */ } }
  function killOwnGroup(signal) { try { d.kill(-d.pid, signal); return true; } catch (e) { return false; } }
  // Ends the supervisor. On POSIX, SIGKILL to its own group ends the target,
  // its descendants and the supervisor in one call.
  function finish() { if (!win && killOwnGroup('SIGKILL')) return; d.exit(0); }
  function winStop() {
    var t = target;
    if (!t || t.pid === undefined || targetExited) return;
    function fallback() { if (!targetExited) { try { t.kill(); } catch (e) { /* gone */ } } }
    var taskkill;
    try { taskkill = d.spawnTaskkill(t.pid); } catch (e) { fallback(); return; }
    var settled = false;
    var timeout = null;
    function settle(ok) { if (settled) return; settled = true; if (timeout !== null) d.clearTimer(timeout); if (!ok) fallback(); }
    taskkill.once('error', function () { settle(false); });
    taskkill.once('exit', function (code) { settle(code === 0); });
    timeout = d.setTimer(function () { try { taskkill.kill(); } catch (e) { /* gone */ } settle(false); }, 5000);
  }
  function stop() {
    if (stopping) return;
    stopping = true;
    if (!started) { d.exit(0); return; }
    if (targetExited) return;
    if (win) { winStop(); return; }
    killOwnGroup('SIGTERM');
    killTimer = d.setTimer(function () { killTimer = null; finish(); }, grace);
  }
  function begin() {
    if (started || stopping) return;
    started = true;
    var env = Object.assign({}, d.env);
    delete env.ELECTRON_RUN_AS_NODE;
    var t;
    try {
      t = d.spawnTarget(command, args, env);
    } catch (error) {
      targetExited = true;
      report({ error: (error && error.code) || 'EINVAL', message: String(error && error.message) });
      d.exit(0);
      return;
    }
    target = t;
    t.on('error', function (error) {
      if (t.pid !== undefined || targetExited) return;
      targetExited = true;
      report({ error: (error && error.code) || 'EINVAL', message: String(error && error.message) });
      d.exit(0);
    });
    if (t.pid !== undefined) report({ target: t.pid });
    t.on('exit', function (code, signal) {
      if (targetExited) return;
      targetExited = true;
      if (killTimer !== null) { d.clearTimer(killTimer); killTimer = null; }
      report({ exit: code, signal: signal });
      finish();
    });
  }
  ['SIGTERM', 'SIGINT', 'SIGHUP'].forEach(function (signal) { d.onSignal(signal, stop); });
  d.onLifeline(function (text) {
    buffer += text;
    var index;
    while ((index = buffer.indexOf('\\n')) >= 0) {
      var line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line === 'go') begin();
      else if (line === 'stop') stop();
    }
    if (buffer.length > 64) buffer = '';
  }, stop);
}`;

/**
 * A function expression `() => SupervisorDeps`: the real dependencies, built
 * inside the supervisor process. Modules load through
 * `process.getBuiltinModule` (Node 22.3+), falling back to the eval scope's
 * `require`.
 */
export const SUPERVISOR_DEPS_SOURCE = `function realSupervisorDeps() {
  var load = function (id) { return process.getBuiltinModule ? process.getBuiltinModule(id) : require(id); };
  var cp = load('child_process');
  var fs = load('fs');
  var net = load('net');
  return {
    argv: process.argv.slice(1),
    pid: process.pid,
    platform: process.platform,
    env: process.env,
    spawnTarget: function (command, args, env) {
      // fd 3 is /dev/null in the target, so neither it nor its descendants
      // hold the lifeline (and cannot write on it).
      var nullFd = process.platform === 'win32' ? 'ignore' : fs.openSync('/dev/null', 'r');
      try {
        return cp.spawn(command, args, { stdio: ['inherit', 'inherit', 'inherit', nullFd], env: env, detached: false, windowsHide: true, shell: false });
      } finally {
        if (typeof nullFd === 'number') fs.closeSync(nullFd);
      }
    },
    spawnTaskkill: function (pid) { return cp.spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); },
    kill: function (pid, signal) { process.kill(pid, signal); },
    onLifeline: function (onData, onEnd) {
      var life = new net.Socket({ fd: 3, readable: true, writable: false });
      life.setEncoding('utf8');
      life.on('data', onData);
      life.on('end', onEnd);
      life.on('close', onEnd);
      life.on('error', onEnd);
    },
    writeLifeline: function (line) { fs.writeSync(3, line); },
    onSignal: function (signal, cb) { process.on(signal, cb); },
    setTimer: function (cb, ms) { return setTimeout(cb, ms); },
    clearTimer: function (handle) { clearTimeout(handle); },
    exit: function (code) { process.exit(code); }
  };
}`;

/** What `node -e` runs. */
export const SUPERVISOR_SOURCE = "'use strict';(" + SUPERVISOR_MAIN_SOURCE + ')((' + SUPERVISOR_DEPS_SOURCE + ')());';

// ---------------------------------------------------------------------------
// The parent side
// ---------------------------------------------------------------------------

export interface SupervisedStart {
  command: string;
  args: string[];
  /** The target's whole environment. */
  env: Record<string, string>;
  cwd?: string;
  /** The target's stderr. Default `pipe`. */
  stderr?: 'pipe' | 'ignore';
  /** Inside the supervisor: SIGTERM to the group, then SIGKILL after this. */
  killGraceMs: number;
  /** The binary that runs the supervisor. Default this process's own (Electron runs it as Node). */
  nodePath?: string;
}

export interface SupervisedProcessDeps {
  spawn?: typeof nodeSpawn;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  platform?: NodeJS.Platform;
  terminateTree?: (child: ChildProcess) => void;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * One supervised target, as the parent drives it.
 *
 * Events: `target` (the target's pid, for diagnostics only), `exit` (the
 * target's exit code and signal, as the supervisor reported it; or
 * `(null, 'supervisor <how>')` when the supervisor ended without reporting),
 * `error` (`source: 'target'` when the target could not start, `'supervisor'`
 * when the supervisor could not), `close` (everything gone and the streams
 * closed). `exit` comes only once both the supervisor's exit and the
 * lifeline's end have been seen.
 */
export interface SupervisedProcess extends EventEmitter {
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  /** The supervisor's pid; undefined when it never started. */
  readonly pid: number | undefined;
  /** Whether the supervisor is still this process's to signal. */
  owned(): boolean;
  /** Ask the supervisor to stop the group: SIGTERM, then SIGKILL after the grace. */
  terminate(): void;
  /** SIGKILL the supervisor's group now, if still owned. The last resort. */
  kill(): void;
  /** Synchronous, while this process exits: SIGTERM the group, if still owned. */
  terminateSync(): void;
}

/** After both ends are seen, how long the streams get to drain before they are closed. Sends no signal. */
export const SUPERVISED_DRAIN_MS = 500;

class SupervisedChild extends EventEmitter implements SupervisedProcess {
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  private readonly child: ChildProcess;
  private readonly lifeline: Duplex | null;
  private readonly platform: NodeJS.Platform;
  private readonly killFn: (pid: number, signal: NodeJS.Signals) => void;
  private readonly terminateTree: (child: ChildProcess) => void;
  private readonly setTimer: (cb: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private reaped = false;
  private lifelineEnded = false;
  private finished = false;
  private closed = false;
  private childClosed = false;
  private buffer = '';
  private reportedExit: { code: number | null; signal: string | null } | null = null;
  private reportedError = false;
  private supervisorExit: { code: number | null; signal: string | null } | null = null;
  private drainTimer: unknown = null;

  constructor(start: SupervisedStart, deps: SupervisedProcessDeps) {
    super();
    this.platform = deps.platform ?? process.platform;
    this.killFn = deps.kill ?? ((pid, signal) => { process.kill(pid, signal); });
    this.terminateTree = deps.terminateTree ?? ((child) => terminateOwnedProcessTree(child));
    this.setTimer = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    const env = { ...start.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
    this.child = (deps.spawn ?? nodeSpawn)(start.nodePath ?? process.execPath, ['-e', SUPERVISOR_SOURCE, String(start.killGraceMs), start.command, ...start.args], {
      stdio: ['pipe', 'pipe', start.stderr ?? 'pipe', 'pipe'],
      env,
      ...(start.cwd ? { cwd: start.cwd } : {}),
      shell: false,
      // POSIX: the supervisor leads a new session and group, with no
      // controlling terminal, so nothing it runs can prompt on ours.
      detached: this.platform !== 'win32',
      windowsHide: true,
    });
    this.stdin = this.child.stdin;
    this.stdout = this.child.stdout;
    this.stderr = this.child.stderr;
    this.lifeline = (this.child.stdio[3] as Duplex | null | undefined) ?? null;
    this.stdin?.on('error', () => { /* EPIPE once the target is gone */ });
    this.lifeline?.on('error', () => this.onLifelineEnd());
    this.lifeline?.on('end', () => this.onLifelineEnd());
    this.lifeline?.on('close', () => this.onLifelineEnd());
    this.lifeline?.on('data', (chunk: Buffer) => this.onLifelineData(chunk.toString('utf8')));
    this.child.on('error', (error: NodeJS.ErrnoException) => {
      this.emit('error', Object.assign(error, { source: 'supervisor' }));
    });
    this.child.on('exit', (code, signal) => {
      this.reaped = true;
      this.supervisorExit = { code, signal };
      this.maybeFinish();
    });
    this.child.on('close', () => {
      this.childClosed = true;
      this.reaped = true;
      this.onLifelineEnd();
      this.emitClose();
    });
    // The go gate: the supervisor starts the target only once this side holds
    // the child object and can stop it.
    if (typeof this.child.pid === 'number') {
      try { this.lifeline?.write('go\n'); } catch { /* the lifeline ended; the supervisor exits */ }
    }
  }

  get pid(): number | undefined { return this.child.pid; }

  owned(): boolean {
    const pid = this.child.pid;
    return typeof pid === 'number' && pid > 0 && !this.reaped && this.child.exitCode === null && this.child.signalCode === null;
  }

  terminate(): void {
    if (!this.owned()) return;
    const lifeline = this.lifeline;
    if (lifeline && !lifeline.destroyed && lifeline.writable) {
      try { lifeline.write('stop\n'); return; } catch { /* fall through */ }
    }
    // No lifeline to write on: ending it is the same request.
    try { lifeline?.end(); } catch { /* gone */ }
  }

  kill(): void {
    if (!this.owned()) return;
    if (this.platform === 'win32') { this.terminateTree(this.child); return; }
    try { this.killFn(-this.child.pid!, 'SIGKILL'); } catch { /* the group is already gone */ }
  }

  terminateSync(): void {
    if (!this.owned() || this.platform === 'win32') return;
    // The lifeline closes as this process exits and the supervisor escalates.
    try { this.killFn(-this.child.pid!, 'SIGTERM'); } catch { /* gone */ }
  }

  private onLifelineData(text: string): void {
    this.buffer += text;
    let index: number;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      this.onReport(line);
    }
    if (this.buffer.length > 4096) this.buffer = '';
  }

  private onReport(line: string): void {
    let event: { target?: unknown; exit?: unknown; signal?: unknown; error?: unknown; message?: unknown };
    try { event = JSON.parse(line) as typeof event; } catch { return; }
    if (typeof event.target === 'number') {
      this.emit('target', event.target);
    } else if ('exit' in event) {
      if (!this.reportedExit) this.reportedExit = { code: typeof event.exit === 'number' ? event.exit : null, signal: typeof event.signal === 'string' ? event.signal : null };
    } else if (typeof event.error === 'string') {
      this.reportedError = true;
      this.emit('error', Object.assign(new Error(typeof event.message === 'string' ? event.message : event.error), { code: event.error, source: 'target' }));
    }
  }

  private onLifelineEnd(): void {
    if (this.lifelineEnded) return;
    this.lifelineEnded = true;
    // A line written just before the supervisor ended, without its newline.
    if (this.buffer.trim()) { const rest = this.buffer; this.buffer = ''; this.onReport(rest); }
    this.maybeFinish();
  }

  /** Once the supervisor is reaped and the lifeline has ended: report, and close what is left. No signal. */
  private maybeFinish(): void {
    if (this.finished || !this.reaped || !this.lifelineEnded) return;
    this.finished = true;
    try { this.stdin?.end(); } catch { /* closed */ }
    // The supervisor never started (its `error` said why): nothing exited.
    if (this.child.pid === undefined) { this.closeStreams(); this.emitClose(); return; }
    if (this.reportedExit) {
      this.emit('exit', this.reportedExit.code, this.reportedExit.signal);
      // Let the streams drain so the last of stdout and stderr is read; a
      // holder that escaped the group cannot keep them open past the bound.
      if (!this.childClosed) this.drainTimer = this.setTimer(() => { this.drainTimer = null; this.closeStreams(); this.emitClose(); }, SUPERVISED_DRAIN_MS);
      else this.emitClose();
      return;
    }
    if (!this.reportedError) {
      const how = this.supervisorExit?.signal ?? `exit ${this.supervisorExit?.code ?? 'unknown'}`;
      this.emit('exit', null, `supervisor ${how}`);
    } else {
      this.emit('exit', null, null);
    }
    // Nothing reported the target's end: whatever holds the pipes is not
    // ours to signal. Closing them ends a cooperative target (EOF, EPIPE).
    this.closeStreams();
    this.emitClose();
  }

  private closeStreams(): void {
    try { this.stdout?.destroy(); } catch { /* closed */ }
    try { this.stderr?.destroy(); } catch { /* closed */ }
    try { this.lifeline?.destroy(); } catch { /* closed */ }
  }

  private emitClose(): void {
    if (this.closed || !this.finished) return;
    this.closed = true;
    if (this.drainTimer !== null) { this.clearTimer(this.drainTimer); this.drainTimer = null; }
    this.emit('close');
  }
}

/** Start `start.command` under a supervisor. Throws when the supervisor cannot be spawned at all. */
export function startSupervisedProcess(start: SupervisedStart, deps: SupervisedProcessDeps = {}): SupervisedProcess {
  return new SupervisedChild(start, deps);
}
