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
 * Returns:
 *     { text: string; consumed: number }: `text` is the decoded value of the
 *         first `consumed` characters of `raw`, which end on an escape
 *         boundary.
 */
export function decodeJsonStringPrefix(raw: string): { text: string; consumed: number } {
  let consumed = 0;
  while (consumed < raw.length) {
    if (raw[consumed] !== '\\') {
      consumed += 1;
      continue;
    }
    const escapeLength = raw[consumed + 1] === 'u' ? 6 : 2;
    if (consumed + escapeLength > raw.length) break;
    // A high surrogate (\uD800-\uDBFF) is half of one character: hold it back
    // until its low half has arrived, so no chunk carries a lone half.
    if (escapeLength === 6 && /^[dD][89abAB]/.test(raw.slice(consumed + 2, consumed + 4))) {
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
