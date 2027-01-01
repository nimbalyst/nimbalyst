import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import * as path from 'path';
import ignore, { Ignore } from 'ignore';
import { RecoveringFileWatcher, type WatchFailure, type WatchOverflow } from './RecoveringFileWatcher';
import { addNativeWatchPath, createWorkspaceNativeWatcher, drainNativeFileEvents, type NativeWatchHandle } from './WorkspaceNativeWatcher';
import { supportsRecursiveWatch } from './watchPlatform';
import { pathExistsAfterRename } from './pathExistsAfterRename';
import { ATOMIC_WRITE_TEMP_SUFFIX, RECOVERY_SNAPSHOT_INFIX } from './safeFileWrite';
import type { FileWatchHealth } from '../../shared/fileWatchHealth';
import { shouldExcludeDir } from '../utils/fileFilters';
import { readGitExcludeRules, readGitExcludeRulesSync, resolveGlobalExcludesFile } from '../utils/gitExcludes';
import { gitCommonDir, listIgnoredNestedRepositories } from '../utils/gitUtils';

/*
 * The watch below the listener fan-out (#2049): one native handle per root,
 * git's ignore rules, the replay buffer and rename resolution. It reports
 * through injected sinks and imports nothing main-only (no logger, electron or
 * store), so it can later run outside the main process.
 */

/**
 * .git is always ignored — it's an internal data structure, never user content.
 * Everything else is determined by .gitignore (or fallback patterns).
 */
const ALWAYS_IGNORED_DIRS = new Set(['.git']);

/**
 * Top-level directory names (relative to workspace root) that are
 * macOS system/protected dirs and should be ignored entirely.
 * These only apply when the workspace root IS one of these (e.g. opening /).
 */
const IGNORED_TOP_DIRS = new Set([
  '.Trash', 'Library', 'Applications', 'Documents',
  'Downloads', 'Music', 'Pictures', 'Movies', 'Public',
  '.Spotlight-V100', '.TemporaryItems', '.fseventsd',
]);

/** OS junk files that should be silently ignored. */
const IGNORED_BASENAMES = new Set(['.DS_Store', 'Thumbs.db']);

/**
 * Fallback ignore patterns used when no .gitignore exists (non-git projects).
 *
 * When a .gitignore IS present, we trust it completely and don't add these.
 * When it ISN'T present, the project isn't under version control and there's
 * no authoritative source of what to ignore, so we use common conventions
 * for directories that are almost always generated/cached output.
 */
const FALLBACK_IGNORE_PATTERNS = [
  // Package managers
  'node_modules/',
  '.pnp/',
  '.yarn/',
  'bower_components/',

  // Build output
  'dist/',
  'build/',
  'out/',
  'target/',
  '.output/',

  // Framework caches
  '.next/',
  '.nuxt/',
  '.svelte-kit/',
  '.cache/',
  '.turbo/',
  '.parcel-cache/',
  '.webpack/',

  // Test/coverage
  'coverage/',

  // IDE
  '.vscode/',
  '.idea/',

  // Misc
  '.wrangler/',
  '__pycache__/',
  '*.pyc',
  '.DS_Store',
  'Thumbs.db',
];

// ---------------------------------------------------------------------------
// Path normalization
// ---------------------------------------------------------------------------

/** Normalize a path to forward slashes for consistent Set comparisons across platforms. */
export function normalizeToForwardSlash(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * Folders that hold the user's own Markdown although projects ignore them:
 * `nimbalyst-local/` keeps local plans and the default Local wiki, and is
 * usually listed in `.gitignore` or `info/exclude`. On Linux chokidar never
 * walks into a folder the `ignored` callback rejects, so a plan created there
 * later would raise no event for project sync or change tracking. These folders
 * are walked whatever the ignore rules say; their non-Markdown files are still
 * filtered per event. Every other ignored folder is still pruned: walking them
 * is what exhausted the inotify limit in #2014.
 */
const WALKED_IGNORED_DIRS = new Set(['nimbalyst-local']);

function isInWalkedIgnoredDir(relativePath: string): boolean {
  return normalizeToForwardSlash(relativePath).split('/').some(segment => WALKED_IGNORED_DIRS.has(segment));
}

export function pathContainsExcludedDir(relativePath: string): boolean {
  const normalized = normalizeToForwardSlash(relativePath);
  if (/(?:^|\/)nimbalyst-local\/attachments(?:\/|$)/.test(normalized)) return true;
  const segments = normalized.split('/').filter(Boolean);
  return segments.some((segment) => shouldExcludeDir(segment));
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One translated native event, or one replayed dropped event. */
export interface WatchCoreItem {
  type: 'change' | 'add' | 'unlink';
  path: string;
  /** Native push time, the earliest one kept when the queue coalesces. */
  observedAt: number;
  /** The path is gitignored. */
  bypassed: boolean;
  /** Gitignored and not bypassed: only structure listeners get it. */
  dropped: boolean;
  /** From the replay buffer, after a bypass was added for the path. */
  replayed: boolean;
}

export interface WatchCoreLog {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export interface WatchCoreSinks {
  log: WatchCoreLog;
  /** Extra fields for the health log line, such as the subscriber count. */
  logFields?: () => Record<string, unknown>;
  event(item: WatchCoreItem): void;
  health(health: FileWatchHealth): void;
  gitignoreChanged(): void;
  /** A start attempt's create settled; `generation` is the attempt's. */
  settled?(generation: number): void;
}

/** Dropped gitignored event stored in replay buffer. */
interface DroppedGitignoreEvent {
  absolutePath: string;
  eventType: 'change' | 'add' | 'unlink' | 'rename';
  timestamp: number;
}

/** Max entries in the replay buffer per workspace. */
const REPLAY_BUFFER_MAX = 50;
/** TTL for replay buffer entries (ms). */
const REPLAY_BUFFER_TTL_MS = 5000;

const INOTIFY_WATCH_LIMIT_PATH = '/proc/sys/fs/inotify/max_user_watches';

/** Actionable text for the first ENOSPC of a run: retries cannot raise the OS watch limit. */
function describeWatchLimitFailure(workspacePath: string, nextRetryAt: number | undefined): string {
  const retry = nextRetryAt === undefined ? ''
    : ` Next retry in ${Math.max(0, Math.round((nextRetryAt - Date.now()) / 1000))}s.`;
  if (process.platform !== 'linux') {
    return `[WorkspaceEventBus] File watch limit reached for ${workspacePath} (ENOSPC); add large folders to .gitignore.${retry}`;
  }
  let limit = '';
  try {
    const value = Number.parseInt(fs.readFileSync(INOTIFY_WATCH_LIMIT_PATH, 'utf-8'), 10);
    if (Number.isFinite(value)) limit = ` (${value})`;
  } catch {
    // The limit is only context for the message.
  }
  return `[WorkspaceEventBus] inotify watch limit${limit} reached for ${workspacePath}; add large folders to .gitignore or raise fs.inotify.max_user_watches.${retry}`;
}

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

/**
 * Fast pre-filter for paths that should ALWAYS be ignored regardless of
 * .gitignore. Only .git internals, macOS system dirs, and OS junk files.
 *
 * Everything else (node_modules, dist, build, etc.) is determined by .gitignore
 * or the fallback patterns. This keeps the hardcoded list minimal and correct.
 */
function shouldIgnoreHardcoded(relativePath: string): boolean {
  const segments = relativePath.split('/').filter(Boolean);
  if (segments.length === 0) return false;

  // Ignore macOS system/protected top-level directories
  if (IGNORED_TOP_DIRS.has(segments[0])) {
    return true;
  }

  // Ignore .git internals (always correct to ignore)
  for (const seg of segments) {
    if (ALWAYS_IGNORED_DIRS.has(seg)) {
      return true;
    }
  }

  if (pathContainsExcludedDir(relativePath)) {
    return true;
  }

  const basename = segments[segments.length - 1];

  // Scratch files from an atomic save. They exist for microseconds inside the
  // workspace, and surfacing them would emit an add/unlink pair per autosave.
  if (basename.endsWith(ATOMIC_WRITE_TEMP_SUFFIX)) {
    return true;
  }

  // Snapshots of content an unconditional overwrite was about to destroy
  // (#3684). They sit beside the file so the user can find them, but they are
  // recovery artifacts, not documents -- keep them out of the tree.
  if (basename.includes(RECOVERY_SNAPSHOT_INFIX)) {
    return true;
  }

  // Ignore OS junk files
  if (IGNORED_BASENAMES.has(basename)) {
    return true;
  }

  // Ignore Unix socket files (e.g. .gnupg/S.gpg-agent)
  if (basename.startsWith('S.')) {
    return true;
  }

  return false;
}

/**
 * Every filter follows git's precedence, lowest first: the global excludes file
 * (`core.excludesFile`), the repository's `info/exclude`, then the root
 * `.gitignore`. Later rules win, so a `.gitignore` negation re-includes a path
 * the exclude files ignore.
 *
 * Known limitation: edits to `info/exclude` or the global excludes file apply
 * from the next watcher start, not live. They sit under `.git`, which is never
 * watched, or outside the workspace.
 */
async function loadGitignoreFilter(workspacePath: string, globalExcludesFile: string | null): Promise<Ignore> {
  const excludeRules = await readGitExcludeRules(workspacePath, globalExcludesFile);
  const gitignorePath = path.join(workspacePath, '.gitignore');
  try {
    const content = await fsPromises.readFile(gitignorePath, 'utf-8');
    return ignore().add(excludeRules).add(content);
  } catch {
    return ignore().add(excludeRules).add(FALLBACK_IGNORE_PATTERNS);
  }
}

function loadWorkspaceGitignoreFilterSync(workspacePath: string, globalExcludesFile: string | null): Ignore {
  const excludeRules = readGitExcludeRulesSync(workspacePath, globalExcludesFile);
  const gitignorePath = path.join(workspacePath, '.gitignore');
  try {
    const content = fs.readFileSync(gitignorePath, 'utf-8');
    return ignore().add(excludeRules).add(content);
  } catch {
    return ignore().add(excludeRules).add(FALLBACK_IGNORE_PATTERNS);
  }
}

/**
 * Synchronous loader for nested-repo ignore rules. Used from the chokidar
 * `ignored` callback, which must return synchronously, so the `Ignore` instance
 * has to materialize on first miss without `await`, and only reads files. Holds
 * just the nested repo's exclude files when it has no `.gitignore` — we don't
 * fall back to the workspace patterns at the nested level because a nested
 * repo's silence is its own choice.
 */
function loadGitignoreFilterSync(rootPath: string, globalExcludesFile: string | null): Ignore {
  const excludeRules = readGitExcludeRulesSync(rootPath, globalExcludesFile);
  const gitignorePath = path.join(rootPath, '.gitignore');
  try {
    const content = fs.readFileSync(gitignorePath, 'utf-8');
    return ignore().add(excludeRules).add(content);
  } catch {
    return ignore().add(excludeRules);
  }
}

/**
 * Walk up from `dirname(absolutePath)` to find the deepest enclosing directory
 * that contains a `.git` entry, bounded at `workspaceAbs`. Memoizes per-directory
 * results so a chokidar walk over 100k entries does at most one `existsSync`
 * per unique ancestor. Mirrors the boundary semantics of
 * `GitStatusService.findGitRootForFile` — out-of-boundary inputs return null
 * so we never resolve to an unrelated repo higher up the filesystem.
 */
function findGitRootForPathCached(
  absolutePath: string,
  workspaceAbs: string,
  cache: Map<string, string | null>,
): string | null {
  const sep = path.sep;
  const boundaryWithSep = workspaceAbs.endsWith(sep) ? workspaceAbs : workspaceAbs + sep;
  if (absolutePath !== workspaceAbs && !absolutePath.startsWith(boundaryWithSep)) {
    return null;
  }

  const ancestorsVisited: string[] = [];
  let dir = path.dirname(absolutePath);
  let result: string | null = null;

  while (true) {
    const cached = cache.get(dir);
    if (cached !== undefined) {
      result = cached;
      break;
    }
    ancestorsVisited.push(dir);

    try {
      if (fs.existsSync(path.join(dir, '.git'))) {
        result = dir;
        break;
      }
    } catch {
      // ignore - keep walking
    }

    if (dir === workspaceAbs) {
      result = null;
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      result = null;
      break;
    }
    if (!parent.startsWith(boundaryWithSep) && parent !== workspaceAbs) {
      result = null;
      break;
    }
    dir = parent;
  }

  // Every ancestor we crossed shares the same owning root.
  for (const visited of ancestorsVisited) {
    cache.set(visited, result);
  }
  return result;
}

function ignoredBy(filter: Ignore, relativePath: string): boolean {
  return filter.ignores(relativePath) || filter.ignores(relativePath + '/');
}

function isGitignoreFile(absolutePath: string): boolean {
  return path.basename(absolutePath) === '.gitignore';
}

/**
 * Long enough for a busy main process to get to an event, and far shorter than
 * the hour NTFS waits before it saves a new access time.
 */
const READ_NOTIFICATION_AGE_MS = 10 * 60 * 1000;

/**
 * Windows also reports a file that was only read. libuv asks for last-access
 * changes (libuv/libuv#5449, removed after 1.53), and NTFS saves a new access
 * time on the first read in an hour. One git command or text search over the
 * checkout then looks like thousands of edits, and every session reads and
 * caches each of those files.
 *
 * Such a file was read just now and last changed well before that. An edit
 * always moves the change time, including edits that restore the modified time.
 * Both ages come from the volume's own clock, so a file server with a wrong
 * clock cannot make an edit look old. Events stay when the volume cannot answer:
 * FAT has no change time (it reads as one from before the file existed), and
 * cloud drives do not save when a file was read.
 */
function isReadNotification(filePath: string, observedAt: number): boolean {
  if (process.platform !== 'win32') return false;
  try {
    const { atimeMs, birthtimeMs, ctimeMs, mtimeMs } = fs.statSync(filePath);
    return ctimeMs >= birthtimeMs
      && Math.abs(observedAt - atimeMs) < READ_NOTIFICATION_AGE_MS
      && atimeMs - Math.max(ctimeMs, mtimeMs) > READ_NOTIFICATION_AGE_MS;
  } catch {
    return false;
  }
}

/** Returns true if a file has a .md extension. */
function isMarkdownFile(filePath: string): boolean {
  return path.extname(filePath).toLowerCase() === '.md';
}

// ---------------------------------------------------------------------------
// WorkspaceWatchCore
// ---------------------------------------------------------------------------

/**
 * Watches one workspace root: one instance per bus entry. A stopped core
 * never starts again; the bus makes a new one.
 */
export class WorkspaceWatchCore {
  private readonly lifecycle: RecoveringFileWatcher<NativeWatchHandle>;
  private disposed = false;
  /** Folders expanded in the tree; Linux adds them to the handle. */
  private readonly expandedPaths = new Set<string>();
  /** Forward-slash paths that bypass gitignore filtering. */
  private readonly gitignoreBypassPaths = new Set<string>();
  /** Workspace-root ignore filter: git's exclude files plus .gitignore (or fallback patterns when none exists). */
  private workspaceGitignoreFilter: Ignore = ignore();
  /** git's global excludes file, resolved once per watcher start: the sync loaders must not run git. */
  private globalExcludesFile: string | null = null;
  /** Each nested checkout's own global excludes file, once git has resolved it. */
  private readonly excludesFileByRoot = new Map<string, string | null>();
  /** Nested checkouts whose global excludes file git is resolving. */
  private readonly resolvingExcludesFor = new Set<string>();
  /** Paths the Linux `ignored` callback rejected for ignore rules; chokidar does not revisit them. */
  private readonly prunedPaths = new Set<string>();
  /** Lazily loaded nested-repo .gitignore filters, keyed by absolute git-root path. */
  private readonly nestedGitignoreCache = new Map<string, Ignore>();
  /** Memoized git-root lookup keyed by directory, so the chokidar walk visits each ancestor at most once. */
  private readonly gitRootDirCache = new Map<string, string | null>();
  /** The workspace root's shared git dir; null when the root is not a repo. */
  private workspaceCommonDir: string | null = null;
  /** Per checkout root: whether it belongs to another repository than the workspace's. */
  private readonly separateCheckoutCache = new Map<string, boolean>();
  /** Ring buffer of recently dropped gitignored events for replay on bypass registration. */
  private replayBuffer: DroppedGitignoreEvent[] = [];
  /** Rename probes still deciding between add and unlink. */
  private readonly renameWork = new Set<Promise<unknown>>();

  constructor(
    private readonly root: string,
    private readonly sinks: WatchCoreSinks,
    options: { initialGeneration?: number } = {},
  ) {
    this.lifecycle = new RecoveringFileWatcher(
      (current, fail, ready) => this.create(current, fail, ready),
      (health, overflow) => this.healthChanged(health, overflow),
      error => this.sinks.log.error('[WorkspaceEventBus] Watcher close failed:', error),
      { initialGeneration: options.initialGeneration, onStartSettled: generation => this.sinks.settled?.(generation) },
    );
  }

  get health(): FileWatchHealth {
    return this.lifecycle.health;
  }

  start(): Promise<void> {
    return this.lifecycle.start();
  }

  /** Publishes `stopped` and closes the handle before it returns. */
  stop(): Promise<void> {
    this.disposed = true;
    const stopped = this.lifecycle.stop();
    this.gitignoreBypassPaths.clear();
    this.replayBuffer = [];
    return stopped;
  }

  /** Linux: watch an expanded folder, now if a handle exists and on every later handle. */
  addPath(folder: string): void {
    this.expandedPaths.add(folder);
    const watcher = this.lifecycle.handle;
    if (watcher) addNativeWatchPath(watcher, folder, this.scanning);
  }

  removePath(folder: string): void {
    this.expandedPaths.delete(folder);
    const watcher = this.lifecycle.handle;
    if (watcher && 'unwatch' in watcher) {
      watcher.unwatch(folder);
    }
  }

  /**
   * `key` is the forward-slash form the bypass set and the per-event check use;
   * `nativePath` is the path as given, for the Linux handle. The set changes
   * first: chokidar asks `ignored` about the path inside `add()`.
   */
  bypassAdd(key: string, nativePath: string): void {
    this.gitignoreBypassPaths.add(key);

    // On Linux, ensure chokidar watches this specific path
    const watcher = this.lifecycle.handle;
    if (!supportsRecursiveWatch && watcher) addNativeWatchPath(watcher, nativePath, this.scanning);

    // Replay any recently dropped events for this path
    this.replayDroppedEvents(key);
  }

  bypassRemove(key: string): void {
    this.gitignoreBypassPaths.delete(key);
  }

  replayClear(): void {
    this.replayBuffer = [];
  }

  /** Resolves once queued native events and this core's rename probes have been delivered. */
  async drain(): Promise<void> {
    const handle = this.lifecycle.handle;
    if (handle) await drainNativeFileEvents(handle);
    await Promise.all(this.renameWork);
  }

  /** Whether the installed handle's initial scan is still running (Linux). */
  private get scanning(): boolean {
    return this.lifecycle.scanning;
  }

  private async create(
    current: () => boolean,
    fail: WatchFailure,
    ready: () => void,
  ): Promise<NativeWatchHandle> {
    const root = this.root;
    // Running git is async, so it happens here, once per start, never in `ignored`.
    const globalExcludesFile = await resolveGlobalExcludesFile(root);
    const filter = await loadGitignoreFilter(root, globalExcludesFile);
    const workspaceCommonDir = gitCommonDir(root);
    // Listed before the handle exists, so the clones are added before chokidar's
    // root scan can finish and `ready` waits for their scans too.
    const nestedCheckouts = !supportsRecursiveWatch && workspaceCommonDir
      ? await listIgnoredNestedRepositories(root) : [];
    if (!current()) return { close() {} } as NativeWatchHandle;
    this.globalExcludesFile = globalExcludesFile;
    this.workspaceGitignoreFilter = filter;
    this.nestedGitignoreCache.clear();
    this.gitRootDirCache.clear();
    this.excludesFileByRoot.clear();
    this.resolvingExcludesFor.clear();
    this.prunedPaths.clear();
    this.workspaceCommonDir = workspaceCommonDir;
    this.separateCheckoutCache.clear();
    this.replayBuffer = [];
    const watcher = createWorkspaceNativeWatcher(root, current, fail,
      filePath => {
        const relative = path.relative(root, filePath);
        if (!relative) return false;
        if (shouldIgnoreHardcoded(relative)) return true;
        if (!this.prunedByIgnoreRules(filePath, relative)) return false;
        this.prunedPaths.add(filePath);
        return true;
      },
      (type, filePath, observedAt) => this.deliverNativeEvent(type, filePath, current, observedAt),
      ready,
    );
    for (const file of new Set([...this.expandedPaths, ...this.gitignoreBypassPaths])) {
      addNativeWatchPath(watcher, file, true);
    }
    // chokidar's depth budget counts from each added path. A clone the root
    // ignores starts its own budget, so its deep trees are reached.
    for (const checkout of nestedCheckouts) addNativeWatchPath(watcher, checkout, true);
    return watcher;
  }

  private healthChanged(health: FileWatchHealth, overflow: WatchOverflow | undefined): void {
    // Routine startup/stop is diagnostic; retain failures and successful recovery.
    const level = health.state === 'recovering' ? 'warn'
      : health.state === 'watching' && (health.generation > 1 || overflow) ? 'info'
      : 'debug';
    this.sinks.log[level]('[WorkspaceEventBus] Watcher health:', { workspacePath: this.root, ...health, ...overflow, ...this.sinks.logFields?.() });
    if (health.state === 'recovering' && health.reason === 'ENOSPC' && this.lifecycle.capacityFailureCount === 1) {
      this.sinks.log.warn(describeWatchLimitFailure(this.root, health.nextRetryAt));
    }
    if (health.state === 'watching' && overflow) {
      // The dropped backlog can hold .gitignore or .git changes; re-read the
      // rules as a new handle does, and as a root .gitignore edit does.
      this.nestedGitignoreCache.clear();
      this.gitRootDirCache.clear();
      this.reloadGitignoreFiltersForPath(path.join(this.root, '.gitignore'));
    }
    this.sinks.health(health);
  }

  /** Async work started under `generation` may still apply its result. */
  private isCurrent(generation: number): boolean {
    return !this.disposed && this.lifecycle.health.generation === generation;
  }

  /**
   * Returns true if git ignores `absolutePath` in the checkout that owns it.
   * Honors the layout from issue #207, where the workspace root (a checkout or
   * not) contains nested git repos with their own ignore rules. As in git, a
   * nested checkout's files follow only that checkout's rules (its global
   * excludes file, `info/exclude`, `.gitignore`), so its `.gitignore` negations
   * win over a global pattern; the enclosing rules decide only whether the
   * nested checkout's folder itself is ignored.
   *
   * Unlike git, when the workspace root is itself a repo, the folder of a
   * separate checkout that the root's rules ignore is kept. An umbrella repo
   * ignores the clones it holds so its history stays its own, yet their files
   * are what the user edits. The root's own linked worktrees stay ignored.
   */
  private isGitignoredScoped(absolutePath: string): boolean {
    const workspaceAbs = this.root;
    const wsRel = path.relative(workspaceAbs, absolutePath).split(path.sep).join('/');
    if (wsRel === '' || wsRel.startsWith('..')) return false;

    const owningRoot = findGitRootForPathCached(absolutePath, workspaceAbs, this.gitRootDirCache);
    if (!owningRoot || owningRoot === workspaceAbs) {
      // A separate checkout's own folder is never dropped, or the watcher would
      // not descend into it. Checked only for paths already ignored.
      return ignoredBy(this.workspaceGitignoreFilter, wsRel) && !this.isKeptCheckoutFolder(absolutePath);
    }
    if (this.isGitignoredScoped(owningRoot)) return true;

    const rootRel = path.relative(owningRoot, absolutePath).split(path.sep).join('/');
    if (rootRel === '' || rootRel.startsWith('..')) return false;
    return ignoredBy(this.nestedGitignoreFilter(owningRoot), rootRel);
  }

  /**
   * Whether `checkoutRoot` belongs to another repository than the workspace's: a
   * separate clone, or a linked worktree of another repo. The workspace's own
   * linked worktrees (an agent's under an ignored `.claude/worktrees`) do not
   * count; they are copies of the workspace and keep its rules.
   */
  private isSeparateCheckout(checkoutRoot: string): boolean {
    if (!this.workspaceCommonDir) return false;
    let separate = this.separateCheckoutCache.get(checkoutRoot);
    if (separate === undefined) {
      const commonDir = gitCommonDir(checkoutRoot);
      separate = commonDir !== null && commonDir !== this.workspaceCommonDir;
      this.separateCheckoutCache.set(checkoutRoot, separate);
    }
    return separate;
  }

  /**
   * Whether `folder`, which the root's rules ignore, is a separate checkout and so
   * kept. Asked again for each path inside a kept clone, so a known checkout root
   * is answered from the cache without a stat.
   */
  private isKeptCheckoutFolder(folder: string): boolean {
    if (!this.workspaceCommonDir) return false;
    return this.separateCheckoutCache.get(folder) ??
      (fs.existsSync(path.join(folder, '.git')) && this.isSeparateCheckout(folder));
  }

  private nestedGitignoreFilter(root: string): Ignore {
    let filter = this.nestedGitignoreCache.get(root);
    if (filter) return filter;
    const resolved = this.excludesFileByRoot.has(root);
    filter = loadGitignoreFilterSync(root, resolved ? this.excludesFileByRoot.get(root)! : this.globalExcludesFile);
    this.nestedGitignoreCache.set(root, filter);
    if (!resolved) this.resolveNestedExcludesFile(root);
    return filter;
  }

  /**
   * `core.excludesFile` can differ per checkout (its own config, conditional
   * includes), and resolving it runs git, which the synchronous `ignored`
   * callback must not. Until git answers, a nested checkout uses the workspace's
   * file, which is the same one unless its config says otherwise.
   */
  private resolveNestedExcludesFile(root: string): void {
    if (this.resolvingExcludesFor.has(root)) return;
    this.resolvingExcludesFor.add(root);
    const generation = this.lifecycle.health.generation;
    void resolveGlobalExcludesFile(root).then(file => {
      if (!this.isCurrent(generation)) return;
      this.resolvingExcludesFor.delete(root);
      this.excludesFileByRoot.set(root, file);
      if (file === this.globalExcludesFile) return;
      this.nestedGitignoreCache.delete(root);
      // Ignore semantics changed; dropped-event replay is no longer valid.
      this.replayBuffer = [];
      this.rewatchUnignoredPaths();
    }).catch(error => this.sinks.log.error('[WorkspaceEventBus] Resolving a nested excludes file failed:', error));
  }

  /** Whether the Linux watcher should skip walking `filePath` because of ignore rules. */
  private prunedByIgnoreRules(filePath: string, relativePath: string): boolean {
    return this.isGitignoredScoped(filePath) &&
      this.getGitignoreAction(filePath) === 'drop' &&
      !isInWalkedIgnoredDir(relativePath);
  }

  /**
   * chokidar asks `ignored` about a path once, when its walk reaches it, and
   * never walks a rejected folder again. When the rules stop ignoring a pruned
   * path (a `.gitignore` edit, including one an overflow dropped), add it back,
   * as the re-crawl after an overflow used to.
   */
  private rewatchUnignoredPaths(): void {
    const handle = this.lifecycle.handle;
    if (!handle) return;
    for (const filePath of [...this.prunedPaths]) {
      if (this.prunedByIgnoreRules(filePath, path.relative(this.root, filePath))) continue;
      this.prunedPaths.delete(filePath);
      if (fs.existsSync(filePath)) addNativeWatchPath(handle, filePath, this.scanning);
    }
  }

  private reloadGitignoreFiltersForPath(absolutePath: string): boolean {
    if (!isGitignoreFile(absolutePath)) return false;

    const normalizedPath = path.resolve(absolutePath);
    const workspaceGitignorePath = path.join(this.root, '.gitignore');
    let reloaded = false;

    if (normalizedPath === workspaceGitignorePath) {
      this.workspaceGitignoreFilter = loadWorkspaceGitignoreFilterSync(this.root, this.globalExcludesFile);
      reloaded = true;
    } else {
      const candidateRoot = path.dirname(normalizedPath);
      if (this.nestedGitignoreCache.has(candidateRoot) || fs.existsSync(path.join(candidateRoot, '.git'))) {
        this.nestedGitignoreCache.delete(candidateRoot);
        this.nestedGitignoreFilter(candidateRoot);
        reloaded = true;
      }
    }

    if (!reloaded) return false;

    // Ignore semantics changed; dropped-event replay is no longer valid.
    this.replayBuffer = [];
    this.rewatchUnignoredPaths();
    this.sinks.gitignoreChanged();
    return true;
  }

  private refreshGitignoreFiltersForEvent(
    absolutePath: string,
    eventType: 'change' | 'add' | 'unlink' | 'rename',
  ): void {
    if (!isGitignoreFile(absolutePath)) return;

    if (eventType === 'rename') {
      const generation = this.lifecycle.health.generation;
      void pathExistsAfterRename(absolutePath).then(() => {
        if (this.isCurrent(generation)) this.reloadGitignoreFiltersForPath(absolutePath);
      }).catch(error => this.sinks.log.error('[WorkspaceEventBus] Gitignore check failed:', error));
      return;
    }

    this.reloadGitignoreFiltersForPath(absolutePath);
  }

  /**
   * Determine how a gitignored file should be handled:
   * - 'bypass': dispatch with gitignoreBypassed=true (.md file or in bypass set)
   * - 'drop': filter out (store in replay buffer)
   */
  private getGitignoreAction(absolutePath: string): 'bypass' | 'drop' {
    if (this.gitignoreBypassPaths.has(normalizeToForwardSlash(absolutePath))) return 'bypass';
    if (isMarkdownFile(absolutePath)) return 'bypass';
    return 'drop';
  }

  /** Add a dropped gitignored event to the replay buffer. */
  private addToReplayBuffer(absolutePath: string, eventType: 'change' | 'add' | 'unlink' | 'rename'): void {
    const now = Date.now();

    // Prune expired entries
    this.replayBuffer = this.replayBuffer.filter(
      (e) => now - e.timestamp < REPLAY_BUFFER_TTL_MS,
    );

    // Cap at max size
    if (this.replayBuffer.length >= REPLAY_BUFFER_MAX) {
      this.replayBuffer.shift();
    }

    this.replayBuffer.push({ absolutePath: normalizeToForwardSlash(absolutePath), eventType, timestamp: now });
  }

  /** Re-dispatch matching events from the replay buffer when a bypass is added. */
  private replayDroppedEvents(absolutePath: string): void {
    const now = Date.now();
    const matching: DroppedGitignoreEvent[] = [];
    const remaining: DroppedGitignoreEvent[] = [];

    for (const event of this.replayBuffer) {
      if (now - event.timestamp >= REPLAY_BUFFER_TTL_MS) continue; // expired
      if (event.absolutePath === absolutePath) {
        matching.push(event);
      } else {
        remaining.push(event);
      }
    }

    this.replayBuffer = remaining;

    if (matching.length === 0) return;

    const generation = this.lifecycle.health.generation;
    const replay = (type: WatchCoreItem['type'], event: DroppedGitignoreEvent) => this.sinks.event({
      type, path: event.absolutePath, observedAt: event.timestamp, bypassed: true, dropped: false, replayed: true,
    });
    // 'rename' events need an async fs.access check to determine add vs unlink,
    // matching the same logic used in the live startRecursiveWatch path.
    for (const event of matching) {
      if (event.eventType !== 'rename') {
        replay(event.eventType, event);
        continue;
      }
      // Determine add vs unlink by checking file existence, same as live path
      pathExistsAfterRename(event.absolutePath).then(exists => {
        if (this.isCurrent(generation)) replay(exists ? 'add' : 'unlink', event);
      }).catch(error => this.sinks.log.error('[WorkspaceEventBus] Replay existence check failed:', error));
    }

    this.sinks.log.debug('[WorkspaceEventBus] Replayed dropped events:', {
      absolutePath,
      count: matching.length,
    });
  }

  /** Translate native events without allowing callbacks from a retired handle to publish. */
  private deliverNativeEvent(
    type: 'change' | 'rename' | 'add' | 'unlink',
    filePath: string,
    current: () => boolean,
    observedAt = Date.now(),
  ): void {
    if (!current() || shouldIgnoreHardcoded(path.relative(this.root, filePath))) return;
    if (type === 'change' && isReadNotification(filePath, observedAt)) return;
    this.refreshGitignoreFiltersForEvent(filePath, type);
    const bypassed = this.isGitignoredScoped(filePath);
    const dropped = bypassed && this.getGitignoreAction(filePath) === 'drop';
    if (dropped) {
      // Buffer before emitting: a listener may add the bypass inside the fan-out.
      this.addToReplayBuffer(filePath, type);
      if (type === 'change') return;
    }
    const publish = (event: WatchCoreItem['type']) => {
      if (!current()) return;
      this.sinks.event({ type: event, path: filePath, observedAt, bypassed, dropped, replayed: false });
    };
    if (type !== 'rename') { publish(type); return; }
    // Keep native observation time while resolving rename events asynchronously.
    const work = pathExistsAfterRename(filePath).then(exists => publish(exists ? 'add' : 'unlink'))
      .catch(error => this.sinks.log.error('[WorkspaceEventBus] Rename check failed:', error));
    this.renameWork.add(work);
    void work.finally(() => this.renameWork.delete(work));
  }
}
