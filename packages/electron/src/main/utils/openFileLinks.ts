import * as path from 'path';

export const OPEN_FILE_DEEP_LINK_HOST = 'open';

export interface OpenFileDeepLinkTarget {
  path: string;
  line?: number;
}

const LINE_RE = /^[1-9]\d*$/;

/**
 * Parse `nimbalyst://open?path=/abs/file[&line=N]`. A `workspace` parameter is
 * ignored: the workspace is decided from the file's real path by
 * resolveOpenFileDeepLinkTarget, never from the link.
 *
 * Null-returning like parseFeedbackRequestDeepLink — main logs one warning per
 * invalid link. Strict by design: this host is mintable by any web page, so
 * anything short of an absolute, NUL-free path (and a positive integer line /
 * absolute workspace, when given) rejects the whole link instead of degrading.
 * Filesystem checks (exists, regular file, known workspace) stay with the
 * caller in main — this module is pure URL grammar.
 */
export function parseOpenFileDeepLink(rawUrl: string): OpenFileDeepLinkTarget | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  // `nimbalyst://open?…` parses as host 'open' with an empty pathname;
  // `nimbalyst:///open?…` as an empty host with pathname '/open'. Accept both,
  // reject anything with extra path segments or a fragment.
  const hostForm =
    parsed.host === OPEN_FILE_DEEP_LINK_HOST &&
    (parsed.pathname === '' || parsed.pathname === '/');
  const pathnameForm =
    parsed.host === '' && parsed.pathname === `/${OPEN_FILE_DEEP_LINK_HOST}`;
  if (parsed.protocol !== 'nimbalyst:' || (!hostForm && !pathnameForm) || parsed.hash) {
    return null;
  }

  const filePath = parsed.searchParams.get('path');
  if (!filePath || filePath.includes('\0') || !path.isAbsolute(filePath)) {
    return null;
  }

  const target: OpenFileDeepLinkTarget = { path: filePath };

  const line = parsed.searchParams.get('line');
  if (line !== null) {
    if (!LINE_RE.test(line)) {
      return null;
    }
    target.line = Number(line);
  }

  return target;
}

export type OpenFileGateResult =
  | { ok: true; filePath: string; workspacePath: string }
  | { ok: false; reason: 'device-path' | 'outside-workspace' | 'missing' | 'not-a-file' };

export interface OpenFileGateDeps {
  platform: NodeJS.Platform;
  /** Paths of the user's recent workspaces, as recorded. */
  recentWorkspaces: readonly string[];
  /**
   * Resolves symlinks; throws when the path does not exist. On macOS it must
   * also return the case stored on disk (fs.realpathSync.native does, the
   * JavaScript fs.realpathSync keeps the caller's spelling).
   */
  realpath: (p: string) => string;
  /** True for a regular file. Called only on a real path already inside a workspace. */
  isFile: (p: string) => boolean;
}

/**
 * True for paths that name another host or a device namespace: `\\host\share`,
 * `//host/share`, `\\?\...` and `\\.\...`. Statting one is enough to make
 * Windows contact the host over SMB, which can leak the user's NTLM hash.
 */
function isDeviceOrUncPath(rawPath: string): boolean {
  return /^[\\/]{2}/.test(rawPath);
}

function isInside(pathApi: path.PlatformPath, child: string, parent: string): boolean {
  const relative = pathApi.relative(parent, child);
  // Only a `..` segment leaves the parent; a name such as `..draft.md` does not.
  const leaves = relative === '..' || relative.startsWith(`..${pathApi.sep}`);
  return !leaves && !pathApi.isAbsolute(relative);
}

/**
 * Decide whether a deep link may open `rawPath`, and as which path.
 *
 * Any web page can mint these links, so nothing touches the filesystem until
 * the path is known to be harmless: UNC and device paths are refused outright,
 * and the lexically normalized path must sit inside a recent workspace. Only
 * then is the real path resolved, and it must still sit inside the real path
 * of that workspace (a symlink inside the workspace that points out of it is
 * refused). The returned `filePath` is the file expressed under the workspace
 * path as recorded, so the normal workspace routing finds its window even when
 * the workspace itself was opened through a symlink.
 */
export function resolveOpenFileDeepLinkTarget(rawPath: string, deps: OpenFileGateDeps): OpenFileGateResult {
  const pathApi = deps.platform === 'win32' ? path.win32 : path.posix;
  if (isDeviceOrUncPath(rawPath)) return { ok: false, reason: 'device-path' };
  if (!pathApi.isAbsolute(rawPath)) return { ok: false, reason: 'outside-workspace' };

  const lexical = pathApi.normalize(rawPath);
  // macOS volumes are case-insensitive by default, so this first pass ignores
  // case there (path.win32 already does). It only decides whether the disk may
  // be consulted; the real-path check below compares the case the disk reports.
  const fold = (p: string) => (deps.platform === 'darwin' ? p.toLowerCase() : p);
  const candidates = deps.recentWorkspaces
    .filter((workspace) => !isDeviceOrUncPath(workspace) && pathApi.isAbsolute(workspace))
    .filter((workspace) => isInside(pathApi, fold(lexical), fold(pathApi.normalize(workspace))))
    // Most specific first, so a nested project wins over its parent.
    .sort((a, b) => b.length - a.length);
  if (candidates.length === 0) return { ok: false, reason: 'outside-workspace' };

  let realFile: string;
  try {
    realFile = deps.realpath(lexical);
  } catch {
    return { ok: false, reason: 'missing' };
  }
  for (const workspace of candidates) {
    let realWorkspace: string;
    try {
      realWorkspace = deps.realpath(workspace);
    } catch {
      continue;
    }
    if (!isInside(pathApi, realFile, realWorkspace)) continue;
    let regular = false;
    try {
      regular = deps.isFile(realFile);
    } catch {
      return { ok: false, reason: 'missing' };
    }
    if (!regular) return { ok: false, reason: 'not-a-file' };
    return {
      ok: true,
      filePath: pathApi.join(workspace, pathApi.relative(realWorkspace, realFile)),
      workspacePath: workspace,
    };
  }
  return { ok: false, reason: 'outside-workspace' };
}
