// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { isTerminalClearChord } from '../terminalKeys';

const key = (init: Partial<KeyboardEvent>) =>
  ({ key: 'k', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...init }) as KeyboardEvent;

describe('isTerminalClearChord', () => {
  it('is Cmd+K on macOS', () => {
    expect(isTerminalClearChord(key({ metaKey: true }), true)).toBe(true);
    expect(isTerminalClearChord(key({ metaKey: true, key: 'K' }), true)).toBe(true);
  });

  it('leaves Ctrl+K to the shell (readline kill-line) on every platform', () => {
    expect(isTerminalClearChord(key({ ctrlKey: true }), true)).toBe(false);
    expect(isTerminalClearChord(key({ ctrlKey: true }), false)).toBe(false);
  });

  it('ignores Cmd+K with other modifiers', () => {
    expect(isTerminalClearChord(key({ metaKey: true, shiftKey: true }), true)).toBe(false);
    expect(isTerminalClearChord(key({ metaKey: true, altKey: true }), true)).toBe(false);
    expect(isTerminalClearChord(key({ metaKey: true, ctrlKey: true }), true)).toBe(false);
  });
});
