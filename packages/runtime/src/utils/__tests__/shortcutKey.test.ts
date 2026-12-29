// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { shortcutKey } from '../shortcutKey';

describe('shortcutKey', () => {
  it.each([
    ['и', 'KeyB', 'b'],
    ['И', 'KeyB', 'B'],
    ['я', 'KeyZ', 'z'],
    ['х', 'BracketLeft', '['],
    ['ж', 'Semicolon', ';'],
    ['ё', 'Backquote', '`'],
    ['λ', 'KeyL', 'l'],
    ['ש', 'KeyA', 'a'],
  ])('reads %s on %s as %s', (key, code, expected) => {
    expect(shortcutKey({ key, code })).toBe(expected);
  });

  it('reads shifted punctuation keys as US shifted characters', () => {
    expect(shortcutKey({ key: 'Х', code: 'BracketLeft', shiftKey: true })).toBe('{');
  });

  it.each([
    ['Dvorak', 'x', 'KeyB'],
    ['Dvorak', ',', 'KeyW'],
    ['AZERTY', 'q', 'KeyA'],
    ['Bépo', 'é', 'KeyW'],
    ['Turkish', 'ı', 'KeyI'],
    // A Latin layout's '.' could be on the same key, so this one is not guessed.
    ['Russian slash key', '.', 'Slash'],
    ['a named key', 'Enter', 'Enter'],
    ['a dead key', 'Dead', 'KeyE'],
    ['an IME', 'Process', 'KeyB'],
    ['an unknown key', 'и', ''],
  ])('leaves %s alone: %s on %s', (_layout, key, code) => {
    expect(shortcutKey({ key, code })).toBe(key);
  });

  it('leaves characters typed with Option or AltGr alone', () => {
    expect(shortcutKey({ key: 'π', code: 'KeyP', altKey: true })).toBe('π');
    expect(shortcutKey({ key: 'и', code: 'KeyB', altKey: true })).toBe('и');
  });

  it('accepts an event without code', () => {
    expect(shortcutKey({ key: 'и' })).toBe('и');
  });
});
