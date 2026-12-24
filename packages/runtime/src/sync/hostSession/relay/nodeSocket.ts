/**
 * A `RelaySocketFactory` over a WebSocket class with the interface of the `ws`
 * package, which both the desktop's main process and a headless host already
 * have. The class is passed in: this package does not depend on one, and the
 * desktop's goes through its proxy settings.
 */

import type { RelaySocketClose, RelaySocketFactory } from './link';

interface WsLike {
  on(event: string, listener: (...args: never[]) => void): unknown;
  send(data: string | Uint8Array): void;
  ping(): void;
  close(code?: number, reason?: string | Buffer): void;
  terminate(): void;
  readyState: number;
}
export type WsConstructor = new (url: string, options: { headers: Record<string, string>; perMessageDeflate: false; followRedirects: false; maxPayload: number }) => WsLike;

interface RefusedResponse {
  statusCode?: number;
  headers?: Record<string, string | string[] | undefined>;
  on(event: string, listener: (...args: never[]) => void): unknown;
}

const OPEN = 1;
const CLOSING = 2;
/** What `ws` calls a close frame that carries no code. */
const NO_CODE_IN_FRAME = 1005;
/** A frame is at most 64 KiB; the roster of a full room is the largest text. */
const MAX_MESSAGE_BYTES = 1024 * 1024;
const MAX_REFUSAL_BYTES = 4_096;

export function createWsRelaySocketFactory(WebSocketClass: WsConstructor): RelaySocketFactory {
  return ({ url, headers }, events) => {
    // No redirects: the token goes to the server it was meant for and to no other.
    const ws = new WebSocketClass(url, { headers, perMessageDeflate: false, followRedirects: false, maxPayload: MAX_MESSAGE_BYTES });
    let refused: RelaySocketClose | null = null;
    let closed = false;
    const finish = (info: RelaySocketClose) => {
      if (closed) return;
      closed = true;
      events.close(refused ?? info);
    };
    // A socket is closed when the other side's close frame arrives. `ws` tells
    // of it only when the connection ends, up to 30 seconds later, and has no
    // event for the frame. It answers the frame, though, by calling the
    // socket's own `close` with the frame's code and reason, so that call is
    // watched here. A `ws` that stopped doing so would report late, though still
    // with the right code (`closing`): the node package's `relayMeeting.test.ts`
    // checks the real one.
    const closeSocket = ws.close.bind(ws);
    ws.close = (code?: number, reason?: string | Buffer) => {
      closeSocket(code, reason);
      // A code alone is `ws` ending a connection that sent something invalid; its `error` follows and says what.
      if (code !== undefined && reason === undefined) return;
      finish(ended(code ?? NO_CODE_IN_FRAME, reason));
    };
    ws.on('message', (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (isBinary) events.binary(bytes); else events.text(bytes.toString('utf8'));
    });
    ws.on('pong', () => events.pong());
    ws.on('close', (code: number, reason: Buffer) => finish(ended(code, reason)));
    // `close` follows an error, but not on every version when the connect itself failed.
    ws.on('error', (error: Error) => finish({ code: 1006, reason: error.message }));
    ws.on('unexpected-response', (_request: unknown, response: RefusedResponse) => {
      const status = response.statusCode ?? 0;
      const retryAfter = Number(response.headers?.['retry-after']);
      let body = '';
      let answered = false;
      const done = () => {
        if (answered) return;
        answered = true;
        refused = { code: 1006, status, ...refusalCode(body), ...(retryAfter > 0 ? { retryAfterMs: retryAfter * 1_000 } : {}) };
        ws.terminate();
        finish(refused);
      };
      response.on('data', (chunk: Buffer) => { if (body.length < MAX_REFUSAL_BYTES) body += chunk.toString('utf8'); else done(); });
      response.on('end', done);
      response.on('error', done);
      response.on('close', done);
    });
    return {
      // A frame for a socket that is no longer open is lost with it, like any other in flight.
      send(data) { if (ws.readyState === OPEN) ws.send(data); },
      ping() { if (ws.readyState === OPEN) ws.ping(); },
      reportsPong: true,
      closing: () => !closed && ws.readyState === CLOSING,
      close(code, reason) {
        if (ws.readyState === OPEN) closeSocket(code, reason); else ws.terminate();
      },
    };
  };
}

const ended = (code: number, reason?: string | Buffer): RelaySocketClose => ({ code, ...(reason?.length ? { reason: reason.toString() } : {}) });

function refusalCode(body: string): { refusal?: string } {
  try {
    const parsed = JSON.parse(body) as { code?: unknown } | null;
    return typeof parsed?.code === 'string' ? { refusal: parsed.code } : {};
  } catch {
    return {};
  }
}
