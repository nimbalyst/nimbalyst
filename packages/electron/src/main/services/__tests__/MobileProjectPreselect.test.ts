// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { decideMobileProjectPreselect } from '../MobileProjectPreselect';

const base = { enabled: false, serverUrl: '', enabledProjects: [] as string[] };

describe('decideMobileProjectPreselect', () => {
  it('does nothing once the install-wide marker is set, even with nothing selected', () => {
    expect(decideMobileProjectPreselect({ ...base, mobileProjectPreselectDone: true }, '/w'))
      .toEqual({ markDone: false, enable: false });
  });

  it('marks done without selecting when a project is already enabled', () => {
    expect(decideMobileProjectPreselect({ ...base, enabledProjects: ['/other'] }, '/w'))
      .toEqual({ markDone: true, enable: false });
  });

  it('marks done without selecting when a retained account profile has projects', () => {
    expect(decideMobileProjectPreselect({
      ...base,
      personalSyncProfiles: { 'org-2': { enabledProjects: ['/other'], docSyncEnabledProjects: [] } },
    }, '/w')).toEqual({ markDone: true, enable: false });
  });

  it('selects the workspace and marks done on a clean first run', () => {
    expect(decideMobileProjectPreselect(base, '/w')).toEqual({ markDone: true, enable: true });
    expect(decideMobileProjectPreselect(undefined, '/w')).toEqual({ markDone: true, enable: true });
  });

  it('leaves the marker untouched for an empty path', () => {
    expect(decideMobileProjectPreselect(base, '  ')).toEqual({ markDone: false, enable: false });
  });
});
