import { FIRST_PARTY_TOOL_TO_SERVER, isExtensionServerConfigKey, MCP_CORE, MCP_EXTENSION_DEV, MCP_PROXY_TOOL_NAMES, parseMcpProxyCall } from '../services/mcpTopology';

const directNames = new Map<string, string>(Array.from(FIRST_PARTY_TOOL_TO_SERVER, ([tool, server]) =>
  [`Run mcp_${server}_${tool}`, `mcp__${server}__${tool}`] as const));

export function geminiMcpToolName(name: string): string {
  // Keep a custom server's direct call distinct from old unnormalized proxy rows.
  if (name === GEMINI_PROXY_CALL) return `mcp__${MCP_CORE}__${MCP_PROXY_TOOL_NAMES.CALL}`;
  return directNames.get(name) ?? name;
}

// ACP uses this title for both permission requests and tool events.
const GEMINI_PROXY_CALL = `Run mcp_${MCP_CORE}_${MCP_PROXY_TOOL_NAMES.CALL}`;

/** The proxy returns qualified extension tool names so approvals and replay retain the owner. */
export function geminiMcpProxyTarget(input: unknown) {
  const call = parseMcpProxyCall(input);
  if (!call) return;
  const server = FIRST_PARTY_TOOL_TO_SERVER.get(call.name);
  if (server && server !== MCP_EXTENSION_DEV) {
    return { name: `mcp__${server}__${call.name}`, arguments: call.args };
  }
  const qualified = /^mcp__(nimbalyst-[a-zA-Z0-9_-]+?)__[a-zA-Z0-9_-]+$/.exec(call.name);
  if (qualified && (qualified[1] === MCP_EXTENSION_DEV || isExtensionServerConfigKey(qualified[1]))) {
    return { name: call.name, arguments: call.args };
  }
  return undefined;
}

/** Stored rows from before proxy target resolution still name the dispatcher. */
export function geminiMcpCall(name: string, args: Record<string, unknown>) {
  if (name === GEMINI_PROXY_CALL) {
    const target = geminiMcpProxyTarget(args);
    if (target) return { name: target.name, args: target.arguments };
  }
  return { name: geminiMcpToolName(name), args };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** ACP supplies rawOutput plus a second, flattened copy of the MCP blocks. */
export function geminiMcpResult(name: string, value: unknown): string | undefined {
  if (!name.startsWith('mcp__')) return;
  let envelope = value;
  if (typeof value === 'string' && value.startsWith('{') && value.includes('"success"')) {
    try { envelope = JSON.parse(value); } catch { return; }
  }
  if (!record(envelope) || typeof envelope.success !== 'boolean') return;
  if (typeof value === 'string' && envelope.status !== 'completed' && envelope.status !== 'failed') return;
  const raw = envelope.output;
  const blocks = record(raw) && Array.isArray(raw.content) ? raw.content : envelope.result;
  const content = Array.isArray(blocks) && blocks.length
    ? blocks.map(block => typeof block === 'string' ? { type: 'text', text: block } : block)
    : typeof raw === 'string' ? [{ type: 'text', text: raw }] : undefined;
  if (envelope.success === false && typeof envelope.error === 'string') return envelope.error;
  if (!content || !content.every(block => record(block) && typeof block.type === 'string')) return;
  const isError = !envelope.success || envelope.isError === true || (record(raw) && raw.isError === true);
  if (!isError && content.length === 1 && content[0].type === 'text' && typeof content[0].text === 'string') {
    return content[0].text;
  }
  return JSON.stringify({ ...(record(raw) && Array.isArray(raw.content) ? raw : {}), content, ...(isError && { isError }) });
}
