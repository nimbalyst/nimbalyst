/**
 * Decides whether a file may open in a text editor tab, without reading it
 * whole. A binary file decoded as UTF-8 shows as replacement characters, and a
 * save writes those back over the original bytes; a file of several hundred MB
 * cannot become one string at all (`Cannot create a string longer than
 * 0x1fffffe8`).
 */

import { open } from 'fs/promises';
import { hasCustomEditor } from '../extensions/RegisteredFileTypes';
import { IMAGE_VIEWER_EXTENSIONS } from '../../shared/imageViewerExtensions';

/** Far below V8's 512 MB string limit, far above any file a text editor handles well. */
export const MAX_TEXT_FILE_BYTES = 256 * 1024 * 1024;

/** How much of the file's start is checked for NUL bytes (git checks 8000). */
const SNIFF_BYTES = 8 * 1024;

export type NonTextReason = 'binary' | 'too-large' | 'unreadable';

// Both separators on every platform, so a Windows path reads the same in tests.
function fileName(filePath: string): string {
  return filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1);
}

function fileExtension(filePath: string): string {
  const name = fileName(filePath);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
}

/** Text has no NUL bytes, except UTF-16, which the read path decodes by its BOM. */
function looksBinary(head: Buffer): boolean {
  if (head.length >= 2 && ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff))) {
    return false;
  }
  return head.includes(0);
}

/**
 * Reads at most the first 8 KB. A missing path or a folder returns null, so the
 * caller's own read reports it. Any other failure is 'unreadable': it can be
 * brief (a locked file), and the caller's read right after it could succeed and
 * open a binary file as text.
 */
export async function detectNonTextFile(filePath: string): Promise<NonTextReason | null> {
  let handle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR' ? null : 'unreadable';
  }
  try {
    const stats = await handle.stat();
    if (stats.isDirectory()) return null;
    const { size } = stats;
    if (size > MAX_TEXT_FILE_BYTES) return 'too-large';
    const head = Buffer.alloc(Math.min(size, SNIFF_BYTES));
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return looksBinary(head.subarray(0, bytesRead)) ? 'binary' : null;
  } catch {
    return 'unreadable';
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Images and extension editors (PDF, SQLite, video) show the bytes themselves. */
export function hasNonTextViewer(filePath: string): boolean {
  return IMAGE_VIEWER_EXTENSIONS.includes(fileExtension(filePath)) || hasCustomEditor(fileName(filePath));
}

export function textOpenRefusalMessage(filePath: string, reason: NonTextReason): string {
  if (reason === 'unreadable') {
    return `Cannot open ${fileName(filePath)}. It could not be read. Check that it is not locked and that you have permission to read it.`;
  }
  return reason === 'binary'
    ? `Cannot open ${fileName(filePath)}. It is a binary file, which Nimbalyst cannot show as text.`
    : `Cannot open ${fileName(filePath)}. It is larger than ${MAX_TEXT_FILE_BYTES / 1024 / 1024} MB, too large to show as text.`;
}

/**
 * The message to show instead of opening a file as text, or null when it may
 * open. Files with their own viewer are never refused here.
 */
export async function getTextOpenRefusal(filePath: string): Promise<string | null> {
  if (hasNonTextViewer(filePath)) return null;
  const reason = await detectNonTextFile(filePath);
  return reason ? textOpenRefusalMessage(filePath, reason) : null;
}
