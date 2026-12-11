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

/**
 * The tab Cmd/Ctrl+Shift+[ or ] selects in a tab bar, or null. With no
 * active tab in the list (absent or stale `activeTabId`), `]` selects the
 * first tab, as the handler before the registry did.
 */
export function tabBarStepTarget(
  event: ShortcutEvent,
  tabIds: readonly string[],
  activeTabId: string | null | undefined,
  isMac?: boolean,
): string | null {
  const currentIndex = tabIds.findIndex(id => id === activeTabId);
  if (isShortcut(event, 'tabs.previousTab', isMac) && currentIndex > 0) return tabIds[currentIndex - 1];
  if (isShortcut(event, 'tabs.nextTab', isMac) && currentIndex < tabIds.length - 1) return tabIds[currentIndex + 1];
  return null;
}
