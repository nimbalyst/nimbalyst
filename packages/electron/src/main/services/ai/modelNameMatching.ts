/**
 * Matching a model name an agent typed ("neon", "gpt 5.5") against the models
 * this install offers. Pure, so the listing tool and the child-session spawn
 * path resolve a name the same way.
 */

export interface OfferedModel {
  /** The exact string to pass as a model, e.g. `claude-code:opus`. */
  id: string;
  name: string;
  provider: string;
  providerName: string;
}

export type ModelNameResolution =
  | { kind: 'resolved'; model: OfferedModel }
  | { kind: 'ambiguous'; candidates: OfferedModel[] }
  | { kind: 'none' };

/** `claude-code:opus` -> `opus`, `provider:agy/gemini-4-neon` -> `gemini-4-neon`. */
function leaf(id: string): string {
  return id.slice(Math.max(id.lastIndexOf(':'), id.lastIndexOf('/')) + 1).toLowerCase();
}

/** Models whose id, name or provider name contains every word of the query. */
export function filterModels(query: string, models: readonly OfferedModel[]): OfferedModel[] {
  const words = query.toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean);
  if (!words.length) return [];
  return models.filter(model => {
    const text = `${model.id} ${model.name} ${model.providerName}`.toLowerCase();
    return words.every(word => text.includes(word));
  });
}

/**
 * Resolve a typed name to one model. A whole-name match (the id, its last
 * segment, or the display name) beats a partial one, so `sonnet` selects
 * `claude-code:sonnet` rather than tying with `claude-code:sonnet-1m`. Several
 * matches narrow to `preferredProvider` (the caller's own) when that leaves
 * exactly one; otherwise the caller gets the candidates and chooses.
 */
export function resolveModelName(
  query: string,
  models: readonly OfferedModel[],
  preferredProvider?: string | null,
): ModelNameResolution {
  const wanted = query.trim().toLowerCase();
  if (!wanted) return { kind: 'none' };
  const whole = models.filter(
    model => model.id.toLowerCase() === wanted || leaf(model.id) === wanted || model.name.toLowerCase() === wanted,
  );
  const matches = whole.length ? whole : filterModels(wanted, models);
  if (matches.length === 0) return { kind: 'none' };
  if (matches.length === 1) return { kind: 'resolved', model: matches[0] };
  const preferred = preferredProvider ? matches.filter(model => model.provider === preferredProvider) : [];
  if (preferred.length === 1) return { kind: 'resolved', model: preferred[0] };
  return { kind: 'ambiguous', candidates: matches };
}

const MAX_LISTED_CANDIDATES = 15;

/** One-line guidance for a name that did not resolve to exactly one model. */
export function describeUnresolvedModel(
  requested: string,
  resolution: Exclude<ModelNameResolution, { kind: 'resolved' }>,
): string {
  if (resolution.kind === 'none') {
    return `No model this install offers matches "${requested}". Call ai_list_models to see the available ids.`;
  }
  const listed = resolution.candidates
    .slice(0, MAX_LISTED_CANDIDATES)
    .map(model => `${model.id} (${model.name})`)
    .join(', ');
  const rest = resolution.candidates.length - MAX_LISTED_CANDIDATES;
  return `"${requested}" matches ${resolution.candidates.length} models: ${listed}`
    + (rest > 0 ? `, and ${rest} more (call ai_list_models with a query)` : '')
    + '. Pass one of these ids.';
}
