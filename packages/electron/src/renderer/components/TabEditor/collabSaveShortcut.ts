import { matchesShortcut, type ShortcutKeyEvent } from '../../../shared/shortcutRegistry';

type SaveKeyEvent = ShortcutKeyEvent & Pick<KeyboardEvent, 'preventDefault' | 'stopPropagation'>;

/**
 * The collaborative editor's capture-phase Cmd/Ctrl+S: records a manual
 * revision before Lexical's own keybinding can swallow the event. While Save
 * is turned off in the Keyboard Shortcuts dialog the event is left untouched
 * for the editor, the same as the menu and TabEditor's handler (#1677).
 */
export function createCollabSaveKeyHandler(
  save: () => void,
  options: { isMac: boolean; disabled: () => Iterable<string> | undefined },
): (event: SaveKeyEvent) => void {
  return (event) => {
    if (!matchesShortcut(event, 'file.save', { isMac: options.isMac, disabled: options.disabled() })) return;
    event.preventDefault();
    event.stopPropagation();
    save();
  };
}
