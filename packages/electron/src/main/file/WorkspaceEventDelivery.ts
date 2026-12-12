import type { WorkspaceEventListener, WorkspaceEventMeta } from './WorkspaceEventBus';
import type { WatchCoreItem } from './WorkspaceWatchCore';
import { logger } from '../utils/logger';

/**
 * Fan one core item out to a root's listeners. A live item reaches structure
 * listeners only when it was dropped, and calls `onObserved` before `onX`; a
 * listener that opted in also gets the item's meta. A replayed item reaches
 * every listener as bypassed, without `onObserved` or meta.
 */
export function publishWorkspaceEvent(
  listeners: Map<string, WorkspaceEventListener>,
  item: WatchCoreItem & { hostLagMs?: number },
): void {
  const { type, path: filePath, replayed } = item;
  const bypassed = replayed ? true : item.bypassed || undefined;
  const meta: WorkspaceEventMeta | undefined = replayed ? undefined : { observedAt: item.observedAt, hostLagMs: item.hostLagMs ?? 0 };
  const handler = type === 'change' ? 'onChange' : type === 'add' ? 'onAdd' : 'onUnlink';
  for (const listener of listeners.values()) {
    if (!replayed && item.dropped && !listener.receiveGitignoredStructureEvents) continue;
    try {
      if (!replayed) listener.onObserved?.(type, filePath, item.observedAt);
      // Listeners that did not opt in keep the two-argument call.
      if (meta && listener.receiveEventMeta) listener[handler](filePath, bypassed, meta);
      else listener[handler](filePath, bypassed);
    } catch (error) { logger.main.error('[WorkspaceEventBus] File listener failed:', error); }
  }
}
