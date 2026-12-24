/**
 * What the relay's host tests share: host programs built from source, real
 * processes of them, a client on the host's own socket, and a person's desktop
 * in the room of the local worker.
 *
 * Every process started here is ended through its own handle, every wait is
 * bounded, and every key is made in a temporary directory or from a fixed byte.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { vi } from 'vitest';
import type { HostFrame, HostRelayIdentity } from '@nimbalyst/collab-protocol';
import { createMemoryHostClientStore } from '@nimbalyst/runtime/sync/hostSession/hostClient';
import type { HostPipe } from '@nimbalyst/runtime/sync/hostSession/pipe';
import { createRelayHostClient } from '@nimbalyst/runtime/sync/hostSession/relay/clientTransport';
import { createRelayDevice, type RelayDevice } from '@nimbalyst/runtime/sync/hostSession/relay/device';
import type { RelayKeyPair } from '@nimbalyst/runtime/sync/hostSession/relay/keys';
import { createWsRelaySocketFactory } from '@nimbalyst/runtime/sync/hostSession/relay/nodeSocket';
import { WebSocket } from '../../../personal-sync/src/__tests__/lab';
import { connectLocalSocket } from '../serve/localSocket.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../../..');
const SCHEMAS = path.join(REPO, 'packages/electron/src/main/database/sqlite/schemas');

/** Processes and sockets take real time. The bound is only so that a broken host fails. */
export const until = <T>(check: () => T) => vi.waitFor(check, { timeout: 15_000, interval: 10 });

export interface HostPrograms {
  command: string;
  labHost: string;
  /** The same two, installed where the `ws` package is not. */
  withoutWs: { command: string; labHost: string };
  dispose(): void;
}

/** The real command, and the host with scripted turns, bundled the way the published package is. */
export async function buildHostPrograms(): Promise<HostPrograms> {
  const root = mkdtempSync(path.join(tmpdir(), 'nimbalyst-relay-build-'));
  await build({
    entryPoints: { command: path.join(HERE, '../bin/nimbalyst-node.ts'), labHost: path.join(HERE, 'relayHostProgram.ts') },
    outdir: path.join(root, 'dist/bin'), outExtension: { '.js': '.mjs' },
    bundle: true, splitting: true, platform: 'node', format: 'esm', target: 'node22', packages: 'external', logLevel: 'silent',
    alias: { '@nimbalyst/collab-protocol': path.join(REPO, 'packages/collab-protocol/src/index.ts'), '@nimbalyst/runtime': path.join(REPO, 'packages/runtime/src') },
  });
  const bare = path.join(root, 'without-ws');
  const modules = path.join(REPO, 'node_modules');
  mkdirSync(path.join(bare, 'node_modules'), { recursive: true });
  for (const name of readdirSync(modules)) if (name !== 'ws') symlinkSync(path.join(modules, name), path.join(bare, 'node_modules', name));
  // Node looks upwards, so the first installation's packages may not be above this one.
  const installed = path.join(root, 'with-ws');
  mkdirSync(installed);
  symlinkSync(modules, path.join(installed, 'node_modules'));
  for (const to of [bare, installed]) cpSync(path.join(root, 'dist'), path.join(to, 'dist'), { recursive: true });
  const programsIn = (where: string) => ({ command: path.join(where, 'dist/bin/command.mjs'), labHost: path.join(where, 'dist/bin/labHost.mjs') });
  return { ...programsIn(installed), withoutWs: programsIn(bare), dispose: () => rmSync(root, { recursive: true, force: true }) };
}

/** A program that runs until it ends or the test ends it. */
export class Program {
  stdout = '';
  stderr = '';
  readonly #child: ChildProcess;
  readonly exited: Promise<number | NodeJS.Signals | null>;
  ended = false;

  constructor(script: string, args: string[], home: string) {
    // A home of its own, so nothing of this machine's user is ever read.
    // And without the native helpers `ws` picks up when they are installed, as they are here: an installed host has none.
    const env = { HOME: home, PATH: process.env.PATH, TMPDIR: home, WS_NO_BUFFER_UTIL: '1', WS_NO_UTF_8_VALIDATE: '1' };
    this.#child = spawn(process.execPath, [script, ...args], { env, stdio: 'pipe' });
    this.#child.stdout!.on('data', (chunk) => { this.stdout += chunk; });
    this.#child.stderr!.on('data', (chunk) => { this.stderr += chunk; });
    this.#child.stdin!.on('error', () => {});
    this.exited = new Promise((resolve) => {
      this.#child.once('exit', (code, signal) => { this.ended = true; resolve(code ?? signal); });
    });
  }

  type(text: string): void { this.#child.stdin!.write(text); }
  /** Only ever this child: a handle whose process has ended signals nothing. */
  signal(signal: NodeJS.Signals): void { if (!this.ended) this.#child.kill(signal); }

  /** The exit code, or an error naming what it printed. */
  async exit(withinMs = 15_000): Promise<number | NodeJS.Signals | null> {
    let timer!: NodeJS.Timeout;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`still running after ${withinMs} ms:\n${this.stdout}\n${this.stderr}`)), withinMs); });
    try { return await Promise.race([this.exited, late]); } finally { clearTimeout(timer); }
  }

  async printed(stream: 'stdout' | 'stderr', pattern: RegExp): Promise<RegExpExecArray> {
    return until(() => {
      const found = pattern.exec(this[stream]);
      if (!found) throw new Error(`${pattern} not in:\n${this.stdout}\n${this.stderr}`);
      return found;
    });
  }
}

/** Requests and pushed frames on one pipe, with no client logic in between. */
export function rawClient(pipe: HostPipe) {
  const frames: Array<Record<string, any>> = [];
  pipe.onFrame((frame) => { frames.push(frame as unknown as Record<string, any>); });
  let next = 0;
  /** The whole reply, refused or not. */
  async function ask(frame: Record<string, unknown>): Promise<Record<string, any>> {
    const reqId = `t${++next}`;
    pipe.send({ ...frame, reqId } as unknown as HostFrame);
    return until(() => {
      const reply = frames.find((one) => one.reqId === reqId);
      if (!reply) throw new Error(`no reply to ${String(frame.type)}; the pipe is ${pipe.closed ? 'closed' : 'open'}`);
      return reply;
    });
  }
  async function request<T = any>(frame: Record<string, unknown>): Promise<T> {
    const reply = await ask(frame);
    if (!reply.ok) throw new Error(`${reply.error.code}: ${reply.error.message}`);
    return reply.result as T;
  }
  const hello = (accepts: string[] = ['devices.v1']) => request({ type: 'hello', protocol: { min: 1, max: 1 }, client: { name: 'raw', version: '0', instanceId: randomUUID() }, accepts });
  return { pipe, frames, ask, request, hello, ofType: (type: string) => frames.filter((one) => one.type === type) };
}
export type RawClient = ReturnType<typeof rawClient>;

/** One machine: a state directory, and the host processes run from it in turn. */
export function createMachine(programs: Pick<HostPrograms, 'command' | 'labHost'>, origin: string) {
  const directory = mkdtempSync(path.join(tmpdir(), 'nimbalyst-relay-host-'));
  const stateDir = path.join(directory, 'state');
  const projectDir = path.join(directory, 'project');
  mkdirSync(stateDir, { mode: 0o700 });
  mkdirSync(projectDir);
  const config = path.join(directory, 'config.json');
  const writeConfig = (relay: unknown) => writeFileSync(config, JSON.stringify({ databasePath: './host.sqlite', schemaDir: SCHEMAS, trust: { mode: 'bypass-all' }, relay }));
  writeConfig({ developerOrigin: origin });
  const started: Program[] = [];
  const start = (script: string, args: string[]) => {
    const program = new Program(script, args, directory);
    started.push(program);
    return program;
  };
  const listening = async (program: Program) => { await program.printed('stderr', /host-serving /); return program; };
  return {
    stateDir, projectDir,
    /** What the config file of `startHost` has under `relay`. */
    writeConfig,
    /** The host with scripted turns. */
    startLabHost: (developerOrigin = origin) => listening(start(programs.labHost, [stateDir, path.join(directory, 'host.sqlite'), SCHEMAS, developerOrigin])),
    /** The host as a person starts it. */
    startHost: () => listening(start(programs.command, ['host', '--config', config, '--state-dir', stateDir])),
    /** Any other subcommand, with this machine's state directory. */
    run: (...args: string[]) => start(programs.command, [...args, '--state-dir', stateDir]),
    async local(accepts?: string[]): Promise<RawClient> {
      const client = rawClient(await connectLocalSocket(path.join(stateDir, 'host.sock')));
      await client.hello(accepts);
      return client;
    },
    async dispose() {
      for (const program of started) program.signal('SIGKILL');
      await Promise.all(started.map((program) => program.exited));
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
export type Machine = ReturnType<typeof createMachine>;

/** A person's desktop: its socket in the room, and its own key. */
export function startDesktop(options: { origin: string; roomPath: string; bearer: string; identity: RelayKeyPair; device?: string; name?: string }) {
  const name = options.name ?? 'Desk';
  const relay: RelayDevice = createRelayDevice({
    kind: 'desktop', device: options.device ?? `desktop-${randomUUID()}`, name: () => name,
    access: async () => ({ origin: options.origin, roomPath: options.roomPath, token: options.bearer }),
    socket: createWsRelaySocketFactory(WebSocket as never),
  });
  relay.start();
  /** The client a desktop runs for a host it has a record of. */
  const clientOf = (host: Pick<HostRelayIdentity, 'noisePublicKey' | 'keyId'>) => createRelayHostClient({
    relay, identity: options.identity, allowedOrigin: options.origin, name, kind: 'desktop',
    host: { origin: options.origin, noiseKey: host.noisePublicKey, find: { keyId: host.keyId }, label: 'devbox' },
    store: createMemoryHostClientStore(), client: { name: 'desk', version: '0', instanceId: randomUUID() }, renders: { decisionKinds: ['askUserQuestion'] },
  });
  return { relay, identity: options.identity, name, clientOf };
}
