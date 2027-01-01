import {
  CLAUDE_CODE_VARIANTS_WITH_1M,
  baseContextWindowForVariant,
  claudeCodeSdkModelForVariant,
  claudeCodeVariantDisplayName,
} from '../../../modelConstants';
import { getClaudeAgentCatalogEntry } from '../../../claudeAgentModelCatalog';
import type { EffortLevel } from '../../effortLevels';
import { ModelIdentifier, getClaudeCodeVariants, type AIModel } from '../../types';

/**
 * Picker rows for the Claude Agent (`claude-code`) and Claude Code CLI
 * (`claude-code-cli`) providers: one row per variant of that agent's model list
 * (static fallback until it has answered), plus a `-1m` row for the variants
 * that gate 1M behind the suffix.
 */
export function buildClaudeAgentModelRows(
  provider: 'claude-code' | 'claude-code-cli',
  prefix: string,
): AIModel[] {
  const models: AIModel[] = [];
  for (const variant of getClaudeCodeVariants(provider)) {
    const entry = getClaudeAgentCatalogEntry(variant, provider);
    const label = claudeCodeVariantDisplayName(variant, provider);
    const shared = {
      provider,
      maxTokens: 8192,
      resolvedModelId: entry ? claudeCodeSdkModelForVariant(variant, provider) : undefined,
      effortLevels: entry?.effortLevels as EffortLevel[] | undefined,
      claudeSdkModel: entry?.source,
    };
    models.push({
      ...shared,
      id: ModelIdentifier.create(provider, variant).combined,
      name: `${prefix} · ${label}`,
      // Current-gen variants run 1M natively (see baseContextWindowForVariant / #825).
      contextWindow: baseContextWindowForVariant(variant),
    });
    if ((CLAUDE_CODE_VARIANTS_WITH_1M as readonly string[]).includes(variant)) {
      models.push({
        ...shared,
        id: ModelIdentifier.create(provider, `${variant}-1m`).combined,
        name: `${prefix} · ${label} (1M)`,
        contextWindow: 1_000_000,
      });
    }
  }
  return models;
}
