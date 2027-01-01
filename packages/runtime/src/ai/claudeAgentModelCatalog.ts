/**
 * Model catalog of each Claude agent, read through the Agent SDK
 * (`Query.supportedModels()`) from the Claude binary that agent runs. Claude
 * Agent and Claude Code CLI can run different versions, so each has its own.
 *
 * The binary decides which Claude models exist, what the `opus` /
 * `sonnet` / `fable` / `haiku` aliases resolve to, and what each one is called.
 * Reading that list instead of keeping a hand-written copy means a new model
 * shows up as soon as the SDK that knows it is installed, with no code change.
 *
 * Each SDK row is mapped onto the picker variant ids Nimbalyst already persists
 * in sessions and settings, so nothing saved before this catalog existed
 * changes meaning:
 *   - an alias row (`opus`) keeps the alias as its variant and runs the exact
 *     model the SDK resolves it to (`claude-opus-5-6`), so the label and the
 *     model that runs always agree;
 *   - an explicit row (`claude-opus-4-8`, `claude-haiku-4-5-20251001`) becomes
 *     `opus-4-8` / `haiku-4-5`: the id minus `claude-` and a date suffix.
 *
 * Until the SDK has answered (first launch, offline, signed out) the catalog is
 * empty and callers use the static tables in `modelConstants.ts`.
 *
 * Pure module state, shared by the main process (which loads it) and the
 * renderer (which rebuilds it from the `claudeSdkModel` field on model rows).
 */

export const CLAUDE_CATALOG_PROVIDERS = ['claude-code', 'claude-code-cli'] as const;
export type ClaudeCatalogProvider = typeof CLAUDE_CATALOG_PROVIDERS[number];

/** The fields of the SDK's `ModelInfo` this catalog reads. */
export interface ClaudeSdkModelInfo {
  value: string;
  resolvedModel?: string;
  displayName: string;
  supportedEffortLevels?: readonly string[];
}

export interface ClaudeAgentCatalogEntry {
  /** Picker variant id, e.g. `opus` or `opus-4-8`. */
  variant: string;
  /** Model id passed to the SDK / CLI, e.g. `claude-opus-5-6`. */
  sdkModel: string;
  /** Display name with its version, e.g. `Opus 5.6`. */
  label: string;
  /** Effort levels the SDK reports for the model, when it reports any. */
  effortLevels?: readonly string[];
  /** The SDK row this entry was built from. */
  source: ClaudeSdkModelInfo;
}

const DATE_SUFFIX = /-\d{8}$/;
const EXPLICIT_VARIANT = /^[a-z]+(?:-\d+)+$/;
const ALIAS = /^[a-z]+$/;

function variantForSdkModel(info: ClaudeSdkModelInfo): string | null {
  const value = info.value.trim().toLowerCase();
  if (!value || value === 'default') return null;
  if (value.startsWith('claude-')) {
    const variant = value.slice('claude-'.length).replace(DATE_SUFFIX, '');
    return EXPLICIT_VARIANT.test(variant) ? variant : null;
  }
  // An alias counts only when the SDK resolves it inside its own family. This
  // keeps out gateway models from Claude settings `modelPicker` (`Fast`, ...),
  // which `withClaudeCustomModels` lists separately.
  const resolved = info.resolvedModel?.trim().toLowerCase();
  if (ALIAS.test(value) && resolved?.startsWith(`claude-${value}-`)) return value;
  return null;
}

/**
 * The SDK's display name. Alias rows may be named without a version (`Opus`);
 * then the name comes from the model they run (`claude-opus-5-6` -> `Opus 5.6`).
 */
function labelForSdkModel(displayName: string, sdkModel: string): string {
  if (/\d/.test(displayName)) return displayName;
  const version = /^claude-[a-z]+-(\d+(?:-\d+)*)$/.exec(sdkModel.toLowerCase().replace(DATE_SUFFIX, ''))?.[1];
  return version ? `${displayName} ${version.replaceAll('-', '.')}` : displayName;
}

/**
 * Map the SDK's model rows to catalog entries, in SDK order. Rows that are not
 * Claude models (the `default` row, gateway models) are dropped, and an
 * explicit row for the model an alias already resolves to is dropped so the
 * picker does not show the same model twice.
 */
export function buildClaudeAgentCatalog(models: readonly ClaudeSdkModelInfo[]): ClaudeAgentCatalogEntry[] {
  const valid = models.filter((m): m is ClaudeSdkModelInfo =>
    !!m && typeof m.value === 'string' && typeof m.displayName === 'string');
  const aliasTargets = new Set<string>();
  for (const info of valid) {
    const variant = variantForSdkModel(info);
    if (variant && !info.value.toLowerCase().startsWith('claude-') && info.resolvedModel) {
      aliasTargets.add(info.resolvedModel.toLowerCase());
    }
  }

  const entries: ClaudeAgentCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const info of valid) {
    const variant = variantForSdkModel(info);
    if (!variant || seen.has(variant)) continue;
    const isAlias = !info.value.toLowerCase().startsWith('claude-');
    if (!isAlias && aliasTargets.has(info.value.toLowerCase())) continue;
    seen.add(variant);
    const sdkModel = isAlias ? (info.resolvedModel ?? info.value) : info.value;
    entries.push({
      variant,
      sdkModel,
      label: labelForSdkModel(info.displayName, sdkModel),
      effortLevels: info.supportedEffortLevels?.length ? [...info.supportedEffortLevels] : undefined,
      source: {
        value: info.value,
        resolvedModel: info.resolvedModel,
        displayName: info.displayName,
        supportedEffortLevels: info.supportedEffortLevels ? [...info.supportedEffortLevels] : undefined,
      },
    });
  }
  return entries;
}

const catalogs = new Map<ClaudeCatalogProvider, ClaudeAgentCatalogEntry[]>();

function signature(entries: readonly ClaudeAgentCatalogEntry[] | null): string {
  return JSON.stringify(entries?.map(e => [e.variant, e.sdkModel, e.label, e.effortLevels ?? null]) ?? null);
}

/**
 * Replace an agent's catalog with the SDK's answer. An answer with no Claude model in
 * it is ignored so a broken response never empties the picker. Returns whether
 * the catalog changed.
 */
export function setClaudeAgentModelCatalog(
  models: readonly ClaudeSdkModelInfo[],
  provider: ClaudeCatalogProvider = 'claude-code',
): boolean {
  const next = buildClaudeAgentCatalog(models);
  if (next.length === 0) return false;
  const changed = signature(next) !== signature(getClaudeAgentModelCatalog(provider));
  catalogs.set(provider, next);
  return changed;
}

/**
 * Rebuild the catalogs from model rows that carry their SDK row (`ai:getModels`
 * results in the renderer). Rows without one are ignored. Returns whether any
 * catalog changed.
 */
export function registerClaudeAgentCatalogFromModels(
  rows: readonly { provider?: string; claudeSdkModel?: ClaudeSdkModelInfo }[],
): boolean {
  let changed = false;
  for (const provider of CLAUDE_CATALOG_PROVIDERS) {
    const sources = rows.flatMap(row => (row.provider === provider && row.claudeSdkModel ? [row.claudeSdkModel] : []));
    if (setClaudeAgentModelCatalog(sources, provider)) changed = true;
  }
  return changed;
}

/** An agent's catalog, or null until its binary has answered. */
export function getClaudeAgentModelCatalog(
  provider: ClaudeCatalogProvider = 'claude-code',
): readonly ClaudeAgentCatalogEntry[] | null {
  return catalogs.get(provider) ?? null;
}

export function getClaudeAgentCatalogEntry(
  variant: string,
  provider: ClaudeCatalogProvider = 'claude-code',
): ClaudeAgentCatalogEntry | undefined {
  const key = variant.toLowerCase();
  return catalogs.get(provider)?.find(e => e.variant === key);
}

/** Test hook: forget every catalog. */
export function resetClaudeAgentModelCatalog(): void {
  catalogs.clear();
}
