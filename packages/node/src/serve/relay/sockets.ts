/**
 * The host's sockets to the relay. The library is loaded by the first one, so
 * a host that never opens any neither waits for it nor needs it to be there.
 */

import type { WebSocket } from 'ws';
import type { RelaySocketFactory } from '@nimbalyst/runtime/sync/hostSession/relay/link';
import { createWsRelaySocketFactory } from '@nimbalyst/runtime/sync/hostSession/relay/nodeSocket';

/** What a socket of this process may take to close after the host has stopped using it. */
const SOCKET_CLOSE_MS = 1_000;

export interface RelaySockets {
  factory: RelaySocketFactory;
  /**
   * Ends them all. After a close frame `ws` keeps the connection, and with it
   * the process, for up to 30 seconds while it waits for the other side.
   */
  close(): Promise<void>;
}

export async function loadRelaySockets(): Promise<RelaySockets> {
  const { default: Library } = await import('ws');
  const open = new Set<WebSocket>();
  class TrackedSocket extends Library {
    constructor(url: string, options: WebSocket.ClientOptions) {
      super(url, options);
      open.add(this);
      this.once('close', () => { open.delete(this); });
    }
  }
  return {
    factory: createWsRelaySocketFactory(TrackedSocket as unknown as Parameters<typeof createWsRelaySocketFactory>[0]),
    async close(): Promise<void> {
      if (open.size === 0) return;
      let timer!: NodeJS.Timeout;
      const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, SOCKET_CLOSE_MS); });
      await Promise.race([late, Promise.all([...open].map((socket) => new Promise<void>((resolve) => { socket.once('close', () => resolve()); })))]);
      clearTimeout(timer);
      for (const socket of open) socket.terminate();
    },
  };
}
