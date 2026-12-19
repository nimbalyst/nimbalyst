const seenRequests = new WeakMap<Document, Set<string>>();

/** Virtualized permission rows can mount many times for the same pending request. */
export function focusPermissionDeny(button: HTMLButtonElement | null, requestId: string) {
  if (!button || !requestId) return;
  const doc = button.ownerDocument;
  let seen = seenRequests.get(doc);
  if (!seen) seenRequests.set(doc, seen = new Set());
  if (seen.has(requestId)) return;
  // A missed first opportunity must not steal focus later, when the user scrolls.
  seen.add(requestId);
  if (button.disabled || !doc.hasFocus() || doc.activeElement !== doc.body ||
      button.closest('[inert], [aria-hidden="true"]') || doc.getSelection()?.isCollapsed === false) return;
  const { left, top, width, height } = button.getBoundingClientRect();
  if (!width || !height || typeof doc.elementFromPoint !== 'function') return;
  // Hit testing accounts for scroll clipping, hidden panes and overlapping views.
  const hit = doc.elementFromPoint(left + width / 2, top + height / 2);
  if (hit && button.contains(hit)) button.focus({ preventScroll: true });
}
