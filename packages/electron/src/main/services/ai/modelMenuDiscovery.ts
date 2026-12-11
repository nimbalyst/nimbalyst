import { BrowserWindow } from 'electron';
import { ModelRegistry } from '@nimbalyst/runtime/ai/server/ModelRegistry';
import { GeminiAntigravityProvider } from '@nimbalyst/runtime/ai/server/providers/GeminiAntigravityProvider';
import { OpenAICodexACPProvider } from '@nimbalyst/runtime/ai/server/providers/OpenAICodexACPProvider';
import { getSettingsService } from '../SettingsService';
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

/**
 * The setting that can change what the codex-acp adapter reports: the
 * credential ModelRegistry hands it (the OpenAI key). The provider's own
 * settings key is deliberately not here. It is written for display choices
 * such as hiding a model, and the settings service notifies on every write
 * whether or not the value changed, so listening to it threw away the
 * account's reported models for changes that cannot affect them.
 */
const CODEX_ACP_CATALOG_SETTINGS = new Set(['ai.apiKey.openai']);

/**
 * Forward ModelRegistry catalog changes to every open window, and drop the
 * Codex ACP adapter's reported list when the credential that can change it is written
 * (the menu falls back to the built-in list until the next session reports).
 * Idempotent.
 */
export function installModelCatalogBroadcast(): void {
  if (broadcastInstalled) return;
  broadcastInstalled = true;
  getSettingsService().subscribe((key) => {
    if (!CODEX_ACP_CATALOG_SETTINGS.has(key)) return;
    if (OpenAICodexACPProvider.resetReportedModels()) ModelRegistry.notifyCatalogChanged('openai-codex-acp');
  });
  ModelRegistry.onCatalogChanged((provider) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(MODEL_CATALOG_CHANGED_CHANNEL, { provider });
    }
  });
}
