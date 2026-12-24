import type { PersonalMemberId } from '@nimbalyst/runtime/auth/jwtScopes';
import {
  isProjectSyncOn,
  isProjectSynced,
  resolveProjectSyncMode,
  type ProjectSyncMode,
  type ProjectSyncScope,
} from '../../../shared/sync/projectSyncMode';

/**
 * Writers of the personal-sync project scope. Every change to `projectMode`,
 * `excludedProjects` or `enabledProjects` goes through one of these so the
 * stored `enabled` flag always equals `isProjectSyncOn` of what was stored.
 * `projectMode` and `excludedProjects` are owned by the main process: the
 * renderer's preference write cannot change them (see applySyncPreferences).
 */

export interface ProjectScopedSyncConfig extends ProjectSyncScope {
  enabled: boolean;
  enabledProjects?: string[];
  excludedProjects?: string[];
  personalSyncProfiles?: Record<string, ProjectSyncScope & { enabledProjects: string[]; excludedProjects?: string[] }>;
}

export interface ProjectModeRequest {
  mode: ProjectSyncMode;
  excludedProjects?: string[];
  enabledProjects?: string[];
}

const unique = (paths: readonly string[] | undefined) => [...new Set(paths ?? [])];

/** `sync:set-project-mode`: a list that is present replaces the stored one; an absent list is kept. */
export function withProjectMode<T extends ProjectScopedSyncConfig>(config: T, request: ProjectModeRequest): T {
  const next: T = {
    ...config,
    projectMode: request.mode,
    enabledProjects: request.enabledProjects ? unique(request.enabledProjects) : unique(config.enabledProjects),
    excludedProjects: request.excludedProjects ? unique(request.excludedProjects) : unique(config.excludedProjects),
  };
  return { ...next, enabled: isProjectSyncOn(next) };
}

/**
 * Turn one project on or off in whichever mode is active. Under `all` that
 * edits the exclusions; under `selected` (or no mode) the enabled list, as
 * before the mode existed.
 */
export function withProjectCovered<T extends ProjectScopedSyncConfig>(config: T, workspacePath: string, covered: boolean): T {
  let next: T;
  if (resolveProjectSyncMode(config) === 'all') {
    const excluded = unique(config.excludedProjects).filter(path => path !== workspacePath);
    next = { ...config, excludedProjects: covered ? excluded : [...excluded, workspacePath] };
  } else {
    const enabled = unique(config.enabledProjects).filter(path => path !== workspacePath);
    next = { ...config, enabledProjects: covered ? [...enabled, workspacePath] : enabled };
  }
  return { ...next, enabled: isProjectSyncOn(next) };
}

/**
 * The only fields `sync:set-config` stores from the renderer's object. They
 * are preferences; nothing here decides what is uploaded or for which account.
 */
export const SYNC_PREFERENCE_KEYS = ['serverUrl', 'environment', 'idleTimeoutMinutes', 'preventSleepMode', 'preventSleepWhenSyncing'] as const;

export interface SyncPreferenceFields {
  serverUrl: string;
  environment?: 'development' | 'production';
  idleTimeoutMinutes?: number;
  preventSleepMode?: 'off' | 'always' | 'pluggedIn';
  preventSleepWhenSyncing?: boolean;
}

const validPreference: Record<typeof SYNC_PREFERENCE_KEYS[number], (value: unknown) => boolean> = {
  serverUrl: value => typeof value === 'string',
  environment: value => value === undefined || value === 'development' || value === 'production',
  idleTimeoutMinutes: value => value === undefined || (typeof value === 'number' && Number.isFinite(value) && value >= 0),
  preventSleepMode: value => value === undefined || value === 'off' || value === 'always' || value === 'pluggedIn',
  preventSleepWhenSyncing: value => value === undefined || typeof value === 'boolean',
};

/**
 * `sync:set-config`: preferences only. Every other field (on/off, project
 * lists, document sync, mode, exclusions, identity, account profiles, the
 * pre-select marker) is taken from what main has stored, so a stale or
 * renderer-derived copy can neither turn sync on or off nor move a selection
 * to another account. Scope and on/off change only through
 * `sync:set-project-selection`, `sync:set-project-mode`, `sync:toggle-project`,
 * the pre-select handler and the settings tool.
 *
 * `null`, or anything that is not an object, changes nothing (returns the
 * stored config as is). With nothing stored, the preferences go into a config
 * that is off. A preference with an invalid value keeps the stored one.
 */
export function applySyncPreferences<T extends SyncPreferenceFields & { enabled: boolean; enabledProjects?: string[] }>(
  stored: T | undefined,
  incoming: unknown,
): T | undefined {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return stored;
  const next = { ...(stored ?? { enabled: false, serverUrl: '', enabledProjects: [] }) } as T;
  for (const key of SYNC_PREFERENCE_KEYS) {
    if (!(key in incoming)) continue;
    const value = (incoming as Record<string, unknown>)[key];
    if (!validPreference[key](value)) continue;
    if (value === undefined) delete (next as Record<string, unknown>)[key];
    else (next as Record<string, unknown>)[key] = value;
  }
  return next;
}

/**
 * `credentials:generate-qr-payload` persists the sync identity at pairing
 * time, but only while sync is on: the setup page draws the code before its
 * one-time new-setup decision, and a stored identity is one of the traces
 * that decision reads as an earlier setup (MobileProjectPreselect.ts). Sync
 * start persists the same identity when the setup turns sync on. Returns the
 * config to write, or undefined to write nothing.
 */
export function withPairingIdentity<T extends { enabled: boolean; personalOrgId?: string; personalUserId?: PersonalMemberId }>(
  config: T | undefined,
  identity: { personalOrgId?: string; personalUserId?: PersonalMemberId },
): T | undefined {
  if (!config?.enabled || !identity.personalOrgId) return undefined;
  return { ...config, personalOrgId: identity.personalOrgId, personalUserId: identity.personalUserId };
}

/**
 * Projects among `candidates` the change starts covering. Their sessions must
 * be held (transcriptBackfill.holdProjects) before the write, so a live
 * publish cannot clear the server's "transcript not synced" flag before the
 * next reconcile has read it and queued the withheld history.
 */
export function newlyCoveredProjects(
  before: ProjectSyncScope | null | undefined,
  after: ProjectSyncScope,
  candidates: readonly string[],
  resolve?: (workspaceId: string) => string,
): string[] {
  const wasOn = isProjectSyncOn(before);
  return unique(candidates).filter(path =>
    isProjectSynced(after, path, resolve) && !(wasOn && isProjectSynced(before, path, resolve)));
}

/**
 * Projects whose config (slash commands, action prompts, wiki) is published
 * and watched. Under `selected`, the enabled list, open or not, as before.
 * Under `all` the recent-workspaces list is unbounded, so only projects open
 * in a window (including its project rail) or with a session updated inside
 * the 30-day index window, mapped to their parent project, minus exclusions.
 */
export function projectConfigPaths(
  scope: ProjectSyncScope | null | undefined,
  openProjects: readonly string[],
  recentSessionWorkspaces: readonly string[],
  resolve: (workspaceId: string) => string,
): string[] {
  if (!isProjectSyncOn(scope)) return [];
  if (resolveProjectSyncMode(scope) === 'selected') return unique(scope?.enabledProjects);
  const projects = unique([...openProjects, ...recentSessionWorkspaces.map(resolve)]);
  return projects.filter(path => isProjectSynced(scope, path, resolve));
}
