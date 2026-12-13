import type { DeviceInfo, SyncProvider } from '@nimbalyst/runtime/sync/types';
import { createMobileJoinDetector } from './mobileJoinDetector';

export interface MobileDeviceWatchDeps {
  /** False once sync restarted with another provider. */
  isCurrent(): boolean;
  /** Re-send what the server relays without storing (settings) and project config. */
  refreshMobile(): Promise<PromiseSettledResult<unknown>[]>;
  /** The missing-rows pass a joining phone gets. */
  syncMissing(): Promise<void>;
  /** Other-device gate: true the first time another device is seen, after which its own catch-up runs. */
  observeDevices(devices: DeviceInfo[]): boolean;
  info(message: string): void;
  warn(message: string, error?: unknown): void;
}

/**
 * The device-list listener. Every list (sent on connect with every device
 * the server remembers, then on each join or leave) is offered to the
 * other-device gate first. A mobile device that connects or reconnects gets
 * settings and project config re-sent and a missing-rows pass, unless this
 * same list was the gate's first sight of another device: its full catch-up
 * already covers that.
 */
export function watchMobileDevices(provider: SyncProvider, deps: MobileDeviceWatchDeps): () => void {
  if (!provider.onDeviceStatusChange) return () => {};
  const mobileJoins = createMobileJoinDetector();
  let isFirstCallback = true;
  let disposed = false;
  const unsubscribe = provider.onDeviceStatusChange((devices) => {
    // A retired provider (account switch, restart) must not open the next
    // account's gate or refresh anything; its socket may still deliver a list.
    if (disposed || !deps.isCurrent()) return;
    const firstSight = deps.observeDevices(devices);
    for (const device of mobileJoins(devices)) {
      deps.info(`[SyncManager] Mobile device connected: ${device.name}, syncing settings...`);
      // On first callback, add a small delay to ensure WebSocket is fully ready
      // This handles the case where mobile connected before desktop registered the listener
      const delay = isFirstCallback ? 1000 : 0;
      setTimeout(async () => {
        if (!deps.isCurrent()) return;
        try {
          const results = await deps.refreshMobile();
          const operations = ['settings', 'project config'];
          results.forEach((result, index) => {
            if (result.status === 'rejected') deps.warn(`[SyncManager] Failed to refresh mobile device ${operations[index]}:`, result.reason);
          });
          if (!firstSight && deps.isCurrent()) await deps.syncMissing();
        } catch (error) {
          deps.warn('[SyncManager] Failed to refresh mobile device settings or project config:', error);
        }
      }, delay);
    }
    isFirstCallback = false;
  });
  return () => {
    disposed = true;
    unsubscribe?.();
  };
}
