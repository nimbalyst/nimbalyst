/**
 * Escape currency-pattern dollar signs in markdown source so they are not
 * misinterpreted as inline-math delimiters by remark-math when the transcript
 * is rendered.
 *
 * Greg s lexical-editor fix (baf60b4e9 / PR #449) tightened the editor s own
 * inline-math regex to pandoc rules: opening `$` must not be followed by
 * whitespace, closing `$` must not be preceded by whitespace and must not be
 * followed by a digit. That fix lives in
 * `packages/extensions/math/src/lexical/MathTransformers.ts` and only covers
 * the Lexical editor used for opened markdown files.
 *
 * The agent-transcript path that renders Claude/Codex output is separate. It
 * uses `remarkMath` + `rehypeKatex` (mounted by `TranscriptMathHost`), and
 * `remark-math` 6 does not implement the pandoc closing-followed-by-digit
 * rule, so text like `$7M in SaaS ARR ... $40M in ARR` is still collapsed as
 * KaTeX in the transcript. See nimbalyst/nimbalyst#462.
 *
 * The rule applied here is pandoc's (#1385): a single-dollar span is inline
 * math only when the opening `$` is followed by a non-space and the closing
 * `$` is preceded by a non-space and not followed by a digit. Spans are paired
 * the way remark-math pairs them, anywhere within one paragraph and across
 * soft line breaks, and a span that fails the rule gets its opening `$`
 * escaped to `\$`. The scan then resumes after that `$`, so the old closing
 * `$` may open the next span, as it would for the parser.
 *
 * So `costs $5 and $10`, `$5-$10`, `$HOME and $PATH`, and amounts on separate
 * lines of one paragraph render as text, while `$x^2$`, `$a+b$ and $c$`,
 * `$n$th`, and `$$...$$` (never touched) still render as math. An earlier
 * version escaped only pairs whose closing `$` was followed by a digit on at
 * most one soft break, which missed every other shape remark-math pairs.
 *
 * Cases preserved:
 *   - already-escaped currency `\$5 to \$10` (a backslash escape is skipped)
 *   - a lone unpaired `$` (remark-math renders it as text anyway)
 *   - dollars in different paragraphs (remark-math never pairs across them)
 *
 * Code is exempt (nimbalyst/nimbalyst#1373). A backslash is not an escape
 * character inside `code` / `inlineCode`, so escaping there is not invisible
 * the way it is in prose: `awk '{print $1, $2}'` renders — and copies — as
 * `awk '{print \$1, \$2}'`, and the copied command no longer runs.
 *
 * The exempt regions come from a real parse rather than a line scan, because a
 * scan cannot see fences inside blockquotes or list items, nested fences, or
 * inline spans. The escape still happens on the *source*, before the document
 * is parsed for rendering, so markdown that crosses a currency span survives:
 * `from $7M to **$40M**` stays bold, which reverting `inlineMath` nodes after
 * the fact would not preserve.
 */
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { Root, RootContent } from 'mdast';

/** Backtick/tilde fence or span, or an indented code line. */
const MAY_CONTAIN_CODE_RE = /[`~]|^(?: {4}|\t)/m;

const codeScanProcessor = unified().use(remarkParse).use(remarkGfm);

/** A blank (or whitespace-only) line starts at `index`: a paragraph boundary. */
function isBlankLineAt(text: string, index: number): boolean {
  if (text[index] !== '\n') return false;
  for (let k = index + 1; k < text.length; k++) {
    const ch = text[k];
    if (ch === '\n') return true;
    if (ch !== ' ' && ch !== '\t') return false;
  }
  return false;
}

/**
 * Index of the next `$` run of exactly `length`, as remark-math pairs them:
 * anywhere later in the same paragraph, with no backslash escapes inside the
 * span. -1 when the paragraph ends first.
 */
function findClosingRun(text: string, from: number, length: number): number {
  let k = from;
  while (k < text.length) {
    if (isBlankLineAt(text, k)) return -1;
    if (text[k] !== '$') {
      k++;
      continue;
    }
    let end = k;
    while (end < text.length && text[end] === '$') end++;
    if (end - k === length) return k;
    k = end;
  }
  return -1;
}

const WHITESPACE_RE = /\s/;
const DIGIT_RE = /\d/;

/** Pandoc's inline-math rule for a single-dollar span `$content$`. */
function isPandocInlineMath(text: string, contentStart: number, closeIndex: number): boolean {
  const after = text[closeIndex + 1] ?? '';
  return (
    !WHITESPACE_RE.test(text[contentStart] ?? ' ') &&
    !WHITESPACE_RE.test(text[closeIndex - 1] ?? ' ') &&
    !DIGIT_RE.test(after)
  );
}

/**
 * Walk the text pairing `$` runs the way remark-math does. A single-dollar
 * span that fails the pandoc rule gets its opening `$` escaped, and the scan
 * resumes right after it, so its closing `$` can open the next span exactly as
 * it would for the parser once the opener is gone (`$5 and $x$` keeps `x`).
 */
function escapeSegment(segment: string): string {
  let out = '';
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i];
    if (ch === '\\') {
      out += segment.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch !== '$') {
      out += ch;
      i++;
      continue;
    }
    let runEnd = i;
    while (runEnd < segment.length && segment[runEnd] === '$') runEnd++;
    const length = runEnd - i;
    const close = findClosingRun(segment, runEnd, length);
    if (close < 0) {
      out += segment.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    // `$$` spans are display math to remark-math and are left alone, as is a
    // single-dollar span that reads as math.
    if (length !== 1 || isPandocInlineMath(segment, runEnd, close)) {
      out += segment.slice(i, close + length);
      i = close + length;
      continue;
    }
    out += '\\$';
    i = runEnd;
  }
  return out;
}

/** Source offsets of every `code` / `inlineCode` node, in document order. */
function collectCodeRanges(source: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const walk = (node: Root | RootContent): void => {
    if ((node.type === 'code' || node.type === 'inlineCode') && node.position) {
      const { start, end } = node.position;
      if (start.offset !== undefined && end.offset !== undefined) {
        ranges.push([start.offset, end.offset]);
      }
      return;
    }
    if ('children' in node && Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child as RootContent);
      }
    }
  };
  walk(codeScanProcessor.parse(source));
  return ranges.sort((a, b) => a[0] - b[0]);
}

export function escapeCurrencyDollars(source: string): string {
  if (!source) {
    return source;
  }

  // Nothing to escape: skip the parse entirely. This is the common case, so
  // the code-range scan never runs for the vast majority of transcript text.
  const first = source.indexOf('$');
  if (first < 0 || first === source.lastIndexOf('$')) {
    return source;
  }
  if (escapeSegment(source) === source) {
    return source;
  }

  // No construct that could produce a code node: the whole source is fair game.
  if (!MAY_CONTAIN_CODE_RE.test(source)) {
    return escapeSegment(source);
  }

  let result = '';
  let cursor = 0;
  for (const [start, end] of collectCodeRanges(source)) {
    if (start < cursor) {
      continue;
    }
    result += escapeSegment(source.slice(cursor, start)) + source.slice(start, end);
    cursor = end;
  }
  return result + escapeSegment(source.slice(cursor));
}
