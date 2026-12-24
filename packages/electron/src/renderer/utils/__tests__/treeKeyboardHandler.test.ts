// @vitest-environment node
import { expect, it, vi } from 'vitest';
import type React from 'react';
import { handleTreeKeyDown, type TreeActions } from '../treeKeyboardHandler';

it('selects all with Ctrl+A on a Russian layout and still types the Russian letter ahead', () => {
  const actions = { selectAll: vi.fn(), typeAhead: vi.fn() };
  const press = (ctrlKey: boolean) => handleTreeKeyDown(
    { key: 'ф', code: 'KeyA', ctrlKey, metaKey: false, altKey: false, shiftKey: false, preventDefault: vi.fn() } as unknown as React.KeyboardEvent,
    [{ path: '/a', type: 'file' }] as never,
    0,
    new Set(),
    actions as unknown as TreeActions,
  );
  press(true);
  expect(actions.selectAll).toHaveBeenCalledTimes(1);
  expect(actions.typeAhead).not.toHaveBeenCalled();
  press(false);
  expect(actions.selectAll).toHaveBeenCalledTimes(1);
  expect(actions.typeAhead).toHaveBeenCalledWith('ф');
});
