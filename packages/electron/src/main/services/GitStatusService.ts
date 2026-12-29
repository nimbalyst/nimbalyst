import { execFile, execSync } from 'child_process';
import { existsSync, statSync } from 'fs';
import * as path from 'path';
import { dirname, isAbsolute, join, relative, resolve } from 'path';
import { getUntrackedFilesInDirectories, isGitAvailable, logEbadfDiagnostic } from '../utils/gitUtils';
import { runGit } from './git/runGit';

export interface FileGitStatus {
  filePath: string;
  status: 'modified' | 'staged' | 'untracked' | 'unchanged' | 'deleted';
  gitStatusCode?: string; // Raw git status code (M, A, D, ??, etc.)
}

export interface GitStatusResult {
  [filePath: string]: FileGitStatus;
}

/**
 * Find the git repository root that owns a file path.
 *
 * Walks up from the file's parent directory looking for a `.git` entry
 * (directory or worktree-link file). Stops at `boundary` so a file outside
 * the workspace cannot be matched against an unrelated repo somewhere
 * higher up the filesystem.
 *
 * Returns the absolute path of the owning git root, or null if the file
 * is not inside any git repo within `boundary`. The returned root may be
 * `boundary` itself (when the workspace IS a git repo) or a nested
 * subdirectory (workspace contains nested repos but is not itself one).
 *
 * Exported for unit testing.
 */
// Per-directory cache of `.git` existence. findGitRootForFile is called once
// per file by getFileStatus, walking up the tree with an existsSync at every
// level; without caching this is an O(files x depth) synchronous FS storm on
// the main thread under multi-session editing of a large repo (nimbalyst#868).
// Git roots do not move during a session, so memoizing is safe.
const gitDirExistsCache = new Map<string, boolean>();

/** Test-only: reset the git-root existence cache. */
export function __resetGitRootCache(): void {
  gitDirExistsCache.clear();
}

function hasGitDir(dir: string): boolean {
  let cached = gitDirExistsCache.get(dir);
  if (cached === undefined) {
    try {
      cached = existsSync(join(dir, '.git'));
    } catch {
      cached = false;
    }
    gitDirExistsCache.set(dir, cached);
  }
  return cached;
}

export function findGitRootForFile(filePath: string, boundary: string): string | null {
  return findGitRootForFileWith(path, hasGitDir, filePath, boundary);
}

/**
 * `findGitRootForFile` with the path flavor and `.git` probe injected, so the
 * Windows separator handling can be tested on any platform with `path.win32`.
 */
export function findGitRootForFileWith(
  pathApi: typeof path.posix,
  gitDirExists: (dir: string) => boolean,
  filePath: string,
  boundary: string,
): string | null {
  const boundaryAbs = pathApi.resolve(boundary);
  // resolve, not the raw path, even when absolute: on Windows it turns the
  // `C:/Users/...` form agents in Git Bash produce into the backslash form the
  // prefix checks below compare against (#1831).
  const fileAbs = pathApi.resolve(boundaryAbs, filePath);

  // The file must live inside the boundary. resolve normalizes separators
  // so we can compare prefix-wise. Add a separator on the right side to
  // avoid matching siblings like `/foo/bar2` against boundary `/foo/bar`.
  const boundaryWithSep = boundaryAbs.endsWith('/') || boundaryAbs.endsWith('\\')
    ? boundaryAbs
    : boundaryAbs + pathApi.sep;
  if (fileAbs !== boundaryAbs && !fileAbs.startsWith(boundaryWithSep)) {
    return null;
  }

  let dir = pathApi.dirname(fileAbs);
  // Walk up until we leave the boundary, hit fs root, or find `.git`.
  while (true) {
    try {
      if (gitDirExists(dir)) {
        return dir;
      }
    } catch {
      // ignore - keep walking
    }
    if (dir === boundaryAbs) break;
    const parent = pathApi.dirname(dir);
    if (parent === dir) break; // hit filesystem root
    // If walking up would take us out of the boundary, stop after one
    // last check at boundary (handled by the `dir === boundaryAbs` break).
    if (!parent.startsWith(boundaryWithSep) && parent !== boundaryAbs) break;
    dir = parent;
  }

  return null;
}

/**
 * GitStatusService provides git status information for files.
 *
 * Inspired by Crystal's GitStatusManager, but simplified for our use case
 * of showing git status for edited files in the AgenticPanel.
 */
/**
 * One `git status --porcelain` of one repository, shared by every caller that
 * asks about that repository until the repository changes (#1729).
 */
interface RepoStatusSnapshot {
  /** The repository's generation when the spawn STARTED. */
  generation: number;
  takenAt: number;
  statusMap: Map<string, FileGitStatus>;
  /** Untracked entries git printed with a trailing slash, relative to the root. */
  untrackedDirs: Set<string>;
  /** Lazily computed files inside `untrackedDirs`, shared like the status. */
  untrackedExpansion?: Promise<Set<string>>;
}

export interface GetFileStatusOptions {
  /**
   * The working tree changed since the last change event (an agent edited a
   * file, which moves no git ref or index). Treat this request as the change
   * signal: it gets a status taken after it arrived, never an older snapshot.
   */
  fresh?: boolean;
}

export class GitStatusService {
  private cache: Map<string, { status: GitStatusResult; timestamp: number }> = new Map();
  private readonly CACHE_TTL_MS = 5000; // 5 seconds cache
  // `clearCache` can run while an async status command is pending. Incrementing
  // this generation prevents an older command from repopulating an invalidated
  // cache entry after it completes.
  private cacheGeneration = 0;
  // Coalesce same-repository spawns. Keyed by the resolved root so two
  // spellings of one repository share the child.
  private readonly inFlightGitStatus = new Map<string, Promise<string>>();

  // Shared per-repository status (#1729). A repository's generation advances on
  // every change signal (`clearCache` from the ref/index/gitignore watchers and
  // the operation coordinator, or a `fresh` request). A snapshot serves any
  // caller whose required generation it meets, so N sessions with N different
  // file lists asking after one change event share one `git status`. The TTL
  // stays as a second bound for callers that have no change signal at all
  // (a focus refetch after an external edit).
  private generationCounter = 0;
  private allRootsGeneration = 0;
  private readonly rootGenerations = new Map<string, number>();
  private readonly snapshots = new Map<string, RepoStatusSnapshot>();
  private readonly inFlightSnapshots = new Map<string, { generation: number; promise: Promise<RepoStatusSnapshot> }>();
  // At most one spawn waits behind the running one. Every caller that needs a
  // newer generation than the running spawn joins it; it captures the
  // generation when it starts, which covers all of them.
  private readonly queuedSnapshots = new Map<string, Promise<RepoStatusSnapshot>>();
  // Same coalescing, one layer down, for the untracked-directory expansion.
  // Keyed by repo root plus the exact directory set, so the three status APIs
  // share a single `git ls-files` whenever they are expanding the same
  // directories (they derive them from the same coalesced status output), and a
  // caller expanding a different set never receives someone else's narrower
  // answer.
  private readonly inFlightUntrackedExpansion = new Map<
    string,
    { generation: number; promise: Promise<Map<string, string[]>> }
  >();
  private readonly queuedUntrackedExpansion = new Map<string, Promise<Map<string, string[]>>>();

  /**
   * Get git status for a list of files in a workspace.
   *
   * @param workspacePath The workspace/repository path
   * @param filePaths Array of file paths (relative to workspace) to check
   * @returns Map of file paths to their git status
   */
  async getFileStatus(
    workspacePath: string,
    filePaths: string[],
    options: GetFileStatusOptions = {},
  ): Promise<GitStatusResult> {
    if (!workspacePath || filePaths.length === 0) {
      return {};
    }

    // Check if git is available on the system
    if (!isGitAvailable()) {
      return this.createEmptyResult(filePaths);
    }

    // Group requested files by their owning git root.
    // - Files whose owning root is the workspace root (the original case).
    // - Files inside a nested git repo when the workspace root is not itself
    //   a git repo, or when the file lives in a sub-repo of a git workspace.
    // - Files outside any git repo within the workspace bounds.
    //
    // This is the core of the nested-repo fix (#122). Without grouping by
    // owning root, `git status --porcelain` runs against the workspace root
    // and either returns nothing (workspace not a repo) or returns paths
    // relative to the wrong root (workspace IS a repo but the file lives in
    // a nested submodule-style repo with its own .git).
    const filesByRoot = new Map<string, string[]>();
    const filesWithoutRoot: string[] = [];
    for (const filePath of filePaths) {
      const root = findGitRootForFile(filePath, workspacePath);
      if (!root) {
        filesWithoutRoot.push(filePath);
        continue;
      }
      const list = filesByRoot.get(root);
      if (list) {
        list.push(filePath);
      } else {
        filesByRoot.set(root, [filePath]);
      }
    }

    // No git repo anywhere in the picture - preserve old behavior.
    if (filesByRoot.size === 0) {
      return this.createEmptyResult(filePaths);
    }

    // No per-file-list cache: every list is filtered in memory from the one
    // shared snapshot of each owning repository (#1729).
    const result: GitStatusResult = {};

    for (const [rootPath, rootFiles] of filesByRoot) {
      let snapshot: RepoStatusSnapshot;
      try {
        snapshot = await this.readRepoStatus(rootPath, options);
      } catch (error) {
        logEbadfDiagnostic('GitStatusService', error);
        console.error('[GitStatusService] Error getting git status for root', rootPath, error);
        // On error for this root only, treat its files as unchanged. Don't
        // poison the cache - other roots may still succeed below.
        for (const fp of rootFiles) {
          result[fp] = { filePath: fp, status: 'unchanged' };
        }
        continue;
      }
      const statusMap = snapshot.statusMap;

      // git status --porcelain prints paths relative to the repo root. Convert
      // each requested filePath (may be absolute, may be relative to the
      // workspace) to the same relative-to-root form before looking it up.
      const requested = rootFiles.map(filePath => {
        const fileAbs = isAbsolute(filePath)
          ? filePath
          : resolve(workspacePath, filePath);
        return {
          filePath,
          normalizedPath: this.normalizePath(relative(rootPath, fileAbs).replace(/\\/g, '/')),
        };
      });

      // Files not listed directly may sit inside a collapsed untracked
      // directory (`?? plans/`), which hides its contents. Find the untracked
      // ancestor of each such file, then expand them all in ONE batched git
      // call shared with the other status APIs. An ancestor of a file is by
      // definition a directory, so no stat is needed here.
      const untrackedAncestors = new Map<string, string>(); // file rel path -> ancestor rel path
      for (const { normalizedPath } of requested) {
        if (statusMap.has(normalizedPath)) continue;
        const pathParts = normalizedPath.split('/');
        for (let i = pathParts.length - 1; i > 0; i--) {
          const parentPath = pathParts.slice(0, i).join('/');
          const parentStatus = statusMap.get(parentPath);
          if (parentStatus && parentStatus.status === 'untracked') {
            untrackedAncestors.set(normalizedPath, parentPath);
            break;
          }
        }
      }

      // Git is the authority on what an untracked directory actually contains:
      // it applies the repo's ignore rules and stops at nested-repository
      // boundaries, so a gitignored file under an untracked directory is not
      // reported as untracked (NIM-1782).
      let expandedFiles = new Set<string>();
      if (untrackedAncestors.size > 0) {
        const ancestors = Array.from(new Set(untrackedAncestors.values()));
        if (ancestors.every(relDir => snapshot.untrackedDirs.has(relDir))) {
          // Expand every untracked directory of this snapshot once, shared by
          // all callers, rather than one `git ls-files` per caller's subset.
          // Untracked directories in porcelain output never nest, so a file's
          // membership in the union is the same as in its own ancestor's list.
          expandedFiles = await this.expandSnapshotUntrackedDirectories(rootPath, snapshot);
        } else {
          const expansions = await this.expandUntrackedDirectories(
            rootPath,
            ancestors.map(relDir => resolve(rootPath, relDir)),
            snapshot.generation,
          );
          for (const relFiles of expansions.values()) {
            for (const relFile of relFiles) {
              expandedFiles.add(relFile);
            }
          }
        }
      }

      for (const { filePath, normalizedPath } of requested) {
        let status = statusMap.get(normalizedPath);

        // Only files git actually listed inside the untracked directory count;
        // a gitignored one under the same directory does not.
        if (!status && expandedFiles.has(normalizedPath)) {
          status = {
            filePath,
            status: 'untracked',
            gitStatusCode: '??'
          };
        }

        result[filePath] = status
          ? { ...status, filePath }
          : { filePath, status: 'unchanged' };
      }
    }

    // Files outside any git root - mirror the old non-git-workspace behavior
    // by marking them untracked so they still show in the edited-files UI.
    for (const fp of filesWithoutRoot) {
      result[fp] = { filePath: fp, status: 'untracked' };
    }

    return result;
  }

  /**
   * The shared status of one repository, no older than the repository's
   * generation when this call arrived (#1729).
   *
   * - A cached snapshot whose generation is current (and within the TTL) is
   *   served without a spawn.
   * - A spawn already running for the current generation is joined.
   * - A spawn running for an OLDER generation is not: the caller joins the
   *   single spawn queued behind it, so it never receives a pre-change result.
   */
  private readRepoStatus(rootPath: string, options: GetFileStatusOptions = {}): Promise<RepoStatusSnapshot> {
    const root = resolve(rootPath);
    if (options.fresh) {
      this.rootGenerations.set(root, ++this.generationCounter);
    }
    const required = this.currentGeneration(root);

    const snapshot = this.snapshots.get(root);
    if (snapshot && snapshot.generation >= required && Date.now() - snapshot.takenAt < this.CACHE_TTL_MS) {
      return Promise.resolve(snapshot);
    }

    const running = this.inFlightSnapshots.get(root);
    if (running && running.generation >= required) {
      return running.promise;
    }

    const queued = this.queuedSnapshots.get(root);
    if (queued) {
      return queued;
    }

    if (running) {
      const next = running.promise
        .then(() => undefined, () => undefined)
        .then(() => {
          this.queuedSnapshots.delete(root);
          return this.startRepoStatus(root, rootPath);
        });
      this.queuedSnapshots.set(root, next);
      return next;
    }

    return this.startRepoStatus(root, rootPath);
  }

  private startRepoStatus(root: string, cwd: string): Promise<RepoStatusSnapshot> {
    const generation = this.currentGeneration(root);
    let promise: Promise<RepoStatusSnapshot>;
    promise = this.executeGitStatus(cwd)
      .then(output => {
        const snapshot: RepoStatusSnapshot = {
          generation,
          takenAt: Date.now(),
          statusMap: this.parseGitStatus(output),
          untrackedDirs: this.parseUntrackedDirectories(output),
        };
        const existing = this.snapshots.get(root);
        if (!existing || existing.generation <= generation) {
          this.snapshots.set(root, snapshot);
        }
        return snapshot;
      })
      .finally(() => {
        if (this.inFlightSnapshots.get(root)?.promise === promise) {
          this.inFlightSnapshots.delete(root);
        }
      });
    this.inFlightSnapshots.set(root, { generation, promise });
    return promise;
  }

  private currentGeneration(root: string): number {
    return Math.max(this.allRootsGeneration, this.rootGenerations.get(root) ?? 0);
  }

  /**
   * Advance the generation of every repository `changedPath` can affect: the
   * path itself, repositories below it, and the repository containing it.
   */
  private invalidateRepoStatus(changedPath?: string): void {
    const generation = ++this.generationCounter;
    if (!changedPath) {
      this.allRootsGeneration = generation;
      this.snapshots.clear();
      return;
    }
    const changed = resolve(changedPath);
    const roots = new Set<string>([
      changed,
      ...this.snapshots.keys(),
      ...this.inFlightSnapshots.keys(),
      ...this.rootGenerations.keys(),
    ]);
    for (const root of roots) {
      if (root === changed || root.startsWith(changed + path.sep) || changed.startsWith(root + path.sep)) {
        this.rootGenerations.set(root, generation);
        this.snapshots.delete(root);
      }
    }
  }

  /**
   * Untracked directories as git printed them: a `??` entry ending in `/`.
   * Relative to the repository root, normalized like `parseGitStatus` keys.
   */
  private parseUntrackedDirectories(statusOutput: string): Set<string> {
    const dirs = new Set<string>();
    for (const line of statusOutput.split('\n')) {
      if (!line.startsWith('?? ')) continue;
      const rawPath = line.substring(3).replace(/^"|"$/g, '');
      if (rawPath.endsWith('/')) {
        dirs.add(this.normalizePath(rawPath));
      }
    }
    return dirs;
  }

  /** Files git lists inside every untracked directory of `snapshot`, once per snapshot. */
  private expandSnapshotUntrackedDirectories(
    rootPath: string,
    snapshot: RepoStatusSnapshot,
  ): Promise<Set<string>> {
    if (!snapshot.untrackedExpansion) {
      const dirs = Array.from(snapshot.untrackedDirs).map(relDir => resolve(rootPath, relDir));
      const expansion = this.expandUntrackedDirectories(rootPath, dirs, snapshot.generation).then(expansions => {
        const files = new Set<string>();
        for (const relFiles of expansions.values()) {
          for (const relFile of relFiles) files.add(relFile);
        }
        return files;
      });
      // A failed expansion must not stick to the snapshot; the next caller retries.
      expansion.catch(() => {
        if (snapshot.untrackedExpansion === expansion) snapshot.untrackedExpansion = undefined;
      });
      snapshot.untrackedExpansion = expansion;
    }
    return snapshot.untrackedExpansion;
  }

  /**
   * Execute git status --porcelain command and return raw output
   * @private
   */
  private async executeGitStatus(workspacePath: string): Promise<string> {
    const key = resolve(workspacePath);
    const inFlight = this.inFlightGitStatus.get(key);
    if (inFlight) {
      return inFlight;
    }

    let statusPromise: Promise<string>;
    // `--no-optional-locks` keeps this read-only call from refreshing (and so
    // locking) `.git/index`, where it would contend with concurrent git
    // writers such as the commit path (NIM-2285). `core.quotePath=false` prints
    // non-ASCII names as they are, not as octal escapes that match no file.
    statusPromise = runGit(['-c', 'core.quotePath=false', '--no-optional-locks', 'status', '--porcelain'], {
      cwd: workspacePath,
      timeout: 5000, // Preserve the existing 5 second timeout.
    }).then(({ stdout }) => stdout).finally(() => {
      if (this.inFlightGitStatus.get(key) === statusPromise) {
        this.inFlightGitStatus.delete(key);
      }
    });
    this.inFlightGitStatus.set(key, statusPromise);
    // IMPORTANT: Don't trim() here as it removes the leading space from status codes.
    return statusPromise;
  }

  /**
   * Expand collapsed `?? dir/` entries into their individual files with ONE
   * asynchronous `git ls-files` per repository root.
   *
   * `getUncommittedFiles`, `getAllFileStatuses` and `getFileStatus` all need
   * this, and all three used to pay for it separately with one SYNCHRONOUS
   * child process per directory (NIM-2286). Requests are coalesced on the
   * repo root plus the directory set so concurrent callers expanding the same
   * directories share a single subprocess, mirroring `executeGitStatus`.
   *
   * The same generation rule as the status itself applies (#1729): a caller
   * never joins a listing that started before the change behind its request,
   * or a file created in the folder while that listing ran would come back
   * "unchanged". Such a caller joins the one listing queued behind the running
   * one for the same root and directory set.
   *
   * @param rootPath Absolute path to the git working-tree root.
   * @param dirAbsolutePaths Absolute paths of the untracked directories.
   * @param requiredGeneration Generation of the status snapshot the caller
   *   derived the directories from; the listing must be at least this new.
   * @returns Map from each directory to its files, relative to `rootPath`.
   * @private
   */
  private expandUntrackedDirectories(
    rootPath: string,
    dirAbsolutePaths: string[],
    requiredGeneration: number,
  ): Promise<Map<string, string[]>> {
    if (dirAbsolutePaths.length === 0) {
      return Promise.resolve(new Map());
    }

    const key = `${rootPath}\0${[...dirAbsolutePaths].sort().join('\0')}`;
    const running = this.inFlightUntrackedExpansion.get(key);
    if (running && running.generation >= requiredGeneration) {
      return running.promise;
    }

    const queued = this.queuedUntrackedExpansion.get(key);
    if (queued) {
      return queued;
    }

    if (running) {
      const next = running.promise
        .then(() => undefined, () => undefined)
        .then(() => {
          this.queuedUntrackedExpansion.delete(key);
          return this.startUntrackedExpansion(key, rootPath, dirAbsolutePaths);
        });
      this.queuedUntrackedExpansion.set(key, next);
      return next;
    }

    return this.startUntrackedExpansion(key, rootPath, dirAbsolutePaths);
  }

  private startUntrackedExpansion(
    key: string,
    rootPath: string,
    dirAbsolutePaths: string[],
  ): Promise<Map<string, string[]>> {
    const generation = this.currentGeneration(resolve(rootPath));
    let expansionPromise: Promise<Map<string, string[]>>;
    expansionPromise = getUntrackedFilesInDirectories(rootPath, dirAbsolutePaths).finally(() => {
      if (this.inFlightUntrackedExpansion.get(key)?.promise === expansionPromise) {
        this.inFlightUntrackedExpansion.delete(key);
      }
    });
    this.inFlightUntrackedExpansion.set(key, { generation, promise: expansionPromise });
    return expansionPromise;
  }

  /**
   * Parse git status --porcelain output into a map.
   *
   * Format: XY PATH
   * where XY is a two-character status code:
   * - First character: status in index (staged)
   * - Second character: status in working tree
   *
   * Common codes:
   * - ' M' = modified in working tree (not staged)
   * - 'M ' = modified and staged
   * - 'MM' = modified in both index and working tree
   * - 'A ' = added to index
   * - 'D ' = deleted from index
   * - ' D' = deleted in working tree
   * - '??' = untracked
   */
  private parseGitStatus(statusOutput: string): Map<string, FileGitStatus> {
    const statusMap = new Map<string, FileGitStatus>();

    if (!statusOutput) {
      return statusMap;
    }

    const lines = statusOutput.split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;

      // Git status format: XY PATH (or XY PATH -> NEWPATH for renames)
      // where XY is 2 characters and there's a single space separator
      const code = line.substring(0, 2);
      let filePath = line.substring(3);

      // Handle renames (R  old -> new)
      if (code.startsWith('R')) {
        const parts = filePath.split(' -> ');
        filePath = parts[parts.length - 1]; // Use new path
      }

      filePath = this.normalizePath(filePath);

      // Determine status from code
      let status: FileGitStatus['status'];
      if (code === '??') {
        status = 'untracked';
      } else if (code === ' D' || code === 'D ' || code === 'DD') {
        status = 'deleted';
      } else if (code[0] !== ' ') {
        // First character not space = staged
        status = 'staged';
      } else if (code[1] !== ' ') {
        // Second character not space = modified in working tree
        status = 'modified';
      } else {
        status = 'unchanged';
      }

      statusMap.set(filePath, {
        filePath,
        status,
        gitStatusCode: code
      });
    }

    return statusMap;
  }

  /**
   * Absolute paths of the untracked entries in `statusMap` that are directories.
   *
   * `git status --porcelain` marks untracked directories with a trailing slash,
   * but `parseGitStatus` normalizes that away, so stat the entry as the previous
   * per-entry code did. Entries that fail to stat (a path git quoted and
   * escaped, or one deleted since the status ran) are deliberately left out:
   * callers then treat them as plain files and report them as-is, which is what
   * the pre-batching code did in its catch block.
   *
   * @private
   */
  private collectUntrackedDirectories(
    rootPath: string,
    statusMap: Map<string, FileGitStatus>
  ): Set<string> {
    const untrackedDirs = new Set<string>();
    for (const [relativePath, fileStatus] of statusMap.entries()) {
      if (fileStatus.status !== 'untracked') continue;
      const absolutePath = resolve(rootPath, relativePath);
      try {
        if (statSync(absolutePath).isDirectory()) {
          untrackedDirs.add(absolutePath);
        }
      } catch {
        // Not stattable - treat as a file, matching the previous behavior.
      }
    }
    return untrackedDirs;
  }

  /**
   * Check if a directory is a git repository
   */
  private isGitRepository(workspacePath: string): boolean {
    try {
      const gitDir = join(workspacePath, '.git');
      return existsSync(gitDir);
    } catch {
      return false;
    }
  }

  /**
   * Normalize file path (remove leading ./, handle quotes, trailing slashes, etc.)
   */
  private normalizePath(filePath: string): string {
    // Remove quotes that git adds for paths with spaces
    let normalized = filePath.replace(/^"|"$/g, '');

    // Remove leading ./
    if (normalized.startsWith('./')) {
      normalized = normalized.substring(2);
    }

    // Remove trailing slash (git shows untracked directories with trailing slash)
    if (normalized.endsWith('/')) {
      normalized = normalized.slice(0, -1);
    }

    return normalized;
  }

  /**
   * Create empty result for non-git repos (all files as untracked).
   * This ensures checkboxes are shown for files in non-git directories.
   */
  private createEmptyResult(filePaths: string[]): GitStatusResult {
    const result: GitStatusResult = {};
    for (const filePath of filePaths) {
      result[filePath] = {
        filePath,
        status: 'untracked'
      };
    }
    return result;
  }

  /**
   * Get all uncommitted files in the workspace.
   * Returns files that are either:
   * - Untracked (not yet in git)
   * - Modified and not committed
   *
   * Does NOT include:
   * - Gitignored files
   * - Unchanged files
   *
   * @param workspacePath The workspace/repository path
   * @returns Array of file paths (relative to workspace) that have uncommitted changes
   */
  async getUncommittedFiles(workspacePath: string): Promise<string[]> {
    if (!workspacePath) {
      return [];
    }

    // Check if git is available on the system
    if (!isGitAvailable()) {
      return [];
    }

    // Check if this is a git repository
    if (!this.isGitRepository(workspacePath)) {
      return [];
    }

    // Check cache
    const cacheKey = `${workspacePath}:uncommitted`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < this.CACHE_TTL_MS) {
      // Cache stores GitStatusResult, but we need string[] for uncommitted files
      // Convert to array of file paths
      return Object.keys(cached.status);
    }

    const cacheGeneration = this.cacheGeneration;
    try {
      // The shared snapshot of this repository (#1729): the same `git status`
      // that serves every session's file list for this generation.
      const { statusMap, generation } = await this.readRepoStatus(workspacePath);

      // Expand every collapsed untracked directory in one batched git call
      // before building the result, so the output order below is unchanged.
      const untrackedDirs = this.collectUntrackedDirectories(workspacePath, statusMap);
      const expansions = await this.expandUntrackedDirectories(
        workspacePath,
        Array.from(untrackedDirs),
        generation,
      );

      // Filter for uncommitted files (untracked or modified, not deleted)
      // Convert relative paths to absolute paths using path.resolve
      const uncommittedFiles: string[] = [];
      const cacheResult: GitStatusResult = {};

      for (const [relativePath, fileStatus] of statusMap.entries()) {
        // Include if untracked, modified, staged, or deleted (but not unchanged)
        if (fileStatus.status === 'untracked' ||
            fileStatus.status === 'modified' ||
            fileStatus.status === 'staged' ||
            fileStatus.status === 'deleted') {
          // Convert to absolute path (git returns paths relative to workspace)
          const absolutePath = resolve(workspacePath, relativePath);

          // git status --porcelain collapses an untracked directory into a
          // single entry, so substitute the individual files git reported for
          // it. The expansion honors .gitignore, keeping an installed
          // node_modules/dist from exploding into tens of thousands of paths
          // (NIM-1782).
          if (untrackedDirs.has(absolutePath)) {
            for (const relFile of expansions.get(absolutePath) ?? []) {
              const filePath = resolve(workspacePath, relFile);
              uncommittedFiles.push(filePath);
              cacheResult[filePath] = {
                filePath,
                status: 'untracked',
                gitStatusCode: '??'
              };
            }
            continue; // Skip adding the directory itself
          }

          uncommittedFiles.push(absolutePath);

          // Cache with absolute path as key
          cacheResult[absolutePath] = {
            ...fileStatus,
            filePath: absolutePath
          };
        }
      }
      if (this.cacheGeneration === cacheGeneration) {
        this.cache.set(cacheKey, { status: cacheResult, timestamp: Date.now() });
      }

      return uncommittedFiles;
    } catch (error) {
      logEbadfDiagnostic('GitStatusService', error);
      console.error('[GitStatusService] Error getting uncommitted files:', error);
      // On error, return empty array
      return [];
    }
  }

  /**
   * Check if a workspace is a git repository
   *
   * @param workspacePath The workspace path to check
   * @returns True if workspace is a git repository
   */
  async isGitRepo(workspacePath: string): Promise<boolean> {
    return this.isGitRepository(workspacePath);
  }

  /**
   * Check if a workspace is a git worktree
   * A worktree is detected when .git is a file (not a directory) or when git rev-parse --git-dir contains "worktrees/"
   *
   * @param workspacePath The workspace path to check
   * @returns True if workspace is a git worktree
   */
  async isGitWorktree(workspacePath: string): Promise<boolean> {
    if (!workspacePath) {
      return false;
    }

    try {
      // Check if .git exists and is a file (not a directory)
      // In a worktree, .git is a file that points to the actual git directory
      const gitPath = join(workspacePath, '.git');
      const fs = require('fs');

      if (!existsSync(gitPath)) {
        return false;
      }

      const stats = fs.statSync(gitPath);
      if (stats.isFile()) {
        return true; // .git is a file = worktree
      }

      // Check if git is available before running git commands
      if (!isGitAvailable()) {
        return false;
      }

      // Also check via git command as a fallback
      const gitDir = execSync('git rev-parse --git-dir', {
        windowsHide: true,
        cwd: workspacePath,
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['pipe', 'pipe', 'pipe']
      }).trim();

      // If git-dir contains "worktrees/", it's a worktree
      return gitDir.includes('worktrees/');
    } catch (error) {
      // If git command fails, not a git repo or worktree
      return false;
    }
  }

  /**
   * Get the main worktree path (repository root) for a given worktree
   *
   * @param workspacePath The worktree path
   * @returns The main worktree path, or null if not a worktree
   */
  private getMainWorktreePath(workspacePath: string): string | null {
    try {
      // Get the common git directory (contains the actual repo)
      const commonDir = execSync('git rev-parse --git-common-dir', {
        windowsHide: true,
        cwd: workspacePath,
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['pipe', 'pipe', 'pipe']
      }).trim();

      // List all worktrees
      const worktreeList = execSync('git worktree list --porcelain', {
        windowsHide: true,
        cwd: workspacePath,
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['pipe', 'pipe', 'pipe']
      });

      // Parse worktree list to find the main worktree
      const lines = worktreeList.split('\n');
      let currentPath: string | null = null;
      let currentBranch: string | null = null;

      for (const line of lines) {
        if (line.startsWith('worktree ')) {
          currentPath = line.substring('worktree '.length);
        } else if (line.startsWith('HEAD ')) {
          // This is the main worktree (has HEAD but no branch line follows)
          if (currentPath) {
            return currentPath;
          }
        } else if (line.startsWith('branch ')) {
          currentBranch = line.substring('branch '.length).replace('refs/heads/', '');
        } else if (line === '') {
          // End of worktree entry
          // Main worktree typically comes first and has no specific branch in the format
          currentPath = null;
          currentBranch = null;
        }
      }

      // Fallback: find the first worktree (which is usually the main one)
      const firstWorktreeMatch = worktreeList.match(/^worktree (.+)$/m);
      if (firstWorktreeMatch) {
        return firstWorktreeMatch[1];
      }

      return null;
    } catch (error) {
      console.error('[GitStatusService] Error getting main worktree path:', error);
      return null;
    }
  }

  /**
   * Get the current branch name for a workspace
   *
   * @param workspacePath The workspace path
   * @returns The current branch name, or null if detached HEAD or error
   */
  private getCurrentBranch(workspacePath: string): string | null {
    try {
      const branch = execSync('git branch --show-current', {
        windowsHide: true,
        cwd: workspacePath,
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['pipe', 'pipe', 'pipe']
      }).trim();

      return branch || null;
    } catch (error) {
      return null;
    }
  }

  /**
   * Get files modified in the worktree relative to the main repository branch
   * Returns absolute file paths for:
   * 1. Files committed in worktree branch but not in main branch
   * 2. Files with uncommitted changes (staged, modified, or untracked)
   *
   * @param workspacePath The worktree path
   * @returns Array of absolute file paths modified in the worktree
   */
  async getWorktreeModifiedFiles(workspacePath: string): Promise<string[]> {
    if (!workspacePath) {
      return [];
    }

    // Check if this is a worktree
    const isWorktree = await this.isGitWorktree(workspacePath);
    if (!isWorktree) {
      return [];
    }

    // Check cache
    const cacheKey = `${workspacePath}:worktree-modified`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < this.CACHE_TTL_MS) {
      return Object.keys(cached.status);
    }

    const cacheGeneration = this.cacheGeneration;
    try {
      // Get the current branch of this worktree
      const worktreeBranch = this.getCurrentBranch(workspacePath);
      if (!worktreeBranch) {
        console.error('[GitStatusService] Could not determine worktree branch');
        return [];
      }

      // Get the main worktree path
      const mainWorktreePath = this.getMainWorktreePath(workspacePath);
      if (!mainWorktreePath) {
        console.error('[GitStatusService] Could not determine main worktree path');
        return [];
      }

      // Get the current branch of the main repository
      const mainBranch = this.getCurrentBranch(mainWorktreePath);
      if (!mainBranch) {
        console.error('[GitStatusService] Could not determine main repository branch');
        return [];
      }

      // Use a Set to collect unique file paths
      const filePathSet = new Set<string>();
      const cacheResult: GitStatusResult = {};

      // 1. Get files committed in worktree branch but not in main branch
      // Use three-dot diff to show changes in worktree branch since it diverged from main branch
      const diffOutput = execSync(`git diff --name-only ${mainBranch}...${worktreeBranch}`, {
        windowsHide: true,
        cwd: workspacePath,
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['pipe', 'pipe', 'pipe']
      }).trim();

      if (diffOutput) {
        const lines = diffOutput.split('\n');
        for (const line of lines) {
          if (!line.trim()) continue;

          const relativePath = this.normalizePath(line);
          const absolutePath = resolve(workspacePath, relativePath);
          filePathSet.add(absolutePath);

          cacheResult[absolutePath] = {
            filePath: absolutePath,
            status: 'modified'
          };
        }
      }

      // 2. Get uncommitted files (staged, modified, or untracked)
      const uncommittedFiles = await this.getUncommittedFiles(workspacePath);
      for (const absolutePath of uncommittedFiles) {
        filePathSet.add(absolutePath);

        // Only add to cache if not already there
        if (!cacheResult[absolutePath]) {
          cacheResult[absolutePath] = {
            filePath: absolutePath,
            status: 'modified'
          };
        }
      }

      // Cache the result
      if (this.cacheGeneration === cacheGeneration) {
        this.cache.set(cacheKey, { status: cacheResult, timestamp: Date.now() });
      }

      // Convert Set to Array
      return Array.from(filePathSet);
    } catch (error) {
      logEbadfDiagnostic('GitStatusService', error);
      console.error('[GitStatusService] Error getting worktree modified files:', error);
      return [];
    }
  }

  /**
   * Get all changed files with their git status.
   * Returns a map of absolute file paths to their status (modified, staged, untracked, deleted).
   * Does NOT include unchanged files or gitignored files.
   *
   * @param workspacePath The workspace/repository path
   * @returns Map of absolute file paths to their git status
   */
  async getAllFileStatuses(workspacePath: string): Promise<GitStatusResult> {
    if (!workspacePath) {
      return {};
    }

    // Check if git is available on the system
    if (!isGitAvailable()) {
      return {};
    }

    // Check if this is a git repository
    if (!this.isGitRepository(workspacePath)) {
      return {};
    }

    // Check cache (use null byte separator to avoid path collisions with colons on Windows)
    const cacheKey = `${workspacePath}\0all-statuses`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < this.CACHE_TTL_MS) {
      return cached.status;
    }

    const cacheGeneration = this.cacheGeneration;
    try {
      // The shared snapshot of this repository (#1729): the same `git status`
      // that serves every session's file list for this generation.
      const { statusMap, generation } = await this.readRepoStatus(workspacePath);

      // Expand every collapsed untracked directory in one batched git call.
      const untrackedDirs = this.collectUntrackedDirectories(workspacePath, statusMap);
      const expansions = await this.expandUntrackedDirectories(
        workspacePath,
        Array.from(untrackedDirs),
        generation,
      );

      // Build result with absolute paths
      const result: GitStatusResult = {};
      for (const [relativePath, fileStatus] of statusMap.entries()) {
        // Only include changed files (not unchanged)
        if (fileStatus.status !== 'unchanged') {
          const absolutePath = resolve(workspacePath, relativePath);

          // Substitute the individual files git reported for a collapsed
          // untracked directory. The expansion honors .gitignore so an
          // installed node_modules/dist doesn't explode into tens of thousands
          // of paths (NIM-1782).
          if (untrackedDirs.has(absolutePath)) {
            for (const relFile of expansions.get(absolutePath) ?? []) {
              const filePath = resolve(workspacePath, relFile);
              result[filePath] = {
                filePath,
                status: 'untracked',
                gitStatusCode: '??'
              };
            }
            continue; // Skip adding the directory itself
          }

          result[absolutePath] = {
            ...fileStatus,
            filePath: absolutePath
          };
        }
      }

      // Cache the result
      if (this.cacheGeneration === cacheGeneration) {
        this.cache.set(cacheKey, { status: result, timestamp: Date.now() });
      }

      return result;
    } catch (error) {
      logEbadfDiagnostic('GitStatusService', error);
      console.error('[GitStatusService] Error getting all file statuses:', error);
      return {};
    }
  }

  /**
   * Check if a workspace has a GitHub remote
   *
   * @param workspacePath The workspace path to check
   * @returns True if the workspace has a GitHub remote URL
   */
  async hasGitHubRemote(workspacePath: string): Promise<boolean> {
    if (!workspacePath) {
      return false;
    }

    // Check if this is a git repository
    if (!this.isGitRepository(workspacePath)) {
      return false;
    }

    // Check if git is available
    if (!isGitAvailable()) {
      return false;
    }

    try {
      // Get remote URL (typically origin)
      const remoteUrl = execSync('git remote get-url origin', {
        windowsHide: true,
        cwd: workspacePath,
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['pipe', 'pipe', 'pipe']
      }).trim();

      // Check if URL contains github.com
      return remoteUrl.includes('github.com');
    } catch (error) {
      // If command fails (no remote), return false
      return false;
    }
  }

  /**
   * Resolve the workspace's preferred GitHub remote into an `owner/repo` tuple plus host
   * and the name of the git remote it came from.
   *
   * Used by the PR review panel to decide whether to show the
   * "Pull Requests" gutter button and to drive `gh api` requests. Supports
   * both SSH (`git@host:owner/repo.git`) and HTTPS (`https://host/owner/repo.git`)
   * remotes, and arbitrary hosts (GitHub Enterprise — `gh` handles the
   * underlying authentication; we only need to pass `owner/repo`).
   *
   * Honors the base remote selected through `gh repo set-default`, then the
   * current branch's tracking remote, before falling back to origin.
   * Returns null when no candidate exists, when git is unavailable, or when
   * none of the candidate URLs can be parsed.
   */
  async parseGitHubRemote(workspacePath: string): Promise<{ remote: string; host: string; remoteName: string } | null> {
    if (!workspacePath) {
      return null;
    }
    if (!this.isGitRepository(workspacePath)) {
      return null;
    }
    if (!isGitAvailable()) {
      return null;
    }

    for (const remoteName of await getPreferredRemoteNames(workspacePath)) {
      const remoteUrl = await runGitText(workspacePath, ['remote', 'get-url', '--', remoteName]);
      const parsed = remoteUrl ? parseGitRemoteUrl(remoteUrl) : null;
      if (parsed) return { ...parsed, remoteName };
    }

    return null;
  }

  /**
   * Clear the cache for a specific workspace or all workspaces
   */
  clearCache(workspacePath?: string): void {
    this.cacheGeneration += 1;
    this.invalidateRepoStatus(workspacePath);
    if (workspacePath) {
      // Clear cache entries for this workspace.
      //
      // The derived caches use `${workspacePath}:uncommitted`,
      // `${workspacePath}:worktree-modified` and `${workspacePath}\0all-statuses`,
      // so match either separator. The shared per-repository snapshots that
      // `getFileStatus` reads are invalidated above by generation.
      const keysToDelete: string[] = [];
      for (const key of this.cache.keys()) {
        if (key.startsWith(`${workspacePath}:`) || key.startsWith(`${workspacePath}\0`)) {
          keysToDelete.push(key);
        }
      }
      keysToDelete.forEach(key => this.cache.delete(key));
    } else {
      // Clear entire cache
      this.cache.clear();
    }
  }

}

let sharedGitStatusService: GitStatusService | null = null;

/**
 * The process-wide instance the git status IPC handlers serve from. Change
 * signals must reach this instance, or its snapshots go stale.
 */
export function getSharedGitStatusService(): GitStatusService {
  if (!sharedGitStatusService) sharedGitStatusService = new GitStatusService();
  return sharedGitStatusService;
}

/** Invalidate the shared status of the repositories `workspacePath` can affect. */
export function clearSharedGitStatusCache(workspacePath?: string): void {
  sharedGitStatusService?.clearCache(workspacePath);
}

function runGitText(workspacePath: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        windowsHide: true,
        cwd: workspacePath,
        encoding: 'utf8',
        timeout: 5000,
      },
      (error, stdout) => resolve(error ? null : stdout.trim()),
    );
  });
}

async function getPreferredRemoteNames(workspacePath: string): Promise<string[]> {
  const candidates: string[] = [];
  const resolvedConfig = await runGitText(workspacePath, [
    'config',
    '--get-regexp',
    '^remote\\..*\\.gh-resolved$',
  ]);

  for (const line of resolvedConfig?.split(/\r?\n/) ?? []) {
    const match = line.match(/^remote\.(.+)\.gh-resolved\s+(.+)$/);
    if (match?.[2].trim() === 'base') candidates.push(match[1]);
  }

  const branch = await runGitText(workspacePath, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (branch) {
    const trackingRemote = await runGitText(workspacePath, [
      'config',
      '--get',
      `branch.${branch}.remote`,
    ]);
    if (trackingRemote) candidates.push(trackingRemote);
  }

  candidates.push('origin');
  return [...new Set(candidates)];
}

/**
 * Pure helper that parses a git remote URL into `{ remote, host }`.
 *
 * Exported for unit testing and reuse by IPC handlers. Supports the four
 * shapes git itself emits:
 *   - `git@github.com:owner/repo.git`
 *   - `ssh://git@github.com/owner/repo.git`
 *   - `https://github.com/owner/repo.git`
 *   - `https://github.com/owner/repo`
 *
 * Returns null when the URL doesn't resemble a git host URL or the path
 * doesn't carry an `owner/repo` segment.
 */
export function parseGitRemoteUrl(url: string): { remote: string; host: string } | null {
  if (!url) return null;

  // SSH shorthand: git@host:owner/repo(.git)
  const sshMatch = url.match(/^(?:[\w.-]+@)?([\w.-]+):([\w.-]+\/[\w.-]+?)(?:\.git)?$/);
  if (sshMatch) {
    return { host: sshMatch[1], remote: sshMatch[2] };
  }

  // ssh:// or https:// URL
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.replace(/^\//, '').split('/');
    if (segments.length < 2) return null;
    const owner = segments[0];
    const repo = segments[1].replace(/\.git$/, '');
    if (!owner || !repo) return null;
    return { host: parsed.hostname, remote: `${owner}/${repo}` };
  } catch {
    return null;
  }
}

/**
 * A pull request cannot be fetched because no single git remote is known to
 * hold it. The message is shown to the user, so it is built only from the
 * `owner/repo` slug and remote names, never from a URL or git's own output.
 */
export class PullRequestRemoteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PullRequestRemoteError';
  }
}

/**
 * The name of the git remote to fetch an `owner/repo` pull request from.
 *
 * Args:
 *     remotes::Array<{ name: string; refs: { fetch: string } }>: Remotes as
 *         simple-git `getRemotes(true)` returns them.
 *     repo::string: The `owner/repo` slug, compared without regard to case.
 *     selectedRemoteName::string: The remote the caller selected, as
 *         `parseGitHubRemote` returns it. Only that remote is accepted, and
 *         only while it still points at `repo`.
 *
 * Returns:
 *     string: The matching remote name.
 *
 * Throws PullRequestRemoteError when the selected remote is gone or points
 * elsewhere. Without a selection, throws when no remote matches or when the
 * matches are on different hosts: a guess could name a different repository.
 */
export function remoteNameForRepo(
  remotes: Array<{ name: string; refs: { fetch: string } }>,
  repo: string,
  selectedRemoteName?: string,
): string {
  const wanted = repo.toLowerCase();
  const matches = remotes.flatMap(({ name, refs }) => {
    const parsed = parseGitRemoteUrl(refs.fetch);
    return parsed?.remote.toLowerCase() === wanted ? [{ name, host: parsed.host.toLowerCase() }] : [];
  });
  if (selectedRemoteName) {
    if (matches.some((match) => match.name === selectedRemoteName)) return selectedRemoteName;
    throw new PullRequestRemoteError(
      `Git remote "${selectedRemoteName}" no longer points at ${repo}. Check your git remotes and try again.`,
    );
  }
  if (matches.length === 0) {
    throw new PullRequestRemoteError(`No git remote points at ${repo}. Add a remote for it and try again.`);
  }
  if (matches.some((match) => match.host !== matches[0].host)) {
    const names = matches.map((match) => match.name).join(', ');
    throw new PullRequestRemoteError(
      `Multiple git remotes on different hosts point at ${repo}: ${names}. Cannot tell which one has the pull request.`,
    );
  }
  return matches[0].name;
}
