/**
 * storageAnalysisCore -- the exact "what is in my database" breakdown behind
 * Settings > Storage > Analyze.
 *
 * Pure and synchronous over a better-sqlite3 handle. In the app it runs on the
 * dedicated analysis worker (`storageAnalysisWorker.ts`) against its own
 * read-only connection, never on the thread that serves `query` requests:
 * both stages read every page they describe, which on an 11 GB install is
 * minutes of synchronous work.
 *
 * ## Stage 1: pages (`analyzePages`)
 *
 * Every page of the file is attributed to exactly one group, so the groups sum
 * to `page_count * page_size`:
 *
 *   - each b-tree, via `dbstat`, folded into its table (an index into
 *     "<table> indexes", an FTS shadow table into its virtual table);
 *   - free pages (`freelist_count`, trunk pages included);
 *   - whatever neither covers ("Other SQLite pages": pointer-map pages, and
 *     the lock-byte page of a file over 1 GB).
 *
 * All of it is read inside ONE read transaction, so the page count, the free
 * list and the b-tree walk describe the same snapshot even while the app keeps
 * writing. In WAL mode that snapshot never blocks a writer; what it does hold
 * back is a checkpoint past its mark, so the WAL can grow by whatever is
 * written during the walk and is reset at the next checkpoint after it.
 * `dbstat` is stepped row by row (one row per page) rather than aggregated in
 * SQL so the walk can report progress and stop on cancel between pages.
 *
 * ## Stage 2: messages (`analyzeMessages`)
 *
 * A finer split of `ai_agent_messages`: the bytes of `content` + `metadata`
 * (and the extracted `searchable_text` copy) by what the row is. Byte counts
 * are `octet_length` of the stored text, so they are exact stored bytes, not
 * estimates; they are a subset of the "Agent messages" page group, not
 * additive with it (pages also hold record headers, other columns and slack).
 *
 * Rows are walked in id ranges, one short statement (and so one short read
 * transaction) per range, bounded by id count and by bytes fetched. A row is
 * classified by its stored `message_kind` when that is decisive; its payload
 * is parsed only when the kind is missing, `meta` (the historical catch-all),
 * `tool` (to split calls from results), or a substring probe says it may hold
 * an inline image. Rows over the parse ceiling are never handed to JS, and the
 * image walk is iterative and node-bounded, so a pathological payload (deep
 * nesting, a huge array) costs a bounded amount of work and falls back to the
 * row's stored kind instead of stalling or crashing the worker.
 *
 * Image bytes are carved out of their row only when the payload string is
 * found verbatim in the stored text, so a byte is never claimed as an image
 * byte unless it really is one; anything not verified stays in the row's
 * category.
 */
import type { SqliteDatabaseHandle } from '../../database/sqlite/betterSqliteLoader';
import { extractSearchable } from '@nimbalyst/runtime/ai/server/transcript/searchableTextExtractor';
import { providerPayloadSlots } from '@nimbalyst/runtime/storage/providerPayloadSlots';
import { isTombstoned } from '@nimbalyst/runtime/storage/toolOutputRetention';

export type AnalysisStage = 'idle' | 'pages' | 'messages';

export interface ProgressSink {
  set(stage: AnalysisStage, processed: number, total: number): void;
  /** Polled between rows; returning true stops the stage with AnalysisCancelledError. */
  cancelled(): boolean;
}

export interface LabeledBytes {
  label: string;
  bytes: number;
}

export interface PageAnalysis {
  databaseBytes: number;
  pageSize: number;
  pageCount: number;
  groups: LabeledBytes[];
  /** Set when this SQLite build has no `dbstat`; `groups` is then empty. */
  groupsUnavailable?: true;
}

export interface MessageAnalysis {
  messages: LabeledBytes[];
  messageCount: number;
  /**
   * Rows over the parse ceiling: never read into JS, so classified by stored
   * kind only with nothing carved. Informational; their bytes are already in
   * `messages`.
   */
  unclassifiedCount: number;
  unclassifiedBytes: number;
}

export class AnalysisCancelledError extends Error {
  constructor() {
    super('Storage analysis was cancelled');
    this.name = 'AnalysisCancelledError';
  }
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

export const PAGE_LABELS = {
  freePages: 'Free pages',
  otherPages: 'Other SQLite pages',
  schema: 'Database schema',
  otherTables: 'Other tables',
  otherIndexes: 'Other indexes',
} as const;

/** Tables worth naming in the UI. Everything else is named by its table. */
const TABLE_LABELS: Record<string, string> = {
  ai_agent_messages: 'Agent messages',
  ai_agent_messages_fts: 'Message search index',
  ai_transcript_events: 'Transcript events (legacy)',
  ai_transcript_events_fts: 'Transcript search index (legacy)',
  document_history: 'Document history',
  ai_sessions: 'Sessions',
  ai_tool_call_file_edits: 'File edit records',
  session_files: 'Session file links',
  tracker_items: 'Tracker items',
  tracker_item_revisions: 'Tracker item revisions',
  tracker_body_cache: 'Tracker body cache',
  collab_document_replicas: 'Shared document copies',
  collab_document_replica_updates: 'Shared document updates',
  collab_document_outbox: 'Shared document outbox',
  collab_document_assets: 'Shared document assets',
  github_issues: 'GitHub issues',
  pull_requests: 'Pull requests',
  pull_request_files: 'Pull request files',
  queued_prompts: 'Queued prompts',
  tool_usage_counters: 'Tool usage counters',
};

export const MESSAGE_LABELS = {
  toolResults: 'Tool results',
  toolCalls: 'Tool calls',
  otherTool: 'Other tool activity',
  responses: 'Responses',
  prompts: 'Prompts',
  system: 'System context',
  other: 'Other',
  toolResultImages: 'Tool result images',
  promptImages: 'Prompt images',
  otherImages: 'Other images',
  searchText: 'Extracted search text',
} as const;

/**
 * Groups smaller than this share of the file fold into "Other tables" /
 * "Other indexes" so the list stays readable; the sum is unchanged.
 */
const MINOR_GROUP_FRACTION = 0.01;

/** FTS3/4/5 and R-tree shadow-table suffixes. */
const SHADOW_SUFFIXES = ['_data', '_idx', '_docsize', '_config', '_content', '_segments', '_segdir', '_stat', '_node', '_parent', '_rowid'];

function sortedDesc(map: Map<string, number>): LabeledBytes[] {
  return [...map.entries()]
    .filter(([, bytes]) => bytes > 0)
    .map(([label, bytes]) => ({ label, bytes }))
    .sort((a, b) => b.bytes - a.bytes || a.label.localeCompare(b.label));
}

function add(map: Map<string, number>, label: string, bytes: number): void {
  if (bytes === 0) return;
  map.set(label, (map.get(label) ?? 0) + bytes);
}

// ---------------------------------------------------------------------------
// Stage 1: pages
// ---------------------------------------------------------------------------

interface SchemaRow {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

type Owner = { kind: 'table' | 'index'; table: string } | { kind: 'schema' };

function buildOwnerResolver(schema: SchemaRow[]): (btree: string) => Owner {
  const byName = new Map(schema.map((r) => [r.name, r]));
  const virtualTables = schema
    .filter((r) => r.type === 'table' && /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(r.sql ?? ''))
    .map((r) => r.name);

  return (btree: string): Owner => {
    if (btree === 'sqlite_schema' || btree === 'sqlite_master') return { kind: 'schema' };
    const row = byName.get(btree);
    if (row?.type === 'index') return { kind: 'index', table: row.tbl_name };
    for (const vt of virtualTables) {
      if (btree.startsWith(`${vt}_`) && SHADOW_SUFFIXES.includes(btree.slice(vt.length))) {
        return { kind: 'table', table: vt };
      }
    }
    return { kind: 'table', table: row?.tbl_name ?? btree };
  };
}

function tableLabel(table: string): string {
  return TABLE_LABELS[table] ?? `Table ${table}`;
}

function indexLabel(table: string): string {
  const known = TABLE_LABELS[table];
  return known ? `${known} indexes` : `Indexes on ${table}`;
}

export interface PageAnalysisOptions {
  /** Report progress and poll for cancel every this many pages. Default 4096. */
  progressEveryPages?: number;
}

export function analyzePages(
  db: SqliteDatabaseHandle,
  sink: ProgressSink,
  opts: PageAnalysisOptions = {},
): PageAnalysis {
  const every = Math.max(1, opts.progressEveryPages ?? 4096);
  // Deferred BEGIN: the snapshot starts at the first read below and every
  // later read in this transaction sees the same database.
  db.exec('BEGIN');
  try {
    const schema = db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema').all() as SchemaRow[];
    const pageSize = Number(db.pragma('page_size', { simple: true }));
    const pageCount = Number(db.pragma('page_count', { simple: true }));
    const freelistCount = Number(db.pragma('freelist_count', { simple: true }));
    const databaseBytes = pageCount * pageSize;
    sink.set('pages', 0, pageCount);
    if (sink.cancelled()) throw new AnalysisCancelledError();

    let stmt;
    try {
      stmt = db.prepare('SELECT name FROM dbstat');
    } catch {
      return { databaseBytes, pageSize, pageCount, groups: [], groupsUnavailable: true };
    }

    const pagesByBtree = new Map<string, number>();
    let seen = 0;
    for (const row of stmt.iterate() as IterableIterator<{ name: string }>) {
      pagesByBtree.set(row.name, (pagesByBtree.get(row.name) ?? 0) + 1);
      seen++;
      if (seen % every === 0) {
        sink.set('pages', seen, pageCount);
        if (sink.cancelled()) throw new AnalysisCancelledError();
      }
    }
    sink.set('pages', seen, pageCount);

    const owner = buildOwnerResolver(schema);
    const tables = new Map<string, number>();
    const indexes = new Map<string, number>();
    let schemaBytes = 0;
    for (const [btree, pages] of pagesByBtree) {
      const o = owner(btree);
      const b = pages * pageSize;
      if (o.kind === 'schema') schemaBytes += b;
      else add(o.kind === 'index' ? indexes : tables, o.table, b);
    }

    const groups = new Map<string, number>();
    const minor = databaseBytes * MINOR_GROUP_FRACTION;
    for (const [table, b] of tables) add(groups, b >= minor ? tableLabel(table) : PAGE_LABELS.otherTables, b);
    for (const [table, b] of indexes) add(groups, b >= minor ? indexLabel(table) : PAGE_LABELS.otherIndexes, b);
    add(groups, PAGE_LABELS.schema, schemaBytes);
    add(groups, PAGE_LABELS.freePages, freelistCount * pageSize);
    const otherPages = pageCount - seen - freelistCount;
    if (otherPages < 0) {
      // Cannot happen on a consistent snapshot; refuse to report numbers that
      // do not add up rather than clamp them.
      throw new Error(`page accounting mismatch: ${seen} b-tree + ${freelistCount} free > ${pageCount} total`);
    }
    add(groups, PAGE_LABELS.otherPages, otherPages * pageSize);

    return { databaseBytes, pageSize, pageCount, groups: sortedDesc(groups) };
  } finally {
    db.exec('COMMIT');
  }
}

// ---------------------------------------------------------------------------
// Stage 2: messages
// ---------------------------------------------------------------------------

export interface MessageAnalysisOptions {
  /** Ids covered by one statement. Default 2000. */
  chunkIds?: number;
  /** Stop a statement early once this many content+metadata bytes were read. Default 64 MB. */
  chunkBytes?: number;
  /**
   * Rows larger than this are not fetched into JS; they are classified by
   * their stored kind alone and nothing is carved from them. Default 32 MB.
   */
  maxParseBytes?: number;
}

interface MessageRow {
  id: number;
  source: string;
  direction: string;
  hidden: number;
  message_kind: string | null;
  cb: number;
  mb: number;
  sb: number;
  content: string | null;
  metadata: string | null;
}

/**
 * One statement per id range. The sizes come from the record header. The
 * payload is projected once, and only for rows under the parse ceiling; the
 * size test is the whole CASE, so an oversized row is never materialized for
 * JS. Whether to parse is decided in JS (`needsParse`), where the probes are
 * plain substring searches on a string already in hand.
 */
function chunkSql(maxParseBytes: number): string {
  const fits = `octet_length(content) + coalesce(octet_length(metadata), 0) <= ${maxParseBytes}`;
  return `
    SELECT id, source, direction, hidden, message_kind,
           octet_length(content) AS cb,
           coalesce(octet_length(metadata), 0) AS mb,
           coalesce(octet_length(searchable_text), 0) AS sb,
           CASE WHEN ${fits} THEN content END AS content,
           CASE WHEN ${fits} THEN metadata END AS metadata
      FROM ai_agent_messages
     WHERE id > ? AND id <= ?
     ORDER BY id`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function tryParse(text: string): unknown {
  const c = text.charCodeAt(0);
  // Cheap reject for plain text; JSON payloads start with an object or array.
  if (c !== 0x7b && c !== 0x5b) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    // Malformed, or nested past what the parser accepts.
    return undefined;
  }
}

/**
 * May this text hold an inline image? A superset that `carveImages` then
 * verifies. Covers every stored shape: the `"image"` type tag (Anthropic
 * blocks, MCP `{type:'image', data, mimeType}`, the Read sidecar), media types
 * (`"image/png"`, which also catches typeless attachment records), data URLs,
 * codex `imageGeneration`, and any `base64` marker.
 */
function mayHoldImage(text: string): boolean {
  return text.includes('"image') || text.includes('image/') || text.includes('base64');
}

function hasPayload(v: unknown): boolean {
  if (v == null) return false;
  if (typeof v === 'string') return v.length > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return true;
}

type Category = Exclude<
  (typeof MESSAGE_LABELS)[keyof typeof MESSAGE_LABELS],
  'Tool result images' | 'Prompt images' | 'Other images' | 'Extracted search text'
>;

function categoryForKind(kind: string | null): Category {
  switch (kind) {
    case 'user': return MESSAGE_LABELS.prompts;
    case 'assistant': return MESSAGE_LABELS.responses;
    case 'system': return MESSAGE_LABELS.system;
    case 'tool': return MESSAGE_LABELS.otherTool;
    default: return MESSAGE_LABELS.other;
  }
}

/** Result-shaped slots: their presence marks a result row even when the body was emptied or tombstoned. */
const RESULT_SLOT_KINDS = new Set(['claudeToolResult', 'claudeToolUseResult', 'toolResultImage', 'nimbalystToolResult']);

/**
 * Tool call or tool result, decided by the row's structure first and only then
 * by whether a payload slot holds anything:
 *
 *   - a claude user message with a `tool_result` block, a `tool_use_result`
 *     sidecar, or `nimbalyst_tool_result` is a result even when retention
 *     tombstoned or emptied its body; a claude user message with blocks but no
 *     `tool_result` is an imported prompt;
 *   - `nimbalyst_tool_use` and a codex `item/started` / `item.started` are calls
 *     (an in-progress command can already carry an empty output field);
 *   - a codex `item/completed` / `item.completed` tool item is a result;
 *   - anything else is a result when a payload slot holds something.
 */
function classifyTool(parsed: unknown, source: string, direction: string): Category {
  if (!isPlainObject(parsed)) return MESSAGE_LABELS.otherTool;
  if (direction === 'input') return MESSAGE_LABELS.prompts;

  if (parsed.type === 'nimbalyst_tool_result') return MESSAGE_LABELS.toolResults;
  if (parsed.type === 'nimbalyst_tool_use') return MESSAGE_LABELS.toolCalls;
  if (parsed.method === 'item/started' || parsed.type === 'item.started') return MESSAGE_LABELS.toolCalls;
  if (parsed.method === 'item/completed' || parsed.type === 'item.completed') return MESSAGE_LABELS.toolResults;

  if (parsed.type === 'user' && isPlainObject(parsed.message) && Array.isArray(parsed.message.content)) {
    // A claude user message: any tool_result block makes it a result, whatever
    // that block holds; without one it is an imported prompt.
    const hasToolResult = parsed.message.content.some((b) => isPlainObject(b) && b.type === 'tool_result');
    return hasToolResult ? MESSAGE_LABELS.toolResults : MESSAGE_LABELS.prompts;
  }
  // Gemini stores each tool use as one `{name, args, result}` row. A write's
  // bulk is `args.content`, the body it was asked to write: the call's input,
  // so the row is a call even though it also carries a short result.
  if (isGeminiSource(source) && isPlainObject(parsed.args) && typeof parsed.args.content === 'string') {
    return MESSAGE_LABELS.toolCalls;
  }
  const slots = providerPayloadSlots(parsed, source);
  if (slots.some((s) => RESULT_SLOT_KINDS.has(s.kind))) return MESSAGE_LABELS.toolResults;
  const carriesOutput = slots.some((s) => s.kind !== 'claudeThinkingSignature' && hasPayload(s.value));
  return carriesOutput ? MESSAGE_LABELS.toolResults : MESSAGE_LABELS.toolCalls;
}

/** Same source test `providerPayloadSlots` uses for Gemini's tool rows. */
function isGeminiSource(source: string): boolean {
  return source.startsWith('antigravity-gemini-agent') || source.startsWith('gemini-antigravity');
}

/** Shortest string treated as an image payload; shorter ones are not worth verifying. */
const MIN_IMAGE_PAYLOAD = 128;
/**
 * Nodes the image walk visits per value. A pathological row (a huge flat
 * array, deep nesting) stops the walk here rather than stalling the run; what
 * was not walked is simply not carved, so the row's bytes stay in its category.
 */
const MAX_WALK_NODES = 200_000;

function isImageMediaType(v: unknown): boolean {
  return typeof v === 'string' && v.startsWith('image/');
}

/**
 * Inline image payloads in a parsed value, iteratively (no recursion, so depth
 * cannot overflow the stack) and within MAX_WALK_NODES:
 *
 *   - an image block in any stored shape: `{type:'image', data}` (MCP, with
 *     `mimeType`), `{type:'image', source:{data}}` (Anthropic),
 *     `{type:'image', file:{base64}}` (the claude Read sidecar);
 *   - a typeless record whose media type is `image/*` with a `data`/`base64`
 *     string (bare base64 attachment records);
 *   - a codex `imageGeneration` item's `result`;
 *   - any other `data:image/` string (thumbnails, data-URL file paths).
 */
function collectImagePayloads(root: unknown, out: string[]): void {
  const stack: unknown[] = [root];
  let visited = 0;
  while (stack.length > 0) {
    if (++visited > MAX_WALK_NODES) return;
    const value = stack.pop();
    if (typeof value === 'string') {
      if (value.startsWith('data:image/')) out.push(value);
      continue;
    }
    if (Array.isArray(value)) {
      // Push only what could hold a payload; a large array of numbers costs
      // one check per element, still bounded by MAX_WALK_NODES.
      for (let i = value.length - 1; i >= 0; i--) {
        const v = value[i];
        if (typeof v === 'string' || (v !== null && typeof v === 'object')) stack.push(v);
        else if (++visited > MAX_WALK_NODES) return;
      }
      continue;
    }
    if (!isPlainObject(value)) continue;

    let claimed: string | null = null;
    const mediaTyped = isImageMediaType(value.mimeType) || isImageMediaType(value.media_type)
      || isImageMediaType(value.mediaType) || isImageMediaType(value.mime);
    if (value.type === 'image' || mediaTyped) {
      if (typeof value.data === 'string') {
        out.push(value.data);
        claimed = 'data';
      } else if (typeof value.base64 === 'string') {
        out.push(value.base64);
        claimed = 'base64';
      } else if (isPlainObject(value.source) && typeof value.source.data === 'string') {
        out.push(value.source.data);
        claimed = 'source';
      } else if (isPlainObject(value.file) && typeof value.file.base64 === 'string') {
        out.push(value.file.base64);
        claimed = 'file';
      }
    } else if (value.type === 'imageGeneration' && typeof value.result === 'string') {
      out.push(value.result);
      claimed = 'result';
    }
    for (const key of Object.keys(value)) {
      if (key === claimed) continue;
      const v = value[key];
      if (typeof v === 'string' || (v !== null && typeof v === 'object')) stack.push(v);
    }
  }
}

/**
 * Bytes of `text` that are verified image payloads. Each payload claims one
 * verbatim, non-overlapping occurrence per time it appears in the parsed
 * value, longest first, so a data URL and the bare base64 inside it are never
 * both counted.
 */
function verifiedImageBytes(text: string, payloads: string[]): number {
  const wanted = new Map<string, number>();
  for (const p of payloads) {
    if (p.length < MIN_IMAGE_PAYLOAD || isTombstoned(p)) continue;
    wanted.set(p, (wanted.get(p) ?? 0) + 1);
  }
  if (wanted.size === 0) return 0;
  const claimed: Array<[number, number]> = [];
  const overlaps = (s: number, e: number) => claimed.some(([cs, ce]) => s < ce && cs < e);
  let total = 0;
  for (const [p, count] of [...wanted.entries()].sort((a, b) => b[0].length - a[0].length)) {
    let need = count;
    let from = 0;
    while (need > 0) {
      const at = text.indexOf(p, from);
      if (at < 0) break;
      const end = at + p.length;
      if (!overlaps(at, end)) {
        claimed.push([at, end]);
        total += Buffer.byteLength(p, 'utf8');
        need--;
        from = end;
      } else {
        from = at + 1;
      }
    }
  }
  return total;
}

/** Verified image bytes in one stored text column, parsing it only if not already parsed. */
function carveImages(text: string, parsed: unknown): number {
  const payloads: string[] = [];
  collectImagePayloads(parsed === undefined ? text : parsed, payloads);
  return verifiedImageBytes(text, payloads);
}

function imageLabelFor(category: Category): string {
  if (category === MESSAGE_LABELS.prompts) return MESSAGE_LABELS.promptImages;
  if (category === MESSAGE_LABELS.toolResults) return MESSAGE_LABELS.toolResultImages;
  return MESSAGE_LABELS.otherImages;
}

export interface ClassifiedRow {
  category: Category;
  /** Content+metadata bytes that remain in `category`. */
  bytes: number;
  imageLabel: string;
  imageBytes: number;
}

function classifyByStoredKind(kind: string | null, rowBytes: number): ClassifiedRow {
  const category = categoryForKind(kind);
  return { category, bytes: rowBytes, imageLabel: imageLabelFor(category), imageBytes: 0 };
}

/**
 * Classify one row. `content`/`metadata` are null when the row is over the
 * parse ceiling; it is then classified by its stored kind and nothing is
 * carved. Never throws: a row whose payload defeats the parser or the walk
 * falls back to its stored kind with nothing carved.
 */
export function classifyMessageRow(row: {
  source: string;
  direction: string;
  hidden: number;
  message_kind: string | null;
  cb: number;
  mb: number;
  content: string | null;
  metadata: string | null;
}): ClassifiedRow {
  const rowBytes = row.cb + row.mb;
  const kind = row.message_kind;
  const content = row.content;
  if (content === null) return classifyByStoredKind(kind, rowBytes);

  try {
    const contentMayHoldImage = mayHoldImage(content);
    const metadataMayHoldImage = row.metadata !== null && mayHoldImage(row.metadata);
    // Parse only when the stored kind is not decisive or an image may be inside.
    const needsParse = kind === null || kind === 'meta' || kind === 'tool' || contentMayHoldImage;
    const parsed = needsParse ? tryParse(content) : undefined;

    let category: Category;
    if (kind === null || kind === 'meta') {
      let metadata: Record<string, unknown> | null = null;
      if (row.metadata) {
        const m = tryParse(row.metadata);
        if (isPlainObject(m)) metadata = m;
      }
      const derived = extractSearchable({
        source: row.source,
        direction: row.direction === 'input' ? 'input' : 'output',
        content,
        metadata,
        hidden: row.hidden === 1,
      }).messageKind;
      category = derived === 'tool' ? classifyTool(parsed, row.source, row.direction) : categoryForKind(derived);
    } else if (kind === 'tool') {
      category = classifyTool(parsed, row.source, row.direction);
    } else {
      category = categoryForKind(kind);
    }

    let imageBytes = 0;
    if (contentMayHoldImage) imageBytes += carveImages(content, parsed);
    if (metadataMayHoldImage) imageBytes += carveImages(row.metadata!, tryParse(row.metadata!));
    imageBytes = Math.min(imageBytes, rowBytes);
    return { category, bytes: rowBytes - imageBytes, imageLabel: imageLabelFor(category), imageBytes };
  } catch {
    return classifyByStoredKind(kind, rowBytes);
  }
}

export function analyzeMessages(
  db: SqliteDatabaseHandle,
  sink: ProgressSink,
  opts: MessageAnalysisOptions = {},
): MessageAnalysis {
  const chunkIds = Math.max(1, Math.floor(opts.chunkIds ?? 2000));
  const chunkBytes = Math.max(1, opts.chunkBytes ?? 64 * 1024 * 1024);
  // Interpolated into SQL, so forced to a non-negative integer first.
  const maxParse = Math.max(0, Math.floor(Number(opts.maxParseBytes ?? 32 * 1024 * 1024)) || 0);

  const hasTable = db
    .prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'ai_agent_messages'`)
    .get();
  if (!hasTable) return { messages: [], messageCount: 0, unclassifiedCount: 0, unclassifiedBytes: 0 };

  // Two statements on purpose: SQLite answers a lone min() or max() of the
  // rowid from one end of the b-tree, but `SELECT min(id), max(id)` together
  // is a full scan.
  const lo = (db.prepare('SELECT min(id) AS v FROM ai_agent_messages').get() as { v: number | null }).v;
  const hi = (db.prepare('SELECT max(id) AS v FROM ai_agent_messages').get() as { v: number | null }).v;
  if (lo === null || hi === null) {
    sink.set('messages', 0, 0);
    return { messages: [], messageCount: 0, unclassifiedCount: 0, unclassifiedBytes: 0 };
  }
  const total = hi - lo + 1;
  const stmt = db.prepare(chunkSql(maxParse));

  const totals = new Map<string, number>();
  let count = 0;
  let unclassifiedCount = 0;
  let unclassifiedBytes = 0;
  let cursor = lo - 1;
  sink.set('messages', 0, total);

  while (cursor < hi) {
    const upper = Math.min(hi, cursor + chunkIds);
    let fetched = 0;
    let last = cursor;
    let cutShort = false;
    for (const row of stmt.iterate(cursor, upper) as IterableIterator<MessageRow>) {
      if (sink.cancelled()) throw new AnalysisCancelledError();
      const c = classifyMessageRow(row);
      add(totals, c.category, c.bytes);
      add(totals, c.imageLabel, c.imageBytes);
      add(totals, MESSAGE_LABELS.searchText, row.sb);
      if (row.content === null) {
        // `content` is NOT NULL, so null here means over the parse ceiling.
        unclassifiedCount++;
        unclassifiedBytes += row.cb + row.mb;
      }
      count++;
      last = row.id;
      fetched += row.cb + row.mb;
      if (fetched >= chunkBytes && last < upper) {
        // Leaving the loop returns the statement, which ends this read
        // transaction; the next statement resumes after `last`.
        cutShort = true;
        break;
      }
    }
    cursor = cutShort ? last : upper;
    sink.set('messages', cursor - lo + 1, total);
    if (sink.cancelled()) throw new AnalysisCancelledError();
  }

  return { messages: sortedDesc(totals), messageCount: count, unclassifiedCount, unclassifiedBytes };
}
