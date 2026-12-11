// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import { settingAtom } from '../../../store/atoms/settingAtomFamily';
import { isTabJumpShortcut, shortcutDigit, tabBarStepTarget, type ShortcutEvent } from '../tabShortcuts';

const event = (overrides: Partial<ShortcutEvent> = {}): ShortcutEvent => ({
  key: '1',
  code: 'Digit1',
  shiftKey: false,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  ...overrides,
});

describe('tab jump shortcut', () => {
  it('matches Cmd+1 on macOS and Ctrl+1 elsewhere', () => {
    expect(isTabJumpShortcut(event({ metaKey: true }), true)).toBe(true);
    expect(isTabJumpShortcut(event({ ctrlKey: true }), false)).toBe(true);
  });

  it('is off while tabs.jumpToTab is turned off', () => {
    store.set(settingAtom('keyboard.disabledShortcuts'), ['tabs.jumpToTab']);
    try {
      expect(isTabJumpShortcut(event({ ctrlKey: true }), false)).toBe(false);
    } finally {
      store.set(settingAtom('keyboard.disabledShortcuts'), []);
    }
  });

  it('ignores the editor heading chords Cmd/Ctrl+Alt+1-9', () => {
    expect(isTabJumpShortcut(event({ ctrlKey: true, altKey: true }))).toBe(false);
    expect(isTabJumpShortcut(event({ metaKey: true, altKey: true }))).toBe(false);
    expect(isTabJumpShortcut(event({ key: '3', ctrlKey: true, altKey: true }))).toBe(false);
  });

  it('ignores digits without Cmd/Ctrl and non-digit keys', () => {
    expect(isTabJumpShortcut(event())).toBe(false);
    expect(isTabJumpShortcut(event({ key: '0', code: 'Digit0', ctrlKey: true }))).toBe(false);
    expect(isTabJumpShortcut(event({ key: 'a', code: 'KeyA', ctrlKey: true }))).toBe(false);
  });
});

describe('physical digit keys (#1431)', () => {
  // On AZERTY the unshifted number row types '&', 'é', '"', ...; the digit
  // itself needs Shift. The jump follows the physical key, as the editor's
  // own list chords do.
  it('matches Ctrl+Digit1 on AZERTY, where the key reports "&"', () => {
    expect(isTabJumpShortcut(event({ key: '&', code: 'Digit1', ctrlKey: true }), false)).toBe(true);
    expect(shortcutDigit(event({ key: '&', code: 'Digit1', ctrlKey: true }))).toBe(1);
    expect(shortcutDigit(event({ key: 'è', code: 'Digit7', ctrlKey: true }))).toBe(7);
  });

  it('leaves Ctrl+Shift+digit to the editor list chords', () => {
    // AZERTY Ctrl+Shift+7 reports key '7'; US reports '&'. Neither jumps.
    expect(isTabJumpShortcut(event({ key: '7', code: 'Digit7', ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(isTabJumpShortcut(event({ key: '&', code: 'Digit7', ctrlKey: true, shiftKey: true }))).toBe(false);
  });

  it('keeps the numpad digits, but not with Num Lock off', () => {
    expect(shortcutDigit(event({ key: '4', code: 'Numpad4', ctrlKey: true }))).toBe(4);
    expect(isTabJumpShortcut(event({ key: 'End', code: 'Numpad1', ctrlKey: true }))).toBe(false);
  });

  it('ignores Digit0', () => {
    expect(isTabJumpShortcut(event({ key: '0', code: 'Digit0', ctrlKey: true }))).toBe(false);
  });
});

describe('either Cmd or Ctrl, on every platform', () => {
  // Tab jump always took Meta or Ctrl; the registry keeps that (both shapes macOS here).
  it('jumps on Ctrl+Digit3 and Cmd+Digit3, not Ctrl+Shift+Digit3', () => {
    expect(isTabJumpShortcut(event({ key: '3', code: 'Digit3', ctrlKey: true }), true)).toBe(true);
    expect(isTabJumpShortcut(event({ key: '3', code: 'Digit3', metaKey: true }), true)).toBe(true);
    expect(isTabJumpShortcut(event({ key: '#', code: 'Digit3', ctrlKey: true, shiftKey: true }), true)).toBe(false);
    expect(isTabJumpShortcut(event({ key: '3', code: 'Digit3', metaKey: true }), false)).toBe(true);
  });
});

describe('tab bar Cmd+Shift+[ and ]', () => {
  const next = event({ key: ']', code: 'BracketRight', metaKey: true, shiftKey: true });
  const previous = event({ key: '[', code: 'BracketLeft', metaKey: true, shiftKey: true });
  const tabs = ['a', 'b', 'c'];

  it('steps within the bar and stops at the ends', () => {
    expect(tabBarStepTarget(next, tabs, 'a', true)).toBe('b');
    expect(tabBarStepTarget(previous, tabs, 'b', true)).toBe('a');
    expect(tabBarStepTarget(next, tabs, 'c', true)).toBeNull();
    expect(tabBarStepTarget(previous, tabs, 'a', true)).toBeNull();
  });

  it('] selects the first tab when the active tab is absent or stale, as before', () => {
    expect(tabBarStepTarget(next, tabs, null, true)).toBe('a');
    expect(tabBarStepTarget(next, tabs, 'closed-tab', true)).toBe('a');
    expect(tabBarStepTarget(previous, tabs, 'closed-tab', true)).toBeNull();
  });
});
