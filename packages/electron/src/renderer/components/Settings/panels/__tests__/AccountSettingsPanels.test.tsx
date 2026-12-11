// @vitest-environment node
import { describe, expect, it } from 'vitest';

/**
 * Account settings routing: each Account nav item is its own page, and old
 * links land on the page that now owns their content.
 */

import {
  getSettingsRoutesForScope,
  normalizeSettingsDestination,
  validateSettingsDestination,
} from '../../settingsRoutes';

const context = { developerMode: false, showDirectChatProviders: false, teamsConfigured: false };

describe('Account settings routes', () => {
  it('lists Accounts, Mobile App and Shared Links as separate nav items, with Devices merged into Mobile App', () => {
    const routes = getSettingsRoutesForScope('account', context);

    expect(routes.map((route) => [route.id, route.label])).toEqual([
      ['account', 'Accounts'],
      ['account-mobile', 'Mobile App'],
      ['account-shared-links', 'Shared Links'],
    ]);
    expect(routes.every((route) => validateSettingsDestination({ scope: 'account', category: route.id as any })))
      .toBe(true);
  });

  it('migrates legacy personal links onto the route that now owns each section', () => {
    const cases: Array<[string, string]> = [
      ['personal-accounts', 'account'],
      // The mobile tips deep-link with 'sync' to reach pairing / prevent-sleep.
      ['sync', 'account-mobile'],
      ['personal-mobile', 'account-mobile'],
      // Devices merged into Mobile App.
      ['personal-devices', 'account-mobile'],
      ['account-devices', 'account-mobile'],
      ['personal-shared-links', 'account-shared-links'],
      ['shared-links', 'account-shared-links'],
    ];

    for (const [legacy, expected] of cases) {
      expect(normalizeSettingsDestination({ category: legacy, scope: 'personal' }))
        .toEqual({ scope: 'account', category: expected });
    }
    // A persisted link to the removed Devices route carries no scope.
    expect(normalizeSettingsDestination({ category: 'account-devices' }))
      .toEqual({ scope: 'account', category: 'account-mobile' });
  });
});
