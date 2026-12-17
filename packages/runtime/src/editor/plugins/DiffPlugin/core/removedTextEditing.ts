import { $getClipboardDataFromSelection, setLexicalClipboardDataTransfer } from '@lexical/clipboard';
import { $createListItemNode, $isListNode } from '@lexical/list';
import { $isTableNode, $isTableRowNode } from '@lexical/table';
import {
  $addUpdateTag,
  $caretRangeFromSelection,
  $createParagraphNode,
  $createTextNode,
  $getAdjacentNode,
  $getSelection,
  $getTextPointCaretSliceForNode,
  $isElementNode,
  $isEventFromEmbeddedInput,
  $isLineBreakNode,
  $isRangeSelection,
  $isRootOrShadowRoot,
  $isTextNode,
  $isTokenOrSegmented,
  $setSelection,
  BEFORE_INPUT_COMMAND,
  COMMAND_PRIORITY_CRITICAL,
  COMPOSITION_START_COMMAND,
  CONTROLLED_TEXT_INSERTION_COMMAND,
  CUT_COMMAND,
  CUT_TAG,
  DELETE_CHARACTER_COMMAND,
  DELETE_LINE_COMMAND,
  DELETE_WORD_COMMAND,
  FORMAT_TEXT_COMMAND,
  INSERT_LINE_BREAK_COMMAND,
  INSERT_PARAGRAPH_COMMAND,
  INSERT_TAB_COMMAND,
  IS_CHROME,
  mergeRegister,
  PASTE_COMMAND,
  REMOVE_TEXT_COMMAND,
  SELECTION_INSERT_CLIPBOARD_NODES_COMMAND,
  type LexicalCommand,
  type LexicalEditor,
  type LexicalNode,
  type RangeSelection,
  type TextNode,
} from 'lexical';
import { $clearDiffState, $getDiffState } from './DiffState';
import { $isDeletion, hasDeletions, registerRemovedTextGuard } from './removedTextGuard';

/** Use the outermost marker. A perfectly ordinary text leaf may be inside a removed list. */
function $deletion(node: LexicalNode | null): LexicalNode | null {
  let removed: LexicalNode | null = null;
  for (let n = node; n; n = n.getParent()) {
    if ($isDeletion(n)) removed = n;
  }
  return removed;
}

function $selectText(node: TextNode, offset: number) {
  const selection = node.select(offset, offset);
  selection.setFormat(node.getFormat());
  selection.setStyle(node.getStyle());
}

function $edge(node: LexicalNode | null, backward: boolean): LexicalNode | null {
  while ($isElementNode(node) && !$isDeletion(node) && !node.isEmpty()) {
    node = backward ? node.getLastChild() : node.getFirstChild();
  }
  return node;
}

function $neighbor(removed: LexicalNode, backward: boolean): TextNode | null {
  let node: LexicalNode | null = removed;
  while (node) {
    node = $edge(backward ? node.getPreviousSibling() : node.getNextSibling(), backward);
    if (!node || !$isDeletion(node)) break;
  }
  if (!$isTextNode(node) || $isTokenOrSegmented(node)) return null;
  // Link and token boundaries can redirect insertText back to the red sibling.
  const parent = node.getParentOrThrow();
  const allowed = backward
    ? node.canInsertTextAfter() && (node.getNextSibling() || parent.canInsertTextAfter())
    : node.canInsertTextBefore() && (node.getPreviousSibling() || parent.canInsertTextBefore());
  return allowed ? node : null;
}

function $selectBoundary(removed: LexicalNode) {
  const right = $neighbor(removed, false);
  if (right) return $selectText(right, 0);
  const left = $neighbor(removed, true);
  if (left) return $selectText(left, left.getTextContentSize());

  // No live text. Create a legal, unmarked sibling outside the deleted subtree.
  let parent = removed.getParentOrThrow();
  while ($isTableNode(parent) || $isTableRowNode(parent)) {
    removed = parent;
    parent = removed.getParentOrThrow();
  }
  const text = $createTextNode();
  if ($isListNode(parent)) removed.insertAfter($createListItemNode().append(text));
  else if ($isRootOrShadowRoot(parent)) removed.insertAfter($createParagraphNode().append(text));
  else removed.insertAfter(text);
  $selectText(text, 0);
}

function $selectedDeletion(selection: RangeSelection) {
  const first = $deletion(selection.anchor.getNode());
  if (first || selection.isCollapsed()) return first;
  for (const node of selection.getNodes()) {
    const removed = $deletion(node);
    if (removed) return removed;
  }
  return $deletion(selection.focus.getNode());
}

// Removing one contiguous range would detach the red nodes and may merge a
// live paragraph into a removed one. Keep structure and edit only live slices.
function $replaceLiveRange(selection: RangeSelection, removed: LexicalNode, inserting: boolean) {
  let caret: { node: TextNode; offset: number } | undefined;
  const slices = $caretRangeFromSelection(selection).getTextSlices();
  for (const node of selection.getNodes()) {
    if ($deletion(node)) continue;
    if ($isTextNode(node)) {
      const slice = $getTextPointCaretSliceForNode(slices, node);
      const [from, to] = slice ? slice.getSliceIndices() : [0, node.getTextContentSize()];
      caret ??= { node, offset: from };
      if (to > from) node.spliceText(from, to - from, '');
    } else if ($isLineBreakNode(node)) {
      node.remove();
    }
  }
  if (caret) $selectText(caret.node, caret.offset);
  else if (inserting) $selectBoundary(removed);
}

function $prepareInsertion(selection = $getSelection()): boolean {
  if (!$isRangeSelection(selection)) return false;
  const { anchor } = selection;
  // At an element point Lexical may prepend a text node to the next paragraph.
  const removed = $selectedDeletion(selection) ??
    (selection.isCollapsed() && anchor.type === 'element'
      ? $deletion(anchor.getNode().getChildAtIndex(anchor.offset))
      : null);
  if (!removed) return false;
  if (selection !== $getSelection()) $setSelection(selection);
  if (selection.isCollapsed()) $selectBoundary(removed);
  else $replaceLiveRange(selection, removed, true);
  return true;
}

function $deletionAtCaret(selection: RangeSelection, backward: boolean) {
  return $deletion(selection.anchor.getNode()) ??
    $deletion($edge($getAdjacentNode(selection.anchor, backward), backward));
}

function $delete(backward: boolean) {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return false;
  if (!selection.isCollapsed()) {
    const removed = $selectedDeletion(selection);
    if (!removed) return false;
    $replaceLiveRange(selection, removed, false);
    return true;
  }
  const removed = $deletionAtCaret(selection, backward);
  if (!removed) return false;
  const live = $neighbor(removed, backward);
  if (!live) return true;
  $selectText(live, backward ? live.getTextContentSize() : 0);
  return false; // Lexical handles graphemes and platform-specific word deletion.
}

function $clearPastedMarks(node: LexicalNode) {
  if ($getDiffState(node)) $clearDiffState(node);
  if ($isElementNode(node)) node.getChildren().forEach($clearPastedMarks);
}

export function registerRemovedTextEditing(editor: LexicalEditor): () => void {
  // Nested captions and other child editors bubble commands to their parent.
  // Never edit the parent's stale selection on behalf of a child.
  function onEdit<T>(command: LexicalCommand<T>, handle: (payload: T) => boolean) {
    return editor.registerCommand(
      command,
      (payload, source) => source === editor && hasDeletions(editor.getEditorState()) && handle(payload),
      COMMAND_PRIORITY_CRITICAL,
    );
  }

  function $redirect() {
    $prepareInsertion();
    return false; // Let the normal command run with the live selection.
  }

  function $deleteSpan(backward: boolean, unit: 'word' | 'lineboundary') {
    if ($delete(backward)) return true;
    const selection = $getSelection();
    if (!$isRangeSelection(selection) || !selection.isCollapsed() || editor._headless ||
        !editor.getRootElement()?.ownerDocument.getSelection()?.modify) return false;
    // A word or wrapped line can span red even when the caret isn't beside
    // it. Ask the browser for the extent before Lexical removes the range.
    const range = selection.clone();
    range.dirty = true;
    range.modify('extend', backward, unit);
    const removed = $selectedDeletion(range);
    if (!removed || range.isCollapsed()) return false;
    $replaceLiveRange(range, removed, false);
    return true;
  }
  return mergeRegister(
    registerRemovedTextGuard(editor),
    onEdit(BEFORE_INPUT_COMMAND, event => {
      const { inputType } = event;
      const selection = $getSelection();
      if (!$isRangeSelection(selection)) return false;
      // A browser-supplied deletion range may select just the red character.
      // Keep the original caret so the command can step over that deletion.
      if (inputType === 'deleteContentForward' || inputType === 'deleteContentBackward') {
        const backward = inputType === 'deleteContentBackward';
        if (!selection.isCollapsed() || !$deletionAtCaret(selection, backward)) return false;
        event.preventDefault();
        editor.dispatchCommand(DELETE_CHARACTER_COMMAND, backward);
        return true;
      }
      // Chrome can insert a single character directly into the DOM, without
      // ever dispatching CONTROLLED_TEXT_INSERTION_COMMAND. Claim just red edits.
      if (inputType !== 'insertText' && inputType !== 'insertTranspose' &&
          inputType !== 'insertReplacementText' && inputType !== 'insertFromPaste') return false;
      const target = event.getTargetRanges?.()[0];
      const range = target && !target.collapsed && selection.isCollapsed() ? selection.clone() : selection;
      if (target && range !== selection) range.applyDOMRange(target);
      const payload = event.dataTransfer ? event : event.data;
      if (!payload || !$prepareInsertion(range)) return false;
      event.preventDefault();
      if (payload === '\n') editor.dispatchCommand(INSERT_LINE_BREAK_COMMAND, false);
      else if (payload === '\n\n') editor.dispatchCommand(INSERT_PARAGRAPH_COMMAND, undefined);
      else editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, payload);
      return true;
    }),
    onEdit(CONTROLLED_TEXT_INSERTION_COMMAND, $redirect),
    onEdit(COMPOSITION_START_COMMAND, () => {
      if (editor.isComposing()) return false;
      const redirected = $prepareInsertion();
      const selection = $getSelection();
      if (IS_CHROME && $isRangeSelection(selection) && selection.isCollapsed() &&
          selection.anchor.type === 'text' && selection.anchor.offset === 0 &&
          (redirected || $deletionAtCaret(selection, true))) {
        // Blink can resolve offset zero to the preceding red span when it
        // starts the native composition. Put the caret inside the live text
        // with Lexical's Chromium COMPOSITION_START_CHAR. Lexical removes
        // this character on compositionend, including cancellation.
        selection.insertText('\u200b');
      }
      return false;
    }),
    onEdit(INSERT_PARAGRAPH_COMMAND, $redirect),
    onEdit(INSERT_LINE_BREAK_COMMAND, $redirect),
    onEdit(INSERT_TAB_COMMAND, $redirect),
    onEdit(PASTE_COMMAND, event => {
      if ($isEventFromEmbeddedInput(event) || !('clipboardData' in event)) return false;
      const data = event.clipboardData;
      if (data && (data.types?.length || data.getData('text/plain'))) $prepareInsertion();
      return false;
    }),
    editor.registerCommand(SELECTION_INSERT_CLIPBOARD_NODES_COMMAND, ({ nodes }, source) => {
      // Lexical's own clipboard format serializes NodeState. A pasted copy of
      // red prose is new live content, even when pasted in another paragraph.
      if (source === editor) nodes.forEach($clearPastedMarks);
      return false;
    }, COMMAND_PRIORITY_CRITICAL),
    onEdit(DELETE_CHARACTER_COMMAND, $delete),
    onEdit(DELETE_WORD_COMMAND, backward => $deleteSpan(backward, 'word')),
    onEdit(DELETE_LINE_COMMAND, backward => $deleteSpan(backward, 'lineboundary')),
    onEdit(REMOVE_TEXT_COMMAND, () => $delete(false)),
    onEdit(CUT_COMMAND, event => {
      const selection = $getSelection();
      if (!$isRangeSelection(selection) || selection.isCollapsed() || $isEventFromEmbeddedInput(event)) return false;
      const removed = $selectedDeletion(selection);
      if (!removed) return false;
      // The default cut removes the entire range asynchronously. Serialize the
      // original selection synchronously before changing its live portion.
      event?.preventDefault();
      if (!event || !('clipboardData' in event) || !event.clipboardData) return true;
      setLexicalClipboardDataTransfer(event.clipboardData, $getClipboardDataFromSelection(selection));
      $addUpdateTag(CUT_TAG);
      $replaceLiveRange(selection, removed, false);
      return true;
    }),
    onEdit(FORMAT_TEXT_COMMAND, () => {
      const selection = $getSelection();
      return $isRangeSelection(selection) && !!$selectedDeletion(selection);
    }),
  );
}
