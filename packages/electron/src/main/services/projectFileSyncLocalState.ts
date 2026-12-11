import * as fs from 'fs/promises';
import * as path from 'path';
import { logger } from '../utils/logger';

/**
 * What project file sync may conclude about the local copy of a synced file
 * before it deletes or overwrites anything (`.claude/rules/destructive-data-paths.md`).
 *
 * Only a confirmed absence means "not here": the path itself gives ENOENT or
 * ENOTDIR (checked with lstat too, so a symlink whose target is missing still
 * counts as an entry), no folder between the root and the path is a link whose
 * target is missing, and the workspace root is a folder this process can list
 * both before and after the path is probed. A read error is not evidence of
 * deletion: every other error (a folder at the path reads as EISDIR), a
 * dangling folder link and a root that is missing or cannot be listed are
 * unknown. An unknown copy is left alone, with no delete, no write and no
 * baseline or stamp change, and the next manifest build or sync asks again.
 */
export type LocalCopy =
  | { kind: 'present'; content: string; mtimeMs: number; size: number }
  | { kind: 'absent' }
  | { kind: 'unknown'; code: string; reason: 'file' | 'link' | 'root' };

const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR']);

/** The error's own code, never a match on its message. */
function errorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && code !== '' ? code : 'UNKNOWN';
}

/** How long a successful listing of a root may stand in for a fresh one. */
const ROOT_LISTED_FRESH_MS = 1000;
/** Workspace root -> when it was last listed successfully. Any failure removes it. */
const rootListedAt = new Map<string, number>();

/**
 * Null when the workspace root is a folder this process can list, else the
 * error code (ENOENT missing, ENOTDIR not a folder, EACCES/EPERM unreadable).
 *
 * Only a listing proves that: a Windows folder ACL can allow stat and access
 * while denying listing. The listing is a readdir, not a Dir handle, because
 * Windows crash dumps fault in the completion callback of fs.opendir (#2124).
 * A manifest build reads every doc, so `fresh: false` may reuse a listing from
 * the last second; the check that lets a doc be called absent always passes
 * `fresh: true`.
 */
async function rootProblem(workspacePath: string, { fresh }: { fresh: boolean }): Promise<string | null> {
  const listedAt = rootListedAt.get(workspacePath);
  if (!fresh && listedAt !== undefined && Date.now() - listedAt < ROOT_LISTED_FRESH_MS) return null;
  try {
    await fs.readdir(workspacePath);
    rootListedAt.set(workspacePath, Date.now());
    return null;
  } catch (err) {
    rootListedAt.delete(workspacePath);
    return errorCode(err);
  }
}

/** Reads the local copy of `filePath` and says whether it is present, confirmed absent, or unknown. */
export async function readLocalCopy(filePath: string, workspacePath: string): Promise<LocalCopy> {
  const root = await rootProblem(workspacePath, { fresh: false });
  if (root) return { kind: 'unknown', code: root, reason: 'root' };
  try {
    // Stat before reading, so a change in between leaves an older mtime on an
    // in-sync stamp and the next manifest build rehashes.
    const stat = await fs.stat(filePath);
    const content = await fs.readFile(filePath, 'utf-8');
    return { kind: 'present', content, mtimeMs: Math.floor(stat.mtimeMs), size: stat.size };
  } catch (err) {
    if (!ABSENT_CODES.has(errorCode(err))) return { kind: 'unknown', code: errorCode(err), reason: 'file' };
  }
  try {
    await fs.lstat(filePath);
    // stat follows links: the entry is here, its target is not.
    return { kind: 'unknown', code: 'ENOENT', reason: 'link' };
  } catch (err) {
    if (!ABSENT_CODES.has(errorCode(err))) return { kind: 'unknown', code: errorCode(err), reason: 'file' };
  }
  const folder = await danglingFolderLink(filePath, workspacePath);
  if (folder) return folder;
  // The root may have moved while the path was probed; its ENOENT then says nothing about the doc.
  // Always a fresh listing: this is the check that lets the doc be called absent.
  const rootAfter = await rootProblem(workspacePath, { fresh: true });
  if (rootAfter) return { kind: 'unknown', code: rootAfter, reason: 'root' };
  return { kind: 'absent' };
}

/**
 * lstat follows every part of a path but the last, so a doc inside a folder
 * that is a link to an unplugged drive gives ENOENT like a deleted one. Walks
 * up from the doc's folder to the first one that exists below the root: a
 * link there whose target is missing makes the doc unknown.
 */
async function danglingFolderLink(filePath: string, workspacePath: string): Promise<LocalCopy | null> {
  for (let dir = path.dirname(filePath); isBelow(dir, workspacePath); dir = path.dirname(dir)) {
    try {
      if (!(await fs.lstat(dir)).isSymbolicLink()) return null;
    } catch (err) {
      if (ABSENT_CODES.has(errorCode(err))) continue;
      return { kind: 'unknown', code: errorCode(err), reason: 'file' };
    }
    try {
      await fs.stat(dir);
      return null;
    } catch (err) {
      return { kind: 'unknown', code: errorCode(err), reason: 'link' };
    }
  }
  return null;
}

function isBelow(dir: string, workspacePath: string): boolean {
  const rel = path.relative(workspacePath, dir);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** What to do with one offered remote file, given what is on disk here. */
export type RemoteWritePlan =
  | 'leave-unknown' | 'in-sync' | 'keep-local-newer' | 'keep-local-diverged'
  | 'delete-moved-away' | 'delete-deleted-locally' | 'write';

export interface RemoteWriteFacts {
  local: { kind: 'present'; hash: string; mtimeMs: number } | { kind: 'absent' } | { kind: 'unknown' };
  offered: { contentHash: string; lastModifiedAt: number };
  /** The content hash both sides last agreed on, if this desktop synced the file. */
  baselineHash: string | undefined;
  inWiki: boolean;
  /** For an absent copy: the wiki move rules found the item at another path here. */
  movedAway: boolean;
}

/** The conflict guard (NIM-853) and the local-delete rules (NIM-7587) as one decision. */
export function planRemoteWrite(facts: RemoteWriteFacts): RemoteWritePlan {
  const { local, offered, baselineHash } = facts;
  // First, before any branch that deletes or writes: a copy that could not be
  // read may still hold the only version of the doc, and a sent delete or an
  // overwrite cannot be taken back. Leaving it is safe because the next sync
  // offers the file again and decides again.
  if (local.kind === 'unknown') return 'leave-unknown';
  if (local.kind === 'present') {
    if (local.hash === offered.contentHash) return 'in-sync';
    // Mtime LWW: local is at least as fresh, so the offer is stale or racing.
    if (local.mtimeMs >= offered.lastModifiedAt) return 'keep-local-newer';
    // Local moved off the last agreed content: it has unpushed edits.
    if (baselineHash !== undefined && local.hash !== baselineHash) return 'keep-local-diverged';
    return 'write';
  }
  if (facts.movedAway) return 'delete-moved-away';
  // Synced here at exactly this version and now gone: deleted here without a
  // per-file unlink reaching sync (a folder removal, or while the app was
  // closed). Inside the wiki only the move rules above may decide a delete.
  if (!facts.inWiki && baselineHash === offered.contentHash) return 'delete-deleted-locally';
  return 'write';
}

/**
 * Logs an unknown local copy once per file per app run (and a missing or
 * unlistable workspace root once per workspace): every manifest build and
 * reconnect offers the file again, and a whole denied workspace would repeat
 * a line per file each time.
 */
export class UnknownLocalCopyWarnings {
  private warned = new Set<string>();

  warn(workspacePath: string, filePath: string, local: { code: string; reason: 'file' | 'link' | 'root' }): void {
    const key = local.reason === 'root' ? `root:${workspacePath}` : `file:${filePath}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    if (local.reason === 'root') {
      logger.main.warn(`[ProjectFileSync] Workspace ${workspacePath} is missing or cannot be listed (${local.code}); sending no deletes and writing nothing for it until it is back`);
      return;
    }
    const what = local.reason === 'link' ? 'is a link, or is in a linked folder, whose target is missing' : `exists but could not be read (${local.code})`;
    logger.main.warn(`[ProjectFileSync] ${path.relative(workspacePath, filePath)} ${what}; leaving it alone, with no delete and no overwrite, until a later sync can read it`);
  }
}
