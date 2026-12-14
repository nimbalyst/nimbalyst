import type { PersonalMemberId } from '@nimbalyst/runtime/auth/jwtScopes';
import type { PersonalSyncProfile } from './PersonalSyncProfiles';
import type { ProjectSyncMode } from '../../shared/sync/projectSyncMode';

export interface MobileProjectPreselectConfig {
  enabledProjects?: string[];
  projectMode?: ProjectSyncMode;
  personalSyncProfiles?: Record<string, PersonalSyncProfile>;
  /**
   * Install-wide: set the first time the Mobile App setup steps ask main for
   * the new-setup default, whatever the outcome. Never cleared, so a user who
   * later turns sync off is not turned back on.
   */
  mobileProjectPreselectDone?: boolean;
  /** Persisted sync identity: written by sync start, the settings tool, an account switch, and pairing while sync is on. */
  personalOrgId?: string;
  personalUserId?: PersonalMemberId;
}

/** Evidence from outside the sync config that personal sync has run on this install. */
export interface PersonalSyncHistory {
  /** The gate has an account entry or a pending presumption, or settings were ever sent to a phone. */
  syncRan: boolean;
}

export interface MobileProjectPreselectDecision {
  /** Persist `mobileProjectPreselectDone: true`. */
  markDone: boolean;
  /** Turn sync on in `all` mode: this is a new setup. */
  startAllProjects: boolean;
}

/**
 * The one-time new-setup default. It fires at most once per install: the
 * first call with a real path consumes the marker. A new setup starts in
 * `all` mode; anything else is left exactly as it is (an existing opt-out
 * stays off with nothing selected) and the page shows the choice.
 *
 * A new setup has no mode and no selected project, has no persisted sync
 * identity and no retained per-account profile, and personal sync has never
 * run on this install. The last three are traces of a setup that was later
 * emptied: a selection removed through the checklist or the settings tool, or
 * a config the old renderer deleted while the marker did not exist yet. A
 * plain sign-in only bootstraps `{ enabled: false, serverUrl: '',
 * enabledProjects: [] }`, which has none of them.
 */
export function decideMobileProjectPreselect(
  config: MobileProjectPreselectConfig | undefined | null,
  workspacePath: string,
  history: PersonalSyncHistory = { syncRan: false },
): MobileProjectPreselectDecision {
  if (!workspacePath.trim()) return { markDone: false, startAllProjects: false };
  if (config?.mobileProjectPreselectDone) return { markDone: false, startAllProjects: false };
  const existingSetup = config?.projectMode !== undefined
    || (config?.enabledProjects ?? []).length > 0
    || !!config?.personalOrgId
    || !!config?.personalUserId
    || Object.keys(config?.personalSyncProfiles ?? {}).length > 0
    || history.syncRan;
  return { markDone: true, startAllProjects: !existingSetup };
}
