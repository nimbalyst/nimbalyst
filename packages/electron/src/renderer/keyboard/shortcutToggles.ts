import { atom } from 'jotai';
import { settingAtom } from '../store/atoms/settingAtomFamily';
import { isShortcutConfigurable, type ShortcutId } from '../../shared/shortcutRegistry';

/**
 * The Keyboard Shortcuts dialog's switches. Both write the one
 * `keyboard.disabledShortcuts` setting through `settings:set`; the menu and
 * the renderer key handlers follow its broadcast.
 */
export const setShortcutEnabledAtom = atom(
  null,
  async (get, set, { id, enabled }: { id: ShortcutId; enabled: boolean }) => {
    if (!isShortcutConfigurable(id)) return;
    const current = get(settingAtom('keyboard.disabledShortcuts'));
    const next = enabled ? current.filter(entry => entry !== id) : current.includes(id) ? current : [...current, id];
    if (next.length === current.length && next.every((entry, index) => entry === current[index])) return;
    await set(settingAtom('keyboard.disabledShortcuts'), next);
  },
);

export const restoreShortcutDefaultsAtom = atom(null, async (get, set) => {
  if (get(settingAtom('keyboard.disabledShortcuts')).length === 0) return;
  await set(settingAtom('keyboard.disabledShortcuts'), []);
});
