/**
 * Effort level constants for adaptive reasoning (Opus 4.6 and Sonnet 4.6).
 * Matches the Claude Code CLI's /model effort slider and CLAUDE_CODE_EFFORT_LEVEL env var.
 *
 * Levels: low, medium, high (default), xhigh, max, ultra
 *
 * Not every model accepts every level, so the list is a superset and each model
 * has a ceiling — see `resolveEffortCeiling`. Only Codex reaches `ultra`.
 */

import { agyEffortFamilyModelId, agyInlineEffortLevel } from './agentCapabilities';

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
export type ThinkingMode = 'enabled' | 'disabled';

export const EFFORT_LEVELS: { key: EffortLevel; label: string }[] = [
  { key: 'low', label: 'Low' },
  { key: 'medium', label: 'Medium' },
  { key: 'high', label: 'High' },
  { key: 'xhigh', label: 'xHigh' },
  { key: 'max', label: 'Max' },
  { key: 'ultra', label: 'Ultra' },
];

/** Ascending order, so a level is permitted when its rank <= the model's ceiling. */
const EFFORT_RANK: Record<EffortLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  xhigh: 3,
  max: 4,
  ultra: 5,
};

/**
 * Highest effort each Codex model accepts, read from the codex binary's own
 * model catalog (`supported_reasoning_levels`). Sending a level above a model's
 * ceiling is rejected by codex, so callers clamp rather than pass through.
 */
const CODEX_EFFORT_CEILINGS: Readonly<Record<string, EffortLevel>> = {
  'gpt-6.3-astra': 'ultra',
  'gpt-6.2-sol': 'ultra',
  'gpt-6.2-astra': 'ultra',
  'gpt-6-astra': 'ultra',
  'gpt-6.1-sol': 'ultra',
  'gpt-6.1-terra': 'ultra',
  'gpt-6-sol': 'ultra',
  'gpt-6-luna': 'max',
  'gpt-5.6-sol': 'ultra',
  'gpt-5.6-terra': 'ultra',
  'gpt-5.6-luna': 'max',
  'gpt-5.5': 'xhigh',
  'gpt-5.4': 'xhigh',
  'gpt-5.4-mini': 'xhigh',
};

/**
 * Unlisted Codex models clamp to xhigh — the behavior every Codex model had
 * before per-model ceilings existed, so an unrecognized id can never start
 * sending a level codex will reject.
 */
const CODEX_DEFAULT_EFFORT_CEILING: EffortLevel = 'xhigh';
/** Claude's effort slider tops out at max; ultra is Codex-only. */
const DEFAULT_EFFORT_CEILING: EffortLevel = 'max';

function stripProviderPrefix(modelId: string): string {
  const separator = modelId.indexOf(':');
  return (separator === -1 ? modelId : modelId.slice(separator + 1)).trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// Levels reported by a model catalog
// ---------------------------------------------------------------------------

/**
 * Effort levels a provider's own catalog reports per model id (Gemini CLI:
 * `agy models` lists `gemini-4-carbon-{low,medium,high}`, collapsed into one
 * `gemini-4-carbon` row carrying those levels). Registered per process from
 * the fetched catalog, like custom Claude models; a model never registered has
 * no reported levels and keeps the static rules below.
 */
const registeredEffortLevels = new Map<string, EffortLevel[]>();
const registryListeners = new Set<() => void>();
let registryVersion = 0;

/** Record catalog-reported levels. Upserts: other workspaces' rows stay. */
export function registerModelEffortLevels(models: readonly { id: string; effortLevels?: readonly string[] }[]): void {
  let changed = false;
  for (const model of models) {
    const levels = EFFORT_LEVELS
      .map((entry) => entry.key)
      .filter((key) => model.effortLevels?.includes(key));
    const previous = registeredEffortLevels.get(model.id);
    if (levels.length === 0) {
      if (previous) {
        registeredEffortLevels.delete(model.id);
        changed = true;
      }
      continue;
    }
    if (previous?.join() !== levels.join()) {
      registeredEffortLevels.set(model.id, levels);
      changed = true;
    }
  }
  if (!changed) return;
  registryVersion += 1;
  for (const listener of [...registryListeners]) listener();
}

/**
 * The catalog-reported levels for a model id, or [] when none were reported.
 * A legacy combined id (`<family>-<level>`, saved before families were
 * collapsed) resolves to its family's levels when the family offers that level.
 */
export function getRegisteredEffortLevels(modelId?: string): EffortLevel[] {
  if (!modelId) return [];
  // Codex passes the bare model id to its thread transports.
  const exact = registeredEffortLevels.get(modelId)
    ?? (!modelId.includes(':') ? registeredEffortLevels.get(`openai-codex:${modelId}`) : undefined);
  if (exact) return [...exact];
  const suffix = /^(.+)-(low|medium|high|xhigh|max|ultra)$/.exec(modelId);
  const family = suffix ? registeredEffortLevels.get(suffix[1]) : undefined;
  return family && family.includes(suffix![2] as EffortLevel) ? [...family] : [];
}

/** Notified when registered levels change, so a mounted selector can re-render. */
export function subscribeModelEffortLevels(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => registryListeners.delete(listener);
}

export function getModelEffortLevelsVersion(): number {
  return registryVersion;
}

/** Test-only: forget every registered model. */
export function resetModelEffortLevelsForTests(): void {
  registeredEffortLevels.clear();
  registryVersion += 1;
}

/** Highest effort a Codex model accepts. Takes a bare or provider-prefixed id. */
export function resolveCodexEffortCeiling(modelId?: string): EffortLevel {
  if (!modelId) {
    return CODEX_DEFAULT_EFFORT_CEILING;
  }
  return CODEX_EFFORT_CEILINGS[stripProviderPrefix(modelId)] ?? CODEX_DEFAULT_EFFORT_CEILING;
}

/**
 * Highest effort a model accepts, across providers. Codex ids (prefixed or
 * bare) use the catalog ceilings; everything else is Claude, which stops at max.
 */
export function resolveEffortCeiling(modelId?: string): EffortLevel {
  if (!modelId) {
    return DEFAULT_EFFORT_CEILING;
  }
  const reported = getRegisteredEffortLevels(modelId);
  if (reported.length > 0) {
    return reported[reported.length - 1];
  }
  const raw = stripProviderPrefix(modelId);
  if (modelId.toLowerCase().startsWith('openai-codex') || (!modelId.includes(':') && raw in CODEX_EFFORT_CEILINGS)) {
    return resolveCodexEffortCeiling(modelId);
  }
  return DEFAULT_EFFORT_CEILING;
}

/** Clamp a requested effort level down to what the model actually accepts. */
export function clampEffortLevel(level: EffortLevel, modelId?: string): EffortLevel {
  const reported = getRegisteredEffortLevels(modelId);
  if (reported.length > 0) {
    // Highest reported level at or below the request; else the lowest offered.
    const atOrBelow = reported.filter((key) => EFFORT_RANK[key] <= EFFORT_RANK[level]);
    return atOrBelow.length > 0 ? atOrBelow[atOrBelow.length - 1] : reported[0];
  }
  const ceiling = resolveEffortCeiling(modelId);
  return EFFORT_RANK[level] > EFFORT_RANK[ceiling] ? ceiling : level;
}

/** The effort levels to offer for a model, for the composer's effort selector. */
export function getAvailableEffortLevels(modelId?: string): { key: EffortLevel; label: string }[] {
  const reported = getRegisteredEffortLevels(modelId);
  if (reported.length > 0) {
    return EFFORT_LEVELS.filter((entry) => reported.includes(entry.key));
  }
  const ceiling = resolveEffortCeiling(modelId);
  return EFFORT_LEVELS.filter((entry) => EFFORT_RANK[entry.key] <= EFFORT_RANK[ceiling]);
}

export const DEFAULT_EFFORT_LEVEL: EffortLevel = 'high';
// Default to 'enabled' so the app omits the SDK thinking option and preserves
// the SDK's default adaptive thinking (Claude decides depth) on supported
// Opus/Sonnet models. Users can opt into 'disabled' (Extended: Off) per session.
export const DEFAULT_THINKING_MODE: ThinkingMode = 'enabled';

const VALID_EFFORT_LEVELS = new Set<string>(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const VALID_THINKING_MODES = new Set<string>(['enabled', 'disabled']);

/**
 * Validate and return a valid EffortLevel, or the default if invalid.
 */
export function parseEffortLevel(value: unknown): EffortLevel {
  if (typeof value === 'string' && VALID_EFFORT_LEVELS.has(value)) {
    return value as EffortLevel;
  }
  return DEFAULT_EFFORT_LEVEL;
}

/**
 * Resolve the effective effort level for a session.
 *
 * An explicit per-session value wins; otherwise we fall back to the app-wide
 * default that the UI effort selector displays. Without this fallback the
 * selector showed the app default (e.g. "Max") while the session silently ran
 * at the CLI's built-in "high", because the default was never written into
 * session metadata (GitHub #546).
 *
 * Returns undefined only when neither is set, so callers leave the CLI on its
 * own built-in default rather than forcing one.
 */
export function resolveEffortLevel(
  sessionEffortLevel: unknown,
  appDefaultEffortLevel: EffortLevel | undefined
): EffortLevel | undefined {
  if (sessionEffortLevel != null && sessionEffortLevel !== '') {
    return parseEffortLevel(sessionEffortLevel);
  }
  return appDefaultEffortLevel;
}

/**
 * `resolveEffortLevel` for a session whose model id may carry its effort.
 *
 * Gemini CLI sessions saved before effort families were collapsed have ids
 * such as `agy/gemini-4-neon-low`, and that suffix was the user's choice. The
 * same sessions usually also hold an effort in metadata that nobody chose --
 * the launch popup writes the app default whether or not the selector is
 * shown -- so the suffix wins over metadata. Choosing an effort on such a
 * session rewrites its model to the family id (`agyEffortFamilyModelId`);
 * from then on the model carries no suffix and metadata is the choice.
 */
export function resolveSessionEffortLevel(
  sessionEffortLevel: unknown,
  model: string | null | undefined,
  appDefaultEffortLevel: EffortLevel | undefined
): EffortLevel | undefined {
  return agyInlineEffortLevel(model) ?? resolveEffortLevel(sessionEffortLevel, appDefaultEffortLevel);
}

/**
 * The session update for a user choosing `level` in the effort selector.
 *
 * For a legacy combined Gemini CLI id the model moves to its family id in the
 * same update as the effort, so the session is never stored with one changed
 * and not the other: the old suffix applies until the update lands, and the
 * chosen effort applies after it. Send it as one `sessions:update-metadata`
 * payload; `metadata` is shallow-merged into the stored metadata.
 */
export function sessionEffortChange(
  model: string | null | undefined,
  level: EffortLevel
): { model?: string; metadata: { effortLevel: EffortLevel } } {
  const familyModel = agyEffortFamilyModelId(model);
  return { ...(familyModel ? { model: familyModel } : {}), metadata: { effortLevel: level } };
}

/**
 * App-default settings to save when the user chooses `level` in an effort
 * selector. The level becomes the default effort; a default model that is a
 * legacy combined Gemini CLI id moves to its own family id, because its suffix
 * would otherwise beat the new default effort in the next session. Any other
 * default model is left as it is.
 */
export function effortDefaultsAfterChange(
  level: EffortLevel,
  defaultModel: string | null | undefined
): { defaultEffortLevel: EffortLevel; defaultModel?: string } {
  const familyModel = agyEffortFamilyModelId(defaultModel);
  return { defaultEffortLevel: level, ...(familyModel ? { defaultModel: familyModel } : {}) };
}

// ---------------------------------------------------------------------------
// Per-model defaults
// ---------------------------------------------------------------------------

/** Effort per model id. Ids are provider-qualified (`claude-code:sonnet`). */
export type ModelEffortMap = Readonly<Record<string, EffortLevel>>;

/**
 * Where a session with no explicit effort gets one from. `pinned` is what the
 * user set per model in each provider's settings; `lastByModel` is the effort
 * last chosen in a selector for each model; `globalLast` is the effort last
 * chosen for any model (the old single app-wide default).
 */
export interface EffortDefaults {
  pinned?: ModelEffortMap;
  lastByModel?: ModelEffortMap;
  globalLast?: EffortLevel;
}

function lookupModelEffort(map: ModelEffortMap | undefined, modelId: string): EffortLevel | undefined {
  if (!map) return undefined;
  const value = map[modelId] ?? (() => {
    // A legacy combined Gemini CLI id shares its family's entry.
    const family = agyEffortFamilyModelId(modelId);
    return family ? map[family] : undefined;
  })();
  return typeof value === 'string' && VALID_EFFORT_LEVELS.has(value) ? value : undefined;
}

/**
 * The default effort for a model: its pinned default, else the effort last
 * used with it, else the effort last used with any model. Undefined only when
 * none exists, so callers leave the CLI on its own built-in default.
 */
export function resolveDefaultEffortForModel(
  modelId: string | null | undefined,
  defaults: EffortDefaults
): EffortLevel | undefined {
  if (modelId) {
    const pinned = lookupModelEffort(defaults.pinned, modelId);
    if (pinned) return pinned;
    const last = lookupModelEffort(defaults.lastByModel, modelId);
    if (last) return last;
  }
  return defaults.globalLast;
}

/** The pinned default effort for one model, or undefined when it has none. */
export function getPinnedEffortForModel(
  modelId: string | null | undefined,
  pinned: ModelEffortMap | undefined
): EffortLevel | undefined {
  return modelId ? lookupModelEffort(pinned, modelId) : undefined;
}

/**
 * Merge every provider's `modelEffortDefaults` into one map. Model ids are
 * provider-qualified, so entries from different providers never collide.
 * Values that are not effort levels are dropped.
 */
export function collectModelEffortDefaults(providerSettings: unknown): Record<string, EffortLevel> {
  const merged: Record<string, EffortLevel> = {};
  if (!providerSettings || typeof providerSettings !== 'object') return merged;
  for (const config of Object.values(providerSettings as Record<string, unknown>)) {
    const pins = (config as { modelEffortDefaults?: unknown } | null)?.modelEffortDefaults;
    if (!pins || typeof pins !== 'object') continue;
    for (const [modelId, level] of Object.entries(pins as Record<string, unknown>)) {
      if (typeof level === 'string' && VALID_EFFORT_LEVELS.has(level)) {
        merged[modelId] = level as EffortLevel;
      }
    }
  }
  return merged;
}

/**
 * Validate and return a valid ThinkingMode, or the default if invalid.
 */
export function parseThinkingMode(value: unknown): ThinkingMode {
  if (typeof value === 'string' && VALID_THINKING_MODES.has(value)) {
    return value as ThinkingMode;
  }
  return DEFAULT_THINKING_MODE;
}

/**
 * Resolve the effective thinking mode for a session.
 *
 * An explicit per-session value wins; otherwise we fall back to the app-wide
 * default the composer's Extended selector last wrote. Without this the toggle
 * reset to "Extended: On" at the start of every session because nothing
 * persisted the user's choice beyond the session row (GitHub #1034).
 *
 * Unlike effort level this always returns a mode, since 'enabled' is itself
 * the "leave the SDK on its adaptive default" value.
 */
export function resolveThinkingMode(
  sessionThinkingMode: unknown,
  appDefaultThinkingMode: ThinkingMode | undefined
): ThinkingMode {
  if (sessionThinkingMode != null && sessionThinkingMode !== '') {
    return parseThinkingMode(sessionThinkingMode);
  }
  return appDefaultThinkingMode ?? DEFAULT_THINKING_MODE;
}
