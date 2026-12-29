// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';

vi.mock('@nimbalyst/runtime/extensions/ExtensionLoader', () => ({
  getExtensionLoader: () => ({ getLoadedExtensions: () => [], subscribe: () => () => {} }),
}));

import { registerCommand, registerKeybinding, unregisterExtension } from '../ExtensionCommandRegistry';
import { useExtensionKeybindings } from '../useExtensionKeybindings';

afterEach(() => {
  cleanup();
  unregisterExtension('test');
});

const press = (init: KeyboardEventInit) =>
  window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));

it('runs a Ctrl chord on a Russian layout, but not a bare letter binding', () => {
  const toggle = vi.fn();
  const bare = vi.fn();
  registerCommand('test.toggle', 'test', 'Toggle', toggle);
  registerCommand('test.bare', 'test', 'Bare', bare);
  registerKeybinding('ctrl+shift+g', 'test.toggle', 'test');
  registerKeybinding('x', 'test.bare', 'test');
  renderHook(() => useExtensionKeybindings());

  press({ key: 'П', code: 'KeyG', ctrlKey: true, shiftKey: true });
  expect(toggle).toHaveBeenCalledTimes(1);

  // Typing a Russian "ч" is text.
  press({ key: 'ч', code: 'KeyX' });
  expect(bare).not.toHaveBeenCalled();
  press({ key: 'x', code: 'KeyX' });
  expect(bare).toHaveBeenCalledTimes(1);
});
