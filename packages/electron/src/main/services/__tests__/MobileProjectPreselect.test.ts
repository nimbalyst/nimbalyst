// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { asPersonalMemberId } from '@nimbalyst/runtime/auth/jwtScopes';

import { decideMobileProjectPreselect } from '../MobileProjectPreselect';

const base = { enabled: false, serverUrl: '', enabledProjects: [] as string[] };

describe('decideMobileProjectPreselect', () => {
  it('does nothing once the install-wide marker is set, even with nothing selected', () => {
    expect(decideMobileProjectPreselect({ ...base, mobileProjectPreselectDone: true }, '/w'))
      .toEqual({ markDone: false, startAllProjects: false });
  });

  it('marks done without selecting when a project is already enabled', () => {
    expect(decideMobileProjectPreselect({ ...base, enabledProjects: ['/other'] }, '/w'))
      .toEqual({ markDone: true, startAllProjects: false });
  });

  it('marks done without selecting when a retained account profile has projects', () => {
    expect(decideMobileProjectPreselect({
      ...base,
      personalSyncProfiles: { 'org-2': { enabledProjects: ['/other'], docSyncEnabledProjects: [] } },
    }, '/w')).toEqual({ markDone: true, startAllProjects: false });
  });

  it('starts a clean first run in all-projects mode and marks done', () => {
    expect(decideMobileProjectPreselect(base, '/w')).toEqual({ markDone: true, startAllProjects: true });
    expect(decideMobileProjectPreselect(undefined, '/w')).toEqual({ markDone: true, startAllProjects: true });
  });

  it('M1: a setup that was emptied before the marker existed stays off; a fresh sign-in still starts in All', () => {
    // Selected projects, later removed: sync start had persisted the identity.
    expect(decideMobileProjectPreselect({ ...base, personalOrgId: 'org', personalUserId: asPersonalMemberId('member') }, '/w'))
      .toEqual({ markDone: true, startAllProjects: false });
    // A retained account profile, even an empty one.
    expect(decideMobileProjectPreselect({ ...base, personalSyncProfiles: { org: { enabledProjects: [], docSyncEnabledProjects: [] } } }, '/w'))
      .toEqual({ markDone: true, startAllProjects: false });
    // The old renderer deleted the whole config on its last uncheck; sign-in re-bootstrapped it. Sync had run here.
    expect(decideMobileProjectPreselect(base, '/w', { syncRan: true })).toEqual({ markDone: true, startAllProjects: false });
    // A plain sign-in bootstrap on an install where sync never ran.
    expect(decideMobileProjectPreselect(base, '/w', { syncRan: false })).toEqual({ markDone: true, startAllProjects: true });
  });

  it('leaves the marker untouched for an empty path', () => {
    expect(decideMobileProjectPreselect(base, '  ')).toEqual({ markDone: false, startAllProjects: false });
  });

  it('leaves an existing setup alone when a mode is already set, here or in a retained profile', () => {
    expect(decideMobileProjectPreselect({ ...base, projectMode: 'selected' }, '/w'))
      .toEqual({ markDone: true, startAllProjects: false });
    expect(decideMobileProjectPreselect({
      ...base,
      personalSyncProfiles: { 'org-2': { enabledProjects: [], docSyncEnabledProjects: [], projectMode: 'all' } },
    }, '/w')).toEqual({ markDone: true, startAllProjects: false });
  });
});
