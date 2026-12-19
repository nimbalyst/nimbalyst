import type { McpAppToolResult } from '@nimbalyst/runtime/ai/server/providers/claudeCode/mcpAppCapture';

export interface McpAppCallReference {
  sessionId: string;
  callId: string;
}

export interface McpAppCall extends McpAppCallReference {
  workspacePath: string;
  toolName: string;
}

const MCP_APP_TAB_PREFIX = 'mcp-app://';
export const MCP_APP_TAB_NAVIGATE = 'nimbalyst:navigate-mcp-app';
export const MCP_APP_TAB_OPEN = 'nimbalyst:workstream-open-mcp-app';
export const MCP_APP_TABS_CLOSE = 'nimbalyst:workstream-close-mcp-apps';
export const MCP_APP_SESSIONS_ENDED = 'mcp-app:sessions-ended';
export const MCP_APP_THEME_UPDATE = 'nimbalyst:mcp-app-theme';
/** Guest to host: a wheel the app could not use, to scroll the transcript. */
export const MCP_APP_WHEEL = 'nimbalyst:mcp-app-wheel';

export interface McpAppTabOpenDetail {
  workstreamId: string;
  resourceId: string;
  serverName: string;
}

export function mcpAppTabId({ sessionId, callId }: McpAppCallReference): string {
  return `${MCP_APP_TAB_PREFIX}${encodeURIComponent(sessionId)}/${encodeURIComponent(callId)}`;
}

export function parseMcpAppTabId(id: string): McpAppCallReference | null {
  if (!id.startsWith(MCP_APP_TAB_PREFIX)) return null;
  const [session, call, ...extra] = id.slice(MCP_APP_TAB_PREFIX.length).split('/');
  if (!session || !call || extra.length) return null;
  try {
    return { sessionId: decodeURIComponent(session), callId: decodeURIComponent(call) };
  } catch {
    return null;
  }
}

export interface McpAppTabResult {
  serverName: string | null;
  resultText: string | null;
}

export interface McpAppDisplay {
  handle: string;
  url: string;
  serverName: string;
  serverSource?: string;
  serverTools?: boolean;
  serverLabel?: string;
  connectDomains: string[];
  resourceDomains: string[];
  blockedConnectDomains: string[];
  blockedResourceDomains: string[];
}

export interface McpAppData {
  input: Record<string, unknown>;
  result: McpAppToolResult;
}

export interface McpAppChange {
  sessionId: string;
  callId: string;
  handle?: string;
}
