/**
 * promptImageRetention -- remove the saved bytes of images a user attached to
 * a prompt, keeping everything else about the turn.
 *
 * Pure: a row in, a rewritten row (or null) out. Row selection, batching and
 * lane discipline belong to the driver (`promptImageRetentionPass` in the
 * electron package), which uses `PROMPT_IMAGE_CANDIDATE_PREDICATE` to select
 * rows and this function to decide and rewrite.
 *
 * ## Where prompt image bytes are actually stored
 *
 * Current builds persist only a reference: `metadata.attachments[i]` holds the
 * attachment's `filepath`, and the provider reads the file when it sends the
 * turn. Bytes reached the database in two shapes, both handled here:
 *
 *   1. `metadata.attachments[i].thumbnail` (and the duplicate under
 *      `metadata.documentContext.attachments`) as a `data:image/...;base64`
 *      URL. Written by claude-code input rows in v0.45.40 only, and copied
 *      unchanged into SQLite by the PGLite migration. The renderer falls back
 *      to `filepath` when `thumbnail` is absent, so dropping it keeps the chip.
 *      `filepath` itself can also be a data URL, which the renderer treats as
 *      the full-size image; it is emptied, and the chip shows a removed-image
 *      marker with the filename and size.
 *   2. Top-level `{type:'image', source:{type:'base64'}}` blocks in a
 *      user-role claude-code message -- what the Claude Code session importer
 *      writes for a prompt that carried a picture. Each block becomes a text
 *      marker, so an image-only prompt is never left as an empty message.
 *
 * Deliberately NOT touched: images inside `tool_result` (tool output such as
 * screenshots and Read results), assistant messages, PDFs and other
 * documents, prompt text, and the original files on disk. OpenCode 1.x `file`
 * parts can carry a data URL, but a part row does not say whether it belongs
 * to the user or the assistant; telling them apart needs another row, so they
 * are left alone rather than guessed at.
 */
import { formatBytes } from '../utils/contentBytes';

const MARKER_PREFIX = '[Image removed from saved history';

/** Text left where an image block was. Recognizable in the raw log and a grep. */
export function promptImageMarker(mediaType: string, bytes: number, isoDate: string): string {
  return `${MARKER_PREFIX} — ${mediaType}, ${formatBytes(bytes)}, ${isoDate.slice(0, 10)}]`;
}

export function isPromptImageMarker(text: unknown): boolean {
  return typeof text === 'string' && text.startsWith(MARKER_PREFIX);
}

/**
 * Structured twin of the marker text, carried on the replacement block so the
 * transcript parser can show a removed-image chip without parsing prose.
 */
export const REMOVED_IMAGE_BLOCK_KEY = 'nimbalyst_image_removed';

export interface RemovedImageInfo {
  mediaType: string;
  /** Approximate decoded size of the removed picture, in bytes. */
  size: number;
  removedAt: string;
}

/** The removed-image info on a replacement block, or null for any other block. */
export function readRemovedImageBlock(block: unknown): RemovedImageInfo | null {
  const b = block as { type?: unknown; text?: unknown; [REMOVED_IMAGE_BLOCK_KEY]?: unknown } | null;
  if (!b || b.type !== 'text' || !isPromptImageMarker(b.text)) return null;
  const info = b[REMOVED_IMAGE_BLOCK_KEY] as { media_type?: unknown; size?: unknown; removed_at?: unknown } | undefined;
  return {
    mediaType: typeof info?.media_type === 'string' ? info.media_type : 'image',
    size: typeof info?.size === 'number' ? info.size : 0,
    removedAt: typeof info?.removed_at === 'string' ? info.removed_at : '',
  };
}

/**
 * Cheap first filter for a window of rows (alias `m`). It reads only columns
 * stored before `content` (`direction`, `source`), so SQLite never touches a
 * row's payload or overflow pages here. Rows it admits get `PROMPT_IMAGE_PROBE_SQL`.
 */
export const PROMPT_IMAGE_WINDOW_FILTER = `
  (m.direction = 'input' OR (m.direction = 'output' AND m.source = 'claude-code'))
`;

/**
 * Per-row probe: may this row carry prompt image bytes? A superset that
 * `stripPromptImagesFromRow` then decides exactly. It does read the payload,
 * so the driver budgets it by `octet_length`. Only single JSON tokens are
 * matched (`"base64"`, `"tool_result"`), never `"key":"value"` pairs, so
 * JSON written with whitespace is still found, and literal user text can only
 * add false positives, never hide a real candidate.
 *
 * Claude-code output rows already classified `assistant`, `system` or `meta`
 * are rejected without a content scan. Imported image prompts are classified
 * `tool` (as tool results are), and unclassified legacy rows have NULL, so
 * both still get the scan. Rows holding a `tool_result` are rejected in SQL,
 * so a screenshot returned by a tool is never loaded or parsed.
 */
export const PROMPT_IMAGE_PROBE_SQL = `
  SELECT CASE
    WHEN m.direction = 'input' THEN
      (m.metadata IS NOT NULL AND instr(m.metadata, 'data:image/') > 0)
      OR instr(m.content, '"base64"') > 0
    WHEN m.message_kind IN ('assistant', 'system', 'meta') THEN 0
    ELSE instr(m.content, '"base64"') > 0 AND instr(m.content, '"tool_result"') = 0
  END AS hit
  FROM ai_agent_messages m
  WHERE m.id = ?
`;

export interface PromptImageRow {
  source: string;
  direction: string;
  messageKind?: string | null;
  content: string;
  metadata: string | null;
}

export interface RemovedImage {
  /** Same picture, same key. Length plus a 32-bit FNV-1a of the bytes. */
  key: string;
  /** Characters of inline payload removed (base64 is one byte per char). */
  bytes: number;
}

export interface PromptImageStripResult {
  content: string;
  metadata: string | null;
  removed: RemovedImage[];
}

function imageKey(data: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) {
    h ^= data.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${data.length}:${(h >>> 0).toString(16)}`;
}

/** The base64 payload of a data URL, or the whole string if it has no header. */
function dataUrlPayload(url: string): string {
  const comma = url.indexOf(',');
  return comma >= 0 ? url.slice(comma + 1) : url;
}

/**
 * Matches the renderer, which shows an attachment as an image only when
 * `type === 'image'`. A document whose metadata looks like an image is
 * ambiguous, so it is left alone.
 */
function isImageAttachment(a: Record<string, unknown>): boolean {
  return a.type === 'image';
}

function isInlineImage(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('data:image/');
}

/**
 * Inline image data can sit in two fields of one attachment: `thumbnail`
 * (v0.45.40) and `filepath` itself, which the renderer treats as the full-size
 * image when it is a data URL. Both copies of one attachment are one picture,
 * keyed by the full-size bytes when present. A real path is never changed; a
 * removed inline `filepath` becomes '' so readers that expect a string keep
 * working and fall through to their no-image handling.
 */
function stripAttachmentList(list: unknown, stampIso: string, removed: RemovedImage[]): boolean {
  if (!Array.isArray(list)) return false;
  let changed = false;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const a = item as Record<string, unknown>;
    if (!isImageAttachment(a)) continue;
    const full = isInlineImage(a.filepath) ? a.filepath : null;
    const thumb = isInlineImage(a.thumbnail) ? a.thumbnail : null;
    if (!full && !thumb) continue;
    const key = imageKey(dataUrlPayload((full ?? thumb)!));
    if (full) {
      removed.push({ key, bytes: full.length });
      a.filepath = '';
    }
    if (thumb) {
      removed.push({ key, bytes: thumb.length });
      delete a.thumbnail;
    }
    a.imageBytesRemovedAt = stampIso;
    changed = true;
  }
  return changed;
}

function stripMetadata(metadata: string | null, stampIso: string, removed: RemovedImage[]): string | null {
  if (!metadata || !metadata.includes('data:image/')) return null;
  let parsed: unknown;
  // Some migrated rows hold the metadata object JSON-encoded twice. Unwrap one
  // level and write it back in the same shape.
  let doubleEncoded = false;
  try {
    parsed = JSON.parse(metadata);
    if (typeof parsed === 'string') {
      parsed = JSON.parse(parsed);
      doubleEncoded = true;
    }
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const meta = parsed as Record<string, unknown>;
  let changed = stripAttachmentList(meta.attachments, stampIso, removed);
  const docCtx = meta.documentContext as Record<string, unknown> | undefined;
  if (docCtx && typeof docCtx === 'object') {
    changed = stripAttachmentList(docCtx.attachments, stampIso, removed) || changed;
  }
  if (!changed) return null;
  const json = JSON.stringify(meta);
  return doubleEncoded ? JSON.stringify(json) : json;
}

function stripUserImageBlocks(content: string, stampIso: string, removed: RemovedImage[]): string | null {
  if (!content.includes('"base64"')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const chunk = parsed as { type?: unknown; message?: { role?: unknown; content?: unknown } };
  if (chunk.type !== 'user' || !chunk.message || typeof chunk.message !== 'object') return null;
  if (chunk.message.role !== undefined && chunk.message.role !== 'user') return null;
  const blocks = chunk.message.content;
  if (!Array.isArray(blocks)) return null;
  // A row with a tool_result is tool output, never a prompt; the transcript
  // parser draws the same line.
  if (blocks.some((b) => (b as { type?: unknown } | null)?.type === 'tool_result')) return null;

  let changed = false;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i] as { type?: unknown; source?: { type?: unknown; data?: unknown; media_type?: unknown } } | null;
    if (!b || b.type !== 'image' || b.source?.type !== 'base64' || typeof b.source.data !== 'string') continue;
    const data = b.source.data;
    const mediaType = typeof b.source.media_type === 'string' ? b.source.media_type : 'image';
    removed.push({ key: imageKey(data), bytes: data.length });
    const size = Math.floor((data.length * 3) / 4);
    blocks[i] = {
      type: 'text',
      text: promptImageMarker(mediaType, size, stampIso),
      [REMOVED_IMAGE_BLOCK_KEY]: { media_type: mediaType, size, removed_at: stampIso },
    };
    changed = true;
  }
  return changed ? JSON.stringify(parsed) : null;
}

/**
 * Remove prompt image bytes from one row. Returns null when the row holds
 * none, which also makes the pass idempotent: a rewritten row has no data URL
 * thumbnails and no base64 image blocks left to match.
 */
export function stripPromptImagesFromRow(row: PromptImageRow, stampIso: string): PromptImageStripResult | null {
  const removed: RemovedImage[] = [];
  let content = row.content;
  let metadata = row.metadata;

  if (row.direction === 'input') {
    const nextMeta = stripMetadata(row.metadata, stampIso, removed);
    if (nextMeta !== null) metadata = nextMeta;
    // An input row in SDK message shape (not written by current providers, but
    // cheap to cover and the same user-authored image).
    const nextContent = stripUserImageBlocks(row.content, stampIso, removed);
    if (nextContent !== null) content = nextContent;
  } else if (row.direction === 'output' && row.source === 'claude-code') {
    const nextContent = stripUserImageBlocks(row.content, stampIso, removed);
    if (nextContent !== null) content = nextContent;
  }

  return removed.length > 0 ? { content, metadata, removed } : null;
}
