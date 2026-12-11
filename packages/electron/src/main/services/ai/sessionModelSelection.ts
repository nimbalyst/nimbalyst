import {
  ModelIdentifier,
  type AIProviderType,
} from '@nimbalyst/runtime/ai/server/types';
import { replaceDeprecatedSelection } from '@nimbalyst/runtime/ai/retiredProviders';

export interface SessionModelSelection {
  provider: AIProviderType;
  model: string;
}

/**
 * Keep the persisted session provider aligned with a provider-qualified model.
 * The model is authoritative when it carries a valid provider prefix; otherwise
 * the requested provider is preserved for legacy/raw model selections.
 *
 * Used only for NEW sessions, so a deprecated provider is replaced here.
 */
export function resolveSessionModelSelection(
  provider: AIProviderType,
  model?: string | null,
): SessionModelSelection {
  const replaced = replaceDeprecatedSelection(provider, model);
  const requestedProvider = replaced.provider as AIProviderType;
  const requestedModel = replaced.model;
  if (!requestedModel) {
    return {
      provider: requestedProvider,
      model: ModelIdentifier.getDefaultModelId(requestedProvider),
    };
  }

  const parsedModel = ModelIdentifier.tryParse(requestedModel);
  return {
    provider: parsedModel?.provider ?? requestedProvider,
    model: requestedModel,
  };
}
