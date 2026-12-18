import type { McpAppToolResult } from '@nimbalyst/runtime/ai/server/providers/claudeCode/mcpAppCapture';

export interface McpAppCall {
  workspacePath: string;
  sessionId: string;
  callId: string;
  toolName: string;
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
