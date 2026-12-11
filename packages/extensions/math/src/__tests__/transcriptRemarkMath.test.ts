// @vitest-environment node

/**
 * The transcript's inline math rule (#1385): a single-dollar span is math
 * only when the opening `$` is followed by a non-space and the closing `$`
 * is preceded by a non-space and not followed by a digit. These run the real
 * parser (remark-parse + remark-gfm, as the transcript does) with the plugin
 * the math extension contributes, and read the resulting tree.
 */

import { describe, expect, it } from 'vitest';
import { unified, type Pluggable } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { remarkTranscriptMath } from '../transcriptRemarkMath';

interface MdNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  [key: string]: unknown;
}

function parse(source: string, plugin: Pluggable = remarkTranscriptMath): MdNode {
  return unified().use(remarkParse).use(remarkGfm).use([plugin]).parse(source) as unknown as MdNode;
}

function collect(node: MdNode, type: string, out: MdNode[] = []): MdNode[] {
  if (node.type === type) out.push(node);
  for (const child of node.children ?? []) collect(child, type, out);
  return out;
}

function inlineMath(source: string): string[] {
  return collect(parse(source), 'inlineMath').map((n) => n.value ?? '');
}

const TABLE: Array<[string, string[]]> = [
  ['costs $5 and $10', []],
  ['$5-$10', []],
  ['$5k and $10/mo', []],
  // The first candidate closer (`$` before PATH) is preceded by a space.
  ['$HOME and $PATH', []],
  ['$x^2$', ['x^2']],
  ['$a+b$ and $c$', ['a+b', 'c']],
  ['$5 and $x$', ['x']],
  ['- $5\n- **$x$2**', []],
  ['| a | b |\n| - | - |\n| $5 | **$x$2** |', []],
  ['cost $5\r\n\r\n**$x$2**', []],
  // `$x$2` is not math (closer followed by a digit), but the `$` before the
  // 2 then opens `$2**then$`, which satisfies the rule as written.
  ['`$5` **$x$2**then$z', ['2**then']],
  ['<https://a/$5> **$x$2**then$z', ['2**then']],
  ['**$5** per seat and **$10** per month', []],
  // Whitespace means any whitespace, not only ASCII: a non-breaking or thin
  // space, or a vertical tab, next to a `$` keeps it literal.
  ['$\u00a0x$', []],
  ['$x\u00a0$', []],
  ['$\u2009x$', []],
  ['$x\v$', []],
];

describe('remarkTranscriptMath inline rule', () => {
  it.each(TABLE)('%j -> %j', (source, expected) => {
    expect(inlineMath(source)).toEqual(expected);
  });

  it('keeps bold currency inside strong nodes', () => {
    const strong = collect(parse('**$5** per seat and **$10** per month'), 'strong');
    expect(strong.map((s) => collect(s, 'text').map((t) => t.value).join(''))).toEqual(['$5', '$10']);
  });

  it('never rewrites the source of links or HTML', () => {
    const urls = [
      '<https://example.com/$5>',
      'https://example.com/$5',
      '[link](https://example.com/$5)',
    ].map((s) => collect(parse(s), 'link').map((l) => l.url));
    expect(urls).toEqual([
      ['https://example.com/$5'],
      ['https://example.com/$5'],
      ['https://example.com/$5'],
    ]);
    expect(collect(parse('<span title="$5">x</span>'), 'html').map((h) => h.value)).toEqual([
      '<span title="$5">',
      '</span>',
    ]);
  });

  it('still parses display math and double-dollar inline math', () => {
    expect(collect(parse('$$\nx^2 + 5\n$$'), 'math').map((n) => n.value)).toEqual(['x^2 + 5']);
    expect(inlineMath('inline $$5x + 1$$ here')).toEqual(['5x + 1']);
  });
});

// Differential: join fragments with separators, then check every inline math
// node obeys the rule and that the rest of the tree is exactly what the stock
// parser produces without single-dollar math.
const FRAGMENTS = [
  '$5',
  '$10/mo',
  '$1,500',
  '$HOME',
  '$x^2$',
  '$a+b$',
  '`echo $1`',
  '<https://a.example/$5>',
  '**$40M**',
  'plain',
];
const SEPARATORS = [' ', '\n', '\n\n', '\r\n\r\n', '\n- '];

function stripAndFlatten(node: MdNode, source: string): MdNode {
  const children: MdNode[] = [];
  for (const raw of node.children ?? []) {
    const child: MdNode =
      raw.type === 'inlineMath'
        ? { type: 'text', value: source.slice(raw.position!.start.offset!, raw.position!.end.offset!) }
        : stripAndFlatten(raw, source);
    const last = children[children.length - 1];
    if (child.type === 'text' && last?.type === 'text') {
      last.value = (last.value ?? '') + (child.value ?? '');
    } else {
      children.push(child);
    }
  }
  const { position: _position, children: _children, data: _data, ...rest } = node;
  return node.children ? { ...rest, children } : rest;
}

function obeysRule(node: MdNode, source: string): boolean {
  const start = node.position!.start.offset!;
  const end = node.position!.end.offset!;
  const raw = source.slice(start, end);
  if (raw.startsWith('$$')) return true;
  const ws = /\s/;
  return !ws.test(raw[1]) && !ws.test(raw[raw.length - 2]) && !/[0-9]/.test(source[end] ?? '');
}

describe('remarkTranscriptMath differential', () => {
  it('differs from no-single-dollar math only by rule-abiding inline math nodes', () => {
    let seed = 1385;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor(seed / 65536) % n;
    };
    const fragment = () => FRAGMENTS[rand(FRAGMENTS.length)];
    const stock = [remarkMath, { singleDollarTextMath: false }] as Pluggable;
    const mathValues: string[] = [];
    let tables = 0;
    for (let i = 0; i < 400; i++) {
      let source: string;
      if (i % 5 === 0) {
        source = `| ${fragment()} | ${fragment()} |\n| - | - |\n| ${fragment()} | ${fragment()} |`;
      } else {
        const parts = 2 + rand(4);
        source = fragment();
        for (let p = 1; p < parts; p++) source += SEPARATORS[rand(SEPARATORS.length)] + fragment();
      }
      const tree = parse(source);
      const mathNodes = collect(tree, 'inlineMath');
      mathValues.push(...mathNodes.map((n) => n.value ?? ''));
      tables += collect(tree, 'table').length;
      for (const node of mathNodes) {
        expect(obeysRule(node, source), JSON.stringify(source)).toBe(true);
      }
      expect(stripAndFlatten(tree, source), JSON.stringify(source)).toEqual(
        stripAndFlatten(parse(source, stock), source),
      );
    }
    // The corpus has to exercise real math and real tables to mean anything.
    expect(new Set(mathValues)).toEqual(new Set(['x^2', 'a+b']));
    expect(tables).toBe(80);
  });
});
