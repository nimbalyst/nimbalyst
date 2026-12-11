/**
 * Centralized keyboard shortcuts for the application
 * Shared between main and renderer processes
 */

export const KeyboardShortcuts = {
  // File Menu
  file: {
    newFile: 'Cmd+N',
    newSession: 'Cmd+N',
    sessionLaunchPopup: 'Cmd+Shift+N',
    // I for Issue. Cmd+Shift+T would be the natural sibling to Cmd+T (Tracker
    // mode) but it is reopenClosedTab, and displacing that is not worth it.
    trackerQuickCreate: 'Cmd+Shift+I',
    newBrowserTab: 'Cmd+Shift+B',
    open: 'Cmd+O',
    save: 'Cmd+S',
    closeTab: 'Cmd+W',
    reopenClosedTab: 'Cmd+Shift+T',
    closeProject: 'Cmd+Shift+W',
    quit: 'Cmd+Q'
  },

  // Edit Menu
  edit: {
    undo: 'Cmd+Z',
    redo: 'Cmd+Shift+Z',
    cut: 'Cmd+X',
    copy: 'Cmd+C',
    copyMarkdown: 'Cmd+Shift+C',
    paste: 'Cmd+V',
    pasteAsText: 'Cmd+Shift+V',
    selectAll: 'Cmd+A',
    find: 'Cmd+F',
    findNext: 'Cmd+G',
    findPrevious: 'Cmd+Shift+G',
    findAndReplace: 'Cmd+F', // Same as find - both open search/replace bar now
    viewHistory: 'Cmd+Y',
    viewFolderHistory: 'Cmd+Shift+H',
    approve: 'Cmd+Enter',
    reject: 'Cmd+Shift+Backspace'
  },

  // View Menu
  view: {
    // View modes - keep existing shortcuts
    filesMode: 'Cmd+E',
    agentMode: 'Cmd+K',

    // Panels
    toggleAIChat: 'Cmd+Shift+A',
    toggleBottomPanel: 'Cmd+J',
    toggleTerminalPanel: 'Ctrl+`',
    toggleCliTerminalDrawer: 'Ctrl+Shift+`',
    trackerMode: 'Cmd+T',
    collabMode: 'Cmd+D',
    // The project's organization: inbox, rooms and direct messages. Every plain
    // Cmd+letter is already spoken for, and this keeps the organization family
    // together with `window.organizationManager` (Cmd+Alt+O), which still opens
    // the standalone cross-organization window.
    orgMode: 'Cmd+Alt+M',
    prReviewMode: 'Cmd+U',
    toggleSidebar: 'Cmd+B',
    // Expand the active editor tab to fill the window (same action as
    // double-clicking a tab). Matches Zed's workspace::ToggleZoom binding.
    toggleExpandedTab: 'Shift+Escape',

    // Navigation
    navigateBack: 'Cmd+[',
    navigateForward: 'Cmd+]',

    // Tab navigation - use Option instead of Alt for macOS compatibility
    nextTab: 'Cmd+Option+Right',
    prevTab: 'Cmd+Option+Left',

    // Zoom
    actualSize: 'Cmd+0',
    zoomIn: 'Cmd+Plus',
    zoomOut: 'Cmd+-',
    // Hidden menu aliases of Zoom In / Zoom Out: `=` without Shift, the numpad
    // keys. Each follows its primary entry when that is turned off (#205).
    zoomInEquals: 'Cmd+=',
    zoomInShiftEquals: 'Cmd+Shift+=',
    zoomInNumpad: 'Cmd+numadd',
    zoomOutNumpad: 'Cmd+numsub',

    // Developer tools
    toggleDevTools: 'Cmd+Alt+I',
    reload: 'Cmd+R',
    forceReload: 'Cmd+Shift+R',

    // Full screen - platform-specific (F11 is standard on Windows/Linux)
    toggleFullScreen: process.platform === 'darwin' ? 'Ctrl+Cmd+F' : 'F11'
  },

  // Window Menu
  window: {
    workspaceManager: 'Cmd+P',
    sessionManager: 'Cmd+Shift+H',
    sessionQuickOpen: 'Cmd+L',
    promptQuickOpen: 'Cmd+Shift+L',
    contentSearch: 'Cmd+Shift+F',
    globalSearch: 'Cmd+Shift+O',
    teamQuickOpen: 'Cmd+Shift+D',
    organizationManager: 'Cmd+Alt+O',
    projectQuickOpen: 'Cmd+Shift+P',
    kanbanView: 'Cmd+Shift+K',
    newWorktree: 'Cmd+Alt+W',
    aiModels: 'Cmd+,',
    minimize: 'Cmd+M',
    // Renderer-only, while the project rail shows several projects. `1-9`
    // is the physical digit key (#1431).
    switchProject: 'Cmd+1-9',
    closeRailProject: 'Cmd+Shift+W'
  },

  // A mode's editor tab bar (renderer-only).
  tabs: {
    jumpToTab: 'Cmd+1-9',
    previousTab: 'Cmd+Shift+[',
    nextTab: 'Cmd+Shift+]'
  },

  help: {
    keyboardShortcuts: 'Cmd+/'
  },

  // Messages Menu — organization window only.
  //
  // The application menu is a single global menu, so these accelerators are
  // only attached while the organization window is the focused window (see the
  // Messages menu in ApplicationMenu.ts). `newMessage` and `searchMessages`
  // deliberately reuse `view.agentMode` and `edit.find`: both of those commands
  // are meaningless in the organization window, and the menu hands the key back
  // to them the moment focus leaves it.
  orgWindow: {
    newMessage: 'Cmd+K',
    searchMessages: 'Cmd+F',
    markAllRead: 'Cmd+Shift+U',
    nextConversation: 'Cmd+Shift+]',
    previousConversation: 'Cmd+Shift+[',
    goToInbox: 'Cmd+I'
  },

  // Dictation (renderer-only, not a menu accelerator). Hold to talk, tap to
  // toggle. Ctrl+Option rather than Cmd+Shift because Cmd+Shift+Space is
  // Monaco's parameter hints. See renderer/dictation/dictationShortcut.ts.
  dictation: {
    holdToTalk: 'Ctrl+Option+Space'
  },

  // Developer Menu
  developer: {
    refreshFileTree: 'Cmd+Shift+F5'
  }
} as const;

/**
 * Get platform-specific shortcut display (for renderer).
 * On macOS, modifiers are shown without + separators (e.g., ⌘⇧A not ⌘+⇧+A).
 * On Windows/Linux, Cmd is rewritten to Ctrl and Option to Alt, with the
 * familiar `+` joiner kept (e.g., Ctrl+Shift+A).
 *
 * The `isMac` parameter defaults to a `navigator.platform` check so renderer
 * call sites get the right output automatically. Pass it explicitly in tests
 * to avoid monkey-patching `navigator`.
 */
export function getShortcutDisplay(
  shortcut: string,
  isMac: boolean = typeof navigator !== 'undefined'
    && navigator.platform.startsWith('Mac'),
): string {
  if (!isMac) {
    return shortcut.replace('Cmd', 'Ctrl').replace('Option', 'Alt');
  }
  return shortcut
    .replace('Cmd', '⌘')
    .replace('Ctrl', '⌃')
    .replace('Option', '⌥')
    .replace('Alt', '⌥')
    .replace('Shift', '⇧')
    .replace(/\+/g, '');
}

/**
 * Get Electron accelerator format (for main process)
 */
export function getElectronAccelerator(shortcut: string): string {
  return shortcut.replace('Cmd', 'CmdOrCtrl');
}
