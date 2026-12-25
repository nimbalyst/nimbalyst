import { useEffect, useMemo, useState } from 'react';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { themeIdAtom } from '@nimbalyst/runtime/store';
import { getShortcutChord, type ShortcutId } from '../../../../shared/shortcutRegistry';
import { getShortcutDisplay } from '../../../../shared/KeyboardShortcuts';
import {
  executeCommand,
  getRegisteredCommands,
  getRegisteredKeybindings,
  subscribeToCommandRegistry,
} from '../../../extensions/commands/ExtensionCommandRegistry';
import { getAllAvailableThemesAsync } from '../../../hooks/useTheme';
import { isShortcutOff } from '../../../keyboard/isShortcut';
import { newWorktreeRequestAtom } from '../../../store/atoms/appCommands';
import {
  advancedSettingsAtom,
  aiProviderSettingsAtom,
  developerModeAtom,
  notificationSettingsAtom,
} from '../../../store/atoms/appSettings';
import { dbActiveBackendAtom } from '../../../store/atoms/dbMigration';
import { teamsConfiguredAtom } from '../../../store/atoms/settingsDomains';
import { openSettingsCommandAtom } from '../../../store/atoms/settingsNavigation';
import { themeListChangedVersionAtom } from '../../../store/atoms/themeList';
import { windowMenuBarAtom } from '../../../store/atoms/windowMenu';
import { shouldShowDirectChatProviderSettings } from '../../../utils/chatProviderVisibility';
import { getFileName } from '../../../utils/pathUtils';
import { applySettingEditAtom, settingEditsAtom, settingSwitchesAtom } from '../../Settings/settingsEdits';
import { toSettingsRoute, useExtensionSettingsRoutes } from '../../Settings/ExtensionSettingsRoutes';
import { buildMenuEntries } from './menuCommands';
import { buildSettingControlEntries, buildSettingsRouteEntries, type OpenSettings } from './settingsEntries';
import type { PaletteEntry } from './types';

const isMac = typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac');

const activeShortcut = (id: ShortcutId) =>
  isShortcutOff(id) ? undefined : getShortcutDisplay(getShortcutChord(id));

/** `ctrl+shift+g`, as extension manifests write it, in display form. */
const extensionShortcut = (key: string) =>
  getShortcutDisplay(key.split('+').map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join('+'));

function useThemeList() {
  const version = useAtomValue(themeListChangedVersionAtom);
  const [themes, setThemes] = useState<Array<{ id: string; name: string; isDark: boolean }>>([]);
  useEffect(() => {
    let cancelled = false;
    void getAllAvailableThemesAsync().then((list) => { if (!cancelled) setThemes(list); });
    return () => { cancelled = true; };
  }, [version]);
  return themes;
}

function useExtensionAgentProviders() {
  const [providers, setProviders] = useState<Array<{ id: string; name: string }>>([]);
  useEffect(() => {
    let cancelled = false;
    window.electronAPI.invoke('agent-providers:list')
      .then((result: { success?: boolean; data?: Array<{ id: string; name: string }> } | undefined) => {
        if (!cancelled && result?.success && Array.isArray(result.data)) setProviders(result.data);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);
  return providers;
}

function useExtensionCommands() {
  const [commands, setCommands] = useState(getRegisteredCommands);
  useEffect(() => {
    const refresh = () => setCommands(getRegisteredCommands());
    refresh();
    return subscribeToCommandRegistry(refresh);
  }, []);
  return commands;
}

/** Everything the palette can run or change, before any search is applied. */
export function useCommandEntries(workspacePath: string, nothingSelected: boolean): PaletteEntry[] {
  const store = useStore();
  const menuBar = useAtomValue(windowMenuBarAtom);
  const notifications = useAtomValue(notificationSettingsAtom);
  const edits = useAtomValue(settingEditsAtom);
  const switches = useAtomValue(settingSwitchesAtom);
  const applyEdit = useSetAtom(applySettingEditAtom);
  const setOpenSettings = useSetAtom(openSettingsCommandAtom);
  const developerMode = useAtomValue(developerModeAtom);
  const teamsConfigured = useAtomValue(teamsConfiguredAtom);
  const pgliteActive = useAtomValue(dbActiveBackendAtom) === 'pglite';
  const { showDirectChatProviders: revealDirectChat } = useAtomValue(advancedSettingsAtom);
  const showDirectChatProviders = shouldShowDirectChatProviderSettings(
    revealDirectChat,
    useAtomValue(aiProviderSettingsAtom),
  );
  const extensionRoutes = useExtensionSettingsRoutes();
  const extensionProviders = useExtensionAgentProviders();
  const extensionCommands = useExtensionCommands();
  const themes = useThemeList();
  const themeId = useAtomValue(themeIdAtom);

  return useMemo(() => {
    const openSettings: OpenSettings = (destination, anchor, fallbackAnchor) => setOpenSettings({
      category: destination.category,
      scope: destination.scope,
      destination,
      anchor,
      fallbackAnchor,
      focusControl: anchor !== undefined,
      timestamp: Date.now(),
    });

    const actions: PaletteEntry[] = [
      {
        id: 'action:new-worktree',
        source: 'actions',
        title: 'New Worktree…',
        subtitle: 'Git',
        aliases: ['worktree', 'branch'],
        icon: 'account_tree',
        shortcut: activeShortcut('window.newWorktree'),
        primaryLabel: 'New Worktree…',
        run: () => store.set(newWorktreeRequestAtom, (version) => version + 1),
      },
      {
        id: 'action:change-theme',
        source: 'actions',
        title: 'Change Theme…',
        subtitle: 'Appearance',
        aliases: ['theme', 'dark mode', 'light mode', 'colors', 'appearance'],
        icon: 'palette',
        badge: themes.find((theme) => theme.id === themeId)?.name,
        primaryLabel: 'Choose theme…',
        picker: {
          options: themes.map((theme) => ({ value: theme.id, label: theme.name })),
          value: themeId,
          apply: (id) => {
            const theme = themes.find((candidate) => candidate.id === id);
            if (theme) window.electronAPI.send('set-theme', theme.id, theme.isDark);
          },
        },
        openInSettings: () => openSettings({ scope: 'application', category: 'themes' }),
      },
      {
        id: 'action:test-completion-sound',
        source: 'actions',
        title: 'Test Completion Sound',
        subtitle: 'Play the current sound once',
        icon: 'volume_up',
        primaryLabel: 'Play',
        run: () => window.electronAPI.invoke(
          'completion-sound:test',
          notifications.completionSoundType,
          notifications.completionSoundVolume,
        ),
      },
    ];

    const keybindings = getRegisteredKeybindings();
    const extensions = extensionCommands.map<PaletteEntry>((command) => {
      const binding = keybindings.find((candidate) => candidate.commandId === command.id);
      return {
        id: `extension:${command.id}`,
        source: 'actions',
        title: command.title,
        subtitle: 'Extension',
        icon: 'extension',
        shortcut: binding && extensionShortcut(binding.key),
        primaryLabel: 'Run',
        run: () => {
          if (!executeCommand(command.id)) throw new Error(`"${command.title}" is not available right now.`);
        },
      };
    });

    const context = { developerMode, showDirectChatProviders, teamsConfigured, pgliteActive };
    const projectName = getFileName(workspacePath);
    return [
      ...buildSettingControlEntries({
        context, workspacePath, projectName, edits, switches, applyEdit, openSettings,
      }),
      ...buildSettingsRouteEntries({
        context,
        extensionRoutes: extensionRoutes.map(toSettingsRoute),
        extensionProviders,
        workspacePath,
        projectName,
        openSettings,
      }),
      ...actions,
      ...extensions,
      ...buildMenuEntries(menuBar, isMac, nothingSelected),
    ];
  }, [
    store, menuBar, notifications, edits, switches, applyEdit, setOpenSettings, developerMode, teamsConfigured,
    pgliteActive, showDirectChatProviders, extensionRoutes, extensionProviders, extensionCommands, themes,
    themeId, workspacePath, nothingSelected,
  ]);
}
