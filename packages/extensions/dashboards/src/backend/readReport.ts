/**
 * Reads one local report file the user chose in the host's access review.
 * The host passes the canonical path it resolved; this module never chooses
 * a path, runs a command or follows anything named inside the report.
 *
 * It returns parsed JSON for the host to validate and filter. Errors carry a
 * short code and message for the host toolbar only; the page never sees them.
 */
import { open } from 'node:fs/promises';

export const MAX_REPORT_BYTES = 4 * 1024 * 1024;

export type ReadReportResult =
  | { ok: true; report: unknown; bytes: number; modifiedAt: string }
  | { ok: false; code: 'missing' | 'not-file' | 'too-large' | 'invalid-json' | 'unreadable'; message: string };

export async function readReport(params: unknown): Promise<ReadReportResult> {
  const path = (params as { path?: unknown } | null)?.path;
  if (typeof path !== 'string' || !path.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(path)) {
    return { ok: false, code: 'unreadable', message: 'The host sent no absolute report path.' };
  }
  let handle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    const code = (error as { code?: string }).code;
    return code === 'ENOENT'
      ? { ok: false, code: 'missing', message: 'The report file no longer exists.' }
      : { ok: false, code: 'unreadable', message: `The report file cannot be read (${code ?? 'error'}).` };
  }
  try {
    // Check the opened file, not the path, so a swap after the check is read as what it is.
    const info = await handle.stat();
    if (!info.isFile()) return { ok: false, code: 'not-file', message: 'The report path is not a regular file.' };
    if (info.size > MAX_REPORT_BYTES) return { ok: false, code: 'too-large', message: 'The report is larger than 4 MB.' };
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const { bytesRead } = await handle.read(buffer, offset, info.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    try {
      return { ok: true, report: JSON.parse(buffer.subarray(0, offset).toString('utf8')), bytes: offset, modifiedAt: info.mtime.toISOString() };
    } catch {
      return { ok: false, code: 'invalid-json', message: 'The report is not valid JSON.' };
    }
  } finally {
    await handle.close();
  }
}
