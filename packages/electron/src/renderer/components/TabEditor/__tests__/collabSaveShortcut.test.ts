// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createCollabSaveKeyHandler } from '../collabSaveShortcut';

function press(overrides: Partial<KeyboardEvent> = {}) {
  return {
    key: 's', code: 'KeyS', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false,
    preventDefault: vi.fn(), stopPropagation: vi.fn(),
    ...overrides,
  };
}

describe("the collaborative editor's capture-phase Cmd+S", () => {
  it('saves a revision and consumes the key while Save is on', () => {
    const save = vi.fn();
    const event = press();
    createCollabSaveKeyHandler(save, { isMac: true, disabled: () => [] })(event);
    expect(save).toHaveBeenCalledTimes(1);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(event.stopPropagation).toHaveBeenCalled();
  });

  it('leaves the key to the editor while Save is turned off', () => {
    const save = vi.fn();
    const event = press();
    createCollabSaveKeyHandler(save, { isMac: true, disabled: () => ['file.save'] })(event);
    expect(save).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(event.stopPropagation).not.toHaveBeenCalled();
  });

  it('accepts the same keys as before: app modifier, no Alt or Shift, either case', () => {
    const accepts = (overrides: Partial<KeyboardEvent>, isMac: boolean) => {
      const save = vi.fn();
      createCollabSaveKeyHandler(save, { isMac, disabled: () => [] })(press(overrides));
      return save.mock.calls.length === 1;
    };
    expect(accepts({ key: 'S' }, true)).toBe(true);
    expect(accepts({ metaKey: false, ctrlKey: true }, false)).toBe(true);
    expect(accepts({ metaKey: false, ctrlKey: true }, true)).toBe(false);
    expect(accepts({ shiftKey: true, key: 'S' }, true)).toBe(false);
    expect(accepts({ altKey: true }, true)).toBe(false);
  });
});
