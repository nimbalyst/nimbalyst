/**
 * A fake process table for testing who signals what, with no real process.
 *
 * It runs the real supervisor source (whatever `node -e` would run) with a
 * fake `require` and `process`, and gives the parent side a fake `spawn`.
 * Every process and group id is tracked as alive, a zombie, or reaped. The
 * moment a process is reaped, and before any `exit` callback runs, its pid
 * (and its group id, once the group is empty) is handed to an unrelated
 * process. A signal of any kind, including 0, aimed at an unrelated id is a
 * violation, recorded with who sent it.
 *
 * Not a test file: imported by the ownership tests in runtime and node.
 */

import { EventEmitter } from 'node:events';
import { Duplex, PassThrough } from 'node:stream';

type Owner = 'ours' | 'unrelated';

export interface FakeTargetBehavior {
  /** What SIGTERM does. Default `exit`. */
  onSigterm?: 'exit' | 'ignore';
  /** What the end of stdin does. Default `exit`. */
  onStdinEnd?: 'exit' | 'ignore';
  /** Stubborn grandchildren in the same group, holding stdout. */
  descendants?: number;
  /** A line arrived on stdin. */
  onLine?: (line: string, io: { print(text: string): void; exit(code: number): void }) => void;
  /** The command does not exist: spawn fails with ENOENT. */
  missing?: boolean;
}

interface Proc {
  pid: number;
  pgid: number;
  owner: Owner;
  name: string;
  alive: boolean;
  reaped: boolean;
  /** Who reaps it: the parent under test, a supervisor, or init. */
  parent: Proc | 'parent' | null;
  handlers: Map<string, Array<() => void>>;
  behavior: FakeTargetBehavior | null;
  exitCode: number | null;
  exitSignal: string | null;
  /** Supervisor-side `exit` listeners of a target. */
  onReaped: Array<(code: number | null, signal: string | null) => void>;
  /** Pipes this process holds a write end of. */
  holds: Set<Pipe>;
  onDeath: Array<() => void>;
}

class Pipe {
  readonly stream = new PassThrough();
  readonly holders = new Set<Proc>();
  ended = false;
  hold(proc: Proc): void { this.holders.add(proc); proc.holds.add(this); }
  release(proc: Proc): void {
    this.holders.delete(proc);
    if (this.holders.size === 0 && !this.ended) { this.ended = true; this.stream.end(); }
  }
  write(proc: Proc, text: string): void { if (proc.alive && !this.ended) this.stream.write(text); }
}

export interface SignalRecord { by: string; target: number; signal: string | number; verdict: 'ours' | 'unrelated' | 'none' }

export interface FakeTableOptions {
  platform?: NodeJS.Platform;
  /** The supervisor starts but never runs its source: it says nothing and does nothing. */
  hangSupervisor?: boolean;
  /** The parent hears the lifeline only after it has seen the supervisor's `exit`. */
  lifelineAfterExit?: boolean;
}

export function createFakeProcessTable(options: FakeTableOptions = {}) {
  const platform = options.platform ?? 'darwin';
  const procs = new Map<number, Proc>();
  let nextPid = 500;
  const violations: string[] = [];
  const signals: SignalRecord[] = [];
  const behaviors = new Map<string, FakeTargetBehavior>();
  const taskkills: Array<{ pid: number; by: string; exit: (code: number) => void }> = [];
  const order: string[] = [];

  const newProc = (fields: Partial<Proc> & { name: string; parent: Proc['parent'] }): Proc => {
    const pid = fields.pid ?? nextPid++;
    const proc: Proc = {
      pid, pgid: fields.pgid ?? pid, owner: fields.owner ?? 'ours', name: fields.name, alive: true, reaped: false,
      parent: fields.parent, handlers: new Map(), behavior: fields.behavior ?? null, exitCode: null, exitSignal: null,
      onReaped: [], holds: new Set(), onDeath: [],
    };
    procs.set(pid, proc);
    return proc;
  };

  const groupMembers = (pgid: number) => [...procs.values()].filter((p) => p.pgid === pgid && !p.reaped);

  /** Hand a freed id to an unrelated process, as a busy machine would. */
  const reallocate = (id: number) => {
    const current = procs.get(id);
    if (current && !current.reaped) return;
    if (groupMembers(id).length > 0) return; // still a live group's id
    newProc({ pid: id, pgid: id, owner: 'unrelated', name: `unrelated-${id}`, parent: null });
  };

  /** Reap: free the ids, then (when a live supervisor reaped it) run its `exit` listeners. */
  const reap = (proc: Proc, notify = true) => {
    if (proc.reaped) return;
    proc.reaped = true;
    // Its pid, and its group id if this emptied the group, belong to someone else now.
    reallocate(proc.pid);
    if (proc.pgid !== proc.pid) reallocate(proc.pgid);
    // A group leader whose id was pinned by members: freed once they are all gone.
    for (const p of [...procs.values()]) if (p.reaped && p.pid !== proc.pid) reallocate(p.pid);
    const listeners = proc.onReaped.splice(0);
    if (notify) for (const cb of listeners) cb(proc.exitCode, proc.exitSignal);
  };

  const die = (proc: Proc, code: number | null, signal: string | null) => {
    if (!proc.alive) return;
    proc.alive = false;
    proc.exitCode = code;
    proc.exitSignal = signal;
    order.push(`${proc.name} died ${signal ?? code}`);
    for (const pipe of [...proc.holds]) pipe.release(proc);
    for (const cb of proc.onDeath.splice(0)) cb();
    // Children of the dead are reaped by init from now on.
    for (const p of procs.values()) if (p.parent === proc) p.parent = null;
    setImmediate(() => {
      const parent = proc.parent;
      if (parent === 'parent') return; // the parent's own exit handling reaps it, see childObject
      // A live supervisor's event loop reaps it and hears `exit`; otherwise init reaps it silently.
      reap(proc, Boolean(parent && parent.alive));
    });
  };

  const deliver = (proc: Proc, signal: string) => {
    if (!proc.alive || signal === '0' || signal === 0 as unknown as string) return;
    if (signal === 'SIGKILL') { die(proc, null, 'SIGKILL'); return; }
    const handlers = proc.handlers.get(signal);
    if (handlers && handlers.length > 0) { setImmediate(() => { if (proc.alive) for (const cb of handlers) cb(); }); return; }
    if (proc.behavior && (proc.behavior.onSigterm ?? 'exit') === 'ignore' && signal === 'SIGTERM') return;
    die(proc, null, signal);
  };

  const esrch = () => Object.assign(new Error('kill ESRCH'), { code: 'ESRCH', errno: -3, syscall: 'kill' });

  /** A signal sent by `by`. Throws ESRCH like `process.kill`. */
  const kill = (by: Proc | 'parent', target: number, signal: string | number = 'SIGTERM') => {
    if (by !== 'parent' && !by.alive) return; // a dead process makes no calls
    const name = by === 'parent' ? 'parent' : by.name;
    const sig = String(signal);
    if (target < 0) {
      const members = groupMembers(-target);
      if (members.length === 0) { signals.push({ by: name, target, signal, verdict: 'none' }); throw esrch(); }
      if (members.some((p) => p.owner === 'unrelated')) {
        signals.push({ by: name, target, signal, verdict: 'unrelated' });
        violations.push(`${name} sent ${sig} to group ${-target}, which belongs to an unrelated process`);
        return;
      }
      signals.push({ by: name, target, signal, verdict: 'ours' });
      for (const p of members) deliver(p, sig);
      return;
    }
    const proc = procs.get(target);
    if (!proc || proc.reaped) { signals.push({ by: name, target, signal, verdict: 'none' }); throw esrch(); }
    if (proc.owner === 'unrelated') {
      signals.push({ by: name, target, signal, verdict: 'unrelated' });
      violations.push(`${name} sent ${sig} to pid ${target}, which belongs to an unrelated process`);
      return;
    }
    signals.push({ by: name, target, signal, verdict: 'ours' });
    deliver(proc, sig);
  };

  /** Start a target process: stdio pipes it inherits, its behavior by command name. */
  const startTarget = (command: string, parent: Proc | 'parent', pgid: number | 'own', io: { stdinReaders: Set<Proc>; stdout: Pipe; stderr: Pipe | null }) => {
    const name = command.split('/').pop()!;
    const behavior = behaviors.get(name) ?? {};
    const proc = newProc({ name, parent, behavior });
    if (pgid !== 'own') proc.pgid = pgid;
    io.stdout.hold(proc);
    io.stderr?.hold(proc);
    io.stdinReaders.add(proc);
    proc.onDeath.push(() => io.stdinReaders.delete(proc));
    for (let i = 0; i < (behavior.descendants ?? 0); i++) {
      const grandchild = newProc({ name: `${name}-descendant-${i}`, parent: proc, pgid: proc.pgid, behavior: { onSigterm: 'ignore', onStdinEnd: 'ignore' } });
      io.stdout.hold(grandchild);
    }
    order.push(`${name} started pgid ${proc.pgid}`);
    return proc;
  };

  const targetIo = (proc: Proc, stdout: Pipe) => ({
    print: (text: string) => stdout.write(proc, text),
    exit: (code: number) => die(proc, code, null),
  });

  /**
   * Wire a stdin stream to its readers: lines to `onLine`, the end to
   * `onStdinEnd`. Like a pipe, it holds what was written before any reader
   * started and hands it to the first one.
   */
  const wireStdin = (stdin: PassThrough, readers: Set<Proc>, stdout: Pipe) => {
    let buffer = '';
    const pending: string[] = [];
    let ended = false;
    const deliver = (line: string) => {
      const live = [...readers].filter((reader) => reader.alive);
      if (live.length === 0) { pending.push(line); return; }
      for (const reader of live) reader.behavior?.onLine?.(line, targetIo(reader, stdout));
    };
    const endFor = (reader: Proc) => { if (reader.alive && (reader.behavior?.onStdinEnd ?? 'exit') === 'exit') die(reader, 0, null); };
    stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        deliver(line);
      }
    });
    stdin.on('finish', () => { ended = true; for (const reader of [...readers]) endFor(reader); });
    return {
      /** A reader started: what was buffered reaches it, then the end if stdin already ended. */
      started: (reader: Proc) => setImmediate(() => {
        for (const line of pending.splice(0)) if (reader.alive) reader.behavior?.onLine?.(line, targetIo(reader, stdout));
        if (ended) endFor(reader);
      }),
    };
  };

  /** The fake `ChildProcess` the parent gets. */
  const childObject = (proc: Proc | null, stdin: PassThrough, stdout: Pipe, stderr: Pipe | null, lifeline: Duplex | null, afterExit?: () => void) => {
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
    Object.assign(child, {
      pid: proc?.pid,
      exitCode: null,
      signalCode: null,
      killed: false,
      stdin,
      stdout: stdout.stream,
      stderr: stderr?.stream ?? null,
      stdio: [stdin, stdout.stream, stderr?.stream ?? null, lifeline],
      kill: (signal: string = 'SIGTERM') => {
        if (!proc) return false;
        try { kill('parent', proc.pid, signal); } catch { return false; }
        child.killed = true;
        return true;
      },
      unref: () => {},
      ref: () => {},
    });
    if (!proc) return child;
    // The parent's event loop reaps it: exitCode set, the id reused, then `exit`.
    proc.onDeath.push(() => setImmediate(() => {
      reap(proc);
      child.exitCode = proc.exitCode;
      child.signalCode = proc.exitSignal;
      child.emit('exit', proc.exitCode, proc.exitSignal);
      afterExit?.();
      const pipesClosed = () => stdout.ended && (!stderr || stderr.ended) && (!lifeline || lifeline.readableEnded || lifeline.destroyed);
      const closeWhenDone = () => { if (pipesClosed()) { child.emit('close', proc.exitCode, proc.exitSignal); return true; } return false; };
      if (!closeWhenDone()) {
        const poll = () => { if (!closeWhenDone()) setImmediate(poll); };
        setImmediate(poll);
      }
    }));
    return child;
  };

  /** The fake `spawn` for the parent under test. */
  const spawnForParent = (command: string, args: string[] = [], spawnOptions: { detached?: boolean; stdio?: unknown[] } = {}) => {
    const stdio = (spawnOptions.stdio ?? ['pipe', 'pipe', 'pipe']) as unknown[];
    const stdin = new PassThrough();
    const stdout = new Pipe();
    const stderr = stdio[2] === 'pipe' ? new Pipe() : null;
    if (command === 'taskkill.exe') return taskkillObject('parent', args);
    if (behaviors.get(command.split('/').pop()!)?.missing) {
      const child = childObject(null, stdin, stdout, stderr, null);
      setImmediate(() => { child.emit('error', Object.assign(new Error(`spawn ${command} ENOENT`), { code: 'ENOENT' })); child.emit('close', -2, null); });
      return child;
    }
    const isSupervisor = args[0] === '-e';
    if (!isSupervisor) {
      // A direct target, as the sign-in check started Codex before.
      const behavior = behaviors.get(command.split('/').pop()!) ?? {};
      if (behavior.missing) {
        const child = childObject(null, stdin, stdout, stderr, null);
        setImmediate(() => { child.emit('error', Object.assign(new Error(`spawn ${command} ENOENT`), { code: 'ENOENT' })); child.emit('close', -2, null); });
        return child;
      }
      const readers = new Set<Proc>();
      const target = startTarget(command, 'parent', spawnOptions.detached ? 'own' : 1, { stdinReaders: readers, stdout, stderr });
      wireStdin(stdin, readers, stdout).started(target);
      return childObject(target, stdin, stdout, stderr, null);
    }

    // The supervisor: its own group when detached.
    const supervisor = newProc({ name: 'supervisor', parent: 'parent' });
    if (!spawnOptions.detached) supervisor.pgid = 1;
    stdout.hold(supervisor);
    stderr?.hold(supervisor);
    const readers = new Set<Proc>();
    const stdinWire = wireStdin(stdin, readers, stdout);

    // The lifeline: the parent's end is a Duplex; the supervisor's is a fake fd 3.
    const supervisorLife = new EventEmitter() as EventEmitter & Record<string, unknown>;
    let parentEnded = false;
    const lifeline = new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        const text = chunk.toString();
        setImmediate(() => { if (supervisor.alive) supervisorLife.emit('data', text); });
        callback();
      },
      final(callback) {
        parentEnded = true;
        setImmediate(() => { if (supervisor.alive) { supervisorLife.emit('end'); supervisorLife.emit('close'); } });
        callback();
      },
    }) as Duplex & { fakeEnded?: boolean };
    // What the parent's end of the lifeline receives; held back until after
    // `exit` when the table says so.
    const held: Array<string | null> = [];
    let holding = Boolean(options.lifelineAfterExit);
    const push = (chunk: string | null) => { if (holding) held.push(chunk); else lifeline.push(chunk); };
    const toParent = (text: string) => { if (supervisor.alive && !lifeline.fakeEnded) push(text); };
    const endLifeline = () => { if (!lifeline.fakeEnded) { lifeline.fakeEnded = true; push(null); } };
    const releaseHeld = () => { if (!holding) return; holding = false; setImmediate(() => { for (const chunk of held.splice(0)) lifeline.push(chunk); }); };
    supervisor.onDeath.push(endLifeline);
    Object.assign(supervisorLife, {
      setEncoding: () => supervisorLife,
      write: (text: string) => { toParent(String(text)); return true; },
      end: (cb?: () => void) => { endLifeline(); if (cb) setImmediate(cb); },
    });

    const fakeRequire = (id: string) => {
      if (id === 'net') return { Socket: function Socket() { return supervisorLife; } };
      if (id === 'fs') return { writeSync: (fd: number, text: string) => { if (fd === 3) toParent(String(text)); }, openSync: () => 99, closeSync: () => {} };
      if (id === 'child_process') {
        return {
          spawn: (cmd: string, cmdArgs: string[], opts: { detached?: boolean }) => {
            if (cmd === 'taskkill.exe') return taskkillObject(supervisor, cmdArgs);
            const behavior = behaviors.get(cmd.split('/').pop()!) ?? {};
            const target = new EventEmitter() as EventEmitter & Record<string, unknown>;
            if (behavior.missing) {
              target.pid = undefined;
              target.kill = () => false;
              setImmediate(() => target.emit('error', Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' })));
              return target;
            }
            const proc = startTarget(cmd, supervisor, opts.detached ? 'own' : supervisor.pgid, { stdinReaders: readers, stdout, stderr });
            stdinWire.started(proc);
            proc.onReaped.push((code, signal) => target.emit('exit', code, signal));
            target.pid = proc.pid;
            target.kill = (signal = 'SIGTERM') => { try { kill(supervisor, proc.pid, signal); return true; } catch { return false; } };
            return target;
          },
        };
      }
      throw new Error(`fake require: ${id}`);
    };
    const fakeProcess = {
      argv: ['/fake/node', ...args.slice(2)],
      pid: supervisor.pid,
      platform,
      env: {},
      execPath: '/fake/node',
      versions: {},
      kill: (pid: number, signal: string) => { kill(supervisor, pid, signal); return true; },
      on: (signal: string, cb: () => void) => {
        const list = supervisor.handlers.get(signal) ?? [];
        list.push(cb);
        supervisor.handlers.set(signal, list);
        return fakeProcess;
      },
      exit: (code: number) => { die(supervisor, code, null); },
      getBuiltinModule: (id: string) => fakeRequire(id),
    };
    const timer = (cb: () => void, ms: number) => setTimeout(() => { if (supervisor.alive) cb(); }, ms);
    const child = childObject(supervisor, stdin, stdout, stderr, lifeline, releaseHeld);
    // The supervisor starts after spawn returns, as a real one does.
    setImmediate(() => {
      if (!supervisor.alive || options.hangSupervisor) return;
      new Function('require', 'process', 'setTimeout', 'clearTimeout', args[1]!)(fakeRequire, fakeProcess, timer, (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
      if (parentEnded) { supervisorLife.emit('end'); supervisorLife.emit('close'); }
    });
    return child;
  };

  function taskkillObject(by: Proc | 'parent', args: string[]) {
    const pid = Number(args[args.indexOf('/PID') + 1]);
    const tk = new EventEmitter() as EventEmitter & Record<string, unknown>;
    order.push(`taskkill ${pid} by ${by === 'parent' ? 'parent' : by.name}`);
    const entry = { pid, by: by === 'parent' ? 'parent' : by.name, exit: (code: number) => tk.emit('exit', code) };
    taskkills.push(entry);
    const proc = procs.get(pid);
    if (!proc || proc.reaped || proc.owner === 'unrelated') violations.push(`taskkill aimed at pid ${pid}, which is not ours`);
    Object.assign(tk, { kill: () => true, unref: () => {}, once: tk.once.bind(tk) });
    return tk;
  }

  return {
    platform,
    violations,
    signals,
    behaviors,
    taskkills,
    order,
    spawnForParent,
    /** `process.kill` as the parent's. */
    killForParent: (pid: number, signal?: string | number) => { kill('parent', pid, signal ?? 'SIGTERM'); return true; },
    find: (name: string) => [...procs.values()].find((p) => p.name === name && p.owner === 'ours'),
    alive: (name: string) => [...procs.values()].some((p) => p.name === name && p.owner === 'ours' && p.alive),
    /** Ours still running, by name. */
    running: () => [...procs.values()].filter((p) => p.owner === 'ours' && p.alive).map((p) => p.name),
    /** A target ends by itself. */
    exitTarget: (name: string, code: number) => { const p = [...procs.values()].find((q) => q.name === name && q.owner === 'ours' && q.alive); if (p) die(p, code, null); },
    /** Someone else kills a process (not checked: not ours to judge). */
    externalKill: (name: string, signal: string) => { const p = [...procs.values()].find((q) => q.name === name && q.owner === 'ours' && q.alive); if (p) deliver(p, signal); },
    print: (name: string, text: string) => {
      const p = [...procs.values()].find((q) => q.name === name && q.alive);
      for (const pipe of p?.holds ?? []) { pipe.write(p!, text); break; }
    },
    /** A taskkill finishes: on success the tree rooted at its pid is gone. */
    completeTaskkill: (index: number, code: number) => {
      const entry = taskkills[index]!;
      if (code === 0) {
        const tree = (root: Proc): Proc[] => [root, ...[...procs.values()].filter((p) => p.parent === root).flatMap(tree)];
        const root = procs.get(entry.pid);
        if (root && root.owner === 'ours') for (const p of tree(root)) die(p, 1, null);
      }
      entry.exit(code);
    },
  };
}

export type FakeProcessTable = ReturnType<typeof createFakeProcessTable>;

/** Let setImmediate chains run. */
export async function settleFake(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}
