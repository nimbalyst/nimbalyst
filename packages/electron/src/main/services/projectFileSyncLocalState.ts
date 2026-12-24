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
 * target is missing, no iCloud placeholder stands in for the file, and the
 * workspace root is a folder this process can list after the path was probed.
 * A read error is not evidence of deletion: every other error (a folder at the
 * path reads as EISDIR), a dangling folder link, a placeholder, and a root that
 * is missing or cannot be listed are unknown.
 *
 * The workspace root, and every linked folder above the path, must also be the
 * folder this app run first saw there. A workspace moved aside and made again at
 * its path (a re-clone, or an app write that re-created it), or a link pointed at
 * an empty mount point, holds none of the docs synced from the old folder: every
 * copy below it is unknown, present or not, until the old folder is back or the
 * app restarts. An unknown copy is left alone, with no delete, no write and no
 * baseline or stamp change, and the next manifest build or sync asks again.
 */
export type LocalCopy =
  | { kind: 'present'; content: string; mtimeMs: number; size: number }
  | { kind: 'absent' }
  | { kind: 'unknown'; code: string; reason: UnknownReason; at?: string };

/**
 * Why a copy is unknown: it could not be read (`file`), it or a folder above it
 * is a link whose target is missing (`link`), the root is missing or cannot be
 * listed (`root`), the root is another folder than the one this app run first saw
 * (`replaced`), a linked folder above it (`at`) points to another folder than at
 * first sight (`link-replaced`), or an iCloud placeholder stands in for it (`evicted`).
 */
export type UnknownReason = 'file' | 'link' | 'root' | 'replaced' | 'link-replaced' | 'evicted';

/**
 * Probes of local copies in flight per workspace. A probe holds at most one
 * descriptor (its read), so the burst of watcher unlinks a folder removal sends,
 * one per file, cannot run the process out of them (the macOS default limit is
 * 256). The shared checks hold one more while they list the root, one run at a
 * time per workspace. The wait before a delete's re-check holds no slot.
 */
export const LOCAL_COPY_PROBES_PER_WORKSPACE = 16;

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
 * A response's looks run one after another, so a run of checks whose docs were
 * all present or unreadable (`fresh: false`) may reuse a listing from the last
 * second; a run that may call a doc absent always passes `fresh: true`.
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

/** A folder as the filesystem tells it apart, following links, with the exact 64-bit values. */
export interface FolderIdentity {
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
}

async function folderIdentity(p: string): Promise<FolderIdentity> {
  const s = await fs.stat(p, { bigint: true });
  return { dev: s.dev, ino: s.ino, birthtimeNs: s.birthtimeNs };
}

/**
 * Whether two looks saw the same folder. The inode must match, and the birth time
 * too where both have one: ext4 gives a removed folder's inode to the next mkdir,
 * with a new birth time. A filesystem that reports no birth time (0, as drvfs
 * does) leaves it to the inode. The device number alone is no evidence: a drive
 * or share remounted with the same folder gets a new one.
 */
export function sameFolder(a: FolderIdentity, b: FolderIdentity): boolean {
  if (a.ino !== b.ino) return false;
  return a.birthtimeNs === 0n || b.birthtimeNs === 0n || a.birthtimeNs === b.birthtimeNs;
}

/** The doc's own path: present, confirmed absent from stat and lstat, or unknown. */
async function probeDoc(filePath: string): Promise<LocalCopy> {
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
  return { kind: 'absent' };
}

/** The placeholder macOS leaves for a file it moved to iCloud to save space ("Optimize Mac Storage"). */
function icloudPlaceholder(filePath: string): string {
  return path.join(path.dirname(filePath), `.${path.basename(filePath)}.icloud`);
}

type FolderState =
  | { kind: 'missing' }
  | { kind: 'error'; code: string }
  | { kind: 'folder' }
  | { kind: 'link'; replaced: boolean }
  | { kind: 'dangling'; code: string };

/** What one run of the shared checks found. */
interface Checks {
  /** Null when the root is a folder this process can list and stat, else the error code. */
  root: string | null;
  rootReplaced: boolean;
  folders: Map<string, FolderState>;
  /** Per placeholder path: null (none, or its folder is not here), 'present', or the lstat error code. */
  placeholders: Map<string, string | null>;
}

interface ChecksRequest {
  /** The folders from the doc's own up to the one below the root. */
  folders: string[];
  /** Set only when the doc's own probe found it absent. */
  placeholder?: string;
}

/**
 * The folder, placeholder and root checks of the looks in one burst, made once
 * for all of them. A request joins the next run that has not started, and runs
 * follow one another, so every check a look uses was made after its own probe
 * ended. Nothing is kept once a run is done.
 */
class SharedChecks {
  private next: { requests: ChecksRequest[]; done: Promise<Checks> } | null = null;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly run: (requests: ChecksRequest[]) => Promise<Checks>) {}

  request(request: ChecksRequest): Promise<Checks> {
    if (!this.next) {
      const batch = { requests: [] } as unknown as { requests: ChecksRequest[]; done: Promise<Checks> };
      batch.done = this.tail.then(() => {
        if (this.next === batch) this.next = null;
        return this.run(batch.requests);
      });
      this.tail = batch.done.catch(() => undefined);
      this.next = batch;
    }
    this.next.requests.push(request);
    return this.next.done;
  }
}

/** At most `free` tasks at once; a slot is given back however its task ends. */
class Slots {
  private waiting: Array<() => void> = [];

  constructor(private free: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    }
  }
}

/**
 * Runs `task` over `items` with at most `limit` running at once; results keep the order of `items`. Each task is
 * whole, so whatever it awaits (reads, uploads) counts against the bound.
 */
export function mapBounded<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const slots = new Slots(limit);
  return Promise.all(items.map((item) => slots.run(() => task(item))));
}

/**
 * Reads local copies for project file sync. The service keeps one for the life
 * of the app process: a disconnect or a shutdown of sync keeps what it remembers.
 */
export class LocalCopyReader {
  /** The first identity seen of each workspace root and linked folder. It is never replaced. */
  private remembered = new Map<string, FolderIdentity>();
  /** Folders seen as another folder since they were last seen as the remembered one: one line per episode. */
  private changed = new Set<string>();
  private slots = new Map<string, Slots>();
  private shared = new Map<string, SharedChecks>();

  /** Reads the local copy of `filePath` and says whether it is present, confirmed absent, or unknown. */
  async read(filePath: string, workspacePath: string): Promise<LocalCopy> {
    let slots = this.slots.get(workspacePath);
    if (!slots) this.slots.set(workspacePath, slots = new Slots(LOCAL_COPY_PROBES_PER_WORKSPACE));
    const own = await slots.run(() => probeDoc(filePath));
    const folders: string[] = [];
    for (let dir = path.dirname(filePath); isBelow(dir, workspacePath); dir = path.dirname(dir)) folders.push(dir);
    const placeholder = own.kind === 'absent' ? icloudPlaceholder(filePath) : undefined;
    let shared = this.shared.get(workspacePath);
    if (!shared) this.shared.set(workspacePath, shared = new SharedChecks((requests) => this.check(workspacePath, requests)));
    return decide(own, folders, placeholder, await shared.request({ folders, placeholder }));
  }

  /**
   * Whether the workspace root is another folder than the first one this app run
   * saw there; the first look remembers it. A root that cannot be read is not a
   * pause: every look reads its copies as unknown anyway.
   */
  async rootReplaced(workspacePath: string): Promise<boolean> {
    let identity: FolderIdentity;
    try {
      identity = await folderIdentity(workspacePath);
    } catch {
      return false;
    }
    return this.sawRoot(workspacePath, identity);
  }

  /**
   * Whether the workspace root is verifiably the first folder this app run saw
   * there; the first look remembers it. A push reads the doc between two of
   * these checks. A root that cannot be read is not verified, and is not a
   * pause either: nothing is remembered or logged for it.
   */
  async rootVerified(workspacePath: string): Promise<boolean> {
    let identity: FolderIdentity;
    try {
      identity = await folderIdentity(workspacePath);
    } catch {
      return false;
    }
    return !this.sawRoot(workspacePath, identity);
  }

  private async check(workspacePath: string, requests: ChecksRequest[]): Promise<Checks> {
    const folders = new Map<string, FolderState>();
    await Promise.all([...new Set(requests.flatMap((r) => r.folders))].map(async (dir) => {
      folders.set(dir, await this.folderState(dir));
    }));
    const placeholders = new Map<string, string | null>();
    await Promise.all([...new Set(requests.map((r) => r.placeholder))].map(async (placeholder) => {
      if (placeholder === undefined) return;
      // A folder that is not here holds no placeholder either; the walk in decide() goes on above it.
      const parent = folders.get(path.dirname(placeholder));
      const here = parent === undefined || parent.kind === 'folder' || (parent.kind === 'link' && !parent.replaced);
      placeholders.set(placeholder, here ? await placeholderState(placeholder) : null);
    }));
    // Last: the root may have moved while the paths below it were checked. Its
    // listing says whether it can be read, its identity (always fresh) whether
    // it is the folder this app run first saw there.
    const root = await rootProblem(workspacePath, { fresh: requests.some((r) => r.placeholder !== undefined) });
    if (root) return { root, rootReplaced: false, folders, placeholders };
    let identity: FolderIdentity;
    try {
      identity = await folderIdentity(workspacePath);
    } catch (err) {
      return { root: errorCode(err), rootReplaced: false, folders, placeholders };
    }
    return { root: null, rootReplaced: this.sawRoot(workspacePath, identity), folders, placeholders };
  }

  private async folderState(dir: string): Promise<FolderState> {
    let isLink: boolean;
    try {
      isLink = (await fs.lstat(dir)).isSymbolicLink();
    } catch (err) {
      return ABSENT_CODES.has(errorCode(err)) ? { kind: 'missing' } : { kind: 'error', code: errorCode(err) };
    }
    if (!isLink) return { kind: 'folder' };
    let identity: FolderIdentity;
    try {
      identity = await folderIdentity(dir);
    } catch (err) {
      return { kind: 'dangling', code: errorCode(err) };
    }
    return { kind: 'link', replaced: this.sawLink(dir, identity) };
  }

  private sawRoot(workspacePath: string, identity: FolderIdentity): boolean {
    return this.compare(
      `root:${workspacePath}`,
      identity,
      () => logger.main.warn(`[ProjectFileSync] Workspace ${workspacePath} is a different folder than the one sync started with (it was replaced or re-created at that path); project sync for it is paused, with no deletes, writes or uploads, until that folder is back or the app restarts`),
      () => logger.main.info(`[ProjectFileSync] Workspace ${workspacePath} is the folder sync started with again; project sync for it resumes`),
    );
  }

  private sawLink(dir: string, identity: FolderIdentity): boolean {
    return this.compare(
      `link:${dir}`,
      identity,
      () => logger.main.warn(`[ProjectFileSync] Linked folder ${dir} points to a different folder than the one sync started with; the docs below it get no deletes and no writes until it points there again or the app restarts`),
      () => logger.main.info(`[ProjectFileSync] Linked folder ${dir} points to the folder sync started with again`),
    );
  }

  /** True when `identity` is not the one remembered under `key`; the first look remembers it. */
  private compare(key: string, identity: FolderIdentity, onChanged: () => void, onBack: () => void): boolean {
    const first = this.remembered.get(key);
    if (!first) {
      this.remembered.set(key, identity);
      return false;
    }
    if (sameFolder(first, identity)) {
      if (this.changed.delete(key)) onBack();
      return false;
    }
    if (!this.changed.has(key)) {
      this.changed.add(key);
      onChanged();
    }
    return true;
  }
}

/**
 * One read by a reader of its own, which remembers no folder from before: the
 * root and linked folders count as first seen. The service keeps one
 * LocalCopyReader for the app run instead, so it sees a replaced folder.
 */
export function readLocalCopy(filePath: string, workspacePath: string): Promise<LocalCopy> {
  return new LocalCopyReader().read(filePath, workspacePath);
}

async function placeholderState(placeholder: string): Promise<string | null> {
  try {
    await fs.lstat(placeholder);
    return 'present';
  } catch (err) {
    return ABSENT_CODES.has(errorCode(err)) ? null : errorCode(err);
  }
}

/** The copy as the doc's own probe and the shared checks made after it say. */
function decide(own: LocalCopy, folders: string[], placeholder: string | undefined, checks: Checks): LocalCopy {
  if (checks.root) return { kind: 'unknown', code: checks.root, reason: 'root' };
  if (checks.rootReplaced) return { kind: 'unknown', code: 'REPLACED', reason: 'replaced' };
  const repointed = folders.find((dir) => {
    const state = checks.folders.get(dir);
    return state?.kind === 'link' && state.replaced;
  });
  if (repointed) return { kind: 'unknown', code: 'REPLACED', reason: 'link-replaced', at: repointed };
  if (own.kind !== 'absent') return own;
  // lstat follows every part of a path but the last, so a doc inside a folder
  // that is a link to an unplugged drive gives ENOENT like a deleted one. From
  // the doc's folder up to the first one that exists below the root: a link
  // there whose target is missing makes the doc unknown.
  for (const dir of folders) {
    const state = checks.folders.get(dir);
    if (state?.kind === 'missing') continue;
    if (state?.kind === 'error') return { kind: 'unknown', code: state.code, reason: 'file' };
    if (state?.kind === 'dangling') return { kind: 'unknown', code: state.code, reason: 'link' };
    break;
  }
  const stub = placeholder === undefined ? null : checks.placeholders.get(placeholder) ?? null;
  if (stub === 'present') return { kind: 'unknown', code: 'ICLOUD_PLACEHOLDER', reason: 'evicted' };
  if (stub !== null) return { kind: 'unknown', code: stub, reason: 'file' };
  return { kind: 'absent' };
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
 * a line per file each time. A replaced root or linked folder is logged once by
 * the LocalCopyReader that found it.
 */
export class UnknownLocalCopyWarnings {
  private warned = new Set<string>();

  warn(workspacePath: string, filePath: string, local: { code: string; reason: UnknownReason }): void {
    if (local.reason === 'replaced' || local.reason === 'link-replaced') return;
    const key = local.reason === 'root' ? `root:${workspacePath}` : `file:${filePath}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    if (local.reason === 'root') {
      logger.main.warn(`[ProjectFileSync] Workspace ${workspacePath} is missing or cannot be listed (${local.code}); sending no deletes and writing nothing for it until it is back`);
      return;
    }
    const what = local.reason === 'link' ? 'is a link, or is in a linked folder, whose target is missing'
      : local.reason === 'evicted' ? 'is an iCloud placeholder (the file was moved to iCloud to save space)'
        : `exists but could not be read (${local.code})`;
    logger.main.warn(`[ProjectFileSync] ${path.relative(workspacePath, filePath)} ${what}; leaving it alone, with no delete and no overwrite, until a later sync can read it`);
  }
}
