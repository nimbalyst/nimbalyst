import type { ServerResponse } from "http";
import type { McpPrincipal } from "./mcpAuth";

/** How long an outside client may be silent between two requests. */
const KEEP_UNUSED_MS = 2 * 60 * 60 * 1000;

export interface McpConnectionUse {
  openRequests: number;
  lastUsedAt: number;
}

export function newMcpConnectionUse(): McpConnectionUse {
  return { openRequests: 0, lastUsedAt: Date.now() };
}

/** Count a request, or the stream a client listens on, until its response ends. */
export function trackMcpRequest(use: McpConnectionUse, res: ServerResponse): void {
  use.lastUsedAt = Date.now();
  if (res.destroyed) return;
  use.openRequests++;
  res.once("close", () => {
    use.openRequests--;
    use.lastUsedAt = Date.now();
  });
}

/**
 * Close the connections that outside clients left behind. Only a DELETE ends a
 * streamable HTTP connection. The `nim` CLI never sends one, so every command
 * left its server in memory until the app closed. Called when a connection
 * opens, so they cannot pile up.
 *
 * Agents are left alone, however long they are silent: one that waits for its
 * user for a day must still find its tools, and not every client initializes
 * again when it gets a 404.
 */
export function closeUnusedMcpConnections(
  connections: ReadonlyMap<string, {
    transport: { close(): Promise<void> };
    principal: McpPrincipal;
    use: McpConnectionUse;
  }>
): void {
  const cutoff = Date.now() - KEEP_UNUSED_MS;
  for (const [id, { transport, principal, use }] of connections) {
    if (principal.kind !== "app" || use.openRequests > 0 || use.lastUsedAt > cutoff) continue;
    transport.close().catch((error) => {
      console.error(`[MCP Server] Error closing unused connection ${id}:`, error);
    });
  }
}
