// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  resolveOrgWindowCommand,
  type OrgWindowKeyEvent,
} from '../orgWindowKeyboard';

function press(overrides: Partial<OrgWindowKeyEvent>): OrgWindowKeyEvent {
  return {
    key: '',
    code: '',
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
  };
}

describe('resolveOrgWindowCommand', () => {
  it('maps the Messages accelerators on macOS', () => {
    expect(resolveOrgWindowCommand(press({ key: 'k', metaKey: true }), true)).toBe('newMessage');
    expect(resolveOrgWindowCommand(press({ key: 'f', metaKey: true }), true)).toBe('searchMessages');
    expect(resolveOrgWindowCommand(press({ key: 'i', metaKey: true }), true)).toBe('goToInbox');
    expect(resolveOrgWindowCommand(press({ key: 'U', metaKey: true, shiftKey: true }), true)).toBe('markAllRead');
  });

  it('maps the bracket keys by code, since Shift rewrites the character', () => {
    expect(resolveOrgWindowCommand(
      press({ key: '}', code: 'BracketRight', metaKey: true, shiftKey: true }),
      true,
    )).toBe('nextConversation');
    expect(resolveOrgWindowCommand(
      press({ key: '{', code: 'BracketLeft', metaKey: true, shiftKey: true }),
      true,
    )).toBe('previousConversation');
  });

  it('matches the same keys on a Russian layout', () => {
    expect(resolveOrgWindowCommand(press({ key: 'л', code: 'KeyK', ctrlKey: true }), false)).toBe('newMessage');
    expect(resolveOrgWindowCommand(press({ key: 'а', code: 'KeyF', ctrlKey: true }), false)).toBe('searchMessages');
    expect(resolveOrgWindowCommand(press({ key: 'ш', code: 'KeyI', ctrlKey: true }), false)).toBe('goToInbox');
    expect(resolveOrgWindowCommand(press({ key: 'Г', code: 'KeyU', ctrlKey: true, shiftKey: true }), false)).toBe('markAllRead');
  });

  it('uses Ctrl off macOS and ignores the other platform modifier', () => {
    expect(resolveOrgWindowCommand(press({ key: 'k', ctrlKey: true }), false)).toBe('newMessage');
    expect(resolveOrgWindowCommand(press({ key: 'k', metaKey: true }), false)).toBeNull();
    expect(resolveOrgWindowCommand(press({ key: 'k', ctrlKey: true }), true)).toBeNull();
  });

  it('yields the chords the project window owns when hosted as a mode', () => {
    // Cmd+K is Agent mode, Cmd+F is Find and Cmd+I is the editor's italic. The
    // standalone window can bind all three; a mode inside a project window
    // cannot, and taking them back would be a silent regression there.
    for (const key of ['k', 'f', 'i']) {
      expect(resolveOrgWindowCommand(press({ key, metaKey: true }), true, 'mode')).toBeNull();
      expect(resolveOrgWindowCommand(press({ key, metaKey: true }), true, 'window')).not.toBeNull();
    }
    expect(resolveOrgWindowCommand(
      press({ key: 'U', metaKey: true, shiftKey: true }),
      true,
      'mode',
    )).toBe('markAllRead');
  });

  it('leaves unmodified and extra-modifier combinations alone', () => {
    expect(resolveOrgWindowCommand(press({ key: 'k' }), true)).toBeNull();
    // Cmd+Alt+I is the devtools shortcut; it must not read as Go to Inbox.
    expect(resolveOrgWindowCommand(press({ key: 'i', metaKey: true, altKey: true }), true)).toBeNull();
    // Cmd+Ctrl+K is a different shortcut than Cmd+K.
    expect(resolveOrgWindowCommand(press({ key: 'k', metaKey: true, ctrlKey: true }), true)).toBeNull();
    // Shifted letters that are not bound stay unbound.
    expect(resolveOrgWindowCommand(press({ key: 'K', metaKey: true, shiftKey: true }), true)).toBeNull();
    expect(resolveOrgWindowCommand(press({ key: 'Enter', metaKey: true }), true)).toBeNull();
  });

  it('leaves the key alone for a command whose shortcut is turned off, and only that one', () => {
    const presses: Array<[OrgWindowKeyEvent, string]> = [
      [press({ key: 'k', metaKey: true }), 'orgWindow.newMessage'],
      [press({ key: 'f', metaKey: true }), 'orgWindow.searchMessages'],
      [press({ key: 'i', metaKey: true }), 'orgWindow.goToInbox'],
      [press({ key: 'U', metaKey: true, shiftKey: true }), 'orgWindow.markAllRead'],
      [press({ key: '}', code: 'BracketRight', metaKey: true, shiftKey: true }), 'orgWindow.nextConversation'],
      [press({ key: '{', code: 'BracketLeft', metaKey: true, shiftKey: true }), 'orgWindow.previousConversation'],
    ];
    for (const [event, id] of presses) {
      expect(resolveOrgWindowCommand(event, true, 'window', [id])).toBeNull();
      for (const [other, otherId] of presses) {
        if (otherId !== id) expect(resolveOrgWindowCommand(other, true, 'window', [id])).not.toBeNull();
      }
    }
    // The project window's own ids do not switch the org window's keys off.
    expect(resolveOrgWindowCommand(presses[0][0], true, 'window', ['view.agentMode'])).toBe('newMessage');
  });
});
