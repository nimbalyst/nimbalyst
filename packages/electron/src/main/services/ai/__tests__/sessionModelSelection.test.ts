// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelRegistry } from '@nimbalyst/runtime/ai/server/ModelRegistry';
import { withModelFamilies } from '@nimbalyst/runtime/ai/modelFamilies';
import { resolveModelForRun } from '../resolveModelForRun';
import { ModelIdentifier } from '@nimbalyst/runtime/ai/server/types';
import { resolveSessionModelSelection } from '../sessionModelSelection';
import { buildEnabledProviders } from '../enabledModelCatalog';

describe('versionless selections', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const catalog = (...names: string[]) => names.map(name => ({
    provider: 'openai-codex' as const, id: 'openai-codex:' + name, name,
  }));
  const ctx = {
    getNormalizedProviderSettings: () => ({ 'openai-codex': { hiddenModels: ['openai-codex:gpt-7-astra'] } }),
    getApiKeyForProvider: () => undefined,
  };

  it('uses the latest eligible version each time without reinterpreting an explicit pin', async () => {
    const load = vi.spyOn(ModelRegistry, 'getModelsForProvider')
      .mockResolvedValueOnce(catalog('gpt-6-astra', 'gpt-6.3-astra', 'gpt-7-astra', 'gpt-9-sol', 'gpt-8-astra-mini'))
      .mockResolvedValueOnce(catalog('gpt-6.10-astra', 'gpt-6.9-astra'))
      .mockResolvedValueOnce(catalog('gpt-7-astra'));
    const run = (id: string) => resolveModelForRun(ctx, 'openai-codex', id, '/project');
    expect(await run('openai-codex:gpt-6-astra')).toBe('openai-codex:gpt-6-astra');
    expect(load).not.toHaveBeenCalled();
    expect(await run('openai-codex:gpt-astra')).toBe('openai-codex:gpt-6.3-astra');
    expect(await run('gpt-astra')).toBe('gpt-6.10-astra');
    await expect(run('openai-codex:gpt-astra')).rejects.toThrow('No enabled model');
  });

  it('derives families from the catalog, preserving native ids, namespaces, variants and capabilities', () => {
    const entries = withModelFamilies([
      ...catalog('gpt-6-sol', 'gpt-6.2-sol', 'gpt-5-mini', 'gpt-4o', 'native', 'native-4'),
      { ...catalog('gpt-7-sol')[0], unavailable: true },
      { provider: 'claude-code', id: 'claude-code:custom/my-7', name: 'Gateway' },
      { provider: 'claude', id: 'claude:claude-opus-4-8-20260102', name: 'Older' },
      { provider: 'claude', id: 'claude:claude-opus-5-1', name: 'Newer', contextWindow: 120000 },
      { provider: 'opencode', id: 'opencode:org-9/gpt-7-sol', name: 'Sol' },
    ], () => true);
    expect(entries.filter(m => m.resolvedModelId).map(m => [m.id, m.resolvedModelId])).toEqual([
      ['openai-codex:gpt-sol', 'openai-codex:gpt-6.2-sol'],
      ['openai-codex:gpt-mini', 'openai-codex:gpt-5-mini'],
      ['claude:claude-opus', 'claude:claude-opus-5-1'],
      ['opencode:org-9/gpt-sol', 'opencode:org-9/gpt-7-sol'],
    ]);
    expect(entries.find(m => m.id === 'claude:claude-opus')?.contextWindow).toBe(120000);
  });
});

describe('resolveSessionModelSelection', () => {
  it('derives the provider from a provider-qualified Codex model', () => {
    expect(resolveSessionModelSelection('claude-code', 'openai-codex:gpt-5.6-sol')).toEqual({
      provider: 'openai-codex',
      model: 'openai-codex:gpt-5.6-sol',
    });
  });

  it('keeps a matching Claude provider and model', () => {
    expect(resolveSessionModelSelection('claude-code', 'claude-code:sonnet')).toEqual({
      provider: 'claude-code',
      model: 'claude-code:sonnet',
    });
  });

  it('uses the requested provider default when no model is provided', () => {
    const selection = resolveSessionModelSelection('openai-codex');

    expect(selection.provider).toBe('openai-codex');
    expect(selection.model).toBe(ModelIdentifier.getDefaultModelId('openai-codex'));
  });

  // The ACP Codex provider is deprecated: sessions already on it keep it, new ones never get it.
  it('gives a new session the main Codex provider when the ACP one is asked for', () => {
    expect(resolveSessionModelSelection('claude-code', 'openai-codex-acp:gpt-5.6-sol')).toEqual({
      provider: 'openai-codex',
      model: 'openai-codex:gpt-5.6-sol',
    });
    const fromProviderOnly = resolveSessionModelSelection('openai-codex-acp');
    expect(fromProviderOnly.provider).toBe('openai-codex');
    expect(fromProviderOnly.model).toBe(ModelIdentifier.getDefaultModelId('openai-codex'));
  });
});

describe('buildEnabledProviders', () => {
  it('never offers the deprecated ACP Codex provider, even where its stored setting is on', () => {
    const providers = buildEnabledProviders(
      { 'openai-codex': { enabled: true }, 'openai-codex-acp': { enabled: true } } as any,
      {},
    );
    expect(providers['openai-codex-acp'].enabled).toBe(false);
    expect(providers['openai-codex'].enabled).toBe(true);
  });
});
