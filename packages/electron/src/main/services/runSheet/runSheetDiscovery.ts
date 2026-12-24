/**
 * Finding the run sheet that covers a session: walk the spawn edge upward,
 * starting with the session itself, until a session has a file at
 * `nimbalyst-local/orchestration/<its id>.md` under its worktree (when it has
 * one) or the workspace, whose frontmatter has `runSheet:`. A same-named file
 * without it (an older ledger) is not a run sheet, and the walk goes on.
 *
 * The spawn edge is `created_by_session_id`. A user move to another manager
 * nulls it and keeps the first spawner in `metadata.originalSpawnerSessionId`,
 * so the walk follows that when the column is empty: the coordinator that
 * spawned the session still keeps the sheet that names it.
 *
 * Pure over injected lookups so the walk is testable without a database.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { hasRunSheetFrontmatter, RUN_SHEET_DIR, type RunSheetResolution } from '../../../shared/runSheet';

/** The `ai_sessions` facts the run sheet services read. */
export interface RunSheetSessionRow {
  id: string;
  /** The workspace the session is stored under. */
  workspacePath: string;
  createdBySessionId: string | null;
  originalSpawnerSessionId: string | null;
  worktreePath: string | null;
}

export interface RunSheetDiscoveryDeps {
  /** The session when it exists in `workspacePath`, else null. */
  getSession(sessionId: string, workspacePath: string): Promise<RunSheetSessionRow | null>;
  /** The first few KB of the file, or null when it does not exist or cannot be read. */
  readHead(filePath: string): Promise<string | null>;
}

const HEAD_CHUNK_BYTES = 4096;
/**
 * Generous, but a cap: a frontmatter whose closing delimiter lies past it,
 * or that never closes, reads as not a run sheet.
 */
export const HEAD_CAP_BYTES = 256 * 1024;
const FRONTMATTER_CLOSE = /\r?\n---[ \t]*(\r?\n|$)/;

/**
 * The start of a file, read in chunks until its leading frontmatter closes
 * (V22: no fixed prefix length). Stops after the first chunk when the file
 * does not open with `---`, and at `capBytes` otherwise: a frontmatter whose
 * closing delimiter is past the cap (or that never closes) reads as not a run
 * sheet, because `hasRunSheetFrontmatter` needs the delimiter. Null
 * when the file is missing or not a regular file.
 */
export async function readRunSheetHead(filePath: string, options: { capBytes?: number } = {}): Promise<string | null> {
  const cap = options.capBytes ?? HEAD_CAP_BYTES;
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, 'r');
    if (!(await handle.stat()).isFile()) return null;
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < cap) {
      const buffer = Buffer.alloc(Math.min(HEAD_CHUNK_BYTES, cap - total));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
      if (bytesRead === 0) break;
      chunks.push(buffer.subarray(0, bytesRead));
      total += bytesRead;
      const head = Buffer.concat(chunks).toString('utf-8');
      if (!/^\uFEFF?---[ \t]*\r?\n/.test(head) && head.length >= 4) break;
      // Search after the opening line, so the opener itself is not the close.
      const afterOpen = head.indexOf('\n');
      if (afterOpen >= 0 && FRONTMATTER_CLOSE.test(head.slice(afterOpen))) break;
    }
    return Buffer.concat(chunks).toString('utf-8');
  } catch (error) {
    // Missing candidates allow discovery to continue up the session chain.
    // A failed read must leave the current selection available for retry.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** A runaway bound, matching the hierarchy's own depth cap. */
const MAX_WALK = 256;

/** Where `session` keeps its run sheet, whether or not one exists. */
export function runSheetPathFor(session: Pick<RunSheetSessionRow, 'id' | 'worktreePath'>, workspacePath: string): string {
  return path.join(session.worktreePath || workspacePath, RUN_SHEET_DIR, `${session.id}.md`);
}

export function parentSessionId(row: RunSheetSessionRow): string | null {
  return row.createdBySessionId || row.originalSpawnerSessionId || null;
}

export async function resolveRunSheetForSession(
  sessionId: string,
  workspacePath: string,
  deps: RunSheetDiscoveryDeps,
): Promise<RunSheetResolution | null> {
  if (!sessionId) throw new Error('sessionId is required');
  if (!workspacePath) throw new Error('workspacePath is required');

  const seen = new Set<string>();
  let currentId: string | null = sessionId;
  while (currentId && !seen.has(currentId) && seen.size < MAX_WALK) {
    seen.add(currentId);
    const session = await deps.getSession(currentId, workspacePath);
    if (!session) return null;
    const filePath = runSheetPathFor(session, workspacePath);
    const head = await deps.readHead(filePath);
    if (head !== null && hasRunSheetFrontmatter(head)) {
      return { coordinatorSessionId: session.id, filePath };
    }
    currentId = parentSessionId(session);
  }
  return null;
}
