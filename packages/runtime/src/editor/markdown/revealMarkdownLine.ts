/**
 * Scroll the rich markdown view to the block a file line belongs to.
 *
 * A line link (`notes.md:653`) targets source text, but the rich view has no
 * lines -- only blocks. This builds a line map from the live document, resolves
 * the line to a block, and scrolls there. Tables and lists span many lines, so
 * the reveal descends into them and targets the row or list item on that line
 * (#2083); landing on the top of a long table looks like the link did nothing.
 * The target is flashed briefly so the
 * reader can see which one the link meant. Block granularity is approximate, so
 * without that marker there is no way to tell "landed on it" from "landed near
 * it".
 *
 * Silently does nothing when the line cannot be resolved. The file is already
 * open at the top, which is the intended degraded state for a stale link.
 */

import { $getNodeByKey, type LexicalEditor, type LexicalNode } from 'lexical';
import type { Transformer } from '@lexical/markdown';
import { $isListItemNode, $isListNode, type ListItemNode, type ListNode } from '@lexical/list';
import { $isTableCellNode, $isTableNode, $isTableRowNode, TableCellHeaderStates } from '@lexical/table';

import { $buildMarkdownLineMap, $convertToEnhancedMarkdownString } from './EnhancedMarkdownExport';
import { resolveMarkdownLineTarget } from './resolveMarkdownBlockForLine';
import { $getDiffState } from '../plugins/DiffPlugin/core/DiffState';

/** A serialized line that starts a list item: `- `, `* `, `+ `, `12. `, `- [x] `. */
const LIST_ITEM_START = /^\s*(?:[-*+]|\d+\.)\s/;

/** Class applied to the revealed block; the fade-out is defined in CSS. */
export const REVEALED_BLOCK_CLASS = 'nim-revealed-block';

/** Matches the highlight animation duration in index.css. */
export const HIGHLIGHT_DURATION_MS = 1600;

/** Clearance above the revealed block, so it does not sit flush against the header. */
export const SCROLL_MARGIN_TOP = '100px';

export interface RevealMarkdownLineOptions {
  editor: LexicalEditor;
  transformers: Array<Transformer>;
  /** 1-based line from the link. */
  line: number;
  /**
   * The file's text as loaded from disk. Used to read the target line and
   * correct for drift between the on-disk text and the live document.
   */
  sourceText?: string;
}

/**
 * The table row on `offset` lines into a serialized table. Mirrors the table
 * exporter: one line per row, plus a `| --- |` separator after a header row,
 * which resolves to that header row.
 */
function $tableRowKeyAtOffset(table: LexicalNode, offset: number): string | null {
  if (!$isTableNode(table)) return null;
  let line = 0;
  for (const row of table.getChildren()) {
    if (!$isTableRowNode(row)) continue;
    const isHeaderRow = row
      .getChildren()
      .some((cell) => $isTableCellNode(cell) && cell.__headerState === TableCellHeaderStates.ROW);
    line += isHeaderRow ? 2 : 1;
    if (offset < line) return row.getKey();
  }
  return null;
}

/**
 * List items in the order the list exporter writes them: nested lists are
 * flattened in place, and the wrapper item that only holds a nested list emits
 * no line of its own.
 */
function $exportedListItems(list: ListNode, out: ListItemNode[] = []): ListItemNode[] {
  for (const item of list.getChildren()) {
    if (!$isListItemNode(item) || $getDiffState(item) === 'removed') continue;
    const only = item.getChildrenSize() === 1 ? item.getFirstChild() : null;
    if ($isListNode(only)) {
      $exportedListItems(only, out);
    } else {
      out.push(item);
    }
  }
  return out;
}

/**
 * The list item a serialized line belongs to. A line that does not start an
 * item (soft-wrapped item text) belongs to the item above it.
 */
function $listItemKeyForLines(list: LexicalNode, blockLines: string[]): string | null {
  if (!$isListNode(list)) return null;
  const itemIndex = blockLines.filter((text) => LIST_ITEM_START.test(text)).length - 1;
  const items = $exportedListItems(list);
  return items[Math.min(Math.max(itemIndex, 0), items.length - 1)]?.getKey() ?? null;
}

/** Returns true when a block was found and scrolled to. */
export function revealMarkdownLine({
  editor,
  transformers,
  line,
  sourceText,
}: RevealMarkdownLineOptions): boolean {
  let nodeKey: string | null = null;

  editor.getEditorState().read(() => {
    const ranges = $buildMarkdownLineMap(transformers);
    if (ranges.length === 0) return;

    const exportedLines = $convertToEnhancedMarkdownString(transformers).split('\n');
    const target = resolveMarkdownLineTarget({
      ranges,
      exportedLines,
      targetLine: line,
      sourceLineText: sourceText?.split('\n')[line - 1],
    });
    if (!target) return;

    const block = $getNodeByKey(target.nodeKey);
    const childKey = block
      ? $tableRowKeyAtOffset(block, target.line - target.range.startLine) ??
        $listItemKeyForLines(
          block,
          exportedLines.slice(target.range.startLine - 1, target.line),
        )
      : null;
    nodeKey = childKey ?? target.nodeKey;
  });

  if (!nodeKey) return false;

  const element = editor.getElementByKey(nodeKey) as HTMLElement | null;
  if (!element) return false;

  const previousScrollMargin = element.style.scrollMarginTop;
  element.style.scrollMarginTop = SCROLL_MARGIN_TOP;
  element.scrollIntoView({ behavior: 'smooth', block: 'start' });

  element.classList.add(REVEALED_BLOCK_CLASS);
  setTimeout(() => {
    element.style.scrollMarginTop = previousScrollMargin;
    element.classList.remove(REVEALED_BLOCK_CLASS);
  }, HIGHLIGHT_DURATION_MS);

  return true;
}
