import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import type { PluggableList } from 'unified';
import remarkGfm from 'remark-gfm';
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter';
import {
  useTranscriptMarkdownContributions,
  useTranscriptMarkdownStyles,
} from '../contributions';
import { useAtomValue } from 'jotai';
import { isFenceClosed, isMermaidLanguage } from '../utils/mermaidFence';
import { TranscriptMermaidBlock } from './TranscriptMermaidBlock';
import { rehypeTextColorSpans } from '../markdown/rehypeTextColorSpans';
import { isAutolinkableFilePath, rehypeAutolinkFilePaths } from '../markdown/rehypeAutolinkFilePaths';
import { rehypeAutolinkTrackerRefs } from '../markdown/rehypeAutolinkTrackerRefs';
import { rehypeAutolinkSessionRefs } from '../markdown/rehypeAutolinkSessionRefs';
import { TrackerReferenceChip } from '../../../plugins/TrackerLinkPlugin';
import { TRACKER_REFERENCE_URN_SCHEME } from '../../../plugins/TrackerLinkPlugin/TrackerReferenceNode';
import { isTrackerReferenceKey } from '../../../plugins/TrackerLinkPlugin/trackerReferenceHref';
import { trackerIssueKeyPrefixesKeyAtom } from '../../../plugins/TrackerPlugin/trackerDataAtoms';
import { SessionReferenceChip } from '../session/SessionReferenceChip';
import { sessionRefIdsKeyAtom } from '../session/sessionRefAtoms';
import {
  dispatchAppActionHref,
  isAppActionHref,
} from '../../../utils/appActionLinks';
import { copyToClipboard } from '../../../utils/clipboard';
import { MaterialSymbol } from '../../icons/MaterialSymbol';

// Inject MarkdownRenderer styles once (for syntax highlighting, scrollbar, and overflow wrapper)
const injectMarkdownRendererStyles = () => {
  const styleId = 'markdown-renderer-styles';
  if (document.getElementById(styleId)) return;

  const style = document.createElement('style');
  style.id = styleId;
  style.textContent = `
    /* Wrap toggle visibility */
    .wrap-toggle {
      opacity: 0;
      transition: opacity 0.15s ease;
    }
    .overflow-wrapper:hover .wrap-toggle {
      opacity: 1;
    }

    /* Code block copy button visibility */
    .code-block-copy-button {
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.15s ease;
    }
    .code-block-container:hover .code-block-copy-button,
    .code-block-copy-button:focus-visible {
      opacity: 1;
      pointer-events: auto;
    }

    /* Word wrap enabled state */
    .overflow-wrapper.word-wrap-enabled .overflow-content {
      overflow-x: visible;
    }
    .overflow-wrapper.word-wrap-enabled .overflow-content code,
    .overflow-wrapper.word-wrap-enabled .overflow-content pre,
    .overflow-wrapper.word-wrap-enabled .overflow-content div {
      white-space: pre-wrap !important;
      word-break: break-word !important;
      overflow-wrap: break-word !important;
    }

    /* Reset token backgrounds - prevent boxes from default Prism theme */
    .markdown-content .token {
      background: none !important;
    }

    /* Syntax highlighting token colors using CSS variables */
    .markdown-content .token.comment,
    .markdown-content .token.prolog,
    .markdown-content .token.doctype,
    .markdown-content .token.cdata {
      color: var(--nim-text-faint);
      font-style: italic;
    }
    .markdown-content .token.punctuation {
      color: var(--nim-text-muted);
    }
    .markdown-content .token.property,
    .markdown-content .token.tag,
    .markdown-content .token.boolean,
    .markdown-content .token.number,
    .markdown-content .token.constant,
    .markdown-content .token.symbol,
    .markdown-content .token.deleted {
      color: var(--nim-primary);
    }
    .markdown-content .token.selector,
    .markdown-content .token.attr-name,
    .markdown-content .token.string,
    .markdown-content .token.char,
    .markdown-content .token.builtin,
    .markdown-content .token.inserted {
      color: var(--nim-text);
    }
    .markdown-content .token.operator,
    .markdown-content .token.entity,
    .markdown-content .token.url,
    .markdown-content .language-css .token.string,
    .markdown-content .style .token.string {
      color: var(--nim-text-muted);
    }
    .markdown-content .token.atrule,
    .markdown-content .token.attr-value,
    .markdown-content .token.keyword {
      color: var(--nim-primary);
      font-weight: 500;
    }
    .markdown-content .token.function,
    .markdown-content .token.class-name {
      color: var(--nim-text);
      font-weight: 500;
    }
    .markdown-content .token.regex,
    .markdown-content .token.important,
    .markdown-content .token.variable {
      color: var(--nim-primary);
    }

    /* Code block scrollbar styling */
    .markdown-content pre[class*="language-"]::-webkit-scrollbar {
      height: 8px;
    }
    .markdown-content pre[class*="language-"]::-webkit-scrollbar-track {
      background: var(--nim-bg-secondary);
      border-radius: 4px;
    }
    .markdown-content pre[class*="language-"]::-webkit-scrollbar-thumb {
      background: var(--nim-scrollbar-thumb);
      border-radius: 4px;
    }
    .markdown-content pre[class*="language-"]::-webkit-scrollbar-thumb:hover {
      background: var(--nim-scrollbar-thumb-hover);
    }
  `;
  document.head.appendChild(style);
};

// Initialize styles on module load
if (typeof document !== 'undefined') {
  injectMarkdownRendererStyles();
}

// Wrap preference for transcript code blocks, persisted across remounts.
// react-markdown re-renders on every streaming chunk and reconciles by
// sibling index, not content, so a code block whose position shifts (a new
// paragraph appears above it, a message appends, etc.) gets unmounted and
// remounted with fresh local state. That's the "wrap deselects itself"
// symptom.
//
// Identity is keyed by `${messageId}:${nodeOffset}`. The message id is
// passed in from MessageSegment; node.position.start.offset comes from
// react-markdown's override API and is the byte offset of the code fence
// in the original markdown source. Together they're stable from first
// render through end of stream, which closes the early-streaming hole
// that a content-prefix key would leave open. Falls back to a counter
// for callers that don't have a message id (NewFilePreview, tool result
// renderers, etc.) so the cache still helps in those paths without
// risking cross-message bleed (counter values are uniquely allocated
// per mount, so the only carrier of state restoration in the fallback
// path is the same-instance re-render case).
const WRAP_PREFERENCE_CAP = 200;
const wrapPreferenceByKey = new Map<string, boolean>();

function setWrapPreference(key: string, value: boolean) {
  if (!key) return;
  if (wrapPreferenceByKey.has(key)) {
    wrapPreferenceByKey.delete(key);
  } else if (wrapPreferenceByKey.size >= WRAP_PREFERENCE_CAP) {
    const firstKey = wrapPreferenceByKey.keys().next().value;
    if (firstKey !== undefined) wrapPreferenceByKey.delete(firstKey);
  }
  wrapPreferenceByKey.set(key, value);
}

let _wrapFallbackCounter = 0;
function nextFallbackKey(): string {
  _wrapFallbackCounter += 1;
  return `cb:fallback:${_wrapFallbackCounter}`;
}

const COPY_LABEL_RESET_DELAY_MS = 1500;

// Hover-visible "Copy" button rendered in the corner of a fenced code block.
// Relies on the nearest ancestor with class `code-block-container` for hover
// visibility (see injected styles above) - callers must provide that ancestor.
// Sized to fit inside a single-line block, which is only 27px tall - a larger
// button would hang out of its bottom edge.
const CodeBlockCopyButton: React.FC<{ codeString: string }> = ({ codeString }) => {
  const [copied, setCopied] = useState(false);
  const resetTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (resetTimeoutRef.current) clearTimeout(resetTimeoutRef.current);
    };
  }, []);

  const handleCopy = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await copyToClipboard(codeString);
    } catch (err) {
      console.error('Failed to copy code block:', err);
      return;
    }
    // react-markdown can remount this block mid-stream (see OverflowWrapper
    // comments below), so the click's own instance may already be gone.
    if (!isMountedRef.current) return;
    setCopied(true);
    if (resetTimeoutRef.current) clearTimeout(resetTimeoutRef.current);
    resetTimeoutRef.current = setTimeout(() => {
      if (isMountedRef.current) setCopied(false);
    }, COPY_LABEL_RESET_DELAY_MS);
  }, [codeString]);

  return (
    <button
      type="button"
      className={`code-block-copy-button p-0.5 rounded-md bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] cursor-pointer transition-all flex items-center justify-center hover:bg-[var(--nim-bg-hover)]`}
      data-testid="code-block-copy-button"
      onClick={handleCopy}
      title="Copy code"
      aria-label={copied ? 'Copied' : 'Copy code'}
    >
      <MaterialSymbol
        icon={copied ? 'check' : 'content_copy'}
        size={14}
        className={copied ? 'text-[var(--nim-success)]' : 'text-[var(--nim-text-faint)]'}
      />
    </button>
  );
};

// Lightweight hover container for single-line code blocks (no overflow
// measurement needed - just hosts the copy button in the corner).
// Like OverflowWrapper this container fills the row rather than hugging the
// code: a one-line block that shrink-wraps its text leaves the button crammed
// against the last character. The button sits *inside* the block, in room
// reserved by the right padding on the code element itself (see codeStyle), so
// the block's background runs behind it and no text is ever covered.
const CodeBlockContainer: React.FC<{
  children: React.ReactNode;
  codeString: string;
}> = ({ children, codeString }) => (
  <div className="code-block-container relative block max-w-full">
    {children}
    {/* Vertically centred rather than pinned to the top: the block is only one
        line tall, so centring is what gives the button even margins. */}
    <div className="absolute right-1 top-0 bottom-0 flex items-center">
      <CodeBlockCopyButton codeString={codeString} />
    </div>
  </div>
);

// Wrapper for any element that might overflow horizontally.
// Uses IntersectionObserver to defer scrollWidth measurement until visible,
// and ResizeObserver to re-check on size changes - avoids forced reflow during
// initial session load when many code blocks render off-screen.
const OverflowWrapper: React.FC<{
  children: React.ReactNode;
  /** Stable id for wrap-preference persistence across remounts. Compose
   *  from messageId + AST node offset at the call site. */
  persistKey?: string;
  /** Raw code text for the hover-visible copy button. */
  codeString: string;
}> = ({ children, persistKey, codeString }) => {
  // Freeze the key once per mount so the same wrap-preference slot is used
  // for the lifetime of this instance. Re-mounts re-evaluate useMemo and
  // pick up the persisted preference (if any) for the resolved key.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const wrapKey = useMemo(() => persistKey || nextFallbackKey(), []);
  const [wordWrap, setWordWrapState] = useState<boolean>(
    () => wrapPreferenceByKey.get(wrapKey) ?? false
  );
  const setWordWrap = useCallback((next: boolean) => {
    setWordWrapState(next);
    setWrapPreference(wrapKey, next);
  }, [wrapKey]);
  const [isOverflowing, setIsOverflowing] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const hasBeenVisible = useRef(false);

  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;

    const checkOverflow = () => {
      if (contentRef.current) {
        setIsOverflowing(contentRef.current.scrollWidth > contentRef.current.clientWidth + 1);
      }
    };

    // Only measure once visible - avoids forced reflow for off-screen code blocks
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          hasBeenVisible.current = true;
          checkOverflow();
        }
      },
      { rootMargin: '100px' }
    );
    io.observe(el);

    // Re-check on resize (only when already visible)
    const ro = new ResizeObserver(() => {
      if (hasBeenVisible.current) {
        checkOverflow();
      }
    });
    ro.observe(el);

    return () => {
      io.disconnect();
      ro.disconnect();
    };
  }, [children]);

  return (
    <div className={`overflow-wrapper code-block-container relative ${wordWrap ? 'word-wrap-enabled' : ''}`}>
      <div ref={contentRef} className="overflow-content max-w-full overflow-x-auto whitespace-pre">
        {children}
      </div>
      {/* top-3, not top-1: the code block carries a 0.5rem top margin, so a
          4px inset would float the controls above its rounded top edge. */}
      <div className="absolute top-3 right-1 flex items-center gap-1">
        {(isOverflowing || wordWrap) && (
          <label className="wrap-toggle flex items-center gap-1 text-[0.6875rem] text-[var(--nim-text-faint)] cursor-pointer select-none bg-[var(--nim-bg-secondary)] p-1.5 rounded-md border border-[var(--nim-border)]">
            <input
              type="checkbox"
              checked={wordWrap}
              onChange={(e) => setWordWrap(e.target.checked)}
              className="w-3 h-3 m-0 cursor-pointer accent-[var(--nim-primary)]"
            />
            <span className="leading-none">Wrap</span>
          </label>
        )}
        <CodeBlockCopyButton codeString={codeString} />
      </div>
    </div>
  );
};

/** Matches a UUID (v4-style hex with dashes) used as session reference hrefs. */
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface MarkdownRendererProps {
  content: string;
  isUser?: boolean;
  isSystemMessage?: boolean;
  /** Optional: Open local file links directly in the editor. `location` carries
   *  the `:line[:col]` suffix when the link had one, so the editor can scroll
   *  there instead of opening at the top. */
  onOpenFile?: (filePath: string, location?: TranscriptFileLocation) => void;
  /**
   * @deprecated Session UUID references now render as a `SessionReferenceChip`
   * that opens the session via the `open-ai-session` event. Still accepted so
   * existing callers typecheck; no longer used for link handling.
   */
  onOpenSession?: (sessionId: string) => void;
  /** Optional: Stable identifier (typically the message id) used to scope
   *  per-block UI preferences (e.g. the OverflowWrapper Wrap toggle) so
   *  preferences survive react-markdown remounts during streaming. */
  messageId?: string | number;
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function stripQueryAndHash(value: string): string {
  let result = value;
  const hashIndex = result.indexOf('#');
  if (hashIndex >= 0) {
    result = result.slice(0, hashIndex);
  }
  const queryIndex = result.indexOf('?');
  if (queryIndex >= 0) {
    result = result.slice(0, queryIndex);
  }
  return result;
}

/**
 * Split a `#heading` fragment off a link href, decoded; `anchor` is
 * undefined when the link had no fragment (or an empty one). The fragment is
 * the GitHub-style heading slug, so it is kept verbatim after decoding --
 * callers match it against the slug ids the editor puts on headings.
 */
function splitHeadingFragment(value: string): { base: string; anchor?: string } {
  const hashIndex = value.indexOf('#');
  if (hashIndex < 0) return { base: value };
  const raw = value.slice(hashIndex + 1);
  const anchor = safeDecodeURIComponent(raw);
  return { base: value.slice(0, hashIndex), ...(anchor ? { anchor } : {}) };
}

/** A position inside a file, as carried by a `:42` / `:42:7` link suffix. */
export interface TranscriptFileLocation {
  /** 1-based line. Absent when the link carried only a `#heading` anchor. */
  line?: number;
  /** 1-based column. Honored by Monaco; the rich markdown view is block-granular. */
  column?: number;
  /** Heading slug after `#` (`guide.md#install-steps`), when the link had one. */
  anchor?: string;
}

/** A file reference from the transcript, with the location suffix parsed out. */
export interface TranscriptFileTarget {
  path: string;
  line?: number;
  column?: number;
  /** Heading slug after `#` (`guide.md#install-steps`), when the link had one. */
  anchor?: string;
}

/** Narrow a target to its location, or undefined when the link carried neither a line nor an anchor. */
export function transcriptFileLocation(
  target: TranscriptFileTarget | null | undefined,
): TranscriptFileLocation | undefined {
  if (!target) return undefined;
  if (target.line === undefined && target.anchor === undefined) return undefined;
  return {
    ...(target.line !== undefined ? { line: target.line } : {}),
    ...(target.column !== undefined ? { column: target.column } : {}),
    ...(target.anchor !== undefined ? { anchor: target.anchor } : {}),
  };
}

/**
 * Upper bound on an accepted line number. Anything past this is a false
 * positive (a port, a timestamp, a hash fragment) rather than a real location,
 * so it is rejected here rather than being carried to an editor that would
 * clamp it to the last line and scroll somewhere arbitrary.
 */
const MAX_PLAUSIBLE_LINE = 10_000_000;

function isPlausibleLocation(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= MAX_PLAUSIBLE_LINE;
}

/**
 * Split a `/path/file.ts:42` or `/path/file.ts:42:7` reference into its path
 * and location. Anchored to the end, so a Windows drive colon (`D:/work/x.ts`)
 * is never mistaken for a line number.
 */
function parseLineAndColumnSuffix(filePath: string): TranscriptFileTarget {
  const match = filePath.match(/:(\d+)(?::(\d+))?$/);
  if (!match) return { path: filePath };

  const line = Number(match[1]);
  const column = match[2] === undefined ? undefined : Number(match[2]);
  const path = filePath.slice(0, match.index);

  if (!isPlausibleLocation(line)) return { path };

  return {
    path,
    line,
    ...(column !== undefined && isPlausibleLocation(column) ? { column } : {}),
  };
}

function isAbsoluteFilePath(filePath: string): boolean {
  return (
    filePath.startsWith('/') ||
    /^[A-Za-z]:[\\/]/.test(filePath) ||
    filePath.startsWith('\\\\')
  );
}

/**
 * Drop `.` segments and fold `dir/..` pairs in a relative path
 * (`./notes.md` -> `notes.md`), so once the host joins it to the session's
 * directory it is the same string as the file's absolute path, and both links
 * open one tab. Leading `..` segments stay: only the host knows the directory
 * they climb out of.
 */
function collapseDotSegments(relativePath: string): string {
  const segments: string[] = [];
  for (const segment of relativePath.split(/[\\/]/)) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..' && segments.length > 0 && segments[segments.length - 1] !== '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join('/');
}

/**
 * Matches a Windows drive-letter absolute path, tolerating a single spurious
 * leading slash (`/D:/...`) that some link sources prepend. Capture group 1 is
 * the normalized path without the leading slash (e.g. `D:/work/foo.pas`).
 */
const WINDOWS_DRIVE_PATH_RE = /^\/?([A-Za-z]:[\\/].*)$/;

/**
 * react-markdown's `defaultUrlTransform` treats a Windows drive letter (`D:`)
 * as a URL scheme. Since `d:` isn't an allowed protocol it blanks the href to
 * `''`, which made Windows file links render as `<a href="">` and open a blank
 * window on click (GitHub #744). It likewise blanks `file://` URLs (which
 * `resolveTranscriptFileTargetFromHref` already handles) and our `nimbalyst://`
 * tracker reference URNs, which made `[NIM-123](nimbalyst://NIM-123)` and
 * `[notes.md](file:///path/to/notes.md)` links fall through to a blank `<a>`
 * and open an empty window on click. Preserve Windows absolute paths, `file://`
 * URLs, and internal nimbalyst links verbatim, and delegate everything else to
 * the default so `javascript:`/`data:` links stay sanitized.
 */
export function transcriptUrlTransform(url: string): string {
  const trimmed = url.trim();
  if (
    WINDOWS_DRIVE_PATH_RE.test(url) ||
    url.startsWith('\\\\') ||
    trimmed.startsWith(TRACKER_REFERENCE_URN_SCHEME) ||
    /^file:\/\//i.test(trimmed)
  ) {
    return url;
  }
  return defaultUrlTransform(url);
}

/**
 * Returns the tracker reference key for a `nimbalyst://<key>` href, or null.
 */
export function parseTrackerReferenceHref(href?: string): string | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!trimmed.startsWith(TRACKER_REFERENCE_URN_SCHEME)) return null;
  const key = trimmed.slice(TRACKER_REFERENCE_URN_SCHEME.length);
  return isTrackerReferenceKey(key) ? key : null;
}

/**
 * Resolve href to an openable local file path when it looks like a filesystem link.
 * Returns null for non-file/external links.
 *
 * Path-only view of `resolveTranscriptFileTargetFromHref`, kept because most
 * callers only ever need somewhere to open.
 */
export function resolveTranscriptFilePathFromHref(href?: string): string | null {
  return resolveTranscriptFileTargetFromHref(href)?.path ?? null;
}

/**
 * Resolve href to an openable local file path plus any `:line[:col]` suffix, so
 * a link like `/abs/notes.md:653` can land on line 653 rather than the top,
 * and any `#heading` fragment, so a link like `guide.md#install-steps` can
 * scroll to that heading instead of opening at the top (#2084). The fragment
 * is carried on the target as `anchor`; same-document `#...` links return null
 * here, as before -- the app-level click handler scrolls those in place.
 * A relative href that looks like a file path (`local-dev/plans/x.md`) comes
 * back relative, for the host to resolve against the session's directory.
 * Returns null for non-file/external links.
 */
export function resolveTranscriptFileTargetFromHref(
  href?: string,
  allowRelative = false,
): TranscriptFileTarget | null {
  if (!href) return null;

  const trimmedHref = href.trim();
  if (!trimmedHref || trimmedHref.startsWith('#')) {
    return null;
  }

  // Split the `#heading` fragment off first: `stripQueryAndHash` below drops
  // it, and the line suffix is parsed from the fragment-free remainder.
  const { base: hrefWithoutFragment, anchor } = splitHeadingFragment(trimmedHref);

  let candidate = hrefWithoutFragment;

  if (/^file:\/\//i.test(hrefWithoutFragment)) {
    try {
      const parsedUrl = new URL(hrefWithoutFragment);
      candidate = safeDecodeURIComponent(stripQueryAndHash(parsedUrl.pathname));
      // file:///C:/Users/... => /C:/Users/... (normalize for Windows absolute path)
      if (/^\/[A-Za-z]:[\\/]/.test(candidate)) {
        candidate = candidate.slice(1);
      }
    } catch {
      return null;
    }
  } else {
    // A Windows drive-letter absolute path (`D:\...`, `D:/...`, or the
    // leading-slash-mangled `/D:/...`) superficially looks like a URI with a
    // `d:` scheme. Detect and normalize it (dropping the spurious leading
    // slash) before the external-scheme rejection below, otherwise these
    // links are treated as external URLs and open a blank window (#744).
    const windowsDrive = hrefWithoutFragment.match(WINDOWS_DRIVE_PATH_RE);
    if (windowsDrive) {
      candidate = safeDecodeURIComponent(stripQueryAndHash(windowsDrive[1]));
    } else {
      // Keep web links (https:, mailto:, etc.) as external links.
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(hrefWithoutFragment)) {
        return null;
      }
      candidate = safeDecodeURIComponent(stripQueryAndHash(hrefWithoutFragment));
    }
  }

  const parsed = parseLineAndColumnSuffix(candidate);
  let cleanedPath = parsed.path;
  if (!cleanedPath) {
    return null;
  }

  // Claude Code emits markdown links of the form
  // `/abs/path/<real absolute path>` (e.g.
  // `/abs/path/C:/Users/foo/file.ts:42` on Windows or
  // `/abs/path//Users/foo/file.ts:42` on macOS). The `/abs/path/`
  // prefix is a Claude Code marker, not a real filesystem segment;
  // strip it so the rest of the renderer routes the link through
  // `workspace:open-file` with the actual on-disk path. Fixes #240.
  const hasAbsPathMarker = cleanedPath.startsWith('/abs/path/');
  if (hasAbsPathMarker) {
    cleanedPath = cleanedPath.slice('/abs/path/'.length);
  }

  if (!isAbsoluteFilePath(cleanedPath)) {
    // A relative href (`local-dev/plans/x.md`, `./notes.md`) is a file link
    // when it has the shape a bare path needs to be autolinked. It stays
    // relative, like an autolinked path: the host joins it to the session's
    // directory. A relative remainder of the marker above is not such a link.
    if (hasAbsPathMarker || (!allowRelative && !isAutolinkableFilePath(cleanedPath))) return null;
    cleanedPath = collapseDotSegments(cleanedPath);
  }

  return {
    path: cleanedPath,
    ...(parsed.line !== undefined ? { line: parsed.line } : {}),
    ...(parsed.column !== undefined ? { column: parsed.column } : {}),
    ...(anchor !== undefined ? { anchor } : {}),
  };
}

// Memoized: every new transcript message re-renders the visible rows, and
// re-parsing each row's unchanged markdown dominated that render.
export const MarkdownRenderer = React.memo(function MarkdownRenderer({
  content,
  isUser = false,
  isSystemMessage = false,
  onOpenFile,
  messageId
}: MarkdownRendererProps) {
  // Stable per-block key for the OverflowWrapper wrap-preference cache.
  // Combines the message id (so different messages can never share a slot)
  // with the source-position offset of the code-fence node in the parsed
  // markdown AST (so different blocks within the same message also don't
  // share). react-markdown 10 passes the AST node to each override.
  const codeBlockPersistKey = useCallback((node: unknown): string | undefined => {
    if (messageId == null) return undefined;
    const offset = (node as { position?: { start?: { offset?: number } } } | null | undefined)
      ?.position?.start?.offset;
    if (typeof offset !== 'number') return undefined;
    return `cb:${String(messageId)}:${offset}`;
  }, [messageId]);
  const trackerReferencePreviewKey = useCallback(
    (node: unknown, referenceKey: string): string | undefined => {
      if (messageId == null) return undefined;
      const offset = (node as { position?: { start?: { offset?: number } } } | null | undefined)
        ?.position?.start?.offset;
      return `tracker:${String(messageId)}:${String(offset ?? 'unknown')}:${referenceKey}`;
    },
    [messageId],
  );

  // Extension-contributed markdown plugins/components are merged on top of
  // the core baseline. The transcript registry handles deduping styles and
  // keeps the React tree subscribed to extension enable/disable events.
  const contributions = useTranscriptMarkdownContributions();
  useTranscriptMarkdownStyles(contributions.styles);

  // Core ships only `remark-gfm` as the baseline; KaTeX, syntax themes, and
  // any other domain-specific behavior now arrives via the transcript
  // markdown contribution registry (see
  // `packages/extensions/math` for the canonical KaTeX contributor).
  const remarkPlugins = useMemo<PluggableList>(
    () => [remarkGfm, ...contributions.remarkPlugins] as PluggableList,
    [contributions.remarkPlugins],
  );
  // Distinct issue-key prefixes actually used in this workspace (e.g. `NIM`),
  // so bare tracker keys in prose auto-link without matching `UTF-8`-style
  // tokens. A joined string, so this re-renders only when the set of prefixes
  // changes, not on every tracker-store update.
  const trackerPrefixKey = useAtomValue(trackerIssueKeyPrefixesKeyAtom);
  // Known session ids so bare UUIDs in prose/tool results auto-link to a chip
  // without turning unrelated UUIDs into dead session links. A joined string,
  // so session metadata churn during a streaming turn does not re-render every
  // markdown block in the transcript.
  const sessionIdKey = useAtomValue(sessionRefIdsKeyAtom);
  const rehypePlugins = useMemo<PluggableList>(
    () => [
      // Colored text (`<span style="color: ...">`) renders styled; other raw
      // HTML stays literal text. First, so text inside a span still autolinks.
      rehypeTextColorSpans,
      // Autolink bare file paths into clickable file-open links. Only useful
      // when there is a file-open handler to route the click to.
      ...(onOpenFile ? [rehypeAutolinkFilePaths] : []),
      // Autolink bare tracker keys (`NIM-123`) into live status chips, gated on
      // the prefixes this workspace actually uses.
      ...(trackerPrefixKey
        ? [[rehypeAutolinkTrackerRefs, { prefixes: trackerPrefixKey.split(',') }]]
        : []),
      // Autolink bare session UUIDs into live session chips, gated on the set
      // of known session ids.
      ...(sessionIdKey
        ? [[rehypeAutolinkSessionRefs, { sessionIds: sessionIdKey.split(',') }]]
        : []),
      ...contributions.rehypePlugins,
    ] as PluggableList,
    [contributions.rehypePlugins, onOpenFile, trackerPrefixKey, sessionIdKey],
  );

  // Read by the `code` override, which is built once per instance, to tell a
  // closed mermaid fence from one still streaming (#1904).
  const contentRef = useRef(content);
  contentRef.current = content;

  // Built once per instance. A new override function per render is a new
  // component type to React, which remounts every element of the message.
  const components = useMemo<Components>(() => ({
    // Code blocks with syntax highlighting
    code({ node, inline, className, children, isCodeBlock, ...props }: any) {
      const match = /language-(\w+)/.exec(className || '');
      const language = match ? match[1] : '';
      const codeString = String(children).replace(/\n$/, '');
      const isSingleLine = !codeString.includes('\n');
      // react-markdown v9+ dropped the `inline` prop, so it's never set;
      // `isCodeBlock` is injected by the `pre` override below and is the
      // only reliable signal that this `<code>` came from a ``` fence
      // rather than a `single-backtick` inline span - used to gate the
      // hover-visible copy button to fenced blocks only.
      const isFencedBlock = Boolean(isCodeBlock);

      // True inline code (backticks in text)
      if (inline) {
        return (
          <code
            className={className}
            style={{
              backgroundColor: 'var(--nim-bg-tertiary)',
              padding: '0.125rem 0.375rem',
              borderRadius: '0.25rem',
              fontSize: '0.875em',
              fontFamily: 'var(--font-mono, monospace)',
              color: 'var(--nim-text)'
            }}
            {...props}
          >
            {children}
          </code>
        );
      }

      // Only a fenced single-line block carries a copy button, so only it
      // reserves room on the right for one. Inline spans reach this same
      // style (the `inline` branch above is dead - react-markdown v9+
      // never sets the prop) and must keep their tight padding.
      const reservesCopyButtonRoom = isFencedBlock && isSingleLine;
      const codeStyle: React.CSSProperties = {
        backgroundColor: 'var(--nim-bg-tertiary)',
        // 2rem clears the 20px button plus its 4px inset - reserved
        // permanently so hovering never resizes the block.
        padding: reservesCopyButtonRoom
          ? '0.25rem 2rem 0.25rem 0.5rem'
          // Keep multiline controls above the text, including when a
          // long first line scrolls underneath their right-hand edge.
          : isSingleLine ? '0.25rem 0.5rem' : '2.25rem 0.75rem 0.75rem',
        borderRadius: isSingleLine ? '0.25rem' : '0.375rem',
        fontSize: '0.8125rem',
        lineHeight: isSingleLine ? '1.4' : '1.5',
        margin: isSingleLine ? 0 : '0.5rem 0'
      };

      // Mermaid fence: a diagram once the fence is closed (#1904).
      if (isFencedBlock && isMermaidLanguage(language)) {
        const position = (node as { position?: { start?: { offset?: number }; end?: { offset?: number } } } | undefined)?.position;
        return (
          <TranscriptMermaidBlock
            source={codeString}
            closed={isFenceClosed(contentRef.current, position?.start?.offset, position?.end?.offset)}
          />
        );
      }

      // Code block with language - use syntax highlighting
      if (language) {
        const syntaxBlock = (
          <SyntaxHighlighter
            style={{} as any}
            customStyle={codeStyle}
            language={language}
            PreTag="div"
            codeTagProps={{
              style: {
                fontFamily: 'var(--font-mono, monospace)',
                fontSize: 'inherit',
                background: 'none'
              }
            }}
            {...props}
          >
            {codeString}
          </SyntaxHighlighter>
        );
        if (!isFencedBlock) return syntaxBlock;
        return isSingleLine
          ? <CodeBlockContainer codeString={codeString}>{syntaxBlock}</CodeBlockContainer>
          : (
            <OverflowWrapper persistKey={codeBlockPersistKey(node)} codeString={codeString}>
              {syntaxBlock}
            </OverflowWrapper>
          );
      }

      // Code block without language
      const codeBlock = (
        <code
          className={className}
          style={{
            // Fenced blocks fill the row so the copy button has room;
            // inline spans must stay inline or they break the sentence.
            display: isFencedBlock || !isSingleLine ? 'block' : 'inline-block',
            ...codeStyle,
            fontFamily: 'var(--font-mono, monospace)',
            color: 'var(--nim-text)'
          }}
          {...props}
        >
          {children}
        </code>
      );
      if (!isFencedBlock) return codeBlock;
      return isSingleLine
        ? <CodeBlockContainer codeString={codeString}>{codeBlock}</CodeBlockContainer>
        : (
          <OverflowWrapper persistKey={codeBlockPersistKey(node)} codeString={codeString}>
            {codeBlock}
          </OverflowWrapper>
        );
    },
    // Remove the default `<pre>` wrapper - styling is handled in the code
    // component - but tag the surviving `<code>` child as a fenced block
    // first. react-markdown only wraps fenced (```) code in `<pre>`;
    // single-backtick inline code renders bare, so this is the only
    // reliable way left to tell them apart (see `isFencedBlock` above).
    pre: ({ children }) => (
      <>
        {React.Children.map(children, (child) =>
          // Only tag component children (the `code` override's output), never a
          // raw host element - cloning a custom prop onto e.g. a plain `<pre><div>`
          // from a future plugin would trip React's unrecognized-DOM-prop warning.
          React.isValidElement(child) && typeof child.type !== 'string'
            ? React.cloneElement(child as React.ReactElement<any>, { isCodeBlock: true } as any)
            : child
        )}
      </>
    ),
    // Headings
    h1: ({ node: _node, children, style, ...props }: any) => (
      <h1 {...props} style={{
        fontSize: '1.875rem',
        fontWeight: 700,
        marginTop: '1.5rem',
        marginBottom: '1rem',
        color: 'var(--nim-text)',
        borderBottom: '1px solid var(--nim-border)',
        paddingBottom: '0.5rem',
        ...(style || {})
      }}>
        {children}
      </h1>
    ),
    h2: ({ node: _node, children, style, ...props }: any) => (
      <h2 {...props} style={{
        fontSize: '1.5rem',
        fontWeight: 600,
        marginTop: '1.25rem',
        marginBottom: '0.75rem',
        color: 'var(--nim-text)',
        ...(style || {})
      }}>
        {children}
      </h2>
    ),
    h3: ({ node: _node, children, style, ...props }: any) => (
      <h3 {...props} style={{
        fontSize: '1.25rem',
        fontWeight: 600,
        marginTop: '1rem',
        marginBottom: '0.5rem',
        color: 'var(--nim-text)',
        ...(style || {})
      }}>
        {children}
      </h3>
    ),
    h4: ({ node: _node, children, style, ...props }: any) => (
      <h4 {...props} style={{
        fontSize: '1.125rem',
        fontWeight: 600,
        marginTop: '1rem',
        marginBottom: '0.5rem',
        color: 'var(--nim-text)',
        ...(style || {})
      }}>
        {children}
      </h4>
    ),
    h5: ({ node: _node, children, style, ...props }: any) => (
      <h5 {...props} style={{
        fontSize: '1rem',
        fontWeight: 600,
        marginTop: '0.75rem',
        marginBottom: '0.5rem',
        color: 'var(--nim-text)',
        ...(style || {})
      }}>
        {children}
      </h5>
    ),
    h6: ({ node: _node, children, style, ...props }: any) => (
      <h6 {...props} style={{
        fontSize: '0.875rem',
        fontWeight: 600,
        marginTop: '0.75rem',
        marginBottom: '0.5rem',
        color: 'var(--nim-text)',
        ...(style || {})
      }}>
        {children}
      </h6>
    ),
    // Paragraphs
    p: ({ node: _node, children, style, ...props }: any) => (
      <p {...props} style={{
        marginTop: '0.5rem',
        marginBottom: '0.5rem',
        lineHeight: '1.625',
        color: 'var(--nim-text)',
        ...(isUser && { whiteSpace: 'pre-wrap' }),
        ...(style || {})
      }}>
        {children}
      </p>
    ),
    // Links
    a: ({ href, children, node, style, ...props }: any) => {
      const appActionLink = isAppActionHref(href);
      // Tracker reference links (`nimbalyst://NIM-123`) render as a live
      // status chip instead of an anchor.
      const trackerKey = parseTrackerReferenceHref(href);
      if (trackerKey) {
        return (
          <TrackerReferenceChip
            referenceKey={trackerKey}
            previewStateKey={trackerReferencePreviewKey(node, trackerKey)}
          />
        );
      }
      // Session references (a bare session UUID href) render as a live
      // session chip that resolves the title/phase and opens the session
      // on click. Autolinked bare UUIDs and author-written UUID links both
      // land here.
      const sessionRefId =
        href && SESSION_UUID_RE.test(href.trim()) ? href.trim() : null;
      if (sessionRefId) {
        return <SessionReferenceChip sessionId={sessionRefId} />;
      }
      // Paths wrapped by `rehypeAutolinkFilePaths` carry a marker with the
      // raw match (possibly with a :line:col suffix). They may be
      // workspace-relative; they are taken as matched, not through the
      // markdown-href resolver, with the location suffix stripped before
      // opening.
      const autolinkedPath = node?.properties?.dataFilePath as string | undefined;
      const resolvedAutolink =
        onOpenFile && autolinkedPath ? parseLineAndColumnSuffix(autolinkedPath) : null;
      const fileTarget =
        resolvedAutolink ?? (onOpenFile ? resolveTranscriptFileTargetFromHref(href) : null);
      const filePath = fileTarget?.path ?? null;
      // Context actions also accept relative markdown hrefs without changing
      // which links the existing left-click handler opens in the editor.
      const contextMenuPath = filePath ?? (onOpenFile
        ? resolveTranscriptFileTargetFromHref(href, true)?.path
        : undefined);
      const isInternalLink = Boolean(filePath) || appActionLink;
      return (
        <a
          {...props}
          href={href}
          data-transcript-file-path={contextMenuPath}
          target={isInternalLink ? undefined : '_blank'}
          rel={isInternalLink ? undefined : 'noopener noreferrer'}
          onClick={(event) => {
            if (appActionLink) {
              event.preventDefault();
              event.stopPropagation();
              dispatchAppActionHref(href);
              return;
            }
            if (filePath && onOpenFile) {
              event.preventDefault();
              onOpenFile(filePath, transcriptFileLocation(fileTarget));
            }
          }}
          style={{
            color: 'var(--nim-primary)',
            textDecoration: 'underline',
            cursor: 'pointer',
            ...(style || {})
          }}
        >
          {children}
        </a>
      );
    },
    // Lists
    ul: ({ node: _node, children, style, ...props }: any) => (
      <ul {...props} style={{
        marginTop: '0.5rem',
        marginBottom: '0.5rem',
        paddingLeft: '1.5rem',
        listStyleType: 'disc',
        color: 'var(--nim-text)',
        ...(style || {})
      }}>
        {children}
      </ul>
    ),
    ol: ({ node: _node, children, style, ...props }: any) => (
      <ol {...props} style={{
        marginTop: '0.5rem',
        marginBottom: '0.5rem',
        paddingLeft: '1.5rem',
        listStyleType: 'decimal',
        color: 'var(--nim-text)',
        ...(style || {})
      }}>
        {children}
      </ol>
    ),
    li: ({ node: _node, children, style, ...props }: any) => (
      <li {...props} style={{
        marginTop: '0.25rem',
        marginBottom: '0.25rem',
        lineHeight: '1.625',
        ...(style || {})
      }}>
        {children}
      </li>
    ),
    // Blockquotes
    blockquote: ({ node: _node, children, style, ...props }: any) => (
      <blockquote {...props} style={{
        borderLeft: '4px solid var(--nim-border)',
        paddingLeft: '1rem',
        marginLeft: '0',
        marginTop: '0.75rem',
        marginBottom: '0.75rem',
        color: 'var(--nim-text-muted)',
        fontStyle: 'italic',
        ...(style || {})
      }}>
        {children}
      </blockquote>
    ),
    // Tables
    table: ({ node: _node, children, style, ...props }: any) => (
      <div style={{ overflowX: 'auto', marginTop: '0.75rem', marginBottom: '0.75rem' }}>
        <table {...props} style={{
          width: '100%',
          borderCollapse: 'collapse',
          fontSize: '0.875rem',
          border: '1px solid var(--nim-border)',
          ...(style || {})
        }}>
          {children}
        </table>
      </div>
    ),
    thead: ({ node: _node, children, style, ...props }: any) => (
      <thead {...props} style={{
        backgroundColor: 'var(--nim-bg-secondary)',
        borderBottom: '2px solid var(--nim-border)',
        ...(style || {})
      }}>
        {children}
      </thead>
    ),
    tbody: ({ node: _node, children, style, ...props }: any) => (
      <tbody {...props} style={style}>
        {children}
      </tbody>
    ),
    tr: ({ node: _node, children, style, ...props }: any) => (
      <tr {...props} style={{
        borderBottom: '1px solid var(--nim-border)',
        ...(style || {})
      }}>
        {children}
      </tr>
    ),
    th: ({ node: _node, children, style, ...props }: any) => (
      <th {...props} style={{
        padding: '0.75rem',
        textAlign: 'left',
        fontWeight: 600,
        color: 'var(--nim-text)',
        ...(style || {})
      }}>
        {children}
      </th>
    ),
    td: ({ node: _node, children, style, ...props }: any) => (
      <td {...props} style={{
        padding: '0.75rem',
        color: 'var(--nim-text)',
        ...(style || {})
      }}>
        {children}
      </td>
    ),
    // Horizontal rule
    hr: ({ node: _node, style, ...props }: any) => (
      <hr {...props} style={{
        border: 'none',
        borderTop: '1px solid var(--nim-border)',
        marginTop: '1rem',
        marginBottom: '1rem',
        ...(style || {})
      }} />
    ),
    // Strong/Bold
    strong: ({ node: _node, children, style, ...props }: any) => (
      <strong {...props} style={{
        fontWeight: 700,
        color: 'var(--nim-text)',
        ...(style || {})
      }}>
        {children}
      </strong>
    ),
    // Emphasis/Italic
    em: ({ node: _node, children, style, ...props }: any) => (
      <em {...props} style={{
        fontStyle: 'italic',
        color: 'var(--nim-text)',
        ...(style || {})
      }}>
        {children}
      </em>
    ),
    // Strikethrough (GFM)
    del: ({ node: _node, children, style, ...props }: any) => (
      <del {...props} style={{
        textDecoration: 'line-through',
        color: 'var(--nim-text-faint)',
        ...(style || {})
      }}>
        {children}
      </del>
    ),
    // Extension overrides applied last so they can replace any of the
    // core component handlers above.
    ...contributions.components,
  }), [codeBlockPersistKey, trackerReferencePreviewKey, isUser, onOpenFile, contributions.components]);

  return (
    <div
      className={`markdown-content text-[0.9375rem] leading-relaxed max-w-full overflow-x-hidden break-words [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 ${isUser ? 'font-medium' : 'font-normal'} ${isSystemMessage ? 'opacity-85 font-mono text-[0.95em]' : ''}`}
      style={{
        color: 'var(--nim-text)'
      }}
    >
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        urlTransform={transcriptUrlTransform}
        components={components}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});
