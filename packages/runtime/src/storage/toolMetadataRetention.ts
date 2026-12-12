import { utf8ByteLen } from '../utils/contentBytes';
import type { PromptImageRow } from './promptImageRetention';

// The worker budgets payload reads individually. Keep the range query on
// columns before content and defer the token check to the per-row probe.
// Avoid reading the payload of tiny rows just to remove a few bytes.
const MIN_METADATA_ROW_BYTES = 512;
export const TOOL_METADATA_WINDOW_FILTER = `
  m.direction = 'output' AND m.source = 'claude-code' AND octet_length(m.content) >= ${MIN_METADATA_ROW_BYTES}
`;
export const TOOL_METADATA_PROBE_SQL = `
  SELECT instr(m.content, '"wire_tool_inputs"') > 0
      OR (instr(m.content, '"init"') > 0 AND instr(m.content, '"tools"') > 0) AS hit
  FROM ai_agent_messages m WHERE m.id = ?
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Compare a valid JSON row with its reserialization, allowing only formatting whitespace. */
function roundTrips(original: string, serialized: string): boolean {
  if (original === serialized) return true;
  let offset = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < original.length; i++) {
    const c = original[i];
    if (!inString && (c === ' ' || c === '\n' || c === '\t' || c === '\r')) continue;
    if (c !== serialized[offset++]) return false;
    if (escaped) escaped = false;
    else if (c === '\\') escaped = true;
    else if (c === '"') inString = !inString;
  }
  return offset === serialized.length;
}

/** The wire copy can differ from the executed input. Keep every unmatched or different entry. */
function removeDuplicateInputs(chunk: Record<string, unknown>): boolean {
  const message = chunk.message;
  const copies = chunk.wire_tool_inputs;
  if (!isRecord(copies) || !isRecord(message) || message.role !== 'assistant' || !Array.isArray(message.content)) {
    return false;
  }
  let changed = false;
  for (const block of message.content) {
    if (!isRecord(block) || block.type !== 'tool_use' || typeof block.id !== 'string' || !block.id) continue;
    if (!isRecord(block.input) || !Object.hasOwn(copies, block.id)) continue;
    if (JSON.stringify(copies[block.id]) !== JSON.stringify(block.input)) continue;
    delete copies[block.id];
    changed = true;
  }
  if (changed && Object.keys(copies).length === 0) delete chunk.wire_tool_inputs;
  return changed;
}

/**
 * Manual cleanup only. The tool list describes which tools were available at
 * session start. Actual calls, diffs and results are separate transcript data.
 */
export function stripToolMetadataFromRow(row: PromptImageRow, stampIso: string) {
  if (row.direction !== 'output' || row.source !== 'claude-code') return null;
  if (row.content.length < MIN_METADATA_ROW_BYTES && utf8ByteLen(row.content) < MIN_METADATA_ROW_BYTES) return null;
  let chunk: unknown;
  try {
    chunk = JSON.parse(row.content);
  } catch {
    return null;
  }
  // Rewriting the whole row must preserve the canonical call. Skip JSON
  // that would change on round-trip (e.g. integers outside JS precision).
  if (!isRecord(chunk) || !roundTrips(row.content, JSON.stringify(chunk))) return null;
  if (chunk.type === 'system' && chunk.subtype === 'init') {
    const tools = chunk.tools;
    if (!Array.isArray(tools) || !tools.length || !tools.every(tool => typeof tool === 'string')) return null;
    if ('nimbalyst_tool_list_removed' in chunk) return null;
    chunk.nimbalyst_tool_list_removed = { count: tools.length, removedAt: stampIso };
    delete chunk.tools;
  } else if (chunk.type !== 'assistant' || !removeDuplicateInputs(chunk)) {
    return null;
  }
  const content = JSON.stringify(chunk);
  const bytes = utf8ByteLen(row.content) - utf8ByteLen(content);
  if (bytes <= 0) return null;
  return { content, metadata: row.metadata, removed: [{ key: 'toolMetadata', bytes }] };
}
