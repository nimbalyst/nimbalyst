/**
 * Scroll the rich markdown view to the heading a `#fragment` link names.
 *
 * A cross-document heading link (`guide.md#install-steps`) targets a heading,
 * not a line. Headings already carry GitHub-style slug ids
 * (`HeadingAnchorExtension`), so the rich view can scroll straight to the
 * element. The fallback for editors without those ids -- Monaco, and markdown
 * in source mode -- is the heading's source line (`markdownHeadingLine`),
 * which the caller reveals the same way a `:line` link is revealed.
 *
 * The scroll and the brief flash mirror `revealMarkdownLine`, so a heading
 * link and a line link land the same way. Silently does nothing when the
 * heading is not in the document: the file is already open at the top, which
 * is the intended degraded state for a stale link.
 */

import type { LexicalEditor } from 'lexical';

import { slugify } from '../utils/headingSlug';
import { HIGHLIGHT_DURATION_MS, REVEALED_BLOCK_CLASS, SCROLL_MARGIN_TOP } from './revealMarkdownLine';

/** Escape for a `#id` selector; `CSS.escape` when the runtime has it. */
function escapeId(anchor: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(anchor);
  }
  return anchor.replace(/([!"#$%&'()*+,./:;<=>?@[\\\]^`{|}~])/g, '\\$1');
}

export interface RevealMarkdownHeadingOptions {
  editor: LexicalEditor;
  /** The heading slug after `#`, as the link carried it. */
  anchor: string;
}

/** Returns true when a heading element was found and scrolled to. */
export function revealMarkdownHeading({ editor, anchor }: RevealMarkdownHeadingOptions): boolean {
  const root = editor.getRootElement();
  if (!root || !anchor) return false;
  const element = root.querySelector<HTMLElement>(`#${escapeId(anchor)}`);
  if (!element) return false;

  const previousScrollMargin = element.style.scrollMarginTop;
  element.style.scrollMarginTop = SCROLL_MARGIN_TOP;
  element.scrollIntoView({ behavior: 'smooth', block: 'start' });

  element.classList.add(REVEALED_BLOCK_CLASS);
  setTimeout(() => {
    element.style.scrollMarginTop = previousScrollMargin;
    element.classList.remove(REVEALED_BLOCK_CLASS);
  }, HIGHLIGHT_DURATION_MS);

  return true;
}

const HEADING_REGEX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const FENCE_REGEX = /^ {0,3}(`{3,}|~{3,})/;
const MARKDOWN_LINK_REGEX = /!?\[([^\]]*)\]\([^)]*\)/g;

/** The text a heading line renders as, before slugging (link targets dropped). */
function headingText(raw: string): string {
  return raw.replace(MARKDOWN_LINK_REGEX, '$1').replace(/\\(.)/g, '$1').trim();
}

function stripFrontmatter(lines: string[]): number {
  if (lines[0]?.trim() !== '---') return 0;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim() === '---') return i + 1;
  }
  return 0;
}

/**
 * The 1-based line of the ATX heading whose slug matches `anchor`, or null
 * when the document has no such heading. Slugs follow the same rule as the
 * ids `HeadingAnchorExtension` puts on rendered headings (`slugify`, then
 * `-1`, `-2`, ... for a repeated slug, counted over every heading in document
 * order), so a link copied from a heading's anchor finds the same heading
 * here. Lines inside fenced code blocks and the frontmatter are skipped, as
 * in `extractTransclusionSection`.
 */
export function markdownHeadingLine(sourceText: string, anchor: string): number | null {
  const wanted = anchor.toLowerCase();
  if (!wanted) return null;
  const lines = sourceText.replace(/\r\n?/g, '\n').split('\n');
  const bodyStart = stripFrontmatter(lines);
  const taken = new Map<string, number>();
  let fence: string | null = null;
  for (let i = bodyStart; i < lines.length; i++) {
    const line = lines[i]!;
    const fenceMatch = line.match(FENCE_REGEX);
    if (fence) {
      if (fenceMatch && fenceMatch[1]![0] === fence[0] && fenceMatch[1]!.length >= fence.length && line.trim() === fenceMatch[1]) {
        fence = null;
      }
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1]!;
      continue;
    }
    const match = line.match(HEADING_REGEX);
    if (!match) continue;
    const base = slugify(headingText(match[2] ?? ''));
    if (!base) continue;
    let slug = base;
    const count = taken.get(base);
    if (count !== undefined) {
      slug = `${base}-${count + 1}`;
      taken.set(base, count + 1);
    } else {
      taken.set(base, 0);
    }
    if (slug === wanted) return i + 1;
  }
  return null;
}
