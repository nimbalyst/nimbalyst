// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SettingId } from '../../../Settings/settingsControls';
import type { SettingEdit } from '../../../Settings/settingsEdits';
import type { SerializedMenuBar } from '../../../../../shared/menuBar';
import { buildMenuEntries, formatMenuShortcut, runMenuCommand } from '../menuCommands';
import { groupPaletteEntries, rankPaletteEntries } from '../rankPaletteEntries';
import { buildSettingControlEntries, buildSettingsRouteEntries, type SettingControlEntriesInput } from '../settingsEntries';
import type { PaletteEntry } from '../types';

const onOff = (value: 'on' | 'off'): SettingEdit => ({
  options: [{ value: 'on', label: 'On' }, { value: 'off', label: 'Off' }],
  value,
});

const context = { developerMode: false, showDirectChatProviders: false, teamsConfigured: false };

const controls = (input: Partial<SettingControlEntriesInput> = {}) => buildSettingControlEntries({
  context,
  workspacePath: '/work/app',
  projectName: 'app',
  edits: { 'notifications.completion-sounds': onOff('on') },
  switches: { 'notifications.completion-sounds': true },
  applyEdit: vi.fn(),
  openSettings: vi.fn(),
  ...input,
});
const control = (id: SettingId, input: Partial<SettingControlEntriesInput> = {}) =>
  controls(input).find((entry) => entry.id === `setting:${id}`);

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
  context,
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

function search(query: string, recents: string[] = []): string[] {
  const entries = [...controls(), ...routes(), ...actions];
  return rankPaletteEntries(entries, query, recents).map(({ entry }) => entry.id);
}

describe('palette search', () => {
  it.each(['sound', 'ding', 'mute agent', 'SOUND '])('finds completion sounds for "%s"', (query) => {
    expect(search(query)[0]).toBe('setting:notifications.completion-sounds');
  });

  it.each([
    ['worktree', 'a:worktree'],
    ['theme', 'a:theme'],
    ['sound type', 'setting:notifications.sound-type'],
    ['spellcheck', 'setting:advanced.spellcheck'],
    ['telemetry', 'setting:advanced.usage-data'],
    ['branch base', 'setting:project-worktrees.default-base'],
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
    expect(search('mcp servers', ['settings:application:mcp-servers'])[0])
      .toBe('settings:application:mcp-servers');
    expect(search('sound', ['settings:application:notifications'])[0])
      .toBe('setting:notifications.completion-sounds');
  });

  it('returns nothing for letters merely scattered through titles', () => {
    expect(search('zqxv')).toEqual([]);
  });
});

describe('palette list', () => {
  const entries = () => [...controls(), ...routes(), ...actions];
  const listed = (query: string, recents: string[] = []) =>
    groupPaletteEntries(entries(), query, recents).groups.map((group) => ({
      key: group.key,
      ids: group.entries.map((entry) => entry.id),
    }));

  it('holds every entry once before anything is typed, recently used first', () => {
    const groups = listed('', ['a:theme', 'gone:since-last-run']);
    expect(groups.map((group) => group.key)).toEqual(['recent', 'actions', 'settings']);
    expect(groups[0].ids).toEqual(['a:theme']);
    expect(groups[1].ids).toEqual(['a:worktree']);
    expect(groups.flatMap((group) => group.ids).sort()).toEqual(entries().map((entry) => entry.id).sort());
  });

  it('holds every match of a search, the group with the best one first', () => {
    const settings = rankPaletteEntries(entries(), 'application').filter(({ entry }) => entry.source === 'settings');
    // More than the six a group used to be cut to.
    expect(settings.length).toBeGreaterThan(6);
    expect(listed('application')[0]).toEqual({ key: 'settings', ids: settings.map(({ entry }) => entry.id) });
    expect(listed('worktree')[0].key).toBe('actions');
  });
});

describe('individual settings', () => {
  it('open on their page at the control, with the switch it waits for as the fallback', () => {
    const openSettings = vi.fn();
    void control('voice-mode.voice', { openSettings })!.run!();
    expect(openSettings).toHaveBeenCalledExactlyOnceWith(
      { scope: 'application', category: 'voice-mode' }, 'voice-mode.voice', 'voice-mode.button',
    );
  });

  it('of a project open for the project in this window', () => {
    const openSettings = vi.fn();
    void control('project-worktrees.default-base', { openSettings })!.run!();
    expect(openSettings.mock.calls[0][0]).toEqual({
      scope: 'project', category: 'project-worktrees', target: { kind: 'workspace', workspacePath: '/work/app' },
    });
  });

  it('are left out while the sidebar does not list their page', () => {
    expect(control('openai.enabled')).toBeUndefined();
    expect(control('openai.enabled', { context: { ...context, showDirectChatProviders: true } })).toBeDefined();
  });

  it('lead to the switch, and never turn it on, while it hides them', () => {
    const applyEdit = vi.fn();
    const openSettings = vi.fn();
    const entry = control('notifications.sound-type', {
      edits: { 'notifications.completion-sounds': onOff('off'), 'notifications.sound-type': onOff('on') },
      switches: { 'notifications.completion-sounds': false },
      applyEdit,
      openSettings,
    })!;
    expect(entry.picker).toBeUndefined();
    expect(entry.leadsTo).toBe('setting:notifications.completion-sounds');
    expect(entry.subtitle).toContain('Requires Completion Sounds');
    entry.openInSettings!();
    expect(openSettings).toHaveBeenCalledWith(expect.anything(), 'notifications.completion-sounds', undefined);
    expect(applyEdit).not.toHaveBeenCalled();
  });

  it('open on the page when the switch hiding them can only be changed there', () => {
    const openSettings = vi.fn();
    const entry = control('advanced.unlimited-projects', {
      edits: { 'advanced.unlimited-projects': onOff('off') },
      switches: { 'advanced.multi-project': false },
      openSettings,
    })!;
    expect(entry.leadsTo).toBeUndefined();
    void entry.run!();
    expect(openSettings).toHaveBeenCalledWith(expect.anything(), 'advanced.multi-project', undefined);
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

  it('leaves the lists of recent and open projects to the Projects tab', () => {
    const item = (label: string, extra: Partial<SerializedMenuBar['items'][number]> = {}) =>
      ({ id: label, label, type: 'normal' as const, enabled: true, ...extra });
    const separator = item('', { type: 'separator' });
    const projects: SerializedMenuBar = {
      revision: 1,
      inWindow: false,
      items: [
        item('File', {
          type: 'submenu',
          submenu: [item('Recent Projects', {
            type: 'submenu',
            submenu: [item('alpha'), item('beta'), separator, item('Clear Recent Projects')],
          })],
        }),
        item('Window', {
          type: 'submenu',
          submenu: [
            item('Minimize'), separator,
            item('Open Projects', { enabled: false }), item('alpha', { type: 'checkbox' }), separator,
            item('Open Documents', { enabled: false }), item('Untitled', { type: 'checkbox' }),
          ],
        }),
      ],
    };
    expect(buildMenuEntries(projects, true).map(({ id }) => id)).toEqual([
      'menu:File > Recent Projects > Clear Recent Projects',
      'menu:Window > Minimize',
      'menu:Window > Untitled',
    ]);
  });

  it('leaves tools for working on Nimbalyst itself in the Developer menu', () => {
    const item = (label: string, submenu?: SerializedMenuBar['items']) =>
      ({ id: label, label, type: submenu ? 'submenu' as const : 'normal' as const, enabled: true, submenu });
    const developer: SerializedMenuBar = {
      revision: 1,
      inWindow: false,
      items: [item('Developer', [
        item('Reload'),
        item('Developer Dashboard'),
        item('Show Dialogs', [item('Show Splash Screen')]),
        item('Show Walkthroughs', [item('Plan Mode')]),
        item('Show Tips', [item('Dictation'), item('Reset All Tips')]),
        item('Database Browser'),
        item('Open Main Log'),
      ])],
    };
    expect(buildMenuEntries(developer, true).map(({ title }) => title)).toEqual(['Reload', 'Open Main Log']);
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
