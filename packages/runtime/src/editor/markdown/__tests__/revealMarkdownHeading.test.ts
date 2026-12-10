/**
 * Covers the seam between "a link carried a #heading fragment" and "the
 * reader sees that heading": the reveal has to find the heading's rendered
 * element, scroll it into view, and mark it. A wrong slug or a missing element
 * here is invisible -- the file just sits at the top, which is also what a
 * stale link looks like. Heading ids are the contract `HeadingAnchorExtension`
 * upholds; here they are set directly, as that extension would set them.
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { createEditor, type LexicalEditor } from 'lexical';
import { ListNode, ListItemNode } from '@lexical/list';
import { HeadingNode, QuoteNode } from '@lexical/rich-text';
import { CodeNode } from '@lexical/code';
import { LinkNode } from '@lexical/link';
import { $convertFromEnhancedMarkdownString } from '../EnhancedMarkdownImport';
import { REVEALED_BLOCK_CLASS } from '../revealMarkdownLine';
import { markdownHeadingLine, revealMarkdownHeading } from '../revealMarkdownHeading';
import { CORE_TRANSFORMERS } from '../core-transformers';

const MARKDOWN = `---
title: Reveal
---
# Guide

First paragraph.

## Install steps

Second paragraph.

## Install steps

Third paragraph.`;

describe('revealMarkdownHeading', () => {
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

    // What HeadingAnchorExtension puts on the rendered headings.
    const headings = root.querySelectorAll('h1, h2');
    headings[0]!.id = 'guide';
    headings[1]!.id = 'install-steps';
    headings[2]!.id = 'install-steps-1';
  });

  afterEach(() => {
    editor.setRootElement(null);
    root.remove();
    vi.useRealTimers();
  });

  it('scrolls to the heading element for the anchor and marks it', () => {
    expect(revealMarkdownHeading({ editor, anchor: 'install-steps' })).toBe(true);
    expect(scrollSpy).toHaveBeenCalledOnce();

    const marked = root.querySelector(`.${REVEALED_BLOCK_CLASS}`);
    expect(marked?.textContent).toBe('Install steps');
  });

  it('clears the marker and restores scroll margin once the flash ends', () => {
    revealMarkdownHeading({ editor, anchor: 'install-steps' });
    const marked = root.querySelector(`.${REVEALED_BLOCK_CLASS}`) as HTMLElement;
    expect(marked.style.scrollMarginTop).not.toBe('');

    vi.runAllTimers();

    expect(root.querySelector(`.${REVEALED_BLOCK_CLASS}`)).toBeNull();
    expect(marked.style.scrollMarginTop).toBe('');
  });

  it('reaches a repeated heading through its -1 suffix', () => {
    expect(revealMarkdownHeading({ editor, anchor: 'install-steps-1' })).toBe(true);
    expect(scrollSpy).toHaveBeenCalledOnce();
  });

  it('does nothing when no heading carries the anchor', () => {
    expect(revealMarkdownHeading({ editor, anchor: 'no-such-heading' })).toBe(false);
    expect(scrollSpy).not.toHaveBeenCalled();
  });
});

describe('markdownHeadingLine', () => {
  it('finds the heading line by slug', () => {
    // Line 8 is the first "## Install steps" (frontmatter occupies 1-3).
    expect(markdownHeadingLine(MARKDOWN, 'install-steps')).toBe(8);
    expect(markdownHeadingLine(MARKDOWN, 'guide')).toBe(4);
  });

  it('reaches a repeated heading through its -1 suffix', () => {
    expect(markdownHeadingLine(MARKDOWN, 'install-steps-1')).toBe(12);
  });

  it('returns null when the document has no such heading', () => {
    expect(markdownHeadingLine(MARKDOWN, 'no-such-heading')).toBeNull();
    expect(markdownHeadingLine('', 'install-steps')).toBeNull();
  });

  it('skips headings inside fenced code blocks and the frontmatter', () => {
    const text = [
      '---',
      'title: x',
      '## Install steps',
      '---',
      '```',
      '## Install steps',
      '```',
      '',
      '## Install steps',
    ].join('\n');
    // Only the last heading counts: line 9.
    expect(markdownHeadingLine(text, 'install-steps')).toBe(9);
  });
});
