/**
 * rehype plugin: autolink bare file paths in transcript markdown.
 *
 * Agent providers (notably Claude Code) frequently mention files as plain
 * text (`packages/electron/src/foo.ts`, `/Users/me/foo.ts:42`) rather than as
 * markdown links. `MarkdownRenderer` only turns real markdown links into
 * clickable file-open actions, so those bare mentions render as dead text.
 *
 * This plugin walks the hast tree, finds path-shaped substrings inside text
 * nodes, and wraps them in `<a>` elements carrying a `dataFilePath` property.
 * The renderer's `a` override recognizes that marker and routes the click
 * through `onOpenFile` (which resolves workspace-relative paths via the
 * `workspace:open-file` IPC handler).
 *
 * Detection is deliberately conservative (see `FILE_PATH_RE`):
 * - requires a path separator AND a file extension, so bare `foo.ts`,
 *   `and/or`, version strings like `v1.2.3`, and prose are not linked. The
 *   separator requirement also keeps bare-filename inline code (`` `foo.tsx` ``)
 *   from becoming dead links to `<workspace>/foo.tsx`.
 * - inline code (`<code>`) IS linked — agents most often cite files as
 *   `` `packages/a/foo.ts` ``. Fenced code blocks (`<pre>`) and text already
 *   inside an `<a>` are never touched, so source listings and author-written
 *   links are left alone. (Fenced code lives under `<pre>`, which is skipped,
 *   so any `<code>` the walker reaches is inline.) Inline code that is
 *   entirely one absolute path is linked whole, spaces included (see
 *   `WHOLE_CODE_PATH_RE`).
 *
 * No external unist/hast deps — the runtime package does not ship them — so
 * the tree walk and node types are kept local and minimal.
 */

interface HastText {
  type: 'text';
  value: string;
}

interface HastElement {
  type: 'element';
  tagName: string;
  properties?: Record<string, unknown>;
  children: HastNode[];
}

interface HastRoot {
  type: 'root';
  children: HastNode[];
}

type HastNode = HastText | HastElement | HastRoot | { type: string; children?: HastNode[] };

// Tags whose subtree must not be autolinked: fenced code blocks (`<pre>`, and
// by extension the `<code>` they wrap) and any text already inside a link.
// Inline `<code>` is intentionally NOT skipped — it is the most common way
// agents cite files. Because `<pre>` is skipped here, the walker only ever
// reaches inline `<code>`.
const SKIP_TAGS = new Set(['a', 'pre']);

/**
 * Matches absolute, Windows, and workspace-relative file paths with an
 * optional `:line` / `:line:col` suffix.
 *
 * A match always requires at least one path separator and a final
 * `.<ext>` (1-16 alphanumerics), which keeps bare filenames, prose, and
 * version numbers out. Segment characters are restricted to a path-safe
 * set so trailing sentence punctuation (`.`, `,`, `)`, `:`) is excluded.
 *
 * A match may start with one "@" (`@docs/plan.md`, `@~/x/y.md`), the way a chat
 * box points at a file. `makeAnchor` strips that one leading "@" from the link
 * target; the text on screen keeps it.
 *
 * The extension bound was 8, which silently truncated longer ones: the anchor
 * covered only the first 8 characters and its href pointed at a path that does
 * not exist (`foo.excalidraw` linked as `foo.excalidr`). That hit `.excalidraw`,
 * `.properties`, `.storyboard`, and the iOS `.xcworkspace` / `.entitlements`.
 * The bound is kept — the separator requirement is the main guard, this is
 * belt-and-braces against prose — but widened to cover real extensions.
 *
 * Segment characters were ASCII `\w`, so any path with a non-Latin folder or
 * file name (`C:\Users\Егор\notes\a.md`, `docs/план.md`) was not linked at
 * all. Letters and digits of any script are allowed now (`u` flag).
 */
const FILE_PATH_RE =
  // eslint-disable-next-line no-useless-escape
  /(?<![\p{L}\p{N}_@:./\\-])(@?(?:[A-Za-z]:[\\/]|\\\\|~\/|\.\.?\/|\/)?(?:[\p{L}\p{N}_.@-]+[\\/])+[\p{L}\p{N}_.@-]+\.[A-Za-z0-9]{1,16})(:\d+(?::\d+)?)?/gu;

/**
 * Inline code whose ENTIRE content is one absolute path, where segments may
 * contain single spaces and parentheses (`Program Files (x86)`,
 * `OneDrive - Contoso`).
 *
 * `FILE_PATH_RE` cannot allow spaces — in prose a space is the only boundary
 * it has — so `` `C:\Users\Jane Doe\notes\a.md` `` was linked from `Doe\…`
 * onward, a relative path that does not exist. The inline-code span gives a
 * reliable boundary instead: when the whole span is a path, link all of it.
 * Only absolute paths qualify (so `` `cat src/a.ts` `` is not swallowed), and
 * a space may not be followed by a flag-like `-x` (so
 * `` `/usr/bin/tool --out x.txt` `` is not either). `~/` is left out: the click
 * resolver treats it as workspace-relative, so the link would not open.
 * The first folder of a POSIX path may not contain a space, so a slash command
 * (`` `/implement docs/plan.md` ``) keeps its link to `docs/plan.md`.
 * Anything that does not match falls back to `FILE_PATH_RE`.
 *
 * Known trade-off: a command that starts with an absolute program path and
 * ends in a file argument (`` `/usr/bin/git log src/a.ts` ``) is
 * indistinguishable from a path with spaces and is linked whole. Absolute
 * paths with spaces under a Windows profile are far more common in
 * transcripts than that shape.
 */
const PATH_SEGMENT = String.raw`[\p{L}\p{N}_.@()\-]+(?: (?:- )?[\p{L}\p{N}_.@(][\p{L}\p{N}_.@()\-]*)*`;
const WHOLE_CODE_PATH_RE = new RegExp(
  String.raw`^@?(?:[A-Za-z]:[\\/]|\\\\${PATH_SEGMENT}[\\/]|\/[\p{L}\p{N}_.@()\-]+\/)(?:${PATH_SEGMENT}[\\/])*${PATH_SEGMENT}\.[A-Za-z0-9]{1,16}(?::\d+(?::\d+)?)?$`,
  'u',
);

const WHOLE_FILE_PATH_RE = new RegExp(`^(?:${FILE_PATH_RE.source})$`, 'u');

const RELATIVE_PATH_WITH_SPACES_RE = new RegExp(
  String.raw`^(?:${PATH_SEGMENT}[\\/])+${PATH_SEGMENT}\.[A-Za-z0-9]{1,16}$`,
  'u',
);

/**
 * True when a relative markdown link href has the shape of a file path: one
 * this plugin would autolink, or the same with spaces and parentheses. The
 * link marks where the path ends, so a space is not ambiguous here (#1275).
 */
export function isRelativeFileLinkPath(path: string): boolean {
  return WHOLE_FILE_PATH_RE.test(path) || RELATIVE_PATH_WITH_SPACES_RE.test(path);
}

function makeAnchor(fullMatch: string): HastElement {
  // `@docs/plan.md` is how a chat box points at a file. The "@" is not part of
  // the real path, so the link drops ONE leading "@"; the shown text keeps it.
  // An "@" further in (`node_modules/@types/...`) stays. Trade-off: a path that
  // starts with a scoped package (`@types/node/index.d.ts`) loses its "@" too;
  // a workspace folder whose name starts with "@" is rare.
  const filePath = fullMatch.startsWith('@') ? fullMatch.slice(1) : fullMatch;
  return {
    type: 'element',
    tagName: 'a',
    properties: {
      href: filePath,
      // Marker read by the renderer's `a` override. Carries the match without
      // a leading "@" (path plus any :line:col suffix); the override strips the
      // suffix before handing the path to onOpenFile.
      dataFilePath: filePath,
    },
    children: [{ type: 'text', value: fullMatch }],
  };
}

/**
 * Split a text node's value into a sequence of text/anchor nodes.
 * Returns null when there are no path matches (caller keeps the node as-is).
 */
function splitTextNode(value: string): HastNode[] | null {
  FILE_PATH_RE.lastIndex = 0;
  let match: RegExpExecArray | null = FILE_PATH_RE.exec(value);
  if (!match) return null;

  const out: HastNode[] = [];
  let lastIndex = 0;

  while (match) {
    const start = match.index;
    const fullMatch = match[0];
    if (start > lastIndex) {
      out.push({ type: 'text', value: value.slice(lastIndex, start) });
    }
    out.push(makeAnchor(fullMatch));
    lastIndex = start + fullMatch.length;
    match = FILE_PATH_RE.exec(value);
  }

  if (lastIndex < value.length) {
    out.push({ type: 'text', value: value.slice(lastIndex) });
  }
  return out;
}

/**
 * The path an inline `<code>` element holds when its only child is text that
 * is entirely one absolute path (see `WHOLE_CODE_PATH_RE`), else null.
 */
function wholeCodePath(el: HastElement): string | null {
  const only = el.children.length === 1 ? el.children[0] : null;
  if (!only || only.type !== 'text') return null;
  const value = (only as HastText).value.trim();
  return WHOLE_CODE_PATH_RE.test(value) ? value : null;
}

function processChildren(children: HastNode[]): HastNode[] {
  let mutated = false;
  const result: HastNode[] = [];

  for (const child of children) {
    if (child.type === 'text') {
      const split = splitTextNode((child as HastText).value);
      if (split) {
        result.push(...split);
        mutated = true;
        continue;
      }
      result.push(child);
      continue;
    }

    if (child.type === 'element') {
      const el = child as HastElement;
      const wholePath = el.tagName === 'code' ? wholeCodePath(el) : null;
      if (wholePath) {
        result.push({ ...el, children: [makeAnchor(wholePath)] });
        mutated = true;
        continue;
      }
      // Do not descend into code/pre/existing links — leave their subtree intact.
      if (!SKIP_TAGS.has(el.tagName) && el.children?.length) {
        const nextChildren = processChildren(el.children);
        if (nextChildren !== el.children) {
          result.push({ ...el, children: nextChildren });
          mutated = true;
          continue;
        }
      }
      result.push(child);
      continue;
    }

    // Other container nodes (root never appears here): recurse if it has children.
    const container = child as { type: string; children?: HastNode[] };
    if (container.children?.length) {
      const nextChildren = processChildren(container.children);
      if (nextChildren !== container.children) {
        result.push({ ...container, children: nextChildren } as HastNode);
        mutated = true;
        continue;
      }
    }
    result.push(child);
  }

  return mutated ? result : children;
}

/**
 * rehype plugin entry point. Usage: `rehypePlugins={[rehypeAutolinkFilePaths]}`.
 */
export function rehypeAutolinkFilePaths() {
  return (tree: HastRoot): void => {
    if (tree.children?.length) {
      tree.children = processChildren(tree.children);
    }
  };
}

// Exported for unit tests.
export const __test = { splitTextNode, FILE_PATH_RE, WHOLE_CODE_PATH_RE };
