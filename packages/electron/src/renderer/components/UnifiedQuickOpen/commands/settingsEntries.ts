import type { NotificationSettings } from '../../../store/atoms/appSettings';
import {
  NOTIFICATION_CONTROLS,
  type NotificationControlId,
} from '../../GlobalSettings/panels/notificationControls';
import {
  getSettingsRoutesForScope,
  type ExtensionSettingsRoute,
  type SettingsAvailabilityContext,
  type SettingsDestination,
  type SettingsScope,
} from '../../Settings/settingsRoutes';
import type { PaletteEntry } from './types';

export type OpenSettings = (destination: SettingsDestination, anchor?: string) => void;

const SCOPE_LABEL: Record<SettingsScope, string> = {
  application: 'Application',
  account: 'Account',
  project: 'Project',
};

const ROUTE_ALIASES: Record<string, readonly string[]> = {
  themes: ['appearance', 'colors', 'dark mode'],
  'provider-credentials': ['api key', 'credentials', 'token'],
  'mcp-servers': ['mcp', 'tools'],
  'project-mcp-servers': ['mcp', 'tools'],
  'mobile-app': ['phone', 'ios', 'android', 'pair device', 'sync'],
  'installed-extensions': ['extensions', 'plugins'],
  marketplace: ['extensions', 'install extension'],
  'project-agent-permissions': ['trust', 'allow', 'permissions'],
  'project-worktrees': ['git worktree'],
  account: ['sign in', 'login', 'log out'],
};

export interface SettingsRouteEntriesInput {
  context: SettingsAvailabilityContext;
  extensionRoutes: readonly ExtensionSettingsRoute[];
  /** Agent providers that extensions add to the settings sidebar. */
  extensionProviders: ReadonlyArray<{ id: string; name: string }>;
  workspacePath: string;
  projectName: string;
  openSettings: OpenSettings;
}

/** One entry per page in the settings sidebar. Project pages lead their namesakes. */
export function buildSettingsRouteEntries({
  context,
  extensionRoutes,
  extensionProviders,
  workspacePath,
  projectName,
  openSettings,
}: SettingsRouteEntriesInput): PaletteEntry[] {
  const page = (scope: SettingsScope, id: string, label: string, group: string, icon: string): PaletteEntry => {
    const destination = (scope === 'project'
      ? { scope, category: id, target: { kind: 'workspace', workspacePath } }
      : { scope, category: id }) as SettingsDestination;
    return {
      id: `settings:${scope}:${id}`,
      source: 'settings',
      title: label,
      subtitle: scope === 'project'
        ? `Project settings for ${projectName}`
        : `${SCOPE_LABEL[scope]} settings${group === SCOPE_LABEL[scope] ? '' : ` › ${group}`}`,
      aliases: ROUTE_ALIASES[id],
      icon,
      badge: SCOPE_LABEL[scope],
      primaryLabel: `Open ${SCOPE_LABEL[scope]} settings`,
      run: () => openSettings(destination),
    };
  };

  const entries = (['project', 'application', 'account'] as const).flatMap((scope) =>
    getSettingsRoutesForScope(scope, context, extensionRoutes)
      .map((route) => page(scope, route.id, route.label, route.group, route.icon)));
  const known = new Set(entries.map((entry) => entry.id));
  const providers = extensionProviders
    .map((provider) => page('application', provider.id, provider.name, 'Agent Providers', 'smart_toy'))
    .filter((entry) => !known.has(entry.id));
  return [...entries, ...providers];
}

export const notificationEntryId = (id: NotificationControlId) => `setting:notifications:${id}`;

export function buildNotificationEntries(
  settings: NotificationSettings,
  update: (changes: Partial<NotificationSettings>) => void,
  openSettings: OpenSettings,
): PaletteEntry[] {
  return (Object.keys(NOTIFICATION_CONTROLS) as NotificationControlId[]).map((id) => {
    const control = NOTIFICATION_CONTROLS[id];
    const required = control.requires ? NOTIFICATION_CONTROLS[control.requires] : undefined;
    const blocked = required !== undefined && required.value(settings) !== 'on';
    const options = control.options(settings);
    const value = control.value(settings);
    return {
      id: notificationEntryId(id),
      source: 'settings',
      title: control.title,
      subtitle: blocked
        ? `Application › Notifications · Requires ${required.title}`
        : `Application › Notifications · ${control.description}`,
      aliases: control.aliases,
      icon: 'tune',
      badge: options.find((option) => option.value === value)?.label ?? value,
      primaryLabel: blocked ? `Go to ${required.title}` : 'Choose value…',
      leadsTo: blocked && control.requires ? notificationEntryId(control.requires) : undefined,
      picker: blocked ? undefined : {
        options,
        value,
        apply: (next) => {
          update(control.update(next));
          control.afterChange?.(next);
        },
      },
      // The panel hides a blocked control, so reveal what it is waiting for.
      openInSettings: () => openSettings(
        { scope: 'application', category: 'notifications' },
        blocked ? required.anchor : control.anchor,
      ),
    };
  });
}
