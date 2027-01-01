import { listEnabledModels } from '../ai/enabledModelCatalog';
import { rememberOfferedModels } from './mobileOfferedModels';
import type { ProviderEnablement } from '../ai/modelEnablementFilter';
import { getProviderCredentials } from '../credentials/providerCredentials';
import Store from '../../utils/privateSettingsStore';
import { getDefaultAIModel } from '../../utils/store';
import { logger } from '../../utils/logger';
import {
  getClaudeCodeModelShortLabel,
  getProviderDisplayName,
  parseModelInfo,
} from '@nimbalyst/runtime/ai/modelLabels';
import { CLAUDE_MODELS, OPENAI_MODELS, CLAUDE_CODE_VARIANTS_WITH_1M } from '@nimbalyst/runtime/ai/modelConstants';
import { AI_PROVIDER_TYPES, getClaudeCodeVariants, isAgentProvider } from '@nimbalyst/runtime/ai/server/types';
import { normalizeCodexProviderConfig, stripTransientProviderFields } from '@nimbalyst/runtime/ai/server/utils/modelConfigUtils';
import type { SyncedAvailableModel, SyncedProviderInfo } from '@nimbalyst/runtime/sync/types';

/**
 * The model catalog the desktop sends the phone in the settings payload, so
 * the mobile apps can label a session's agent, model and version without
 * model tables of their own.
 *
 * - `availableModels`: exactly what the desktop picker offers (shared
 *   `listEnabledModels`), each with a short badge label.
 * - `providers`: label, picker group and badge accent for every built-in
 *   provider (enabled or not) and each enabled extension agent provider.
 * - `modelLabels`: short labels for ids the picker does NOT offer (hidden
 *   models, pinned older versions, the static tables of enabled providers),
 *   so sessions on those models still get a badge. Static tables only.
 */
export interface MobileModelCatalog {
  availableModels: SyncedAvailableModel[];
  providers: SyncedProviderInfo[];
  modelLabels: Record<string, string>;
  defaultModel?: string;
}

const FALLBACK_DEFAULT_MODEL = 'claude-code:opus-1m';

/** Providers whose desktop label/version tables produce the short label. */
const TABLE_LABELLED_PROVIDERS = new Set(['claude-code', 'claude-code-cli', 'claude', 'openai', 'lmstudio']);

/** Today's mobile badge colours, as semantic tokens the phone maps to its palette. */
function providerAccent(provider: string): SyncedProviderInfo['accent'] {
  switch (provider) {
    case 'claude-code':
    case 'claude':
      return 'primary';
    case 'openai':
      return 'green';
    case 'lmstudio':
      return 'purple';
    default:
      return 'neutral';
  }
}

function shortLabelForId(modelId: string): string | undefined {
  return parseModelInfo(modelId)?.shortModelName || undefined;
}

/**
 * Short badge label for an offered model. Providers with desktop tables use
 * them (so an alias like `claude-code:opus` carries the current version);
 * the rest use the name their catalog reports, which is what the desktop
 * picker shows, instead of a truncated id.
 */
function shortLabelForModel(model: { id: string; name: string; provider: string }): string {
  if (TABLE_LABELLED_PROVIDERS.has(model.provider)) return shortLabelForId(model.id) ?? model.name;
  return model.name || shortLabelForId(model.id) || model.id;
}

/**
 * Labels for model ids not in `offered`, from static tables and the user's
 * hide lists only. Never calls a provider, the network, or a CLI.
 */
export function buildModelLabels(
  providers: Record<string, ProviderEnablement>,
  offered: ReadonlySet<string>,
): Record<string, string> {
  const labels: Record<string, string> = {};
  const add = (id: string, label: string | undefined) => {
    if (!label || offered.has(id) || labels[id]) return;
    labels[id] = label;
  };

  for (const family of ['claude-code', 'claude-code-cli'] as const) {
    if (!providers[family]?.enabled) continue;
    for (const variant of getClaudeCodeVariants(family)) {
      add(`${family}:${variant}`, getClaudeCodeModelShortLabel(`${family}:${variant}`));
    }
    for (const variant of CLAUDE_CODE_VARIANTS_WITH_1M) {
      add(`${family}:${variant}-1m`, getClaudeCodeModelShortLabel(`${family}:${variant}-1m`));
    }
  }
  if (providers['claude']?.enabled) {
    for (const m of CLAUDE_MODELS) add(`claude:${m.id}`, m.shortName);
  }
  if (providers['openai']?.enabled) {
    for (const m of OPENAI_MODELS) add(`openai:${m.id}`, m.shortName);
  }
  // Hidden models of any provider: existing sessions on them still need a badge.
  for (const entry of Object.values(providers)) {
    for (const id of entry?.hiddenModels ?? []) add(id, shortLabelForId(id));
  }
  return labels;
}

/**
 * Build the catalog from explicit settings. Separate from the store read so
 * tests can drive it with the same inputs as the desktop picker listing.
 */
export async function buildMobileModelCatalog(options: {
  providerSettings: Record<string, any>;
  apiKeys: Record<string, unknown>;
  defaultModel?: string;
}): Promise<MobileModelCatalog> {
  const { providerSettings, apiKeys } = options;
  // Mobile syncs one account-wide list, so OpenCode's project-scoped lane is
  // listed without a workspace, as for any window with no project open.
  const listing = await listEnabledModels({ providerSettings, apiKeys });

  const availableModels: SyncedAvailableModel[] = listing.models.map(m => ({
    id: m.id,
    name: m.name,
    provider: m.provider,
    shortName: shortLabelForModel(m),
  }));

  // Every built-in provider, enabled or not, so a session on a provider the
  // user later disabled still gets its label on the phone. Static data; the
  // pickers iterate availableModels, so these add no picker sections.
  const providerIds = new Set<string>(AI_PROVIDER_TYPES);
  for (const id of Object.keys(listing.providerLabels)) providerIds.add(id);
  for (const m of listing.models) providerIds.add(m.provider);
  const providers: SyncedProviderInfo[] = [...providerIds].map(id => {
    const extensionLabel = listing.providerLabels[id];
    return {
      id,
      label: extensionLabel ?? getProviderDisplayName(id),
      kind: extensionLabel !== undefined || isAgentProvider(id) ? 'agent' : 'chat',
      accent: providerAccent(id),
    };
  });

  // Phone create requests resolve unprefixed extension model ids against this.
  rememberOfferedModels(availableModels);

  const modelLabels = buildModelLabels(listing.providers, new Set(availableModels.map(m => m.id)));

  return { availableModels, providers, modelLabels, defaultModel: options.defaultModel };
}

/**
 * Catalog for the current desktop settings. On failure the phone keeps its
 * previous catalog: the fields are omitted rather than sent empty.
 */
export async function getMobileModelCatalog(): Promise<Partial<MobileModelCatalog>> {
  try {
    const aiStore = new Store<Record<string, unknown>>({ name: 'ai-settings' });
    const raw = aiStore.get('providerSettings', {}) as Record<string, any>;
    // Same normalization the AIService applies before ai:getModels reads it.
    const providerSettings = normalizeCodexProviderConfig(stripTransientProviderFields(raw));
    return await buildMobileModelCatalog({
      providerSettings,
      apiKeys: getProviderCredentials().availableKeys(),
      defaultModel: getDefaultAIModel() || FALLBACK_DEFAULT_MODEL,
    });
  } catch (err) {
    // Silence is correct here: settings still sync without the catalog, and
    // the next settings broadcast (any settings change or phone join) retries.
    logger.main.warn('[mobileModelCatalog] Failed to build model catalog for mobile sync:', err);
    return {};
  }
}

