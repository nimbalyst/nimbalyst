import { shortcutDigit, type ShortcutKeyEvent } from '../../../shared/shortcutRegistry';
import { isShortcut } from '../../keyboard/isShortcut';

export { shortcutDigit };

export type ShortcutEvent = ShortcutKeyEvent;

// The chord is `tabs.jumpToTab` in shared/KeyboardShortcuts.ts, matched on the
// physical digit key (#1431). Alt and Shift must be absent: the editor binds
// Cmd/Ctrl+Alt+1-3 to heading levels and Ctrl+Shift+7/8/9 to the list toggles,
// and on Linux, Windows and AZERTY those chords still report the digit in `key`.
export const isTabJumpShortcut = (event: ShortcutEvent, isMac?: boolean): boolean =>
  isShortcut(event, 'tabs.jumpToTab', isMac);
