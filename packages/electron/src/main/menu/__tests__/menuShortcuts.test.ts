// @vitest-environment node
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it, vi } from 'vitest';
import { dynamicNewShortcut, installShortcutSettingMenuRefresh, resolveMenuShortcuts } from '../menuShortcuts';
import { serializeMenuBar } from '../menuBarSerialization';

/**
 * Menu items name a registry id (`shortcut: 'file.save'`) instead of an
 * accelerator. The id resolves to its accelerator at build time, or to none
 * while the user has turned it off; the item itself stays in the menu.
 */
describe('resolveMenuShortcuts', () => {
  const template = () => [{
    label: 'File',
    submenu: [
      { label: 'Save', shortcut: 'file.save', click: () => {} },
      { label: 'Zoom In', shortcut: 'view.zoomIn' },
      { label: 'Zoom In', shortcut: 'view.zoomInNumpad', visible: false },
      { label: 'Find', shortcut: undefined },
    ],
  }];

  it('fills in every accelerator when nothing is turned off', () => {
    const [file] = resolveMenuShortcuts(template(), []);
    expect(file.submenu.map((item: any) => item.accelerator)).toEqual(['CmdOrCtrl+S', 'CmdOrCtrl+Plus', 'CmdOrCtrl+numadd', undefined]);
    expect(file.submenu.some((item: any) => 'shortcut' in item)).toBe(false);
  });

  it('omits the accelerator of a turned-off id and its aliases but keeps the item', () => {
    const [file] = resolveMenuShortcuts(template(), ['file.save', 'view.zoomIn']);
    expect(file.submenu.map((item: any) => [item.label, item.accelerator])).toEqual([
      ['Save', undefined], ['Zoom In', undefined], ['Zoom In', undefined], ['Find', undefined],
    ]);
    expect(typeof file.submenu[0].click).toBe('function');
  });

  it('carries through to the menu bar Windows and Linux draw', () => {
    const resolved = resolveMenuShortcuts(template(), ['file.save']);
    const bar = serializeMenuBar({ items: resolved.map((menu: any) => ({ ...menu, submenu: { items: menu.submenu } })) }, 'linux', 1);
    const items = bar.items[0].submenu ?? [];
    expect(items.find(item => item.label === 'Save')?.acceleratorLabel).toBeUndefined();
    expect(items.find(item => item.label === 'Zoom In')?.acceleratorLabel).toBe('Ctrl++');
  });
});

describe('the hidden File > New item (Cmd+N)', () => {
  const accelerator = (mode: string | undefined, disabled: string[]) =>
    (resolveMenuShortcuts([{ label: 'New', shortcut: dynamicNewShortcut(mode) }], disabled)[0] as { accelerator?: string }).accelerator;

  it('follows New Session in Agent mode and New File everywhere else', () => {
    for (const mode of ['agent', 'files', 'collab', 'tracker', undefined]) {
      expect(accelerator(mode, [])).toBe('CmdOrCtrl+N');
    }
    expect(accelerator('agent', ['file.newSession'])).toBeUndefined();
    expect(accelerator('agent', ['file.newFile'])).toBe('CmdOrCtrl+N');
    for (const mode of ['files', 'collab', 'tracker', undefined]) {
      expect(accelerator(mode, ['file.newFile'])).toBeUndefined();
      expect(accelerator(mode, ['file.newSession'])).toBe('CmdOrCtrl+N');
    }
  });
});

describe('installShortcutSettingMenuRefresh', () => {
  it('rebuilds the menu when the turned-off list changes, and only then', () => {
    let listener: (key: string, value: unknown) => void = () => {};
    const rebuild = vi.fn();
    installShortcutSettingMenuRefresh((fn) => { listener = fn; return () => {}; }, rebuild);
    listener('team.messages.density', 'compact');
    expect(rebuild).not.toHaveBeenCalled();
    listener('keyboard.disabledShortcuts', ['view.collabMode']);
    expect(rebuild).toHaveBeenCalledTimes(1);
  });
});

describe('menu accelerators come from the registry', () => {
  // A literal accelerator bypasses the on/off setting. Only the macOS system
  // items (Hide, Hide Others, Quit) keep one.
  it('has no literal accelerators in the menu templates', () => {
    const allowed = new Set(["accelerator: 'Command+H'", "accelerator: 'Command+Shift+H'", "accelerator: 'Command+Q'"]);
    const offenders = ['ApplicationMenu.ts', 'messagesMenu.ts'].flatMap(file =>
      readFileSync(join(__dirname, '..', file), 'utf8').split('\n')
        .map(line => line.trim())
        .filter(line => !line.startsWith('//') && !line.startsWith('*'))
        .flatMap(line => line.match(/accelerator\s*:\s*[^,}]+/g) ?? [])
        .map(match => match.trim())
        .filter(match => !allowed.has(match))
        .map(match => `${file}: ${match}`));
    expect(offenders).toEqual([]);
  });
});
