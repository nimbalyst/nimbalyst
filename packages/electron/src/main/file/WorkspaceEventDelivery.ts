import type { WorkspaceEventListener } from './WorkspaceEventBus';
import type { WatchCoreItem } from './WorkspaceWatchCore';
import { logger } from '../utils/logger';

/**
 * Fan one core item out to a root's listeners. A live item reaches structure
 * listeners only when it was dropped, and calls `onObserved` before `onX`. A
 * replayed item reaches every listener as bypassed, without `onObserved`.
 */
export function publishWorkspaceEvent(listeners: Map<string, WorkspaceEventListener>, item: WatchCoreItem): void {
  const { type, path: filePath, replayed } = item;
  const bypassed = replayed ? true : item.bypassed || undefined;
  for (const listener of listeners.values()) {
    if (!replayed && item.dropped && !listener.receiveGitignoredStructureEvents) continue;
    try {
      if (!replayed) listener.onObserved?.(type, filePath, item.observedAt);
      if (type === 'change') listener.onChange(filePath, bypassed);
      else if (type === 'add') listener.onAdd(filePath, bypassed);
      else listener.onUnlink(filePath, bypassed);
    } catch (error) { logger.main.error('[WorkspaceEventBus] File listener failed:', error); }
  }
}
