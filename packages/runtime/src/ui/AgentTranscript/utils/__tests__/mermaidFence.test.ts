// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import type { Root, RootContent } from 'mdast';
import { isFenceClosed, isMermaidLanguage } from '../mermaidFence';

/** The first code node's offsets, as the transcript's parser reports them. */
function closedPerParser(source: string): boolean {
  let found: RootContent | undefined;
  const walk = (node: Root | RootContent): void => {
    if (found) return;
    if (node.type === 'code') { found = node; return; }
    if ('children' in node) for (const child of node.children) walk(child as RootContent);
  };
  walk(unified().use(remarkParse).parse(source));
  return isFenceClosed(source, found?.position?.start.offset, found?.position?.end.offset);
}

describe('isMermaidLanguage', () => {
  it('matches the mermaid fence label only', () => {
    expect(isMermaidLanguage('mermaid')).toBe(true);
    expect(isMermaidLanguage('Mermaid')).toBe(true);
    expect(isMermaidLanguage('mermaidjs')).toBe(false);
    expect(isMermaidLanguage('')).toBe(false);
    expect(isMermaidLanguage(undefined)).toBe(false);
  });
});

describe('isFenceClosed (streaming rule, #1904)', () => {
  it.each([
    ['closed fence', '```mermaid\ngraph TD\nA-->B\n```', true],
    ['closed fence followed by prose', 'Here:\n\n```mermaid\ngraph TD\nA-->B\n```\n\nDone.', true],
    ['open fence while streaming', '```mermaid\ngraph TD\nA-->', false],
    ['only the opening line so far', '```mermaid', false],
    ['partial closing fence', '```mermaid\ngraph TD\nA-->B\n``', false],
    ['longer closing fence', '````mermaid\ngraph TD\nA-->B\n`````', true],
    ['tilde fence', '~~~mermaid\ngraph TD\n~~~', true],
    ['backtick line does not close a tilde fence', '~~~mermaid\ngraph TD\n```', false],
    ['closed fence inside a list item', '- item\n\n  ```mermaid\n  graph TD\n  ```', true],
    ['closed fence inside a blockquote', '> ```mermaid\n> graph TD\n> ```', true],
    ['open fence inside a blockquote', '> ```mermaid\n> graph TD', false],
  ])('%s', (_name, source, expected) => {
    expect(closedPerParser(source)).toBe(expected);
  });

  it('is false without parser offsets', () => {
    expect(isFenceClosed('```mermaid\nA\n```', undefined, undefined)).toBe(false);
  });
});
