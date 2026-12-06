// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { discoverGeminiModels, DEFAULT_GEMINI_MODEL_KEY } from '../geminiAntigravityModels';
import { AntigravityServerManager } from '../AntigravityServerManager';

// The server's `ModelDetails.maxTokens` is the CONTEXT WINDOW, while
// `maxTokens` everywhere else in Nimbalyst means the output cap -- see
// `ModelDefinition` in modelConstants.ts, which carries `maxTokens: 8192`
// alongside a separate `contextWindow`. Mapping one onto the other would hand
// a future consumer a 1,048,576-token "output limit", and the field that
// actually bounds a response was not being read at all. Numbers confirmed
// live against GetAvailableModels.
describe('AntigravityServerManager.getAvailableModels -- token fields', () => {
  function managerReturning(models: Record<string, unknown>) {
    const manager = new AntigravityServerManager();
    vi.spyOn(manager as unknown as { rpc: () => Promise<unknown> }, 'rpc').mockResolvedValue({
      response: { models },
    });
    return manager;
  }

  it('keeps the context window and the output ceiling apart', async () => {
    const manager = managerReturning({
      'gemini-3.8-flash-high': {
        model: 'MODEL_PLACEHOLDER_M318',
        displayName: 'Gemini 3.8 Flash (High)',
        maxTokens: 1_048_576,
        maxOutputTokens: 65_536,
      },
    });

    const info = (await manager.getAvailableModels({ httpsPort: 1, csrf: 'x', owned: false }))
      .get('gemini-3.8-flash-high');

    expect(info?.contextWindowTokens).toBe(1_048_576);
    expect(info?.maxOutputTokens).toBe(65_536);
    // The output ceiling must never pick up the context window.
    expect(info?.maxOutputTokens).not.toBe(1_048_576);
  });

  it('leaves both undefined for a model that declares no token fields', async () => {
    // gemini-3.1-flash-image, the one image model in the live catalog.
    const manager = managerReturning({ 'gemini-3.1-flash-image': { model: 'M999', displayName: 'Image' } });

    const info = (await manager.getAvailableModels({ httpsPort: 1, csrf: 'x', owned: false }))
      .get('gemini-3.1-flash-image');

    expect(info?.contextWindowTokens).toBeUndefined();
    expect(info?.maxOutputTokens).toBeUndefined();
  });
});

describe('desktop Flash catalog changes', () => {
  const ep = { httpsPort: 1, csrf: 'test', owned: false };
  const key = 'gemini-3.8-flash-tiered';
  const google = 'API_PROVIDER_GOOGLE_GEMINI';
  function setup(tieredFlash: string[], disabled = false) {
    const manager = new AntigravityServerManager();
    vi.spyOn(manager, 'findRunningEndpoint').mockResolvedValue(ep);
    vi.spyOn(manager as unknown as { rpc: (method: string) => Promise<unknown> }, 'rpc').mockImplementation(async method => {
      if (method === 'GetUserStatus') return { userStatus: { cascadeModelConfigData: { clientModelConfigs: [
        { modelOrAlias: { model: 'CLAUDE' }, disabled: true },
        ...(disabled ? [{ modelOrAlias: { model: 'FLASH' }, disabled: true }] : []),
      ] } } };
      return { response: { models: {
        [key]: { model: 'FLASH', apiProvider: google },
        'gemini-4-hydrogen-sonar': { model: 'SONAR', apiProvider: google },
        'tab_flash_lite_preview': { model: 'TAB', apiProvider: google },
      }, tieredModelIds: { flash: tieredFlash } } };
    });
    return manager;
  }
  it('discovers the advertised tiered slot and resolves the saved 3.7 Low selection and cold default', async () => {
    const manager = setup([key]);
    expect(await discoverGeminiModels(manager)).toContainEqual({ key, displayName: 'Gemini 3.8 Flash' });
    expect(await manager.resolveModelEnum('gemini-3.7-flash-low', ep)).toBe('FLASH');
    expect(await manager.resolveModelEnum(DEFAULT_GEMINI_MODEL_KEY, ep)).toBe('FLASH');
    await expect(manager.resolveModelEnum('gemini-4-hydrogen-low', ep)).rejects.toThrow();
  });
  it('honors an exact saved tier on servers that still provide it', async () => {
    const manager = setup([key]);
    const catalog = await manager.getAvailableModels(ep);
    catalog.set('gemini-3.7-flash-low', { key: 'gemini-3.7-flash-low', enum: 'LOW', displayName: 'Gemini 3.7 Flash (Low)', apiProvider: google });
    vi.spyOn(manager, 'getAvailableModels').mockResolvedValue(catalog);
    expect(await manager.resolveModelEnum('gemini-3.7-flash-low', ep)).toBe('LOW');
    await expect(manager.resolveModelEnum('gemini-3.10-flash-low', ep)).rejects.toThrow();
  });

  it('does not substitute an internal slot unless offered for Flash and enabled', async () => {
    for (const manager of [setup([]), setup([key], true)]) {
      expect(await discoverGeminiModels(manager)).toEqual([]);
      await expect(manager.resolveModelEnum('gemini-3.7-flash-low', ep)).rejects.toThrow();
    }
  });
});
