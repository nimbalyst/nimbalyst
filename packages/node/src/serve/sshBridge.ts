/**
 * `nimbalyst-node bridge`: join this process's stdin and stdout to the running
 * host's local socket, so `ssh <alias> nimbalyst-node bridge` is a byte pipe
 * to the host. It starts nothing and stores nothing: no config, no database,
 * no host.
 *
 * Output, in order:
 *
 *   nimbalyst-bridge nonce=<hex> bridge=1           always first
 *   <the host's marker and frames, copied>          when a host answers
 *   nimbalyst-bridge nonce=<hex> error={"code":...} instead, when none can
 *
 * The desktop passes a fresh `--nonce` per attempt and acts only on lines
 * that carry it, so a login banner that prints look-alike lines changes
 * nothing. A human line goes to stderr as well, for someone running it by hand.
 *
 * Which socket it trusts. Node has no API for the peer's credentials on a
 * Unix socket (SO_PEERCRED, getpeereid), so the bridge cannot ask the
 * listener who it is. It trusts the socket by where it is instead, and checks
 * that before and after connecting:
 *
 * - the state directory resolves (realpath) to a directory this user owns
 *   that nobody else can write;
 * - every directory from `/` down to it is owned by this user or root, and
 *   writable by nobody else unless it is sticky (like /tmp), so no other user
 *   could have renamed something into the path;
 * - the socket is a socket (not a symlink), owned by this user, with no group
 *   or other permission bits;
 * - it connects by the resolved path, and the socket's device and inode are
 *   the same after the connection as before, so a swap in between is refused.
 */

import { lstatSync, realpathSync, type Stats } from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  formatBridgeErrorLine,
  formatBridgeVersionLine,
  HOST_BRIDGE_NONCE_PATTERN,
  type HostBridgeErrorCode,
} from '@nimbalyst/runtime/sync/hostSession/pipe';
import { checkStateDir, SOCKET_NAME } from './localSocket.js';

/** Exit code for every bridge diagnostic; the line on stdout carries which one. */
export const BRIDGE_DIAGNOSTIC_EXIT = 3;

export interface BridgeOptions {
  stateDir: string;
  /** The desktop's per-attempt nonce, echoed on every bridge line. */
  nonce?: string;
  stdin: Readable;
  stdout: Writable;
  stderr?: Writable;
}

class BridgeRefusal extends Error {
  constructor(readonly code: HostBridgeErrorCode, message: string) {
    super(message);
    this.name = 'BridgeRefusal';
  }
}

export interface BridgeTarget {
  /** The socket's resolved path: what to connect to. */
  socketPath: string;
  /** The socket's identity when checked. */
  dev: number;
  ino: number;
}

/**
 * Every directory from the root down to `realDir` (resolved, inclusive of the
 * root, exclusive of `realDir` itself) must be owned by this user or root and
 * writable by nobody else unless sticky.
 */
function checkAncestors(realDir: string, uid: number): void {
  let dir = path.dirname(realDir);
  for (;;) {
    let stat: Stats;
    try {
      stat = lstatSync(dir);
    } catch (error) {
      throw new BridgeRefusal('hostNotOwned', `Cannot check ${dir}, which holds the host's state directory: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}.`);
    }
    if (stat.uid !== uid && stat.uid !== 0) {
      throw new BridgeRefusal('hostNotOwned', `${dir}, which holds the host's state directory, belongs to another user, who could replace the host's socket.`);
    }
    if ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0) {
      throw new BridgeRefusal('hostNotOwned', `${dir}, which holds the host's state directory, can be written by other users and is not sticky, so they could replace the host's socket. Run chmod go-w on it, or use a --state-dir elsewhere.`);
    }
    const parent = path.dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}

/** The checks before connecting, each with the diagnostic a person can act on. */
export function checkBridgeTarget(stateDir: string): BridgeTarget {
  try {
    lstatSync(stateDir);
  } catch {
    throw new BridgeRefusal('hostNotRunning', `There is no host state directory at ${stateDir}. The host has not run as this user, or it uses a different --state-dir.`);
  }
  let realDir: string;
  try {
    realDir = realpathSync(stateDir);
  } catch (error) {
    throw new BridgeRefusal('hostNotOwned', `Cannot resolve ${stateDir}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}.`);
  }
  const stat = lstatSync(realDir);
  if (!stat.isDirectory()) throw new BridgeRefusal('hostNotOwned', `${stateDir} is not a directory.`);
  try {
    checkStateDir(realDir);
  } catch (error) {
    // Owned by someone else, or writable by others: whoever can write there
    // could have put the socket there.
    throw new BridgeRefusal('hostNotOwned', (error as Error).message.replace(/^\[nimbalyst-node\] /, ''));
  }
  const uid = process.getuid?.();
  if (uid !== undefined) checkAncestors(realDir, uid);

  const socketPath = path.join(realDir, SOCKET_NAME);
  let socketStat: Stats;
  try {
    socketStat = lstatSync(socketPath);
  } catch {
    throw new BridgeRefusal('hostNotRunning', `No host is serving ${stateDir} (${socketPath} does not exist).`);
  }
  checkSocketStat(socketPath, socketStat, uid);
  return { socketPath, dev: socketStat.dev, ino: socketStat.ino };
}

function checkSocketStat(socketPath: string, stat: Stats, uid: number | undefined): void {
  if (stat.isSymbolicLink()) throw new BridgeRefusal('hostNotOwned', `${socketPath} is a symlink; refusing to follow it.`);
  if (!stat.isSocket()) throw new BridgeRefusal('hostNotOwned', `${socketPath} is not a socket.`);
  if (uid !== undefined && stat.uid !== uid) throw new BridgeRefusal('hostNotOwned', `${socketPath} belongs to another user.`);
  if ((stat.mode & 0o077) !== 0) {
    throw new BridgeRefusal('hostNotOwned', `${socketPath} can be opened by other users (mode ${(stat.mode & 0o777).toString(8)}). The host makes it 0600; restart the host.`);
  }
}

/** Resolves with the exit code once both directions are done. */
export function runBridge(options: BridgeOptions): Promise<number> {
  const { stdin, stdout } = options;
  const nonceValid = options.nonce === undefined || HOST_BRIDGE_NONCE_PATTERN.test(options.nonce);
  const nonce = nonceValid ? options.nonce : undefined;
  stdout.write(formatBridgeVersionLine(undefined, nonce));

  const refuse = (code: HostBridgeErrorCode, message: string): number => {
    stdout.write(formatBridgeErrorLine(code, message, nonce));
    options.stderr?.write(`nimbalyst-node bridge: ${message}\n`);
    return BRIDGE_DIAGNOSTIC_EXIT;
  };

  if (!nonceValid) return Promise.resolve(refuse('bridgeFailed', '--nonce must be 16 to 64 lowercase hex characters.'));

  let target: BridgeTarget;
  try {
    target = checkBridgeTarget(options.stateDir);
  } catch (error) {
    if (error instanceof BridgeRefusal) return Promise.resolve(refuse(error.code, error.message));
    return Promise.resolve(refuse('bridgeFailed', (error as Error).message));
  }
  const { socketPath } = target;

  return new Promise<number>((resolve) => {
    const socket = net.connect(socketPath);
    let connected = false;
    let done = false;
    const finish = (code: number) => {
      if (done) return;
      done = true;
      stdin.unpipe(socket);
      // Nothing may hold this process open once the host side is gone: an
      // ssh channel that is still open would keep stdin readable forever.
      stdin.destroy();
      socket.destroy();
      resolve(code);
    };
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (connected) { finish(0); return; }
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
        // A socket file with nobody listening is what a host that died leaves.
        finish(refuse('hostNotRunning', `No host is serving ${options.stateDir} (${socketPath} refused the connection).`));
      } else if (error.code === 'EACCES' || error.code === 'EPERM') {
        finish(refuse('hostNotOwned', `${socketPath} cannot be opened by this user.`));
      } else {
        finish(refuse('bridgeFailed', `Could not connect to ${socketPath}: ${error.code ?? error.message}`));
      }
    });
    socket.once('connect', () => {
      // The file connected to must be the one checked. Not a proof of who
      // listens (see the header), but a swap between check and connect shows.
      try {
        const after = lstatSync(socketPath);
        checkSocketStat(socketPath, after, process.getuid?.());
        if (after.dev !== target.dev || after.ino !== target.ino) {
          throw new BridgeRefusal('hostNotOwned', `${socketPath} was replaced while connecting; refusing it.`);
        }
      } catch (error) {
        const refusal = error instanceof BridgeRefusal ? error : new BridgeRefusal('hostNotRunning', `${socketPath} went away while connecting.`);
        finish(refuse(refusal.code, refusal.message));
        return;
      }
      connected = true;
      // Back pressure both ways: a desktop that stops reading stops this
      // reading the socket, so the host's own slow-consumer bound applies.
      socket.pipe(stdout, { end: false });
      stdin.pipe(socket);
    });
    socket.once('close', () => finish(0));
    stdout.on('error', () => finish(0));
    stdin.on('error', () => finish(0));
  });
}
