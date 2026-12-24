import { createEmptyHistoryState, registerHistory } from '@lexical/history';
import { $createListItemNode, $createListNode, ListItemNode, ListNode } from '@lexical/list';
import { UNORDERED_LIST } from '@lexical/markdown';
import { registerRichText } from '@lexical/rich-text';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  CONTROLLED_TEXT_INSERTION_COMMAND,
  createEditor,
  DELETE_CHARACTER_COMMAND,
  DELETE_LINE_COMMAND,
  REDO_COMMAND,
  UNDO_COMMAND,
  type LexicalEditor,
  type TextNode,
} from 'lexical';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { DiffExtension } from '../../../../extensions/builtin/DiffExtension';
import { $convertFromEnhancedMarkdownString, $convertToEnhancedMarkdownString, createHeadlessEditorFromEditor } from '../../../../markdown';
import { $getDiffState, $setDiffState } from '../../core/DiffState';
import { $approveChangeGroup, $approveDiffs, $rejectChangeGroup, APPROVE_DIFF_COMMAND } from '../../core/diffPluginUtils';
import { groupDiffChanges } from '../../core/diffChangeGroups';
import { hasEditedDeletions } from '../../core/removedTextGuard';
import { applyMarkdownReplace } from '../../core/diffUtils';

// Lexical detects support at import time. jsdom dispatches beforeinput but
// doesn't implement the browser's target ranges or native selection movement.
const restore = vi.hoisted(() => {
  const userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Chrome/140.0.0.0');
  const proto = InputEvent.prototype;
  const original = Object.getOwnPropertyDescriptor(proto, 'getTargetRanges');
  Object.defineProperty(proto, 'getTargetRanges', { configurable: true, value: () => [] });
  return () => {
    userAgent.mockRestore();
    if (original) Object.defineProperty(proto, 'getTargetRanges', original);
    else Reflect.deleteProperty(proto, 'getTargetRanges');
  };
});
afterAll(restore);

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function mount(seed?: (red: TextNode, green: TextNode) => void) {
  const root = document.createElement('div');
  document.body.append(root);
  const editor = createEditor({ namespace: 'review', nodes: [ListItemNode, ListNode], onError: error => { throw error; } });
  editor.setRootElement(root);
  const unregister = (DiffExtension.register as unknown as (e: LexicalEditor) => () => void)(editor);
  cleanup.push(() => {
    editor.setRootElement(null);
    root.remove();
  }, unregister, registerRichText(editor), registerHistory(editor, createEmptyHistoryState(), 300));
  editor.update(() => {
    const red = $createTextNode('slow');
    const green = $createTextNode('fast');
    $setDiffState(red, 'removed');
    $setDiffState(green, 'added');
    if (seed) seed(red, green);
    else $getRoot().append($createParagraphNode().append(red, green));
    red.select(2, 2);
  }, { discrete: true });
  const text = () => editor.read(() => $getRoot().getTextContent());
  const type = (value: string) => {
    editor.update(() => {
      editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, value);
    }, { discrete: true });
  };
  return { editor, root, text, type };
}

it('keeps text typed inside a deletion before the green replacement', () => {
  const { editor } = mount();
  editor.update(() => {
    editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, 'very ');
  }, { discrete: true });
  editor.update($approveDiffs, { discrete: true });
  expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe('very fast');
});

it('intercepts the DOM fast path, preserves boundary format and can undo and redo the insertion', () => {
  const { editor, root, text } = mount((red, green) => {
    $getRoot().append($createParagraphNode().append(red, green.toggleFormat('bold')));
  });
  const input = new InputEvent('beforeinput', { inputType: 'insertText', data: 'X', bubbles: true, cancelable: true });
  root.dispatchEvent(input);
  expect(input.defaultPrevented).toBe(true);
  expect(text()).toBe('slowXfast');
  editor.read(() => {
    const [red, green] = $getRoot().getAllTextNodes();
    expect(red.getTextContent()).toBe('slow');
    expect(green.hasFormat('bold')).toBe(true);
    expect(green.getTextContent()).toBe('Xfast');
  });
  editor.dispatchCommand(UNDO_COMMAND, undefined);
  expect(text()).toBe('slowfast');
  editor.dispatchCommand(REDO_COMMAND, undefined);
  expect(text()).toBe('slowXfast');
  for (const group of groupDiffChanges(editor)) $approveChangeGroup(editor, group.nodes);
  expect(text()).toBe('Xfast');
});

it.each(['very ', '速', ''])('keeps Chromium composition inside the live text through commit or cancellation (%s)', value => {
  const { editor, root, text } = mount();
  root.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  const live = editor.read(() => {
    const [, green] = $getRoot().getAllTextNodes();
    expect(editor.isComposing()).toBe(true);
    expect($getSelection()?.getNodes()[0].is(green)).toBe(true);
    return editor.getElementByKey(green.getKey())!.firstChild!;
  });
  const dom = document.getSelection()!;
  expect(dom.anchorNode).toBe(live);
  // Chromium treats green offset zero as the end of the preceding red span.
  // The original test bypassed that ambiguity by writing directly to green.
  expect(dom.anchorOffset).toBeGreaterThan(0);
  const start = dom.anchorOffset;
  const original = live.nodeValue!;
  for (const data of ['ver', value]) {
    root.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertCompositionText', data, bubbles: true, isComposing: true }));
    live.nodeValue = original.slice(0, start) + data + original.slice(start);
    dom.collapse(live, start + data.length);
    root.dispatchEvent(new InputEvent('input', { inputType: 'insertCompositionText', data, bubbles: true, isComposing: true }));
    expect(editor.isComposing()).toBe(true);
  }
  root.dispatchEvent(new CompositionEvent('compositionend', { data: value, bubbles: true }));
  expect(text()).toBe('slow' + value + 'fast');
  expect(hasEditedDeletions(editor.getEditorState())).toBe(false);
  if (value) {
    editor.dispatchCommand(UNDO_COMMAND, undefined);
    expect(text()).toBe('slowfast');
    editor.dispatchCommand(REDO_COMMAND, undefined);
    expect(text()).toBe('slow' + value + 'fast');
  }
  editor.update($approveDiffs, { discrete: true });
  expect(text()).toBe(value + 'fast');
});

function clipboard(root: HTMLElement, action: 'copy' | 'paste' | 'cut', data: Record<string, string>) {
  if (typeof ClipboardEvent === 'undefined') vi.stubGlobal('ClipboardEvent', class ClipboardEvent extends Event {});
  if (typeof DragEvent === 'undefined') vi.stubGlobal('DragEvent', class DragEvent extends Event {});
  cleanup.push(() => vi.unstubAllGlobals());
  const event = new ClipboardEvent(action, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: {
      types: Object.keys(data),
      files: [],
      getData: (type: string) => data[type] ?? '',
      setData: (type: string, value: string) => { data[type] = value; },
    },
  });
  root.dispatchEvent(event);
  return data;
}

it('leaves red selectable and copyable, and pasting a copied deletion creates live text', () => {
  const { editor, root, text } = mount();
  editor.update(() => { $getRoot().getAllTextNodes()[0].select(0, 4); }, { discrete: true });
  const data = clipboard(root, 'copy', {});
  expect(text()).toBe('slowfast');
  expect(data['text/plain']).toBe('slow');
  expect(editor.read(() => $getSelection()?.getTextContent())).toBe('slow');
  clipboard(root, 'paste', data);
  expect(text()).toBe('slowslowfast');
  editor.update($approveDiffs, { discrete: true });
  expect(text()).toBe('slowfast');
});

it('pastes multiple lines outside a removed block and keeps the replacement', () => {
  const { editor, root, text } = mount((red, green) => {
    $setDiffState(red, null);
    const block = $createParagraphNode().append(red);
    $setDiffState(block, 'removed');
    $getRoot().append(block, $createParagraphNode().append(green));
  });
  clipboard(root, 'paste', { 'text/plain': 'one\ntwo ' });
  expect(text()).toBe('slow\n\none\n\ntwo fast');
  editor.update($approveDiffs, { discrete: true });
  expect(text()).toBe('one\n\ntwo fast');
});

it('creates an unmarked sibling for a deletion-only list item', () => {
  const { editor, text, type } = mount(red => {
    $setDiffState(red, null);
    const item = $createListItemNode().append(red);
    $setDiffState(item, 'removed');
    $getRoot().append($createListNode('bullet').append(item));
  });
  type('NEW');
  editor.read(() => {
    const [red, live] = $getRoot().getAllTextNodes();
    expect(red.getTextContent()).toBe('slow');
    expect($getDiffState(live.getParentOrThrow())).toBeNull();
  });
  editor.update($approveDiffs, { discrete: true });
  expect(text()).toBe('NEW');
});

it.each([true, false])('replaces only live slices across red (backward %s)', backward => {
  const { editor, text, type } = mount((red, green) => {
    $getRoot().append($createParagraphNode().append($createTextNode('left'), red, green));
  });
  editor.update(() => {
    const [left, , green] = $getRoot().getAllTextNodes();
    const selection = left.select();
    if (backward) selection.setTextNodeRange(green, 2, left, 2);
    else selection.setTextNodeRange(left, 2, green, 2);
  }, { discrete: true });
  type('NEW');
  expect(text()).toBe('leNEWslowst');
  editor.update($approveDiffs, { discrete: true });
  expect(text()).toBe('leNEWst');
});

it.each(['Backspace', 'Delete', 'deleteContentForward'])('skips red on %s at a live boundary', key => {
  const { editor, root, text } = mount((red, green) => {
    $getRoot().append($createParagraphNode().append($createTextNode('left'), red, green));
  });
  const dom = document.getSelection()!;
  const original = dom.modify;
  dom.modify = (_alter, direction) => dom.collapse(dom.anchorNode, dom.anchorOffset + (direction === 'backward' ? -1 : 1));
  cleanup.push(() => { dom.modify = original; });
  editor.update(() => {
    const [left, , green] = $getRoot().getAllTextNodes();
    if (key === 'Backspace') green.selectStart();
    else left.selectEnd();
  }, { discrete: true });
  const event = key === 'deleteContentForward'
    ? new InputEvent('beforeinput', { inputType: key, bubbles: true, cancelable: true })
    : new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  if (key === 'deleteContentForward') {
    const red = root.querySelectorAll('span')[1].firstChild!;
    const target = document.createRange();
    target.setStart(red, 0);
    target.setEnd(red, 1);
    Object.defineProperty(event, 'getTargetRanges', { value: () => [target] });
  }
  root.dispatchEvent(event);
  expect(text()).toBe(key === 'Backspace' ? 'lefslowfast' : 'leftslowast');
  expect(event.defaultPrevented).toBe(true);
});

it('leaves a red-only selection intact on delete and allows keyboard navigation', () => {
  const { editor, root, text } = mount();
  editor.update(() => {
    $getRoot().getAllTextNodes()[0].select(1, 3);
    editor.dispatchCommand(DELETE_CHARACTER_COMMAND, true);
  }, { discrete: true });
  expect(text()).toBe('slowfast');
  expect(editor.read(() => $getSelection()?.getTextContent())).toBe('lo');
  const event = new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true, cancelable: true });
  root.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(false);
});

it('deletes only live text when a line deletion extends past a red run', () => {
  const { editor, text } = mount((red, green) => {
    $getRoot().append($createParagraphNode().append($createTextNode('left'), red, green));
  });
  const dom = document.getSelection()!;
  const original = dom.modify;
  const first = editor.read(() => editor.getElementByKey($getRoot().getAllTextNodes()[0].getKey())!.firstChild!);
  dom.modify = alter => alter === 'extend' ? dom.extend(first, 1) : dom.collapse(first, 1);
  cleanup.push(() => { dom.modify = original; });
  editor.update(() => { $getRoot().getAllTextNodes()[2].selectEnd(); }, { discrete: true });
  editor.dispatchCommand(DELETE_LINE_COMMAND, true);
  expect(text()).toBe('lslow');
});

it('does not silently discard a native DOM mutation that bypasses beforeinput', () => {
  const { editor, root, text } = mount();
  const red = root.querySelector('span')!.firstChild!;
  red.nodeValue = 'slXow';
  document.getSelection()!.collapse(red, 3);
  root.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: 'X', bubbles: true }));
  expect(text()).toBe('slXowfast');
  expect(hasEditedDeletions(editor.getEditorState())).toBe(true);
  editor.update($approveDiffs, { discrete: true });
  expect(text()).toBe('slXowfast');
});

it('protects a bypassed edit under a red ancestor before recursive or group approval, until undo', () => {
  const { editor, text } = mount(red => {
    $setDiffState(red, null);
    const block = $createParagraphNode().append(red);
    $setDiffState(block, 'removed');
    $getRoot().append(block);
  });
  editor.update(() => {
    const selection = $getSelection();
    if ($isRangeSelection(selection)) selection.insertText('BYPASS');
  }, { discrete: true });
  expect(hasEditedDeletions(editor.getEditorState())).toBe(true);
  editor.dispatchCommand(APPROVE_DIFF_COMMAND, undefined);
  expect(text()).toBe('slBYPASSow');
  editor.update($approveDiffs, { discrete: true });
  $approveChangeGroup(editor, groupDiffChanges(editor)[0].nodes);
  expect(text()).toBe('slBYPASSow');
  editor.dispatchCommand(UNDO_COMMAND, undefined);
  expect(text()).toBe('slow');
  expect(hasEditedDeletions(editor.getEditorState())).toBe(false);
});

it('retains a prior revert, an appended section, and typing in red and green through approval', () => {
  const { editor, text, type } = mount((red, green) => {
    const original = $createTextNode('original');
    const proposed = $createTextNode('proposed');
    $setDiffState(original, 'removed');
    $setDiffState(proposed, 'added');
    $getRoot().append($createParagraphNode().append(original, proposed), $createParagraphNode().append(red, green));
  });
  $rejectChangeGroup(editor, groupDiffChanges(editor)[0].nodes);
  editor.update(() => {
    $getRoot().append($createParagraphNode().append($createTextNode('NEW SECTION')));
    $getRoot().getAllTextNodes()[1].select(1, 1);
  }, { discrete: true });
  type('very ');
  editor.update(() => { $getRoot().getAllTextNodes()[2].selectEnd(); }, { discrete: true });
  type(' indeed');
  editor.update($approveDiffs, { discrete: true });
  expect(text()).toBe('original\n\nvery fast indeed\n\nNEW SECTION');
});

it('uses the DOM replacement range when the selection is collapsed elsewhere', () => {
  const { editor, root, text } = mount();
  editor.update(() => { $getRoot().getAllTextNodes()[1].selectEnd(); }, { discrete: true });
  const target = document.createRange();
  target.setStart(root.querySelector('span')!.firstChild!, 1);
  target.setEnd(root.querySelectorAll('span')[1].firstChild!, 2);
  const event = new InputEvent('beforeinput', { inputType: 'insertReplacementText', data: 'NEW', bubbles: true, cancelable: true });
  Object.defineProperty(event, 'getTargetRanges', { value: () => [target] });
  root.dispatchEvent(event);
  expect(text()).toBe('slowNEWst');
  editor.update($approveDiffs, { discrete: true });
  expect(text()).toBe('NEWst');
});

it('cuts a mixed selection without deleting the red part', () => {
  const { editor, root, text } = mount();
  editor.update(() => {
    const [red, green] = $getRoot().getAllTextNodes();
    red.select().setTextNodeRange(red, 1, green, 2);
  }, { discrete: true });
  const data = clipboard(root, 'cut', {});
  expect(text()).toBe('slowst');
  expect(data['text/plain']).toBe('lowfa');
});

it('routes element-point input at the start of a deleted paragraph outside it', () => {
  const { editor, type, text } = mount(red => {
    $setDiffState(red, null);
    const block = $createParagraphNode().append(red);
    $setDiffState(block, 'removed');
    $getRoot().append(block);
  });
  editor.update(() => { $getRoot().select(0, 0); }, { discrete: true });
  type('NEW');
  editor.update($approveDiffs, { discrete: true });
  expect(text()).toBe('NEW');
});

it('leaves ordinary typing and selection replacement to Lexical', () => {
  const { editor, type, text } = mount((red, green) => {
    $setDiffState(red, null);
    $setDiffState(green, null);
    $getRoot().append($createParagraphNode().append(red, green));
  });
  type('X');
  expect(text()).toBe('slXowfast');
  editor.update(() => { $getRoot().getAllTextNodes()[0].select(2, 5); }, { discrete: true });
  type('Y');
  expect(text()).toBe('slYfast');
});

it('keeps typing in an inline Markdown list replacement through the real diff and export', () => {
  const { editor, type } = mount();
  const source = '- The slow fox runs home today.';
  const transformers = [UNORDERED_LIST];
  editor.update(() => {
    $getRoot().clear();
    $convertFromEnhancedMarkdownString(source, transformers);
  }, { discrete: true });
  applyMarkdownReplace(editor, source, [{ oldText: 'slow', newText: 'fast' }], transformers);
  editor.update(() => {
    const red = $getRoot().getAllTextNodes().find(node => $getDiffState(node) === 'removed');
    expect(red?.getTextContent()).toBe('slow');
    red!.select(2, 2);
  }, { discrete: true });
  type('very ');
  editor.update($approveDiffs, { discrete: true });
  expect(editor.read(() => $convertToEnhancedMarkdownString(transformers)).trim()).toBe('- The very fast fox runs home today.');
});

it('allows approval when deleting live text joins two real Markdown deletions', () => {
  const { editor, text } = mount();
  const source = 'The slow brown fuzzy fox runs home today.';
  editor.update(() => {
    $getRoot().clear();
    $convertFromEnhancedMarkdownString(source, []);
  }, { discrete: true });
  applyMarkdownReplace(editor, source, [{ oldText: 'slow brown fuzzy', newText: 'brown' }], []);
  const runs = () => editor.read(() => $getRoot().getAllTextNodes().map(node => [$getDiffState(node), node.getTextContent()]));
  expect(runs()).toEqual([
    [null, 'The '], ['removed', 'slow '], [null, 'brown '], ['removed', 'fuzzy '], [null, 'fox runs home today.'],
  ]);
  editor.update(() => {
    const live = $getRoot().getAllTextNodes()[2];
    live.select(0, live.getTextContentSize());
    editor.dispatchCommand(DELETE_CHARACTER_COMMAND, true);
  }, { discrete: true });
  expect(runs()).toEqual([
    [null, 'The '], ['removed', 'slow fuzzy '], [null, 'fox runs home today.'],
  ]);
  expect(hasEditedDeletions(editor.getEditorState())).toBe(false);
  const joined = editor.getEditorState();
  const serialized = joined.read(() => $getRoot().getAllTextNodes()[1].exportJSON());
  expect(serialized.$).toEqual({ diff: 'removed' });
  editor.dispatchCommand(UNDO_COMMAND, undefined);
  expect(text()).toBe(source);
  expect(hasEditedDeletions(editor.getEditorState())).toBe(false);
  editor.dispatchCommand(REDO_COMMAND, undefined);
  expect(text()).toBe('The slow fuzzy fox runs home today.');
  expect(hasEditedDeletions(editor.getEditorState())).toBe(false);
  const scratch = createHeadlessEditorFromEditor(editor);
  scratch.setEditorState(joined.clone(null));
  expect(scratch.getEditorState().toJSON()).toEqual(joined.toJSON());
  scratch.update($approveDiffs, { discrete: true });
  // A headless clone can retain the live root's cached text. Check both the
  // underlying leaves and the actual Markdown projection used at save time.
  expect(scratch.read(() => $getRoot().getAllTextNodes().map(node => [
    $getDiffState(node), node.getTextContent(),
  ]))).toEqual([[null, 'The fox runs home today.']]);
  expect(scratch.read(() => $convertToEnhancedMarkdownString([])).trim()).toBe('The fox runs home today.');
  editor.update($approveDiffs, { discrete: true });
  expect(text()).toBe('The fox runs home today.');
});

it.each(['none', 'left', 'right'])('checks both originals when normalizing across deleted green text (bypass %s)', bypass => {
  const { editor, text } = mount((red, green) => {
    const end = $createTextNode('last');
    $setDiffState(end, 'removed');
    $getRoot().append($createParagraphNode().append(red, green, end, $createTextNode(' live')));
  });
  editor.update(() => {
    const [left, green, right] = $getRoot().getAllTextNodes();
    if (bypass !== 'none') (bypass === 'left' ? left : right).spliceText(1, 0, 'BYPASS');
    green.select(0, green.getTextContentSize());
    editor.dispatchCommand(DELETE_CHARACTER_COMMAND, true);
  }, { discrete: true });
  const joinedText = bypass === 'left' ? 'sBYPASSlowlast' : bypass === 'right' ? 'slowlBYPASSast' : 'slowlast';
  const joined = editor.read(() => $getRoot().getAllTextNodes().map(node => [$getDiffState(node), node.getTextContent()]));
  expect(joined).toEqual([['removed', joinedText], [null, ' live']]);
  expect(hasEditedDeletions(editor.getEditorState())).toBe(bypass !== 'none');
  editor.dispatchCommand(UNDO_COMMAND, undefined);
  expect(text()).toBe('slowfastlast live');
  expect(hasEditedDeletions(editor.getEditorState())).toBe(false);
  editor.dispatchCommand(REDO_COMMAND, undefined);
  expect(text()).toBe(joinedText + ' live');
  expect(hasEditedDeletions(editor.getEditorState())).toBe(bypass !== 'none');
  $approveChangeGroup(editor, groupDiffChanges(editor)[0].nodes);
  expect(text()).toBe(bypass === 'none' ? ' live' : joinedText + ' live');
});

it('keeps independent joins separate and detects a later edit to a merged run', () => {
  const { editor, text } = mount((red, green) => {
    const removed = (word: string) => $setDiffState($createTextNode(word), 'removed');
    $getRoot().append(
      $createParagraphNode().append(red, green, removed('end')),
      $createParagraphNode().append(removed('red'), $createTextNode('live'), removed('tail')),
    );
  });
  editor.update(() => {
    const nodes = $getRoot().getAllTextNodes();
    nodes[4].remove();
    nodes[1].remove();
  }, { discrete: true });
  expect(text()).toBe('slowend\n\nredtail');
  const joined = editor.getEditorState();
  expect(joined.read(() => $getRoot().getAllTextNodes().length)).toBe(2);
  expect(hasEditedDeletions(joined)).toBe(false);
  editor.update(() => {
    $getRoot().getAllTextNodes()[1].spliceText(3, 0, 'KEEP');
  }, { discrete: true });
  expect(hasEditedDeletions(editor.getEditorState())).toBe(true);
  expect(hasEditedDeletions(joined)).toBe(false);
  editor.update($approveDiffs, { discrete: true });
  expect(text()).toBe('slowend\n\nredKEEPtail');
});
