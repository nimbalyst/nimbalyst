/**
 * outputRetention -- manual cleanup of saved agent OUTPUT: images a tool or
 * the agent produced, and large tool result bodies.
 *
 * Pure: a row in, a rewritten row (or null) out. Row selection, preview,
 * batching and lane discipline belong to the electron driver, which uses
 * `OUTPUT_WINDOW_FILTER` and the per-category probe to choose rows and this
 * function to decide and rewrite. Mirrors `promptImageRetention`.
 *
 * ## Two categories, deliberately overlapping
 *
 *   - `outputImages`: inline image bytes in tool results and assistant
 *     messages, every copy of them. Text output is untouched.
 *   - `toolOutputs`: large tool result bodies, the images inside them
 *     included. This is the same slot policy as the automatic tool output
 *     pass (`toolOutputRetention`), plus a few large shapes that pass never
 *     learned (see "Shapes beyond the automatic pass").
 *
 * An image in a tool result is in BOTH categories. Each preview counts only
 * its own category, so two previews must never be added together; after one
 * category runs, the other finds those bytes already gone.
 *
 * ## Never touched, by either category
 *
 *   - `direction = 'input'` rows: the user's prompts and their attachments.
 *   - A claude-code user-role row with no `tool_result`: an imported prompt.
 *     Those images belong to `promptImageRetention`.
 *   - Top-level blocks of a claude-code user-role row that DOES hold a
 *     `tool_result`: only the images nested inside the tool result, and the
 *     `tool_use_result` sidecar, are output. A picture beside the tool result
 *     may be the user's; prompt cleanup declines these rows, so both
 *     categories leave it in place.
 *   - Every codex item whose type is not a known tool type
 *     (`CODEX_TOOL_ITEM_TYPES`): messages, reasoning, file changes, subagent
 *     calls, untyped items and types a future Codex adds, whatever
 *     output-named fields they hold.
 *   - Tool CALLS: names and arguments (`tool_use` blocks, codex command,
 *     cwd, status, exit codes), and every diff the transcript renders
 *     (claude Edit input, codex `changes`, cursor `diffString`).
 *   - Interactive prompts and the user's answers, in every stored form
 *     (`interactiveAnswerGuard`): answer rows, AskUserQuestion sidecars and
 *     result text, Nimbalyst AskUserQuestion / PromptForUserInput results,
 *     codex items for interactive tools. The automatic pass uses the same
 *     guard.
 *   - Assistant text, thinking, and thinking signatures.
 *   - Sources without a known shape (Gemini, OpenCode, Voice, chat providers).
 *     OpenCode `file` parts can be assistant images, but a part row does not
 *     say who wrote it.
 *
 * ## Byte accounting
 *
 * `removed[i].bytes` is what removing that payload saved, and the entries sum
 * to EXACTLY the drop in stored UTF-8 bytes of `content` plus `metadata`.
 * Rewriting a row re-serializes all of it, so whitespace or `\u` escapes the
 * original carried are saved as well; that difference is credited to the
 * largest entry. A row whose rewrite would not shrink it returns null.
 *
 * ## Keys
 *
 * An image's key is the same `<length>:<fnv1a>` of its base64 payload that
 * `promptImageRetention` uses, so two copies of one picture share a key.
 * Everything else is keyed `text:<length>:<fnv1a>`; `isOutputImageKey` tells
 * them apart, so a driver can count distinct pictures in either category.
 */
import { isImageBlock, utf8ByteLen } from '../utils/contentBytes';
import { providerPayloadSlots, type PayloadSlot } from './providerPayloadSlots';
import { imageTombstoneMarker, isTombstoned, tombstoneMarker } from './toolOutputRetention';
import { carriesInteractiveAnswer } from './interactiveAnswerGuard';

export type OutputRetentionCategory = 'outputImages' | 'toolOutputs';

export interface OutputRetentionRow {
  source: string;
  direction: string;
  messageKind: string | null;
  content: string;
  metadata: string | null;
}

export interface RemovedOutput {
  key: string;
  /** Net UTF-8 bytes this removal saved. Positive. */
  bytes: number;
}

export interface OutputStripResult {
  content: string;
  metadata: string | null;
  removed: RemovedOutput[];
}

/**
 * Providers whose output shape this module knows. The same list the automatic
 * tool output pass uses (`toolOutputRetentionPass`), so neither category
 * reaches a provider the automatic policy has not already been written for.
 */
export const OUTPUT_RETENTION_SOURCE_PREFIXES = [
  'claude-code',
  'openai-codex',
  'copilot-cli',
  'grok-build',
  'cursor-agent',
] as const;

/**
 * Cheap first filter for a window of rows (alias `m`). Reads only `direction`
 * and `source`, which are stored before `content`. `message_kind` is NOT used
 * here: it was added by ALTER TABLE, so it sits after `content` in the record
 * and reading it walks a large row's overflow pages -- the cost this filter
 * exists to avoid. Kind is checked in the probes, which read the payload
 * anyway.
 */
export const OUTPUT_WINDOW_FILTER = `
  (m.direction = 'output' AND (${OUTPUT_RETENTION_SOURCE_PREFIXES.map((p) => `m.source LIKE '${p}%'`).join(' OR ')}))
`;

/**
 * Per-row probe for `outputImages`: may this row carry an output image? A
 * superset that `stripSavedOutputFromRow` decides exactly. Matches single
 * JSON tokens only, so whitespace in stored JSON cannot hide a candidate.
 * `nimbalyst_tool_result` rows, and claude user rows without a tool result
 * (imported prompts), are rejected by the function, not here.
 */
export const OUTPUT_IMAGE_PROBE_SQL = `
  SELECT CASE
    WHEN m.message_kind = 'system' THEN 0
    WHEN octet_length(m.content) < 256 THEN 0
    ELSE
      (instr(m.content, '"image"') > 0
        AND (instr(m.content, '"base64"') > 0 OR instr(m.content, '"data"') > 0))
      OR instr(m.content, '"imageGeneration"') > 0
  END AS hit
  FROM ai_agent_messages m
  WHERE m.id = ?
`;

/**
 * Per-row probe for `toolOutputs`: may this row carry a tool result body of
 * at least `TOOL_OUTPUT_MIN_BYTES`? `octet_length` comes from the record
 * header, so small rows are rejected before the payload is read.
 */
export const TOOL_OUTPUT_PROBE_SQL = `
  SELECT CASE
    WHEN m.message_kind IN ('system', 'assistant', 'user') THEN 0
    WHEN octet_length(m.content) < 512 THEN 0
    WHEN m.source LIKE 'claude-code%' THEN
      instr(m.content, '"tool_result"') > 0 OR instr(m.content, '"tool_use_result"') > 0
    ELSE
      instr(m.content, '"aggregated_output"') > 0
      OR instr(m.content, '"aggregatedOutput"') > 0
      OR instr(m.content, '"output"') > 0
      OR instr(m.content, '"result"') > 0
      OR instr(m.content, '"rawOutput"') > 0
      OR instr(m.content, '"tool_call"') > 0
  END AS hit
  FROM ai_agent_messages m
  WHERE m.id = ?
`;

/** Below this a tool body is not worth a write; same as the automatic pass. */
const TOOL_OUTPUT_MIN_BYTES = 512;

const TEXT_KEY_PREFIX = 'text:';

/** True for a key that names a picture rather than a text body. */
export function isOutputImageKey(key: string): boolean {
  return !key.startsWith(TEXT_KEY_PREFIX);
}

function fnv(data: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) {
    h ^= data.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${data.length}:${(h >>> 0).toString(16)}`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function stripDataUrlHeader(s: string): string {
  if (!s.startsWith('data:')) return s;
  const comma = s.indexOf(',');
  return comma >= 0 ? s.slice(comma + 1) : s;
}

/**
 * The base64 payload of an image block in any shape we store:
 * Anthropic `{type:'image', source:{data}}`, MCP `{type:'image', data}`, and
 * the claude Read sidecar `{type:'image', file:{base64}}`.
 */
function imagePayload(value: unknown): string | null {
  if (!isPlainObject(value) || value.type !== 'image') return null;
  if (typeof value.data === 'string') return stripDataUrlHeader(value.data);
  const source = value.source;
  if (isPlainObject(source) && typeof source.data === 'string') return stripDataUrlHeader(source.data);
  const file = value.file;
  if (isPlainObject(file) && typeof file.base64 === 'string' && !isTombstoned(file.base64)) return file.base64;
  return null;
}

function mediaTypeOf(value: unknown): string {
  if (!isPlainObject(value)) return 'image';
  const source = value.source;
  if (isPlainObject(source) && typeof source.media_type === 'string') return source.media_type;
  if (typeof value.mimeType === 'string') return value.mimeType;
  const file = value.file;
  if (isPlainObject(file) && typeof file.type === 'string') return file.type;
  return 'image';
}

function jsonBytes(v: unknown): number {
  return v === undefined ? 0 : utf8ByteLen(JSON.stringify(v));
}

/** One replacement the walker wants to make, applied only if it shrinks. */
interface Edit {
  removed: RemovedOutput[];
  /** Replace a value inside a container. Returns the key of what was removed. */
  replace(container: Record<string | number, unknown>, key: string | number, next: unknown, removedKey: string): boolean;
}

function makeEdit(): Edit {
  const removed: RemovedOutput[] = [];
  return {
    removed,
    replace(container, key, next, removedKey) {
      const before = jsonBytes(container[key]);
      const after = jsonBytes(next);
      if (after >= before) return false;
      container[key] = next;
      removed.push({ key: removedKey, bytes: before - after });
      return true;
    },
  };
}

/** Replace an image block (in an array) by a text block naming what it was. */
function replaceImageBlock(edit: Edit, list: unknown[], index: number, stampIso: string): boolean {
  const block = list[index];
  const payload = imagePayload(block);
  if (payload === null) return false;
  const marker = { type: 'text', text: imageTombstoneMarker({ mimeType: mediaTypeOf(block) }, jsonBytes(block), stampIso) };
  return edit.replace(list as unknown as Record<number, unknown>, index, marker, fnv(payload));
}

function replaceImagesInList(edit: Edit, list: unknown, stampIso: string): void {
  if (!Array.isArray(list)) return;
  for (let i = 0; i < list.length; i++) replaceImageBlock(edit, list, i, stampIso);
}

// ---------------------------------------------------------------------------
// claude-code
// ---------------------------------------------------------------------------

interface ClaudeShape {
  chunk: Record<string, unknown>;
  blocks: unknown[] | null;
  isAssistant: boolean;
  hasToolResult: boolean;
}

function claudeShape(chunk: Record<string, unknown>): ClaudeShape {
  const message = chunk.message;
  const blocks = isPlainObject(message) && Array.isArray(message.content) ? (message.content as unknown[]) : null;
  const role = isPlainObject(message) ? message.role : undefined;
  const isAssistant = chunk.type === 'assistant' || role === 'assistant';
  const hasToolResult = !!blocks?.some((b) => isPlainObject(b) && b.type === 'tool_result');
  return { chunk, blocks, isAssistant, hasToolResult };
}

/**
 * Claude output images, every place a copy is kept:
 *   - image blocks inside a `tool_result`'s content array;
 *   - top-level image blocks in an ASSISTANT message;
 *   - the `tool_use_result` sidecar: an MCP content array, or the Read
 *     sidecar `{type:'image', file:{base64}}` written before the write path
 *     learned to slim it.
 *
 * A top-level image in a USER-role row is kept even when the row also holds
 * a tool result: nothing in the row proves the picture came from the tool
 * rather than the user, and prompt cleanup declines such rows, so it is
 * nobody's to remove.
 */
function claudeImages(shape: ClaudeShape, edit: Edit, stampIso: string): void {
  const { chunk, blocks, isAssistant } = shape;
  if (blocks) {
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      if (!isPlainObject(block)) continue;
      if (block.type === 'tool_result') {
        replaceImagesInList(edit, block.content, stampIso);
      } else if (isAssistant) {
        replaceImageBlock(edit, blocks, i, stampIso);
      }
    }
  }
  if (!isAssistant) claudeSidecarImages(chunk, edit, stampIso);
}

function claudeSidecarImages(chunk: Record<string, unknown>, edit: Edit, stampIso: string): void {
  const tur = chunk.tool_use_result;
  if (Array.isArray(tur)) {
    replaceImagesInList(edit, tur, stampIso);
  } else if (isPlainObject(tur)) {
    const file = tur.file;
    if (tur.type === 'image' && isPlainObject(file) && typeof file.base64 === 'string' && !isTombstoned(file.base64)) {
      const marker = imageTombstoneMarker({ mimeType: mediaTypeOf(tur) }, utf8ByteLen(file.base64), stampIso);
      edit.replace(file, 'base64', marker, fnv(file.base64));
    }
    replaceImagesInList(edit, tur.content, stampIso);
  }
}

// ---------------------------------------------------------------------------
// codex-shaped sources (codex, copilot, and the headless agents' final rows)
// ---------------------------------------------------------------------------

function codexItem(chunk: Record<string, unknown>): Record<string, unknown> | null {
  const params = chunk.params;
  const item = chunk.item ?? (isPlainObject(params) ? params.item : undefined);
  return isPlainObject(item) ? item : null;
}

/**
 * Codex item types whose output fields this module may rewrite: the tool
 * items the transcript parsers render as tool cards, in both casings that are
 * stored (app-server camelCase, SDK `item.completed` snake_case).
 *
 * A positive list on purpose. Any other type is left whole: message items
 * (agent and user messages, reasoning, plans, errors), item types a future
 * Codex adds, and two tool types kept deliberately --
 *   - `fileChange` / `file_change`: the record the diff renders from;
 *   - `collabAgentToolCall`: its result is a subagent's reply, the agent's
 *     own words rather than tool output.
 */
const CODEX_TOOL_ITEM_TYPES = new Set([
  'commandExecution', 'command_execution',
  'mcpToolCall', 'mcp_tool_call',
  'webSearch', 'web_search',
  'imageGeneration',
]);

/** Whether a row's codex `item` is a known tool whose output may go. */
function isCodexToolItem(item: Record<string, unknown>): boolean {
  return typeof item.type === 'string' && CODEX_TOOL_ITEM_TYPES.has(item.type);
}

/**
 * Codex image generation keeps the PNG as base64 in `item.result` and writes
 * the file to `savedPath`; the card renders the file. The parser drops a
 * removed `result` rather than passing the marker on as image data.
 */
function isImageGenerationItem(item: Record<string, unknown>): boolean {
  return item.type === 'imageGeneration';
}

function codexImages(chunk: Record<string, unknown>, edit: Edit, stampIso: string): void {
  const item = codexItem(chunk);
  if (item && isCodexToolItem(item)) {
    const result = item.result;
    if (isPlainObject(result)) replaceImagesInList(edit, result.content, stampIso);
    if (isImageGenerationItem(item) && typeof result === 'string' && result.length > 0 && !isTombstoned(result)) {
      const marker = imageTombstoneMarker({ mimeType: 'image/png' }, utf8ByteLen(result), stampIso);
      edit.replace(item, 'result', marker, fnv(stripDataUrlHeader(result)));
    }
  }
  // ACP tool call content: `update.content[k] = {type:'content', content:<block>}`.
  const update = chunk.update;
  if (isPlainObject(update) && Array.isArray(update.content)) {
    for (const entry of update.content as unknown[]) {
      if (!isPlainObject(entry) || entry.type !== 'content') continue;
      const inner = entry.content;
      const payload = imagePayload(inner);
      if (payload === null) continue;
      const marker = { type: 'text', text: imageTombstoneMarker({ mimeType: mediaTypeOf(inner) }, jsonBytes(inner), stampIso) };
      edit.replace(entry, 'content', marker, fnv(payload));
    }
  }
}

// ---------------------------------------------------------------------------
// toolOutputs
// ---------------------------------------------------------------------------

/**
 * Key for a slot value. An image (or a sidecar that holds one) keeps its
 * picture key, so one screenshot stored twice counts as one image.
 */
function slotKey(value: unknown): string {
  const payload = imagePayload(value);
  if (payload !== null) return fnv(payload);
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  return TEXT_KEY_PREFIX + fnv(text);
}

/**
 * The automatic pass's rewrite for one slot, with accounting. Same policy:
 * images become a text marker, strings and structured values of at least
 * `TOOL_OUTPUT_MIN_BYTES` become the tombstone string, scalars stay.
 */
function tombstoneSlotCounted(slot: PayloadSlot, edit: Edit, stampIso: string): void {
  const value = slot.value;
  if (slot.kind === 'nimbalystToolResult' || slot.kind === 'claudeThinkingSignature') return;
  // Gemini's `args.content` is a call argument (the written file), not output.
  if (slot.kind === 'geminiToolRow' && slot.path.startsWith('args.')) return;

  let next: unknown;
  if (slot.kind === 'toolResultImage') {
    if (!isImageBlock(value)) return;
    next = { type: 'text', text: imageTombstoneMarker({ mimeType: mediaTypeOf(value) }, jsonBytes(value), stampIso) };
  } else if (typeof value === 'string') {
    if (isTombstoned(value)) return;
    const textBytes = utf8ByteLen(value);
    if (textBytes < TOOL_OUTPUT_MIN_BYTES) return;
    next = tombstoneMarker(textBytes, stampIso);
  } else if (value != null && typeof value === 'object') {
    // An image under another kind is offered separately as `toolResultImage`.
    if (isImageBlock(value)) return;
    const bytes = jsonBytes(value);
    if (bytes < TOOL_OUTPUT_MIN_BYTES) return;
    next = tombstoneMarker(bytes, stampIso);
  } else {
    return;
  }

  const before = jsonBytes(value);
  const after = jsonBytes(next);
  if (after >= before) return;
  const key = slotKey(value);
  slot.set(next);
  edit.removed.push({ key, bytes: before - after });
}

/**
 * A non-text, non-image block in a tool result's content array -- a PDF the
 * Read tool returned as a `document`, an MCP `resource` -- that the shared
 * slot map does not offer. Replaced by a text tombstone.
 */
function tombstoneOtherBlocks(list: unknown, edit: Edit, stampIso: string): void {
  if (!Array.isArray(list)) return;
  for (let i = 0; i < list.length; i++) {
    const block = list[i];
    if (!isPlainObject(block) || block.type === 'text' || block.type === 'image') continue;
    const bytes = jsonBytes(block);
    if (bytes < TOOL_OUTPUT_MIN_BYTES) continue;
    edit.replace(list as unknown as Record<number, unknown>, i, { type: 'text', text: tombstoneMarker(bytes, stampIso) }, TEXT_KEY_PREFIX + fnv(JSON.stringify(block)));
  }
}

function toolOutputs(chunk: Record<string, unknown>, source: string, edit: Edit, stampIso: string): void {
  const isClaude = source.startsWith('claude-code');
  // Images first, with the image marker and the picture's key, so a
  // screenshot counts as an image here too. The slots then skip them.
  if (isClaude) claudeImages(claudeShape(chunk), edit, stampIso);
  else codexImages(chunk, edit, stampIso);

  const item = isClaude ? null : codexItem(chunk);
  const itemIsTool = item !== null && isCodexToolItem(item);
  for (const slot of providerPayloadSlots(chunk, source)) {
    // The shared slot map offers `item.output`, `item.result` and the images
    // in it on any item, message items included.
    if (!itemIsTool && (slot.path.startsWith('item.') || slot.path.startsWith('params.item.'))) continue;
    tombstoneSlotCounted(slot, edit, stampIso);
  }

  if (isClaude) {
    const shape = claudeShape(chunk);
    for (const block of shape.blocks ?? []) {
      if (isPlainObject(block) && block.type === 'tool_result') tombstoneOtherBlocks(block.content, edit, stampIso);
    }
    return;
  }

  const result = itemIsTool ? item!.result : undefined;
  if (isPlainObject(result) && Array.isArray(result.content)) {
    tombstoneOtherBlocks(result.content, edit, stampIso);
    // MCP `structuredContent` sits beside `content` and usually repeats it;
    // the shared slot map walks only `content` when that is an array.
    const structured = result.structuredContent;
    if (structured != null && typeof structured === 'object') {
      const bytes = jsonBytes(structured);
      if (bytes >= TOOL_OUTPUT_MIN_BYTES) {
        edit.replace(result, 'structuredContent', tombstoneMarker(bytes, stampIso), TEXT_KEY_PREFIX + fnv(JSON.stringify(structured)));
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function isEligibleSource(source: string): boolean {
  return OUTPUT_RETENTION_SOURCE_PREFIXES.some((p) => source.startsWith(p));
}

/**
 * Credit the re-serialization difference to the largest entry so `removed`
 * sums to exactly the stored bytes saved.
 */
function reconcile(removed: RemovedOutput[], netSaved: number): RemovedOutput[] | null {
  if (removed.length === 0 || netSaved <= 0) return null;
  const counted = removed.reduce((n, r) => n + r.bytes, 0);
  const diff = netSaved - counted;
  if (diff !== 0) {
    let largest = 0;
    for (let i = 1; i < removed.length; i++) if (removed[i].bytes > removed[largest].bytes) largest = i;
    removed[largest] = { ...removed[largest], bytes: removed[largest].bytes + diff };
  }
  return removed.every((r) => r.bytes > 0) ? removed : null;
}

/**
 * Remove saved output of one category from one row. Returns null when the
 * row holds none, when it is outside both categories' reach (an input row, a
 * prompt, a Nimbalyst interactive result, an unknown source), or when the
 * rewrite would not shrink it -- which also makes the pass idempotent.
 */
export function stripSavedOutputFromRow(
  row: OutputRetentionRow,
  stampIso: string,
  category: OutputRetentionCategory,
): OutputStripResult | null {
  if (row.direction !== 'output' || !isEligibleSource(row.source)) return null;
  if (row.messageKind === 'system') return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(row.content);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed.type === 'nimbalyst_tool_result' || parsed.type === 'nimbalyst_tool_use') return null;
  // The user's answer to an interactive prompt, in any stored form.
  if (carriesInteractiveAnswer(parsed)) return null;

  const isClaude = row.source.startsWith('claude-code');
  if (isClaude) {
    const shape = claudeShape(parsed);
    // A user-role row with no tool result is a prompt (imported sessions
    // write them as output rows). Prompt images are another category.
    if (shape.blocks && !shape.isAssistant && !shape.hasToolResult && parsed.tool_use_result === undefined) return null;
  }

  const edit = makeEdit();
  if (category === 'outputImages') {
    if (isClaude) claudeImages(claudeShape(parsed), edit, stampIso);
    else codexImages(parsed, edit, stampIso);
  } else if (category === 'toolOutputs') {
    // Assistant rows hold tool CALLS and the agent's words; user rows hold prompts.
    if (row.messageKind === 'assistant' || row.messageKind === 'user') return null;
    if (isClaude && claudeShape(parsed).isAssistant) return null;
    toolOutputs(parsed, row.source, edit, stampIso);
  } else {
    return null;
  }
  if (edit.removed.length === 0) return null;

  const content = JSON.stringify(parsed);
  const netSaved = utf8ByteLen(row.content) - utf8ByteLen(content);
  const removed = reconcile(edit.removed, netSaved);
  if (!removed) return null;
  return { content, metadata: row.metadata, removed };
}
