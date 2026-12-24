import { BrowserWindow } from "electron";
import { safeHandle } from "../utils/ipcRegistry";
import { getProviderCredentials } from "../services/credentials/providerCredentials";
import { getSettingsService } from "../services/SettingsService";
import {
  createOpenAICompatibleEndpointStore,
  type OpenAICompatibleEndpointStore,
  type SaveOpenAICompatibleEndpointInput,
} from "../services/ai/openAICompatibleEndpointStore";
import { ModelRegistry } from "@nimbalyst/runtime/ai/server/ModelRegistry";
import { OpenAICompatibleProvider } from "@nimbalyst/runtime/ai/server/providers/OpenAICompatibleProvider";
import type { OpenAICompatibleEndpoint } from "@nimbalyst/runtime/ai/server/providers/openAICompatible/openAICompatibleEndpoints";

let store: OpenAICompatibleEndpointStore | null = null;

export function getOpenAICompatibleEndpointStore(): OpenAICompatibleEndpointStore {
  return (store ??= createOpenAICompatibleEndpointStore({
    readEndpoints: () => getSettingsService().get("ai.openAICompatible.endpoints"),
    writeEndpoints: (endpoints: OpenAICompatibleEndpoint[]) =>
      getSettingsService().set("ai.openAICompatible.endpoints", endpoints),
    getKey: (name) => getProviderCredentials().get(name),
    hasKey: (name) =>
      getProviderCredentials().snapshot().credentials.some((c) => c.name === name && !c.workspacePath),
    setKey: (name, value) => getProviderCredentials().set(name, value),
    deleteKey: (name) => getProviderCredentials().delete(name),
    onChanged: () => {
      ModelRegistry.clearCache("openai-compatible");
      notifyOllamaUsageSettingsChanged();
    },
  }));
}

export function notifyOllamaUsageSettingsChanged(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send('ollama-usage:settings-changed');
    }
  }
}

/**
 * Endpoint management for the OpenAI-compatible provider (#1568). Also hands
 * the provider its settings-backed endpoint lookups, so chat and model
 * discovery read the same endpoints and keys.
 */
export function registerOpenAICompatibleHandlers(): void {
  const getStore = getOpenAICompatibleEndpointStore;
  OpenAICompatibleProvider.configureEndpoints({
    list: async () => getStore().listResolved(),
    resolve: async (endpointId) => getStore().resolve(endpointId),
  });

  safeHandle("openai-compatible:list", () => getStore().list());

  safeHandle("openai-compatible:save", (_event, input: SaveOpenAICompatibleEndpointInput) => {
    if (!input || typeof input !== "object") throw new Error("Invalid endpoint");
    getStore().save(input);
    return getStore().list();
  });

  safeHandle("openai-compatible:remove", (_event, endpointId: string) => {
    if (typeof endpointId !== "string" || !endpointId) throw new Error("Invalid endpoint id");
    getStore().remove(endpointId);
    return getStore().list();
  });

  // Test a saved endpoint and return the model ids it lists.
  safeHandle("openai-compatible:test", async (_event, endpointId: string) => {
    const endpoint = typeof endpointId === "string" ? getStore().resolve(endpointId) : null;
    if (!endpoint) return { success: false, error: "This endpoint was removed." };
    try {
      const modelIds = await OpenAICompatibleProvider.fetchEndpointModelIds(endpoint);
      ModelRegistry.clearCache("openai-compatible");
      return { success: true, modelIds };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}
