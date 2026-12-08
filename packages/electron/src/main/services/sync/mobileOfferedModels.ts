import { getAgentProviderRegistry } from '../../extensions/AgentProviderRegistry';
import { AI_PROVIDER_TYPES } from '@nimbalyst/runtime/ai/server/types';

/**
 * Provider lookups for phone create requests, from data already in memory:
 * the models last offered to the phone, the registered extension agent
 * providers, and the static built-in provider ids. No provider listing, network
 * or CLI call, so the create path stays as fast as before.
 *
 * Extension agent models may declare unprefixed ids ("m1"), so a model id alone
 * does not name its provider, and the provider a phone sends cannot be trusted
 * (older builds derive it from the id prefix).
 */

/** Offered (provider, model id) pairs. Keyed by both: two extensions may offer the same bare id. */
let lastOffered: ReadonlyArray<{ id: string; provider: string }> = [];

/** Record the models the desktop just offered the phone. */
export function rememberOfferedModels(models: ReadonlyArray<{ id: string; provider: string }>): void {
  lastOffered = models.map(m => ({ id: m.id, provider: m.provider }));
}

function activeExtensionEntries() {
  return getAgentProviderRegistry().list().filter(entry => entry.status !== 'denied');
}

/**
 * Every provider that offers a model with exactly this id: the last catalog
 * sent to the phone, plus registered extensions (covers the time before the
 * first broadcast and extensions registered since). Deduplicated, in order.
 */
export function offeredModelProviders(modelId: string): string[] {
  const providers = new Set<string>();
  for (const m of lastOffered) if (m.id === modelId) providers.add(m.provider);
  for (const entry of activeExtensionEntries()) {
    if ((entry.contribution.models ?? []).some(m => m.id === modelId)) providers.add(entry.contributionId);
  }
  return [...providers];
}

/** A built-in provider id or a registered, non-denied extension agent provider. */
export function isKnownProviderId(id: string | null | undefined): id is string {
  if (!id) return false;
  if ((AI_PROVIDER_TYPES as readonly string[]).includes(id)) return true;
  return activeExtensionEntries().some(entry => entry.contributionId === id);
}
