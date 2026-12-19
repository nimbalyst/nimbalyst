import type { TranscriptFileLocation } from '@nimbalyst/runtime/ui/AgentTranscript/components/MarkdownRenderer';

/**
 * Resolve a file path emitted in the AI transcript to an absolute path.
 *
 * Autolinked bare file paths (and some markdown links) are workspace-relative,
 * but the main-process file opener (`openFile` in FileOpener.ts) requires an
 * absolute path — it `existsSync`-checks the literal string and does NOT join
 * against the workspace, so a relative path silently opens a blank tab. Join
 * relative paths against the session's working directory (the worktree path for
 * worktree sessions, otherwise the workspace path). Absolute paths (POSIX `/`,
 * Windows `C:\` / `C:/`, or UNC `\\`) are returned unchanged.
 */
export function resolveTranscriptClickPath(filePath: string, baseDir?: string): string {
  const isAbsolute = /^([A-Za-z]:[\\/]|\\\\|\/)/.test(filePath);
  if (isAbsolute || !baseDir) return filePath;
  const trimmedBase = baseDir.replace(/[\\/]+$/, '');
  return `${trimmedBase}/${filePath}`;
}

export interface TranscriptFileOpeners {
  /** The embedding surface's own opener (agent mode's editor tabs, the chat sidebar). */
  onFileClick?: (filePath: string, location?: TranscriptFileLocation) => void;
  /** Opens an absolute path in the window's Files editor (`workspace:open-file`). */
  openInWorkspace: (absolutePath: string) => void;
}

/**
 * Open a file clicked in the transcript. A surface that shows files itself
 * passes `onFileClick`. One that does not (the meta-agent view) falls back to
 * the Files editor, the way the transcript's tool cards already do through the
 * widget host's `openFile`; before, its markdown file links did nothing.
 *
 * The fallback opens the file at the top and drops any `:line` or `#heading`.
 * A reveal queued here would be used up by the Files editor while Files mode
 * is still hidden, so it would not land anyway.
 */
export function openTranscriptFile(
  filePath: string,
  location: TranscriptFileLocation | undefined,
  baseDir: string | undefined,
  openers: TranscriptFileOpeners,
): void {
  const absolutePath = resolveTranscriptClickPath(filePath, baseDir);
  if (openers.onFileClick) {
    openers.onFileClick(absolutePath, location);
    return;
  }
  openers.openInWorkspace(absolutePath);
}
