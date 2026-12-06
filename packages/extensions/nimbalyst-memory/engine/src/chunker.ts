/**
 * Heading-aware markdown chunker.
 *
 * Splits a markdown document into ~minTokens..maxTokens chunks that never cross
 * a heading boundary, each carrying its full heading breadcrumb (`headingPath`)
 * so a hit can later expand to its whole section. Frontmatter is stripped and
 * fenced code blocks are treated atomically (their `#` lines are not headings,
 * and they are never split mid-fence).
 */
import { sha256 } from './hash.js';
import type { Chunk } from './types.js';

const CHARS_PER_TOKEN = 4;
const DEFAULT_MIN_TOKENS = 200;
const DEFAULT_MAX_TOKENS = 500;
/**
 * A piece of a section shorter than this is folded into its neighbour instead
 * of becoming its own chunk. Tiny fragments (`static vis`) embed close to the
 * document title and outranked real content on short queries (#1977).
 */
const MIN_PIECE_TOKENS = 50;

/** Rough token estimate (no tokenizer dependency): ~4 chars per token. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export interface ChunkOptions {
  minTokens?: number;
  maxTokens?: number;
  /**
   * Reproduce the boundaries the chunker produced before #1977 (fill-to-max
   * splits, no folding of small pieces). The indexer uses this ONLY to
   * recognise a source stored with those boundaries whose content has not
   * changed, so it can keep them instead of paying to re-embed it.
   */
  legacyBoundaries?: boolean;
}

interface Section {
  headingPath: string[];
  /** Body lines including the heading line itself (if any). */
  lines: string[];
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE_RE = /^\s*(```+|~~~+)/;

/** Strip a leading YAML frontmatter block (`--- ... ---`). */
export function stripFrontmatter(text: string): string {
  if (!text.startsWith('---')) return text;
  const lines = text.split('\n');
  if (lines[0].trim() !== '---') return text;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      return lines.slice(i + 1).join('\n');
    }
  }
  return text;
}

/** Break a document into sections keyed by heading breadcrumb. */
function toSections(body: string): Section[] {
  const lines = body.split('\n');
  const sections: Section[] = [];
  const stack: { level: number; title: string }[] = [];
  let current: Section = { headingPath: [], lines: [] };
  let inFence = false;

  const pushCurrent = () => {
    if (current.lines.some((l) => l.trim().length > 0)) sections.push(current);
  };

  for (const line of lines) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      current.lines.push(line);
      continue;
    }
    const m = !inFence ? HEADING_RE.exec(line) : null;
    if (m) {
      pushCurrent();
      const level = m[1].length;
      const title = m[2].trim();
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      stack.push({ level, title });
      current = { headingPath: stack.map((s) => s.title), lines: [line] };
    } else {
      current.lines.push(line);
    }
  }
  pushCurrent();
  return sections;
}

/** Split section body into blocks (paragraphs + atomic fenced code blocks). */
function toBlocks(lines: string[]): string[] {
  const blocks: string[] = [];
  let buf: string[] = [];
  let inFence = false;
  const flush = () => {
    const text = buf.join('\n').trim();
    if (text) blocks.push(text);
    buf = [];
  };
  for (const line of lines) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      buf.push(line);
      continue;
    }
    if (!inFence && line.trim() === '') {
      flush();
    } else {
      buf.push(line);
    }
  }
  flush();
  return blocks;
}

/**
 * Hard-split an oversized single block on word boundaries into pieces of
 * roughly EQUAL size. Filling each piece to the maximum left a remainder of a
 * few characters whenever a block was just over the limit (#1977).
 */
function splitOversized(block: string, maxTokens: number, legacy = false): string[] {
  const maxChars = maxTokens * CHARS_PER_TOKEN;
  if (block.length <= maxChars) return [block];
  const pieces = Math.ceil(block.length / maxChars);
  const targetChars = legacy ? maxChars : Math.ceil(block.length / pieces);
  const words = block.split(/(\s+)/);
  // Raw (untrimmed) pieces so a remainder can be re-joined with the
  // whitespace that originally separated it.
  const raw: string[] = [];
  let buf = '';
  for (const w of words) {
    if (buf.length + w.length > targetChars && buf.trim()) {
      raw.push(buf);
      buf = '';
    }
    buf += w;
  }
  if (buf.trim()) {
    // Rounding to whole words can still strand the last word or two; glue a
    // short remainder back onto the previous piece rather than emit `vis`.
    if (!legacy && raw.length && estimateTokens(buf.trim()) < MIN_PIECE_TOKENS) {
      raw[raw.length - 1] += buf;
    } else {
      raw.push(buf);
    }
  }
  return raw.map((r) => r.trim()).filter(Boolean);
}

/**
 * Fold any piece under MIN_PIECE_TOKENS into its previous piece (or the next
 * one when it leads the section). Only pieces of ONE section are folded, so a
 * chunk never crosses a heading; a section that is short as a whole stays one
 * short chunk. A folded chunk can exceed maxTokens by under MIN_PIECE_TOKENS.
 */
function foldSmallPieces(pieces: string[]): string[] {
  if (pieces.length < 2) return pieces;
  const out: string[] = [];
  let carry = '';
  for (const piece of pieces) {
    const text = carry ? `${carry}\n\n${piece}` : piece;
    carry = '';
    if (estimateTokens(text) < MIN_PIECE_TOKENS) {
      carry = text;
    } else {
      out.push(text);
    }
  }
  if (carry) {
    if (out.length) out[out.length - 1] = `${out[out.length - 1]}\n\n${carry}`;
    else out.push(carry);
  }
  return out;
}

/**
 * Fold chunks under MIN_PIECE_TOKENS into a neighbour from the same section
 * (consecutive chunks with the same heading breadcrumb), renumbering ids and
 * ordinals. `dominant[i]` is the id of the longest input chunk that went into
 * output chunk `i`, so a caller can reuse that chunk's stored vector instead
 * of embedding the merged text. A section with one chunk is never touched, so
 * a short standalone document stays as it is.
 */
export function foldSmallChunks(chunks: Chunk[]): { chunks: Chunk[]; dominant: string[] } {
  const groups: Chunk[][] = [];
  for (const c of chunks) {
    const last = groups[groups.length - 1];
    if (last && last[0].headingPath.join('\u0000') === c.headingPath.join('\u0000')) last.push(c);
    else groups.push([c]);
  }
  const merged: Chunk[][] = [];
  for (const group of groups) {
    if (group.length < 2) {
      merged.push(group);
      continue;
    }
    const out: Chunk[][] = [];
    let carry: Chunk[] = [];
    for (const c of group) {
      const parts = [...carry, c];
      carry = [];
      if (estimateTokens(parts.map((p) => p.text).join('\n\n')) < MIN_PIECE_TOKENS) carry = parts;
      else out.push(parts);
    }
    if (carry.length) {
      if (out.length) out[out.length - 1].push(...carry);
      else out.push(carry);
    }
    merged.push(...out);
  }
  const dominant: string[] = [];
  const result = merged.map((parts, ordinal) => {
    const longest = parts.reduce((a, b) => (b.text.length > a.text.length ? b : a));
    dominant.push(longest.id);
    const text = parts.map((p) => p.text).join('\n\n');
    const first = parts[0];
    return {
      ...first,
      id: `${first.sourcePath}#${ordinal}`,
      ordinal,
      text,
      contentHash: sha256(text),
    };
  });
  return { chunks: result, dominant };
}

/**
 * Chunk a markdown document. Returns chunks in document order with stable
 * per-file ordinals. `sourcePath`/`sourceClass` are attached verbatim.
 */
export function chunkMarkdown(
  sourcePath: string,
  sourceClass: string,
  raw: string,
  opts: ChunkOptions = {},
  ref?: { refType?: string; refId?: string }
): Chunk[] {
  const refType = ref?.refType ?? 'doc-file';
  const refId = ref?.refId ?? sourcePath;
  const minTokens = opts.minTokens ?? DEFAULT_MIN_TOKENS;
  const maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
  const legacy = opts.legacyBoundaries === true;
  const body = stripFrontmatter(raw);
  const sections = toSections(body);

  const texts: { headingPath: string[]; text: string }[] = [];
  for (const section of sections) {
    const rawBlocks = toBlocks(section.lines);
    const blocks = rawBlocks.flatMap((b) => splitOversized(b, maxTokens, legacy));
    const pieces: string[] = [];
    let buf: string[] = [];
    let bufTokens = 0;
    const flush = () => {
      const text = buf.join('\n\n').trim();
      if (text) pieces.push(text);
      buf = [];
      bufTokens = 0;
    };
    for (const block of blocks) {
      const t = estimateTokens(block);
      if (bufTokens > 0 && bufTokens + t > maxTokens) flush();
      buf.push(block);
      bufTokens += t;
      // Once we comfortably exceed the minimum, close the chunk so sections
      // pack into even ~min..max slices rather than one big tail chunk.
      if (bufTokens >= minTokens) flush();
    }
    flush();
    for (const text of legacy ? pieces : foldSmallPieces(pieces)) {
      texts.push({ headingPath: section.headingPath, text });
    }
  }

  return texts.map((c, ordinal) => ({
    id: `${sourcePath}#${ordinal}`,
    sourcePath,
    sourceClass,
    headingPath: c.headingPath,
    text: c.text,
    contentHash: sha256(c.text),
    ordinal,
    refType,
    refId,
  }));
}
