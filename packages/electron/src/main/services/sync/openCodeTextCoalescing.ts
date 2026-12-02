import { setOpenCodeTextCoalescingSince } from '@nimbalyst/runtime/sync/openCodeTextCoalescer';
import { store } from '../../utils/store';

export interface CoalescingSinceStorage {
  read(): unknown;
  write(since: number): void;
}

const appStoreStorage: CoalescingSinceStorage = {
  read: () => store.get('openCodeTextCoalescingSince'),
  write: since => store.set('openCodeTextCoalescingSince', since),
};

/**
 * Turn on one-row-per-text-part sync for OpenCode sessions, from the first
 * launch that has it.
 *
 * The moment is recorded once and never moves. OpenCode rows logged before it
 * may already be on the server as one row per delta; sending their text again
 * as a single row would show it twice on the phone. Only rows logged from this
 * moment on are coalesced, on every later launch too.
 */
export function beginOpenCodeTextCoalescing(storage: CoalescingSinceStorage = appStoreStorage, now = Date.now()): number {
  const stored = storage.read();
  if (typeof stored === 'number' && Number.isFinite(stored) && stored > 0) {
    setOpenCodeTextCoalescingSince(stored);
    return stored;
  }
  // Recorded before it takes effect: a launch that could not save the moment
  // would otherwise pick a later one next time and re-send a part differently.
  storage.write(now);
  setOpenCodeTextCoalescingSince(now);
  return now;
}
