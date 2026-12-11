/**
 * The application shortcut registry: one id per entry of `KeyboardShortcuts`,
 * its label, and whether the user can turn it off. Read by the application
 * menu (accelerators), the renderer's global key handlers (`matchesShortcut`)
 * and the Keyboard Shortcuts dialog.
 *
 * Turning a shortcut off is per id, never per chord: several ids share a chord
 * on purpose (Cmd+N for New File and New Session, Cmd+K for Agent Mode and the
 * org window's New Message). A turned-off id never runs its action from a key
 * press by any route, and the key reaches the focused element untouched.
 *
 * Out of the registry on purpose: editor-internal shortcuts (Lexical's
 * ShortcutsPlugin), extension manifest keybindings, keys that only act inside
 * an open dialog or menu, tracker-local keys and the terminal's own keys.
 */

import { KeyboardShortcuts } from './KeyboardShortcuts';

type Table = typeof KeyboardShortcuts;

export type ShortcutId = {
  [G in keyof Table]: `${G & string}.${keyof Table[G] & string}`
}[keyof Table];

export interface ShortcutInfo {
  label: string;
  /** False for the system editing items, which are not Nimbalyst shortcuts. */
  configurable?: false;
  /** A hidden alternate chord of another entry; it follows that entry's on/off state. */
  aliasOf?: ShortcutId;
}

export const SHORTCUT_INFO: Record<ShortcutId, ShortcutInfo> = {
  'file.newFile': { label: 'New File' },
  'file.newSession': { label: 'New Session' },
  'file.sessionLaunchPopup': { label: 'Launch Session Popup' },
  'file.trackerQuickCreate': { label: 'New Tracker Item' },
  'file.newBrowserTab': { label: 'New Browser Tab' },
  'file.open': { label: 'Open File' },
  'file.save': { label: 'Save' },
  'file.closeTab': { label: 'Close Tab' },
  'file.reopenClosedTab': { label: 'Reopen Closed Tab' },
  'file.closeProject': { label: 'Close Project' },
  'file.quit': { label: 'Quit' },

  'edit.undo': { label: 'Undo', configurable: false },
  'edit.redo': { label: 'Redo', configurable: false },
  'edit.cut': { label: 'Cut', configurable: false },
  'edit.copy': { label: 'Copy', configurable: false },
  'edit.copyMarkdown': { label: 'Copy as Markdown' },
  'edit.paste': { label: 'Paste', configurable: false },
  'edit.pasteAsText': { label: 'Paste as Text' },
  'edit.selectAll': { label: 'Select All', configurable: false },
  'edit.find': { label: 'Find' },
  'edit.findNext': { label: 'Find Next' },
  'edit.findPrevious': { label: 'Find Previous' },
  'edit.findAndReplace': { label: 'Find and Replace' },
  'edit.viewHistory': { label: 'View Local History' },
  'edit.viewFolderHistory': { label: 'View Folder History' },
  'edit.approve': { label: 'Approve Current Action' },
  'edit.reject': { label: 'Reject Current Action' },

  'view.filesMode': { label: 'Files Mode' },
  'view.agentMode': { label: 'Agent Mode' },
  'view.toggleAIChat': { label: 'Toggle AI Chat Panel' },
  'view.toggleBottomPanel': { label: 'Toggle Bottom Panel' },
  'view.toggleTerminalPanel': { label: 'Toggle Terminal Panel' },
  'view.toggleCliTerminalDrawer': { label: 'Toggle Claude CLI Terminal Drawer' },
  'view.trackerMode': { label: 'Tracker Mode' },
  'view.collabMode': { label: 'Wiki' },
  'view.orgMode': { label: 'Organization' },
  'view.prReviewMode': { label: 'GitHub' },
  'view.toggleSidebar': { label: 'Toggle Sidebar' },
  'view.toggleExpandedTab': { label: 'Toggle Expanded Tab' },
  'view.navigateBack': { label: 'Navigate Back' },
  'view.navigateForward': { label: 'Navigate Forward' },
  'view.nextTab': { label: 'Next Tab' },
  'view.prevTab': { label: 'Previous Tab' },
  'view.actualSize': { label: 'Actual Size' },
  'view.zoomIn': { label: 'Zoom In' },
  'view.zoomOut': { label: 'Zoom Out' },
  'view.zoomInEquals': { label: 'Zoom In', aliasOf: 'view.zoomIn' },
  'view.zoomInShiftEquals': { label: 'Zoom In', aliasOf: 'view.zoomIn' },
  'view.zoomInNumpad': { label: 'Zoom In', aliasOf: 'view.zoomIn' },
  'view.zoomOutNumpad': { label: 'Zoom Out', aliasOf: 'view.zoomOut' },
  'view.toggleDevTools': { label: 'Toggle Developer Tools' },
  'view.reload': { label: 'Reload' },
  'view.forceReload': { label: 'Force Reload' },
  'view.toggleFullScreen': { label: 'Toggle Full Screen' },

  'window.workspaceManager': { label: 'Project Manager' },
  'window.sessionManager': { label: 'Session Manager' },
  'window.sessionQuickOpen': { label: 'Session Quick Open' },
  'window.promptQuickOpen': { label: 'Prompt Quick Open' },
  'window.contentSearch': { label: 'Content Search' },
  'window.globalSearch': { label: 'Memory Search' },
  'window.teamQuickOpen': { label: 'Team Quick Open' },
  'window.organizationManager': { label: 'Organization Messages' },
  'window.projectQuickOpen': { label: 'Switch Project' },
  'window.kanbanView': { label: 'Session Kanban View' },
  'window.newWorktree': { label: 'New Worktree' },
  'window.aiModels': { label: 'Settings' },
  // A role item: Electron falls back to the role's own accelerator when none is given.
  'window.minimize': { label: 'Minimize', configurable: false },
  'window.switchProject': { label: 'Go to Project 1-9 (project rail)' },
  'window.closeRailProject': { label: 'Close Project (project rail)' },

  'tabs.jumpToTab': { label: 'Go to Tab 1-9' },
  'tabs.previousTab': { label: 'Previous Tab in Tab Bar' },
  'tabs.nextTab': { label: 'Next Tab in Tab Bar' },

  'help.keyboardShortcuts': { label: 'Keyboard Shortcuts' },

  'orgWindow.newMessage': { label: 'New Message' },
  'orgWindow.searchMessages': { label: 'Search Messages' },
  'orgWindow.markAllRead': { label: 'Mark All as Read' },
  'orgWindow.nextConversation': { label: 'Next Conversation' },
  'orgWindow.previousConversation': { label: 'Previous Conversation' },
  'orgWindow.goToInbox': { label: 'Go to Inbox' },

  'dictation.holdToTalk': { label: 'Dictate: hold to talk, tap to toggle (Esc discards)' },

  'developer.refreshFileTree': { label: 'Refresh File Tree' },
};

export const SHORTCUT_IDS = Object.keys(SHORTCUT_INFO) as ShortcutId[];

export function isShortcutId(value: string): value is ShortcutId {
  return Object.prototype.hasOwnProperty.call(SHORTCUT_INFO, value);
}

/** The default chord of `id` in the shared `Cmd+Shift+K` notation. */
export function getShortcutChord(id: ShortcutId): string {
  const [group, name] = id.split('.') as [keyof Table, string];
  return (KeyboardShortcuts[group] as Record<string, string>)[name];
}

export function isShortcutConfigurable(id: ShortcutId): boolean {
  const info = SHORTCUT_INFO[id];
  return info.configurable !== false && !info.aliasOf;
}

/** True when the user turned `id` (or the entry it is an alias of) off. */
export function isShortcutDisabled(id: ShortcutId, disabled: Iterable<string> | undefined): boolean {
  if (!disabled || SHORTCUT_INFO[id].configurable === false) return false;
  const set = disabled instanceof Set ? disabled as ReadonlySet<string> : new Set(disabled);
  const alias = SHORTCUT_INFO[id].aliasOf;
  return set.has(id) || (alias !== undefined && set.has(alias));
}

/** The Electron accelerator for `id`, or undefined while it is turned off. */
export function getShortcutAccelerator(id: ShortcutId, disabled?: Iterable<string>): string | undefined {
  if (isShortcutDisabled(id, disabled)) return undefined;
  return getShortcutChord(id).replace('Cmd', 'CmdOrCtrl');
}

export type ShortcutKeyEvent = Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>;

export interface MatchOptions {
  isMac: boolean;
  disabled?: Iterable<string>;
}

/**
 * The digit 1-9 of a digit-row chord, read from the physical key. `key`
 * carries the typed character, which depends on the layout: on AZERTY the
 * unshifted number row types '&', 'é', ... (#1431). Numpad digits count only
 * while they type a digit, so Ctrl+End with Num Lock off is left alone.
 */
export function shortcutDigit(event: Pick<KeyboardEvent, 'key' | 'code'>): number | null {
  const row = /^Digit([1-9])$/.exec(event.code ?? '');
  if (row) return Number(row[1]);
  const pad = /^Numpad([1-9])$/.exec(event.code ?? '');
  if (pad && event.key === pad[1]) return Number(pad[1]);
  return null;
}

function matchesKey(event: ShortcutKeyEvent, token: string): boolean {
  if (token === '1-9') return shortcutDigit(event) !== null;
  // Physical keys: the backquote's character varies by layout, and Space is
  // matched the way the dictation chord always was.
  if (token === '`') return event.code === 'Backquote';
  if (token === 'Space') return event.code === 'Space';
  if (/^[A-Za-z]$/.test(token)) {
    const letter = token.toLowerCase();
    if (event.key?.toLowerCase() === letter) return true;
    // Option rewrites the character on macOS (Option+M is "µ"), so with Alt
    // held the letter is matched on the physical key as well.
    return event.altKey && event.code === `Key${letter.toUpperCase()}`;
  }
  return event.key === token;
}

/**
 * True when `event` is the chord of `id` and `id` is not turned off.
 *
 * `Cmd` is the app modifier (Command on macOS, Ctrl elsewhere); `Ctrl` is the
 * Control key on every platform. Shift and Alt must match the chord exactly.
 * Matching ignores Control on macOS when the chord is a Command chord, and
 * the Windows key elsewhere, as the handlers this replaces did.
 */
export function matchesShortcut(event: ShortcutKeyEvent, id: ShortcutId, { isMac, disabled }: MatchOptions): boolean {
  if (isShortcutDisabled(id, disabled)) return false;
  const tokens = getShortcutChord(id).split('+');
  const key = tokens.pop() ?? '';
  const wantApp = tokens.includes('Cmd');
  const wantCtrl = tokens.includes('Ctrl');
  const wantAlt = tokens.includes('Alt') || tokens.includes('Option');
  const wantShift = tokens.includes('Shift');

  if (event.shiftKey !== wantShift || event.altKey !== wantAlt) return false;
  if (isMac) {
    if (event.metaKey !== wantApp) return false;
    if (wantCtrl ? !event.ctrlKey : (!wantApp && event.ctrlKey)) return false;
  } else {
    if (event.ctrlKey !== (wantApp || wantCtrl)) return false;
    if (!wantApp && !wantCtrl && event.metaKey) return false;
  }
  return matchesKey(event, key);
}
