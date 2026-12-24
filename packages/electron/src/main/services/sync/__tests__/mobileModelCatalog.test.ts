// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getAllModels: vi.fn(),
  agentEntries: [] as unknown[],
  execFile: vi.fn(),
  spawn: vi.fn(),
}));
vi.mock('@nimbalyst/runtime/ai/server/ModelRegistry', () => ({ ModelRegistry: { getAllModels: h.getAllModels } }));
vi.mock('../../../extensions/AgentProviderRegistry', () => ({ getAgentProviderRegistry: () => ({ list: () => h.agentEntries }) }));
vi.mock('../../ai/headlessAgentAvailability', () => ({ isHeadlessAgentAvailable: () => false }));
vi.mock('child_process', () => ({ execFile: h.execFile, spawn: h.spawn, default: { execFile: h.execFile, spawn: h.spawn } }));

import { listEnabledModels } from '../../ai/enabledModelCatalog';
import { buildMobileModelCatalog, buildModelLabels } from '../mobileModelCatalog';
import { buildEnabledProviders } from '../../ai/enabledModelCatalog';
import { buildAgentModelCatalog, formatModelListing } from '../../ai/agentModelCatalog';
import { CLAUDE_CODE_VARIANT_VERSIONS } from '@nimbalyst/runtime/ai/modelConstants';

const providerSettings = {
  'claude-code': { enabled: true, hiddenModels: ['claude-code:opus-4-6'] },
  openai: { enabled: true },
  'copilot-cli': { enabled: true },
  'grok-build': { enabled: true },
  lmstudio: { enabled: false },
};
const apiKeys = { openai: 'set' };

beforeEach(() => {
  h.getAllModels.mockReset();
  h.execFile.mockReset();
  h.spawn.mockReset();
  h.getAllModels.mockImplementation(async (_config: unknown, _ws: unknown, enabled: Set<string>) => [
    { id: 'claude-code:opus', name: 'Opus', provider: 'claude-code' },
    { id: 'claude-code:opus-4-6', name: 'Opus 4.6', provider: 'claude-code' },
    { id: 'openai:gpt-5.5', name: 'GPT-5.5', provider: 'openai' },
    { id: 'copilot-cli:gpt-5.5', name: 'GPT-5.5 (Copilot)', provider: 'copilot-cli' },
    { id: 'grok-build:grok-5', name: 'Grok 5', provider: 'grok-build' },
  ].filter(m => enabled.has(m.provider)));
  h.agentEntries = [{
    status: 'active',
    contributionId: 'acme-agent',
    contribution: { displayName: 'Acme Agent', models: [{ id: 'acme-agent:fast', name: 'Acme Fast' }] },
  }];
});

it('offers the phone the same providers and models as the desktop picker listing', async () => {
  const listing = await listEnabledModels({ providerSettings, apiKeys });
  const catalog = await buildMobileModelCatalog({ providerSettings, apiKeys, defaultModel: 'claude-code:opus' });

  expect(catalog.availableModels.map(m => m.id)).toEqual(listing.models.map(m => m.id));
  expect(new Set(catalog.availableModels.map(m => m.provider))).toEqual(new Set(listing.models.map(m => m.provider)));
  // Providers the old mobile list dropped, and an extension agent with its manifest label.
  expect(catalog.providers.find(p => p.id === 'acme-agent')).toEqual({ id: 'acme-agent', label: 'Acme Agent', kind: 'agent', accent: 'neutral' });
  expect(catalog.providers.find(p => p.id === 'copilot-cli')?.kind).toBe('agent');
  expect(catalog.providers.find(p => p.id === 'openai')).toEqual({ id: 'openai', label: 'OpenAI', kind: 'chat', accent: 'green' });
  expect(catalog.providers.find(p => p.id === 'claude-code')?.accent).toBe('primary');
  expect(catalog.defaultModel).toBe('claude-code:opus');
});

it('lists for agents the models the picker offers, minus ones a new session could not run', async () => {
  h.getAllModels.mockImplementation(async () => [
    { id: 'claude-code:opus', name: 'Opus', provider: 'claude-code' },
    { id: 'openai:gpt-5.5', name: 'GPT-5.5', provider: 'openai' },
    { id: 'openai:gpt-revoked', name: 'GPT Revoked', provider: 'openai', unavailable: true },
  ]);

  const catalog = await buildAgentModelCatalog({ providerSettings, apiKeys });

  // `openai:gpt` is the versionless "Latest" entry the picker derives from gpt-5.5.
  expect(catalog.map(m => m.id)).toEqual(['claude-code:opus', 'openai:gpt-5.5', 'openai:gpt', 'acme-agent:fast']);
  // An extension agent is named by its manifest, a built-in by the desktop label.
  expect(formatModelListing(catalog, 'claude-code:opus', 'fast')).toEqual({
    defaultModel: 'claude-code:opus',
    query: 'fast',
    matched: 1,
    offered: 4,
    providers: [{ provider: 'acme-agent', name: 'Acme Agent', models: [{ id: 'acme-agent:fast', name: 'Acme Fast' }] }],
  });
});

it('labels a disabled built-in provider without offering its models', async () => {
  const catalog = await buildMobileModelCatalog({ providerSettings, apiKeys });
  expect(providerSettings.lmstudio.enabled).toBe(false);
  expect(catalog.providers.find(p => p.id === 'lmstudio')).toEqual({ id: 'lmstudio', label: 'LMStudio', kind: 'chat', accent: 'purple' });
  expect(catalog.availableModels.some(m => m.provider === 'lmstudio')).toBe(false);
});

it('labels the claude-code:opus alias with the version from the desktop table', async () => {
  const catalog = await buildMobileModelCatalog({ providerSettings, apiKeys });
  const opus = catalog.availableModels.find(m => m.id === 'claude-code:opus');
  expect(opus?.shortName).toBe(`Opus ${CLAUDE_CODE_VARIANT_VERSIONS.opus}`);
});

it('moves a hidden model out of availableModels and into modelLabels', async () => {
  const catalog = await buildMobileModelCatalog({ providerSettings, apiKeys });
  expect(catalog.availableModels.map(m => m.id)).not.toContain('claude-code:opus-4-6');
  expect(catalog.modelLabels['claude-code:opus-4-6']).toBe(`Opus ${CLAUDE_CODE_VARIANT_VERSIONS['opus-4-6']}`);
  // modelLabels never repeats an offered id.
  for (const m of catalog.availableModels) expect(catalog.modelLabels).not.toHaveProperty(m.id);
});

it('builds modelLabels from static tables without a network or CLI call', () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  const labels = buildModelLabels(buildEnabledProviders(providerSettings, apiKeys), new Set());
  expect(Object.keys(labels).length).toBeGreaterThan(10);
  expect(labels['claude-code:sonnet']).toBe(`Sonnet ${CLAUDE_CODE_VARIANT_VERSIONS.sonnet}`);
  expect(h.getAllModels).not.toHaveBeenCalled();
  expect(h.execFile).not.toHaveBeenCalled();
  expect(h.spawn).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

it('fetches and offers OpenAI-compatible endpoint models only when that provider is enabled (#1568)', async () => {
  h.getAllModels.mockImplementation(async (_config: unknown, _ws: unknown, enabled: Set<string>) =>
    enabled.has('openai-compatible')
      ? [{ id: 'openai-compatible:ep_1/qwen2.5:14b', name: 'Local / qwen2.5:14b', provider: 'openai-compatible' }]
      : []);

  const off = await listEnabledModels({ providerSettings, apiKeys });
  const on = await listEnabledModels({
    providerSettings: { ...providerSettings, 'openai-compatible': { enabled: true } },
    apiKeys,
  });

  expect(off.models.some(m => m.provider === 'openai-compatible')).toBe(false);
  expect(on.models.map(m => m.id)).toContain('openai-compatible:ep_1/qwen2.5:14b');
});
