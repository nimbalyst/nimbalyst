/**
 * Cross-window lockstep for the AI chat send key.
 *
 * The setting persists through the generic `app-settings:set` store, which
 * broadcasts `app-settings:changed` to every OTHER window. Mirroring it into
 * `advancedSettingsAtom` keeps the chat input in every window on the same key
 * without a reload. Applied directly to the atom so it does not re-persist.
 */
import { store } from '@nimbalyst/runtime/store';
import { advancedSettingsAtom } from '../atoms/appSettings';
import { normalizeChatSendKey } from '../../components/UnifiedAI/chatSendKey';

let listenerRegistered = false;

export function registerChatSendKeyListener(): void {
  if (listenerRegistered) return;
  if (typeof window === 'undefined' || !window.electronAPI?.onAppSettingsChanged) return;
  listenerRegistered = true;
  window.electronAPI.onAppSettingsChanged(({ key, value }) => {
    if (key !== 'chatSendKey') return;
    const chatSendKey = normalizeChatSendKey(value);
    store.set(advancedSettingsAtom, (prev) => ({ ...prev, chatSendKey }));
  });
}
