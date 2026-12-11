/**
 * Menu items name a shortcut registry id (`shortcut: 'file.save'`) instead of
 * an accelerator string. `resolveMenuShortcuts` turns each id into its
 * accelerator right before the template is built, or into none while the user
 * has turned the id off in the Keyboard Shortcuts dialog. The item stays in
 * the menu and stays clickable either way.
 *
 * Kept free of `electron` imports so it can be tested against plain objects.
 */

import { getShortcutAccelerator, isShortcutId } from '../../shared/shortcutRegistry';

type TemplateItem = Record<string, any>;

export function resolveMenuShortcuts<T extends TemplateItem>(template: T[], disabled: Iterable<string>): T[] {
  const off = new Set(disabled);
  const resolve = (item: TemplateItem): TemplateItem => {
    let next = item;
    if ('shortcut' in item) {
      const { shortcut, ...rest } = item;
      next = rest;
      if (typeof shortcut === 'string') {
        if (!isShortcutId(shortcut)) throw new Error(`[menu] unknown shortcut id ${shortcut}`);
        const accelerator = getShortcutAccelerator(shortcut, off);
        if (accelerator) next = { ...rest, accelerator };
      }
    }
    if (Array.isArray(next.submenu)) next = { ...next, submenu: next.submenu.map(resolve) };
    return next;
  };
  return template.map(resolve) as T[];
}

/** Rebuild the application menu whenever the turned-off shortcut list changes. */
export function installShortcutSettingMenuRefresh(
  subscribe: (fn: (key: string, value: unknown) => void) => () => void,
  rebuild: () => void,
): () => void {
  return subscribe((key) => {
    if (key === 'keyboard.disabledShortcuts') rebuild();
  });
}
