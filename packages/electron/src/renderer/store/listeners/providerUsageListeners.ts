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
import { providerUsageAtom } from '../atoms/providerUsageAtoms';
import type { ProviderUsageSnapshot, UsageProviderId } from '../../../shared/providerUsage';
import { claudeUsageSnapshot, type ClaudeUsageData } from '../../../shared/claudeUsage';
import { codexUsageSnapshot, type CodexUsageData } from '../../../shared/codexUsage';
import { geminiUsageSnapshot, type GeminiUsageData } from '../../../shared/geminiUsage';
import { normalizeGeminiUsage } from '../atoms/geminiUsageAtoms';

interface ProviderChannel {
  prefix: string;
  toSnapshot: (raw: unknown) => ProviderUsageSnapshot | null;
}

const CHANNELS: Record<UsageProviderId, ProviderChannel> = {
  claude: { prefix: 'claude-usage', toSnapshot: raw => (raw ? claudeUsageSnapshot(raw as ClaudeUsageData) : null) },
  codex: { prefix: 'codex-usage', toSnapshot: raw => (raw ? codexUsageSnapshot(raw as CodexUsageData) : null) },
  gemini: {
    prefix: 'gemini-usage',
    toSnapshot: raw => {
      const data: GeminiUsageData | null = normalizeGeminiUsage(raw);
      return data ? geminiUsageSnapshot(data) : null;
    },
  },
};

function setSnapshot(provider: UsageProviderId, raw: unknown): ProviderUsageSnapshot | null {
  const snapshot = CHANNELS[provider].toSnapshot(raw);
  if (snapshot) store.set(providerUsageAtom(provider), snapshot);
  return snapshot;
}

/** Subscribe to every provider's usage updates and read each once at startup. */
export function initProviderUsageListeners(): () => void {
  const cleanups: Array<() => void> = [];
  for (const provider of Object.keys(CHANNELS) as UsageProviderId[]) {
    const { prefix } = CHANNELS[provider];
    cleanups.push(window.electronAPI.on(`${prefix}:update`, (raw: unknown) => {
      setSnapshot(provider, raw);
    }));
    // Claude and Codex wake when credentials exist; main skips the Gemini read when agy is not installed.
    window.electronAPI.invoke(`${prefix}:get`).then((raw: unknown) => {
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
    return setSnapshot(provider, await window.electronAPI.invoke(`${CHANNELS[provider].prefix}:refresh`));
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
    await window.electronAPI.invoke(`${CHANNELS[provider].prefix}:activity`);
  } catch (error) {
    console.error(`[ProviderUsageListeners] Failed to record ${provider} activity:`, error);
  }
}
