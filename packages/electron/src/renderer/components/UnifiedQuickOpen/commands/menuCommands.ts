import type { SerializedMenuBar, SerializedMenuItem } from '../../../../shared/menuBar';
import { getShortcutDisplay } from '../../../../shared/KeyboardShortcuts';
import type { PaletteEntry } from './types';

export interface MenuCommand {
  /** Built from labels, so it survives menu rebuilds, unlike `item.id`. */
  id: string;
  title: string;
  path: string;
  item: SerializedMenuItem;
}

/** Offered by the palette in another form, or meaningless from inside it. */
const EXCLUDED = new Set([
  'View > Command Palette...',
  // Change Theme lists every installed theme. "System" stays: it is not one.
  'View > Theme > Light',
  'View > Theme > Dark',
  'View > Theme > Crystal Dark',
  // The File menu has it too.
  'Developer > New Extension Project...',
  // Tools for working on Nimbalyst itself. They stay in the Developer menu.
  'Developer > Developer Dashboard',
  'Developer > Diff Ergonomics Test Harness',
  'Developer > Database Browser',
]);

/** Submenus cut down to the commands named for them. */
const KEPT_IN_SUBMENU: Record<string, readonly string[]> = {
  // The Projects tab lists projects.
  'File > Recent Projects': ['Clear Recent Projects'],
  // Replays of onboarding, for working on Nimbalyst itself.
  'Developer > Show Dialogs': [],
  'Developer > Show Walkthroughs': [],
  'Developer > Show Tips': [],
};
/** Open projects, also in the Projects tab. Runs from the heading to the next separator. */
const PROJECT_SECTIONS = new Set(['Window > Open Projects']);

const ALIASES: Record<string, readonly string[]> = {
  'File > Launch New Session...': ['new session', 'new agent', 'start session', 'ask agent'],
  'View > Toggle AI Chat Panel': ['chat', 'assistant'],
  'View > Toggle Full Screen': ['fullscreen', 'maximize'],
  'View > Theme > System': ['auto theme', 'follow system'],
  'Window > Projects': ['project manager', 'start page'],
  'Window > Switch Project': ['open recent project', 'change project'],
  'Window > Content Search': ['find in files', 'search in files', 'grep'],
  'Help > Keyboard Shortcuts': ['hotkeys', 'keybindings', 'key bindings'],
  'Help > Send Feedback...': ['report bug', 'bug report', 'feature request'],
};

/** The settings item sits in the app's own menu on macOS and in File elsewhere. */
const SETTINGS_ALIASES = ['preferences', 'options'];

/** These act on the selection the user had before opening the palette. */
const NEEDS_SELECTION = new Set(['menu:Edit > Cut', 'menu:Edit > Copy']);

/** Every item that can be run right now. Disabled items include section headings. */
export function listMenuCommands(menuBar: SerializedMenuBar): MenuCommand[] {
  const commands: MenuCommand[] = [];
  const seen = new Map<string, number>();

  const visit = (items: readonly SerializedMenuItem[], parents: readonly string[]) => {
    let inProjectSection = false;
    for (const item of items) {
      if (item.type === 'separator') inProjectSection = false;
      else if (PROJECT_SECTIONS.has([...parents, item.label].join(' > '))) inProjectSection = true;
      if (inProjectSection || item.type === 'separator' || !item.enabled || !item.label) continue;
      const path = [...parents, item.label];
      const key = path.join(' > ');
      if (item.type === 'submenu') {
        const kept = KEPT_IN_SUBMENU[key];
        visit((item.submenu ?? []).filter((child) => !kept || kept.includes(child.label)), path);
        continue;
      }
      // `Services` is an empty submenu, which serializes as a plain item.
      if (parents.length === 0 || item.label === 'Services' || EXCLUDED.has(key)) continue;
      // Two windows can share a title. Number them, so each keeps its own id.
      const count = (seen.get(key) ?? 0) + 1;
      seen.set(key, count);
      commands.push({
        id: `menu:${key}${count > 1 ? `#${count}` : ''}`,
        title: parents.length > 1 ? `${parents.slice(1).join(' > ')}: ${item.label}` : item.label,
        path: parents.join(' > '),
        item,
      });
    }
  };
  visit(menuBar.items, []);
  return commands;
}

/** The menu's `Cmd+Shift+P` label in the notation the rest of the app shows. */
export function formatMenuShortcut(label: string | undefined, isMac: boolean): string | undefined {
  if (!label || !isMac) return label;
  // A literal plus key ends the label; the separator is a plus as well.
  const plusKey = label.endsWith('++');
  const chord = (plusKey ? label.slice(0, -2) : label).replace('Control', 'Ctrl');
  return getShortcutDisplay(chord, true) + (plusKey ? '+' : '');
}

/**
 * Run a menu command by its stable id. The menu is read again first: it may
 * have been rebuilt since the palette listed it, and the index paths main
 * accepts are only valid for the revision they came with.
 */
export async function runMenuCommand(id: string, title: string): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const menuBar = await window.electronAPI.getWindowMenuBar();
    const command = listMenuCommands(menuBar).find((candidate) => candidate.id === id);
    if (!command) break;
    const result = await window.electronAPI.invokeWindowMenuItem(command.item.id, menuBar.revision);
    if (result.invoked) return;
    if (!result.staleRevision) break;
  }
  throw new Error(`"${title}" is not available right now.`);
}

export function buildMenuEntries(menuBar: SerializedMenuBar, isMac: boolean, nothingSelected = false): PaletteEntry[] {
  return listMenuCommands(menuBar).map(({ id, title, path, item }) => ({
    id,
    source: 'actions',
    title,
    subtitle: path,
    aliases: item.label === 'Settings...' ? SETTINGS_ALIASES : ALIASES[id.slice('menu:'.length)],
    icon: 'bolt',
    shortcut: formatMenuShortcut(item.acceleratorLabel, isMac),
    badge: item.checked ? 'On' : undefined,
    disabledReason: nothingSelected && NEEDS_SELECTION.has(id) ? 'Select something first' : undefined,
    primaryLabel: 'Run',
    run: () => runMenuCommand(id, title),
  }));
}
