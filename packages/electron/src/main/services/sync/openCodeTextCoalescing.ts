import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { setOpenCodeHeldTextRecord, setOpenCodeTextCoalescingSince, type OpenCodeHeldTextRecord } from '@nimbalyst/runtime/sync/openCodeTextCoalescer';
import type { AgentMessage } from '@nimbalyst/runtime';
import { getSessionMessagesForSyncBatch } from '../PGLiteSessionStore';
import { store } from '../../utils/store';

export interface CoalescingSinceStorage {
  read(): unknown;
  write(since: number): void;
}

const appStoreStorage: CoalescingSinceStorage = {
  read: () => store.get('openCodeTextCoalescingSince'),
  write: since => store.set('openCodeTextCoalescingSince', since),
};

export interface HeldTextStorage {
  read(): unknown;
  write(state: Record<string, number>): void;
}

const heldAppStoreStorage: HeldTextStorage = {
  read: () => store.get('openCodeHeldText'),
  write: state => store.set('openCodeHeldText', state),
};

type LoadBatch = (requests: Array<{ sessionId: string; sinceTimestamp: number }>) => Promise<Map<string, AgentMessage[]>>;

/**
 * Which sessions have OpenCode text held in memory, and from which row.
 *
 * A text part's deltas are held until the part completes. If the app quits or
 * crashes first, nothing else notices: stopping a turn publishes a newer
 * activity time to the index, so the next reconcile starts past the held rows.
 * This record is written once when a turn starts holding text and cleared when
 * the turn's text is delivered; the next launch sends what it still lists from
 * the stored rows.
 */
export function createHeldOpenCodeText(
  storage: HeldTextStorage = heldAppStoreStorage,
  loadBatch: LoadBatch = getSessionMessagesForSyncBatch as unknown as LoadBatch,
): OpenCodeHeldTextRecord {
  let state: Map<string, number> | undefined;
  const current = () => {
    if (!state) {
      const raw = storage.read();
      const entries = raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.entries(raw as Record<string, unknown>) : [];
      state = new Map(entries.filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1])));
    }
    return state;
  };
  // Memory moves only after the write succeeds.
  const commit = (next: Map<string, number>) => { storage.write(Object.fromEntries(next)); state = next; };
  return {
    mark(sessionId, since) {
      const held = current();
      const earliest = Math.min(since, held.get(sessionId) ?? Number.POSITIVE_INFINITY);
      if (held.get(sessionId) !== earliest) commit(new Map(held).set(sessionId, earliest));
    },
    clear(sessionId) {
      const held = current();
      if (!held.has(sessionId)) return;
      const next = new Map(held);
      next.delete(sessionId);
      commit(next);
    },
    pending: () => current(),
    loadSince: async (sessionId, since) => (await loadBatch([{ sessionId, sinceTimestamp: since }])).get(sessionId) ?? [],
  };
}

export const heldOpenCodeText = createHeldOpenCodeText();

/**
 * Send held text when a turn stops. Stop cancels the provider, which logs no
 * turn-end event, so the coalescer never hears that the part is over. A turn
 * that ended normally has nothing left to flush and this only clears its note.
 */
export function flushOpenCodeTextWhenTurnsStop(
  getHandler: () => { flushHeldText(sessionId?: string): Promise<void> } | null | undefined,
  stateManager: Pick<ReturnType<typeof getSessionStateManager>, 'subscribe'> = getSessionStateManager(),
): () => void {
  return stateManager.subscribe(event => {
    if (event.type !== 'session:interrupted' && event.type !== 'session:completed' && event.type !== 'session:error') return;
    // Delivery failures stay in the durable record; nothing to do with them here.
    void getHandler()?.flushHeldText(event.sessionId).catch(() => {});
  });
}

/**
 * Turn on one-row-per-text-part sync for OpenCode sessions, from the first
 * launch that has it.
 *
 * The moment is recorded once and never moves. OpenCode rows logged before it
 * may already be on the server as one row per delta; sending their text again
 * as a single row would show it twice on the phone. Only rows logged from this
 * moment on are coalesced, on every later launch too.
 */
export function beginOpenCodeTextCoalescing(
  storage: CoalescingSinceStorage = appStoreStorage,
  now = Date.now(),
  held: OpenCodeHeldTextRecord = heldOpenCodeText,
): number {
  setOpenCodeHeldTextRecord(held);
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
