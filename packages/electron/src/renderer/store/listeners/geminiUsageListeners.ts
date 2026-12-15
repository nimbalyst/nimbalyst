/**
 * Centralized IPC listeners for the Gemini usage meter.
 *
 * Follows the pattern from centralized-ipc-listener-architecture.md:
 * - Components NEVER subscribe to IPC events directly
 * - Central listeners update atoms
 * - Components read from atoms
 */

import { store } from '../index';
import { geminiUsageAtom, GeminiUsageData, normalizeGeminiUsage } from '../atoms/geminiUsageAtoms';

export function initGeminiUsageListeners(): () => void {
  const cleanups: Array<() => void> = [];

  cleanups.push(
    window.electronAPI.on('gemini-usage:update', (raw: unknown) => {
      store.set(geminiUsageAtom, normalizeGeminiUsage(raw));
    })
  );

  // One read at startup (main skips it when agy is not installed).
  window.electronAPI.invoke('gemini-usage:get').then((raw: unknown) => {
    const data = normalizeGeminiUsage(raw);
    if (data) store.set(geminiUsageAtom, data);
  }).catch((error: Error) => {
    console.error('[GeminiUsageListeners] Failed to get initial usage:', error);
  });

  return () => {
    cleanups.forEach(fn => fn?.());
  };
}

/** Throttled in main to one agy read per minute. */
export async function refreshGeminiUsage(): Promise<GeminiUsageData | null> {
  try {
    const data = normalizeGeminiUsage(await window.electronAPI.invoke('gemini-usage:refresh'));
    if (data) store.set(geminiUsageAtom, data);
    return data;
  } catch (error) {
    console.error('[GeminiUsageListeners] Failed to refresh usage:', error);
    return null;
  }
}
