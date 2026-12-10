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

export function createOpenAICompatibleEndpointStore(deps: OpenAICompatibleEndpointStoreDeps) {
  const read = () => normalizeEndpoints(deps.readEndpoints());

  const withKey = (endpoint: OpenAICompatibleEndpoint): ResolvedOpenAICompatibleEndpoint => {
    const apiKey = deps.getKey(endpointCredentialName(endpoint.id));
    return apiKey ? { ...endpoint, apiKey } : { ...endpoint };
  };

  return {
    list(): OpenAICompatibleEndpointView[] {
      return read().map((endpoint) => ({
        ...endpoint,
        hasApiKey: deps.hasKey(endpointCredentialName(endpoint.id)),
      }));
    },

    listResolved(): ResolvedOpenAICompatibleEndpoint[] {
      return read().map(withKey);
    },

    resolve(endpointId: string): ResolvedOpenAICompatibleEndpoint | null {
      const endpoint = read().find((e) => e.id === endpointId);
      return endpoint ? withKey(endpoint) : null;
    },

    save(input: SaveOpenAICompatibleEndpointInput): OpenAICompatibleEndpoint {
      const endpoints = read();
      const existingIndex = input.id ? endpoints.findIndex((e) => e.id === input.id) : -1;
      if (input.id && existingIndex === -1) {
        throw new Error('This endpoint was removed. Reload the list and try again.');
      }
      const id = existingIndex >= 0 ? endpoints[existingIndex].id : (deps.generateId ?? generateEndpointId)();
      const [endpoint] = normalizeEndpoints([{
        id,
        name: input.name,
        baseUrl: validateBaseUrl(input.baseUrl),
        manualModelIds: input.manualModelIds ?? (existingIndex >= 0 ? endpoints[existingIndex].manualModelIds : []),
      }]);
      if (!endpoint) throw new Error('Invalid endpoint');

      const keyName = endpointCredentialName(id);
      // A saved key is bound to the origin it was entered for. Moving the
      // endpoint to another scheme, host or port without entering a key
      // drops the old one, so it is never sent somewhere the user did not
      // send it. Deleted before the new URL is written: if the vault refuses,
      // nothing changes.
      if (
        existingIndex >= 0 &&
        input.apiKey === undefined &&
        originOf(endpoints[existingIndex].baseUrl) !== originOf(endpoint.baseUrl) &&
        deps.hasKey(keyName)
      ) {
        deps.deleteKey(keyName);
      }

      if (existingIndex >= 0) endpoints[existingIndex] = endpoint;
      else endpoints.push(endpoint);
      deps.writeEndpoints(endpoints);

      if (input.apiKey !== undefined) {
        if (input.apiKey) deps.setKey(keyName, input.apiKey);
        else if (deps.hasKey(keyName)) deps.deleteKey(keyName);
      }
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
