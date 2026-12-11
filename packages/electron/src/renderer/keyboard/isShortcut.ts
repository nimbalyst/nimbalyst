import { store } from '@nimbalyst/runtime/store';
import { settingAtom } from '../store/atoms/settingAtomFamily';
import { isShortcutDisabled, matchesShortcut, type ShortcutId, type ShortcutKeyEvent } from '../../shared/shortcutRegistry';

const isMacPlatform = typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac');

/**
 * The renderer's one shortcut matcher: true when `event` is the chord of `id`
 * and the user has not turned `id` off in the Keyboard Shortcuts dialog. A
 * handler that gets false leaves the event alone, so the key reaches the
 * focused element as if the shortcut did not exist.
 */
export function isShortcut(event: ShortcutKeyEvent, id: ShortcutId, isMac: boolean = isMacPlatform): boolean {
  return matchesShortcut(event, id, { isMac, disabled: store.get(settingAtom('keyboard.disabledShortcuts')) });
}

/** True when the user turned `id` off. For handlers that keep their own chord check. */
export function isShortcutOff(id: ShortcutId): boolean {
  return isShortcutDisabled(id, store.get(settingAtom('keyboard.disabledShortcuts')));
}

/** The ids the user turned off, for matchers that take the list (org window, quick open, collab save). */
export function getDisabledShortcuts(): readonly string[] {
  return store.get(settingAtom('keyboard.disabledShortcuts'));
}
