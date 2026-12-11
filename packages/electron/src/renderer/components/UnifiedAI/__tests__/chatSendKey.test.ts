// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { isSendKeyEvent, normalizeChatSendKey } from '../chatSendKey';

const enter = { key: 'Enter', shiftKey: false, metaKey: false, ctrlKey: false };

describe('isSendKeyEvent', () => {
  it('sends on plain Enter by default, and on Cmd+Enter as before', () => {
    expect(isSendKeyEvent(enter, 'enter')).toBe(true);
    expect(isSendKeyEvent({ ...enter, metaKey: true }, 'enter')).toBe(true);
    expect(isSendKeyEvent({ ...enter, shiftKey: true }, 'enter')).toBe(false);
  });

  it('in mod-enter mode, plain Enter is a new line and Cmd or Ctrl+Enter sends', () => {
    expect(isSendKeyEvent(enter, 'mod-enter')).toBe(false);
    expect(isSendKeyEvent({ ...enter, metaKey: true }, 'mod-enter')).toBe(true);
    expect(isSendKeyEvent({ ...enter, ctrlKey: true }, 'mod-enter')).toBe(true);
  });

  it('never sends on Cmd+Shift+Enter, which queues', () => {
    expect(isSendKeyEvent({ ...enter, shiftKey: true, metaKey: true }, 'mod-enter')).toBe(false);
    expect(isSendKeyEvent({ ...enter, shiftKey: true, metaKey: true }, 'enter')).toBe(false);
  });

  it('falls back to Enter for a missing or unknown stored value', () => {
    expect(normalizeChatSendKey(undefined)).toBe('enter');
    expect(normalizeChatSendKey('bogus')).toBe('enter');
    expect(normalizeChatSendKey('mod-enter')).toBe('mod-enter');
  });
});
