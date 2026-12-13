import { listEnabledModels } from './enabledModelCatalog';
import { filterModels, type OfferedModel } from './modelNameMatching';
import { getProviderCredentials } from '../credentials/providerCredentials';
import Store from '../../utils/privateSettingsStore';
import { getDefaultAIModel } from '../../utils/store';
import { getProviderDisplayName } from '@nimbalyst/runtime/ai/modelLabels';
import { normalizeCodexProviderConfig, stripTransientProviderFields } from '@nimbalyst/runtime/ai/server/utils/modelConfigUtils';

/**
 * The models this install offers, for agents: the same enabled set the model
 * picker shows (`listEnabledModels`), so an agent can find the id for a model
 * the user named without reading Nimbalyst's source.
 */

/**
 * Enabled models from explicit settings; separate from the store read so tests
 * drive it with the same inputs as the picker listing. `workspacePath` scopes
 * OpenCode, whose providers come from project config. A model the picker keeps
 * only because a session already uses it (`unavailable`: a new turn would fail)
 * is left out, since everything listed here is offered for starting new work.
 */
export async function buildAgentModelCatalog(options: {
  providerSettings: Record<string, any>;
  apiKeys: Record<string, unknown>;
  workspacePath?: string;
}): Promise<OfferedModel[]> {
  const listing = await listEnabledModels(options);
  return listing.models
    .filter(model => !model.unavailable)
    .map(model => ({
      id: model.id,
      name: model.name,
      provider: model.provider,
      providerName: listing.providerLabels[model.provider] ?? getProviderDisplayName(model.provider),
    }));
}

/** The catalog for the current desktop settings. */
export async function loadAgentModelCatalog(workspacePath?: string): Promise<OfferedModel[]> {
  const store = new Store<Record<string, unknown>>({ name: 'ai-settings' });
  // Same normalization the AIService applies before ai:getModels reads it.
  const providerSettings = normalizeCodexProviderConfig(
    stripTransientProviderFields(store.get('providerSettings', {}) as Record<string, any>),
  );
  return buildAgentModelCatalog({
    providerSettings,
    apiKeys: getProviderCredentials().availableKeys(),
    workspacePath,
  });
}

/** `ai_list_models` payload: offered models grouped by provider, optionally filtered by name. */
export function formatModelListing(catalog: readonly OfferedModel[], defaultModel: string | null, query?: string) {
  const wanted = query?.trim();
  const models = wanted ? filterModels(wanted, catalog) : catalog;

  const providers: Array<{ provider: string; name: string; models: Array<{ id: string; name: string }> }> = [];
  for (const model of models) {
    let group = providers.find(entry => entry.provider === model.provider);
    if (!group) {
      group = { provider: model.provider, name: model.providerName, models: [] };
      providers.push(group);
    }
    group.models.push({ id: model.id, name: model.name });
  }

  return {
    defaultModel,
    ...(wanted ? { query: wanted } : {}),
    matched: models.length,
    offered: catalog.length,
    providers,
  };
}

export async function listModelsForAgent(workspacePath: string | undefined, query?: string): Promise<string> {
  const catalog = await loadAgentModelCatalog(workspacePath);
  return JSON.stringify(formatModelListing(catalog, getDefaultAIModel() ?? null, query), null, 2);
}
