import { isProjectSyncOn, type ProjectSyncMode } from '../../shared/sync/projectSyncMode';

export interface PersonalSyncProfile {
  enabledProjects: string[];
  docSyncEnabledProjects: string[];
  /** Absent on profiles saved before the mode existed: they stay 'selected'. */
  projectMode?: ProjectSyncMode;
  excludedProjects?: string[];
  preventSleepMode?: 'off' | 'always' | 'pluggedIn';
}

export interface PersonalSyncProfilesConfig {
  enabled: boolean;
  serverUrl: string;
  enabledProjects?: string[];
  docSyncEnabledProjects?: string[];
  projectMode?: ProjectSyncMode;
  excludedProjects?: string[];
  personalOrgId?: string;
  personalUserId?: string;
  preventSleepMode?: 'off' | 'always' | 'pluggedIn';
  personalSyncProfiles?: Record<string, PersonalSyncProfile>;
}

type Profiled<T> = T & { personalSyncProfiles?: Record<string, PersonalSyncProfile> };

function currentProfile(config: PersonalSyncProfilesConfig): PersonalSyncProfile {
  const profile: PersonalSyncProfile = {
    enabledProjects: [...(config.enabledProjects ?? [])],
    docSyncEnabledProjects: [...(config.docSyncEnabledProjects ?? [])],
    preventSleepMode: config.preventSleepMode,
  };
  // Only when set, so a config from before the mode existed migrates to a
  // profile without one and stays 'selected'.
  if (config.projectMode !== undefined) profile.projectMode = config.projectMode;
  if (config.excludedProjects !== undefined) profile.excludedProjects = [...config.excludedProjects];
  return profile;
}

export function migratePersonalSyncProfiles<T extends PersonalSyncProfilesConfig>(config: T): Profiled<T> {
  if (config.personalSyncProfiles || !config.personalOrgId) return config;
  return {
    ...config,
    personalSyncProfiles: {
      [config.personalOrgId]: currentProfile(config),
    },
  };
}

export function persistActivePersonalSyncProfile<T extends PersonalSyncProfilesConfig>(input: T): Profiled<T> {
  const config = migratePersonalSyncProfiles(input);
  if (!config.personalOrgId) return config;
  return {
    ...config,
    personalSyncProfiles: {
      ...(config.personalSyncProfiles ?? {}),
      [config.personalOrgId]: currentProfile(config),
    },
  };
}

export function switchPersonalSyncProfile<T extends PersonalSyncProfilesConfig>(
  input: T,
  account: { personalOrgId: string; personalUserId?: string },
): Profiled<T> {
  const config = migratePersonalSyncProfiles(input);
  const profiles = { ...(config.personalSyncProfiles ?? {}) };
  if (config.personalOrgId) profiles[config.personalOrgId] = currentProfile(config);
  const target = profiles[account.personalOrgId] ?? {
    enabledProjects: [],
    docSyncEnabledProjects: [],
    preventSleepMode: config.preventSleepMode,
  };
  profiles[account.personalOrgId] = target;

  return {
    ...config,
    personalOrgId: account.personalOrgId,
    personalUserId: account.personalUserId,
    enabled: isProjectSyncOn(target),
    enabledProjects: [...target.enabledProjects],
    docSyncEnabledProjects: [...target.docSyncEnabledProjects],
    projectMode: target.projectMode,
    excludedProjects: target.excludedProjects ? [...target.excludedProjects] : undefined,
    preventSleepMode: target.preventSleepMode,
    personalSyncProfiles: profiles,
  };
}
