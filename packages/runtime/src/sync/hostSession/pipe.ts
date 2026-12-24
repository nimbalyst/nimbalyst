/**
 * The pipe every host session operation travels over, and the line framing for
 * byte pipes (local socket now, SSH stdio later).
 *
 * A pipe is ordered and reliable while open and may close at any time. Nothing
 * else is assumed: no correlation from the transport, no delivery after close,
 * no identity from the address. If a route loses or refuses a frame the pipe
 * closes, and the client reconnects and catches up; that is the only repair
 * path. See `nimbalyst-local/plans/host-session-operations.md`, "The pipe".
 *
 * No Node APIs here: the byte side is an injected `ByteDuplex`, so the same
 * codec runs over a Node socket, an SSH channel or a test buffer.
 */

import {
  HOST_FRAMING_MARKER_PREFIX,
  HOST_FRAMING_VERSION,
  HOST_MAX_FRAME_BYTES,
  HOST_PREAMBLE_MAX_BYTES,
  HOST_PREAMBLE_TIMEOUT_MS,
  HOST_SLOW_CONSUMER_BYTES,
  hostFramingMarker,
  type HostFrame,
} from '@nimbalyst/collab-protocol';

export type PipeSendOutcome = 'ok' | 'closed' | 'tooLarge';

export type PipeCloseCode =
  | 'closed'
  | 'peerClosed'
  | 'badFrame'
  | 'busy'
  | 'slowConsumer'
  | 'protocolUnsupported'
  | 'timeout'
  | 'shutdown'
  | 'noMarker'
  | 'framingUnsupported';

export interface PipeCloseReason {
  code: PipeCloseCode;
  message?: string;
  /** Set by a route that knows why it ended (an SSH child exiting); the client shows it. */
  failure?: HostRouteFailure;
}

// ---------------------------------------------------------------------------
// Route diagnostics
// ---------------------------------------------------------------------------

/**
 * Why a route (SSH today) could not carry a connection, in a form a client can
 * tell apart and show. Each code has its own `message` (what happened) and
 * `action` (what the person does about it).
 */
export type HostRouteFailureCode =
  /** `ssh` is not installed or not on PATH. */
  | 'sshMissing'
  /** The alias or a remote word is something this client refuses to pass to ssh. */
  | 'invalidRoute'
  /** ssh could not resolve the name: not a Host in the ssh config, or offline. */
  | 'unknownHost'
  /** Refused, timed out, unreachable network, or closed during the SSH handshake. */
  | 'cannotConnect'
  /** ssh printed nothing within the connect bound. */
  | 'noResponse'
  /** The server refused every key ssh could use without asking (password, passphrase). */
  | 'authRefused'
  /** The server's key differs from the one recorded for it. */
  | 'hostKeyChanged'
  /** No key is recorded for the server, and ssh may not ask to accept one. */
  | 'hostKeyUnknown'
  /** ssh could not read its configuration. */
  | 'sshConfig'
  /** The remote shell has no such command. */
  | 'commandNotFound'
  /** The remote `nimbalyst-node` predates the bridge command, or speaks a bridge version this client does not. */
  | 'bridgeUnsupported'
  /** The bridge found no host serving the state directory. */
  | 'hostNotRunning'
  /** The state directory or socket belongs to someone else or is unsafe. */
  | 'hostNotOwned'
  /** This device has no connection to the relay. */
  | 'relayUnreachable'
  /** The relay does not list the host as connected. */
  | 'hostOffline'
  /** What answers through the relay did not prove to be the host on record. */
  | 'hostNotVerified'
  /** The host proved who it is and refused this device. */
  | 'hostRefused'
  /** Two live machines answer as the same host. */
  | 'hostDuplicated'
  /** A connection that was working ended. */
  | 'connectionDropped'
  /** Anything else ssh or the bridge reported. */
  | 'routeFailed';

export interface HostRouteFailure {
  code: HostRouteFailureCode;
  message: string;
  action: string;
  /**
   * Whether trying again by itself can help. When false the client stops its
   * reconnect schedule at `unreachable` and waits for `retry()`: repeating a
   * refused login every minute for half an hour helps nobody and can get the
   * address blocked by the server.
   */
  transient: boolean;
  /** Set when one side must be updated; the client becomes `incompatible`. */
  incompatible?: 'updateHost' | 'updateClient';
  /** With `hostRefused`: the reason the host gave, as a code (`RelayRefusalReason`). */
  refusal?: string;
  /** The route's own words (ssh's error output, the remote shell's), bounded and printable. */
  detail?: string;
}

export class HostRouteError extends Error {
  constructor(readonly failure: HostRouteFailure) {
    super(failure.message);
    this.name = 'HostRouteError';
  }
}

// ---------------------------------------------------------------------------
// Bridge lines
// ---------------------------------------------------------------------------

/**
 * The host's bridge command (`nimbalyst-node bridge`) speaks before the host
 * does, in the preamble, so its lines are discarded by anything that only
 * looks for the marker:
 *
 *   nimbalyst-bridge nonce=<hex> bridge=<n>                       first, always
 *   nimbalyst-bridge nonce=<hex> error={"code":...,"message":...}   instead of the host
 *
 * A login script can print anything before the bridge runs, including lines
 * that look like these, so the desktop passes a fresh random nonce with
 * `--nonce` and acts only on lines that carry it. The `nonce=` part is left
 * out when the bridge was started without one (by hand). After its first
 * line the bridge copies bytes and adds nothing.
 */
export const HOST_BRIDGE_LINE_PREFIX = 'nimbalyst-bridge ';
export const HOST_BRIDGE_VERSION = 1;
/** What a nonce may look like: lowercase hex, 16 to 64 characters. */
export const HOST_BRIDGE_NONCE_PATTERN = /^[0-9a-f]{16,64}$/;

export type HostBridgeErrorCode = 'hostNotRunning' | 'hostNotOwned' | 'bridgeFailed';

export type HostBridgeLine =
  | { kind: 'version'; bridge: number; nonce?: string }
  | { kind: 'error'; code: HostBridgeErrorCode | string; message: string; nonce?: string };

function noncePart(nonce: string | undefined): string {
  return nonce ? `nonce=${nonce} ` : '';
}

export function formatBridgeVersionLine(version: number = HOST_BRIDGE_VERSION, nonce?: string): string {
  return `${HOST_BRIDGE_LINE_PREFIX}${noncePart(nonce)}bridge=${version}\n`;
}

export function formatBridgeErrorLine(code: HostBridgeErrorCode, message: string, nonce?: string): string {
  // JSON keeps a message with newlines on one line.
  return `${HOST_BRIDGE_LINE_PREFIX}${noncePart(nonce)}error=${JSON.stringify({ code, message })}\n`;
}

/** A preamble line as a bridge line, or null when it is not one. */
export function parseBridgeLine(line: string): HostBridgeLine | null {
  if (!line.startsWith(HOST_BRIDGE_LINE_PREFIX)) return null;
  let rest = line.slice(HOST_BRIDGE_LINE_PREFIX.length);
  let nonce: string | undefined;
  const withNonce = /^nonce=([0-9a-f]{16,64}) /.exec(rest);
  if (withNonce) { nonce = withNonce[1]; rest = rest.slice(withNonce[0].length); }
  if (rest.startsWith('bridge=')) {
    const bridge = Number.parseInt(rest.slice('bridge='.length), 10);
    return Number.isInteger(bridge) ? { kind: 'version', bridge, ...(nonce ? { nonce } : {}) } : null;
  }
  if (rest.startsWith('error=')) {
    try {
      const parsed = JSON.parse(rest.slice('error='.length)) as { code?: unknown; message?: unknown };
      if (typeof parsed.code === 'string' && typeof parsed.message === 'string') return { kind: 'error', code: parsed.code, message: parsed.message, ...(nonce ? { nonce } : {}) };
    } catch {
      // Not ours after all; treated as preamble.
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Remote text shown to a person
// ---------------------------------------------------------------------------

/** Terminal escape sequences: CSI, OSC (to BEL or ST) and two-byte escapes. */
const ESCAPE_SEQUENCES = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-_])/g;
/** Every control, format (bidi overrides included), private-use and lone surrogate code point, and line separators; newlines are kept. */
const UNPRINTABLE = /[^\P{Cc}\n]|\p{Cf}|\p{Co}|\p{Cs}|[\u2028\u2029]/gu;
const ELLIPSIS = '...';

/**
 * The one conversion for remote text (ssh's errors, a remote shell's output,
 * a bridge's message) before it reaches a diagnostic: escape sequences and
 * unprintable code points removed, tabs as spaces, line ends as `\n`, blank
 * runs collapsed, and at most `max` code points including the ellipsis.
 * `keep` says which end survives a cut.
 */
export function printableExcerpt(text: string, max: number, keep: 'start' | 'end' = 'start'): string {
  const clean = text
    .replace(/\r\n?/g, '\n')
    .replace(ESCAPE_SEQUENCES, '')
    .replace(/\t/g, ' ')
    .replace(UNPRINTABLE, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
  const points = Array.from(clean);
  if (points.length <= max) return clean;
  const room = Math.max(0, max - ELLIPSIS.length);
  return keep === 'start' ? `${points.slice(0, room).join('')}${ELLIPSIS}` : `${ELLIPSIS}${points.slice(points.length - room).join('')}`;
}

export interface HostPipe {
  /** Never throws. `tooLarge` never closes the pipe. */
  send(frame: HostFrame): PipeSendOutcome;
  onFrame(cb: (frame: HostFrame) => void): () => void;
  onClose(cb: (reason: PipeCloseReason) => void): () => void;
  close(reason?: PipeCloseReason): void;
  readonly closed: boolean;
}

const encoder = new TextEncoder();

export function frameByteLength(frame: unknown): number {
  return encoder.encode(JSON.stringify(frame)).byteLength;
}

/** The shared half of every pipe: listeners, the closed latch, delivery order. */
function createPipeCore() {
  const frameListeners = new Set<(frame: HostFrame) => void>();
  const closeListeners = new Set<(reason: PipeCloseReason) => void>();
  let closed = false;
  // Frames that arrived before anyone listened (bytes after the marker in the
  // same chunk, read while the client pipe was still being handed over). They
  // go to the first listener, even if the pipe closed meanwhile: they arrived
  // before the close.
  let held: HostFrame[] | null = [];
  return {
    get closed() { return closed; },
    deliver(frame: HostFrame): void {
      if (closed) return;
      if (held && frameListeners.size === 0) { held.push(frame); return; }
      for (const listener of [...frameListeners]) {
        try { listener(frame); } catch (error) {
          // A throwing listener is a bug in that listener, not a reason to stop
          // delivering to the others or to tear the pipe down.
          console.error('[hostSession] frame listener threw', error);
        }
      }
    },
    finish(reason: PipeCloseReason): boolean {
      if (closed) return false;
      closed = true;
      for (const listener of [...closeListeners]) {
        try { listener(reason); } catch (error) {
          console.error('[hostSession] close listener threw', error);
        }
      }
      frameListeners.clear();
      closeListeners.clear();
      return true;
    },
    onFrame(cb: (frame: HostFrame) => void): () => void {
      frameListeners.add(cb);
      const early = held;
      held = null;
      for (const frame of early ?? []) {
        try { cb(frame); } catch (error) { console.error('[hostSession] frame listener threw', error); }
      }
      return () => { frameListeners.delete(cb); };
    },
    onClose(cb: (reason: PipeCloseReason) => void): () => void {
      if (closed) return () => {};
      closeListeners.add(cb);
      return () => { closeListeners.delete(cb); };
    },
  };
}

// ---------------------------------------------------------------------------
// In-memory pair, with fault injection for tests
// ---------------------------------------------------------------------------

export interface MemoryPipeFaults {
  /**
   * Drop the next frame travelling in `direction` that matches, then close the
   * pair when `thenClose` is set. Models a reply lost on the wire: the sender's
   * `send` said ok, the receiver never sees it.
   */
  dropNext(direction: 'toHost' | 'toClient', match: (frame: HostFrame) => boolean, options?: { thenClose?: boolean }): void;
}

export interface MemoryPipePair {
  client: HostPipe;
  host: HostPipe;
  faults: MemoryPipeFaults;
}

export function createMemoryPipePair(options: { maxFrameBytes?: number } = {}): MemoryPipePair {
  const maxFrameBytes = options.maxFrameBytes ?? HOST_MAX_FRAME_BYTES;
  const cores = { client: createPipeCore(), host: createPipeCore() };
  const drops: Array<{ direction: 'toHost' | 'toClient'; match: (frame: HostFrame) => boolean; thenClose: boolean }> = [];

  function closeBoth(reason: PipeCloseReason, initiator: 'client' | 'host'): void {
    // The far side learns of the close after anything already in flight, the
    // way a socket delivers buffered bytes before its end.
    const far = initiator === 'client' ? cores.host : cores.client;
    const near = initiator === 'client' ? cores.client : cores.host;
    near.finish(reason);
    queueMicrotask(() => far.finish({ code: 'peerClosed', message: reason.message }));
  }

  function side(self: 'client' | 'host'): HostPipe {
    const core = cores[self];
    const peer = self === 'client' ? cores.host : cores.client;
    const direction = self === 'client' ? 'toHost' : 'toClient';
    return {
      get closed() { return core.closed; },
      send(frame: HostFrame): PipeSendOutcome {
        if (core.closed) return 'closed';
        if (frameByteLength(frame) > maxFrameBytes) return 'tooLarge';
        const dropIndex = drops.findIndex((drop) => drop.direction === direction && drop.match(frame));
        if (dropIndex >= 0) {
          const [drop] = drops.splice(dropIndex, 1);
          if (drop.thenClose) closeBoth({ code: 'closed', message: 'fault: dropped then closed' }, self);
          return 'ok';
        }
        // Structured clone keeps the two sides from sharing objects, which a
        // real transport never does.
        const copy = JSON.parse(JSON.stringify(frame)) as HostFrame;
        queueMicrotask(() => peer.deliver(copy));
        return 'ok';
      },
      onFrame: core.onFrame,
      onClose: core.onClose,
      close(reason: PipeCloseReason = { code: 'closed' }): void {
        if (core.closed) return;
        closeBoth(reason, self);
      },
    };
  }

  return {
    client: side('client'),
    host: side('host'),
    faults: {
      dropNext(direction, match, opts = {}) {
        drops.push({ direction, match, thenClose: opts.thenClose ?? false });
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Line framing over a byte duplex
// ---------------------------------------------------------------------------

/** The byte transport underneath a line pipe. Node sockets adapt to this in packages/node. */
export interface ByteDuplex {
  write(bytes: Uint8Array): void;
  /** Bytes accepted by `write` and not yet handed to the OS. */
  bufferedBytes(): number;
  onData(cb: (bytes: Uint8Array) => void): void;
  /** `failure`, when the transport knows why it ended, travels on the pipe's close reason. */
  onEnd(cb: (failure?: HostRouteFailure) => void): void;
  /** Flush what is buffered, then end. A transport bounds how long the flush may take. */
  end(): void;
  /** Drop the connection now, discarding anything unsent. Used when the peer is not reading. */
  destroy?(): void;
}

export interface LinePipeOptions {
  maxFrameBytes?: number;
  slowConsumerBytes?: number;
}

const NEWLINE = 0x0a;

function isFrame(value: unknown): value is HostFrame {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && typeof (value as { type?: unknown }).type === 'string';
}

/**
 * Splits bytes into lines with a cap on the unterminated tail, so a peer that
 * never sends a newline cannot make the receiver buffer without bound.
 */
function createLineSplitter(maxLineBytes: number, onLine: (line: Uint8Array) => void, onOversize: () => void) {
  let parts: Uint8Array[] = [];
  let pending = 0;
  let failed = false;
  return {
    push(bytes: Uint8Array): void {
      let start = 0;
      for (let i = 0; i < bytes.length && !failed; i++) {
        if (bytes[i] !== NEWLINE) continue;
        const chunk = bytes.subarray(start, i);
        if (pending + chunk.length > maxLineBytes) { failed = true; onOversize(); return; }
        const line = concat([...parts, chunk], pending + chunk.length);
        parts = []; pending = 0; start = i + 1;
        onLine(line);
      }
      if (failed || start >= bytes.length) return;
      const rest = bytes.slice(start);
      if (pending + rest.length > maxLineBytes) { failed = true; onOversize(); return; }
      parts.push(rest); pending += rest.length;
    },
    /** Whatever is buffered and not yet a line. */
    take(): Uint8Array {
      const out = concat(parts, pending);
      parts = []; pending = 0;
      return out;
    },
  };
}

function concat(parts: Uint8Array[], length: number): Uint8Array {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

/**
 * A pipe over a byte duplex whose incoming bytes are already frames (no marker
 * expected). The host side uses this after writing its marker; the client side
 * uses it after `openClientLinePipe` has consumed the preamble.
 */
function createLinePipe(duplex: ByteDuplex, options: LinePipeOptions, leftover?: Uint8Array): HostPipe {
  const maxFrameBytes = options.maxFrameBytes ?? HOST_MAX_FRAME_BYTES;
  const slowConsumerBytes = options.slowConsumerBytes ?? HOST_SLOW_CONSUMER_BYTES;
  const core = createPipeCore();
  const decoder = new TextDecoder('utf-8', { fatal: true });

  function writeFrame(frame: HostFrame): void {
    duplex.write(encoder.encode(`${JSON.stringify(frame)}\n`));
  }

  function fail(code: 'badFrame', message: string): void {
    if (core.closed) return;
    writeFrame({ type: 'error', code, message });
    pipe.close({ code, message });
  }

  const splitter = createLineSplitter(
    maxFrameBytes,
    (line) => {
      if (core.closed) return;
      let parsed: unknown;
      try { parsed = JSON.parse(decoder.decode(line)); } catch {
        fail('badFrame', 'A line was not valid JSON.');
        return;
      }
      if (!isFrame(parsed)) { fail('badFrame', 'A frame must be a JSON object with a string type.'); return; }
      core.deliver(parsed);
    },
    () => fail('badFrame', `A line exceeded ${maxFrameBytes} bytes.`),
  );

  const pipe: HostPipe = {
    get closed() { return core.closed; },
    send(frame: HostFrame): PipeSendOutcome {
      if (core.closed) return 'closed';
      const bytes = encoder.encode(`${JSON.stringify(frame)}\n`);
      if (bytes.byteLength - 1 > maxFrameBytes) return 'tooLarge';
      duplex.write(bytes);
      if (duplex.bufferedBytes() > slowConsumerBytes) {
        // The peer is not reading. Holding more for it is unbounded memory on
        // our side; closing makes it reconnect and catch up from pages. Not a
        // graceful end: a flush to a peer that is not reading never finishes,
        // and would keep the buffer and the connection slot forever.
        if (core.finish({ code: 'slowConsumer', message: `More than ${slowConsumerBytes} bytes unsent.` })) {
          if (duplex.destroy) duplex.destroy();
          else duplex.end();
        }
      }
      return 'ok';
    },
    onFrame: core.onFrame,
    onClose: core.onClose,
    close(reason: PipeCloseReason = { code: 'closed' }): void {
      if (core.finish(reason)) duplex.end();
    },
  };

  duplex.onData((bytes) => splitter.push(bytes));
  duplex.onEnd((failure) => core.finish(failure ? { code: 'peerClosed', message: failure.message, failure } : { code: 'peerClosed' }));
  if (leftover && leftover.length > 0) splitter.push(leftover);
  return pipe;
}

/** The host side: writes the marker line, then reads one JSON frame per line. */
export function createHostLinePipe(duplex: ByteDuplex, options: LinePipeOptions = {}): HostPipe {
  duplex.write(encoder.encode(hostFramingMarker(HOST_FRAMING_VERSION)));
  return createLinePipe(duplex, options);
}

export type ClientFramingFailure =
  | { code: 'noMarker'; message: string; firstBytes: string }
  | { code: 'framingUnsupported'; message: string; framing: number; action: 'updateClient' | 'updateHost' };

export class HostFramingError extends Error {
  constructor(readonly failure: ClientFramingFailure) {
    super(failure.message);
    this.name = 'HostFramingError';
  }
}

export interface ClientLinePipeOptions extends LinePipeOptions {
  /** Used in the "did not answer as a Nimbalyst host" message. */
  routeName?: string;
  preambleMaxBytes?: number;
  preambleTimeoutMs?: number;
  supportedFraming?: { min: number; max: number };
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /**
   * Sees each complete preamble line before the marker (a route reading its
   * bridge's lines). An error it returns ends the duplex and is what the open
   * rejects with.
   */
  inspectPreambleLine?: (line: string) => Error | null;
  /**
   * Whether a marker line counts yet. While false a marker-looking line is
   * preamble like any other: a route whose login scripts can print anything
   * accepts the marker only after its own bridge has spoken.
   */
  markerAllowed?: () => boolean;
}

/**
 * The client side. Discards preamble bytes (login-script output on SSH) until
 * a marker line, within 64 KiB and 10 seconds. A supported framing number
 * yields a pipe; anything else rejects with a `HostFramingError` that carries
 * what the user is shown.
 */
export function openClientLinePipe(duplex: ByteDuplex, options: ClientLinePipeOptions = {}): Promise<HostPipe> {
  const maxPreamble = options.preambleMaxBytes ?? HOST_PREAMBLE_MAX_BYTES;
  const timeoutMs = options.preambleTimeoutMs ?? HOST_PREAMBLE_TIMEOUT_MS;
  const supported = options.supportedFraming ?? { min: HOST_FRAMING_VERSION, max: HOST_FRAMING_VERSION };
  const setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const route = options.routeName ?? 'This route';
  const textDecoder = new TextDecoder();

  return new Promise<HostPipe>((resolve, reject) => {
    let seen = new Uint8Array(0);
    let settled = false;
    /** The start of what arrived, raw; shown as at most 200 printable characters. */
    let firstRaw = '';
    let total = 0;

    const failNoMarker = (why: string, failure?: HostRouteFailure) => {
      if (settled) return;
      settled = true;
      clearTimer(timer);
      duplex.end();
      // A transport that knows why it ended says so instead.
      if (failure) { reject(new HostRouteError(failure)); return; }
      reject(new HostFramingError({
        code: 'noMarker',
        message: `${route} did not answer as a Nimbalyst host (${why}).`,
        firstBytes: printableExcerpt(firstRaw, 200, 'start'),
      }));
    };

    const timer = setTimer(() => failNoMarker(`no marker within ${timeoutMs} ms`), timeoutMs);

    const onData = (bytes: Uint8Array) => {
      if (settled) { pending.push(bytes); return; }
      total += bytes.length;
      if (firstRaw.length < 2048) firstRaw = (firstRaw + textDecoder.decode(bytes, { stream: true })).slice(0, 2048);
      const merged = new Uint8Array(seen.length + bytes.length);
      merged.set(seen); merged.set(bytes, seen.length);
      seen = merged;
      // Scan complete lines for the marker; bytes before it are discarded.
      let lineStart = 0;
      for (let i = 0; i < seen.length; i++) {
        if (seen[i] !== NEWLINE) continue;
        const line = textDecoder.decode(seen.subarray(lineStart, i)).replace(/\r$/, '');
        const rest = seen.slice(i + 1);
        lineStart = i + 1;
        if (!line.startsWith(HOST_FRAMING_MARKER_PREFIX) || (options.markerAllowed && !options.markerAllowed())) {
          const refusal = options.inspectPreambleLine?.(line) ?? null;
          if (refusal) {
            settled = true;
            clearTimer(timer);
            duplex.end();
            reject(refusal);
            return;
          }
          continue;
        }
        settled = true;
        clearTimer(timer);
        const framing = Number.parseInt(line.slice(HOST_FRAMING_MARKER_PREFIX.length), 10);
        if (!Number.isInteger(framing) || framing < supported.min || framing > supported.max) {
          duplex.end();
          const action = Number.isInteger(framing) && framing < supported.min ? 'updateHost' : 'updateClient';
          reject(new HostFramingError({
            code: 'framingUnsupported',
            framing,
            action,
            message: action === 'updateHost'
              ? 'The host uses an older connection format. Update the host.'
              : 'The host uses a newer connection format. Update Nimbalyst.',
          }));
          return;
        }
        handOff(rest);
        return;
      }
      seen = seen.slice(lineStart);
      if (total > maxPreamble) failNoMarker(`no marker in the first ${maxPreamble} bytes`);
    };

    // Bytes that arrive between the marker and the pipe's own listener
    // registering are replayed into it, in order.
    const pending: Uint8Array[] = [];
    let forwardData: ((bytes: Uint8Array) => void) | null = null;
    let forwardEnd: ((failure?: HostRouteFailure) => void) | null = null;
    let ended: { failure?: HostRouteFailure } | null = null;
    duplex.onData((bytes) => (forwardData ? forwardData(bytes) : onData(bytes)));
    duplex.onEnd((failure) => {
      if (forwardEnd) { forwardEnd(failure); return; }
      ended = { failure };
      failNoMarker('the connection closed before a marker', failure);
    });

    function handOff(rest: Uint8Array): void {
      const leftover = concat([rest, ...pending], rest.length + pending.reduce((n, p) => n + p.length, 0));
      const inner: ByteDuplex = {
        write: (b) => duplex.write(b),
        bufferedBytes: () => duplex.bufferedBytes(),
        end: () => duplex.end(),
        ...(duplex.destroy ? { destroy: () => duplex.destroy!() } : {}),
        onData: (cb) => { forwardData = cb; },
        onEnd: (cb) => { forwardEnd = cb; if (ended) cb(ended.failure); },
      };
      resolve(createLinePipe(inner, options, leftover));
    }
  });
}
