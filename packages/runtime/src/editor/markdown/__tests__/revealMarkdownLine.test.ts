/**
 * Covers the seam between "a line resolves to a block" and "the reader sees
 * it": the reveal has to find the block's rendered element, scroll it into
 * view, and mark it. A wrong node key or a missing element here is invisible --
 * the file just sits at the top, which is also what a stale link looks like.
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { createEditor, type LexicalEditor } from 'lexical';
import { ListNode, ListItemNode } from '@lexical/list';
import { HeadingNode, QuoteNode } from '@lexical/rich-text';
import { CodeNode } from '@lexical/code';
import { LinkNode } from '@lexical/link';
import { $convertFromEnhancedMarkdownString } from '../EnhancedMarkdownImport';
import { REVEALED_BLOCK_CLASS, revealMarkdownLine } from '../revealMarkdownLine';
import { CORE_TRANSFORMERS } from '../core-transformers';
import { TableNode, TableRowNode, TableCellNode } from '@lexical/table';
import type { Transformer } from '@lexical/markdown';
import { createTableTransformer } from '../../plugins/TablePlugin/createTableTransformer';

const MARKDOWN = `---
title: Reveal
---
# Heading

First paragraph.

Second paragraph.

Third paragraph.`;

describe('revealMarkdownLine', () => {
  let editor: LexicalEditor;
  let root: HTMLDivElement;
  let scrollSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.useFakeTimers();
    scrollSpy = vi.fn();
    // jsdom has no layout, so scrollIntoView is absent entirely.
    Element.prototype.scrollIntoView = scrollSpy as unknown as Element['scrollIntoView'];

    root = document.createElement('div');
    document.body.appendChild(root);

    editor = createEditor({
      nodes: [ListNode, ListItemNode, HeadingNode, QuoteNode, CodeNode, LinkNode],
      onError: (e) => { throw e; },
    });
    editor.setRootElement(root);

    editor.update(() => {
      $convertFromEnhancedMarkdownString(MARKDOWN, CORE_TRANSFORMERS);
    });
    // Let Lexical flush its reconciliation so getElementByKey resolves.
    await Promise.resolve();
  });

  afterEach(() => {
    editor.setRootElement(null);
    root.remove();
    vi.useRealTimers();
  });

  function reveal(line: number, sourceText = MARKDOWN) {
    return revealMarkdownLine({ editor, transformers: CORE_TRANSFORMERS, line, sourceText });
  }

  it('scrolls to the element for the targeted line and marks it', () => {
    // Line 8 is "Second paragraph." (frontmatter occupies 1-3).
    expect(reveal(8)).toBe(true);
    expect(scrollSpy).toHaveBeenCalledOnce();

    const marked = root.querySelector(`.${REVEALED_BLOCK_CLASS}`);
    expect(marked?.textContent).toBe('Second paragraph.');
  });

  it('clears the marker and restores scroll margin once the flash ends', () => {
    reveal(8);
    const marked = root.querySelector(`.${REVEALED_BLOCK_CLASS}`) as HTMLElement;
    expect(marked.style.scrollMarginTop).not.toBe('');

    vi.runAllTimers();

    expect(root.querySelector(`.${REVEALED_BLOCK_CLASS}`)).toBeNull();
    expect(marked.style.scrollMarginTop).toBe('');
  });

  it('clamps a line past the end of the document to the last block', () => {
    expect(reveal(9999)).toBe(true);
    expect(root.querySelector(`.${REVEALED_BLOCK_CLASS}`)?.textContent).toBe('Third paragraph.');
  });

  it('does nothing on an empty document rather than throwing', () => {
    const empty = createEditor({
      nodes: [ListNode, ListItemNode, HeadingNode, QuoteNode, CodeNode, LinkNode],
      onError: (e) => { throw e; },
    });
    const emptyRoot = document.createElement('div');
    document.body.appendChild(emptyRoot);
    empty.setRootElement(emptyRoot);

    expect(
      revealMarkdownLine({ editor: empty, transformers: CORE_TRANSFORMERS, line: 5 })
    ).toBe(false);

    empty.setRootElement(null);
    emptyRoot.remove();
  });
});

// #2083: a line inside a table or list must land on that row or item, not on
// the top of the whole block.
describe('revealMarkdownLine inside tables and lists', () => {
  const TABLE_LIST_MARKDOWN = [
    '# Notes',                // 1
    '',                       // 2
    'Intro paragraph.',       // 3
    '',                       // 4
    '| Name | Value |',       // 5 header
    '| --- | --- |',          // 6 separator
    '| alpha | 1 |',          // 7
    '| beta | 2 |',           // 8
    '| gamma | 3 |',          // 9
    '| delta | 4 |',          // 10
    '',                       // 11
    '1. first step',          // 12
    '2. second step',         // 13
    '   - nested one',        // 14
    '   - nested two',        // 15
    '3. third step',          // 16
    '',                       // 17
    '- bullet a',             // 18
    '- bullet b',             // 19
  ].join('\n');

  let editor: LexicalEditor;
  let root: HTMLDivElement;
  const transformers: Transformer[] = [];
  transformers.push(createTableTransformer(() => transformers), ...CORE_TRANSFORMERS);

  beforeEach(async () => {
    vi.useFakeTimers();
    Element.prototype.scrollIntoView = vi.fn() as unknown as Element['scrollIntoView'];
    root = document.createElement('div');
    document.body.appendChild(root);
    editor = createEditor({
      nodes: [
        ListNode, ListItemNode, HeadingNode, QuoteNode, CodeNode, LinkNode,
        TableNode, TableRowNode, TableCellNode,
      ],
      onError: (e) => { throw e; },
    });
    editor.setRootElement(root);
    editor.update(() => {
      $convertFromEnhancedMarkdownString(TABLE_LIST_MARKDOWN, transformers);
    });
    await Promise.resolve();
  });

  afterEach(() => {
    editor.setRootElement(null);
    root.remove();
    vi.useRealTimers();
  });

  function revealedElement(line: number): HTMLElement | null {
    expect(
      revealMarkdownLine({ editor, transformers, line, sourceText: TABLE_LIST_MARKDOWN })
    ).toBe(true);
    return root.querySelector(`.${REVEALED_BLOCK_CLASS}`);
  }

  it('reveals the referenced table row', () => {
    const el = revealedElement(9);
    expect(el?.tagName).toBe('TR');
    expect(el?.textContent).toContain('gamma');
  });

  it('maps the header and separator lines to the header row', () => {
    const header = revealedElement(5);
    expect(header?.tagName).toBe('TR');
    expect(header?.textContent).not.toContain('alpha');
    vi.runAllTimers();
    expect(revealedElement(6)).toBe(header);
  });

  it('reveals the referenced ordered list item', () => {
    const el = revealedElement(16);
    expect(el?.tagName).toBe('LI');
    expect(el?.textContent).toBe('third step');
  });

  it('reveals a nested list item, not its parent', () => {
    const el = revealedElement(15);
    expect(el?.tagName).toBe('LI');
    expect(el?.textContent).toBe('nested two');
  });

  it('reveals an unordered list item', () => {
    expect(revealedElement(19)?.textContent).toBe('bullet b');
  });

  it('finds the row by its text when unsaved edits shift the document', () => {
    // Two lines inserted above the table on disk: the live document is behind.
    const shifted = ['', 'x', TABLE_LIST_MARKDOWN].join('\n');
    expect(
      revealMarkdownLine({ editor, transformers, line: 12, sourceText: shifted })
    ).toBe(true);
    const el = root.querySelector(`.${REVEALED_BLOCK_CLASS}`);
    expect(el?.tagName).toBe('TR');
    expect(el?.textContent).toContain('delta');
  });
});
