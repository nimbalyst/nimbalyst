import {
  requiredSetting,
  SETTING_IDS,
  SETTINGS_CONTROLS,
  settingExistsHere,
  settingRoute,
  type SettingId,
} from '../../Settings/settingsControls';
import type { SettingEdit } from '../../Settings/settingsEdits';
import {
  getSettingsRoutesForScope,
  type ExtensionSettingsRoute,
  type SettingsAvailabilityContext,
  type SettingsDestination,
  type SettingsRoute,
  type SettingsScope,
} from '../../Settings/settingsRoutes';
import type { PaletteEntry } from './types';

/** `fallback` is shown instead when the page is not showing `anchor`. */
export type OpenSettings = (destination: SettingsDestination, anchor?: SettingId, fallback?: SettingId) => void;

const destinationFor = (scope: SettingsScope, category: string, workspacePath: string) =>
  (scope === 'project'
    ? { scope, category, target: { kind: 'workspace', workspacePath } }
    : { scope, category }) as SettingsDestination;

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
    const destination = destinationFor(scope, id, workspacePath);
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

export const settingEntryId = (id: SettingId) => `setting:${id}`;

export interface SettingControlEntriesInput {
  context: SettingsAvailabilityContext;
  workspacePath: string;
  projectName: string;
  /** Settings that can be changed here. All others open on their page. */
  edits: Partial<Record<SettingId, SettingEdit>>;
  /** Known on/off state of the switches other settings wait for. */
  switches: Partial<Record<SettingId, boolean>>;
  applyEdit: (id: SettingId, value: string) => Promise<void>;
  openSettings: OpenSettings;
}

/** One entry per individual setting on the pages the settings sidebar lists right now. */
export function buildSettingControlEntries({
  context,
  workspacePath,
  projectName,
  edits,
  switches,
  applyEdit,
  openSettings,
}: SettingControlEntriesInput): PaletteEntry[] {
  const routes = new Map<string, SettingsRoute>((['project', 'application', 'account'] as const)
    .flatMap((scope) => getSettingsRoutesForScope(scope, context))
    .map((route) => [route.id, route]));

  return SETTING_IDS.flatMap((id): PaletteEntry[] => {
    const route = routes.get(settingRoute(id));
    if (!route || !settingExistsHere(id)) return [];

    const { title, aliases, needs } = SETTINGS_CONTROLS[id];
    const required = requiredSetting(id);
    const requiredTitle = required && SETTINGS_CONTROLS[required].title;
    const blocked = required !== undefined && switches[required] === false;
    // A switch whose state is not known here may be off, so it is still named.
    const waitsFor = [
      ...(required && switches[required] !== true ? [requiredTitle] : []),
      ...(needs ? [needs] : []),
    ].join(' and ');
    const edit = blocked ? undefined : edits[id];
    const open = () => openSettings(
      destinationFor(route.scope, route.id, workspacePath),
      blocked ? required : id,
      blocked ? undefined : required,
    );

    return [{
      id: settingEntryId(id),
      source: 'settings',
      title,
      subtitle: [
        `${route.scope === 'project' ? projectName : SCOPE_LABEL[route.scope]} › ${route.label}`,
        ...(waitsFor ? [`Requires ${waitsFor}`] : []),
      ].join(' · '),
      aliases,
      icon: 'tune',
      badge: edit && (edit.options.find((option) => option.value === edit.value)?.label ?? edit.value),
      primaryLabel: blocked ? `Go to ${requiredTitle}` : edit ? 'Choose value…' : 'Open in Settings',
      // Only a switch that can be changed here can be led to; others open on their page.
      leadsTo: blocked && edits[required] ? settingEntryId(required) : undefined,
      picker: edit && { ...edit, apply: (value) => applyEdit(id, value) },
      run: edit ? undefined : open,
      openInSettings: open,
    }];
  });
}
