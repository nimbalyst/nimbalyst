/**
 * Named OpenAI-compatible endpoints (#1568, #726, #1163).
 *
 * Each endpoint has a generated, stable id. Renaming an endpoint or editing
 * its URL never changes the id, so the id is safe to persist in model ids
 * (`openai-compatible:<endpointId>/<model-id>`) and in the secure key slot.
 */

export const OPENAI_COMPATIBLE_PROVIDER = 'openai-compatible' as const;

/** Endpoint as stored in settings. Never holds the API key. */
export interface OpenAICompatibleEndpoint {
  id: string;
  name: string;
  baseUrl: string;
  /** Model ids typed by the user, for servers that do not list models. */
  manualModelIds?: string[];
}

/** Endpoint plus its API key, resolved in the main process for one request. */
export interface ResolvedOpenAICompatibleEndpoint extends OpenAICompatibleEndpoint {
  apiKey?: string;
}

const ENDPOINT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidEndpointId(id: unknown): id is string {
  return typeof id === 'string' && ENDPOINT_ID_PATTERN.test(id);
}

/** A new stable endpoint id. Not derived from the name or URL on purpose. */
export function generateEndpointId(random: () => number = Math.random): string {
  let suffix = '';
  for (let i = 0; i < 12; i++) suffix += Math.floor(random() * 36).toString(36);
  return `ep_${suffix}`;
}

/** Name of the endpoint's optional API key in the provider credential vault. */
export function endpointCredentialName(endpointId: string): string {
  return `openai_compatible.${endpointId}`;
}

export function formatOpenAICompatibleModelId(endpointId: string, modelId: string): string {
  return `${OPENAI_COMPATIBLE_PROVIDER}:${endpointId}/${modelId}`;
}

/**
 * Split a model selection into endpoint id and server model id. Accepts the
 * full `openai-compatible:<endpointId>/<model-id>` form or just the part after
 * the provider prefix. Splits on the first slash only: server model ids can
 * contain slashes and colons (`meta-llama/Llama-3-70b`, `qwen2.5:14b`).
 */
export function parseOpenAICompatibleModelId(
  value: string,
): { endpointId: string; modelId: string } | null {
  if (typeof value !== 'string') return null;
  const prefix = `${OPENAI_COMPATIBLE_PROVIDER}:`;
  const rest = value.startsWith(prefix) ? value.slice(prefix.length) : value;
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  const endpointId = rest.slice(0, slash);
  const modelId = rest.slice(slash + 1);
  if (!isValidEndpointId(endpointId) || !modelId) return null;
  return { endpointId, modelId };
}

/**
 * Throws unless `baseUrl` is an http(s) URL. Checked where an endpoint is
 * used for a request, not only when it is saved, so a bad stored value can
 * never reach fetch.
 */
export function assertHttpBaseUrl(baseUrl: string, endpointName = 'This endpoint'): void {
  let protocol = '';
  try {
    protocol = new URL(baseUrl.trim()).protocol;
  } catch {
    // reported below
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error(`${endpointName} needs a base URL that starts with http:// or https://`);
  }
}

/**
 * The API root requests are made against. A URL with a path is used as given
 * (`https://host/api/v1`, `https://host/openai/v1beta`); a bare host gets the
 * conventional `/v1` (`http://localhost:11434` -> `http://localhost:11434/v1`).
 */
export function resolveApiRoot(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  try {
    const url = new URL(trimmed);
    if (url.pathname === '' || url.pathname === '/') return `${trimmed}/v1`;
  } catch {
    // Not a parseable URL; let the request report it.
  }
  return trimmed;
}

/** Keep only well-formed endpoints from untrusted settings data. */
export function normalizeEndpoints(raw: unknown): OpenAICompatibleEndpoint[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const endpoints: OpenAICompatibleEndpoint[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const { id, name, baseUrl, manualModelIds } = entry as Record<string, unknown>;
    if (!isValidEndpointId(id) || seen.has(id) || typeof baseUrl !== 'string') continue;
    seen.add(id);
    endpoints.push({
      id,
      name: typeof name === 'string' && name.trim() ? name.trim() : id,
      baseUrl: baseUrl.trim(),
      manualModelIds: Array.isArray(manualModelIds)
        ? [...new Set(manualModelIds.filter((m): m is string => typeof m === 'string' && m.trim() !== '').map((m) => m.trim()))]
        : [],
    });
  }
  return endpoints;
}
