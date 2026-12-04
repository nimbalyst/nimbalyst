import { FIRST_PARTY_TOOL_TO_SERVER, MCP_CORE, MCP_PROXY_TOOL_NAMES, parseMcpProxyCall } from '../services/mcpTopology';

const directNames = new Map<string, string>(Array.from(FIRST_PARTY_TOOL_TO_SERVER, ([tool, server]) =>
  [`Run mcp_${server}_${tool}`, `mcp__${server}__${tool}`] as const));

export function geminiMcpToolName(name: string): string {
  return directNames.get(name) ?? name;
}

/** Stored rows from before proxy target resolution still name the dispatcher. */
export function geminiMcpCall(name: string, args: Record<string, unknown>) {
  if (name === `Run mcp_${MCP_CORE}_${MCP_PROXY_TOOL_NAMES.CALL}`) {
    const call = parseMcpProxyCall(args);
    const server = call && FIRST_PARTY_TOOL_TO_SERVER.get(call.name);
    if (call && server) return { name: `mcp__${server}__${call.name}`, args: call.args };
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
