import type { PersonalSyncProfile } from './PersonalSyncProfiles';

export interface MobileProjectPreselectConfig {
  enabledProjects?: string[];
  personalSyncProfiles?: Record<string, PersonalSyncProfile>;
  /**
   * Install-wide: set the first time the Mobile App setup steps ask main to
   * pre-select the current project, whatever the outcome. Never cleared, so a
   * project the user later unchecks is not re-added.
   */
  mobileProjectPreselectDone?: boolean;
}

export interface MobileProjectPreselectDecision {
  /** Persist `mobileProjectPreselectDone: true`. */
  markDone: boolean;
  /** Enable the workspace for mobile through the project-selection path. */
  enable: boolean;
}

/**
 * The one-time "select the current project for the phone" rule. It fires at
 * most once per install: the first call with a real path consumes the marker,
 * and only selects when nothing is selected now and no retained account
 * profile has a selection either.
 */
export function decideMobileProjectPreselect(
  config: MobileProjectPreselectConfig | undefined | null,
  workspacePath: string,
): MobileProjectPreselectDecision {
  if (!workspacePath.trim()) return { markDone: false, enable: false };
  if (config?.mobileProjectPreselectDone) return { markDone: false, enable: false };
  const hasSelection = (config?.enabledProjects ?? []).length > 0
    || Object.values(config?.personalSyncProfiles ?? {}).some((profile) => (profile.enabledProjects ?? []).length > 0);
  return { markDone: true, enable: !hasSelection };
}
