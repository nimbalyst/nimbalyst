// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

const { windows } = vi.hoisted(() => ({ windows: [] as Array<{ isDestroyed: () => boolean; webContents: { send: ReturnType<typeof vi.fn> } }> }));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => windows } }));
const { settingsSubscribers } = vi.hoisted(() => ({ settingsSubscribers: [] as Array<(key: string, value: unknown) => void> }));
vi.mock('../../SettingsService', () => ({
  getSettingsService: () => ({
    subscribe: (fn: (key: string, value: unknown) => void) => {
      settingsSubscribers.push(fn);
      return () => {};
    },
  }),
}));

import { GeminiAntigravityProvider } from '@nimbalyst/runtime/ai/server/providers/GeminiAntigravityProvider';
import { ModelRegistry } from '@nimbalyst/runtime/ai/server/ModelRegistry';
import { OpenAICodexACPProvider } from '@nimbalyst/runtime/ai/server/providers/OpenAICodexACPProvider';
import {
  MODEL_CATALOG_CHANGED_CHANNEL,
  installModelCatalogBroadcast,
  startServersForModelMenu,
} from '../modelMenuDiscovery';

afterEach(() => {
  vi.restoreAllMocks();
  windows.length = 0;
});

// D14 (#1895): only opening the model menu or the Gemini settings page may
// start the Gemini language server. Every other catalog read passes nothing.
describe('startServersForModelMenu', () => {
  it('starts the Gemini server only for an explicit request with Gemini enabled', () => {
    const start = vi.spyOn(GeminiAntigravityProvider, 'startServerForModelMenu').mockImplementation(() => {});
    const enabled = { 'antigravity-gemini-agent': { enabled: true } };

    startServersForModelMenu(undefined, enabled);
    startServersForModelMenu({}, enabled);
    startServersForModelMenu({ startGeminiServer: 'yes' }, enabled);
    startServersForModelMenu({ startGeminiServer: true }, { 'antigravity-gemini-agent': { enabled: false } });
    expect(start).not.toHaveBeenCalled();

    startServersForModelMenu({ startGeminiServer: true }, enabled);
    expect(start).toHaveBeenCalledTimes(1);
  });
});

describe('installModelCatalogBroadcast', () => {
  it('tells every open window which provider catalog changed, once per change', () => {
    const live = { isDestroyed: () => false, webContents: { send: vi.fn() } };
    const closed = { isDestroyed: () => true, webContents: { send: vi.fn() } };
    windows.push(live, closed);

    installModelCatalogBroadcast();
    installModelCatalogBroadcast();
    ModelRegistry.notifyCatalogChanged('antigravity-gemini-agent');

    expect(live.webContents.send).toHaveBeenCalledTimes(1);
    expect(live.webContents.send).toHaveBeenCalledWith(MODEL_CATALOG_CHANGED_CHANNEL, { provider: 'antigravity-gemini-agent' });
    expect(closed.webContents.send).not.toHaveBeenCalled();
  });
});

// #1895: the Codex ACP menu lists what the adapter last reported. A change to
// its credential may change what it reports, so the list falls back to the
// built-in one until the next session reports. A write to the provider's own
// settings (hiding a model, an unchanged save) keeps the reported list.
describe('Codex ACP reported list and settings changes', () => {
  it('drops the reported list and announces it when the OpenAI key is written, and keeps it for provider settings writes', async () => {
    installModelCatalogBroadcast();
    expect(settingsSubscribers).toHaveLength(1);
    const notify = vi.spyOn(ModelRegistry, 'notifyCatalogChanged');
    const report = { currentModelId: 'gpt-5.3-codex', availableModels: [{ modelId: 'gpt-5.3-codex', name: 'gpt-5.3-codex' }] };

    OpenAICodexACPProvider.recordReportedModels(report);
    settingsSubscribers[0]('ai.provider.claude-code', {});
    expect((await OpenAICodexACPProvider.getModels()).map((m) => m.id)).toEqual(['openai-codex-acp:gpt-5.3-codex']);
    expect(notify).not.toHaveBeenCalled();

    settingsSubscribers[0]('ai.provider.openai-codex-acp', { enabled: true, hiddenModels: ['gpt-5.3-codex'] });
    expect((await OpenAICodexACPProvider.getModels()).map((m) => m.id)).toEqual(['openai-codex-acp:gpt-5.3-codex']);
    expect(notify).not.toHaveBeenCalled();

    settingsSubscribers[0]('ai.apiKey.openai', 'sk-new');
    expect((await OpenAICodexACPProvider.getModels()).map((m) => m.id)).toContain('openai-codex-acp:gpt-5.6-sol');
    expect(notify).toHaveBeenCalledWith('openai-codex-acp');
  });
});
