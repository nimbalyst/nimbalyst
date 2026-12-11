import { BrowserWindow } from 'electron';
import { ModelRegistry } from '@nimbalyst/runtime/ai/server/ModelRegistry';
import { GeminiAntigravityProvider } from '@nimbalyst/runtime/ai/server/providers/GeminiAntigravityProvider';
import { resolveProviderEnabled } from './modelEnablementFilter';

/**
 * Model-menu discovery (#1895).
 *
 * The Gemini model list only comes from the Antigravity language server, a
 * long-lived process. Decision D14: only an explicit action that shows
 * interest in Gemini's models may start it, which is opening the model menu
 * or opening the Gemini settings page. Those two renderer paths pass
 * `{ startGeminiServer: true }` on their catalog read; every other read
 * (picker mount, settings load, mobile sync, background refresh) passes
 * nothing and never starts it.
 *
 * When a provider's catalog changes outside a read (the server came up, a
 * Codex ACP session reported its models), main tells every window so a
 * mounted or open model menu re-reads.
 */

export const MODEL_CATALOG_CHANGED_CHANNEL = 'ai:model-catalog-changed';

/** Start what an explicit model-menu or Gemini-settings open asked for. Never waits. */
export function startServersForModelMenu(options: unknown, providerSettings: Record<string, any>): void {
  if ((options as { startGeminiServer?: unknown } | null | undefined)?.startGeminiServer !== true) return;
  if (!resolveProviderEnabled('antigravity-gemini-agent', providerSettings?.['antigravity-gemini-agent'])) return;
  GeminiAntigravityProvider.startServerForModelMenu();
}

let broadcastInstalled = false;

/** Forward ModelRegistry catalog changes to every open window. Idempotent. */
export function installModelCatalogBroadcast(): void {
  if (broadcastInstalled) return;
  broadcastInstalled = true;
  ModelRegistry.onCatalogChanged((provider) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(MODEL_CATALOG_CHANGED_CHANNEL, { provider });
    }
  });
}
