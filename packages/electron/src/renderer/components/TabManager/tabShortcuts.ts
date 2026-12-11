export type ShortcutEvent = Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>;

/**
 * The digit 1-9 of a Cmd/Ctrl+digit shortcut, read from the physical key.
 *
 * `key` carries the typed character, which depends on the layout: on AZERTY the
 * unshifted number row types '&', 'é', '"', ... and the digit itself needs
 * Shift (#1431). `code` names the physical key on every layout, the way the
 * editor's own Ctrl+Shift+7/8/9 list chords are matched. Numpad digits count
 * only while they type a digit, so Ctrl+End with Num Lock off stays the editor's.
 */
export function shortcutDigit(event: Pick<KeyboardEvent, 'key' | 'code'>): number | null {
  const row = /^Digit([1-9])$/.exec(event.code ?? '');
  if (row) return Number(row[1]);
  const pad = /^Numpad([1-9])$/.exec(event.code ?? '');
  if (pad && event.key === pad[1]) return Number(pad[1]);
  return null;
}

// Alt is excluded because the editor binds Cmd/Ctrl+Alt+1-3 to heading levels.
// On Linux and Windows those chords still report the digit in `key`, so without
// this guard the tab jump fires alongside the heading change; macOS is spared
// only because Option rewrites `key` to a non-digit character.
// Shift is excluded because the editor binds Ctrl+Shift+7/8/9 to the list
// toggles; on AZERTY those chords report the digit in `key` (#1431).
export const isTabJumpShortcut = (event: ShortcutEvent): boolean =>
  (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && shortcutDigit(event) !== null;
