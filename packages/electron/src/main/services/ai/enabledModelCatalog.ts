import { getAgentProviderRegistry } from '../../extensions/AgentProviderRegistry';
import { isModelEnabled, resolveProviderEnabled, type ProviderEnablement } from './modelEnablementFilter';
import { ModelRegistry } from '@nimbalyst/runtime/ai/server/ModelRegistry';
import { withModelFamilies } from '@nimbalyst/runtime/ai/modelFamilies';
import type { AIModel, AIProviderType } from '@nimbalyst/runtime/ai/server/types';

/**
 * "What models does this install offer": the enabled subset the desktop
 * pickers show (`ai:getModels`) and the phone's picker (mobile settings sync).
 * One function so the two can't drift; mobile used to hand-build a narrower
 * provider set and its own filter.
 */

type ProviderSettings = Record<string, any>;

export interface EnabledModelCatalog {
  /** Enabled built-in models after `isModelEnabled`, then extension agent models. */
  models: AIModel[];
  /** Per built-in provider: enabled flag plus allow/hide lists. */
  providers: Record<AIProviderType, ProviderEnablement>;
  /** Extension contribution id -> manifest displayName. */
  providerLabels: Record<string, string>;
  /** Extension contribution id -> manifest icon. */
  providerIcons: Record<string, string>;
}

function lists(settings: any): Pick<ProviderEnablement, 'models' | 'hiddenModels'> {
  return { models: settings?.models, hiddenModels: settings?.hiddenModels };
}

/**
 * Enabled flag and allow/hide lists for every built-in provider. Pure: reads
 * only the settings and which API keys exist.
 */
export function buildEnabledProviders(
  providerSettings: ProviderSettings,
  apiKeys: Record<string, unknown>,
): Record<AIProviderType, ProviderEnablement> {
  const s = providerSettings;
  const claudeCodeSettings = s['claude-code'] || {};
  return {
    'claude': { enabled: s['claude']?.enabled === true && !!apiKeys['anthropic'], ...lists(s['claude']) },
    // Respect the user's toggle but don't require an API key -- Claude Code uses CLI auth.
    'claude-code': { enabled: claudeCodeSettings.enabled !== false, ...lists(claudeCodeSettings) },
    // Genuine `claude` CLI in a terminal. Off by default; uses its own login.
    'claude-code-cli': { enabled: resolveProviderEnabled('claude-code-cli', s['claude-code-cli']), ...lists(s['claude-code-cli']) },
    'openai': { enabled: s['openai']?.enabled === true && !!apiKeys['openai'], ...lists(s['openai']) },
    // These each authenticate through their own CLI or config, so no API key is
    // required -- but they still need models/hiddenModels forwarded, or hiding a
    // model in Settings does nothing to the session picker (#1382).
    'openai-codex': { enabled: s['openai-codex']?.enabled === true, ...lists(s['openai-codex']) },
    // Deprecated: never offered, whatever the stored setting says. Sessions already on it keep running.
    'openai-codex-acp': { enabled: false, ...lists(s['openai-codex-acp']) },
    'opencode': { enabled: s['opencode']?.enabled === true, ...lists(s['opencode']) },
    'copilot-cli': { enabled: s['copilot-cli']?.enabled === true, ...lists(s['copilot-cli']) },
    'grok-build': { enabled: resolveProviderEnabled('grok-build', s['grok-build']), ...lists(s['grok-build']) },
    'cursor-agent': { enabled: resolveProviderEnabled('cursor-agent', s['cursor-agent']), ...lists(s['cursor-agent']) },
    'antigravity-gemini-agent': {
      enabled: resolveProviderEnabled('antigravity-gemini-agent', s['antigravity-gemini-agent']),
      ...lists(s['antigravity-gemini-agent']),
    },
    'lmstudio': { enabled: s['lmstudio']?.enabled === true, ...lists(s['lmstudio']) },
    'openai-compatible': { enabled: s['openai-compatible']?.enabled === true, ...lists(s['openai-compatible']) },
  } as Record<AIProviderType, ProviderEnablement>;
}

/**
 * List the enabled models. Fetches only from enabled providers (a disabled
 * LMStudio must not make a network call). `workspacePath` scopes OpenCode,
 * whose provider set comes from project config.
 */
export async function listEnabledModels(options: {
  providerSettings: ProviderSettings;
  apiKeys: Record<string, unknown>;
  workspacePath?: string;
}): Promise<EnabledModelCatalog> {
  const { providerSettings, apiKeys, workspacePath } = options;
  const providers = buildEnabledProviders(providerSettings, apiKeys);

  const enabledProviderSet = new Set(
    (Object.entries(providers) as [AIProviderType, ProviderEnablement][])
      .filter(([, v]) => v.enabled)
      .map(([k]) => k),
  );
  const modelsConfig = {
    ...apiKeys,
    lmstudio_url: providerSettings['lmstudio']?.baseUrl || 'http://127.0.0.1:8234',
  };
  const allModels = await ModelRegistry.getAllModels(modelsConfig as any, workspacePath, enabledProviderSet);

  // The gate is a pure, unit-tested function so the claude-code family (SDK +
  // CLI) can't silently hide a shipped variant again (NIM-1486).
  const models = withModelFamilies(allModels, model =>
    isModelEnabled(model, providers[model.provider as AIProviderType]),
  );

  // Extension-contributed agent providers (aiAgentProviders). `providers` is
  // keyed on AIProviderType, so the filter above drops them; append after it
  // under the flat contribution id that session.provider carries.
  const providerLabels: Record<string, string> = {};
  const providerIcons: Record<string, string> = {};
  for (const agentEntry of getAgentProviderRegistry().list()) {
    if (agentEntry.status === 'denied') continue;
    providerLabels[agentEntry.contributionId] =
      agentEntry.contribution.displayName || agentEntry.contributionId;
    if (agentEntry.contribution.icon) {
      providerIcons[agentEntry.contributionId] = agentEntry.contribution.icon;
    }
    const contributed = (agentEntry.contribution.models ?? []).map(m => ({
      id: m.id, name: m.name, provider: agentEntry.contributionId as AIProviderType,
    }));
    models.push(...withModelFamilies(contributed, () => true));
  }

  return { models, providers, providerLabels, providerIcons };
}
