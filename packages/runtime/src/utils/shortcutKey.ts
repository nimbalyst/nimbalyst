/** US characters [plain, shifted] of the punctuation keys that type letters on non-Latin layouts. */
const US_PUNCTUATION: Record<string, readonly [string, string]> = {
  BracketLeft: ['[', '{'],
  BracketRight: [']', '}'],
  Semicolon: [';', ':'],
  Quote: ["'", '"'],
  Comma: [',', '<'],
  Period: ['.', '>'],
  Backquote: ['`', '~'],
};

const NON_LATIN_CHARACTER = /^(?!\p{Script=Latin})[\p{L}\p{M}]$/u;

type KeyFields = Pick<KeyboardEvent, 'key'> & Partial<Pick<KeyboardEvent, 'code' | 'altKey' | 'shiftKey'>>;

/**
 * `event.key` for comparing with a shortcut's key. On a non-Latin layout
 * (Russian, Greek, Hebrew, ...) it is the character the same physical key types
 * on a US keyboard: Ctrl+B on a Russian layout reports `key: 'и'`, and this
 * returns 'b'.
 *
 * Latin layouts are returned unchanged, so on AZERTY, Dvorak or Colemak the
 * shortcut follows the letter and not its position. So are events with Alt
 * held: Option types characters such as 'π' on a Latin macOS layout. A key that
 * types ASCII on a non-Latin layout (`/` is '.' on Russian) cannot be told
 * apart from a Latin layout and is unchanged too.
 */
export function shortcutKey(event: KeyFields): string {
  const { key, code = '' } = event;
  if (event.altKey || !NON_LATIN_CHARACTER.test(key)) return key;
  const letter = /^Key([A-Z])$/.exec(code)?.[1];
  if (letter) return key === key.toLowerCase() ? letter.toLowerCase() : letter;
  return US_PUNCTUATION[code]?.[event.shiftKey ? 1 : 0] ?? key;
}
