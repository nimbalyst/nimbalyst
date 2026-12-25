import { describe, expect, it } from 'vitest';
import {
  KeyboardShortcuts,
  getElectronAccelerator,
  getShortcutDisplay,
} from '../KeyboardShortcuts';
import {
  SHORTCUT_IDS,
  getShortcutChord,
  getShortcutAccelerator,
  isShortcutConfigurable,
  matchesShortcut,
  type ShortcutKeyEvent,
} from '../shortcutRegistry';

describe('getShortcutDisplay', () => {
  describe('on macOS', () => {
    it('renders Cmd as ⌘ and drops the + separators', () => {
      expect(getShortcutDisplay('Cmd+Shift+L', true)).toBe('⌘⇧L');
    });

    it('renders Option as ⌥ and Alt as ⌥', () => {
      expect(getShortcutDisplay('Cmd+Option+W', true)).toBe('⌘⌥W');
      expect(getShortcutDisplay('Cmd+Alt+I', true)).toBe('⌘⌥I');
    });

    it('renders Ctrl as ⌃ when present', () => {
      expect(getShortcutDisplay('Ctrl+Cmd+F', true)).toBe('⌃⌘F');
    });

    it('handles single-modifier shortcuts', () => {
      expect(getShortcutDisplay('Cmd+S', true)).toBe('⌘S');
      expect(getShortcutDisplay('Shift+Tab', true)).toBe('⇧Tab');
    });
  });

  describe('on non-macOS platforms', () => {
    it('rewrites Cmd to Ctrl and keeps the + separators', () => {
      expect(getShortcutDisplay('Cmd+Shift+L', false)).toBe('Ctrl+Shift+L');
    });

    it('rewrites Option to Alt and keeps Alt as Alt', () => {
      expect(getShortcutDisplay('Cmd+Option+W', false)).toBe('Ctrl+Alt+W');
      expect(getShortcutDisplay('Cmd+Alt+I', false)).toBe('Ctrl+Alt+I');
    });

    it('passes Shift through unchanged', () => {
      expect(getShortcutDisplay('Cmd+Shift+A', false)).toBe('Ctrl+Shift+A');
    });

    it('does not produce any Mac glyphs', () => {
      const out = getShortcutDisplay('Cmd+Option+Shift+Ctrl+X', false);
      expect(out).not.toMatch(/[⌘⇧⌥⌃]/);
    });
  });

  describe('with the real KeyboardShortcuts constants', () => {
    it('promptQuickOpen renders correctly on each platform', () => {
      expect(
        getShortcutDisplay(KeyboardShortcuts.window.promptQuickOpen, true),
      ).toBe('⌘⇧L');
      expect(
        getShortcutDisplay(KeyboardShortcuts.window.promptQuickOpen, false),
      ).toBe('Ctrl+Shift+L');
    });

    it('toggleAIChat renders correctly on each platform', () => {
      expect(
        getShortcutDisplay(KeyboardShortcuts.view.toggleAIChat, true),
      ).toBe('⌘⇧A');
      expect(
        getShortcutDisplay(KeyboardShortcuts.view.toggleAIChat, false),
      ).toBe('Ctrl+Shift+A');
    });

    it('contentSearch renders correctly on each platform', () => {
      expect(
        getShortcutDisplay(KeyboardShortcuts.window.contentSearch, true),
      ).toBe('⌘⇧F');
      expect(
        getShortcutDisplay(KeyboardShortcuts.window.contentSearch, false),
      ).toBe('Ctrl+Shift+F');
    });

    it('pasteAsText renders correctly on each platform', () => {
      expect(
        getShortcutDisplay(KeyboardShortcuts.edit.pasteAsText, true),
      ).toBe('⌘⇧V');
      expect(
        getShortcutDisplay(KeyboardShortcuts.edit.pasteAsText, false),
      ).toBe('Ctrl+Shift+V');
    });
  });
});

describe('toggleExpandedTab binding', () => {
  // Electron silently lets a later menu accelerator shadow an earlier one, so a
  // collision would show up only as "the shortcut stopped working". Shift+Escape
  // is deliberately modifier-light; guard it against future bindings.
  it('does not collide with any other application shortcut', () => {
    const others = Object.entries(KeyboardShortcuts).flatMap(([group, shortcuts]) =>
      Object.entries(shortcuts)
        .filter(([name]) => !(group === 'view' && name === 'toggleExpandedTab'))
        .map(([name, accelerator]) => `${group}.${name}=${accelerator}`),
    );

    expect(
      others.filter((entry) => entry.endsWith(`=${KeyboardShortcuts.view.toggleExpandedTab}`)),
    ).toEqual([]);
  });

  it('survives accelerator conversion unchanged (no Cmd to remap)', () => {
    expect(getElectronAccelerator(KeyboardShortcuts.view.toggleExpandedTab))
      .toBe(KeyboardShortcuts.view.toggleExpandedTab);
  });
});

describe('dictation holdToTalk binding', () => {
  it('does not collide with any other application shortcut', () => {
    const others = Object.entries(KeyboardShortcuts)
      .filter(([group]) => group !== 'dictation')
      .flatMap(([, shortcuts]) => Object.values(shortcuts));
    expect(others).not.toContain(KeyboardShortcuts.dictation.holdToTalk);
  });
});

describe('getElectronAccelerator', () => {
  it('rewrites Cmd to CmdOrCtrl so Electron handles platform mapping', () => {
    expect(getElectronAccelerator('Cmd+S')).toBe('CmdOrCtrl+S');
    expect(getElectronAccelerator('Cmd+Shift+L')).toBe('CmdOrCtrl+Shift+L');
  });

  it('leaves shortcuts without Cmd unchanged', () => {
    expect(getElectronAccelerator('Ctrl+`')).toBe('Ctrl+`');
    expect(getElectronAccelerator('F11')).toBe('F11');
  });
});

describe('shortcut registry matcher', () => {
  const press = (over: Partial<ShortcutKeyEvent>): ShortcutKeyEvent => ({
    key: '', code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...over,
  });

  it('gives every table entry a registry id', () => {
    const tableIds = Object.entries(KeyboardShortcuts).flatMap(([group, entries]) =>
      Object.keys(entries).map(name => `${group}.${name}`));
    expect([...SHORTCUT_IDS].sort()).toEqual(tableIds.sort());
  });

  it('matches the app modifier per platform and requires exact Shift and Alt', () => {
    expect(matchesShortcut(press({ key: 'd', metaKey: true }), 'view.collabMode', { isMac: true })).toBe(true);
    expect(matchesShortcut(press({ key: 'd', ctrlKey: true }), 'view.collabMode', { isMac: false })).toBe(true);
    expect(matchesShortcut(press({ key: 'd', ctrlKey: true }), 'view.collabMode', { isMac: true })).toBe(false);
    expect(matchesShortcut(press({ key: 'D', metaKey: true, shiftKey: true }), 'view.collabMode', { isMac: true })).toBe(false);
    expect(matchesShortcut(press({ key: 'K', metaKey: true, shiftKey: true }), 'window.kanbanView', { isMac: true })).toBe(true);
    // Option rewrites the character on macOS.
    expect(matchesShortcut(press({ key: 'µ', code: 'KeyM', metaKey: true, altKey: true }), 'view.orgMode', { isMac: true })).toBe(true);
    expect(matchesShortcut(press({ key: ' ', code: 'Space', ctrlKey: true, altKey: true }), 'dictation.holdToTalk', { isMac: true })).toBe(true);
    expect(matchesShortcut(press({ key: '`', code: 'Backquote', ctrlKey: true }), 'view.toggleTerminalPanel', { isMac: true })).toBe(true);
    expect(matchesShortcut(press({ key: '&', code: 'Digit1', ctrlKey: true }), 'tabs.jumpToTab', { isMac: false })).toBe(true);
  });

  it('never matches a turned-off id', () => {
    const event = press({ key: 'd', metaKey: true });
    expect(matchesShortcut(event, 'view.collabMode', { isMac: true, disabled: ['view.collabMode'] })).toBe(false);
  });

  it('turns off one id of a shared chord, not the chord', () => {
    const event = press({ key: 'n', metaKey: true });
    const disabled = ['file.newFile'];
    expect(matchesShortcut(event, 'file.newFile', { isMac: true, disabled })).toBe(false);
    expect(matchesShortcut(event, 'file.newSession', { isMac: true, disabled })).toBe(true);
  });

  it('omits the accelerator of a turned-off id and of its aliases', () => {
    expect(getShortcutAccelerator('view.zoomIn')).toBe('CmdOrCtrl+Plus');
    expect(getShortcutAccelerator('view.zoomIn', ['view.zoomIn'])).toBeUndefined();
    expect(getShortcutAccelerator('view.zoomInNumpad', ['view.zoomIn'])).toBeUndefined();
    expect(getShortcutAccelerator('view.zoomOutNumpad', ['view.zoomIn'])).toBe('CmdOrCtrl+numsub');
  });

  it('keeps the system editing items on whatever the setting says', () => {
    expect(getShortcutAccelerator('edit.copy', ['edit.copy'])).toBe('CmdOrCtrl+C');
  });

  it('shows Quit without a switch on macOS, where Command+Q ignores the setting', () => {
    expect(isShortcutConfigurable('file.quit', true)).toBe(false);
    expect(getShortcutAccelerator('file.quit', ['file.quit'], true)).toBe('CmdOrCtrl+Q');
    expect(isShortcutConfigurable('file.quit', false)).toBe(true);
    expect(getShortcutAccelerator('file.quit', ['file.quit'], false)).toBeUndefined();
  });
});

describe('registry entries keep the inputs their old handlers accepted', () => {
  const press = (over: Partial<ShortcutKeyEvent>): ShortcutKeyEvent => ({
    key: '', code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...over,
  });

  it('tab bar brackets take Cmd or Ctrl with Shift, on macOS too', () => {
    expect(matchesShortcut(press({ key: ']', code: 'BracketRight', ctrlKey: true, shiftKey: true }), 'tabs.nextTab', { isMac: true })).toBe(true);
    expect(matchesShortcut(press({ key: ']', code: 'BracketRight', metaKey: true, shiftKey: true }), 'tabs.nextTab', { isMac: true })).toBe(true);
    expect(matchesShortcut(press({ key: ']', code: 'BracketRight', ctrlKey: true }), 'tabs.nextTab', { isMac: true })).toBe(false);
    expect(matchesShortcut(press({ key: '[', code: 'BracketLeft', ctrlKey: true, shiftKey: true }), 'tabs.previousTab', { isMac: true })).toBe(true);
    expect(matchesShortcut(press({ key: '[', code: 'BracketLeft', metaKey: true, shiftKey: true }), 'tabs.previousTab', { isMac: true })).toBe(true);
    expect(matchesShortcut(press({ key: '[', code: 'BracketLeft', ctrlKey: true }), 'tabs.previousTab', { isMac: true })).toBe(false);
    // Alt was never checked.
    expect(matchesShortcut(press({ key: '[', ctrlKey: true, shiftKey: true, altKey: true }), 'tabs.previousTab', { isMac: false })).toBe(true);
  });

  it('kanban matches the physical K key and ignores Alt, as before', () => {
    expect(matchesShortcut(press({ key: 'Л', code: 'KeyK', metaKey: true, shiftKey: true }), 'window.kanbanView', { isMac: true })).toBe(true);
    expect(matchesShortcut(press({ key: '', code: 'KeyK', metaKey: true, shiftKey: true, altKey: true }), 'window.kanbanView', { isMac: true })).toBe(true);
  });

  it('new worktree ignores Shift, as before', () => {
    expect(matchesShortcut(press({ key: 'W', code: 'KeyW', ctrlKey: true, altKey: true, shiftKey: true }), 'window.newWorktree', { isMac: false })).toBe(true);
  });

  it('quick-open chords ignore Alt, as before', () => {
    expect(matchesShortcut(press({ key: 'o', code: 'KeyO', ctrlKey: true, altKey: true }), 'file.open', { isMac: false })).toBe(true);
    expect(matchesShortcut(press({ key: 'P', code: 'KeyP', ctrlKey: true, altKey: true, shiftKey: true }), 'window.commandPalette', { isMac: false })).toBe(true);
  });

  // Restored (review V4-06): inputs the old handlers handled that the first
  // registry matcher refused or accepted differently.
  it.each([
    ['view.filesMode', 'e', 'KeyE'],
    ['view.agentMode', 'k', 'KeyK'],
    ['edit.viewHistory', 'y', 'KeyY'],
  ] as const)('%s takes Command+Option on macOS while key stays the letter', (id, key, code) => {
    expect(matchesShortcut(press({ key, code, metaKey: true, altKey: true }), id, { isMac: true })).toBe(true);
    // Option changed the character: the old `key === letter` check refused it.
    expect(matchesShortcut(press({ key: '\u00b4', code, metaKey: true, altKey: true }), id, { isMac: true })).toBe(false);
    // Ctrl+Alt (AltGr) elsewhere stays refused: the accepted narrowing.
    expect(matchesShortcut(press({ key, code, ctrlKey: true, altKey: true }), id, { isMac: false })).toBe(false);
  });

  it.each([
    ['file.open', 'o', 'KeyO', false],
    ['window.sessionQuickOpen', 'l', 'KeyL', false],
    ['window.projectQuickOpen', 'p', 'KeyP', false],
    ['window.commandPalette', 'p', 'KeyP', true],
    ['window.contentSearch', 'f', 'KeyF', true],
    ['window.teamQuickOpen', 'd', 'KeyD', true],
  ] as const)('%s with Alt held requires the character, as before', (id, key, code, shiftKey) => {
    expect(matchesShortcut(press({ key: '\u00f8', code, metaKey: true, altKey: true, shiftKey }), id, { isMac: true })).toBe(false);
    expect(matchesShortcut(press({ key: shiftKey ? key.toUpperCase() : key, code, metaKey: true, altKey: true, shiftKey }), id, { isMac: true })).toBe(true);
  });

  it('the terminal chords refuse the Windows key off macOS, as before', () => {
    for (const shiftKey of [false, true]) {
      const id = shiftKey ? 'view.toggleCliTerminalDrawer' : 'view.toggleTerminalPanel';
      expect(matchesShortcut(press({ key: '`', code: 'Backquote', ctrlKey: true, metaKey: true, shiftKey }), id, { isMac: false })).toBe(false);
      expect(matchesShortcut(press({ key: '`', code: 'Backquote', ctrlKey: true, shiftKey }), id, { isMac: false })).toBe(true);
    }
  });

  // Kept (review V4-06): accepted although the old handlers refused them.
  it.each([
    ['view.filesMode', 'E'],
    ['view.agentMode', 'K'],
    ['edit.viewHistory', 'Y'],
    ['view.trackerMode', 'T'],
    ['view.collabMode', 'D'],
    ['view.prReviewMode', 'U'],
    ['file.open', 'O'],
    ['window.sessionQuickOpen', 'L'],
  ] as const)('%s takes an upper-case key without Shift (Caps Lock on)', (id, key) => {
    expect(matchesShortcut(press({ key, code: `Key${key}`, metaKey: true }), id, { isMac: true })).toBe(true);
  });

  it('Close Project in the rail takes a lower-case w with Shift', () => {
    expect(matchesShortcut(press({ key: 'w', code: 'KeyW', metaKey: true, shiftKey: true }), 'window.closeRailProject', { isMac: true })).toBe(true);
  });
});

describe('non-Latin and remapped layouts', () => {
  const US = 'abcdefghijklmnopqrstuvwxyz';
  const RUSSIAN = 'фисвуапршолдьтщзйкыегмцчня';
  const press = (over: Partial<ShortcutKeyEvent>): ShortcutKeyEvent => ({
    key: '', code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...over,
  });
  const letterPress = (letters: string, index: number, over: Partial<ShortcutKeyEvent>): ShortcutKeyEvent => press({
    key: over.shiftKey ? letters[index].toUpperCase() : letters[index],
    code: `Key${US[index].toUpperCase()}`,
    ...over,
  });
  const letterIds = SHORTCUT_IDS.filter(id => /^[A-Z]$/.test(getShortcutChord(id).split('+').pop()!));

  it.each(letterIds)('%s matches on a Russian layout', (id) => {
    const tokens = getShortcutChord(id).split('+');
    const index = US.indexOf(tokens.pop()!.toLowerCase());
    const modifiers = {
      ctrlKey: true,
      shiftKey: tokens.includes('Shift'),
      altKey: tokens.includes('Alt') || tokens.includes('Option'),
    };
    expect(matchesShortcut(letterPress(US, index, modifiers), id, { isMac: false })).toBe(true);
    expect(matchesShortcut(letterPress(RUSSIAN, index, modifiers), id, { isMac: false })).toBe(true);
    expect(matchesShortcut(letterPress(RUSSIAN, index, modifiers), id, { isMac: false, disabled: [id] }))
      .toBe(!isShortcutConfigurable(id, false));
  });

  it('answers the same as on a US layout for every letter key', () => {
    for (const id of SHORTCUT_IDS) {
      for (let index = 0; index < US.length; index++) {
        for (const shiftKey of [false, true]) {
          for (const ctrlKey of [false, true]) {
            const us = matchesShortcut(letterPress(US, index, { shiftKey, ctrlKey }), id, { isMac: false });
            const russian = matchesShortcut(letterPress(RUSSIAN, index, { shiftKey, ctrlKey }), id, { isMac: false });
            expect(russian, `${id} on ${US[index]}, ctrl=${ctrlKey}, shift=${shiftKey}`).toBe(us);
          }
        }
      }
    }
  });

  it('follows the letter, not its position, on Latin layouts', () => {
    const matches = (key: string, code: string, id: Parameters<typeof matchesShortcut>[1], shiftKey = false) =>
      matchesShortcut(press({ key, code, ctrlKey: true, shiftKey }), id, { isMac: false });
    // Dvorak: B is on the N key, and the B key types X.
    expect(matches('b', 'KeyN', 'view.toggleSidebar')).toBe(true);
    expect(matches('x', 'KeyB', 'view.toggleSidebar')).toBe(false);
    // Bépo: the W key types É.
    expect(matches('É', 'KeyW', 'window.closeRailProject', true)).toBe(false);
  });

  it('leaves AltGr characters alone', () => {
    // Chromium drops both Ctrl and Alt from an event whose AltGr types a character.
    expect(matchesShortcut(press({ key: '“', code: 'KeyK' }), 'view.agentMode', { isMac: false })).toBe(false);
    // With no AltGr character on the key both stay set.
    expect(matchesShortcut(press({ key: 'л', code: 'KeyK', ctrlKey: true, altKey: true }), 'view.agentMode', { isMac: false })).toBe(false);
  });
});
