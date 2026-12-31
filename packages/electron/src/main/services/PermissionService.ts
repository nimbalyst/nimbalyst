/**
 * Permission Service for Agent Tool Calls
 *
 * Manages workspace trust for AI agents. Pattern storage is now handled by
 * Claude Code's native settings files (.claude/settings.local.json).
 *
 * WORKTREE SUPPORT: When a workspace is a git worktree, permissions are looked up
 * using the parent project path. This ensures worktrees inherit trust from their
 * parent project. Use resolveWorkspacePathForPermissions() to resolve paths.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  getAgentPermissions,
  saveAgentPermissions,
} from '../utils/store';
import { logger } from '../utils/logger';
import { getDatabase } from '../database/initialize';
import { createWorktreeStore } from './WorktreeStore';
import {
  resolveProjectPath,
  isWorktreePath,
  findNearestAncestor,
  findProjectRoot,
} from '../utils/workspaceDetection';
import { heldProjectPathCandidates } from '../utils/workspaceIdentity';

type PermissionMode = 'ask' | 'allow-all' | 'bypass-all';

/**
 * Files that give a folder its own agent configuration: MCP servers the
 * agent would start, and Claude settings that can carry hooks or permission
 * rules. A folder with any of these never gets the automatic default, because
 * Agent-verified (bypass-all) also lets repository MCP servers load
 * (loadTrustGatedMcpServers) and the repository's hooks would then run with
 * no decision from the user.
 */
export const OWN_CONFIGURATION_FILES: readonly string[] = [
  '.mcp.json',
  path.join('.claude', 'settings.json'),
  path.join('.claude', 'settings.local.json'),
];

export type DefaultTrustOutcome =
  /** Agent-verified was applied, marked trustSource 'default'. */
  | 'applied'
  /** The folder has its own MCP servers or Claude settings; nothing was written. */
  | 'own-configuration'
  /** The folder (or the project it belongs to) already has a stored choice, including a revoked one. */
  | 'configured'
  /** E2E override in effect; nothing was written. */
  | 'test-override';

export interface WorkspaceTrustState {
  permissionMode: PermissionMode | null;
  allowAllUsesClassifier: boolean;
  /** 'default' only when Nimbalyst applied the automatic default; otherwise 'user'. */
  trustSource: 'default' | 'user';
  /** No record at all for this project or a trusted ancestor (a revoked folder stores a record). */
  neverConfigured: boolean;
  hasOwnConfiguration: boolean;
  /**
   * Trust came from the automatic default and its notice has not been
   * dismissed nor a message sent. The renderer derives the notice from this
   * on every mount, not from applyDefaultTrust's one-shot result.
   */
  defaultNoticePending: boolean;
}

/**
 * The nearest ancestor of `startPath`'s project that has an explicit permission
 * mode, tried across every spelling of that project path.
 *
 * A checkout reached through a symlink stores its permissions under the path the
 * user opened, while every worktree of it resolves its parent through realpath,
 * so the two keys never met and worktrees inherited nothing (GitHub #1419).
 * `resolveProjectPathCandidates` puts `resolveProjectPath`'s key first, so an
 * already-stored key always wins and no write path is re-keyed; the alternate
 * spelling is only consulted when the canonical one has nothing.
 *
 * The walk is bounded per candidate at the enclosing git repo root, so a distinct
 * project nested under a trusted parent directory still does not inherit its
 * trust.
 */
function findTrustedProjectPath(startPath: string): string | null {
  // Held candidates: a folder an agent was started in keeps answering for the
  // project it named then, not for one the folder has since been pointed at.
  for (const candidate of heldProjectPathCandidates(startPath)) {
    const boundary = findProjectRoot(candidate) ?? candidate;
    const trustedAncestor = findNearestAncestor(
      candidate,
      (dir) => getAgentPermissions(dir)?.permissionMode != null,
      boundary,
    );
    if (trustedAncestor) {
      return trustedAncestor;
    }
  }
  return null;
}

/**
 * Resolve a workspace path for permission lookups.
 * If the path is a worktree, returns the parent project path.
 * Otherwise returns the original path.
 *
 * This ensures worktrees share permissions with their parent project.
 *
 * @throws Error if database is not initialized
 * @returns The parent project path for worktrees, or the original path for regular workspaces
 */
export async function resolveWorkspacePathForPermissions(workspacePath: string): Promise<string> {
  // Step 1: map a worktree (incl. nested/branch-style names) to its parent
  // project. Prefer the authoritative DB mapping; fall back to the path pattern.
  let resolved = workspacePath;
  if (isWorktreePath(workspacePath)) {
    const db = getDatabase();
    if (!db) {
      throw new Error('Database not initialized - cannot resolve worktree path for permissions');
    }

    const worktreeStore = createWorktreeStore(db);
    const worktree = await worktreeStore.getByPath(workspacePath);

    if (worktree) {
      const workspaceName = path.basename(workspacePath) || workspacePath;
      logger.main.info(`[PermissionService:${workspaceName}] Resolved worktree to parent project: ${worktree.projectPath}`);
      resolved = worktree.projectPath;
    }
    // Otherwise the path looks like a worktree but is not in the database; leave
    // `resolved` as the worktree itself so step 2 maps it to its parent (in both
    // symlink spellings) via resolveProjectPathCandidates.
  }

  // Step 2: subfolder cascade - inherit settings from the nearest ancestor that
  // has an explicit permission mode (the project the user trusted), matching the
  // sync read-path resolution. Bounded to the enclosing git project so a distinct
  // repo nested under a trusted parent directory does not inherit its trust.
  return findTrustedProjectPath(resolved) ?? resolveProjectPath(resolved);
}

/**
 * Resolve the path whose stored permissions apply when READING permission state.
 *
 * 1. Map a worktree (including nested/branch-style names) to its parent project.
 * 2. Walk up to the nearest ancestor that has an explicit permission mode, so a
 *    subfolder inherits the project's trust the same way a worktree does. The
 *    walk is bounded to the enclosing git project (findProjectRoot): a distinct
 *    project nested under a trusted parent directory (e.g. a freshly-cloned repo
 *    under a once-trusted `~/code`) must NOT inherit that trust, or it would
 *    silently skip the trust prompt.
 *
 * Falls back to the worktree-resolved path when no trusted ancestor exists
 * (preserving today's "untrusted -> prompt" behavior for brand-new projects).
 *
 * Writes deliberately do NOT use this (they stay on resolveProjectPath) so a
 * mode set on a subfolder never silently overwrites an ancestor's mode.
 */
function resolvePermissionReadPath(workspacePath: string): string {
  // findTrustedProjectPath upper-bounds each candidate's trust walk at the
  // enclosing git repo root. When nothing is trusted, fall back to the project
  // path itself (no cascade) rather than climbing into an unrelated ancestor.
  return findTrustedProjectPath(workspacePath) ?? resolveProjectPath(workspacePath);
}

/**
 * Check if a test permission mode is set via environment variable.
 * This is used by E2E tests to bypass the project trust toast.
 */
function getTestPermissionMode(): PermissionMode | null {
  const envMode = process.env.NIMBALYST_PERMISSION_MODE;
  if (envMode === 'ask' || envMode === 'allow-all' || envMode === 'bypass-all') {
    return envMode;
  }
  return null;
}

/**
 * Permission Service singleton
 *
 * Only handles workspace trust management. Pattern evaluation and storage
 * is now handled by the Claude Agent SDK and ClaudeSettingsManager.
 */
export class PermissionService {
  private static instance: PermissionService;

  private constructor() {}

  public static getInstance(): PermissionService {
    if (!PermissionService.instance) {
      PermissionService.instance = new PermissionService();
    }
    return PermissionService.instance;
  }

  /**
   * Trust a workspace (enable agent operations)
   * @param mode - The permission mode to set (defaults to 'ask')
   */
  public trustWorkspace(workspacePath: string, mode: PermissionMode = 'ask'): void {
    // Resolve worktree paths to parent project so trust is shared
    const projectPath = resolveProjectPath(workspacePath);
    const workspaceName = path.basename(projectPath) || projectPath;
    logger.main.info(`[PermissionService:${workspaceName}] Trusting workspace with mode: ${mode}`);

    const stored = getAgentPermissions(projectPath) || { permissionMode: null };
    stored.permissionMode = mode;
    stored.trustSource = 'user';
    saveAgentPermissions(projectPath, stored);
  }

  /**
   * Revoke workspace trust
   */
  public revokeWorkspaceTrust(workspacePath: string): void {
    // Resolve worktree paths to parent project so trust is shared
    const projectPath = resolveProjectPath(workspacePath);
    const workspaceName = path.basename(projectPath) || projectPath;
    logger.main.info(`[PermissionService:${workspaceName}] Revoking workspace trust`);

    const stored = getAgentPermissions(projectPath) || { permissionMode: null };
    stored.permissionMode = null;
    stored.trustSource = 'user';
    saveAgentPermissions(projectPath, stored);
  }

  /**
   * Check if a workspace is trusted
   */
  public isWorkspaceTrusted(workspacePath: string): boolean {
    // Resolve worktrees + subfolders to the project whose trust applies
    const projectPath = resolvePermissionReadPath(workspacePath);
    const stored = getAgentPermissions(projectPath);
    return stored?.permissionMode !== null && stored?.permissionMode !== undefined;
  }

  /**
   * Get the permission mode (null if untrusted)
   * If NIMBALYST_PERMISSION_MODE env var is set, always returns that mode (for E2E tests)
   */
  public getPermissionMode(workspacePath: string): PermissionMode | null {
    // E2E test override - always return the test mode if set
    const testMode = getTestPermissionMode();
    if (testMode) {
      return testMode;
    }

    // Resolve worktrees + subfolders to the project whose trust applies
    const projectPath = resolvePermissionReadPath(workspacePath);
    const stored = getAgentPermissions(projectPath);
    return stored?.permissionMode ?? null;
  }

  /**
   * Set the permission mode (setting to null revokes trust)
   */
  public setPermissionMode(workspacePath: string, mode: PermissionMode | null): void {
    // Resolve worktree paths to parent project so trust is shared
    const projectPath = resolveProjectPath(workspacePath);
    const workspaceName = path.basename(projectPath) || projectPath;
    logger.main.info(`[PermissionService:${workspaceName}] Setting permission mode: ${mode}`);

    const stored = getAgentPermissions(projectPath) || { permissionMode: null };
    stored.permissionMode = mode;
    stored.trustSource = 'user';
    saveAgentPermissions(projectPath, stored);
  }

  /**
   * Whether "Allow All" routes supported agent sessions through their native
   * automatic reviewer (issue #628). Off by default — "Allow All" is literal
   * allow-all.
   */
  public getAllowAllUsesClassifier(workspacePath: string): boolean {
    const projectPath = resolvePermissionReadPath(workspacePath);
    const stored = getAgentPermissions(projectPath);
    return stored?.allowAllUsesClassifier === true;
  }

  /**
   * Toggle the "Allow All" automatic-review opt-in for a workspace (issue #628).
   */
  public setAllowAllUsesClassifier(workspacePath: string, enabled: boolean): void {
    const projectPath = resolveProjectPath(workspacePath);
    const workspaceName = path.basename(projectPath) || projectPath;
    logger.main.info(`[PermissionService:${workspaceName}] Setting allowAllUsesClassifier: ${enabled}`);

    const stored = getAgentPermissions(projectPath) || { permissionMode: null };
    stored.allowAllUsesClassifier = enabled;
    stored.trustSource = 'user';
    saveAgentPermissions(projectPath, stored);
  }

  /**
   * Whether the folder carries its own agent configuration (see
   * OWN_CONFIGURATION_FILES). Checked at the project root trust is keyed on.
   */
  public hasOwnConfiguration(workspacePath: string, exists: (filePath: string) => boolean = fs.existsSync): boolean {
    const projectPath = resolveProjectPath(workspacePath);
    return OWN_CONFIGURATION_FILES.some((relative) => {
      try {
        return exists(path.join(projectPath, relative));
      } catch {
        return false;
      }
    });
  }

  /** Everything the trust notice and the send gate need, in one read. */
  public getTrustState(workspacePath: string, exists?: (filePath: string) => boolean): WorkspaceTrustState {
    const readPath = resolvePermissionReadPath(workspacePath);
    const stored = getAgentPermissions(readPath);
    const testMode = getTestPermissionMode();
    return {
      permissionMode: testMode ?? stored?.permissionMode ?? null,
      allowAllUsesClassifier: stored?.allowAllUsesClassifier === true,
      trustSource: !testMode && stored?.trustSource === 'default' ? 'default' : 'user',
      neverConfigured: !testMode && stored === undefined,
      hasOwnConfiguration: this.hasOwnConfiguration(workspacePath, exists),
      defaultNoticePending: !testMode && stored?.trustSource === 'default' && stored.defaultNoticeHandled !== true,
    };
  }

  /**
   * The default-applied notice was dismissed or the first message was sent.
   * Only a default-sourced record is touched; a user choice has no notice.
   */
  public markDefaultTrustNoticeHandled(workspacePath: string): void {
    const projectPath = resolvePermissionReadPath(workspacePath);
    const stored = getAgentPermissions(projectPath);
    if (!stored || stored.trustSource !== 'default' || stored.defaultNoticeHandled === true) return;
    saveAgentPermissions(projectPath, { ...stored, defaultNoticeHandled: true });
  }

  /**
   * The automatic default (plan section 4): set Agent-verified on open only
   * when all of these hold:
   * - the folder has never been configured: no record for the project and no
   *   trusted ancestor. A folder the user untrusted stores
   *   `{permissionMode: null}` and is never re-trusted here;
   * - it carries none of OWN_CONFIGURATION_FILES;
   * - the record is marked `trustSource: 'default'`, so agents without their
   *   own checker can still ask for one click before their first turn.
   */
  public applyDefaultTrust(workspacePath: string, exists?: (filePath: string) => boolean): DefaultTrustOutcome {
    if (getTestPermissionMode()) return 'test-override';
    const projectPath = resolveProjectPath(workspacePath);
    if (getAgentPermissions(projectPath) !== undefined) return 'configured';
    if (findTrustedProjectPath(workspacePath) !== null) return 'configured';
    if (this.hasOwnConfiguration(workspacePath, exists)) return 'own-configuration';
    const workspaceName = path.basename(projectPath) || projectPath;
    logger.main.info(`[PermissionService:${workspaceName}] Applying default trust: Agent-verified`);
    saveAgentPermissions(projectPath, {
      permissionMode: 'bypass-all',
      allowAllUsesClassifier: true,
      trustSource: 'default',
    });
    return 'applied';
  }
}

// Export singleton instance getter
export function getPermissionService(): PermissionService {
  return PermissionService.getInstance();
}
