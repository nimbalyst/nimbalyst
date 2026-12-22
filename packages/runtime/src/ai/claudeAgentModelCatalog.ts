/**
 * Claude Agent model catalog read from the Agent SDK (`Query.supportedModels()`).
 *
 * The bundled Claude CLI decides which Claude models exist, what the `opus` /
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
  /** The SDK's display name, e.g. `Opus 5.6`. */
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
    entries.push({
      variant,
      sdkModel: isAlias ? (info.resolvedModel ?? info.value) : info.value,
      label: info.displayName,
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

let catalog: ClaudeAgentCatalogEntry[] | null = null;
let byVariant = new Map<string, ClaudeAgentCatalogEntry>();

function signature(entries: readonly ClaudeAgentCatalogEntry[] | null): string {
  return JSON.stringify(entries?.map(e => [e.variant, e.sdkModel, e.label, e.effortLevels ?? null]) ?? null);
}

/**
 * Replace the catalog with the SDK's answer. An answer with no Claude model in
 * it is ignored so a broken response never empties the picker. Returns whether
 * the catalog changed.
 */
export function setClaudeAgentModelCatalog(models: readonly ClaudeSdkModelInfo[]): boolean {
  const next = buildClaudeAgentCatalog(models);
  if (next.length === 0) return false;
  const changed = signature(next) !== signature(catalog);
  catalog = next;
  byVariant = new Map(next.map(e => [e.variant, e]));
  return changed;
}

/**
 * Rebuild the catalog from model rows that carry their SDK row (`ai:getModels`
 * results in the renderer). Rows without one are ignored.
 */
export function registerClaudeAgentCatalogFromModels(rows: readonly { claudeSdkModel?: ClaudeSdkModelInfo }[]): boolean {
  const sources: ClaudeSdkModelInfo[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const source = row.claudeSdkModel;
    if (!source || seen.has(source.value)) continue;
    seen.add(source.value);
    sources.push(source);
  }
  return sources.length > 0 ? setClaudeAgentModelCatalog(sources) : false;
}

/** The SDK catalog, or null until the SDK has answered. */
export function getClaudeAgentModelCatalog(): readonly ClaudeAgentCatalogEntry[] | null {
  return catalog;
}

export function getClaudeAgentCatalogEntry(variant: string): ClaudeAgentCatalogEntry | undefined {
  return byVariant.get(variant.toLowerCase());
}

/** Test hook: forget the SDK catalog. */
export function resetClaudeAgentModelCatalog(): void {
  catalog = null;
  byVariant = new Map();
}
