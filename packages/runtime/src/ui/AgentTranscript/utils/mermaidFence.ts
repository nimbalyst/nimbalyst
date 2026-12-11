/**
 * Mermaid fences in agent messages (#1904). The transcript renders a
 * `mermaid` fence as a diagram, but only once the fence is closed: while a
 * message streams, the markdown parser closes an open fence at the end of the
 * text, so every token would otherwise re-render a half-written diagram and
 * flash a parse error.
 */

export function isMermaidLanguage(language: string | undefined | null): boolean {
  return typeof language === 'string' && language.trim().toLowerCase() === 'mermaid';
}

// Container prefixes (blockquote markers and list indentation) come before the
// fence characters on both the opening and closing lines.
const CONTAINER_PREFIX_RE = /^[ \t>]*/;
const OPENING_FENCE_RE = /^(`{3,}|~{3,})/;

/**
 * Whether the fenced block at `source[start, end)` (the parser's position for
 * the code node) ends with its own closing fence, rather than having been
 * closed by the end of the text.
 */
export function isFenceClosed(source: string, start: number | undefined, end: number | undefined): boolean {
  if (typeof start !== 'number' || typeof end !== 'number' || end <= start) return false;
  const lines = source.slice(start, end).replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n');
  if (lines.length < 2) return false;
  const opening = OPENING_FENCE_RE.exec(lines[0].replace(CONTAINER_PREFIX_RE, ''));
  if (!opening) return false;
  const fenceChar = opening[1][0];
  const closing = lines[lines.length - 1].replace(CONTAINER_PREFIX_RE, '').trimEnd();
  if (closing.length < opening[1].length) return false;
  for (const ch of closing) {
    if (ch !== fenceChar) return false;
  }
  return true;
}
