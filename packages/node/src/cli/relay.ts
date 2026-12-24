/**
 * `nimbalyst-node link` and `nimbalyst-node relay status|reset`: a person at
 * the host's own terminal. Everything is done by the running host; these ask
 * it over its socket, print, and pass on what the person answers.
 *
 * What a person needs to copy goes to stdout, questions and problems to stderr.
 */

import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import {
  HOST_PROTOCOL_MAX,
  HOST_PROTOCOL_MIN,
  RELAY_LINK_MAX_TIMEOUT_S,
  type HostDevice,
  type HostError,
  type HostFrame,
} from '@nimbalyst/collab-protocol';
import type { HostPipe } from '@nimbalyst/runtime/sync/hostSession/pipe';
import { connectLocalSocket } from '../serve/localSocket.js';
import { checkBridgeTarget } from '../serve/sshBridge.js';
import type { LinkEndedFrame, LinkRequestFrame, LinkRequestGoneFrame, LinkStarted, RelayResetDone, RelayStatusReport, TerminalFrame } from '../serve/relay/terminal.js';

/** No host to talk to, or a command line that makes no sense. */
const EXIT_USAGE = 2;
const REPLY_TIMEOUT_MS = 60_000;

export interface CommandIo {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  /** Ctrl-C, or being told to end. */
  signal: AbortSignal;
}

class CommandError extends Error {
  constructor(message: string, readonly exitCode = 1) { super(message); }
}

// ---------------------------------------------------------------------------
// The running host
// ---------------------------------------------------------------------------

interface RunningHost {
  request<T>(frame: Record<string, unknown> & { type: string }): Promise<T>;
  onFrame(cb: (frame: TerminalFrame) => void): void;
  onClose(cb: () => void): void;
  close(): void;
}

async function connectHost(stateDir: string | undefined): Promise<RunningHost> {
  const directory = stateDir ? path.resolve(stateDir) : path.join(os.homedir(), '.nimbalyst-node');
  let pipe: HostPipe;
  try {
    // The checks the ssh bridge makes: that the socket is this user's own host.
    pipe = await connectLocalSocket(checkBridgeTarget(directory).socketPath);
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    const running = code === 'hostNotOwned' ? message : `No host is running with the state directory ${directory}. Start it with nimbalyst-node host, or give its --state-dir.`;
    throw new CommandError(running, EXIT_USAGE);
  }
  const waiting = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  pipe.onFrame((frame) => {
    if (frame.type !== 'reply') return;
    const one = waiting.get(frame.reqId);
    waiting.delete(frame.reqId);
    if (frame.ok) one?.resolve(frame.result); else one?.reject(new CommandError(sentenceOf(frame.error)));
  });
  pipe.onClose(() => { for (const one of waiting.values()) one.reject(new CommandError('The host stopped.')); });
  const host: RunningHost = {
    request<T>(frame: Record<string, unknown> & { type: string }) {
      const reqId = randomUUID();
      return new Promise<T>((resolve, reject) => {
        const late = setTimeout(() => { waiting.delete(reqId); reject(new CommandError('The host did not answer.')); }, REPLY_TIMEOUT_MS);
        const settle = <V>(done: (value: V) => void) => (value: V) => { clearTimeout(late); done(value); };
        waiting.set(reqId, { resolve: settle(resolve as (value: unknown) => void), reject: settle(reject) });
        if (pipe.send({ ...frame, reqId } as unknown as HostFrame) !== 'ok') waiting.get(reqId)!.reject(new CommandError('The host stopped.'));
      });
    },
    onFrame: (cb) => { pipe.onFrame((frame) => cb(frame as unknown as TerminalFrame)); },
    onClose: (cb) => { pipe.onClose(cb); },
    close: () => pipe.close(),
  };
  await host.request({ type: 'hello', protocol: { min: HOST_PROTOCOL_MIN, max: HOST_PROTOCOL_MAX }, client: { name: 'nimbalyst-node', version: '0', instanceId: randomUUID() } });
  return host;
}

function sentenceOf(error: HostError): string {
  return error.code === 'unknownType' ? 'The running host is older than this command. Restart the host and try again.' : error.message;
}

// ---------------------------------------------------------------------------
// link
// ---------------------------------------------------------------------------

export const LINK_USAGE = `nimbalyst-node link [--state-dir <dir>] [--relay <url>] [--name <name>] [--yes] [--timeout <seconds>]`;
export const RELAY_USAGE = `nimbalyst-node relay status|reset [--state-dir <dir>]`;

interface LinkArgs { stateDir?: string; relay?: string; name?: string; yes: boolean; timeout: number }

function parseLinkArgs(argv: string[]): LinkArgs {
  const args: LinkArgs = { yes: false, timeout: RELAY_LINK_MAX_TIMEOUT_S };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new CommandError(`${flag} needs a value\n\n${LINK_USAGE}`, EXIT_USAGE);
      return next;
    };
    switch (flag) {
      case '--state-dir': args.stateDir = value(); break;
      case '--relay': args.relay = value(); break;
      case '--name': args.name = value(); break;
      case '--yes': args.yes = true; break;
      case '--timeout': args.timeout = Number(value()); break;
      default: throw new CommandError(`unknown argument: ${flag}\n\n${LINK_USAGE}`, EXIT_USAGE);
    }
  }
  if (!Number.isInteger(args.timeout) || args.timeout < 1 || args.timeout > RELAY_LINK_MAX_TIMEOUT_S) {
    throw new CommandError(`--timeout is 1 to ${RELAY_LINK_MAX_TIMEOUT_S} seconds\n\n${LINK_USAGE}`, EXIT_USAGE);
  }
  return args;
}

const minutes = (ms: number) => (ms >= 120_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 1_000)} seconds`);

const ENDED: Record<Exclude<LinkEndedFrame['outcome'], 'linked'>, string> = {
  denied: 'Nobody was let in.',
  expired: 'Time ran out before a device was let in.',
  cancelled: 'Stopped.',
  failed: 'The host could not be linked.',
};

async function link(argv: string[], io: CommandIo): Promise<number> {
  const args = parseLinkArgs(argv);
  const host = await connectHost(args.stateDir);
  /** The question on the screen, if there is one. */
  let asking: { requestId: string; withdraw: AbortController } | null = null;
  let over = false;
  try {
    const ended = new Promise<LinkEndedFrame | null>((resolve) => {
      host.onClose(() => resolve(null));
      host.onFrame((frame) => {
        if (frame.type === 'linkEnded') { over = true; asking?.withdraw.abort(); resolve(frame); }
        if (frame.type === 'linkRequest') void ask(frame);
        if (frame.type === 'linkRequestGone') withdraw(frame);
      });
    });
    const stop = () => { host.request({ type: 'cancelLink' }).catch(() => {}); };
    // From here to the request nothing is waited for, so a stop always comes after it.
    if (io.signal.aborted) throw new CommandError('Stopped.');
    io.signal.addEventListener('abort', stop, { once: true });

    const started = await host.request<LinkStarted>({
      type: 'startLink', admitWithoutAsking: args.yes, timeoutMs: args.timeout * 1_000,
      ...(args.relay !== undefined ? { origin: args.relay } : {}), ...(args.name !== undefined ? { name: args.name } : {}),
    });
    if (args.yes) {
      io.stderr.write('Warning: anyone who gets this code before it is used or runs out has full access to this host, and nobody will be asked. '
        + 'They can run anything this user can. Do not let it be written to a log that others can read.\n\n');
    }
    io.stdout.write(`Paste this code in Nimbalyst on the computer that should reach ${started.hostName}:\n\n${started.code}\n\n`
      + `Fingerprint of this host: ${started.fingerprint}\n`
      + `The code works once, for ${minutes(started.expiresInMs)}. Leave this running until it says the host is linked.\n`);

    async function ask(request: LinkRequestFrame): Promise<void> {
      const mine = { requestId: request.requestId, withdraw: new AbortController() };
      asking = mine;
      const answer = await question(io,
        `\n${request.name || 'A device with no name'} (${request.kind}) wants full access to this host.\n`
        + `Its fingerprint: ${request.fingerprint}\n`
        + 'Nimbalyst shows a fingerprint on that computer. Allow it only if they are the same.\n'
        + 'Type yes to allow: ', mine.withdraw.signal);
      if (asking === mine) asking = null;
      if (mine.withdraw.signal.aborted || over) return;
      host.request({ type: 'answerLink', requestId: request.requestId, allow: answer?.trim().toLowerCase() === 'yes' }).catch(() => {});
    }
    function withdraw({ requestId }: LinkRequestGoneFrame): void {
      if (asking?.requestId !== requestId) return;
      asking.withdraw.abort();
      io.stderr.write('\nThat device stopped waiting. The code can still be used.\n');
    }

    const end = await ended;
    if (!end) throw new CommandError('The host stopped before a device was let in.');
    if (end.outcome === 'linked') {
      io.stdout.write(`\nLinked. ${end.device!.name || 'The device'} (${end.device!.fingerprint}) can reach this host now.\n`);
      return 0;
    }
    io.stderr.write(`\n${ENDED[end.outcome]}${end.detail ? ` ${end.detail}` : ''} The code can no longer be used and the relay is off.\n`);
    if (end.unenrolled === false) io.stderr.write('The relay could not be told, so this host may still be listed in an account. Running link again clears that.\n');
    return 1;
  } finally {
    host.close();
    // Once read from, it keeps the process for as long as whoever holds the other end does.
    io.stdin.destroy();
  }
}

/** One line from the person. Null when the input ended or the question was withdrawn. */
function question(io: CommandIo, text: string, signal: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    // Not `terminal`: that takes Ctrl-C for itself, and it means the same here as at any other time.
    const lines = createInterface({ input: io.stdin, output: io.stderr, terminal: false });
    const done = (answer: string | null) => { resolve(answer); lines.close(); };
    lines.once('close', () => resolve(null));
    if (signal.aborted) { done(null); return; }
    signal.addEventListener('abort', () => done(null), { once: true });
    lines.question(text, done);
  });
}

// ---------------------------------------------------------------------------
// relay status and relay reset
// ---------------------------------------------------------------------------

const HOW: Record<HostDevice['how'], string> = { ssh: 'over SSH or on this host', code: 'with a code', approval: 'by approval', terminal: 'with nimbalyst-node link' };

async function relay(argv: string[], io: CommandIo): Promise<number> {
  const [action, ...rest] = argv;
  const stateDir = rest[0] === '--state-dir' ? rest[1] : undefined;
  if ((action !== 'status' && action !== 'reset') || rest.length !== (stateDir === undefined ? 0 : 2)) throw new CommandError(RELAY_USAGE, EXIT_USAGE);
  const host = await connectHost(stateDir);
  try {
    if (action === 'reset') {
      const { fingerprint, unenrolled } = await host.request<RelayResetDone>({ type: 'resetRelay' });
      io.stdout.write(`The relay is off, no device is on the list, and this host has new keys.\nFingerprint: ${fingerprint}\n`);
      if (unenrolled === 'failed') io.stderr.write('The relay could not be told, so the host is still listed in your account under its old key. Remove it there.\n');
      return 0;
    }
    const { untouched, problem, relay: setting, fingerprint, devices, requests = [] } = await host.request<RelayStatusReport>({ type: 'relayStatus' });
    if (untouched) {
      io.stdout.write('Nobody has linked this host, and its relay is off. To link it, run nimbalyst-node link here or add it in Nimbalyst.\n');
      return 0;
    }
    const is = !setting ? 'cannot be read' : problem ? `not used. The setting is ${setting.on ? 'on' : 'off'}` : `${setting.on ? `on, ${setting.state}` : setting.state}${setting.detail ? `. ${setting.detail}` : ''}`;
    io.stdout.write(`Relay:       ${is}\n`
      + (problem ? `Problem:     ${problem}\n` : '')
      + `Address:     ${setting ? setting.origin ?? 'none' : 'cannot be read'}\n`
      + `Fingerprint: ${fingerprint ?? 'none that can be read'}\n`
      + `Devices:     ${devices ? devices.length || 'none' : 'cannot be read'}\n`);
    for (const one of devices ?? []) {
      const by = one.addedBy ? ` from ${one.addedBy.name || 'a device'} (${one.addedBy.fingerprint})` : '';
      io.stdout.write(`  ${one.name || 'no name'} (${one.kind})  ${one.fingerprint}  added ${new Date(one.addedAt).toISOString()} ${HOW[one.how]}${by}${one.connected ? '  connected' : ''}\n`);
    }
    if (requests.length > 0) io.stdout.write(`Waiting to be allowed, on a device that has access: ${requests.map((one) => `${one.name || 'no name'} (${one.fingerprint})`).join(', ')}\n`);
    return 0;
  } finally {
    host.close();
  }
}

export async function runRelayCommand(command: 'link' | 'relay', argv: string[], io: CommandIo): Promise<number> {
  try {
    return await (command === 'link' ? link : relay)(argv, io);
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    io.stderr.write(`${error.message}\n`);
    return error.exitCode;
  }
}
