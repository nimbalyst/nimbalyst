/**
 * Frontmatter utilities for managing metadata in Lexical documents.
 * Provides functions to parse and serialize frontmatter while storing it
 * in the Lexical root node's NodeState.
 *
 * Uses jxson/front-matter for browser-compatible YAML parsing.
 */

import frontMatter from 'front-matter';
import * as yaml from 'js-yaml';
import { $getRoot, $getState, $setState, createState } from 'lexical';
import {
  applyFrontmatterOps,
  FrontmatterWriteError,
  type FrontmatterOp,
} from '../../plugins/TrackerPlugin/documentHeader/frontmatterSource';

export interface FrontmatterData {
  [key: string]: any;
}

/**
 * Create a state configuration for frontmatter storage.
 * This properly integrates with Lexical's state management system.
 */
const frontmatterState = createState('frontmatter', {
  parse: (value: unknown): FrontmatterData | null => {
    if (value === null || value === undefined) {
      return null;
    }
    if (typeof value === 'object' && !Array.isArray(value)) {
      return value as FrontmatterData;
    }
    return null;
  }
});

/**
 * The frontmatter text exactly as it was loaded, plus a per-key snapshot of
 * what it parsed to. Save writes `block` back byte for byte when no field
 * changed, and otherwise rewrites only the changed keys' lines (#1971).
 */
export interface FrontmatterSource {
  /** Opening delimiter through the closing delimiter's line ending. */
  block: string;
  /** Blank lines between the block and the body. */
  separator: string;
  /** Canonical JSON of each top-level key as parsed at load. */
  snapshot: Record<string, string>;
}

const frontmatterSourceState = createState('frontmatterSource', {
  parse: (value: unknown): FrontmatterSource | null => {
    if (
      value &&
      typeof value === 'object' &&
      typeof (value as FrontmatterSource).block === 'string' &&
      typeof (value as FrontmatterSource).separator === 'string' &&
      (value as FrontmatterSource).snapshot &&
      typeof (value as FrontmatterSource).snapshot === 'object'
    ) {
      return value as FrontmatterSource;
    }
    return null;
  }
});

export function $setFrontmatterSource(source: FrontmatterSource | null): void {
  $setState($getRoot(), frontmatterSourceState, source);
}

export function $getFrontmatterSource(): FrontmatterSource | null {
  return $getState($getRoot(), frontmatterSourceState);
}

/**
 * Builds the load-time source record for `markdown`, or null when it has no
 * closed frontmatter block.
 */
export function createFrontmatterSource(
  markdown: string,
  data: FrontmatterData | null
): FrontmatterSource | null {
  const split = splitFrontmatterBlock(markdown);
  if (!split) return null;
  return { block: split.block, separator: split.separator, snapshot: snapshotFrontmatter(data) };
}

/**
 * Whether the file as loaded used CRLF for every line break. Import
 * normalises to LF for Lexical, and the export stays LF for diffs, copy and
 * agent reads; only the disk save puts CRLF back (#1971).
 */
const loadedLineEndingState = createState('loadedLineEnding', {
  parse: (value: unknown): 'crlf' | null => (value === 'crlf' ? 'crlf' : null),
});

/** True when the text has at least one line break and every one is CRLF. */
export function usesCrlfUniformly(text: string): boolean {
  return text.includes('\r\n') && !/(^|[^\r])\n/.test(text) && !/\r(?!\n)/.test(text);
}

export function $setLoadedLineEnding(markdown: string): void {
  $setState($getRoot(), loadedLineEndingState, usesCrlfUniformly(markdown) ? 'crlf' : null);
}

/**
 * Disk-save step: a file loaded with CRLF throughout is written with CRLF
 * throughout. LF and mixed-ending files are returned unchanged.
 */
export function $restoreLoadedLineEndings(markdown: string): string {
  if ($getState($getRoot(), loadedLineEndingState) !== 'crlf') return markdown;
  return markdown.replace(/\r?\n/g, '\r\n');
}

/**
 * Stores frontmatter data in the root node's NodeState.
 * This data will be preserved during editor operations, collaboration, and reconciliation.
 */
export function $setFrontmatter(data: FrontmatterData | null): void {
  const root = $getRoot();
  $setState(root, frontmatterState, data);
}

/**
 * Retrieves frontmatter data from the root node's NodeState.
 * Returns null if no frontmatter is stored.
 */
export function $getFrontmatter(): FrontmatterData | null {
  const root = $getRoot();
  return $getState(root, frontmatterState);
}

/**
 * Parses markdown content with optional frontmatter.
 * Returns the content without frontmatter and the parsed frontmatter data.
 */
export function parseFrontmatter(markdown: string): {
  content: string;
  data: FrontmatterData | null;
  orig?: string;
} {
  try {
    const parsed = frontMatter(markdown);

    // Check if frontmatter actually exists
    const hasFrontmatter = parsed.frontmatter &&
      typeof parsed.frontmatter === 'string' &&
      parsed.frontmatter.trim().length > 0;

    return {
      content: parsed.body,
      data: hasFrontmatter && parsed.attributes && Object.keys(parsed.attributes).length > 0
        ? parsed.attributes
        : null,
      orig: markdown,
    };
  } catch (error) {
    // If frontmatter parsing fails, try to extract what we can manually
    if (markdown.startsWith('---\n')) {
      const endIndex = markdown.indexOf('\n---\n', 4);
      if (endIndex !== -1) {
        const frontmatterText = markdown.substring(4, endIndex);
        const content = markdown.substring(endIndex + 5);

        // Try to parse line-by-line and extract what we can
        const data: FrontmatterData = {};
        const lines = frontmatterText.split('\n');

        for (const line of lines) {
          // Simple key: value parsing that's more forgiving
          const colonIndex = line.indexOf(':');
          if (colonIndex > 0) {
            const key = line.substring(0, colonIndex).trim();
            const valueStr = line.substring(colonIndex + 1).trim();

            if (key && !key.includes(' ')) { // Simple keys only
              // Try to parse the value
              let value: any = valueStr;

              // Remove quotes if present
              if ((valueStr.startsWith('"') && valueStr.endsWith('"')) ||
                  (valueStr.startsWith("'") && valueStr.endsWith("'"))) {
                value = valueStr.slice(1, -1);
              } else if (valueStr === 'true') {
                value = true;
              } else if (valueStr === 'false') {
                value = false;
              } else if (valueStr === 'null' || valueStr === '') {
                value = null;
              } else if (/^-?\d+$/.test(valueStr)) {
                value = parseInt(valueStr, 10);
              } else if (/^-?\d+\.\d+$/.test(valueStr)) {
                value = parseFloat(valueStr);
              }

              data[key] = value;
            }
          }
        }

        console.warn('Partially parsed malformed frontmatter:', error, 'Extracted:', data);
        return {
          content,
          data: Object.keys(data).length > 0 ? data : null,
          orig: markdown,
        };
      }
    }

    // If we can't find frontmatter boundaries, treat entire content as body
    console.warn('No frontmatter boundaries found, treating entire content as body:', error);
    return {
      content: markdown,
      data: null,
    };
  }
}

/**
 * Serializes content with optional frontmatter.
 * If frontmatter data is provided, it will be added to the beginning of the content.
 *
 * When `source` (the frontmatter as loaded) is given, the loaded text is kept:
 * byte for byte when no key changed, otherwise only changed keys' lines are
 * rewritten (#1971).
 */
export function serializeWithFrontmatter(
  content: string,
  data: FrontmatterData | null,
  source?: FrontmatterSource | null
): string {
  if (source) {
    const block = patchFrontmatterBlock(source.block, source.snapshot, data ?? {});
    if (block !== null) {
      if (block === '') {
        return content;
      }
      if (content.length === 0) {
        return block;
      }
      const needsLineBreak = !/\n$/.test(block);
      const eol = detectEol(block);
      const gap = content.startsWith('\n') ? '' : source.separator;
      return `${block}${needsLineBreak ? eol : ''}${gap}${content}`;
    }
  }

  if (!data || Object.keys(data).length === 0) {
    return content;
  }

  try {
    const yamlStr = dumpYaml(data);

    // Ensure proper formatting with --- markers
    // Remove trailing newline from yaml.dump since it adds one
    const trimmedYaml = yamlStr.trimEnd();

    // Only add a newline at the start of content if it doesn't already have one
    const contentPrefix = content.startsWith('\n') ? '' : '\n';

    return `---\n${trimmedYaml}\n---${contentPrefix}${content}`;
  } catch (error) {
    console.warn('Failed to serialize frontmatter:', error);
    return content;
  }
}

function dumpYaml(data: FrontmatterData): string {
  // Use js-yaml for proper YAML serialization
  return yaml.dump(data, {
    lineWidth: -1, // Don't wrap lines
    sortKeys: false, // Preserve key order
    quotingType: '"', // Use double quotes when needed
    forceQuotes: false, // Only quote when necessary
  });
}

function detectEol(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

/** Key-order-independent JSON for comparing a value with its load-time parse. */
function canonicalJson(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : normalize(x)));
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v as object).sort()) {
        const inner = (v as Record<string, unknown>)[key];
        if (inner !== undefined) out[key] = normalize(inner);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(normalize(value)) ?? 'null';
}

export function snapshotFrontmatter(data: FrontmatterData | null): Record<string, string> {
  const snapshot: Record<string, string> = {};
  if (!data) return snapshot;
  for (const key of Object.keys(data)) {
    if (data[key] !== undefined) snapshot[key] = canonicalJson(data[key]);
  }
  return snapshot;
}

const OPEN_DELIMITER = /^\ufeff?(---|= yaml =)[ \t]*$/;
const CLOSE_DELIMITER = /^(---|\.\.\.|= yaml =)[ \t]*$/;

/**
 * Splits a markdown string into its frontmatter block (opening delimiter
 * through the closing delimiter's line ending, verbatim), the blank lines
 * after it, and the body. Returns null when there is no closed block.
 */
export function splitFrontmatterBlock(markdown: string): {
  block: string;
  separator: string;
  body: string;
} | null {
  const firstBreak = markdown.indexOf('\n');
  if (firstBreak === -1) return null;
  const openLine = markdown.slice(0, firstBreak).replace(/\r$/, '');
  const open = OPEN_DELIMITER.exec(openLine);
  if (!open) return null;

  let pos = firstBreak + 1;
  while (pos <= markdown.length) {
    const next = markdown.indexOf('\n', pos);
    const lineEnd = next === -1 ? markdown.length : next;
    const line = markdown.slice(pos, lineEnd).replace(/\r$/, '');
    const close = CLOSE_DELIMITER.exec(line);
    if (close && (close[1] === '...' || close[1] === open[1])) {
      const blockEnd = next === -1 ? markdown.length : next + 1;
      const block = markdown.slice(0, blockEnd);
      const rest = markdown.slice(blockEnd);
      const separator = /^(?:\r?\n)*/.exec(rest)?.[0] ?? '';
      return { block, separator, body: rest.slice(separator.length) };
    }
    if (next === -1) break;
    pos = next + 1;
  }
  return null;
}

/**
 * Rewrites a frontmatter block so that only keys whose values differ from
 * `snapshot` change: an edited key's value is replaced, a removed key's lines
 * are deleted, a new key is appended, and every other byte is kept, including
 * line endings and comments. The splicing is done by the tracker's
 * source-preserving writer (#1552).
 *
 * Returns the block unchanged when nothing differs, '' when every key was
 * removed and nothing else is left, and null when the block cannot be edited
 * in place (unparsable, anchors, `...` closer); the caller then re-serializes.
 */
export function patchFrontmatterBlock(
  block: string,
  snapshot: Record<string, string>,
  data: FrontmatterData
): string | null {
  const current = snapshotFrontmatter(data);
  const ops: FrontmatterOp[] = [];
  for (const key of Object.keys(current)) {
    if (snapshot[key] !== current[key]) ops.push({ kind: 'set', key, value: data[key] });
  }
  for (const key of Object.keys(snapshot)) {
    if (!(key in current)) ops.push({ kind: 'delete', key });
  }
  if (ops.length === 0) {
    return block;
  }

  let patched: string;
  try {
    patched = applyFrontmatterOps(block, ops);
  } catch (error) {
    if (error instanceof FrontmatterWriteError) {
      // console.warn('[FrontmatterUtils] cannot patch frontmatter in place; re-serializing:', error.message);
      return null;
    }
    throw error;
  }

  if (Object.keys(current).length === 0 && /^---\r?\n(?:\s*\r?\n)*---(?:\r?\n)?$/.test(patched)) {
    return '';
  }
  return patched;
}

/**
 * Builds the text replacement an agent frontmatter update applies to a file:
 * the existing block (or the whole file when there is none) and its
 * replacement, which keeps every untouched line byte for byte (#1971).
 */
export function buildFrontmatterReplacement(
  markdown: string,
  data: FrontmatterData
): { oldText: string; newText: string } {
  const split = splitFrontmatterBlock(markdown);
  if (split) {
    const parsed = parseFrontmatter(markdown);
    const patched = patchFrontmatterBlock(split.block, snapshotFrontmatter(parsed.data), data);
    if (patched !== null) {
      return { oldText: split.block, newText: patched };
    }
    const eol = detectEol(split.block);
    const dumped = dumpYaml(data).trimEnd().split('\n').join(eol);
    const trailing = /\n$/.test(split.block) ? eol : '';
    return { oldText: split.block, newText: `---${eol}${dumped}${eol}---${trailing}` };
  }
  const eol = detectEol(markdown);
  const dumped = dumpYaml(data).trimEnd().split('\n').join(eol);
  return { oldText: markdown, newText: `---${eol}${dumped}${eol}---${eol}${eol}${markdown}` };
}

/**
 * Checks if a markdown string contains frontmatter.
 */
export function hasFrontmatter(markdown: string): boolean {
  return /^---\s*\n/.test(markdown);
}

/**
 * Validates frontmatter data structure.
 */
export function isValidFrontmatter(data: any): data is FrontmatterData {
  return (
    data !== null &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    // Ensure it's a plain object
    Object.getPrototypeOf(data) === Object.prototype
  );
}