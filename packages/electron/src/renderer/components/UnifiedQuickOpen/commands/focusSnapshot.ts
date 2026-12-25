/**
 * Where the keyboard was before the palette took focus. Commands such as Copy
 * and Find act on the focused element, so it has to be back in place first.
 */
export interface FocusSnapshot {
  /** `unknown` for surfaces that draw their own selection, such as the code editor and terminal. */
  selection: 'some' | 'none' | 'unknown';
  restore: () => void;
}

export function captureFocus(): FocusSnapshot {
  const element = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
    ? document.activeElement
    : null;
  const selection = window.getSelection();
  const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null;
  // Inputs keep their own selection across blur; other elements lose the range.
  const isTextField = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement;

  const hasSelection = isTextField
    ? element.selectionStart !== element.selectionEnd
    : range !== null && !range.collapsed;
  const selectionIsReadable = element === null
    || element instanceof HTMLInputElement
    || element.closest('[data-lexical-editor]') !== null;

  return {
    selection: hasSelection ? 'some' : selectionIsReadable ? 'none' : 'unknown',
    restore: () => {
      if (!element?.isConnected) return;
      element.focus({ preventScroll: true });
      if (isTextField || !range || !range.startContainer.isConnected || !range.endContainer.isConnected) return;
      const current = window.getSelection();
      current?.removeAllRanges();
      current?.addRange(range);
    },
  };
}
