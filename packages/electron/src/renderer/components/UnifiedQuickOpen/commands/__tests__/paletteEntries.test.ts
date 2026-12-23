// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NotificationSettings } from '../../../../store/atoms/appSettings';
import type { SerializedMenuBar } from '../../../../../shared/menuBar';
import { buildMenuEntries, formatMenuShortcut, runMenuCommand } from '../menuCommands';
import { rankPaletteEntries } from '../rankPaletteEntries';
import { buildNotificationEntries, buildSettingsRouteEntries } from '../settingsEntries';
import type { PaletteEntry } from '../types';

const notifications: NotificationSettings = {
  completionSoundEnabled: true,
  completionSoundType: 'bell',
  completionSoundCustomName: null,
  completionSoundVolume: 100,
  osNotificationsEnabled: false,
  notifyWhenFocused: false,
  sessionBlockedNotificationsEnabled: true,
};

const menuBar = (revision = 1, extra: SerializedMenuBar['items'] = []): SerializedMenuBar => ({
  revision,
  inWindow: false,
  items: [
    ...extra,
    {
      id: `${extra.length}`, label: 'View', type: 'submenu', enabled: true, submenu: [
        { id: `${extra.length}.0`, label: 'Command Palette...', type: 'normal', enabled: true },
        { id: `${extra.length}.1`, label: 'Zoom In', type: 'normal', enabled: true, acceleratorLabel: 'Cmd++' },
        { id: `${extra.length}.2`, label: 'Not now', type: 'normal', enabled: false },
        {
          id: `${extra.length}.3`, label: 'Theme', type: 'submenu', enabled: true, submenu: [
            { id: `${extra.length}.3.0`, label: 'Light', type: 'radio', enabled: true },
            { id: `${extra.length}.3.1`, label: 'System', type: 'radio', enabled: true, checked: true },
          ],
        },
      ],
    },
  ],
});

const routes = () => buildSettingsRouteEntries({
  context: { developerMode: false, showDirectChatProviders: false, teamsConfigured: false },
  extensionRoutes: [],
  extensionProviders: [],
  workspacePath: '/work/app',
  projectName: 'app',
  openSettings: vi.fn(),
});

const actions: PaletteEntry[] = [
  { id: 'a:worktree', source: 'actions', title: 'New Worktree…', aliases: ['worktree'], icon: '', primaryLabel: '' },
  { id: 'a:theme', source: 'actions', title: 'Change Theme…', aliases: ['theme'], icon: '', primaryLabel: '' },
];

function search(query: string, settings = notifications, recents: string[] = []): string[] {
  const entries = [...buildNotificationEntries(settings, vi.fn(), vi.fn()), ...routes(), ...actions];
  return rankPaletteEntries(entries, query, recents).map(({ entry }) => entry.id);
}

describe('palette search', () => {
  it.each(['sound', 'ding', 'mute agent', 'SOUND '])('finds completion sounds for "%s"', (query) => {
    expect(search(query)[0]).toBe('setting:notifications:completion-sounds');
  });

  it.each([
    ['worktree', 'a:worktree'],
    ['theme', 'a:theme'],
    ['sound type', 'setting:notifications:sound-type'],
  ])('puts the plan\'s first result first for "%s"', (query, id) => {
    expect(search(query)[0]).toBe(id);
  });

  it('keeps the two MCP Servers pages apart, with the project named', () => {
    const [project, application] = search('mcp servers');
    expect([project, application]).toEqual([
      'settings:project:project-mcp-servers',
      'settings:application:mcp-servers',
    ]);
    expect(routes().find((entry) => entry.id === project)?.subtitle).toContain('app');
  });

  it('lets recent use break a tie but not beat a better match', () => {
    expect(search('mcp servers', notifications, ['settings:application:mcp-servers'])[0])
      .toBe('settings:application:mcp-servers');
    expect(search('sound', notifications, ['settings:application:notifications'])[0])
      .toBe('setting:notifications:completion-sounds');
  });

  it('returns nothing for letters merely scattered through titles', () => {
    expect(search('zqxv')).toEqual([]);
  });
});

describe('notification settings', () => {
  const find = (settings: NotificationSettings, id: string, update = vi.fn(), open = vi.fn()) =>
    buildNotificationEntries(settings, update, open).find((entry) => entry.id === `setting:notifications:${id}`)!;

  it('changes only the one field', () => {
    const update = vi.fn();
    find(notifications, 'completion-sounds', update).picker!.apply('off');
    expect(update).toHaveBeenCalledExactlyOnceWith({ completionSoundEnabled: false });
  });

  it('leads to the prerequisite, and never turns it on, while the control is hidden', () => {
    const update = vi.fn();
    const open = vi.fn();
    const entry = find({ ...notifications, completionSoundEnabled: false }, 'sound-type', update, open);
    expect(entry.picker).toBeUndefined();
    expect(entry.leadsTo).toBe('setting:notifications:completion-sounds');
    entry.openInSettings!();
    expect(open).toHaveBeenCalledWith(expect.anything(), 'notifications-completion-sounds');
    expect(update).not.toHaveBeenCalled();
  });

  it('offers Custom only once a sound file has been chosen', () => {
    const values = (settings: NotificationSettings) => find(settings, 'sound-type').picker!.options.map((o) => o.value);
    expect(values(notifications)).not.toContain('custom');
    expect(values({ ...notifications, completionSoundCustomName: 'gong.wav' })).toContain('custom');
  });
});

describe('menu commands', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('lists runnable items by label path and leaves out what the palette offers itself', () => {
    expect(buildMenuEntries(menuBar(), true).map(({ id, title }) => [id, title])).toEqual([
      ['menu:View > Zoom In', 'Zoom In'],
      ['menu:View > Theme > System', 'Theme: System'],
    ]);
  });

  it('formats chords for macOS, including a literal plus key', () => {
    expect(formatMenuShortcut('Cmd++', true)).toBe('⌘+');
    expect(formatMenuShortcut('Control+Cmd+F', true)).toBe('⌃⌘F');
    expect(formatMenuShortcut('Ctrl+Shift+P', false)).toBe('Ctrl+Shift+P');
    expect(formatMenuShortcut(undefined, true)).toBeUndefined();
  });

  it('follows an item that moved when the menu was rebuilt while it was being run', async () => {
    const moved = menuBar(2, [{ id: '0', label: 'File', type: 'submenu', enabled: true, submenu: [] }]);
    const getWindowMenuBar = vi.fn().mockResolvedValueOnce(menuBar(1)).mockResolvedValueOnce(moved);
    const invokeWindowMenuItem = vi.fn()
      .mockResolvedValueOnce({ invoked: false, staleRevision: true })
      .mockResolvedValueOnce({ invoked: true });
    vi.stubGlobal('window', { electronAPI: { getWindowMenuBar, invokeWindowMenuItem } });

    await runMenuCommand('menu:View > Zoom In', 'Zoom In');

    expect(invokeWindowMenuItem.mock.calls).toEqual([['0.1', 1], ['1.1', 2]]);
  });

  it('reports an item that is gone instead of running a different one', async () => {
    const invokeWindowMenuItem = vi.fn();
    vi.stubGlobal('window', {
      electronAPI: { getWindowMenuBar: vi.fn().mockResolvedValue(menuBar()), invokeWindowMenuItem },
    });
    await expect(runMenuCommand('menu:View > Gone', 'Gone')).rejects.toThrow('Gone');
    expect(invokeWindowMenuItem).not.toHaveBeenCalled();
  });
});
