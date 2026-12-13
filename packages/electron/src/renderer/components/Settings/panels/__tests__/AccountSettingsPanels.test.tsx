// @vitest-environment node
import { describe, expect, it } from 'vitest';

/**
 * Account settings routing: each Account nav item is its own page, and old
 * links land on the page that now owns their content.
 */

import {
  getDefaultSettingsCategory,
  resolveRequestedSettingsDestination,
  getSettingsRoutesForScope,
  normalizeSettingsDestination,
  validateSettingsDestination,
} from '../../settingsRoutes';

const context = { developerMode: false, showDirectChatProviders: false, teamsConfigured: false };

describe('Account settings routes', () => {
  it('lists Accounts and Shared Links; Mobile App moved to the Application scope', () => {
    const routes = getSettingsRoutesForScope('account', context);

    expect(routes.map((route) => [route.id, route.label])).toEqual([
      ['account', 'Accounts'],
      ['account-shared-links', 'Shared Links'],
    ]);
    expect(routes.every((route) => validateSettingsDestination({ scope: 'account', category: route.id as any })))
      .toBe(true);
  });

  it('puts Mobile App first in the Application group, above Notifications, without changing the default', () => {
    const routes = getSettingsRoutesForScope('application', context);
    const appGroup = routes.filter((route) => route.group === 'Application').map((route) => route.id);
    expect(appGroup.slice(0, 2)).toEqual(['mobile-app', 'notifications']);
    expect(getDefaultSettingsCategory('application')).toBe('notifications');
    expect(validateSettingsDestination({ scope: 'application', category: 'mobile-app' })).toBe(true);
    expect(validateSettingsDestination({ scope: 'account', category: 'mobile-app' as any })).toBe(false);
  });

  it('migrates legacy links onto the route that now owns each section', () => {
    const cases: Array<[string, { scope: string; category: string }]> = [
      ['personal-accounts', { scope: 'account', category: 'account' }],
      // The mobile tips deep-link with 'sync' to reach pairing / prevent-sleep.
      ['sync', { scope: 'application', category: 'mobile-app' }],
      ['personal-mobile', { scope: 'application', category: 'mobile-app' }],
      ['account-mobile', { scope: 'application', category: 'mobile-app' }],
      // Devices merged into Mobile App.
      ['personal-devices', { scope: 'application', category: 'mobile-app' }],
      ['account-devices', { scope: 'application', category: 'mobile-app' }],
      ['personal-shared-links', { scope: 'account', category: 'account-shared-links' }],
      ['shared-links', { scope: 'account', category: 'account-shared-links' }],
    ];

    for (const [legacy, expected] of cases) {
      for (const scope of [undefined, 'personal', 'account', 'user', 'application'] as const) {
        expect(normalizeSettingsDestination({ category: legacy, scope }), `${legacy} in ${scope}`)
          .toEqual(expected);
      }
    }
    expect(normalizeSettingsDestination({ category: 'mobile-app' }))
      .toEqual({ scope: 'application', category: 'mobile-app' });
  });

  it('migrates an explicit legacy destination before it becomes Settings state', () => {
    // openSettingsCommandAtom.destination reaches SettingsView unnormalized;
    // this is what SettingsView now derives its scope and category from.
    const resolved = resolveRequestedSettingsDestination({
      destination: { scope: 'account', category: 'account-mobile' } as any,
    });
    expect(resolved).toEqual({ scope: 'application', category: 'mobile-app' });
    // The route-validation effect keeps it rather than bouncing to Accounts.
    expect(validateSettingsDestination(resolved!)).toBe(true);
    expect(getSettingsRoutesForScope('application', context).map((route) => route.id)).toContain(resolved!.category);

    // Valid and project destinations pass through untouched.
    const shared = { scope: 'account', category: 'account-shared-links' } as const;
    expect(resolveRequestedSettingsDestination({ destination: shared })).toBe(shared);
    const project = { scope: 'project', category: 'project-trackers', target: { kind: 'workspace', workspacePath: '/w' } } as const;
    expect(resolveRequestedSettingsDestination({ destination: project })).toBe(project);
    // Without a destination it is the category/scope form.
    expect(resolveRequestedSettingsDestination({ category: 'sync' })).toEqual({ scope: 'application', category: 'mobile-app' });
  });
});
