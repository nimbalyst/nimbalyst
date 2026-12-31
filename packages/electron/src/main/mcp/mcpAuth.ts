/**
 * Bearer token authentication for the internal MCP HTTP servers.
 *
 * The five Nimbalyst MCP HTTP servers (`httpServer`, `sessionNamingServer`,
 * `extensionDevServer`, `sessionContextServer`, `metaAgentServer`) all listen on
 * 127.0.0.1 with no transport-level authentication. Without a bearer token, any
 * page open in the user's browser can fire a fetch at the localhost port and
 * trigger tool execution side effects, even though CORS prevents reading the
 * response.
 *
 * Why: every browser tab the user has open shares the loopback interface with
 * the MCP servers. Bearer-token auth (a known SDK feature on the Claude Agent
 * SDK and Codex SDK) is the standard mitigation.
 *
 * The launch token is generated in memory at startup and shared by the servers
 * (same process). Agents never receive it. Each gets a token signed with it that
 * names the session and project it was made for, so the server knows who is
 * calling without taking the caller's word for it. Nothing is stored, and every
 * token stops working at restart, when the launch token changes.
 *
 * A token names its project by path, and the agent holding it can change what
 * that path leads to. So making a token also settles the directory its path
 * names (workspaceIdentity.ts), and later checks hold the path to it.
 *
 * This identifies an agent acting through its tools. It does not contain one
 * with unrestricted shell access, which runs as the user and can read the launch
 * token from the CLI's endpoint descriptor.
 */
import { createHmac, randomBytes, timingSafeEqual } from "crypto";
import { IncomingMessage } from "http";
import { settleWorkspaceIdentity } from "../utils/workspaceIdentity";

let mcpAuthToken: string | null = null;

/**
 * Generate a fresh per-launch token. Called once at startup before any MCP
 * server starts. Returns the new token.
 */
export function generateMcpAuthToken(): string {
  mcpAuthToken = randomBytes(32).toString("hex");
  return mcpAuthToken;
}

/**
 * Return the current token, or null if generateMcpAuthToken has not been
 * called yet. Used by main-process plumbing that hands the token to providers.
 */
export function getMcpAuthToken(): string | null {
  return mcpAuthToken;
}

/**
 * Set the token directly. Only for tests.
 */
export function setMcpAuthTokenForTest(token: string | null): void {
  mcpAuthToken = token;
}

/** Who a request comes from, as established by its token. */
export type McpPrincipal =
  /** The launch token: the `nim` CLI. Names its project per connection. */
  | { kind: "app" }
  /** One agent session. */
  | { kind: "session"; sessionId: string; workspacePath: string }
  /**
   * Any agent session of one project. For a provider that keeps one MCP
   * registration for all of them, where a session token would name whichever
   * session registered last.
   */
  | { kind: "workspace"; workspacePath: string };

export interface McpTokenScope {
  sessionId?: string;
  workspacePath?: string;
  sharedRegistration?: boolean;
}

const TOKEN_PREFIX = "nimt1";

function sign(launchToken: string, payload: string): string {
  return createHmac("sha256", launchToken).update(`mcp-principal:${payload}`).digest("hex");
}

/** Make the token an agent's MCP config carries. Null before the launch token exists. */
export function mintMcpToken(scope: McpTokenScope): string | null {
  const { sessionId, workspacePath = "", sharedRegistration } = scope;
  if (!mcpAuthToken || (!sessionId && !workspacePath)) return null;
  // Before the agent that gets this token has run, so before it can re-point the path.
  settleWorkspaceIdentity(workspacePath);
  const principal: McpPrincipal =
    sessionId && !sharedRegistration
      ? { kind: "session", sessionId, workspacePath }
      : { kind: "workspace", workspacePath };
  const payload = Buffer.from(JSON.stringify(principal), "utf8").toString("base64url");
  return `${TOKEN_PREFIX}.${payload}.${sign(mcpAuthToken, payload)}`;
}

export function sameMcpPrincipal(a: McpPrincipal, b: McpPrincipal): boolean {
  if (a.kind === "session" && b.kind === "session") {
    return a.sessionId === b.sessionId && a.workspacePath === b.workspacePath;
  }
  if (a.kind === "workspace" && b.kind === "workspace") return a.workspacePath === b.workspacePath;
  return a.kind === "app" && b.kind === "app";
}

/**
 * Identify the caller from the request's bearer token, or null to refuse it.
 *
 * Accepts the token in either:
 *   1. `Authorization: Bearer <token>` header (preferred, used by SDK clients)
 *   2. `?token=<token>` query string (fallback for transport variants that drop
 *      headers across reconnects)
 *
 * Uses `timingSafeEqual` to avoid leaking token length / prefix via timing.
 * Returns null if the server has not yet generated a token (defense in
 * depth -- callers should never reach the MCP servers before startup wires the
 * token, but if it happens, fail closed).
 */
export function authenticateMcpRequest(req: IncomingMessage): McpPrincipal | null {
  if (!mcpAuthToken) {
    return null;
  }

  const provided = extractToken(req);
  if (!provided) {
    return null;
  }
  if (constantTimeEquals(provided, mcpAuthToken)) {
    return { kind: "app" };
  }

  const [prefix, payload, signature, ...rest] = provided.split(".");
  if (prefix !== TOKEN_PREFIX || !payload || !signature || rest.length > 0) return null;
  if (!constantTimeEquals(signature, sign(mcpAuthToken, payload))) return null;
  // The signature is ours, so the payload is what mintMcpToken wrote.
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as McpPrincipal;
}

function extractToken(req: IncomingMessage): string | null {
  const authHeader = req.headers["authorization"];
  if (typeof authHeader === "string") {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match) {
      return match[1].trim();
    }
  }

  const url = req.url ?? "";
  const queryIndex = url.indexOf("?");
  if (queryIndex >= 0) {
    const params = new URLSearchParams(url.slice(queryIndex + 1));
    const tokenParam = params.get("token");
    if (tokenParam) {
      return tokenParam;
    }
  }

  return null;
}

function constantTimeEquals(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) {
    // timingSafeEqual requires equal-length inputs. Compare against `aBuf`
    // itself so the work performed is independent of the user-supplied length.
    timingSafeEqual(aBuf, aBuf);
    return false;
  }
  return timingSafeEqual(aBuf, bBuf);
}
