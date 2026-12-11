/**
 * Deprecated providers.
 *
 * A deprecated provider cannot be turned on, is not offered in any model
 * picker, and gets no new sessions: every path that creates a session maps it
 * to its replacement first. Sessions already stored with one keep running on
 * it, including their branches, so nothing here is applied on load or on send.
 *
 * `openai-codex-acp`: Codex sessions run on the app-server transport through
 * `openai-codex`. The ACP provider stays in the tree for existing sessions and
 * is to be deleted in a later release.
 */

import type { AIProviderType } from './server/types';

const DEPRECATED_PROVIDER_REPLACEMENTS: Readonly<Partial<Record<AIProviderType, AIProviderType>>> = {
  'openai-codex-acp': 'openai-codex',
};

function replacementFor(provider: string | null | undefined): AIProviderType | undefined {
  return provider ? DEPRECATED_PROVIDER_REPLACEMENTS[provider as AIProviderType] : undefined;
}

export function isDeprecatedProvider(provider: string | null | undefined): boolean {
  return replacementFor(provider) !== undefined;
}

/** `openai-codex-acp:gpt-5.5` becomes `openai-codex:gpt-5.5`; anything else is returned unchanged. */
export function replaceDeprecatedModel<T extends string | null | undefined>(model: T): T | string {
  if (!model) return model;
  const colon = model.indexOf(':');
  if (colon <= 0) return model;
  const replacement = replacementFor(model.slice(0, colon));
  return replacement ? `${replacement}${model.slice(colon)}` : model;
}

/** The provider and model a NEW session uses for a requested pair. */
export function replaceDeprecatedSelection<P extends string, M extends string | null | undefined>(
  provider: P,
  model: M,
): { provider: P | AIProviderType; model: M | string } {
  return { provider: replacementFor(provider) ?? provider, model: replaceDeprecatedModel(model) };
}
