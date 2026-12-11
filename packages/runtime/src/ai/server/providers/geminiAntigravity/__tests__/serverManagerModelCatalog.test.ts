// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { discoverGeminiModels, DEFAULT_GEMINI_MODEL_KEY, startGeminiServerForDiscovery } from '../geminiAntigravityModels';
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
      await expect(manager.resolveModelEnum(DEFAULT_GEMINI_MODEL_KEY, ep)).rejects.toThrow(
        /No compatible Gemini model is available/,
      );
    }
  });

  it('discovers entitled top-tier non-Flash models and resolves cold default when no Flash model is entitled (#2068)', async () => {
    const manager = new AntigravityServerManager();
    vi.spyOn(manager, 'findRunningEndpoint').mockResolvedValue(ep);
    vi.spyOn(manager as unknown as { rpc: (method: string) => Promise<unknown> }, 'rpc').mockImplementation(async method => {
      if (method === 'GetUserStatus') {
        return {
          userStatus: {
            cascadeModelConfigData: {
              clientModelConfigs: [
                { modelOrAlias: { model: 'H_LOW' }, label: 'Gemini 4 Hydrogen (Low)' },
                { modelOrAlias: { model: 'H_MED' }, label: 'Gemini 4 Hydrogen (Medium)' },
                { modelOrAlias: { model: 'H_HIGH' }, label: 'Gemini 4 Hydrogen (High)' },
                { modelOrAlias: { model: 'H_XHIGH' }, label: 'Gemini 4 Hydrogen (XHigh)' },
                { modelOrAlias: { model: 'CARBON' }, label: 'Gemini 4 Carbon' },
                { modelOrAlias: { model: 'NEON' }, label: 'Gemini 4 Neon' },
                { modelOrAlias: { model: 'FLASH' }, disabled: true },
              ],
            },
          },
        };
      }
      return {
        response: {
          models: {
            [key]: { model: 'FLASH', apiProvider: google },
            'gemini-4-hydrogen-low': { model: 'H_LOW', displayName: 'Gemini 4 Hydrogen (Low)', apiProvider: google },
            'gemini-4-hydrogen-medium': { model: 'H_MED', displayName: 'Gemini 4 Hydrogen (Medium)', apiProvider: google },
            'gemini-4-hydrogen-high': { model: 'H_HIGH', displayName: 'Gemini 4 Hydrogen (High)', apiProvider: google },
            'gemini-4-hydrogen-xhigh': { model: 'H_XHIGH', displayName: 'Gemini 4 Hydrogen (XHigh)', apiProvider: google },
            'gemini-4-carbon': { model: 'CARBON', apiProvider: google },
            'gemini-4-neon': { model: 'NEON', displayName: 'Gemini 4 Neon', apiProvider: google },
            'gemini-4-hydrogen-sonar': { model: 'SONAR', apiProvider: google },
          },
          tieredModelIds: { flash: [key] },
        },
      };
    });

    expect(await discoverGeminiModels(manager)).toEqual([
      { key: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon' },
      { key: 'gemini-4-hydrogen-high', displayName: 'Gemini 4 Hydrogen (High)' },
      { key: 'gemini-4-hydrogen-low', displayName: 'Gemini 4 Hydrogen (Low)' },
      { key: 'gemini-4-hydrogen-medium', displayName: 'Gemini 4 Hydrogen (Medium)' },
      { key: 'gemini-4-hydrogen-xhigh', displayName: 'Gemini 4 Hydrogen (XHigh)' },
      { key: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
    ]);
    // Cold-start default falls back to the first entitled model in the account's order.
    expect(await manager.resolveModelEnum(DEFAULT_GEMINI_MODEL_KEY, ep)).toBe('H_LOW');
    // Explicit top-tier models resolve directly.
    expect(await manager.resolveModelEnum('gemini-4-hydrogen-xhigh', ep)).toBe('H_XHIGH');
    expect(await manager.resolveModelEnum('gemini-4-carbon', ep)).toBe('CARBON');
    // A saved Flash tier still does not silently jump to a non-Flash model family.
    await expect(manager.resolveModelEnum('gemini-3.7-flash-low', ep)).rejects.toThrow(
      /No compatible Gemini Flash model is available/,
    );
  });

  it('prefers Flash for the cold default when both tiered Flash and top-tier models are entitled', async () => {
    const manager = new AntigravityServerManager();
    vi.spyOn(manager, 'findRunningEndpoint').mockResolvedValue(ep);
    vi.spyOn(manager as unknown as { rpc: (method: string) => Promise<unknown> }, 'rpc').mockImplementation(async method => {
      if (method === 'GetUserStatus') {
        return {
          userStatus: {
            cascadeModelConfigData: {
              clientModelConfigs: [
                { modelOrAlias: { model: 'H_MED' }, label: 'Gemini 4 Hydrogen (Medium)' },
              ],
            },
          },
        };
      }
      return {
        response: {
          models: {
            [key]: { model: 'FLASH', apiProvider: google },
            'gemini-4-hydrogen-medium': { model: 'H_MED', displayName: 'Gemini 4 Hydrogen (Medium)', apiProvider: google },
          },
          tieredModelIds: { flash: [key] },
        },
      };
    });

    expect(await discoverGeminiModels(manager)).toEqual([
      { key, displayName: 'Gemini 3.8 Flash' },
      { key: 'gemini-4-hydrogen-medium', displayName: 'Gemini 4 Hydrogen (Medium)' },
    ]);
    expect(await manager.resolveModelEnum(DEFAULT_GEMINI_MODEL_KEY, ep)).toBe('FLASH');
  });
});


// #1895 and D14: a catalog read never starts the language server. Only an
// explicit request (opening the model menu or the Gemini settings page) does,
// and it starts the server exactly the way a session does.
describe('Gemini discovery and the language server (#1895)', () => {
  const ep = { httpsPort: 1, csrf: 'test', owned: true };
  const google = 'API_PROVIDER_GOOGLE_GEMINI';
  const placeholder = [{ key: DEFAULT_GEMINI_MODEL_KEY, displayName: 'Gemini (Desktop default)' }];
  const accountCatalog = {
    response: {
      models: {
        'gemini-3.8-flash-tiered': { model: 'FLASH', apiProvider: google },
        'gemini-4-carbon': { model: 'CARBON', displayName: 'Gemini 4 Carbon', apiProvider: google },
      },
      tieredModelIds: { flash: ['gemini-3.8-flash-tiered'] },
    },
  };
  const accountStatus = { userStatus: { cascadeModelConfigData: { clientModelConfigs: [{ modelOrAlias: { model: 'CARBON' } }] } } };
  const accountModels = [
    { key: 'gemini-3.8-flash-tiered', displayName: 'Gemini 3.8 Flash' },
    { key: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon' },
  ];

  function rpcAnswering(manager: AntigravityServerManager) {
    return vi.spyOn(manager as unknown as { rpc: (method: string) => Promise<unknown> }, 'rpc')
      .mockImplementation(async method => (method === 'GetUserStatus' ? accountStatus : accountCatalog));
  }

  function managerWithoutHub() {
    const manager = new AntigravityServerManager();
    vi.spyOn(manager as unknown as { discoverRunningHub: () => Promise<unknown> }, 'discoverRunningHub').mockResolvedValue(null);
    const spawn = vi.spyOn(manager as unknown as { spawnStandaloneSerialized: () => Promise<unknown> }, 'spawnStandaloneSerialized')
      .mockResolvedValue(ep);
    vi.spyOn(manager as unknown as { isHealthy: () => Promise<boolean> }, 'isHealthy').mockResolvedValue(true);
    return { manager, spawn };
  }

  it('a catalog read with no server running never starts one', async () => {
    const { manager, spawn } = managerWithoutHub();
    const start = vi.spyOn(manager, 'ensureRunning');
    expect(await discoverGeminiModels(manager)).toEqual(placeholder);
    expect(start).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('an explicit request starts the server once, then reads list the account models', async () => {
    const { manager, spawn } = managerWithoutHub();
    rpcAnswering(manager);
    const established = vi.fn();
    manager.onEndpointEstablished(established);

    startGeminiServerForDiscovery(manager);
    startGeminiServerForDiscovery(manager);
    await vi.waitFor(() => expect(established).toHaveBeenCalledTimes(1));
    expect(spawn).toHaveBeenCalledTimes(1);

    // Server up: a further request does nothing.
    startGeminiServerForDiscovery(manager);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(await discoverGeminiModels(manager)).toEqual(accountModels);
  });

  it('keeps the last discovered list when a later discovery fails', async () => {
    const manager = new AntigravityServerManager();
    const find = vi.spyOn(manager, 'findRunningEndpoint').mockResolvedValue(ep);
    const rpc = rpcAnswering(manager);
    expect(await discoverGeminiModels(manager)).toEqual(accountModels);

    rpc.mockRejectedValue(new Error('connect ECONNREFUSED'));
    expect(await discoverGeminiModels(manager)).toEqual(accountModels);

    find.mockResolvedValue(null);
    expect(await discoverGeminiModels(manager)).toEqual(accountModels);
  });

  it('does not retry a failed start within the backoff window', async () => {
    const manager = new AntigravityServerManager();
    const start = vi.spyOn(manager, 'ensureRunning').mockRejectedValue(new Error('not signed in'));

    startGeminiServerForDiscovery(manager);
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    startGeminiServerForDiscovery(manager);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('a server this process spawned is stopped on process exit, whoever started it', async () => {
    const once = vi.spyOn(process, 'once');
    const { manager } = managerWithoutHub();
    const stop = vi.spyOn(manager, 'stop');

    await manager.ensureRunning();
    manager.clearEndpoint();
    await manager.ensureRunning();

    const exitHooks = once.mock.calls.filter(([event]) => event === 'exit');
    expect(exitHooks).toHaveLength(1);
    (exitHooks[0][1] as () => void)();
    expect(stop).toHaveBeenCalledTimes(1);
    once.mockRestore();
  });

  it('the exit cleanup is in place while the spawned server is still starting', async () => {
    const once = vi.spyOn(process, 'once');
    const { manager, spawn } = managerWithoutHub();
    spawn.mockReturnValue(new Promise(() => {}));
    const stop = vi.spyOn(manager, 'stop');

    void manager.ensureRunning();
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));

    const exitHooks = once.mock.calls.filter(([event]) => event === 'exit');
    expect(exitHooks).toHaveLength(1);
    (exitHooks[0][1] as () => void)();
    expect(stop).toHaveBeenCalledTimes(1);
    once.mockRestore();
  });

  it('attaching to an IDE hub registers no exit cleanup', async () => {
    const once = vi.spyOn(process, 'once');
    const manager = new AntigravityServerManager();
    vi.spyOn(manager as unknown as { discoverRunningHub: () => Promise<unknown> }, 'discoverRunningHub')
      .mockResolvedValue({ ...ep, owned: false });

    await manager.ensureRunning();

    expect(once.mock.calls.filter(([event]) => event === 'exit')).toHaveLength(0);
    once.mockRestore();
  });
});
