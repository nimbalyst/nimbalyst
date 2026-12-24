/**
 * The local Unix socket a client on the same machine connects to.
 *
 * Authority is the OS user, so the checks are about ownership:
 *
 *  - the state directory must be owned by this user and not group- or
 *    world-writable, or someone else could replace the socket;
 *  - the socket path is never followed through a symlink;
 *  - the socket is mode 0600;
 *  - a socket file left behind is removed only after a connect to it fails with
 *    ECONNREFUSED. A live one means another host owns this state directory,
 *    and this one refuses to start rather than steal it;
 *  - on close the name is removed only while it is still the file bound here.
 *
 * At most 16 connections; the 17th is told `busy` and closed.
 *
 * Every accepted socket, refused ones included, has its error and close
 * handlers before anything is written to it, and is tracked until it closes.
 * An ending connection gets a bounded window to flush, then is destroyed, so
 * a peer that stops reading cannot hold a socket or its buffer open.
 */

import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { HOST_MAX_LOCAL_CONNECTIONS } from '@nimbalyst/collab-protocol';
import {
  createHostLinePipe,
  openClientLinePipe,
  type ByteDuplex,
  type ClientLinePipeOptions,
  type HostPipe,
} from '@nimbalyst/runtime/sync/hostSession/pipe';

export const SOCKET_NAME = 'host.sock';

export class LocalSocketError extends Error {
  constructor(message: string) {
    super(`[nimbalyst-node] ${message}`);
    this.name = 'LocalSocketError';
  }
}

export function checkStateDir(stateDir: string): void {
  let stat;
  try {
    stat = lstatSync(stateDir);
  } catch {
    throw new LocalSocketError(`state directory ${stateDir} does not exist`);
  }
  if (!stat.isDirectory()) throw new LocalSocketError(`state directory ${stateDir} is not a directory`);
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) throw new LocalSocketError(`state directory ${stateDir} is not owned by this user`);
  if ((stat.mode & 0o022) !== 0) throw new LocalSocketError(`state directory ${stateDir} is group- or world-writable; run chmod go-w on it`);
}

function probe(socketPath: string): Promise<'live' | 'refused'> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    socket.once('connect', () => { socket.destroy(); resolve('live'); });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      socket.destroy();
      if (error.code === 'ECONNREFUSED') resolve('refused');
      else reject(new LocalSocketError(`cannot tell whether ${socketPath} is in use: ${error.code ?? error.message}`));
    });
  });
}

async function clearStaleSocket(socketPath: string): Promise<void> {
  let stat;
  try {
    stat = lstatSync(socketPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) throw new LocalSocketError(`${socketPath} is a symlink; refusing to follow it`);
  if (!stat.isSocket()) throw new LocalSocketError(`${socketPath} exists and is not a socket; refusing to remove it`);
  if (await probe(socketPath) === 'live') {
    throw new LocalSocketError(`another host is serving ${path.dirname(socketPath)} (${socketPath} accepts connections)`);
  }
  unlinkSync(socketPath);
}

/** Which file has the socket's name: null when nothing does, or it is not a socket. */
function socketIdentity(socketPath: string): { dev: bigint; ino: bigint } | null {
  try {
    const stat = lstatSync(socketPath, { bigint: true });
    return stat.isSocket() ? { dev: stat.dev, ino: stat.ino } : null;
  } catch {
    return null;
  }
}

/** How long an ending connection may take to flush before it is destroyed. */
export const LOCAL_SOCKET_FLUSH_MS = 2_000;

/** A Node socket as the byte duplex the line codec runs over. */
export function socketDuplex(socket: net.Socket, flushMs: number = LOCAL_SOCKET_FLUSH_MS): ByteDuplex {
  return {
    write: (bytes) => { if (!socket.destroyed) socket.write(bytes); },
    bufferedBytes: () => socket.writableLength,
    onData: (cb) => { socket.on('data', (chunk: Buffer) => cb(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))); },
    onEnd: (cb) => { socket.once('close', () => cb()); },
    end: () => {
      if (socket.destroyed) return;
      socket.end();
      // A graceful end waits for the peer to read what is buffered and to
      // close its side; neither is guaranteed. Bounded, then dropped.
      const timer = setTimeout(() => socket.destroy(), flushMs);
      timer.unref?.();
      socket.once('close', () => clearTimeout(timer));
    },
    destroy: () => { socket.destroy(); },
  };
}

export interface LocalSocketServer {
  socketPath: string;
  /** Accepted sockets not yet closed, refused ones included. */
  connectionCount(): number;
  close(): Promise<void>;
}

export async function listenLocalSocket(options: {
  stateDir: string;
  onPipe(pipe: HostPipe): void;
  log?: (event: string, fields?: Record<string, unknown>) => void;
  maxConnections?: number;
  flushMs?: number;
  /** Observation only: each accepted socket, after its handlers are installed and before any write. */
  onConnection?: (socket: net.Socket, admitted: boolean) => void;
}): Promise<LocalSocketServer> {
  const log = options.log ?? (() => {});
  const maxConnections = options.maxConnections ?? HOST_MAX_LOCAL_CONNECTIONS;
  const flushMs = options.flushMs ?? LOCAL_SOCKET_FLUSH_MS;
  checkStateDir(options.stateDir);
  const socketPath = path.join(options.stateDir, SOCKET_NAME);
  await clearStaleSocket(socketPath);

  /** Every accepted socket until it closes, refused ones included. */
  const sockets = new Set<net.Socket>();
  /** The ones serving a pipe; the connection cap counts these. */
  const admitted = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    // Handlers and tracking first: creating the line pipe writes the marker.
    sockets.add(socket);
    socket.on('error', (error) => log('local-connection-error', { error: error.message }));
    socket.once('close', () => { sockets.delete(socket); admitted.delete(socket); });
    const busy = admitted.size >= maxConnections;
    if (!busy) admitted.add(socket);
    options.onConnection?.(socket, !busy);
    const pipe = createHostLinePipe(socketDuplex(socket, flushMs));
    if (busy) {
      log('local-connection-refused', { reason: 'busy', connections: admitted.size });
      pipe.send({ type: 'error', code: 'busy', message: `More than ${maxConnections} local connections.` });
      pipe.close({ code: 'busy' });
      return;
    }
    options.onPipe(pipe);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => { server.off('error', reject); resolve(); });
  });
  // Closing a listener unlinks whatever has its name at that moment. The state
  // directory's lock keeps a second host out, but not someone removing the
  // directory's files while this host runs: a later host can then bind the
  // same name, and this one's stop would remove that host's socket and leave
  // it running where nothing can reach it. So the name is closed only while it
  // is still the file bound here.
  const bound = socketIdentity(socketPath);
  const close = () => new Promise<void>((resolve) => {
    for (const socket of sockets) socket.destroy();
    const now = socketIdentity(socketPath);
    if (bound && now && now.dev === bound.dev && now.ino === bound.ino) {
      server.close(() => resolve());
      return;
    }
    // Not this host's file any more. Its own listener is unreachable already
    // (its name is gone), so it is left to end with the process.
    log('local-socket-name-not-ours', { socketPath, present: now !== null });
    server.unref();
    resolve();
  });
  // The caller only gets `close` on success, so a failure here closes the listener itself.
  try {
    chmodSync(socketPath, 0o600);
    log('local-socket-listening', { socketPath });
  } catch (error) {
    await close();
    throw error;
  }

  return {
    socketPath,
    connectionCount: () => sockets.size,
    close,
  };
}

/** The client side: connect and read past the preamble to the marker. */
export function connectLocalSocket(socketPath: string, options: ClientLinePipeOptions = {}): Promise<HostPipe> {
  return new Promise<HostPipe>((resolve, reject) => {
    const socket = net.connect(socketPath);
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.off('error', reject);
      socket.on('error', () => {});
      openClientLinePipe(socketDuplex(socket), { routeName: socketPath, ...options }).then(resolve, reject);
    });
  });
}
