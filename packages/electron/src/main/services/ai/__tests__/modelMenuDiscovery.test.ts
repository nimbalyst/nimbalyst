// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

const { windows } = vi.hoisted(() => ({ windows: [] as Array<{ isDestroyed: () => boolean; webContents: { send: ReturnType<typeof vi.fn> } }> }));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => windows } }));
import { GeminiAntigravityProvider } from '@nimbalyst/runtime/ai/server/providers/GeminiAntigravityProvider';
import { ModelRegistry } from '@nimbalyst/runtime/ai/server/ModelRegistry';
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

