/**
 * Which key combination sends a message from the AI chat input.
 *
 * - 'enter': Enter sends, Shift+Enter inserts a new line (default).
 * - 'mod-enter': Cmd+Enter (Ctrl+Enter off macOS) sends, Enter inserts a new line.
 */
export type ChatSendKey = 'enter' | 'mod-enter';

export const DEFAULT_CHAT_SEND_KEY: ChatSendKey = 'enter';

export function normalizeChatSendKey(value: unknown): ChatSendKey {
  return value === 'mod-enter' ? 'mod-enter' : DEFAULT_CHAT_SEND_KEY;
}

/**
 * True when this keydown should send (or, in memory mode, save) the draft.
 * Shift+Enter never sends: plain Shift+Enter is a new line and Cmd+Shift+Enter queues.
 * When false, the caller leaves the event alone so the textarea inserts a new line.
 */
export function isSendKeyEvent(
  e: { key: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean },
  sendKey: ChatSendKey,
): boolean {
  if (e.key !== 'Enter' || e.shiftKey) return false;
  if (sendKey === 'mod-enter') return e.metaKey || e.ctrlKey;
  return true;
}

/** Placeholder fragment describing the send and new-line keys. */
export function chatSendKeyHint(sendKey: ChatSendKey, isMac: boolean): string {
  if (sendKey === 'mod-enter') {
    return `${isMac ? 'Cmd' : 'Ctrl'}+Enter to send, Enter for new line`;
  }
  return 'Enter to send, Shift+Enter for new line';
}
