import { shortcutKey } from '@nimbalyst/runtime/utils/shortcutKey';
import { isShortcutDisabled, type ShortcutId } from '../../shared/shortcutRegistry';

export type QuickOpenKeyTab = 'commands' | 'projects' | 'in-files' | 'prompts' | 'search' | 'team' | 'files' | 'sessions';

type TabKeyEvent = Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey'> & Partial<Pick<KeyboardEvent, 'code' | 'altKey'>>;

/** The global quick-open chords and the tab each one selects while the dialog is open. */
const TAB_KEYS: ReadonlyArray<{ shift: boolean; letters: readonly string[]; tab: QuickOpenKeyTab; id: ShortcutId }> = [
  { shift: true, letters: ['P', 'p'], tab: 'commands', id: 'window.commandPalette' },
  { shift: false, letters: ['p'], tab: 'projects', id: 'window.projectQuickOpen' },
  { shift: true, letters: ['F', 'f'], tab: 'in-files', id: 'window.contentSearch' },
  { shift: true, letters: ['L', 'l'], tab: 'prompts', id: 'window.promptQuickOpen' },
  { shift: true, letters: ['O', 'o'], tab: 'search', id: 'window.globalSearch' },
  { shift: true, letters: ['D', 'd'], tab: 'team', id: 'window.teamQuickOpen' },
  { shift: false, letters: ['o'], tab: 'files', id: 'file.open' },
  { shift: false, letters: ['l'], tab: 'sessions', id: 'window.sessionQuickOpen' },
];

/**
 * The tab a global quick-open chord jumps to while the dialog is open, or
 * null. A chord turned off in the Keyboard Shortcuts dialog jumps nowhere and
 * the key is left alone, the same as when the dialog is closed (#1677).
 */
export function quickOpenTabForKey(
  event: TabKeyEvent,
  isMac: boolean,
  disabled: Iterable<string> | undefined,
): QuickOpenKeyTab | null {
  const isAppModifier = isMac ? event.metaKey : event.ctrlKey;
  if (!isAppModifier) return null;
  const key = shortcutKey(event);
  const entry = TAB_KEYS.find(candidate => candidate.shift === event.shiftKey && candidate.letters.includes(key));
  if (!entry || isShortcutDisabled(entry.id, disabled, isMac)) return null;
  return entry.tab;
}
