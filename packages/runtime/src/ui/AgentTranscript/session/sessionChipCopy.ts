/**
 * Copying a selection that contains session chips.
 *
 * A chip is a button whose visible text is the session title and phase, so the
 * browser's own copy put "Title\nPlanning" on the clipboard: pasted into the
 * prompt, that names no session. When a selection contains a chip, its plain
 * text is rebuilt with each chip as the mention the composer sends,
 * `@@[title](sessionId)`, and the rest of the selection as text. A selection
 * with no chip is left to the browser.
 *
 * One document-level listener, installed by the first chip that mounts, covers
 * every surface a chip renders in.
 */

const CHIP_SELECTOR = '.session-reference-chip[data-session-id]';
const BLOCK_TAGS = new Set([
  'P', 'DIV', 'LI', 'UL', 'OL', 'PRE', 'BLOCKQUOTE', 'TABLE', 'TR', 'SECTION', 'ARTICLE',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
]);

export function sessionMentionText(title: string, sessionId: string): string {
  return `@@[${title.replace(/[[\]]/g, '')}](${sessionId})`;
}

function chipMention(chip: Element): string {
  const id = chip.getAttribute('data-session-id') ?? '';
  const title = chip.getAttribute('data-session-title')
    ?? chip.querySelector('.session-reference-chip-title')?.textContent
    ?? id;
  return sessionMentionText(title.trim() || id, id);
}

function appendText(node: Node, out: string[]): void {
  if (node.nodeType === Node.TEXT_NODE) {
    out.push(node.textContent ?? '');
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
  if (node.nodeType === Node.ELEMENT_NODE) {
    const element = node as Element;
    if (element.matches(CHIP_SELECTOR)) {
      // A sent mention renders as literal "@@" followed by the chip; the
      // mention already carries the "@@".
      const last = out.length - 1;
      if (last >= 0 && out[last].endsWith('@@')) out[last] = out[last].slice(0, -2);
      out.push(chipMention(element));
      return;
    }
    if (element.tagName === 'BR') {
      out.push('\n');
      return;
    }
  }
  for (const child of Array.from(node.childNodes)) appendText(child, out);
  if (node.nodeType === Node.ELEMENT_NODE && BLOCK_TAGS.has((node as Element).tagName)) {
    const last = out[out.length - 1];
    if (last !== undefined && !last.endsWith('\n')) out.push('\n');
  }
}

/** Plain text and HTML for a selection with chips in it, or null when it has none. */
export function selectionWithSessionMentions(selection: Selection | null): { text: string; html: string } | null {
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const parts: string[] = [];
  const html: string[] = [];
  let sawChip = false;
  for (let index = 0; index < selection.rangeCount; index++) {
    const range = selection.getRangeAt(index);
    const ancestor = range.commonAncestorContainer;
    const enclosing = (ancestor instanceof Element ? ancestor : ancestor.parentElement)?.closest(CHIP_SELECTOR);
    if (enclosing) {
      // Part of one chip's label: the chip is what was meant.
      sawChip = true;
      parts.push(chipMention(enclosing));
      html.push(enclosing.outerHTML);
      continue;
    }
    const fragment = range.cloneContents();
    if (fragment.querySelector(CHIP_SELECTOR)) sawChip = true;
    appendText(fragment, parts);
    const holder = document.createElement('div');
    holder.appendChild(fragment);
    html.push(holder.innerHTML);
  }
  return sawChip ? { text: parts.join('').replace(/\n+$/, ''), html: html.join('') } : null;
}

function handleCopy(event: ClipboardEvent): void {
  if (!event.clipboardData) return;
  const copied = selectionWithSessionMentions(document.getSelection());
  if (!copied) return;
  event.clipboardData.setData('text/plain', copied.text);
  event.clipboardData.setData('text/html', copied.html);
  event.preventDefault();
}

let installed = false;

export function ensureSessionChipCopyHandler(): void {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  document.addEventListener('copy', handleCopy);
}
