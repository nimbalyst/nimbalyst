import { describe, expect, it } from 'vitest';
import { ModelIdentifier } from '@nimbalyst/runtime/ai/server/types';
import { resolveSessionModelSelection } from '../sessionModelSelection';
import { buildEnabledProviders } from '../enabledModelCatalog';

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
