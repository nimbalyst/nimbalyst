/**
 * Named OpenAI-compatible endpoints (#1568, #726, #1163), owned by the main
 * process. Settings hold `{ id, name, baseUrl, manualModelIds }`; each
 * endpoint's optional API key lives in the provider credential vault under
 * `openai_compatible.<id>`. The id is generated once and never derived from
 * the name or URL, so renaming or re-pointing an endpoint keeps its key slot
 * and every persisted model id (`openai-compatible:<id>/<model>`).
 */

import {
  endpointCredentialName,
  generateEndpointId,
  normalizeEndpoints,
  type OpenAICompatibleEndpoint,
  type ResolvedOpenAICompatibleEndpoint,
} from '@nimbalyst/runtime/ai/server/providers/openAICompatible/openAICompatibleEndpoints';

export interface OpenAICompatibleEndpointView extends OpenAICompatibleEndpoint {
  hasApiKey: boolean;
}

export interface SaveOpenAICompatibleEndpointInput {
  /** Omit to add a new endpoint. */
  id?: string;
  name: string;
  baseUrl: string;
  manualModelIds?: string[];
  /** undefined keeps the saved key; '' or null removes it; a string replaces it. */
  apiKey?: string | null;
}

export interface OpenAICompatibleEndpointStoreDeps {
  readEndpoints: () => unknown;
  writeEndpoints: (endpoints: OpenAICompatibleEndpoint[]) => void;
  getKey: (name: string) => string | undefined;
  /** Whether a key is configured, readable even when the vault is locked. */
  hasKey: (name: string) => boolean;
  setKey: (name: string, value: string) => void;
  deleteKey: (name: string) => void;
  /** Called after any change so cached model catalogs are dropped. */
  onChanged: () => void;
  generateId?: () => string;
}

function validateBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  let protocol = '';
  try {
    protocol = new URL(trimmed).protocol;
  } catch {
    // reported below
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error('Enter a base URL that starts with http:// or https://');
  }
  return trimmed;
}

/** scheme://host:port of a URL, the unit an API key is bound to. */
function originOf(baseUrl: string): string | null {
  try {
    return new URL(baseUrl.trim()).origin;
  } catch {
    return null;
  }
}

/**
 * The vault value for an endpoint key: the key together with the origin it
 * was entered for, in one write. A key is only ever handed out for a request
 * to that same origin, so no failed or partial save, and no stored URL edit,
 * can send it anywhere else (#1568).
 */
function encodeStoredKey(origin: string, key: string): string {
  return JSON.stringify({ v: 1, origin, key });
}

function decodeStoredKey(raw: string | undefined): { origin: string; key: string } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.v === 1 && typeof parsed.origin === 'string' && typeof parsed.key === 'string' && parsed.key) {
      return { origin: parsed.origin, key: parsed.key };
    }
  } catch {
    // Not a bound key (for example one saved before keys were bound): never sent.
  }
  return null;
}

export function createOpenAICompatibleEndpointStore(deps: OpenAICompatibleEndpointStoreDeps) {
  const read = () => normalizeEndpoints(deps.readEndpoints());

  /** The endpoint's key, only when it was entered for the endpoint's current origin. */
  const usableKey = (endpoint: OpenAICompatibleEndpoint): string | undefined => {
    const stored = decodeStoredKey(deps.getKey(endpointCredentialName(endpoint.id)));
    const origin = originOf(endpoint.baseUrl);
    return stored && origin && stored.origin === origin ? stored.key : undefined;
  };

  const withKey = (endpoint: OpenAICompatibleEndpoint): ResolvedOpenAICompatibleEndpoint => {
    const apiKey = usableKey(endpoint);
    return apiKey ? { ...endpoint, apiKey } : { ...endpoint };
  };

  const hasUsableKey = (endpoint: OpenAICompatibleEndpoint): boolean => {
    try {
      return usableKey(endpoint) !== undefined;
    } catch {
      // Vault locked: report what is configured without reading it.
      return deps.hasKey(endpointCredentialName(endpoint.id));
    }
  };

  return {
    list(): OpenAICompatibleEndpointView[] {
      return read().map((endpoint) => ({
        ...endpoint,
        hasApiKey: hasUsableKey(endpoint),
      }));
    },

    listResolved(): ResolvedOpenAICompatibleEndpoint[] {
      return read().map(withKey);
    },

    resolve(endpointId: string, accepts: (endpoint: OpenAICompatibleEndpoint) => boolean = () => true): ResolvedOpenAICompatibleEndpoint | null {
      const endpoint = read().find((e) => e.id === endpointId);
      return endpoint && accepts(endpoint) ? withKey(endpoint) : null;
    },

    save(input: SaveOpenAICompatibleEndpointInput): OpenAICompatibleEndpoint {
      // Validate every input before anything is written.
      if (!input || typeof input !== 'object') throw new Error('Invalid endpoint');
      if (input.apiKey !== undefined && input.apiKey !== null && typeof input.apiKey !== 'string') {
        throw new Error('Invalid API key');
      }
      if (typeof input.baseUrl !== 'string') {
        throw new Error('Enter a base URL that starts with http:// or https://');
      }
      const baseUrl = validateBaseUrl(input.baseUrl);

      const endpoints = read();
      const existingIndex = input.id ? endpoints.findIndex((e) => e.id === input.id) : -1;
      if (input.id && existingIndex === -1) {
        throw new Error('This endpoint was removed. Reload the list and try again.');
      }
      const id = existingIndex >= 0 ? endpoints[existingIndex].id : (deps.generateId ?? generateEndpointId)();
      const [endpoint] = normalizeEndpoints([{
        id,
        name: input.name,
        baseUrl,
        manualModelIds: input.manualModelIds ?? (existingIndex >= 0 ? endpoints[existingIndex].manualModelIds : []),
      }]);
      if (!endpoint) throw new Error('Invalid endpoint');

      const keyName = endpointCredentialName(id);
      const newOrigin = originOf(endpoint.baseUrl)!;
      // Key changes happen before the URL is written. A stored key carries its
      // origin, so even if the settings write below fails, the key is only
      // ever sent to the origin it was entered for.
      if (typeof input.apiKey === 'string' && input.apiKey) {
        deps.setKey(keyName, encodeStoredKey(newOrigin, input.apiKey));
      } else if (input.apiKey === '' || input.apiKey === null) {
        if (deps.hasKey(keyName)) deps.deleteKey(keyName);
      } else if (
        existingIndex >= 0 &&
        originOf(endpoints[existingIndex].baseUrl) !== newOrigin &&
        deps.hasKey(keyName)
      ) {
        // Moving to another scheme, host or port without a new key: the old
        // key no longer applies, so it is removed rather than left unusable.
        deps.deleteKey(keyName);
      }

      if (existingIndex >= 0) endpoints[existingIndex] = endpoint;
      else endpoints.push(endpoint);
      deps.writeEndpoints(endpoints);
      deps.onChanged();
      return endpoint;
    },

    remove(endpointId: string): void {
      // Key first: if the vault refuses (locked keychain), the endpoint stays
      // listed and Remove can simply be retried. Idempotent: removing an id
      // that is already gone still deletes a key left behind under it.
      const keyName = endpointCredentialName(endpointId);
      if (deps.hasKey(keyName)) deps.deleteKey(keyName);
      const endpoints = read();
      const remaining = endpoints.filter((e) => e.id !== endpointId);
      if (remaining.length !== endpoints.length) deps.writeEndpoints(remaining);
      deps.onChanged();
    },
  };
}

export type OpenAICompatibleEndpointStore = ReturnType<typeof createOpenAICompatibleEndpointStore>;
