/** What can follow a high surrogate's escape when a low half (\uDC00-\uDFFF) comes next: its first four characters, or fewer. */
const LOW_SURROGATE_ESCAPE_PREFIX = /^(?:\\(?:u(?:[dD][c-fC-F]?)?)?)?$/;

/**
 * Find the closing quote of a JSON string literal whose text starts at
 * `start` (just after its opening quote). Inside a JSON string every `"` that
 * is not escaped ends it, so this only needs to skip escapes; a backslash
 * escapes the next character whatever it is, which keeps `\\"` (a real
 * backslash, then the closing quote) apart from `\"`.
 *
 * Returns:
 *     number: the index of the closing quote, or -1 when it has not arrived.
 */
export function findJsonStringEnd(text: string, start: number): number {
  for (let i = start; i < text.length; i++) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === '"') return i;
  }
  return -1;
}

/**
 * Decode the part of a JSON string literal that has streamed in so far.
 *
 * Providers stream a tool argument such as `content` as raw JSON text, one
 * fragment at a time, so a fragment can end inside an escape (`\`, or `\u20`
 * of `—`). The decodable prefix stops before such an escape; the caller
 * keeps the rest and decodes it once the next fragment completes it.
 *
 * Args:
 *     raw (string): Characters from inside a JSON string literal, starting at
 *         an escape boundary, without the surrounding quotes.
 *
 *     final (boolean): `raw` is the whole rest of the string (its closing
 *         quote has arrived), so nothing is held back for a later fragment.
 *
 * Returns:
 *     { text: string; consumed: number }: `text` is the decoded value of the
 *         first `consumed` characters of `raw`, which end on an escape
 *         boundary.
 */
export function decodeJsonStringPrefix(raw: string, final = false): { text: string; consumed: number } {
  let consumed = final ? raw.length : 0;
  while (consumed < raw.length) {
    if (raw[consumed] !== '\\') {
      consumed += 1;
      continue;
    }
    const escapeLength = raw[consumed + 1] === 'u' ? 6 : 2;
    if (consumed + escapeLength > raw.length) break;
    // A high surrogate (\uD800-\uDBFF) is half of one character: hold it back
    // until its low half has arrived, so no chunk carries a lone half. When
    // what follows cannot be a low half, it is a lone surrogate and goes as is.
    if (escapeLength === 6 && /^[dD][89abAB]/.test(raw.slice(consumed + 2, consumed + 4))) {
      const next = raw.slice(consumed + 6, consumed + 10);
      if (!LOW_SURROGATE_ESCAPE_PREFIX.test(next)) {
        consumed += 6;
        continue;
      }
      if (consumed + 12 > raw.length) break;
      consumed += 12;
      continue;
    }
    consumed += escapeLength;
  }
  const complete = raw.slice(0, consumed);
  try {
    return { text: JSON.parse(`"${complete}"`) as string, consumed };
  } catch {
    // Not valid JSON string text (a model sent a raw control character):
    // pass it through rather than drop the user's content.
    return { text: complete, consumed };
  }
}
