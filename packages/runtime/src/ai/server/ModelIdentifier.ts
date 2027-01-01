/**
 * ModelIdentifier Value Object
 *
 * A single source of truth for model identification that enforces validity at construction time.
 * Immutable - once created, cannot be modified.
 *
 * Guarantees:
 * - Provider is always a valid AIProviderType
 * - Model is always appropriate for the provider
 * - Combined format is always "provider:model"
 */

import { AIProviderType, AI_PROVIDER_TYPES, isClaudeCodeFamily } from './types';
import {
  CLAUDE_CODE_ACCEPTED_VARIANT_INPUTS,
  DEFAULT_MODELS,
  normalizeClaudeCodeVariant,
} from '../modelConstants';
import { claudeCustomModelName, isClaudeCustomModelSegment } from '../claudeCustomModels';

/**
 * Valid Claude Code model suffixes (e.g., -1m for 1M context window)
 */
const CLAUDE_CODE_VALID_SUFFIXES = ['-1m'] as const;

export class ModelIdentifier {
  private constructor(
    public readonly provider: AIProviderType,
    public readonly model: string
  ) {
    Object.freeze(this);
  }

  /**
   * Provider ids contributed by installed extensions. These are not part of
   * the static AI_PROVIDER_TYPES union but are valid at runtime once an
   * extension registers them. (`antigravity-gemini-agent` used to be the
   * example here; it is a built-in provider now and needs no registration.) Populated per-process: main from the AgentProviderRegistry
   * at extension load, renderer from agent-providers:list at app init. Without
   * this, tryParse() returns null for an extension model id and provider
   * derivation falls back to claude-code.
   */
  private static EXTENSION_PROVIDERS = new Set<string>();

  static registerExtensionProvider(id: string): void {
    if (id) ModelIdentifier.EXTENSION_PROVIDERS.add(id);
  }

  /**
   * Replace the entire set of known extension provider ids. Use this when the
   * installed/enabled extension set changes (load, re-scan, disable) so the set
   * tracks reality: ids gone from `ids` stop resolving, which lets a stale
   * model id whose provider was removed be detected via `tryParse(...) === null`.
   */
  static setExtensionProviders(ids: string[]): void {
    ModelIdentifier.EXTENSION_PROVIDERS = new Set(ids.filter(Boolean));
  }

  static isExtensionProvider(id: string): boolean {
    return ModelIdentifier.EXTENSION_PROVIDERS.has(id);
  }

  /**
   * The canonical string format: "provider:model"
   * Use this for storage and UI display.
   */
  get combined(): string {
    return `${this.provider}:${this.model}`;
  }

  /**
   * The model part only, for passing to provider APIs.
   * For claude-code, this returns the variant (opus/sonnet/haiku) possibly with suffix.
   */
  get modelForProvider(): string {
    return this.model;
  }

  /**
   * For Claude Code models, returns the base variant without suffixes (e.g., 'sonnet' from 'sonnet-1m')
   * For other providers, returns the model as-is.
   */
  get baseVariant(): string {
    if (isClaudeCodeFamily(this.provider)) {
      if (this.isCustomClaudeModel) return this.model;
      // Strip known suffixes
      let variant = this.model.toLowerCase();
      for (const suffix of CLAUDE_CODE_VALID_SUFFIXES) {
        if (variant.endsWith(suffix)) {
          return variant.slice(0, -suffix.length);
        }
      }
      return variant;
    }
    return this.model;
  }

  /**
   * For Claude Code models, returns true if this is a variant with extended context (e.g., -1m)
   */
  get isExtendedContext(): boolean {
    if (!isClaudeCodeFamily(this.provider) || this.isCustomClaudeModel) {
      return false;
    }
    return this.model.toLowerCase().endsWith('-1m');
  }

  /** True for a user-defined gateway model (`claude-code:custom/<name>`). */
  get isCustomClaudeModel(): boolean {
    return isClaudeCodeFamily(this.provider) && isClaudeCustomModelSegment(this.model);
  }

  /** The gateway model name to send verbatim (`Fast`), or null for built-ins. */
  get customClaudeModel(): string | null {
    return isClaudeCodeFamily(this.provider) ? claudeCustomModelName(this.model) : null;
  }

  /**
   * Parse a combined "provider:model" string.
   * Throws if format is invalid.
   */
  static parse(combined: string): ModelIdentifier {
    if (!combined || typeof combined !== 'string') {
      throw new Error(`Invalid model identifier: ${combined}`);
    }

    const colonIndex = combined.indexOf(':');
    if (colonIndex === -1) {
      throw new Error(`Model identifier must be in "provider:model" format: ${combined}`);
    }

    const provider = combined.substring(0, colonIndex);
    const model = combined.substring(colonIndex + 1);

    if (!model) {
      throw new Error(`Model identifier missing model part: ${combined}`);
    }

    return ModelIdentifier.create(provider as AIProviderType, model);
  }

  /**
   * Try to parse, returning null instead of throwing.
   */
  static tryParse(combined: string): ModelIdentifier | null {
    try {
      return ModelIdentifier.parse(combined);
    } catch {
      return null;
    }
  }

  /**
   * Create from separate provider and model.
   * Validates that the combination is valid.
   */
  static create(provider: AIProviderType, model: string): ModelIdentifier {
    // Validate provider. Extension-contributed providers are valid at runtime
    // once registered via registerExtensionProvider, even though they are not
    // in the static AI_PROVIDER_TYPES union.
    if (!AI_PROVIDER_TYPES.includes(provider) && !ModelIdentifier.EXTENSION_PROVIDERS.has(provider)) {
      throw new Error(`Invalid provider: ${provider}`);
    }

    // Extension providers accept any model id; skip the built-in model
    // validation below and construct directly.
    if (!AI_PROVIDER_TYPES.includes(provider)) {
      if (!model) {
        throw new Error(`Model is required for provider: ${provider}`);
      }
      return new ModelIdentifier(provider, model);
    }

    // Validate model for provider
    if (isClaudeCodeFamily(provider)) {
      // User-defined gateway models (`custom/<name>`) bypass variant validation
      // and keep their case; see claudeCustomModels.ts.
      if (isClaudeCustomModelSegment(model)) {
        return new ModelIdentifier(provider, model);
      }

      const normalizedModel = model.toLowerCase();

      // Strip known suffixes to get base variant
      let baseVariant = normalizedModel;
      let suffix = '';
      for (const validSuffix of CLAUDE_CODE_VALID_SUFFIXES) {
        if (normalizedModel.endsWith(validSuffix)) {
          baseVariant = normalizedModel.slice(0, -validSuffix.length);
          suffix = validSuffix;
          break;
        }
      }

      const normalizedVariant = normalizeClaudeCodeVariant(baseVariant, provider);
      if (!normalizedVariant) {
        throw new Error(
          `Invalid Claude Code variant: ${model}. Must be one of: ${CLAUDE_CODE_ACCEPTED_VARIANT_INPUTS.join(', ')} (optionally with -1m suffix)`
        );
      }

      // Normalize to lowercase for consistency
      return new ModelIdentifier(provider, normalizedVariant + suffix);
    }

    if (provider === 'openai-codex') {
      // Codex accepts raw model IDs (e.g., gpt-5) and provider-prefixed IDs.
      return new ModelIdentifier(provider, model || 'default');
    }

    if (!model) {
      throw new Error(`Model is required for provider: ${provider}`);
    }

    return new ModelIdentifier(provider, model);
  }

  /**
   * Check if this model identifier represents a Claude Code provider.
   */
  isClaudeCode(): boolean {
    return this.provider === 'claude-code';
  }

  /**
   * Check if this model identifier represents an agent provider
   * (providers that support MCP and file system tools).
   */
  isAgentProvider(): boolean {
    return this.provider === 'claude-code' || this.provider === 'openai-codex';
  }

  /**
   * Check equality with another ModelIdentifier.
   */
  equals(other: ModelIdentifier): boolean {
    return this.provider === other.provider && this.model === other.model;
  }

  /**
   * For JSON serialization - returns the combined format.
   */
  toJSON(): string {
    return this.combined;
  }

  toString(): string {
    return this.combined;
  }

  /**
   * Get the default ModelIdentifier for a given provider.
   * This is the single source of truth for default models.
   */
  static getDefaultForProvider(provider: AIProviderType): ModelIdentifier {
    const defaultModelId = DEFAULT_MODELS[provider as keyof typeof DEFAULT_MODELS];
    if (!defaultModelId) {
      throw new Error(`No default model defined for provider: ${provider}`);
    }
    return ModelIdentifier.parse(defaultModelId);
  }

  /**
   * Get the default model ID string (provider:model format) for a given provider.
   * Convenience method that returns the string directly.
   */
  static getDefaultModelId(provider: AIProviderType): string {
    return ModelIdentifier.getDefaultForProvider(provider).combined;
  }
}
