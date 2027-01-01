/**
 * GitWorktreeService - Manages git worktree operations
 *
 * Provides methods to create, delete, and query git worktrees using simple-git.
 * Worktrees are parallel working directories that share the same git repository.
 *
 * CROSS-PLATFORM NOTES:
 * - Git internally uses forward slashes (/) for paths in all output, even on Windows
 * - All git command output (diff, status, log) returns paths with forward slashes
 * - Manual diff generation also uses forward slashes to match git's format
 * - Local file operations use path.join() for platform-specific path separators
 * - This design ensures consistent diff output across all platforms
 */

import type { SimpleGit } from 'simple-git';
import { createGit } from './gitClient';
import { simpleGitWithHookEnv } from './gitEnv';
import { validateGitCwd, validateGitOperand } from './gitOperandValidation';
import * as path from 'path';
import * as fs from 'fs';
import { ulid } from 'ulid';
import log from 'electron-log/main';
import { getUntrackedFilesInDirectories } from '../utils/gitUtils';
import { sanitizeGitRepositoryEnv } from './gitRepositoryEnv';
import { gitOperationLock } from './GitOperationLock';
import { getGitOperationLogService, recordGitActivity } from './GitOperationLogService';
import { SessionCommitService } from './SessionCommitService';
import { historyManager } from '../HistoryManager';
import {
  fetchRemoteBase,
  getWorktreeDefaultBaseSetting,
  refExists,
  resolveWorktreeBase,
  type WorktreeBaseSource,
} from './worktreeBaseBranch';
import {
  canonicalWorktreePath,
  isWorktreePathInside,
  parseWorktreePorcelain,
  planWorktreeCreateRollback,
  planWorktreeRemoval,
  readRegisteredWorktreeLock,
  readWorktreeGitLink,
  WorktreeRemovalRefusedError,
  type WorktreeCreateRollbackFacts,
  type WorktreeGitLink,
  type WorktreeRegistration,
  type WorktreeRemovalPlan,
  type WorktreeRemovalRefusal,
} from './worktreeOwnership';
import { removeDirectoryTree } from './directoryRemoval';
import {
  buildWorktreeBranchName,
  findBranchConflict,
  stripWorktreeBranchPrefix,
  validateWorktreeBranchSuffix,
  worktreeDirectoryNameFor,
  type WorktreeBranchConflict,
} from '../../shared/worktreeBranchNaming';

const logger = log.scope('GitWorktreeService');

/**
 * simple-git rooted at `baseDir`, without the repository-selection variables a
 * git hook exports (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, ...). Those override
 * the working directory, so an inherited GIT_DIR would make `worktree add`,
 * `worktree remove --force` and `branch -D` act on the hook's repository instead
 * of `baseDir`'s. Commit, merge and rebase get the same scrub from gitEnv.ts.
 */
function gitFor(baseDir: string): SimpleGit {
  return createGit(baseDir, {}, sanitizeGitRepositoryEnv(process.env));
}

/**
 * Thrown when a workspace's git repository has no commits yet, so HEAD
 * does not resolve to a tree-ish. Worktree operations cannot proceed.
 */
export class WorkspaceHasNoCommitsError extends Error {
  constructor(workspacePath: string) {
    super(
      `Workspace '${workspacePath}' has no commits yet, so worktrees cannot be created. ` +
      `Make an initial commit, or open a different folder that already has commits.`
    );
    this.name = 'WorkspaceHasNoCommitsError';
  }
}

/**
 * Worktree data structure (matches runtime types)
 */
export interface Worktree {
  id: string;
  name: string;
  path: string;
  branch: string;
  baseBranch: string;
  projectPath: string;
  createdAt: number;
  /**
   * Set by createWorktree when no explicit base was passed: where the default
   * base came from, and why a preferred choice was skipped. Not persisted.
   */
  baseBranchSource?: WorktreeBaseSource;
  baseFallbackReason?: string;
}

/**
 * Git status summary for a worktree
 */
export interface WorktreeStatus {
  hasUncommittedChanges: boolean;
  modifiedFileCount: number;
  commitsAhead: number;
  commitsBehind: number;
  isMerged: boolean;
  /**
   * Number of commits that are truly unique to this branch (no equivalent on base).
   * Uses git cherry to compare by patch content rather than hash.
   * When undefined, uniqueCommitsAhead equals commitsAhead.
   */
  uniqueCommitsAhead?: number;
}

/**
 * Diff result for a file
 */
export interface FileDiffResult {
  filePath: string;
  diff: string;
  oldContent: string;
  newContent: string;
  status: 'added' | 'modified' | 'deleted';
}

/**
 * Commit information
 */
export interface CommitInfo {
  hash: string;
  shortHash: string;
  message: string;
  author: string;
  date: Date;
  files: string[];
  /**
   * True if an equivalent commit (same patch content) exists on the base branch.
   * These commits will be skipped during rebase.
   */
  hasEquivalentOnBase?: boolean;
}

/**
 * Result of a merge operation
 */
export interface MergeResult {
  success: boolean;
  message: string;
  conflictedFiles?: string[];
  /**
   * True if the operation succeeded but stash pop failed after completion.
   * When set, the user's changes are still in the stash and need manual recovery.
   */
  stashWarning?: boolean;
}

/**
 * Options for creating a worktree
 */
export interface CreateWorktreeOptions {
  /**
   * Folder name, which the branch follows (`worktree/<name>`); both get a
   * `-N` when the folder is taken. Defaults to a random adjective-noun.
   */
  name?: string;
  /**
   * A name the user typed. The branch is exactly `worktree/<branchSuffix>`
   * and is never renamed, so a conflict with an existing branch fails; the
   * folder is its one-segment form (`feat/x` -> `feat-x`), with a `-N` when
   * taken. Exclusive with `name`.
   */
  branchSuffix?: string;
  /**
   * Ref to base the worktree on. Always wins when set. When unset, the
   * project's default base is resolved (see worktreeBaseBranch.ts): the
   * remote default branch unless the project setting says otherwise.
   */
  baseBranch?: string;
  /**
   * Workspace whose project setting picks the default base. Defaults to the
   * repo path; differs when a multi-root workspace branches an attached folder.
   */
  settingsWorkspacePath?: string;
  /**
   * Bound for the single-branch fetch of a remote default base. Defaults to
   * WORKTREE_BASE_FETCH_TIMEOUT_MS; tests shorten it.
   */
  defaultBaseFetchTimeoutMs?: number;
  /**
   * Paths the folder must not reuse although nothing is there: those the
   * app's worktree rows record, archived ones included, since a row keeps its
   * path after the archive removed the folder and the store refuses a second
   * row with it. Set by the main process only.
   */
  takenPaths?: Iterable<string>;
  /**
   * The folder to create the worktree in, from `resolveWorktreesDir`. Defaults
   * to `<repo>_worktrees` next to the repo. Set by the main process only.
   */
  worktreesDir?: string;
}

/**
 * Options for deleting a worktree
 */
export interface DeleteWorktreeOptions {
  /**
   * The branch the worktree was created on (its row's `branch`). It is the
   * only branch the removal may delete: when the worktree has another branch
   * checked out, both are kept.
   */
  expectedBranch?: string;
}

/**
 * Result of worktree validation check
 */
export interface WorktreeValidationResult {
  valid: boolean;
  issues: string[];
}

/**
 * Git state information
 */
export interface GitState {
  isClean: boolean;
  inMerge: boolean;
  inRebase: boolean;
  inCherryPick: boolean;
  inRevert: boolean;
  conflictedFiles: string[];
}

/**
 * Git's loose refs are files, so where the file system ignores case (the
 * macOS and Windows defaults) branch names that differ only in case collide.
 */
const BRANCH_NAMES_IGNORE_CASE = process.platform === 'darwin' || process.platform === 'win32';

/** Why git cannot create `branch` next to an existing branch */
function branchConflictMessage(branch: string, conflict: WorktreeBranchConflict, workspacePath: string): string {
  const exists = `'${conflict.ref}' already exists in ${workspacePath}`;
  switch (conflict.kind) {
    case 'exact':
      return conflict.ref === branch
        ? `Branch ${exists}. Choose another name.`
        : `Cannot create branch '${branch}': branch ${exists}, and branch names that differ only in case ` +
          'collide on this system. Choose another name.';
    case 'ancestor':
      return `Cannot create branch '${branch}': branch ${exists}, and git cannot create a branch inside ` +
        'another branch\'s name. Choose another name.';
    case 'descendant':
      return `Cannot create branch '${branch}': branch ${exists}, and git cannot create a branch whose name ` +
        'holds other branches. Choose another name.';
  }
}

/** What step 1 of a removal found, and the error a refused plan throws */
type RemovalAssessment = { existsOnDisk: boolean; registration: WorktreeRegistration | null } & (
  | { plan: Exclude<WorktreeRemovalPlan, { action: 'refuse' }>; refusal: null }
  | { plan: Extract<WorktreeRemovalPlan, { action: 'refuse' }>; refusal: WorktreeRemovalRefusedError }
);

/**
 * The message for a removal `planWorktreeRemoval` refused. Nothing has been
 * deleted when it is thrown.
 */
function worktreeRemovalRefusal(
  reason: WorktreeRemovalRefusal,
  worktreePath: string,
  workspacePath: string,
  lockReason: string | undefined,
  gitLink: WorktreeGitLink | null,
  nestedWorktreePath: string | null
): string {
  switch (reason) {
    case 'main-worktree':
      return `Refusing to delete ${worktreePath}: it is the main working tree of ${workspacePath}, not a linked worktree.`;
    case 'locked':
      return `Worktree ${worktreePath} is locked${lockReason ? ` (${lockReason})` : ''}. ` +
        'Unlock it first with `git worktree unlock`; nothing was deleted.';
    case 'unverifiable':
      return `Refusing to delete ${worktreePath}: git could not confirm that it is a worktree of ${workspacePath}, ` +
        'so nothing was deleted.';
    case 'moved':
      return `Refusing to delete ${worktreePath}: ${workspacePath} records this worktree at another path, ` +
        'as after a manual move, so nothing was deleted. `git worktree repair` run inside it reconnects them.';
    case 'copy':
      return `Refusing to delete ${worktreePath}: its .git file names the worktree that git tracks at ` +
        `${gitLink?.kind === 'copy' ? gitLink.livePath : 'another path'}, so it is a copy of that worktree or a ` +
        'checkout git stopped tracking, and nothing was deleted. Archiving it finishes once nothing is left at ' +
        `${worktreePath}.`;
    case 'untracked':
      return gitLink?.kind === 'missing'
        ? `Refusing to delete ${worktreePath}: it has no .git file and git does not list it, so it cannot be ` +
          `confirmed as a worktree of ${workspacePath}, and nothing was deleted. A \`git worktree remove\` that ` +
          'could not delete every file leaves such a folder behind. Archiving it finishes once nothing is left ' +
          `at ${worktreePath}.`
        : `Refusing to delete ${worktreePath}: git no longer tracks it as a worktree of ${workspacePath}, so git ` +
          'cannot check it for uncommitted changes or for commits that exist nowhere else (as after the repository ' +
          'was cloned again), and nothing was deleted. Archiving it finishes once nothing is left at ' +
          `${worktreePath}.`;
    case 'contains-worktree':
      return `Refusing to delete ${worktreePath}: it contains the worktree at ${nestedWorktreePath}, which would ` +
        'be deleted with it, so nothing was deleted. Archiving it finishes once no worktree is left inside it: ' +
        '`git worktree remove` deletes that one, or `git worktree move` moves it elsewhere.';
    case 'not-owned':
      if (gitLink?.kind === 'other-repository') {
        return gitLink.owner
          ? `Refusing to delete ${worktreePath}: it is a worktree of ${gitLink.owner}, not of ${workspacePath}, ` +
            'so nothing was deleted.'
          : `Refusing to delete ${worktreePath}: its repository no longer exists where the worktree points, ` +
            'so nothing was deleted. If the repository was moved, `git worktree repair <path of this worktree>` ' +
            'run in the moved repository reconnects them.';
      }
      return `Refusing to delete ${worktreePath}: it is not a worktree of ${workspacePath}, so nothing was deleted.`;
  }
}

/**
 * Service for managing git worktrees
 */
export class GitWorktreeService {
  /**
   * Validate that a worktree is in a healthy state.
   *
   * Checks:
   * 1. Directory exists on disk
   * 2. .git file exists in the directory
   * 3. git rev-parse --is-inside-work-tree succeeds
   * 4. The expected branch exists (if provided)
   *
   * @param worktreePath - Path to the worktree directory
   * @param expectedBranch - Optional branch name that should exist
   * @returns Validation result with valid flag and list of issues
   */
  async validateWorktree(worktreePath: string, expectedBranch?: string): Promise<WorktreeValidationResult> {
    const issues: string[] = [];

    try {
      logger.info('Validating worktree', { worktreePath, expectedBranch });

      // Check 1: Directory exists
      if (!fs.existsSync(worktreePath)) {
        issues.push(`Directory does not exist: ${worktreePath}`);
        return { valid: false, issues };
      }

      // Check 2: .git file exists (worktrees have a .git file, not a .git directory)
      const gitFilePath = path.join(worktreePath, '.git');
      if (!fs.existsSync(gitFilePath)) {
        issues.push(`.git file/directory missing at ${gitFilePath}`);
        return { valid: false, issues };
      }

      // Check 3: git rev-parse --is-inside-work-tree succeeds
      const git: SimpleGit = gitFor(worktreePath);
      try {
        const isWorkTree = await git.revparse(['--is-inside-work-tree']);
        if (isWorkTree.trim() !== 'true') {
          issues.push('git rev-parse --is-inside-work-tree did not return true');
        }
      } catch (revParseError) {
        issues.push(`git rev-parse failed: ${revParseError instanceof Error ? revParseError.message : String(revParseError)}`);
      }

      // Check 4: Expected branch exists (if provided)
      if (expectedBranch) {
        try {
          const currentBranch = await git.revparse(['--abbrev-ref', 'HEAD']);
          if (currentBranch.trim() !== expectedBranch) {
            // Branch exists but isn't the current one - this might be okay
            // Let's check if the branch actually exists
            try {
              await git.raw(['rev-parse', '--verify', expectedBranch]);
              // Branch exists, just not checked out - add a warning but not critical
              logger.info('Worktree is on different branch than expected', {
                worktreePath,
                currentBranch: currentBranch.trim(),
                expectedBranch,
              });
            } catch {
              issues.push(`Expected branch '${expectedBranch}' does not exist`);
            }
          }
        } catch (branchError) {
          issues.push(`Failed to check branch: ${branchError instanceof Error ? branchError.message : String(branchError)}`);
        }
      }

      const valid = issues.length === 0;

      if (!valid) {
        logger.warn('Worktree validation failed', { worktreePath, issues });
      } else {
        logger.info('Worktree validation passed', { worktreePath });
      }

      return { valid, issues };
    } catch (error) {
      logger.error('Worktree validation encountered unexpected error', { error, worktreePath });
      issues.push(`Unexpected error: ${error instanceof Error ? error.message : String(error)}`);
      return { valid: false, issues };
    }
  }

  /**
   * Create a new git worktree
   *
   * Creates a new worktree in the default worktrees directory:
   * ../<project_name>_worktrees/<worktree_name>
   *
   * @param workspacePath - Path to the main git repository
   * @param options - Optional configuration
   * @returns Worktree data
   */
  async createWorktree(workspacePath: string, options: CreateWorktreeOptions = {}): Promise<Worktree> {
    if (!workspacePath) {
      throw new Error('workspacePath is required');
    }

    // Freshen a remote default base BEFORE taking the lock: the fetch can take
    // up to its timeout, and other git operations on this repo must not queue
    // behind it. Creation then resolves again inside the lock and uses
    // whatever ref is cached.
    if (!options.baseBranch) {
      await this.prefetchDefaultBase(workspacePath, options);
    }

    // Use centralized lock to prevent concurrent worktree operations
    return gitOperationLock.withLock(workspacePath, 'createWorktree', () =>
      recordGitActivity(
        getGitOperationLogService(),
        workspacePath,
        // The final name is generated inside the impl when not supplied; the
        // entry's output line below names the worktree that was actually made.
        ['worktree', 'add', options.branchSuffix ?? options.name ?? '(generated name)'],
        () => this.createWorktreeImpl(workspacePath, options),
        (worktree) => `Created worktree ${worktree.path} on ${worktree.branch}`,
      )
    );
  }

  /**
   * One bounded `git fetch <remote> <branch>` for a remote default base (#1958).
   * Never throws; a failure or timeout leaves the cached ref in place.
   */
  private async prefetchDefaultBase(workspacePath: string, options: CreateWorktreeOptions): Promise<void> {
    try {
      const setting = getWorktreeDefaultBaseSetting(options.settingsWorkspacePath ?? workspacePath);
      const resolved = await resolveWorktreeBase(gitFor(workspacePath), setting);
      if (!resolved.remote) return;
      const fetched = await fetchRemoteBase(workspacePath, resolved.remote, {
        timeoutMs: options.defaultBaseFetchTimeoutMs,
        env: sanitizeGitRepositoryEnv(process.env),
      });
      if (!fetched.success) {
        logger.warn('Fetch of default worktree base failed; using the cached ref', {
          baseBranch: resolved.displayRef,
          error: fetched.error,
        });
      }
    } catch (error) {
      logger.warn('Could not prefetch the default worktree base', { workspacePath, error });
    }
  }

  /**
   * Internal implementation of createWorktree (called within lock)
   */
  private async createWorktreeImpl(workspacePath: string, options: CreateWorktreeOptions): Promise<Worktree> {
    const { takenPaths: _takenPaths, ...loggedOptions } = options;
    logger.info('Creating worktree', { workspacePath, options: loggedOptions });

    // A typed name is checked before any git call
    const { branchSuffix } = options;
    if (branchSuffix !== undefined) {
      if (options.name !== undefined) {
        throw new Error('A worktree takes a name or a branch suffix, not both');
      }
      const problem = validateWorktreeBranchSuffix(branchSuffix);
      if (problem) {
        throw new Error(`Invalid worktree name '${branchSuffix}': ${problem.message}`);
      }
    }

    // Ensure this is a git repository
    const git: SimpleGit = gitFor(workspacePath);
    const isRepo = await git.checkIsRepo();
    if (!isRepo) {
      throw new Error(`Not a git repository: ${workspacePath}`);
    }

    // A typed name gets a one-segment folder; any other name is the folder
    const worktreeName = branchSuffix !== undefined
      ? worktreeDirectoryNameFor(branchSuffix)
      : options.name || this.generateWorktreeName();
    logger.info('Using worktree name', { worktreeName });

    // An explicit base (picker, PR review) always wins. Otherwise resolve the
    // project's default, which never fails because of the setting (#1958).
    // `baseBranch` is what gets stored and shown; `baseRef` is what git gets.
    // A resolved default keeps its fully qualified ref so a local branch
    // named like `origin/main` cannot shadow the remote one.
    let baseBranch: string;
    let baseRef: string;
    let baseBranchSource: WorktreeBaseSource | undefined;
    let baseFallbackReason: string | undefined;
    if (options.baseBranch) {
      // A caller-supplied ref must never be read as an option, and a typo
      // should fail here with a clear message, not inside `worktree add`.
      validateGitOperand(options.baseBranch, 'baseBranch');
      if (!(await refExists(git, options.baseBranch))) {
        throw new Error(`Base branch "${options.baseBranch}" not found`);
      }
      baseBranch = options.baseBranch;
      baseRef = options.baseBranch;
    } else {
      const setting = getWorktreeDefaultBaseSetting(options.settingsWorkspacePath ?? workspacePath);
      const resolved = await resolveWorktreeBase(git, setting);
      if (!resolved.ref) {
        // Only an unborn HEAD with no usable remote ref gets here.
        throw new WorkspaceHasNoCommitsError(workspacePath);
      }
      baseBranch = resolved.displayRef;
      baseRef = resolved.ref;
      baseBranchSource = resolved.source;
      baseFallbackReason = resolved.fallbackReason;
    }
    logger.info('Using base branch', { baseBranch, baseRef, baseBranchSource, baseFallbackReason });

    // Create worktrees directory if it doesn't exist
    const projectName = path.basename(workspacePath);
    const worktreesDir = options.worktreesDir ?? path.resolve(workspacePath, '..', `${projectName}_worktrees`);

    if (!fs.existsSync(worktreesDir)) {
      logger.info('Creating worktrees directory', { worktreesDir });
      fs.mkdirSync(worktreesDir, { recursive: true });
    }

    // Full path to new worktree (handle duplicates with incrementing numbers).
    // A path git still registers is taken even when its folder is missing (a
    // worktree on an unmounted drive): git would refuse it, and only after
    // creating the branch. So is a path a worktree row records.
    const takenKeys = new Set(
      (await this.readWorktreeRegistrations(git)).map(entry => canonicalWorktreePath(entry.path))
    );
    for (const recorded of options.takenPaths ?? []) {
      takenKeys.add(canonicalWorktreePath(recorded));
    }
    const isTaken = (candidate: string) =>
      fs.existsSync(candidate) || takenKeys.has(canonicalWorktreePath(candidate));
    let worktreePath = path.join(worktreesDir, worktreeName);
    let finalWorktreeName = worktreeName;
    let counter = 1;

    // If path is taken, append incrementing number until we find an available path
    while (isTaken(worktreePath)) {
      finalWorktreeName = `${worktreeName}-${counter}`;
      worktreePath = path.join(worktreesDir, finalWorktreeName);
      counter++;
    }

    if (counter > 1) {
      logger.info('Worktree path already existed, using incremented name', {
        originalName: worktreeName,
        finalName: finalWorktreeName
      });
    }

    // A typed name is the branch exactly; otherwise the branch follows the final folder name
    const branchName = buildWorktreeBranchName(branchSuffix ?? finalWorktreeName);
    const before = await this.checkCreateTarget(git, workspacePath, worktreePath, branchName);

    let branchCreated = false;
    try {
      // The two steps `worktree add -b` runs itself, apart, so a failure shows
      // whether this attempt made the branch
      logger.info('Creating git worktree', { worktreePath, branchName, baseBranch, baseRef });
      // --no-track: with git's default branch.autoSetupMerge a branch created
      // from a remote ref tracks it, so `worktree/<name>` would track
      // origin/main and a bare `git push` could target main.
      await git.raw(['branch', '--no-track', branchName, baseRef]);
      branchCreated = true;
      await git.raw(['worktree', 'add', worktreePath, branchName]);

      logger.info('Worktree created successfully', { worktreePath });

      // Return worktree data
      const worktree: Worktree = {
        id: ulid(),
        name: finalWorktreeName,
        path: worktreePath,
        branch: branchName,
        baseBranch,
        projectPath: workspacePath,
        createdAt: Date.now(),
        ...(baseBranchSource ? { baseBranchSource } : {}),
        ...(baseFallbackReason ? { baseFallbackReason } : {}),
      };

      return worktree;
    } catch (error) {
      logger.error('Failed to create worktree', { error, worktreePath, branchName });
      const message = `Failed to create worktree: ${error instanceof Error ? error.message : String(error)}`;
      const leftoverNote = branchCreated
        ? await this.rollBackFailedCreate(git, worktreePath, branchName, before)
        // A failed `git branch` creates nothing
        : null;
      throw new Error(leftoverNote ? `${message}\n${leftoverNote}` : message);
    }
  }

  /**
   * Runs inside the repository lock before the branch is created: refuses a
   * branch git cannot create next to the existing ones, with a message naming
   * the conflict, and records what exists at the target, so a failure removes
   * only what it created. The folder loop already skips a path git still
   * registers; the refusal here covers one registered since.
   */
  private async checkCreateTarget(
    git: SimpleGit,
    workspacePath: string,
    worktreePath: string,
    branchName: string
  ): Promise<WorktreeCreateRollbackFacts['before']> {
    const targetKey = canonicalWorktreePath(worktreePath);
    const registered = (await this.readWorktreeRegistrations(git))
      .some(entry => canonicalWorktreePath(entry.path) === targetKey);
    if (registered) {
      throw new Error(
        `Cannot create the worktree: git still has a worktree registered at ${worktreePath}, though its folder ` +
        'is missing, as on a drive that is not mounted. If that folder was deleted, `git worktree prune` in ' +
        `${workspacePath} clears the registration.`
      );
    }
    const caseInsensitive = BRANCH_NAMES_IGNORE_CASE || await this.readIgnoresCase(git);
    const conflict = findBranchConflict(branchName, await this.readLocalBranches(git), { caseInsensitive });
    if (conflict) {
      throw new Error(branchConflictMessage(branchName, conflict, workspacePath));
    }
    return { pathExisted: fs.existsSync(worktreePath), registered };
  }

  /**
   * Whether git reports that the repository's file system ignores case. Git
   * probes this at `git init`, so it also covers a case-insensitive disk under
   * Linux, such as a Windows drive mounted in WSL.
   */
  private async readIgnoresCase(git: SimpleGit): Promise<boolean> {
    try {
      return (await git.raw(['config', '--type=bool', '--get', 'core.ignorecase'])).trim() === 'true';
    } catch {
      // Unset
      return false;
    }
  }

  /**
   * Undoes a failed `worktree add` after this attempt created `branchName`,
   * as planWorktreeCreateRollback decides: only what the attempt created
   * goes. A failing post-checkout hook leaves the folder, its registration
   * and the new branch. Returns a note naming what the attempt provably
   * created that is still there, or null when nothing is.
   */
  private async rollBackFailedCreate(
    git: SimpleGit,
    worktreePath: string,
    branchName: string,
    before: WorktreeCreateRollbackFacts['before']
  ): Promise<string | null> {
    const outcome = await this.readCreateOutcome(git, worktreePath, branchName);
    const plan = planWorktreeCreateRollback({
      branch: branchName,
      branchCreated: true,
      before,
      after: outcome?.after ?? null,
    });
    /** A registration at the target on the new branch, which only this attempt can have made */
    const ownRegistration = (after: NonNullable<WorktreeCreateRollbackFacts['after']>) =>
      !before.registered && after.registered && after.registeredBranch === branchName;
    logger.warn('Undoing a failed worktree creation', { worktreePath, branchName, before, after: outcome?.after, plan });

    /** The steps run, for a note when git cannot be asked what they left */
    const attempted: string[] = [];
    let current = outcome;
    if (plan.unregister && current?.registeredPath) {
      attempted.push('unregistering the worktree there');
      // Deletes the checkout with it. Tried twice, as a file the checkout just
      // wrote can still be held open on Windows; the second try follows at
      // once and has not been exercised there. A registration still left is
      // named in the error.
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          await git.raw(['worktree', 'remove', '--force', current.registeredPath]);
          break;
        } catch (error) {
          logger.warn('Failed to unregister the worktree of a failed creation', { error, worktreePath, attempt });
        }
      }
      current = await this.readCreateOutcome(git, worktreePath, branchName);
    }
    // Only once git no longer registers it: `worktree remove` can drop the
    // registration without deleting every file
    if (plan.removeFolder && current && !current.after.registered && current.after.pathExists) {
      attempted.push('deleting its folder');
      try {
        await removeDirectoryTree(fs.realpathSync.native(worktreePath));
      } catch (error) {
        logger.warn('Failed to delete the folder of a failed creation', { error, worktreePath });
      }
    }
    if (plan.deleteBranch && current && current.after.registeredBranch !== branchName) {
      attempted.push(`deleting the branch '${branchName}'`);
      try {
        await git.raw(['branch', '-D', branchName]);
      } catch (error) {
        logger.warn('Failed to delete the branch of a failed creation', { error, branchName });
      }
    }

    const final = await this.readCreateOutcome(git, worktreePath, branchName);
    if (!final) {
      return attempted.length === 0
        ? `Git could not be asked what the failed attempt left at ${worktreePath}, so nothing was removed.`
        : `Git could not be asked what the failed attempt left at ${worktreePath} after ${attempted.join(' and ')}; ` +
          'they may not all have taken effect.';
    }
    const leftovers: string[] = [];
    if (ownRegistration(final.after)) {
      leftovers.push(`a worktree registered at ${worktreePath}`);
    } else if (outcome && ownRegistration(outcome.after) && final.after.pathExists && !before.pathExisted) {
      leftovers.push(`the folder ${worktreePath}`);
    }
    if (final.after.branchExists) leftovers.push(`the branch '${branchName}'`);
    if (leftovers.length === 0) {
      return null;
    }
    logger.error('A failed worktree creation left part of itself behind', { worktreePath, branchName, leftovers });
    return `The failed attempt left ${leftovers.join(' and ')} behind.`;
  }

  /** What exists at a creation's target, read from git and the disk; null when git cannot be asked */
  private async readCreateOutcome(
    git: SimpleGit,
    worktreePath: string,
    branchName: string
  ): Promise<{ after: NonNullable<WorktreeCreateRollbackFacts['after']>; registeredPath: string | null } | null> {
    try {
      const targetKey = canonicalWorktreePath(worktreePath);
      const registrations = await this.readWorktreeRegistrations(git);
      const registration = registrations.find(entry => canonicalWorktreePath(entry.path) === targetKey) ?? null;
      const branches = await this.readLocalBranches(git);
      return {
        after: {
          pathExists: fs.existsSync(worktreePath),
          registered: registration !== null,
          registeredBranch: registration?.branch ?? null,
          locked: registration?.locked ?? false,
          holdsOtherWorktree: registrations.some(entry =>
            isWorktreePathInside(canonicalWorktreePath(entry.path), targetKey)),
          branchExists: branches.includes(branchName),
        },
        registeredPath: registration?.path ?? null,
      };
    } catch (error) {
      logger.warn('Failed to read what a worktree creation left', { error, worktreePath });
      return null;
    }
  }

  /**
   * Get the status of a worktree compared to its base branch
   *
   * @param worktreePath - Path to the worktree
   * @returns Status summary
   */
  async getWorktreeStatus(worktreePath: string, baseBranchOverride?: string): Promise<WorktreeStatus> {
    if (!worktreePath) {
      throw new Error('worktreePath is required');
    }

    // logger.info('Getting worktree status', { worktreePath, baseBranchOverride });

    const git: SimpleGit = gitFor(worktreePath);

    try {
      // git.status() already provides the current branch via .current,
      // so we skip the separate git.revparse(['--abbrev-ref', 'HEAD']) call
      const status = await git.status();
      const currentBranch = status.current;
      const hasUncommittedChanges = !status.isClean();
      const modifiedFileCount = status.files.length;

      if (!currentBranch) {
        // Detached HEAD -- return basic status without branch comparison
        return {
          hasUncommittedChanges,
          modifiedFileCount,
          commitsAhead: 0,
          commitsBehind: 0,
          isMerged: false,
        };
      }

      // Use provided base branch (from database) or fall back to inferring
      const baseBranch = baseBranchOverride || await this.inferBaseBranch(git);

      // Get commits ahead/behind base branch
      let commitsAhead = 0;
      let commitsBehind = 0;
      let isMerged = false;
      let uniqueCommitsAhead: number | undefined;

      try {
        const revList = await git.raw(['rev-list', '--left-right', '--count', `${baseBranch}...${currentBranch}`]);
        const [behind, ahead] = revList.trim().split('\t').map(Number);
        commitsBehind = behind || 0;
        commitsAhead = ahead || 0;

        // Exact match on local branches, since archiving skips its warning when
        // this is true: createWorktree's -N dedupe puts `worktree/x` next to
        // `worktree/x-1`, a merged remote-tracking ref says nothing about unpushed
        // commits, and a detached worktree arrives here as `HEAD`. `*` marks the
        // current branch, `+` one checked out in another worktree; color and
        // column config would reshape the lines.
        const mergedBranches = await git.raw(['branch', '--no-color', '--no-column', '--merged', baseBranch]);
        isMerged = mergedBranches
          .split('\n')
          .some(line => line.trim().replace(/^[*+] /, '') === currentBranch);

        // Use git cherry to find truly unique commits (by patch content, not hash)
        // This handles cases where commits were rebased and have different hashes
        // but the same content on both branches
        if (commitsAhead > 0) {
          try {
            const cherryResult = await git.raw(['cherry', baseBranch, currentBranch]);
            // Lines starting with '+' are unique, '-' means equivalent exists on base
            const uniqueCount = cherryResult.split('\n').filter(line => line.startsWith('+')).length;
            // Only set if different from commitsAhead (indicates duplicates exist)
            if (uniqueCount !== commitsAhead) {
              uniqueCommitsAhead = uniqueCount;
            }
          } catch (cherryError) {
            // git cherry can fail in some edge cases, just skip unique counting
            logger.warn('Failed to count unique commits with git cherry', { cherryError });
          }
        }
      } catch (error) {
        logger.warn('Failed to get ahead/behind counts', { error });
        // Continue with default values
      }

      return {
        hasUncommittedChanges,
        modifiedFileCount,
        commitsAhead,
        commitsBehind,
        isMerged,
        uniqueCommitsAhead,
      };
    } catch (error) {
      logger.error('Failed to get worktree status', { error, worktreePath });
      throw new Error(`Failed to get worktree status: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Delete a worktree and its branch
   *
   * Before anything is deleted, refuses a directory that is not a worktree of
   * `workspacePath`, the repository's own working tree, a locked worktree, a
   * checkout moved away from its registration or copied from another, a
   * folder git no longer tracks, and a worktree that holds another of the
   * repository's worktrees. A worktree whose directory is gone and which
   * git no longer lists counts as already removed, and its branch is kept;
   * one git still lists is unregistered, and its branch is deleted only when
   * it is merged. The directory is deleted before git unregisters it, so a
   * removal that fails part way can be run again.
   *
   * @param worktreePath - Path to the worktree to delete
   * @param workspacePath - Path to the repository the worktree belongs to (needed for git operations)
   * @throws WorktreeRemovalRefusedError if the removal is refused, with nothing deleted
   * @throws Error if the worktree directory still exists after all cleanup attempts
   */
  async deleteWorktree(worktreePath: string, workspacePath: string, options: DeleteWorktreeOptions = {}): Promise<void> {
    if (!worktreePath) {
      throw new Error('worktreePath is required');
    }
    if (!workspacePath) {
      throw new Error('workspacePath is required');
    }

    // Use centralized lock on workspace to prevent concurrent worktree operations
    return gitOperationLock.withLock(workspacePath, 'deleteWorktree', () =>
      recordGitActivity(
        getGitOperationLogService(),
        workspacePath,
        ['worktree', 'remove', worktreePath],
        () => this.deleteWorktreeImpl(worktreePath, workspacePath, options),
      )
    );
  }

  /**
   * Whether `deleteWorktree` would go ahead, without changing anything.
   * Returns null when it would, or the error it would throw when it refuses,
   * so a caller can refuse before tearing anything down. The removal checks
   * again, since the disk can change in between.
   */
  async checkWorktreeRemovable(
    worktreePath: string,
    workspacePath: string,
    { expectedBranch }: DeleteWorktreeOptions = {}
  ): Promise<WorktreeRemovalRefusedError | null> {
    return (await this.planRemoval(worktreePath, workspacePath, gitFor(workspacePath), expectedBranch)).refusal;
  }

  /**
   * Step 1 of a removal: asks the repository whether it owns the directory,
   * before anything destructive runs. The directory is deleted even when git
   * would refuse to, and `branch -D` runs in `workspacePath`, so a directory
   * this repository does not own must stop here. Git's records also name the
   * branch the worktree has checked out.
   */
  private async planRemoval(
    worktreePath: string,
    workspacePath: string,
    git: SimpleGit,
    expectedBranch: string | undefined
  ): Promise<RemovalAssessment> {
    const worktreeKey = canonicalWorktreePath(worktreePath);
    const existsOnDisk = fs.existsSync(worktreePath);
    let registrations: WorktreeRegistration[] | null = null;
    try {
      registrations = await this.readWorktreeRegistrations(git);
    } catch (error) {
      logger.warn('Failed to read the worktree list', { error, workspacePath });
    }
    const commonDir = registrations !== null ? await this.readCommonDir(workspacePath, git) : null;
    let registration = registrations?.find(entry => canonicalWorktreePath(entry.path) === worktreeKey) ?? null;
    if (registration && !registration.locked && commonDir) {
      // Git before 2.31 prints no lock in the list; the admin dir has it
      const lock = readRegisteredWorktreeLock(registration.path, commonDir);
      if (lock.locked) {
        registration = { ...registration, locked: true, lockReason: lock.reason };
      }
    }
    // Another worktree whose checkout lies inside this directory goes with
    // it when the directory is deleted
    const nestedWorktreePath = existsOnDisk
      ? registrations?.find(entry =>
        isWorktreePathInside(canonicalWorktreePath(entry.path), worktreeKey) && fs.existsSync(entry.path)
      )?.path ?? null
      : null;
    let gitLink: WorktreeGitLink | null = null;
    if (existsOnDisk && commonDir) {
      try {
        gitLink = readWorktreeGitLink(worktreePath, commonDir);
      } catch (error) {
        logger.warn('Failed to read the worktree .git link', { error, worktreePath });
      }
    }
    const plan = planWorktreeRemoval({
      existsOnDisk,
      registryReadable: registrations !== null,
      registration,
      gitLink,
      nestedWorktreePath,
      expectedBranch,
    });
    if (plan.action !== 'refuse') {
      return { plan, refusal: null, existsOnDisk, registration };
    }
    const refusal = new WorktreeRemovalRefusedError(
      plan.reason,
      worktreeRemovalRefusal(
        plan.reason,
        worktreePath,
        workspacePath,
        registration?.lockReason,
        gitLink,
        nestedWorktreePath
      )
    );
    logger.warn(refusal.message, {
      reason: refusal.reason,
      existsOnDisk,
      registered: registration !== null,
      gitLink: gitLink?.kind ?? null,
      nestedWorktreePath,
    });
    return { plan, refusal, existsOnDisk, registration };
  }

  /**
   * Internal implementation of deleteWorktree (called within lock)
   */
  private async deleteWorktreeImpl(
    worktreePath: string,
    workspacePath: string,
    { expectedBranch }: DeleteWorktreeOptions
  ): Promise<void> {
    logger.info('Deleting worktree', { worktreePath, workspacePath, expectedBranch });

    const git: SimpleGit = gitFor(workspacePath);
    const worktreeKey = canonicalWorktreePath(worktreePath);
    const isThisWorktree = (entry: WorktreeRegistration) => canonicalWorktreePath(entry.path) === worktreeKey;

    // Step 1: Ask the repository whether it owns the directory
    const assessment = await this.planRemoval(worktreePath, workspacePath, git, expectedBranch);
    if (assessment.refusal) {
      throw assessment.refusal;
    }
    const { plan, existsOnDisk, registration } = assessment;

    if (plan.action === 'already-removed') {
      logger.info('Worktree directory is gone and git no longer lists it, keeping its branch', {
        worktreePath,
        expectedBranch,
      });
      return;
    }

    const { registeredPath, branch: branchName, forceBranchDelete } = plan;
    if (branchName) {
      logger.info('Found branch for worktree', { branchName });
    } else {
      logger.info('Worktree has no branch of its own checked out, keeping its branches', {
        checkedOut: registration?.branch ?? null,
        expectedBranch,
      });
    }

    // Step 2: Delete the directory, which step 1 confirmed is this
    // repository's unlocked worktree, while git still has it registered.
    // `git worktree remove` drops the registration even when it cannot delete
    // every file (one held open on Windows, a directory without write
    // permission), and the folder it leaves would then be refused on the
    // next attempt. Deleted first, a partial failure keeps the registration,
    // so the next attempt finds this repository's worktree again.
    let removedDirectory = false;
    if (existsOnDisk) {
      // The directory itself, not a symlink to it, which step 1 read through
      let target = worktreePath;
      try {
        target = fs.realpathSync.native(worktreePath);
      } catch {
        // Gone since step 1; the check below decides
      }
      logger.info('Deleting the worktree directory', { worktreePath, target, registeredPath });
      try {
        // Not the plain `fs.promises.rm`: in Electron's main process it never
        // settles on a tree holding an `.asar` file, as an Electron project's
        // node_modules does, and the repository lock would be held for good.
        // removeDirectoryTree uses `original-fs` there.
        await removeDirectoryTree(target);
        removedDirectory = true;
      } catch (fsError) {
        logger.error('Failed to delete the worktree directory', { fsError, worktreePath });
      }
    }

    // Step 3: Final verification - the directory MUST be gone
    if (fs.existsSync(worktreePath)) {
      const errorMsg = `Failed to delete worktree directory: ${worktreePath} still exists after all cleanup attempts`;
      logger.error(errorMsg);
      throw new Error(errorMsg);
    }

    logger.info('Worktree directory confirmed deleted', { worktreePath });

    // Step 3b: Retire pending AI reviews for files that lived in this worktree.
    // Only a successful removal authorizes history maintenance: existsSync
    // alone also returns false for inaccessible directories. A directory that
    // was already gone is retired once step 4 unregisters it.
    if (removedDirectory) {
      await this.retirePendingReviews(worktreePath);
    }

    // Step 4: Unregister this worktree. With its directory gone,
    // `worktree remove --force` drops just its entry, under the path git
    // records. A repository-wide `worktree prune` would also drop other
    // worktrees whose directories are missing for now, as on an unmounted
    // drive, and `git worktree repair` cannot bring those back.
    // Given a directory that still exists, `--force` deletes it, uncommitted
    // files included, so it only ever gets a path that is gone: anything at
    // `registeredPath` now is not the directory step 1 checked and step 2
    // deleted. The branch is kept.
    if (fs.existsSync(registeredPath)) {
      const errorMsg = `Refusing to unregister ${registeredPath}: it still exists, and it is not the deleted ` +
        `${worktreePath}. Its branch was kept.`;
      logger.error(errorMsg, { worktreePath, registeredPath });
      throw new Error(errorMsg);
    }
    let unregistered = false;
    try {
      await git.raw(['worktree', 'remove', registeredPath, '--force']);
      unregistered = true;
      logger.info('Unregistered the worktree', { registeredPath });
    } catch (unregisterError) {
      logger.warn('Failed to unregister the worktree', { unregisterError, registeredPath });
    }
    if (unregistered && !existsOnDisk) {
      await this.retirePendingReviews(worktreePath);
    }

    // Step 5: Verify the worktree is no longer in git's list
    try {
      const registeredKey = canonicalWorktreePath(registeredPath);
      const worktrees = await this.readWorktreeRegistrations(git);
      const stillInList = worktrees.some(
        entry => isThisWorktree(entry) || canonicalWorktreePath(entry.path) === registeredKey
      );
      if (stillInList) {
        const errorMsg = `Worktree ${worktreePath} still in git worktree list after deletion. Git index may be corrupted.`;
        logger.error(errorMsg, { worktreePath, remainingWorktrees: worktrees.map(wt => wt.path) });
        throw new Error(errorMsg);
      }

      logger.info('Verified worktree is no longer in git list', { worktreePath });
    } catch (verifyError) {
      // Only throw if it's our specific verification error
      if (verifyError instanceof Error && verifyError.message.includes('still in git worktree list')) {
        throw verifyError;
      }
      // For other errors (like a failure to read the worktree list), just log a warning
      logger.warn('Could not verify worktree removal from git list', { worktreePath, error: verifyError });
    }

    // Step 6: Delete the branch (best effort). It comes last because git
    // refuses to delete a branch that a registered worktree has checked out.
    if (branchName) {
      try {
        await git.deleteLocalBranch(branchName, forceBranchDelete);
        logger.info('Branch deleted', { branchName });
      } catch (error) {
        // Continue even if branch deletion fails - the important part (directory removal) succeeded
        logger.warn(forceBranchDelete ? 'Failed to delete branch' : 'Kept a branch that is not merged', {
          error,
          branchName,
        });
      }
    }

    logger.info('Worktree deletion complete', { worktreePath });
  }

  /**
   * Retire pending AI reviews for files that lived in a removed worktree.
   * Their paths can never resolve again, so the tags would sit pending
   * forever, inflating the pending counts (#1403). This marks them reviewed;
   * the rows and their baselines stay in document_history.
   */
  private async retirePendingReviews(worktreePath: string): Promise<void> {
    try {
      const count = await historyManager.retireRemovedWorktree(worktreePath);
      if (count > 0) {
        logger.info('Retired pending AI reviews for removed worktree', { worktreePath, count });
      }
    } catch (error) {
      // Never let history bookkeeping fail a worktree removal that succeeded.
      logger.warn('Failed to retire pending reviews for removed worktree', { error, worktreePath });
    }
  }

  /** `git worktree list --porcelain` of the repository `git` runs in */
  private async readWorktreeRegistrations(git: SimpleGit): Promise<WorktreeRegistration[]> {
    let output: string;
    try {
      // `-z` (git 2.36) keeps a newline in a path or a lock reason inside its field
      output = await git.raw(['worktree', 'list', '--porcelain', '-z']);
    } catch {
      output = await git.raw(['worktree', 'list', '--porcelain']);
    }
    return parseWorktreePorcelain(output);
  }

  /** The local branches of the repository `git` runs in, as full names without `refs/heads/` */
  private async readLocalBranches(git: SimpleGit): Promise<string[]> {
    const output = await git.raw(['for-each-ref', '--format=%(refname)', 'refs/heads']);
    return output.split('\n').filter(Boolean).map(ref => ref.replace(/^refs\/heads\//, ''));
  }

  /** The common dir (main `.git` directory) of the repository at `workspacePath`; null when git cannot say */
  private async readCommonDir(workspacePath: string, git: SimpleGit): Promise<string | null> {
    try {
      // Relative to the directory git runs in when it is the main `.git`
      return path.resolve(workspacePath, (await git.revparse(['--git-common-dir'])).trim());
    } catch (error) {
      logger.warn('Failed to read the repository common dir', { error, workspacePath });
      return null;
    }
  }

  /**
   * List all worktrees for a repository
   *
   * @param workspacePath - Path to the main git repository
   * @returns Array of worktree paths and branches
   */
  async listWorktrees(workspacePath: string): Promise<Array<{ path: string; branch: string; isMain: boolean }>> {
    if (!workspacePath) {
      throw new Error('workspacePath is required');
    }

    // logger.info('Listing worktrees', { workspacePath });

    const git: SimpleGit = gitFor(workspacePath);

    try {
      // Get worktree list in porcelain format
      const output = await git.raw(['worktree', 'list', '--porcelain']);

      const worktrees: Array<{ path: string; branch: string; isMain: boolean }> = [];
      let currentPath: string | null = null;
      let currentBranch: string | null = null;
      let isMain = false;

      // Parse porcelain output
      const lines = output.split('\n');
      for (const line of lines) {
        if (line.startsWith('worktree ')) {
          currentPath = line.substring('worktree '.length).trim();
          isMain = false; // Will be set by 'HEAD' or 'branch' line
        } else if (line.startsWith('HEAD ')) {
          isMain = true; // Main worktree
        } else if (line.startsWith('branch ')) {
          currentBranch = line.substring('branch '.length).replace('refs/heads/', '').trim();
        } else if (line === '' && currentPath) {
          // End of worktree entry
          worktrees.push({
            path: currentPath,
            branch: currentBranch || 'HEAD',
            isMain,
          });
          currentPath = null;
          currentBranch = null;
          isMain = false;
        }
      }

      // logger.info('Found worktrees', { count: worktrees.length });
      return worktrees;
    } catch (error) {
      logger.error('Failed to list worktrees', { error, workspacePath });
      throw new Error(`Failed to list worktrees: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Generate a random worktree name using adjective-noun pattern
   * @private
   */
  private generateWorktreeName(): string {
    // 128 adjectives x 128 nouns = 16,384 combinations
    const adjectives = [
      // Nature/weather (16)
      'swift', 'bright', 'calm', 'cool', 'warm', 'clear', 'wild', 'crisp',
      'fresh', 'misty', 'sunny', 'windy', 'frosty', 'dusty', 'hazy', 'foggy',
      // Character traits (16)
      'bold', 'brave', 'keen', 'wise', 'kind', 'fair', 'quick', 'clever',
      'sharp', 'neat', 'steady', 'loyal', 'humble', 'noble', 'proud', 'silent',
      // Colors/appearance (16)
      'golden', 'silver', 'copper', 'amber', 'azure', 'coral', 'ivory', 'jade',
      'ruby', 'onyx', 'pearl', 'rusty', 'mossy', 'sandy', 'snowy', 'dusky',
      // Size/intensity (16)
      'vast', 'tiny', 'grand', 'mighty', 'gentle', 'fierce', 'subtle', 'vivid',
      'dense', 'sparse', 'ample', 'narrow', 'broad', 'steep', 'hollow', 'solid',
      // Time/age (16)
      'ancient', 'young', 'ageless', 'early', 'late', 'timely', 'lasting', 'brief',
      'sudden', 'gradual', 'constant', 'fleeting', 'endless', 'daily', 'nightly', 'weekly',
      // Texture/material (16)
      'smooth', 'rough', 'soft', 'hard', 'silky', 'velvet', 'glossy', 'matte',
      'grainy', 'polished', 'woven', 'carved', 'molten', 'frozen', 'liquid', 'crystal',
      // Sound/movement (16)
      'quiet', 'loud', 'still', 'moving', 'dancing', 'flowing', 'rushing', 'gliding',
      'soaring', 'drifting', 'spinning', 'rolling', 'leaping', 'resting', 'humming', 'singing',
      // Abstract qualities (16)
      'pure', 'true', 'deep', 'light', 'dark', 'bright', 'dim', 'radiant',
      'serene', 'tranquil', 'vibrant', 'mellow', 'zesty', 'tangy', 'savory', 'earthy',
    ];

    const nouns = [
      // Birds (16)
      'falcon', 'hawk', 'eagle', 'raven', 'owl', 'crane', 'finch', 'sparrow',
      'heron', 'dove', 'lark', 'wren', 'robin', 'osprey', 'condor', 'cardinal',
      // Landforms (16)
      'mountain', 'valley', 'canyon', 'glacier', 'ridge', 'cliff', 'mesa', 'dune',
      'summit', 'crater', 'bluff', 'gorge', 'basin', 'plateau', 'ravine', 'slope',
      // Water features (16)
      'river', 'stream', 'brook', 'creek', 'lake', 'pond', 'spring', 'bay',
      'cove', 'delta', 'marsh', 'reef', 'tide', 'wave', 'rapids', 'falls',
      // Sky/weather (16)
      'cloud', 'storm', 'thunder', 'wind', 'star', 'moon', 'dawn', 'dusk',
      'aurora', 'comet', 'nova', 'nebula', 'zenith', 'horizon', 'gale', 'breeze',
      // Trees/plants (16)
      'oak', 'pine', 'cedar', 'maple', 'birch', 'willow', 'aspen', 'spruce',
      'elm', 'ash', 'fern', 'moss', 'ivy', 'lotus', 'orchid', 'bamboo',
      // Animals (16)
      'wolf', 'fox', 'bear', 'deer', 'elk', 'moose', 'lynx', 'otter',
      'badger', 'beaver', 'marten', 'ferret', 'mink', 'stoat', 'hare', 'vole',
      // Terrain features (16)
      'path', 'trail', 'pass', 'ford', 'bridge', 'gate', 'arch', 'tower',
      'spire', 'beacon', 'cairn', 'haven', 'grove', 'glade', 'dell', 'hollow',
      // Elements/minerals (16)
      'stone', 'flint', 'quartz', 'granite', 'marble', 'obsidian', 'basalt', 'shale',
      'ember', 'flame', 'spark', 'frost', 'mist', 'vapor', 'smoke', 'shadow',
    ];

    const adjective = adjectives[Math.floor(Math.random() * adjectives.length)];
    const noun = nouns[Math.floor(Math.random() * nouns.length)];

    return `${adjective}-${noun}`;
  }

  /**
   * Throws WorkspaceHasNoCommitsError if the repo's HEAD does not resolve
   * to a commit. This is the empty-repo case (`git init` ran, no commits).
   * Cheap pre-flight that lets callers fail fast with a friendly message
   * before any worktree-record or session-row gets created.
   */
  async validateWorkspaceHasCommits(workspacePath: string): Promise<void> {
    if (!workspacePath) {
      throw new Error('workspacePath is required');
    }
    // Differentiate "not a git repo at all" from "git repo with no commits".
    // simple-git's checkIsRepo defaults to IN_TREE which walks UP the directory
    // tree and would return true if any ancestor has a .git. We need the
    // workspacePath itself to be the repo root for worktree ops, so do a
    // direct fs check for `.git` (file or directory - submodules use a file).
    const gitMeta = path.join(workspacePath, '.git');
    if (!fs.existsSync(gitMeta)) {
      throw new Error(`Not a git repository: ${workspacePath}`);
    }
    const git: SimpleGit = gitFor(workspacePath);
    try {
      await git.raw(['rev-parse', '--verify', 'HEAD']);
    } catch {
      throw new WorkspaceHasNoCommitsError(workspacePath);
    }
  }

  /**
   * Get the current branch of a git repository (private helper)
   * @private
   */
  private async getCurrentBranch(git: SimpleGit): Promise<string> {
    try {
      const branch = await git.revparse(['--abbrev-ref', 'HEAD']);
      return branch.trim();
    } catch (error) {
      logger.error('Failed to get current branch', { error });
      const message = error instanceof Error ? error.message : String(error);
      // Recognize the empty-repo failure mode and rethrow as a typed error
      // so callers can show a friendly message. Git emits this stderr when
      // HEAD points at a symbolic ref whose target does not exist (no commits).
      if (message.includes("ambiguous argument 'HEAD'")) {
        throw new WorkspaceHasNoCommitsError('repository');
      }
      throw new Error(`Failed to get current branch: ${message}`);
    }
  }

  /**
   * Get all local branch names (for de-duplication when creating worktrees)
   *
   * @param workspacePath - Path to the git repository
   * @returns Set of branch names (without refs/heads/ prefix), plus the
   *   worktree name of each `worktree/` branch
   */
  async getAllBranchNames(workspacePath: string): Promise<Set<string>> {
    if (!workspacePath) {
      throw new Error('workspacePath is required');
    }

    // logger.info('Getting all branch names', { workspacePath });

    const git: SimpleGit = gitFor(workspacePath);

    try {
      const branchNames = new Set<string>();

      for (const branchName of await this.readLocalBranches(git)) {
        branchNames.add(branchName);

        // Also the worktree name of a worktree branch (worktree/name -> name)
        branchNames.add(stripWorktreeBranchPrefix(branchName));
      }

      // logger.info('Found branch names', { count: branchNames.size });
      return branchNames;
    } catch (error) {
      logger.error('Failed to get branch names', { error, workspacePath });
      throw new Error(`Failed to get branch names: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Get all directory names in the worktrees directory (for de-duplication)
   *
   * @param workspacePath - Path to the main git repository
   * @returns Set of existing worktree directory names
   */
  getExistingWorktreeDirectories(workspacePath: string, worktreesDirOverride?: string): Set<string> {
    const projectName = path.basename(workspacePath);
    const worktreesDir = worktreesDirOverride ?? path.resolve(workspacePath, '..', `${projectName}_worktrees`);

    const names = new Set<string>();

    if (fs.existsSync(worktreesDir)) {
      try {
        const entries = fs.readdirSync(worktreesDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory()) {
            names.add(entry.name);
          }
        }
        logger.info('Found existing worktree directories', { count: names.size, worktreesDir });
      } catch (error) {
        logger.warn('Failed to read worktrees directory', { error, worktreesDir });
      }
    }

    return names;
  }

  /**
   * Generate a unique worktree name that doesn't conflict with existing names
   *
   * @param existingNames - Set of names that are already taken (from db, filesystem, branches)
   * @returns A unique worktree name
   */
  generateUniqueWorktreeName(existingNames: Set<string>): string {
    const maxAttempts = 100; // Prevent infinite loop

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const name = this.generateWorktreeName();

      if (!existingNames.has(name)) {
        logger.info('Generated unique worktree name', { name, attempts: attempt + 1 });
        return name;
      }
    }

    // Fallback: append timestamp if we can't find a unique name after many attempts
    const fallbackName = `${this.generateWorktreeName()}-${Date.now()}`;
    logger.warn('Could not find unique name after max attempts, using timestamp fallback', {
      fallbackName,
      existingNamesCount: existingNames.size,
    });
    return fallbackName;
  }

  /**
   * Get the current branch of a repository by path.
   * Public method for use by IPC handlers.
   *
   * @param repoPath - Path to the git repository
   * @returns Current branch name
   */
  async getRepoCurrentBranch(repoPath: string): Promise<string> {
    if (!repoPath) {
      throw new Error('repoPath is required');
    }

    const git: SimpleGit = gitFor(repoPath);
    return this.getCurrentBranch(git);
  }

  /**
   * Get the base branch for a worktree by reading it from the main repo's current branch.
   * This ensures worktree operations are always relative to the repo root's current branch.
   * @private
   */
  private async inferBaseBranch(git: SimpleGit): Promise<string> {
    // Get the current branch - this is the source of truth
    return this.getCurrentBranch(git);
  }

  /**
   * Validate file path to prevent path traversal and command injection
   * @private
   */
  private validateFilePath(filePath: string): void {
    // Check for null bytes (command injection)
    if (filePath.includes('\0')) {
      throw new Error('Invalid file path: contains null bytes');
    }

    // Check for path traversal attempts
    const normalized = path.normalize(filePath);
    if (normalized.startsWith('..') || normalized.includes('/../')) {
      throw new Error('Invalid file path: path traversal detected');
    }

    // Check for absolute paths (should be relative)
    if (path.isAbsolute(filePath)) {
      throw new Error('Invalid file path: must be relative');
    }
  }

  /**
   * Check the git state of a repository to detect if it's in the middle of a merge, rebase, or other operation
   *
   * @param repoPath - Path to the git repository
   * @returns Git state information
   */
  async checkGitState(repoPath: string): Promise<GitState> {
    if (!repoPath) {
      throw new Error('repoPath is required');
    }

    // logger.info('Checking git state', { repoPath });

    const gitDir = path.join(repoPath, '.git');
    const git: SimpleGit = gitFor(repoPath);

    try {
      const status = await git.status();

      // Check for various git states by looking for specific files in .git directory
      const inMerge = fs.existsSync(path.join(gitDir, 'MERGE_HEAD'));
      // Note: REBASE_HEAD alone is NOT sufficient - it can be a stale leftover.
      // Git tracks active rebases via rebase-merge/ or rebase-apply/ directories.
      const inRebase = fs.existsSync(path.join(gitDir, 'rebase-merge')) ||
                       fs.existsSync(path.join(gitDir, 'rebase-apply'));
      const inCherryPick = fs.existsSync(path.join(gitDir, 'CHERRY_PICK_HEAD'));
      const inRevert = fs.existsSync(path.join(gitDir, 'REVERT_HEAD'));

      // isClean means no in-progress operations (not about uncommitted files)
      const isClean = !inMerge && !inRebase && !inCherryPick && !inRevert;
      const conflictedFiles = status.conflicted || [];

      const state: GitState = {
        isClean,
        inMerge,
        inRebase,
        inCherryPick,
        inRevert,
        conflictedFiles,
      };

      // logger.info('Git state check complete', { state });
      return state;
    } catch (error) {
      logger.error('Failed to check git state', { error, repoPath });
      throw new Error(`Failed to check git state: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Check if stashing would succeed or fail due to conflicts
   * Returns an array of files that would cause stash to fail
   *
   * IMPORTANT: Git stashes are stored in .git/refs/stash and are SHARED across all worktrees.
   * This means:
   * 1. A stash created in one worktree is visible in all worktrees
   * 2. Stash operations in different worktrees can interfere with each other
   * 3. Always check for stash conflicts before attempting to stash
   * 4. Be careful when popping stashes - verify you're in the correct worktree
   *
   * The stash stores the branch name with each stash entry, which helps track which
   * worktree a stash came from, but concurrent stash operations across worktrees
   * should be avoided.
   *
   * @param repoPath - Path to the git repository
   * @returns Array of problematic files, or empty array if stash would succeed
   */
  async checkStashConflicts(repoPath: string): Promise<string[]> {
    if (!repoPath) {
      throw new Error('repoPath is required');
    }

    logger.info('Checking for potential stash conflicts', { repoPath });

    const git: SimpleGit = gitFor(repoPath);

    try {
      // Get status to check for conflicted files
      const status = await git.status();

      // If there are conflicted files (needs merge), stash will fail
      if (status.conflicted && status.conflicted.length > 0) {
        logger.warn('Stash would fail due to conflicted files', { conflictedFiles: status.conflicted });
        return status.conflicted;
      }

      return [];
    } catch (error) {
      logger.error('Failed to check stash conflicts', { error, repoPath });
      throw new Error(`Failed to check stash conflicts: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Safely pop a stash, cleaning up conflict markers if the pop fails.
   *
   * When git stash pop encounters conflicts, it leaves conflict markers
   * (<<<<<<< Updated upstream / ======= / >>>>>>> Stashed changes) in files
   * but does NOT consume the stash. This method detects that case and
   * restores the working directory to a clean state so the user doesn't
   * end up with unexpected conflict markers in their files.
   */
  private async safeStashPop(git: SimpleGit, context: string): Promise<void> {
    try {
      logger.info(`Restoring stashed changes after ${context}`);
      await git.stash(['pop']);
    } catch (popError) {
      logger.error(`Stash pop failed after ${context}, cleaning up conflict markers`, { popError });
      // git stash pop with conflicts leaves markers in files but doesn't consume the stash.
      // Clean up the working directory to remove conflict markers, restoring pre-operation state.
      // The stash remains on the stack so nothing is lost.
      try {
        await git.checkout(['.']);
        logger.info('Cleaned up conflict markers from failed stash pop. Stash is preserved on stack.');
      } catch (cleanupError) {
        logger.error('Failed to clean up conflict markers after failed stash pop', { cleanupError });
      }
    }
  }

  /**
   * Get diff for a specific file in a worktree
   *
   * @param worktreePath - Path to the worktree
   * @param filePath - Relative path to the file
   * @returns File diff result with old and new content
   */
  async getFileDiff(worktreePath: string, filePath: string, baseBranchOverride?: string): Promise<FileDiffResult> {
    if (!worktreePath) {
      throw new Error('worktreePath is required');
    }
    if (!filePath) {
      throw new Error('filePath is required');
    }

    // Validate file path for security
    this.validateFilePath(filePath);

    logger.info('Getting file diff', { worktreePath, filePath, baseBranchOverride });

    const git: SimpleGit = gitFor(worktreePath);

    try {
      // Use provided base branch (from database) or fall back to inferring
      const baseBranch = baseBranchOverride || await this.inferBaseBranch(git);

      // Get old content from base branch
      let oldContent = '';
      let status: 'added' | 'modified' | 'deleted' = 'modified';

      try {
        oldContent = await git.show([`${baseBranch}:${filePath}`]);
      } catch {
        // File doesn't exist in base branch - it's a new file
        status = 'added';
      }

      // Get new content from current working tree
      let newContent = '';
      const absolutePath = path.join(worktreePath, filePath);
      try {
        if (fs.existsSync(absolutePath)) {
          newContent = fs.readFileSync(absolutePath, 'utf-8');
        } else {
          // File was deleted
          status = 'deleted';
        }
      } catch {
        status = 'deleted';
      }

      // Get the diff - use most efficient approach based on status
      let diff = '';

      // Try diff between base branch and HEAD (committed changes)
      try {
        diff = await git.diff([`${baseBranch}...HEAD`, '--', filePath]);
        if (diff.trim()) {
          // Found committed diff, return early
          return {
            filePath,
            diff,
            oldContent,
            newContent,
            status,
          };
        }
      } catch {
        // Ignore error, try next approach
      }

      // Check for uncommitted changes (working directory)
      try {
        diff = await git.diff(['--', filePath]);
        if (diff.trim()) {
          // Found working directory diff, return early
          return {
            filePath,
            diff,
            oldContent,
            newContent,
            status,
          };
        }
      } catch {
        // Ignore error
      }

      // Check staged changes
      try {
        diff = await git.diff(['--cached', '--', filePath]);
        if (diff.trim()) {
          // Found staged diff, return early
          return {
            filePath,
            diff,
            oldContent,
            newContent,
            status,
          };
        }
      } catch {
        // Ignore error
      }

      // If still no diff but file is new (untracked), generate a simple diff
      if (status === 'added' && newContent) {
        const lines = newContent.split('\n');
        diff = `diff --git a/${filePath} b/${filePath}
new file mode 100644
--- /dev/null
+++ b/${filePath}
@@ -0,0 +1,${lines.length} @@
${lines.map(line => '+' + line).join('\n')}`;

        return {
          filePath,
          diff,
          oldContent,
          newContent,
          status,
        };
      }

      // If file is deleted, generate deletion diff
      if (status === 'deleted' && oldContent) {
        const lines = oldContent.split('\n');
        diff = `diff --git a/${filePath} b/${filePath}
deleted file mode 100644
--- a/${filePath}
+++ /dev/null
@@ -1,${lines.length} +0,0 @@
${lines.map(line => '-' + line).join('\n')}`;

        return {
          filePath,
          diff,
          oldContent,
          newContent,
          status,
        };
      }

      // If we have both old and new content but still no diff, generate one
      if (oldContent !== newContent) {
        // Use git diff to generate the diff between old and new content
        try {
          diff = await git.diff([`${baseBranch}`, '--', filePath]);
          if (diff.trim()) {
            return {
              filePath,
              diff,
              oldContent,
              newContent,
              status,
            };
          }
        } catch {
          // Log warning and fall back to manual diff generation
          logger.warn('Git diff failed, generating manual diff', { filePath });

          // Generate a simple unified diff manually
          // Note: This is a crude fallback and may not be accurate for all cases
          const oldLines = oldContent.split('\n');
          const newLines = newContent.split('\n');
          diff = `diff --git a/${filePath} b/${filePath}
--- a/${filePath}
+++ b/${filePath}
@@ -1,${oldLines.length} +1,${newLines.length} @@
${oldLines.map(line => '-' + line).join('\n')}
${newLines.map(line => '+' + line).join('\n')}`;
        }
      }

      return {
        filePath,
        diff,
        oldContent,
        newContent,
        status,
      };
    } catch (error) {
      logger.error('Failed to get file diff', { error, worktreePath, filePath });
      throw new Error(`Failed to get file diff: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Get commits in the worktree branch that are not in the base branch
   *
   * @param worktreePath - Path to the worktree
   * @returns Array of commit information
   */
  async getWorktreeCommits(worktreePath: string, baseBranchOverride?: string): Promise<CommitInfo[]> {
    if (!worktreePath) {
      throw new Error('worktreePath is required');
    }

    // logger.info('Getting worktree commits', { worktreePath, baseBranchOverride });

    const git: SimpleGit = gitFor(worktreePath);

    try {
      // Get current branch and base branch
      const currentBranch = (await git.revparse(['--abbrev-ref', 'HEAD'])).trim();
      // Use provided base branch (from database) or fall back to inferring
      const baseBranch = baseBranchOverride || await this.inferBaseBranch(git);

      // Get commits with file information in a single command
      // Format: hash, short hash, subject, author, date, then files separated by NUL
      // Use %x00 (NUL) as delimiter to handle special characters in messages
      const logOutput = await git.raw([
        'log',
        `${baseBranch}..${currentBranch}`,
        '--name-only',
        '--format=%H%x00%h%x00%s%x00%an%x00%aI%x00',
      ]);

      const commits: CommitInfo[] = [];

      if (logOutput.trim()) {
        // Each commit's format line ends with NUL (%x00), so we can split by the NUL-newline pattern
        // The format is: hash\0shorthash\0message\0author\0date\0\nfile1\nfile2\n\nhash2\0...
        // But commits without files won't have the double newline separator
        // Instead, parse by looking for lines that contain NUL characters (metadata lines)
        const allLines = logOutput.trim().split('\n');

        let currentCommit: { parts: string[]; files: string[] } | null = null;

        for (const line of allLines) {
          if (line.includes('\x00')) {
            // This is a metadata line - save previous commit and start new one
            if (currentCommit) {
              const [hash, shortHash, message, author, dateStr] = currentCommit.parts;
              if (hash) {
                let date: Date;
                if (dateStr && dateStr.trim()) {
                  date = new Date(dateStr);
                  if (isNaN(date.getTime())) {
                    logger.warn('Invalid date string from git log, using current date', { dateStr, hash });
                    date = new Date();
                  }
                } else {
                  logger.warn('Missing date string from git log, using current date', { hash, partsCount: currentCommit.parts.length });
                  date = new Date();
                }
                commits.push({
                  hash,
                  shortHash,
                  message,
                  author,
                  date,
                  files: currentCommit.files,
                });
              }
            }
            // Start new commit
            currentCommit = {
              parts: line.split('\x00'),
              files: [],
            };
          } else if (line.trim() && currentCommit) {
            // This is a file line
            currentCommit.files.push(line);
          }
        }

        // Don't forget the last commit
        if (currentCommit) {
          const [hash, shortHash, message, author, dateStr] = currentCommit.parts;
          if (hash) {
            let date: Date;
            if (dateStr && dateStr.trim()) {
              date = new Date(dateStr);
              if (isNaN(date.getTime())) {
                logger.warn('Invalid date string from git log, using current date', { dateStr, hash });
                date = new Date();
              }
            } else {
              logger.warn('Missing date string from git log, using current date', { hash, partsCount: currentCommit.parts.length });
              date = new Date();
            }
            commits.push({
              hash,
              shortHash,
              message,
              author,
              date,
              files: currentCommit.files,
            });
          }
        }
      }

      // Use git cherry to identify commits that have equivalents on the base branch
      // These commits will be skipped during rebase
      if (commits.length > 0) {
        try {
          const cherryResult = await git.raw(['cherry', baseBranch, currentBranch]);
          // Build a set of hashes that have equivalents (lines starting with '-')
          const equivalentHashes = new Set<string>();
          for (const line of cherryResult.split('\n')) {
            if (line.startsWith('-')) {
              // Format is "- <hash>", extract the hash
              const hash = line.substring(2).trim();
              equivalentHashes.add(hash);
            }
          }

          // Mark commits that have equivalents
          if (equivalentHashes.size > 0) {
            for (const commit of commits) {
              if (equivalentHashes.has(commit.hash)) {
                commit.hasEquivalentOnBase = true;
              }
            }
            logger.info('Marked equivalent commits', { equivalentCount: equivalentHashes.size, totalCommits: commits.length });
          }
        } catch (cherryError) {
          // git cherry can fail in some edge cases, just skip marking
          logger.warn('Failed to check for equivalent commits with git cherry', { cherryError });
        }
      }

      // logger.info('Found worktree commits', { count: commits.length });
      return commits;
    } catch (error) {
      logger.error('Failed to get worktree commits', { error, worktreePath });
      throw new Error(`Failed to get worktree commits: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Commit changes in the worktree
   *
   * @param worktreePath - Path to the worktree
   * @param message - Commit message
   * @param files - Optional array of specific files to commit (commits all changes if not specified)
   * @param sessionId - Optional AI session that produced the commit; recorded in
   *   the session_commits ledger so the Git Log panel can attribute it
   * @returns Commit information
   */
  async commitChanges(
    worktreePath: string,
    message: string,
    files?: string[],
    sessionId?: string
  ): Promise<CommitInfo> {
    if (!worktreePath) {
      throw new Error('worktreePath is required');
    }
    if (!message) {
      throw new Error('message is required');
    }

    // Use centralized lock to prevent concurrent commit/staging operations
    const commit = await gitOperationLock.withLock(worktreePath, 'commitChanges', () =>
      recordGitActivity(
        getGitOperationLogService(),
        worktreePath,
        ['commit', '-m', message],
        () => this.commitChangesImpl(worktreePath, message, files),
        (result) => `[${result.hash.slice(0, 7)}] ${result.message}`,
      )
    );

    if (sessionId && commit.hash) {
      void SessionCommitService.getInstance().recordCommit({
        commitSha: commit.hash,
        sessionId,
        workspaceId: worktreePath,
        committedAt: commit.date,
      });
    }

    return commit;
  }

  /**
   * Internal implementation of commitChanges (called within lock)
   */
  private async commitChangesImpl(worktreePath: string, message: string, files?: string[]): Promise<CommitInfo> {
    logger.info('Committing changes', { worktreePath, message, fileCount: files?.length });

    const git: SimpleGit = simpleGitWithHookEnv(worktreePath);

    try {
      // CRITICAL: Check git state before committing
      const gitState = await this.checkGitState(worktreePath);

      if (!gitState.isClean) {
        const issues = [];
        if (gitState.inMerge) issues.push('in the middle of a merge');
        if (gitState.inRebase) issues.push('in the middle of a rebase');
        if (gitState.inCherryPick) issues.push('in the middle of a cherry-pick');
        if (gitState.inRevert) issues.push('in the middle of a revert');

        logger.error('Cannot commit: repository is in a bad state', { gitState });
        throw new Error(`Cannot commit: repository is ${issues.join(', ')}. Please resolve the existing operation first.`);
      }
      // Stage files
      if (files && files.length > 0) {
        // First unstage everything to ensure we only commit the specified files
        await git.reset();
        // Then stage only the specified files
        await git.add(files);
      } else {
        // Stage all changes
        await git.add('-A');
      }

      // Check if there are staged changes
      const status = await git.status();
      if (status.staged.length === 0) {
        throw new Error('No changes to commit');
      }

      // Commit
      const commitResult = await git.commit(message);

      if (!commitResult.commit) {
        throw new Error('Commit failed - no commit hash returned');
      }

      // Get commit details
      const logResult = await git.log(['-1', commitResult.commit]);
      const commit = logResult.latest;

      if (!commit) {
        throw new Error('Failed to get commit details');
      }

      // Get files in commit
      const filesOutput = await git.raw(['show', '--name-only', '--format=', commit.hash]);
      const committedFiles = filesOutput.trim().split('\n').filter(Boolean);

      logger.info('Changes committed successfully', { hash: commit.hash });

      return {
        hash: commit.hash,
        shortHash: commit.hash.substring(0, 7),
        message: commit.message,
        author: commit.author_name,
        date: new Date(commit.date),
        files: committedFiles,
      };
    } catch (error) {
      logger.error('Failed to commit changes', { error, worktreePath });
      throw new Error(`Failed to commit changes: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Merge worktree branch into the base branch
   *
   * @param worktreePath - Path to the worktree
   * @param mainRepoPath - Path to the main repository
   * @returns Merge result
   */
  async mergeToMain(worktreePath: string, mainRepoPath: string): Promise<MergeResult> {
    if (!worktreePath) {
      throw new Error('worktreePath is required');
    }
    if (!mainRepoPath) {
      throw new Error('mainRepoPath is required');
    }

    // Use centralized lock to prevent concurrent merge/rebase/squash operations
    return gitOperationLock.withLock(mainRepoPath, 'mergeToMain', () =>
      recordGitActivity(
        getGitOperationLogService(),
        mainRepoPath,
        ['merge', worktreePath],
        () => this.mergeToMainImpl(worktreePath, mainRepoPath),
        (result) => result.message,
      )
    );
  }

  /**
   * Internal implementation of mergeToMain (called within lock)
   */
  private async mergeToMainImpl(worktreePath: string, mainRepoPath: string): Promise<MergeResult> {
    logger.info('Merging worktree to main', { worktreePath, mainRepoPath });

    const worktreeGit: SimpleGit = simpleGitWithHookEnv(worktreePath);
    const mainGit: SimpleGit = simpleGitWithHookEnv(mainRepoPath);

    try {
      // CRITICAL: Check git state before any operations
      const worktreeGitState = await this.checkGitState(worktreePath);

      if (!worktreeGitState.isClean) {
        const issues = [];
        if (worktreeGitState.inMerge) issues.push('in the middle of a merge');
        if (worktreeGitState.inRebase) issues.push('in the middle of a rebase');
        if (worktreeGitState.inCherryPick) issues.push('in the middle of a cherry-pick');
        if (worktreeGitState.inRevert) issues.push('in the middle of a revert');

        logger.error('Cannot merge: worktree is in a bad state', { worktreeGitState });
        return {
          success: false,
          message: `Cannot merge: worktree is ${issues.join(', ')}. Please resolve the existing operation first.`,
          conflictedFiles: worktreeGitState.conflictedFiles,
        };
      }

      const mainGitState = await this.checkGitState(mainRepoPath);

      if (!mainGitState.isClean) {
        const issues = [];
        if (mainGitState.inMerge) issues.push('in the middle of a merge');
        if (mainGitState.inRebase) issues.push('in the middle of a rebase');
        if (mainGitState.inCherryPick) issues.push('in the middle of a cherry-pick');
        if (mainGitState.inRevert) issues.push('in the middle of a revert');

        logger.error('Cannot merge: main repository is in a bad state', { mainGitState });
        return {
          success: false,
          message: `Cannot merge: main repository is ${issues.join(', ')}. Please resolve the existing operation first.`,
          conflictedFiles: mainGitState.conflictedFiles,
        };
      }

      // Note: We allow merging even if the worktree has uncommitted changes.
      // The merge happens in the main repo (checking out base branch and merging the worktree branch),
      // so the worktree's uncommitted changes are completely unaffected.
      // We capture the worktree status before merging and verify it's preserved after.
      const worktreeStatusBefore = await worktreeGit.status();
      const worktreeUncommittedCountBefore = worktreeStatusBefore.files.length;

      // Check for uncommitted changes in main repo
      const statusStartTime = Date.now();
      const mainStatus = await mainGit.status();
      const statusDuration = Date.now() - statusStartTime;
      logger.info('Main repo status check complete', { statusDuration, isClean: mainStatus.isClean(), fileCount: mainStatus.files.length });

      // Get worktree branch name and base branch early (need for conflict detection)
      const worktreeBranch = await worktreeGit.revparse(['--abbrev-ref', 'HEAD']);
      const baseBranch = await this.inferBaseBranch(mainGit);

      // Track whether we stashed changes
      let didStash = false;
      let stashMessage = '';

      // CRITICAL: Check if any uncommitted files would be affected by the merge
      // If a file has uncommitted changes AND the worktree branch modifies it, always ask Claude
      if (!mainStatus.isClean()) {
        // Get list of files modified in main (uncommitted)
        const uncommittedFiles = mainStatus.files
          .filter(f => f.working_dir !== ' ' && f.working_dir !== '?') // Modified or new, not untracked
          .map(f => f.path);

        if (uncommittedFiles.length > 0) {
          logger.info('Found uncommitted changes in main', { uncommittedFiles });

          // Get list of files changed in worktree branch compared to base
          try {
            const worktreeDiff = await mainGit.diff([baseBranch, worktreeBranch, '--name-only']);
            const worktreeChangedFiles = worktreeDiff.split('\n').filter(f => f.trim().length > 0);

            logger.info('Files changed in worktree branch', { worktreeChangedFiles });

            // Check if any uncommitted files are also changed in worktree
            const overlappingFiles = uncommittedFiles.filter(f => worktreeChangedFiles.includes(f));

            if (overlappingFiles.length > 0) {
              // Same file(s) modified in both places - always ask Claude to handle it
              logger.warn('Files modified in both main (uncommitted) and worktree (committed)', { overlappingFiles });
              return {
                success: false,
                message: 'merge-conflict-detected',
                conflictedFiles: overlappingFiles,
              };
            }
          } catch (diffError) {
            logger.error('Failed to check worktree changes', { diffError });
            // Fall through to stash and merge
          }
        }

        // No overlapping files - safe to auto-stash
        // Only stash if there are MODIFIED/STAGED files (not just untracked files)
        const hasModifiedFiles = mainStatus.files.some(f => f.working_dir !== '?' && f.working_dir !== '!');

        if (hasModifiedFiles) {
          // CRITICAL: Check if stash will succeed before attempting
          const stashConflicts = await this.checkStashConflicts(mainRepoPath);

          if (stashConflicts.length > 0) {
            logger.error('Cannot stash: files have merge conflicts', { conflictedFiles: stashConflicts });
            return {
              success: false,
              message: 'Cannot merge: uncommitted changes in main repository have merge conflicts. Please use AI to resolve the conflicts first, or commit/discard the changes.',
              conflictedFiles: stashConflicts,
            };
          }

          // Check for existing stashes that might interfere
          const stashListBefore = await mainGit.stash(['list']);
          const stashCountBefore = stashListBefore ? stashListBefore.split('\n').filter(s => s.trim()).length : 0;

          if (stashCountBefore > 0) {
            logger.warn('Existing stashes detected in main repo - these could interfere with auto-stash', { stashCountBefore });
          }

          logger.info('Auto-stashing uncommitted changes in main repository', {
            fileCount: mainStatus.files.filter(f => f.working_dir !== '?' && f.working_dir !== '!').length,
            existingStashes: stashCountBefore,
          });
          const stashStartTime = Date.now();

          // Create a unique stash message to verify we pop the right one
          stashMessage = `Auto-stash before merge ${Date.now()}`;

          try {
            // Don't use -u flag to avoid stashing large untracked files (performance issue)
            await mainGit.stash(['push', '-m', stashMessage]);

            // CRITICAL: Verify the stash was actually created
            const stashListAfter = await mainGit.stash(['list']);
            const stashCountAfter = stashListAfter ? stashListAfter.split('\n').filter(s => s.trim()).length : 0;

            if (stashCountAfter > stashCountBefore) {
              // Verify the top stash has our message
              const topStash = stashListAfter.split('\n')[0];
              if (topStash && topStash.includes(stashMessage)) {
                didStash = true;
                const stashDuration = Date.now() - stashStartTime;
                logger.info('Auto-stash successful', { stashDuration, stashMessage });
              } else {
                logger.error('Stash created but with wrong message', { topStash, expectedMessage: stashMessage });
                return {
                  success: false,
                  message: 'Internal error: stash created with wrong message. Please contact support.',
                };
              }
            } else {
              logger.warn('git stash succeeded but no stash was created - working directory might be clean');
              didStash = false;
            }
          } catch (stashError) {
            logger.error('Failed to auto-stash changes', { stashError });

            // Check if this is a merge conflict preventing stash
            const errorMessage = stashError instanceof Error ? stashError.message : String(stashError);
            if (errorMessage.includes('needs merge') || errorMessage.includes('needs update')) {
              // There are merge conflicts in the main repository
              const conflictedFiles = mainStatus.conflicted || [];

              // Return a special error that the IPC handler can detect
              return {
                success: false,
                message: 'merge-conflict-in-main',
                conflictedFiles,
              };
            }

            return {
              success: false,
              message: 'Cannot merge: uncommitted changes in main repository and auto-stash failed. Please commit or stash changes manually.',
            };
          }
        }
      }

      logger.info('Merge details', { worktreeBranch, baseBranch });

      // Switch to base branch in main repo
      const checkoutStartTime = Date.now();
      await mainGit.checkout(baseBranch);
      const checkoutDuration = Date.now() - checkoutStartTime;
      logger.info('Checkout complete', { checkoutDuration, baseBranch });

      // Attempt merge (no remote operations - purely local)
      // Allow fast-forward when possible to keep history clean
      // If base branch has diverged, a merge commit will be created automatically
      try {
        const mergeStartTime = Date.now();
        await mainGit.merge([worktreeBranch]);
        const mergeDuration = Date.now() - mergeStartTime;

        logger.info('Merge completed successfully', { mergeDuration });

        // CRITICAL: Verify git state after merge
        const postMergeState = await this.checkGitState(mainRepoPath);

        if (!postMergeState.isClean) {
          const issues = [];
          if (postMergeState.inMerge) issues.push('in the middle of a merge');
          if (postMergeState.inRebase) issues.push('in the middle of a rebase');
          if (postMergeState.inCherryPick) issues.push('in the middle of a cherry-pick');
          if (postMergeState.inRevert) issues.push('in the middle of a revert');

          logger.error('Merge completed but repository is in a bad state', { postMergeState });

          // Try to restore stash if needed
          if (didStash) {
            await this.safeStashPop(mainGit, 'detecting bad merge state');
          }

          return {
            success: false,
            message: `Merge completed but repository is ${issues.join(', ')}. Please resolve the issue manually.`,
            conflictedFiles: postMergeState.conflictedFiles,
          };
        }

        // Pop the stash if we auto-stashed
        if (didStash) {
          try {
            // CRITICAL: Verify the top stash is ours before popping
            const stashListBeforePop = await mainGit.stash(['list']);
            const topStash = stashListBeforePop ? stashListBeforePop.split('\n')[0] : '';

            if (!topStash || !topStash.includes(stashMessage)) {
              logger.error('Top stash is not ours - refusing to pop', {
                topStash,
                expectedMessage: stashMessage,
              });
              return {
                success: true,
                message: `Successfully merged ${worktreeBranch} into ${baseBranch}. Warning: Stash stack was corrupted - your changes are in stash. Use 'git stash list' to find them.`,
                stashWarning: true,
              };
            }

            const popStartTime = Date.now();
            await mainGit.stash(['pop']);
            const popDuration = Date.now() - popStartTime;
            logger.info('Auto-stash popped successfully', { popDuration });

            // CRITICAL: Check git state after stash pop to detect conflicts
            const postStashState = await this.checkGitState(mainRepoPath);
            const postStashStatus = await mainGit.status();

            // Check if stash pop created conflicts
            if (!postStashState.isClean || postStashStatus.conflicted.length > 0) {
              logger.error('Stash pop created conflicts', {
                postStashState,
                conflictedFiles: postStashStatus.conflicted,
              });

              return {
                success: false,
                message: `Merge succeeded, but restoring your uncommitted changes created conflicts. Please resolve the conflicts in the uncommitted changes.`,
                conflictedFiles: postStashStatus.conflicted,
              };
            }
          } catch (popError) {
            logger.warn('Failed to pop stash after merge', { popError });
            return {
              success: true,
              message: `Successfully merged ${worktreeBranch} into ${baseBranch}. Warning: Auto-stashed changes could not be restored automatically. Use 'git stash pop' to restore them.`,
              stashWarning: true, // Flag for UI to show prominent alert
            };
          }
          // Verify worktree uncommitted changes are preserved
          const worktreeStatusAfterStash = await worktreeGit.status();
          if (worktreeStatusAfterStash.files.length !== worktreeUncommittedCountBefore) {
            logger.error('Worktree uncommitted changes were unexpectedly modified after merge', {
              before: worktreeUncommittedCountBefore,
              after: worktreeStatusAfterStash.files.length,
            });
            return {
              success: false,
              message: 'Internal error: worktree uncommitted changes were modified during merge. Please check your worktree status.',
            };
          }

          return {
            success: true,
            message: `Successfully merged ${worktreeBranch} into ${baseBranch}. Auto-stashed changes have been restored.`,
          };
        }

        // Verify worktree uncommitted changes are preserved
        const worktreeStatusAfter = await worktreeGit.status();
        if (worktreeStatusAfter.files.length !== worktreeUncommittedCountBefore) {
          logger.error('Worktree uncommitted changes were unexpectedly modified after merge', {
            before: worktreeUncommittedCountBefore,
            after: worktreeStatusAfter.files.length,
          });
          return {
            success: false,
            message: 'Internal error: worktree uncommitted changes were modified during merge. Please check your worktree status.',
          };
        }

        return {
          success: true,
          message: `Successfully merged ${worktreeBranch} into ${baseBranch}`,
        };
      } catch (mergeError) {
        // Check for merge conflicts
        const status = await mainGit.status();
        if (status.conflicted.length > 0) {
          // Abort the merge first, before restoring stash
          await mainGit.merge(['--abort']);

          // If merge failed and we stashed, try to restore the stash AFTER abort
          if (didStash) {
            await this.safeStashPop(mainGit, 'merge abort');
          }

          return {
            success: false,
            message: 'Merge conflicts detected. Please resolve conflicts manually.',
            conflictedFiles: status.conflicted,
          };
        }

        // Non-conflict merge error - restore stash before throwing
        if (didStash) {
          await this.safeStashPop(mainGit, 'non-conflict merge failure');
        }

        throw mergeError;
      }
    } catch (error) {
      logger.error('Failed to merge to main', { error, worktreePath });
      throw new Error(`Failed to merge to main: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Check for potential rebase conflicts before attempting a rebase
   * Uses git merge-tree to simulate the rebase without modifying the repository
   *
   * @param worktreePath - Path to the worktree
   * @param baseBranch - The base branch to check conflicts against
   * @returns Conflict information including files and commits
   */
  private async checkForRebaseConflicts(
    worktreePath: string,
    baseBranch: string
  ): Promise<{
    hasConflicts: boolean;
    conflictingFiles?: string[];
    conflictingCommits?: { ours: string[]; theirs: string[] };
  }> {
    const git: SimpleGit = gitFor(worktreePath);

    try {
      // Get the current branch
      const currentBranch = (await git.revparse(['--abbrev-ref', 'HEAD'])).trim();

      // Use git cherry to find commits that are truly unique (will actually be replayed)
      // Commits with equivalent content on base branch will be skipped during rebase
      const cherryResult = await git.raw(['cherry', baseBranch, currentBranch]);
      const uniqueCommitHashes: string[] = [];
      for (const line of cherryResult.split('\n')) {
        if (line.startsWith('+')) {
          // Format is "+ <hash>", extract the hash
          uniqueCommitHashes.push(line.substring(2).trim());
        }
      }

      // If no unique commits, no conflicts possible - rebase will be a no-op
      if (uniqueCommitHashes.length === 0) {
        logger.info('No unique commits to rebase, skipping conflict check');
        return { hasConflicts: false };
      }

      // Get files modified by unique commits only, tracking which commits touch which files
      const ourFiles = new Set<string>();
      const commitToFiles = new Map<string, Set<string>>(); // hash -> files
      const fileToCommits = new Map<string, Set<string>>(); // file -> hashes

      for (const hash of uniqueCommitHashes) {
        const filesInCommit = (await git.raw(['diff-tree', '--no-commit-id', '--name-only', '-r', hash])).split('\n').filter(f => f.trim());
        commitToFiles.set(hash, new Set(filesInCommit));
        for (const file of filesInCommit) {
          ourFiles.add(file);
          if (!fileToCommits.has(file)) {
            fileToCommits.set(file, new Set());
          }
          fileToCommits.get(file)!.add(hash);
        }
      }

      if (ourFiles.size === 0) {
        return { hasConflicts: false };
      }

      // Find the merge base for comparing what's on the base branch
      const mergeBase = (await git.raw(['merge-base', baseBranch, currentBranch])).trim();

      // Get files modified on the base branch since merge base
      const theirFiles = (await git.diff([`${mergeBase}...${baseBranch}`, '--name-only'])).split('\n').filter(f => f.trim());

      // Find intersecting files (potential conflicts)
      const conflictingFiles = [...ourFiles].filter(f => theirFiles.includes(f));

      if (conflictingFiles.length === 0) {
        return { hasConflicts: false };
      }

      // File-level conflict detection: if ANY file was modified on both branches,
      // treat it as a conflict. This is conservative but safe — the user can delegate
      // to AI to resolve the rebase if needed.
      const conflictingCommitHashes = new Set<string>();
      for (const file of conflictingFiles) {
        const commits = fileToCommits.get(file);
        if (commits) {
          for (const hash of commits) {
            conflictingCommitHashes.add(hash);
          }
        }
      }

      // Batch fetch all commit messages in a single git command to avoid N+1 performance issue
      const hashArray = Array.from(conflictingCommitHashes);
      let ourCommitMessages: string[] = [];
      if (hashArray.length > 0) {
        const messagesOutput = await git.raw(['log', '--format=%s', '--no-walk', ...hashArray]);
        ourCommitMessages = messagesOutput.trim().split('\n').filter(Boolean);
      }

      // Get their commits that touch conflicting files
      const theirConflictingCommitMessages: string[] = [];
      for (const file of conflictingFiles) {
        const theirCommitsForFile = await git.log({ from: mergeBase, to: baseBranch, file });
        for (const commit of theirCommitsForFile.all) {
          if (!theirConflictingCommitMessages.includes(commit.message)) {
            theirConflictingCommitMessages.push(commit.message);
          }
        }
      }

      logger.info('Rebase blocked due to file-level overlap', {
        conflictingFiles,
        ourConflictingCommitCount: ourCommitMessages.length,
        theirConflictingCommitCount: theirConflictingCommitMessages.length,
      });

      return {
        hasConflicts: true,
        conflictingFiles,
        conflictingCommits: {
          ours: ourCommitMessages,
          theirs: theirConflictingCommitMessages,
        },
      };
    } catch (error) {
      logger.error('Failed to check for rebase conflicts', { error, worktreePath, baseBranch });
      // On error, assume no conflicts to allow the rebase to proceed (it will handle conflicts itself)
      return { hasConflicts: false };
    }
  }

  /**
   * Rebase the worktree branch onto the latest base branch
   * This brings in any new commits from the base branch into the worktree
   *
   * @param worktreePath - Path to the worktree
   * @param baseBranch - The base branch to rebase onto (from database)
   * @returns Rebase result
   */
  async rebaseFromBase(
    worktreePath: string,
    baseBranch: string
  ): Promise<{
    success: boolean;
    message?: string;
    conflictedFiles?: string[];
    conflictingCommits?: { ours: string[]; theirs: string[] };
    untrackedFiles?: string[];
    stashWarning?: boolean;
  }> {
    validateGitCwd(worktreePath, 'worktreePath');
    validateGitOperand(baseBranch, 'baseBranch');

    // Use lock to prevent concurrent merge/rebase/squash operations
    return gitOperationLock.withLock(worktreePath, 'rebaseFromBase', () =>
      recordGitActivity(
        getGitOperationLogService(),
        worktreePath,
        ['rebase', baseBranch],
        () => this.rebaseFromBaseImpl(worktreePath, baseBranch),
        (result) => result.message,
      )
    );
  }

  /**
   * Internal implementation of rebaseFromBase (called within lock)
   */
  private async rebaseFromBaseImpl(
    worktreePath: string,
    baseBranch: string
  ): Promise<{
    success: boolean;
    message?: string;
    conflictedFiles?: string[];
    conflictingCommits?: { ours: string[]; theirs: string[] };
    untrackedFiles?: string[];
    stashWarning?: boolean;
  }> {
    logger.info('Rebasing worktree from base branch', { worktreePath, baseBranch });

    const git: SimpleGit = simpleGitWithHookEnv(worktreePath);

    try {
      // CRITICAL: Check git state before any operations
      const gitState = await this.checkGitState(worktreePath);

      if (!gitState.isClean) {
        const issues = [];
        if (gitState.inMerge) issues.push('in the middle of a merge');
        if (gitState.inRebase) issues.push('in the middle of a rebase');
        if (gitState.inCherryPick) issues.push('in the middle of a cherry-pick');
        if (gitState.inRevert) issues.push('in the middle of a revert');

        logger.error('Cannot rebase: repository is in a bad state', { gitState });
        return {
          success: false,
          message: `Cannot rebase: repository is ${issues.join(', ')}. Please resolve the existing operation first.`,
          conflictedFiles: gitState.conflictedFiles,
        };
      }

      const currentBranch = (await git.revparse(['--abbrev-ref', 'HEAD'])).trim();
      logger.info('Rebase details', { currentBranch, baseBranch });

      // Pre-flight check for conflicts (Crystal pattern)
      const conflictCheck = await this.checkForRebaseConflicts(worktreePath, baseBranch);

      if (conflictCheck.hasConflicts) {
        logger.warn('Rebase would result in conflicts, aborting before attempting', {
          conflictingFiles: conflictCheck.conflictingFiles,
        });

        return {
          success: false,
          message: 'rebase-conflicts-detected',
          conflictedFiles: conflictCheck.conflictingFiles,
          conflictingCommits: conflictCheck.conflictingCommits,
        };
      }

      // Check for uncommitted changes and auto-stash if needed
      const status = await git.status();
      let didStash = false;
      let stashMessage = '';

      // Only stash if there are MODIFIED/STAGED files (not just untracked files)
      // Untracked files don't need to be stashed and can cause issues
      const hasModifiedFiles = status.files.some(f => f.working_dir !== '?' && f.working_dir !== '!');

      if (hasModifiedFiles) {
        // CRITICAL: Check if stash will succeed before attempting
        const stashConflicts = await this.checkStashConflicts(worktreePath);

        if (stashConflicts.length > 0) {
          logger.error('Cannot stash: files have merge conflicts', { conflictedFiles: stashConflicts });
          return {
            success: false,
            message: 'Cannot rebase: uncommitted changes have merge conflicts. Please use AI to resolve the conflicts first, or commit/discard the changes.',
            conflictedFiles: stashConflicts,
          };
        }

        // Check for existing stashes that might interfere
        const stashListBefore = await git.stash(['list']);
        const stashCountBefore = stashListBefore ? stashListBefore.split('\n').filter(s => s.trim()).length : 0;

        if (stashCountBefore > 0) {
          logger.warn('Existing stashes detected - these could interfere with auto-stash', { stashCountBefore });
        }

        logger.info('Auto-stashing uncommitted changes before rebase', {
          fileCount: status.files.filter(f => f.working_dir !== '?' && f.working_dir !== '!').length,
          existingStashes: stashCountBefore,
        });
        const stashStartTime = Date.now();

        // Create a unique stash message to verify we pop the right one
        stashMessage = `Auto-stash before rebase ${Date.now()}`;

        try {
          // Don't use -u flag to avoid stashing large untracked files
          await git.stash(['push', '-m', stashMessage]);

          // CRITICAL: Verify the stash was actually created
          const stashListAfter = await git.stash(['list']);
          const stashCountAfter = stashListAfter ? stashListAfter.split('\n').filter(s => s.trim()).length : 0;

          if (stashCountAfter > stashCountBefore) {
            // Verify the top stash has our message
            const topStash = stashListAfter.split('\n')[0];
            if (topStash && topStash.includes(stashMessage)) {
              didStash = true;
              const stashDuration = Date.now() - stashStartTime;
              logger.info('Auto-stash successful', { stashDuration, stashMessage });
            } else {
              logger.error('Stash created but with wrong message', { topStash, expectedMessage: stashMessage });
              return {
                success: false,
                message: 'Internal error: stash created with wrong message. Please contact support.',
              };
            }
          } else {
            logger.warn('git stash succeeded but no stash was created - working directory might be clean');
            didStash = false;
          }
        } catch (stashError) {
          logger.error('Failed to auto-stash changes', { stashError });
          return {
            success: false,
            message: `Failed to stash uncommitted changes: ${stashError instanceof Error ? stashError.message : String(stashError)}`,
          };
        }
      }

      // Perform the rebase
      try {
        await git.rebase([baseBranch]);

        logger.info('Rebase completed successfully');

        // CRITICAL: Verify git state after rebase
        const postRebaseState = await this.checkGitState(worktreePath);

        if (!postRebaseState.isClean) {
          const issues = [];
          if (postRebaseState.inMerge) issues.push('in the middle of a merge');
          if (postRebaseState.inRebase) issues.push('in the middle of a rebase');
          if (postRebaseState.inCherryPick) issues.push('in the middle of a cherry-pick');
          if (postRebaseState.inRevert) issues.push('in the middle of a revert');

          logger.error('Rebase completed but repository is in a bad state', { postRebaseState });

          // Try to restore stash if needed
          if (didStash) {
            await this.safeStashPop(git, 'detecting bad rebase state');
          }

          return {
            success: false,
            message: `Rebase completed but repository is ${issues.join(', ')}. Please resolve the issue manually.`,
            conflictedFiles: postRebaseState.conflictedFiles,
          };
        }

        // Pop stash if we stashed changes
        if (didStash) {
          try {
            logger.info('Attempting to restore stashed changes');

            // CRITICAL: Verify the top stash is ours before popping
            const stashListBeforePop = await git.stash(['list']);
            const topStash = stashListBeforePop ? stashListBeforePop.split('\n')[0] : '';

            if (!topStash || !topStash.includes(stashMessage)) {
              logger.error('Top stash is not ours - refusing to pop', {
                topStash,
                expectedMessage: stashMessage,
              });
              return {
                success: true,
                message: `Rebase succeeded but cannot restore stashed changes: stash stack was corrupted. Your changes are in stash - use 'git stash list' to find them.`,
                stashWarning: true,
              };
            }

            await git.stash(['pop']);
            logger.info('Stashed changes restored successfully');

            // CRITICAL: Check git state after stash pop to detect conflicts
            const postStashState = await this.checkGitState(worktreePath);
            const postStashStatus = await git.status();

            // Check if stash pop created conflicts
            if (!postStashState.isClean || postStashStatus.conflicted.length > 0) {
              logger.error('Stash pop created conflicts', {
                postStashState,
                conflictedFiles: postStashStatus.conflicted,
              });

              return {
                success: false,
                message: `Rebase succeeded, but restoring your uncommitted changes created conflicts. Please resolve the conflicts in the uncommitted changes.`,
                conflictedFiles: postStashStatus.conflicted,
              };
            }
          } catch (popError) {
            logger.error('Failed to restore stashed changes', { popError });
            // Return success=true because the rebase itself worked, but flag the stash warning
            return {
              success: true,
              message: `Rebase succeeded but failed to restore stashed changes: ${popError instanceof Error ? popError.message : String(popError)}. Use 'git stash pop' manually to restore.`,
              stashWarning: true, // Flag for UI to show prominent alert
            };
          }
        }

        return {
          success: true,
          message: `Successfully rebased ${currentBranch} onto ${baseBranch}`,
        };
      } catch (rebaseError) {
        const errorMessage = rebaseError instanceof Error ? rebaseError.message : String(rebaseError);

        // Check for untracked files that would be overwritten
        if (errorMessage.includes('untracked working tree files would be overwritten')) {
          // Parse the file names from the error message
          const untrackedFiles: string[] = [];
          const lines = errorMessage.split('\n');
          let inFileList = false;
          for (const line of lines) {
            if (line.includes('untracked working tree files would be overwritten')) {
              inFileList = true;
              continue;
            }
            if (inFileList) {
              // File names are indented with tabs, stop when we hit a non-indented line
              if (line.startsWith('\t')) {
                untrackedFiles.push(line.trim());
              } else if (line.trim() !== '' && !line.startsWith('error:')) {
                // Hit "Please move or remove..." or other non-file line
                break;
              }
            }
          }

          // Restore stash if we stashed
          if (didStash) {
            await this.safeStashPop(git, 'untracked file conflict');
          }

          return {
            success: false,
            message: 'untracked-files-conflict',
            untrackedFiles,
          };
        }

        // Check for rebase conflicts
        const rebaseStatus = await git.status();
        if (rebaseStatus.conflicted.length > 0) {
          // Abort the rebase
          await git.rebase(['--abort']);

          // Restore stash if we stashed
          if (didStash) {
            await this.safeStashPop(git, 'aborted rebase');
          }

          return {
            success: false,
            message: 'rebase-conflicts-detected',
            conflictedFiles: rebaseStatus.conflicted,
          };
        }

        // Restore stash on other errors too
        if (didStash) {
          await this.safeStashPop(git, 'rebase error');
        }

        throw rebaseError;
      }
    } catch (error) {
      logger.error('Failed to rebase from base', { error, worktreePath, baseBranch });
      throw new Error(`Failed to rebase: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Get all changed files in the worktree compared to base branch
   *
   * @param worktreePath - Path to the worktree
   * @returns Array of changed file paths with their status
   */
  async getChangedFiles(worktreePath: string): Promise<Array<{ path: string; status: 'added' | 'modified' | 'deleted'; staged: boolean }>> {
    if (!worktreePath) {
      throw new Error('worktreePath is required');
    }

    // logger.info('Getting changed files', { worktreePath });

    // GIT_OPTIONAL_LOCKS=0 is the environment equivalent of the
    // `--no-optional-locks` flag simple-git gives no way to pass: it stops
    // this read-only status from refreshing (and so locking) `.git/index`,
    // where it would contend with concurrent git writers (NIM-2285).
    const git: SimpleGit = createGit(worktreePath, {}, { ...sanitizeGitRepositoryEnv(process.env), GIT_OPTIONAL_LOCKS: '0' });

    try {
      // Get only uncommitted changes from git status
      // This shows files that need to be staged/committed, not the full branch diff.
      const gitStatus = await git.status();

      const changedFiles: Array<{ path: string; status: 'added' | 'modified' | 'deleted'; staged: boolean }> = [];

      // git status collapses each untracked directory into a single entry, so
      // they have to be re-expanded. Collect them first and expand them all in
      // ONE async git call: the previous per-directory version spawned a
      // synchronous child process each time, blocking the main thread once per
      // untracked directory (NIM-2286).
      const untrackedDirs = new Set<string>();
      for (const file of gitStatus.files) {
        if (file.working_dir !== '?') continue;
        const absolutePath = path.join(worktreePath, file.path);
        try {
          if (fs.statSync(absolutePath).isDirectory()) {
            untrackedDirs.add(absolutePath);
          }
        } catch {
          // Not stattable - treated as a plain file below, as before.
        }
      }
      const untrackedExpansions = await getUntrackedFilesInDirectories(
        worktreePath,
        Array.from(untrackedDirs)
      );

      for (const file of gitStatus.files) {
        let status: 'added' | 'modified' | 'deleted';

        if (file.index === 'D' || file.working_dir === 'D') {
          status = 'deleted';
        } else if (file.index === '?' || file.index === 'A') {
          status = 'added';
        } else {
          status = 'modified';
        }

        // A file is staged if its index status is not ' ' (space) or '?' (untracked)
        const staged = file.index !== ' ' && file.index !== '?';

        // Substitute the individual files git reported for a collapsed
        // untracked directory. The expansion honors .gitignore so an installed
        // node_modules/dist doesn't explode into tens of thousands of paths
        // (NIM-1782). git ls-files emits worktree-relative, forward-slashed
        // paths already.
        if (file.working_dir === '?') {
          const absolutePath = path.join(worktreePath, file.path);
          if (untrackedDirs.has(absolutePath)) {
            for (const filePath of untrackedExpansions.get(absolutePath) ?? []) {
              changedFiles.push({ path: filePath, status: 'added', staged: false });
            }
            continue; // Skip adding the directory itself
          }
        }

        changedFiles.push({ path: file.path, status, staged });
      }

      // logger.info('Found changed files', { count: changedFiles.length });
      return changedFiles;
    } catch (error) {
      logger.error('Failed to get changed files', { error, worktreePath });
      throw new Error(`Failed to get changed files: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Check if commits exist on other branches besides the current one
   *
   * @param worktreePath - Path to the worktree
   * @param commitHashes - Array of commit hashes to check
   * @returns Whether any commits exist on other branches
   */
  async checkCommitsExistElsewhere(worktreePath: string, commitHashes: string[]): Promise<boolean> {
    if (!worktreePath) {
      throw new Error('worktreePath is required');
    }

    if (!commitHashes || commitHashes.length === 0) {
      return false;
    }

    logger.info('Checking if commits exist on other branches', { worktreePath, commitCount: commitHashes.length });

    const git: SimpleGit = gitFor(worktreePath);

    try {
      // Get current branch
      const currentBranch = await git.revparse(['--abbrev-ref', 'HEAD']);

      // For each commit, check if it exists on any branch other than current
      for (const hash of commitHashes) {
        // Get all branches that contain this commit
        const result = await git.raw(['branch', '--contains', hash, '--all']);
        const branches = result.split('\n').map(b => b.trim().replace(/^\* /, ''));

        // Filter out current branch and check if commit exists elsewhere
        const otherBranches = branches.filter(b =>
          b &&
          b !== currentBranch &&
          !b.startsWith('remotes/origin/' + currentBranch)
        );

        if (otherBranches.length > 0) {
          logger.info('Commit exists on other branches', { hash, otherBranches });
          return true;
        }
      }

      return false;
    } catch (error) {
      logger.error('Failed to check commit existence', { error, worktreePath });
      // If check fails, return false to allow squashing (user can proceed at own risk)
      return false;
    }
  }

  /**
   * Squash multiple commits into a single commit
   *
   * Creates a backup branch before squashing to allow recovery if the operation fails.
   *
   * @param worktreePath - Path to the worktree
   * @param commitHashes - Array of commit hashes to squash (must be consecutive)
   * @param message - Commit message for the squashed commit
   * @returns The new commit hash
   */
  async squashCommits(worktreePath: string, commitHashes: string[], message: string): Promise<string> {
    if (!worktreePath) {
      throw new Error('worktreePath is required');
    }

    if (!commitHashes || commitHashes.length < 2) {
      throw new Error('At least 2 commits are required for squashing');
    }

    if (!message) {
      throw new Error('Commit message is required');
    }

    // Use lock to prevent concurrent merge/rebase/squash operations
    return gitOperationLock.withLock(worktreePath, 'squashCommits', () =>
      recordGitActivity(
        getGitOperationLogService(),
        worktreePath,
        ['reset', '--soft', `HEAD~${commitHashes.length}`],
        () => this.squashCommitsImpl(worktreePath, commitHashes, message),
      )
    );
  }

  /**
   * Internal implementation of squashCommits (called within lock)
   */
  private async squashCommitsImpl(worktreePath: string, commitHashes: string[], message: string): Promise<string> {
    logger.info('Squashing commits', { worktreePath, commitCount: commitHashes.length });

    const git: SimpleGit = simpleGitWithHookEnv(worktreePath);

    // Create backup branch name with timestamp
    const backupBranchName = `backup-before-squash-${Date.now()}`;
    let backupCreated = false;

    try {
      // Get all commits to validate the selection is consecutive
      const allCommits = await git.log();
      const commitIndices = commitHashes.map(hash => {
        const index = allCommits.all.findIndex(c => c.hash === hash || c.hash.startsWith(hash));
        if (index === -1) {
          throw new Error(`Commit not found: ${hash}`);
        }
        return index;
      });

      // Sort indices to find the range
      commitIndices.sort((a, b) => a - b);

      // Verify commits are consecutive
      for (let i = 1; i < commitIndices.length; i++) {
        if (commitIndices[i] !== commitIndices[i - 1] + 1) {
          throw new Error('Selected commits must be consecutive');
        }
      }

      // Find the oldest commit (highest index) to use as the base
      const oldestIndex = commitIndices[commitIndices.length - 1];
      const oldestCommit = allCommits.all[oldestIndex];

      // Create a backup branch before squashing (for recovery if operation fails)
      logger.info('Creating backup branch before squash', { backupBranchName });
      await git.branch([backupBranchName]);
      backupCreated = true;

      // Use reset --soft to move HEAD to the commit before the oldest selected commit
      // This keeps all changes from the squashed commits in the staging area
      const baseCommit = oldestCommit.hash + '~1';

      logger.info('Resetting to base commit', { baseCommit });
      await git.reset(['--soft', baseCommit]);

      // Create a new commit with all the changes
      logger.info('Creating squashed commit', { message });
      await git.commit(message);

      // Get the new commit hash
      const newCommit = await git.revparse(['HEAD']);

      // Squash succeeded - delete the backup branch
      logger.info('Squash succeeded, deleting backup branch', { backupBranchName });
      try {
        await git.deleteLocalBranch(backupBranchName, true);
      } catch (deleteBranchError) {
        // Non-critical - just log a warning
        logger.warn('Failed to delete backup branch after successful squash', {
          backupBranchName,
          error: deleteBranchError,
        });
      }

      logger.info('Successfully squashed commits', { newCommit });
      return newCommit;
    } catch (error) {
      logger.error('Failed to squash commits', { error, worktreePath });

      if (backupCreated) {
        logger.warn('Squash failed - backup branch remains for manual recovery', {
          backupBranchName,
          recoveryCommand: `git checkout ${backupBranchName}`,
        });
      }

      throw new Error(`Failed to squash commits: ${error instanceof Error ? error.message : String(error)}. ${backupCreated ? `Backup branch '${backupBranchName}' available for recovery.` : ''}`);
    }
  }

  /**
   * Paths to preserve even if gitignored (workspace config, secrets, session state).
   * git clean -X -e does NOT work for excluding paths, so we filter the dry-run
   * output ourselves and pass explicit paths to git clean.
   */
  private static readonly CLEAN_PRESERVE_PATTERNS = [
    '.nimbalyst',       // Workspace assets and tracker configs
    'nimbalyst-local',  // Plans, trackers, mockups, voice summaries
    '.superloop',       // Superloop state
    '.ralph',           // Ralph Loop task state, progress, implementation plans
    '.claude',          // Permission approvals (settings.local.json), slash commands
  ];

  /** Check if a path (from git clean output) matches any preserved pattern. */
  private static isPreservedPath(filePath: string): boolean {
    const normalized = filePath.replace(/\/$/, '');
    const topLevel = normalized.split('/')[0];
    return GitWorktreeService.CLEAN_PRESERVE_PATTERNS.includes(topLevel);
  }

  /**
   * Dry run: list all gitignored files that would be removed from a worktree.
   * Filters out preserved paths (workspace config, secrets, session state).
   */
  async listGitignoredFiles(worktreePath: string): Promise<string[]> {
    if (!worktreePath) {
      throw new Error('worktreePath is required');
    }

    const git: SimpleGit = gitFor(worktreePath);
    const result = await git.raw(['clean', '-Xdn']);

    if (!result.trim()) return [];

    const lines = result.trim().split('\n').filter(line => line.trim().length > 0);
    return lines
      .map(line => line.replace(/^Would remove /, ''))
      .filter(p => !GitWorktreeService.isPreservedPath(p));
  }

  /**
   * Remove all gitignored files from a worktree, skipping preserved paths.
   * Gets the full list via dry-run, filters out preserved paths, then removes
   * only the safe paths by passing them as explicit pathspecs.
   */
  async cleanGitignoredFiles(worktreePath: string): Promise<string[]> {
    if (!worktreePath) {
      throw new Error('worktreePath is required');
    }

    return gitOperationLock.withLock(worktreePath, 'cleanGitignoredFiles', async () => {
      logger.info('Cleaning gitignored files from worktree', { worktreePath });

      const git: SimpleGit = gitFor(worktreePath);

      // Dry-run to get the full list
      const dryRun = await git.raw(['clean', '-Xdn']);
      if (!dryRun.trim()) return [];

      // Parse and filter out preserved paths
      const allPaths = dryRun.trim().split('\n')
        .filter(line => line.trim().length > 0)
        .map(line => line.replace(/^Would remove /, ''));

      const toRemove = allPaths.filter(p => !GitWorktreeService.isPreservedPath(p));
      if (toRemove.length === 0) return [];

      logger.info('Removing gitignored files', {
        worktreePath,
        total: allPaths.length,
        preserved: allPaths.length - toRemove.length,
        toRemove: toRemove.length,
      });

      // Pass explicit paths so preserved dirs are never touched
      await git.raw(['clean', '-Xdf', '--', ...toRemove]);

      logger.info('Cleaned gitignored files', { worktreePath, removedCount: toRemove.length });
      return toRemove;
    });
  }
}

// Export singleton instance
export const gitWorktreeService = new GitWorktreeService();
