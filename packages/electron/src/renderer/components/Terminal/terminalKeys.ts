import { shortcutKey } from '@nimbalyst/runtime/utils/shortcutKey';

export const isMacPlatform = typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac');

/**
 * Cmd+K clears a focused terminal on macOS, as in the system terminal. The
 * terminal container claims `mod+k` there so the global Agent mode shortcut
 * skips it. Ctrl+K is never taken: shells use it to delete to end of line.
 */
export function isTerminalClearChord(event: KeyboardEvent, macPlatform = isMacPlatform): boolean {
  return (
    macPlatform &&
    event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    shortcutKey(event).toLowerCase() === 'k'
  );
}
