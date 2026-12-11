// @vitest-environment node
/**
 * The Keyboard Shortcuts dialog's on/off switches and Restore defaults write
 * the one `keyboard.disabledShortcuts` setting the menu and handlers read.
 */
import { describe, expect, it } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import { settingAtom } from '../../store/atoms/settingAtomFamily';
import { restoreShortcutDefaultsAtom, setShortcutEnabledAtom } from '../shortcutToggles';
import { isShortcutOff } from '../isShortcut';
import { isShortcutConfigurable } from '../../../shared/shortcutRegistry';

const disabled = () => store.get(settingAtom('keyboard.disabledShortcuts'));

describe('shortcut on/off switches', () => {
  it('turning a row off adds its id; turning it on removes it', async () => {
    await store.set(setShortcutEnabledAtom, { id: 'view.collabMode', enabled: false });
    await store.set(setShortcutEnabledAtom, { id: 'tabs.jumpToTab', enabled: false });
    expect(disabled()).toEqual(['view.collabMode', 'tabs.jumpToTab']);

    await store.set(setShortcutEnabledAtom, { id: 'view.collabMode', enabled: true });
    expect(disabled()).toEqual(['tabs.jumpToTab']);
  });

  it('ignores ids that cannot be turned off, including the two with no route', async () => {
    await store.set(restoreShortcutDefaultsAtom);
    for (const id of ['edit.copy', 'edit.findAndReplace', 'window.sessionManager'] as const) {
      expect(isShortcutConfigurable(id)).toBe(false);
      await store.set(setShortcutEnabledAtom, { id, enabled: false });
    }
    expect(disabled()).toEqual([]);
  });

  it('Restore defaults turns everything back on', async () => {
    await store.set(setShortcutEnabledAtom, { id: 'file.save', enabled: false });
    // TabEditor's own Cmd+S handler asks this before saving.
    expect(isShortcutOff('file.save')).toBe(true);
    await store.set(restoreShortcutDefaultsAtom);
    expect(disabled()).toEqual([]);
    expect(isShortcutOff('file.save')).toBe(false);
  });
});
