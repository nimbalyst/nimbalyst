/**
 * Runs the test worker in a local workerd and talks to it over real sockets.
 * Nothing here reaches an account or the network beyond the loopback address.
 */
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import WebSocket from 'ws';

/** For a test elsewhere that borrows this lab and brings its own socket code. */
export { WebSocket };

/** Fixed values that exist only in these tests. */
export const TEST_INTERNAL_SECRET = 'internal-secret-test-only';

const WAIT_MS = 15_000;

export interface Received {
  text?: any;
  frame?: Buffer;
}

export class TestSocket {
  readonly received: Received[] = [];
  /** Kept beside `received` so waiting for thousands of frames does not read them all again for each one. */
  readonly #frames: Buffer[] = [];
  closed: { code: number } | undefined;
  #wake: Array<() => void> = [];

  constructor(readonly socket: WebSocket, readonly endpoint: string) {
    socket.on('message', (data: Buffer, binary: boolean) => {
      if (binary) this.#frames.push(data);
      this.received.push(binary ? { frame: data } : { text: data.toString() === 'pong' ? 'pong' : JSON.parse(data.toString()) });
      this.#notify();
    });
    const closed = (code: number) => {
      this.closed ??= { code };
      this.#notify();
    };
    socket.on('close', closed);
    // A local workerd sends the close frame at once but ends the connection only
    // when it evicts the object, ten seconds later, and `close` waits for that.
    socket.once('open', () => {
      (socket as unknown as { _receiver: NodeJS.EventEmitter })._receiver.on('conclude', closed);
    });
    socket.on('error', () => {});
  }

  #notify(): void {
    for (const wake of this.#wake.splice(0)) wake();
  }

  /** Waits on events, not on time; the limit is only so a broken room fails instead of hanging. */
  async until<T>(what: string, find: () => T | undefined | false): Promise<T> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const found = find();
      if (found) return found;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`${what}: not seen; got ${JSON.stringify(this.received.map(r => r.text ?? `frame of ${r.frame?.length}`)).slice(0, 2000)}`);
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, left);
        this.#wake.push(() => { clearTimeout(timer); resolve(); });
      });
    }
  }

  message(type: string, where: (text: any) => boolean = () => true): Promise<any> {
    return this.until(type, () => this.received.find(r => r.text?.type === type && where(r.text))?.text);
  }
  frames(): Buffer[] {
    return [...this.#frames];
  }
  async frameCount(count: number): Promise<Buffer[]> {
    await this.until(`${count} frames`, () => this.#frames.length >= count);
    return this.frames();
  }
  async closeCode(): Promise<number> {
    return (await this.until('close', () => this.closed)).code;
  }
  send(data: Uint8Array | string): void {
    this.socket.send(data);
  }
  /** Everything sent so far on this socket has been handled once this returns, or it has closed: the room answers in order. */
  async settled(): Promise<void> {
    const before = this.received.filter(r => r.text?.code === 'badFrame').length;
    this.send('settle');
    await this.until('settled', () => this.closed || this.received.filter(r => r.text?.code === 'badFrame').length > before);
  }
}

export type OpenResult = { open: TestSocket; status: 101; body?: undefined } | { open?: undefined; status: number; body: string };

export class Lab {
  readonly sockets: TestSocket[] = [];
  private constructor(readonly worker: Miniflare, readonly url: string) {}

  static start(): Promise<Lab> {
    return Lab.run('./relayWorker.ts', { room: 'TestRelayRoom', enrollment: 'TestEnrollment' }, { WORKER_INTERNAL_SECRET: TEST_INTERNAL_SECRET });
  }

  /** The worker a person deploys, with whatever configuration a test gives it. */
  static standalone(bindings: Record<string, string>): Promise<Lab> {
    return Lab.run('../standalone/worker.ts', { room: 'RelayRoom', enrollment: 'RelayHostEnrollment' }, bindings);
  }

  private static async run(entry: string, classes: { room: string; enrollment: string }, bindings: Record<string, string>): Promise<Lab> {
    const bundle = await build({
      entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
      bundle: true, format: 'esm', platform: 'browser', target: 'es2022', write: false, external: ['cloudflare:workers'],
    });
    const worker = new Miniflare(convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0]!.text,
      compatibilityDate: '2026-10-01',
      durableObjects: {
        RELAY_ROOM: { className: classes.room, useSQLite: true },
        RELAY_HOST_ENROLLMENT: { className: classes.enrollment, useSQLite: true },
      },
      // Too high to be met: the limits themselves are tested on a fake clock.
      ratelimits: Object.fromEntries(['ADDRESS', 'KEY', 'USER'].map((name, index) => [
        `RELAY_HOST_${name}_LIMITER`, { namespace_id: String(index + 1), simple: { limit: 10_000, period: 60 } },
      ])),
      bindings,
      // The tests stand in for the network's edge, which sets this header itself.
      stripCfConnectingIp: false,
    }));
    return new Lab(worker, (await worker.ready).origin);
  }

  async stop(): Promise<void> {
    for (const { socket } of this.sockets) socket.terminate();
    await this.worker.dispose();
  }

  async json(path: string, init?: RequestInit): Promise<any> {
    return (await fetch(this.url + path, init)).json();
  }

  /** Opens a socket, or gives the status and body it was refused with. */
  connect(path: string, endpoint: string, headers: Record<string, string> = {}): Promise<OpenResult> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(this.url.replace('http', 'ws') + path, { headers, maxPayload: 1 << 27 });
      // Listening starts before the socket opens, so nothing sent at accept is missed.
      const open = new TestSocket(socket, endpoint);
      socket.on('open', () => {
        this.sockets.push(open);
        resolve({ open, status: 101 });
      });
      socket.on('unexpected-response', (_request, response) => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
      });
      socket.on('error', error => { if (!/unexpected|closed before/i.test(error.message)) reject(error); });
    });
  }
}
