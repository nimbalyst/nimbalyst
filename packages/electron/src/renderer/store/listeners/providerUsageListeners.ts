/**
 * Centralized IPC listeners for the provider usage meters.
 *
 * Follows the pattern from centralized-ipc-listener-architecture.md:
 * - Components NEVER subscribe to IPC events directly
 * - Central listeners update atoms
 * - Components read from atoms
 *
 * Each provider's main-process service keeps its own refresh policy: Claude
 * and Codex poll every 30 minutes while active, Gemini reads only on demand
 * (each read spawns `agy`, throttled to one a minute in main).
 */

import { store } from '../index';
import { normalizeProviderUsageSnapshot, providerUsageAtom } from '../atoms/providerUsageAtoms';
import { USAGE_PROVIDER_IDS, type ProviderUsageSnapshot, type UsageProviderId } from '../../../shared/providerUsage';

function setSnapshot(provider: UsageProviderId, raw: unknown): ProviderUsageSnapshot | null {
  const snapshot = normalizeProviderUsageSnapshot(raw);
  if (!snapshot || snapshot.provider !== provider) return null;
  store.set(providerUsageAtom(provider), snapshot);
  return snapshot;
}

/** Subscribe to usage updates and read each provider once at startup. */
export function initProviderUsageListeners(): () => void {
  const cleanups: Array<() => void> = [];
  cleanups.push(window.electronAPI.on('provider-usage:update', (raw: unknown) => {
    const snapshot = normalizeProviderUsageSnapshot(raw);
    if (snapshot) store.set(providerUsageAtom(snapshot.provider), snapshot);
  }));
  for (const provider of USAGE_PROVIDER_IDS) {
    // Claude and Codex wake when credentials exist; main skips the Gemini read when agy is not installed.
    window.electronAPI.invoke('provider-usage:get', provider).then((raw: unknown) => {
      setSnapshot(provider, raw);
    }).catch((error: Error) => {
      console.error(`[ProviderUsageListeners] Failed to get initial ${provider} usage:`, error);
    });
  }
  return () => {
    cleanups.forEach(fn => fn?.());
  };
}

/** Force a read. Gemini's is throttled in main to one agy read per minute. */
export async function refreshProviderUsage(provider: UsageProviderId): Promise<ProviderUsageSnapshot | null> {
  try {
    return setSnapshot(provider, await window.electronAPI.invoke('provider-usage:refresh', provider));
  } catch (error) {
    console.error(`[ProviderUsageListeners] Failed to refresh ${provider} usage:`, error);
    return null;
  }
}

/**
 * A message was sent to this provider's session: wakes the polling service.
 * Gemini reads after a completed turn in main instead, so this is a no-op for it.
 */
export async function recordProviderUsageActivity(provider: UsageProviderId): Promise<void> {
  if (provider === 'gemini') return;
  try {
    await window.electronAPI.invoke('provider-usage:activity', provider);
  } catch (error) {
    console.error(`[ProviderUsageListeners] Failed to record ${provider} activity:`, error);
  }
}
