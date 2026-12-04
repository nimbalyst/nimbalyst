/**
 * Model display utilities for renderer components.
 *
 * IMPORTANT — keep the iOS Swift mirror in sync:
 *   packages/ios/NimbalystNative/Sources/Utils/ModelLabel.swift
 *
 * When you add/rename/remove a Claude Code variant, a Claude API model, an
 * OpenAI model, or change the provider switch in `parseModelInfo` /
 * `getModelShortName`, apply the equivalent change to ModelLabel.swift and
 * update its tests (`Tests/ModelLabelTests.swift`). The iOS session list
 * badge depends on both sides producing the same short label for a given
 * `(provider, model)` pair. Source-of-truth for the tables themselves is
 * still `packages/runtime/src/ai/modelConstants.ts` — the Swift file mirrors
 * the subset of that file it needs.
 */

import {
  CLAUDE_MODELS,
  OPENAI_MODELS,
  canDisableClaudeThinking,
  CLAUDE_CODE_VARIANT_VERSIONS,
  CLAUDE_CODE_MODEL_LABELS,
  type ClaudeCodeVariant,
} from '@nimbalyst/runtime/ai/modelConstants';
import { CLAUDE_CODE_VARIANTS, ModelIdentifier, isClaudeCodeFamily } from '@nimbalyst/runtime/ai/server/types';
import { getRegisteredEffortLevels } from '@nimbalyst/runtime/ai/server/effortLevels';
import {
  behavesAsVariantForModelId,
  claudeCustomModelNameFromId,
  getClaudeCustomModelOption,
} from '@nimbalyst/runtime/ai/claudeCustomModels';

export {
  type EffortLevel,
  type ThinkingMode,
  EFFORT_LEVELS,
  DEFAULT_EFFORT_LEVEL,
  DEFAULT_THINKING_MODE,
  parseEffortLevel,
  parseThinkingMode,
  resolveThinkingMode,
  clampEffortLevel,
  getAvailableEffortLevels,
  resolveEffortCeiling,
} from '@nimbalyst/runtime/ai/server/effortLevels';

interface ModelInfo {
  providerId: string;
  providerName: string;
  modelName: string;
  shortModelName: string;
}

/**
 * Resolve the provider that owns a model id, falling back to Claude Code when the
 * id is absent or unparseable. Session-creation paths all need this before they can
 * pick a send route, and each hand-rolled copy is a chance for the fallback to drift.
 */
export function resolveProviderFromModel(modelId?: string | null): string {
  return (modelId ? ModelIdentifier.tryParse(modelId) : null)?.provider || 'claude-code';
}

/**
 * Extract Claude Code variant from a model ID using ModelIdentifier.
 * Returns the base variant (without suffix) or null if not a valid Claude Code model.
 */
export function extractClaudeCodeVariant(modelId?: string): ClaudeCodeVariant | null {
  if (!modelId) return null;

  // Try parsing with ModelIdentifier
  const parsed = ModelIdentifier.tryParse(modelId);
  if (parsed && isClaudeCodeFamily(parsed.provider)) {
    // Covers both `claude-code` (SDK) and `claude-code-cli` (subscription CLI):
    // they share the variant set, so neither must collapse to the sonnet fallback.
    // baseVariant strips suffixes like -1m. Membership is checked against the
    // shared CLAUDE_CODE_VARIANTS array so pinned variants (opus-4-6, ...)
    // aren't silently dropped and fall back to sonnet in the picker label.
    const variant = parsed.baseVariant;
    if ((CLAUDE_CODE_VARIANTS as readonly string[]).includes(variant)) {
      return variant as ClaudeCodeVariant;
    }
  }

  // Legacy case: bare 'claude-code' without variant defaults to sonnet
  if (modelId.toLowerCase() === 'claude-code') {
    return 'sonnet';
  }

  return null;
}

function formatVariantLabel(variant: ClaudeCodeVariant): string {
  return CLAUDE_CODE_MODEL_LABELS[variant] ?? variant.charAt(0).toUpperCase() + variant.slice(1);
}

/**
 * Family prefix shown before the variant in the long label. The SDK provider
 * stays "Claude Agent"; the genuine subscription CLI gets its own name so the
 * two providers are distinguishable in the picker.
 */
function getClaudeCodeFamilyPrefix(modelId?: string): string {
  const parsed = modelId ? ModelIdentifier.tryParse(modelId) : null;
  return parsed?.provider === 'claude-code-cli' ? 'Claude Code CLI' : 'Claude Agent';
}

/** Label from Claude settings `modelPicker` for a custom gateway model id. */
function customClaudeModelLabel(modelId?: string): string | null {
  const name = claudeCustomModelNameFromId(modelId);
  return name ? getClaudeCustomModelOption(name)?.label ?? name : null;
}

export function getClaudeCodeModelLabel(modelId?: string): string {
  const custom = customClaudeModelLabel(modelId);
  if (custom) return `${getClaudeCodeFamilyPrefix(modelId)} · ${custom}`;
  const variant = extractClaudeCodeVariant(modelId) ?? 'sonnet';
  const parsed = modelId ? ModelIdentifier.tryParse(modelId) : null;
  const version = CLAUDE_CODE_VARIANT_VERSIONS[variant];
  const suffix = parsed?.isExtendedContext ? ' (1M)' : '';
  return `${getClaudeCodeFamilyPrefix(modelId)} · ${formatVariantLabel(variant)} ${version}${suffix}`;
}

export function getClaudeCodeModelShortLabel(modelId?: string): string {
  const custom = customClaudeModelLabel(modelId);
  if (custom) return custom;
  const variant = extractClaudeCodeVariant(modelId) ?? 'sonnet';
  const parsed = modelId ? ModelIdentifier.tryParse(modelId) : null;
  const version = CLAUDE_CODE_VARIANT_VERSIONS[variant];
  const suffix = parsed?.isExtendedContext ? ' (1M)' : '';
  return `${formatVariantLabel(variant)} ${version}${suffix}`;
}

/**
 * Parse and format model information for display
 */
export function parseModelInfo(modelId?: string): ModelInfo | null {
  if (!modelId) return null;

  // Try parsing with ModelIdentifier
  const parsed = ModelIdentifier.tryParse(modelId);
  if (parsed) {
    // Special case for Claude Code family (SDK + subscription CLI)
    if (isClaudeCodeFamily(parsed.provider)) {
      const modelName = getClaudeCodeModelShortLabel(modelId);
      return {
        providerId: parsed.provider,
        providerName: getProviderDisplayName(parsed.provider),
        modelName,
        shortModelName: modelName
      };
    }

    // Get provider display name
    const providerName = getProviderDisplayName(parsed.provider);

    // Get model display names
    const modelName = getModelDisplayName(parsed.provider, parsed.model);
    const shortModelName = getModelShortName(parsed.provider, parsed.model);

    return {
      providerId: parsed.provider,
      providerName,
      modelName,
      shortModelName
    };
  }

  // Fallback for legacy/non-standard formats
  // Try to parse as provider:model format manually
  if (modelId.includes(':')) {
    const [provider, ...modelParts] = modelId.split(':');
    const model = modelParts.join(':');
    const providerName = getProviderDisplayName(provider);
    const modelName = getModelDisplayName(provider, model);
    const shortModelName = getModelShortName(provider, model);

    return {
      providerId: provider,
      providerName,
      modelName,
      shortModelName
    };
  }

  // If no colon, treat the whole string as a provider name (fallback display)
  return {
    providerId: modelId,
    providerName: getProviderDisplayName(modelId),
    modelName: modelId,
    shortModelName: modelId
  };
}

/**
 * Get provider display name
 */
export function getProviderDisplayName(provider: string): string {
  switch (provider) {
    case 'claude': return 'Claude';
    case 'claude-code': return 'Claude Agent';
    case 'claude-code-cli': return 'Claude Code CLI';
    case 'openai': return 'OpenAI';
    case 'lmstudio': return 'LMStudio';
    case 'copilot-cli': return 'GitHub Copilot';
    case 'grok-build': return 'Grok Build';
    case 'cursor-agent': return 'Cursor Agent';
    case 'antigravity-gemini-agent': return 'Gemini';
    default: return provider;
  }
}

/**
 * Get provider short label for dropdowns
 */
export function getProviderLabel(provider: string): string {
  switch (provider) {
    case 'claude': return 'Chat';
    case 'claude-code': return 'CODE';
    case 'claude-code-cli': return 'CLI';
    case 'openai': return 'GPT';
    case 'lmstudio': return 'LOCAL';
    default: return provider.toUpperCase();
  }
}

/**
 * Get model display name based on provider knowledge
 */
export function getModelDisplayName(provider: string, modelId: string): string {
  if (provider === 'claude') {
    const model = CLAUDE_MODELS.find(m => m.id === modelId);
    if (model) return model.displayName;
    // Fallback for unknown models
    return modelId.replace('claude-', '').replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
  }
  
  if (provider === 'openai') {
    const model = OPENAI_MODELS.find(m => m.id === modelId);
    if (model) return model.displayName;
    // Fallback
    return modelId.toUpperCase().replace(/-/g, ' ');
  }

  if (provider === 'lmstudio') {
    // Format local model names
    return modelId
      .replace(/-GGUF$/i, '')
      .replace(/-Q[0-9]_K_[A-Z]/i, '')
      .replace(/[-_]/g, ' ')
      .replace(/\b\w/g, l => l.toUpperCase());
  }

  return modelId;
}

/**
 * Get short model name for compact displays
 */
export function getModelShortName(provider: string, modelId: string): string {
  if (provider === 'claude') {
    const model = CLAUDE_MODELS.find(m => m.id === modelId);
    if (model) return model.shortName;
    return modelId.replace('claude-', '');
  }
  
  if (provider === 'openai') {
    const model = OPENAI_MODELS.find(m => m.id === modelId);
    if (model) return model.shortName;
    return modelId;
  }

  if (provider === 'lmstudio') {
    // Truncate long local model names
    const clean = modelId.replace(/-GGUF$/i, '').replace(/-Q[0-9]_K_[A-Z]/i, '');
    if (clean.length > 15) return clean.substring(0, 12) + '...';
    return clean;
  }

  // Default truncation for unknown providers
  if (modelId.length > 15) return modelId.substring(0, 12) + '...';
  return modelId;
}

/**
 * Check if a model supports effort level configuration.
 * Supported: Claude Code Fable, Opus, Sonnet, and Haiku 5.5 variants, including retained
 * pinned versions, plus OpenAI Codex models, plus any model whose catalog row
 * reported its own levels (Gemini CLI families, registered from `ai:getModels`).
 */
export function supportsEffortLevel(modelId?: string): boolean {
  if (!modelId) return false;
  if (getRegisteredEffortLevels(modelId).length > 0) return true;
  const variant = extractClaudeCodeVariant(modelId) ?? behavesAsVariantForModelId(modelId);
  if (
    variant === 'fable' ||
    variant === 'fable-5-1' ||
    variant === 'fable-5' ||
    variant === 'opus' ||
    variant === 'opus-5' ||
    variant === 'opus-4-8' ||
    variant === 'opus-4-7' ||
    variant === 'opus-4-6' ||
    variant === 'sonnet' ||
    variant === 'sonnet-5' ||
    variant === 'sonnet-4-6' ||
    variant === 'haiku'
  ) return true;
  // OpenAI Codex models support reasoning effort (both SDK and ACP transports)
  const parsed = ModelIdentifier.tryParse(modelId);
  if (parsed?.provider === 'openai-codex' || parsed?.provider === 'openai-codex-acp') return true;
  if (modelId.startsWith('openai-codex:') || modelId.startsWith('openai-codex-acp:')) return true;
  return false;
}

/**
 * Persist a session update through `sessions:update-metadata` and say whether
 * it was written. The handler catches its own errors and resolves
 * `{ success: false }` rather than throwing, so a caught exception alone does
 * not mean the write landed. `invoke` is `window.electronAPI.invoke`.
 */
export async function persistSessionMetadataUpdate(
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>,
  sessionId: string,
  update: Record<string, unknown>,
): Promise<boolean> {
  try {
    const result = await invoke('sessions:update-metadata', sessionId, update) as { success?: boolean } | undefined;
    return result?.success === true;
  } catch {
    return false;
  }
}

/** Whether this agent model allows users to turn adaptive thinking off. */
export function supportsThinkingToggle(modelId?: string): boolean {
  if (!modelId) return false;
  const variant = extractClaudeCodeVariant(modelId) ?? behavesAsVariantForModelId(modelId);
  if (!variant) return false;
  return canDisableClaudeThinking(variant);
}
