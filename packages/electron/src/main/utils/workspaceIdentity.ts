/**
 * Decide whether two workspace path *spellings* name the same project, and
 * which spelling to keep when they do.
 *
 * A project reached through a symlink, or opened with different case on a
 * case-insensitive volume, has more than one name for one directory. Windows,
 * sessions, and worktree rows are all keyed by the spelling the project was
 * opened with, while `resolveProjectPath` answers with a worktree's parent in
 * its fully symlink-resolved form. Comparing those two strings with `!==` is
 * what made `spawn_session` reject its own parent and filed `create_session`
 * children under a workspace no window was open on
 * (https://github.com/nimbalyst/nimbalyst/issues/1551, follow-up to #1433).
 *
 * Three rules keep this from becoming a way in:
 *
 * - Equivalence is only ever read from the filesystem. Every candidate spelling
 *   comes from `resolveProjectPathCandidates`, which confirms with `realpath`
 *   that a candidate names the very same directory and fails closed on forged
 *   or stale worktree registrations. A caller-supplied string is never trusted
 *   as a candidate for itself beyond that verification.
 * - Nothing is ever re-keyed. The match is resolved at comparison time and the
 *   *stored* spelling is what continues to be written, so persisted state keeps
 *   the identity it already has.
 * - A path an agent acts under is settled once and then held. The filesystem
 *   answers for whatever a path leads to *now*, and an agent can change that: it
 *   can replace its own folder with a link to another project, or open a
 *   connection under a link it made and re-point the link afterwards. So the
 *   folder a token names is settled when the token is made, a connection's
 *   spelling when the connection is accepted, and from then on the path keeps
 *   meaning that directory. See `settleWorkspaceIdentity`.
 */

import * as path from 'path';
import { resolveProjectIdentity, resolveProjectPath, type ProjectIdentity } from './workspaceDetection';

function normalize(workspacePath: string): string {
  const normalized = path.normalize(workspacePath);
  if (normalized.length > 1 && normalized.endsWith(path.sep)) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

/**
 * What each settled path named when it was settled, keyed by normalized path.
 * Held in memory for the life of the process, like the tokens themselves.
 */
const SETTLED = new Map<string, ProjectIdentity>();
const WARNED = new Set<string>();

/**
 * Spellings settled because a connection was opened under them. An agent chooses
 * these, so they are bounded; past the bound a connection carries its token's
 * own spelling instead. Token folders are not counted and are always settled.
 */
const MAX_CONNECTION_SPELLINGS = 2000;
let connectionSpellings = 0;

/**
 * Hold `workspacePath` to the directory it leads to now. Called when a token is
 * made for it, which is before the agent that receives the token has run. The
 * first call for a path wins; a path that cannot be resolved is left alone.
 *
 * What this does not cover: a folder that was already replaced before its first
 * token of this launch was made, which includes one replaced before a restart.
 * That takes write access outside the agent's own folder.
 */
export function settleWorkspaceIdentity(workspacePath: string): void {
  if (!workspacePath) {
    return;
  }
  const key = normalize(workspacePath);
  if (SETTLED.has(key)) {
    return;
  }
  const identity = resolveProjectIdentity(workspacePath);
  if (identity.canonical !== null) {
    hold(key, identity);
  }
}

/**
 * Record what `key` names, and with it the parent project a worktree resolves
 * to. Session tools run as that parent, by a path string that is read again
 * later, so the parent has to be held at the moment the worktree was read: an
 * agent can register its folder under a directory it made and then re-point
 * that directory. The parent is written down from the worktree's own reading
 * (a resolved path to a main repository, so it names itself), never resolved a
 * second time, which would let it be re-pointed in between.
 */
function hold(key: string, identity: ProjectIdentity): void {
  SETTLED.set(key, identity);
  if (!identity.isWorktree) {
    return;
  }
  const [parent, ...aliases] = identity.candidates;
  if (!parent) {
    return;
  }
  if (!SETTLED.has(parent)) {
    SETTLED.set(parent, { canonical: parent, isWorktree: false, candidates: [parent] });
  }
  for (const alias of aliases) {
    if (!SETTLED.has(alias)) {
      SETTLED.set(alias, { canonical: parent, isWorktree: false, candidates: [alias, parent] });
    }
  }
}

/** Forget every settled path. Only for tests. */
export function clearSettledWorkspaceIdentitiesForTest(): void {
  SETTLED.clear();
  WARNED.clear();
  connectionSpellings = 0;
}

/**
 * What a path names, for comparison. A path that was never settled is read from
 * the filesystem as it is now. A settled one is read the same way while it still
 * leads to the directory it was settled on, so a worktree registered or removed
 * there is noticed; once it leads somewhere else it keeps the last answer it
 * gave for the original directory.
 *
 * Held, not refused, so the agent's own project keeps answering to the path.
 * The cost falls on a user who moves a project and leaves a link at the old
 * path while the app is running: the old path keeps its old identity, and stops
 * matching the project's new location, until restart.
 */
function identityOf(workspacePath: string): ProjectIdentity {
  const live = resolveProjectIdentity(workspacePath);
  const key = normalize(workspacePath);
  const settled = SETTLED.get(key);
  if (!settled) {
    return live;
  }
  if (live.canonical !== settled.canonical) {
    if (!WARNED.has(key)) {
      WARNED.add(key);
      // console, not the logger: the logger opens a settings store on import.
      console.warn(
        `[workspaceIdentity] ${key} no longer leads to the directory it did when its agent started ` +
          `(${settled.canonical} -> ${live.canonical ?? 'unresolvable'}); keeping the original until restart`,
      );
    }
    return settled;
  }
  hold(key, live);
  return live;
}

/**
 * `resolveProjectPathCandidates` for lookups that decide what an agent may do:
 * a settled path answers for the directory it was settled on.
 */
export function heldProjectPathCandidates(workspacePath: string): string[] {
  return workspacePath ? identityOf(workspacePath).candidates : [];
}

/**
 * Decide the spelling a connection is keyed by. `claimedPath` is the one in its
 * URL and `tokenPath` the folder its token names. Returns null when they are
 * different projects.
 *
 * The URL's spelling is kept when it names the token's project, because windows
 * and tool lookups are keyed by it, and it is settled in the same step from the
 * same reading that matched, so re-pointing it later changes nothing.
 */
export function settleConnectionWorkspace(tokenPath: string, claimedPath: string): string | null {
  const key = normalize(claimedPath);
  if (key === normalize(tokenPath)) {
    return claimedPath;
  }
  const claimed = identityOf(claimedPath);
  const token = identityOf(tokenPath);
  if (!claimed.candidates.some((candidate) => token.candidates.includes(candidate))) {
    return null;
  }
  if (SETTLED.has(key)) {
    return claimedPath;
  }
  if (claimed.canonical === null || connectionSpellings >= MAX_CONNECTION_SPELLINGS) {
    // Nothing to hold it to, or no room: the token's own spelling is always safe.
    return tokenPath;
  }
  hold(key, claimed);
  connectionSpellings++;
  return claimedPath;
}

/**
 * Is `directory` really inside the project `projectPath` names? Decided on where
 * the directory is, not on how it is spelled: a link inside a project can lead
 * out of it, and the permission mode read for it would then be the target's.
 */
export function isDirectoryInsideWorkspace(directory: string, projectPath: string): boolean {
  if (!path.isAbsolute(directory) || !projectPath) {
    return false;
  }
  for (let dir = realLocation(path.normalize(directory)); ; dir = path.dirname(dir)) {
    if (sameWorkspaceIdentity(dir, projectPath)) {
      return true;
    }
    if (dir === path.dirname(dir)) {
      return false;
    }
  }
}

/** `directory` with its symlinks resolved, as far up as it exists. */
function realLocation(directory: string): string {
  const missing: string[] = [];
  for (let dir = directory; ; dir = path.dirname(dir)) {
    const identity = resolveProjectIdentity(dir);
    if (identity.canonical !== null) {
      return path.join(identity.canonical, ...missing);
    }
    if (dir === path.dirname(dir)) {
      return directory;
    }
    missing.unshift(path.basename(dir));
  }
}

/**
 * The workspace a meta-agent caller is operating in, keeping the caller's own
 * spelling wherever it is meaningful.
 *
 * A worktree-resident caller still resolves to its parent project — session
 * rows and worktree rows are keyed by the project, not the worktree — but it
 * resolves to the parent as the user *opened* it when that spelling can be
 * verified, rather than to the realpath the parent is stored under nowhere.
 * A caller that is already a project keeps its path untouched, so an alias that
 * `realpath` cannot reconstruct (a case variant, for instance) survives.
 */
export function resolveCallerWorkspaceId(rawWorkspacePath: string): string {
  if (!rawWorkspacePath) {
    return rawWorkspacePath;
  }
  const identity = identityOf(rawWorkspacePath);
  if (!identity.isWorktree) {
    return normalize(rawWorkspacePath);
  }

  // Candidate 0 is the realpath'd parent; a later candidate, when present, is
  // that same parent spelled through the symlink the caller came in by.
  const { candidates } = identity;
  return candidates[candidates.length - 1] ?? resolveProjectPath(rawWorkspacePath);
}

/**
 * Do these two spellings name the same project? True for an exact match, and
 * for two verified spellings of one directory. False for anything the
 * filesystem does not confirm — an unrelated project, a lookalike sharing a
 * prefix, or a directory whose worktree metadata does not check out.
 */
export function sameWorkspaceIdentity(
  storedPath: string | null | undefined,
  callerWorkspaceId: string | null | undefined,
): boolean {
  if (!storedPath || !callerWorkspaceId) {
    return false;
  }
  if (normalize(storedPath) === normalize(callerWorkspaceId)) {
    return true;
  }

  // Both sides are expanded, so the match still works after the caller's path
  // has been canonicalized and has only one spelling left of its own.
  const storedCandidates = identityOf(storedPath).candidates;
  const callerCandidates = identityOf(callerWorkspaceId).candidates;
  return storedCandidates.some((candidate) => callerCandidates.includes(candidate));
}

/**
 * The spelling to keep writing. Returns the stored one whenever it names the
 * caller's project, so a child session, its workstream container, its worktree,
 * and the window that has to host it all stay on the one key the workspace is
 * already registered under. Falls back to the caller's spelling when there is
 * no stored path to trust (an orphaned caller), which is the prior behavior.
 *
 * The stored path is returned BYTE-FOR-BYTE, never normalized: an existing key
 * spelled with a trailing separator is still the key every other row and the
 * open window use, and "tidying" it here would file the child under a string
 * nothing else matches. Normalization belongs to comparison only.
 */
export function resolveStoredWorkspaceId(
  storedPath: string | null | undefined,
  callerWorkspaceId: string,
): string {
  return sameWorkspaceIdentity(storedPath, callerWorkspaceId) ? (storedPath as string) : callerWorkspaceId;
}
