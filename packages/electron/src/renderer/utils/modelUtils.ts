/**
 * Model display utilities for renderer components.
 *
 * The label functions live in `@nimbalyst/runtime/ai/modelLabels` so the main
 * process can build the same labels for the phone; they are re-exported here
 * for existing renderer imports.
 */

import { canDisableClaudeThinking } from '@nimbalyst/runtime/ai/modelConstants';
import { ModelIdentifier } from '@nimbalyst/runtime/ai/server/types';
import { getRegisteredEffortLevels } from '@nimbalyst/runtime/ai/server/effortLevels';
import { behavesAsVariantForModelId } from '@nimbalyst/runtime/ai/claudeCustomModels';
import { extractClaudeCodeVariant } from '@nimbalyst/runtime/ai/modelLabels';

export {
  type ModelInfo,
  resolveProviderFromModel,
  extractClaudeCodeVariant,
  getClaudeCodeModelLabel,
  getClaudeCodeModelShortLabel,
  parseModelInfo,
  getProviderDisplayName,
  getProviderLabel,
  getModelDisplayName,
  getModelShortName,
} from '@nimbalyst/runtime/ai/modelLabels';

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
