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
 * `$` is preceded by a non-space and not followed by a digit.
 *
 * Spans are paired only within one line and one table cell (an unescaped `|`
 * ends a cell), and every single `$` that is not part of a span satisfying the
 * rule is escaped to `\$`. The parser is then left with no unpaired dollar,
 * so it cannot pair across list items, table cells, blank lines (LF or CRLF)
 * or any other block boundary, whatever the block structure is. Runs of two or
 * more dollars (display math) are left alone; they never pair with a single.
 *
 * Costs, accepted on purpose: inline math whose span crosses a line break, or
 * contains a `|` (such as `$|x|$`), renders as text. An earlier version paired
 * across lines the way it guessed the parser would and missed list items,
 * table cells and CRLF blank lines (review of #1385).
 *
 * The scan is linear: each opener's partner is the next run of the same
 * length, precomputed in one pass.
 *
 * Cases preserved:
 *   - `$x^2$`, `$a+b$ and $c$`, `$n$th`, and `$$...$$`
 *   - already-escaped currency `\$5 to \$10` (a backslash escape is skipped)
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

const WHITESPACE_RE = /\s/;
const DIGIT_RE = /\d/;

interface DollarRun {
  start: number;
  length: number;
}

/**
 * Escape the dollars of one cell of one line. A single-dollar span is kept
 * only when it satisfies the pandoc rule; every other single `$` is escaped,
 * so the parser is left with nothing else to pair. Runs of two or more are
 * display-math delimiters: a same-length pair keeps its content untouched,
 * an unpaired run is left alone (it can never pair with a single `$`).
 *
 * Pairing follows the parser: an opener closes at the next run of the same
 * length. `nextSameLength` is precomputed, so the scan is linear.
 */
function escapeCell(cell: string): string {
  const runs: DollarRun[] = [];
  for (let i = 0; i < cell.length; i++) {
    if (cell[i] === '\\') {
      i++;
      continue;
    }
    if (cell[i] !== '$') continue;
    let end = i;
    while (end < cell.length && cell[end] === '$') end++;
    runs.push({ start: i, length: end - i });
    i = end - 1;
  }
  if (runs.length === 0) return cell;

  const nextSameLength = new Array<number>(runs.length).fill(-1);
  const lastSeen = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    nextSameLength[i] = lastSeen.get(runs[i].length) ?? -1;
    lastSeen.set(runs[i].length, i);
  }

  const escapeAt = new Set<number>();
  let i = 0;
  while (i < runs.length) {
    const run = runs[i];
    const k = nextSameLength[i];
    if (run.length !== 1) {
      i = k >= 0 ? k + 1 : i + 1;
      continue;
    }
    if (k >= 0) {
      const close = runs[k].start;
      const isMath =
        !WHITESPACE_RE.test(cell[run.start + 1] ?? ' ') &&
        !WHITESPACE_RE.test(cell[close - 1] ?? ' ') &&
        !DIGIT_RE.test(cell[close + 1] ?? '');
      if (isMath) {
        i = k + 1;
        continue;
      }
    }
    escapeAt.add(run.start);
    i++;
  }
  if (escapeAt.size === 0) return cell;
  let out = '';
  let last = 0;
  for (const at of [...escapeAt].sort((x, y) => x - y)) {
    out += cell.slice(last, at) + '\\';
    last = at;
  }
  return out + cell.slice(last);
}

/** Split a line at unescaped `|`, the table-cell boundary the parser uses. */
function escapeLine(line: string): string {
  if (!line.includes('$')) return line;
  let out = '';
  let cellStart = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') {
      i++;
      continue;
    }
    if (line[i] === '|') {
      out += escapeCell(line.slice(cellStart, i)) + '|';
      cellStart = i + 1;
    }
  }
  return out + escapeCell(line.slice(cellStart));
}

/** Lines end at LF, CRLF or CR; the separators are kept as they were. */
function escapeSegment(segment: string): string {
  if (!segment.includes('$')) return segment;
  const parts = segment.split(/(\r\n|\r|\n)/);
  for (let i = 0; i < parts.length; i += 2) parts[i] = escapeLine(parts[i]);
  return parts.join('');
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
  if (!source.includes('$')) {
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
