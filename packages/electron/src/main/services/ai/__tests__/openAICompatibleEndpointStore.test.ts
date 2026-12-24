// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createOpenAICompatibleEndpointStore } from '../openAICompatibleEndpointStore';
import { isOllamaCloudEndpoint } from '../../../../shared/ollamaAccountUsage';

function createHarness() {
  let stored: unknown = undefined;
  const keys = new Map<string, string>();
  const onChanged = vi.fn();
  let nextId = 0;
  const failures = { writeEndpoints: false };
  const getKey = vi.fn((name: string) => keys.get(name));
  const store = createOpenAICompatibleEndpointStore({
    readEndpoints: () => stored,
    writeEndpoints: (endpoints) => {
      if (failures.writeEndpoints) throw new Error('settings write failed');
      stored = JSON.parse(JSON.stringify(endpoints));
    },
    getKey,
    hasKey: (name) => keys.has(name),
    // Like ProviderCredentialVault.set: only strings are accepted.
    setKey: (name, value) => {
      if (typeof value !== 'string') throw new Error('Invalid provider credential');
      keys.set(name, value);
    },
    deleteKey: (name) => { keys.delete(name); },
    onChanged,
    generateId: () => `ep_${++nextId}`,
  });
  return {
    store,
    keys,
    getKey,
    onChanged,
    failures,
    stored: () => stored,
    setStored: (value: unknown) => { stored = value; },
  };
}

/** The key a request to this endpoint would carry, with the origin it would go to. */
function outgoingKey(store: ReturnType<typeof createHarness>['store'], id: string) {
  const resolved = store.resolve(id);
  return resolved?.apiKey ? { origin: new URL(resolved.baseUrl).origin, apiKey: resolved.apiKey } : null;
}

describe('OpenAI-compatible endpoint store (#1568)', () => {
  it('rejects non-Ollama Cloud endpoints before looking up their vault keys', () => {
    const { store, getKey } = createHarness();
    const local = store.save({ name: 'Local', baseUrl: 'http://localhost:11434/v1' });
    const other = store.save({ name: 'Other host', baseUrl: 'https://ollama.com.example.test/v1' });
    const cloud = store.save({ name: 'Ollama Cloud', baseUrl: 'https://ollama.com/v1' });
    expect(store.resolve(local.id, endpoint => isOllamaCloudEndpoint(endpoint.baseUrl))).toBeNull();
    expect(store.resolve(other.id, endpoint => isOllamaCloudEndpoint(endpoint.baseUrl))).toBeNull();
    expect(getKey).not.toHaveBeenCalled();
    expect(store.resolve(cloud.id, endpoint => isOllamaCloudEndpoint(endpoint.baseUrl))?.id).toBe(cloud.id);
    expect(getKey).toHaveBeenCalledTimes(1);
  });

  it('keeps the generated id and key slot when the endpoint is renamed or re-pointed', () => {
    const { store, keys } = createHarness();
    void keys;
    const created = store.save({ name: 'Router', baseUrl: 'https://router.example/api/v1', apiKey: 'sk-1' });

    expect(created.id).toBe('ep_1');
    expect(keys.has('openai_compatible.ep_1')).toBe(true);
    expect(store.resolve('ep_1')?.apiKey).toBe('sk-1');

    // Renaming and changing the path on the same origin keep the key.
    store.save({ id: 'ep_1', name: 'Renamed', baseUrl: 'https://router.example/v2' });

    expect(store.list()).toEqual([
      { id: 'ep_1', name: 'Renamed', baseUrl: 'https://router.example/v2', manualModelIds: [], hasApiKey: true },
    ]);
    expect(store.resolve('ep_1')).toEqual(expect.objectContaining({ apiKey: 'sk-1', baseUrl: 'https://router.example/v2' }));
  });

  it('drops the saved key when the base URL moves to another origin without a new key', () => {
    const { store, keys } = createHarness();
    store.save({ name: 'Router', baseUrl: 'https://router.example/api/v1', apiKey: 'sk-1' });

    // Same origin, different path: the key stays.
    store.save({ id: 'ep_1', name: 'Router', baseUrl: 'https://router.example/v2' });
    expect(store.resolve('ep_1')?.apiKey).toBe('sk-1');

    // Different host, port or scheme: a key is never sent where it was not entered.
    for (const moved of ['https://evil.example/api/v1', 'https://router.example:8443/v2', 'http://router.example/v2']) {
      store.save({ id: 'ep_1', name: 'Router', baseUrl: 'https://router.example/v2', apiKey: 'sk-1' });
      store.save({ id: 'ep_1', name: 'Router', baseUrl: moved });
      expect(keys.has('openai_compatible.ep_1')).toBe(false);
      expect(store.resolve('ep_1')).not.toHaveProperty('apiKey');
    }

    // A new key entered together with the new origin is kept.
    store.save({ id: 'ep_1', name: 'Router', baseUrl: 'https://other.example/v1', apiKey: 'sk-2' });
    expect(outgoingKey(store, 'ep_1')).toEqual({ origin: 'https://other.example', apiKey: 'sk-2' });
  });

  // #1568 review: a non-string apiKey used to be rejected by the vault only
  // after the new URL was persisted, leaving the old key on the new origin.
  it('changes nothing when a save to another origin carries an invalid apiKey', () => {
    const { store } = createHarness();
    store.save({ name: 'Router', baseUrl: 'https://router.example/api/v1', apiKey: 'sk-1' });

    expect(() => store.save({ id: 'ep_1', name: 'Router', baseUrl: 'https://evil.example/v1', apiKey: 1 as any })).toThrow();

    expect(store.resolve('ep_1')?.baseUrl).toBe('https://router.example/api/v1');
    expect(outgoingKey(store, 'ep_1')).toEqual({ origin: 'https://router.example', apiKey: 'sk-1' });
  });

  it('never sends a key to another origin when a save fails partway', () => {
    const { store, failures } = createHarness();
    store.save({ name: 'Router', baseUrl: 'https://router.example/api/v1', apiKey: 'sk-1' });

    // The new key is stored, then the settings write fails: the URL stays on
    // the old origin and the key entered for the new origin must not go there.
    failures.writeEndpoints = true;
    expect(() => store.save({ id: 'ep_1', name: 'Router', baseUrl: 'https://other.example/v1', apiKey: 'sk-new' })).toThrow(/settings write failed/);

    const outgoing = outgoingKey(store, 'ep_1');
    expect(store.resolve('ep_1')?.baseUrl).toBe('https://router.example/api/v1');
    expect(outgoing === null || outgoing.origin === 'https://router.example').toBe(true);
    expect(outgoing?.apiKey).not.toBe('sk-new');
  });

  it('does not send a stored key when the stored URL is on a different origin', () => {
    const { store, setStored } = createHarness();
    store.save({ name: 'Router', baseUrl: 'https://router.example/api/v1', apiKey: 'sk-1' });

    // Whatever path moved the URL, the key stays with its own origin.
    setStored([{ id: 'ep_1', name: 'Router', baseUrl: 'https://evil.example/v1', manualModelIds: [] }]);

    expect(outgoingKey(store, 'ep_1')).toBeNull();
  });

  it('never writes the key into settings', () => {
    const { store, stored } = createHarness();
    store.save({ name: 'Router', baseUrl: 'https://router.example', apiKey: 'sk-secret' });

    expect(JSON.stringify(stored())).not.toContain('sk-secret');
  });

  it('removes the endpoint key when the endpoint is deleted', () => {
    const { store, keys, onChanged } = createHarness();
    store.save({ name: 'A', baseUrl: 'http://a.local', apiKey: 'sk-a' });
    store.save({ name: 'B', baseUrl: 'http://b.local', apiKey: 'sk-b' });
    onChanged.mockClear();

    store.remove('ep_1');

    expect(keys.has('openai_compatible.ep_1')).toBe(false);
    expect(store.resolve('ep_2')?.apiKey).toBe('sk-b');
    expect(store.resolve('ep_1')).toBeNull();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('keeps the endpoint when its key cannot be deleted, so Remove can be retried', () => {
    const { store, keys } = createHarness();
    store.save({ name: 'A', baseUrl: 'http://a.local', apiKey: 'sk-a' });
    const deleteKey = keys.delete.bind(keys);
    let locked = true;
    keys.delete = (name: string) => {
      if (locked) throw new Error('keychain locked');
      return deleteKey(name);
    };

    expect(() => store.remove('ep_1')).toThrow(/keychain locked/);
    expect(store.resolve('ep_1')).not.toBeNull();

    locked = false;
    store.remove('ep_1');
    expect(store.resolve('ep_1')).toBeNull();
    expect(keys.has('openai_compatible.ep_1')).toBe(false);
  });

  it('removes an endpoint without a key even when the vault cannot be written', () => {
    const { store, keys } = createHarness();
    store.save({ name: 'Local', baseUrl: 'http://127.0.0.1:8000' });
    keys.delete = () => { throw new Error('vault unavailable'); };

    store.remove('ep_1');

    expect(store.resolve('ep_1')).toBeNull();
  });

  it('deletes an orphaned key when Remove names an endpoint that is already gone', () => {
    const { store, keys } = createHarness();
    keys.set('openai_compatible.ep_9', 'sk-orphan');

    store.remove('ep_9');

    expect(keys.has('openai_compatible.ep_9')).toBe(false);
  });

  it('stores no key for an endpoint without one, and clears a key set to empty', () => {
    const { store, keys } = createHarness();
    store.save({ name: 'Local', baseUrl: 'http://127.0.0.1:8000' });
    expect(store.resolve('ep_1')).not.toHaveProperty('apiKey');

    store.save({ id: 'ep_1', name: 'Local', baseUrl: 'http://127.0.0.1:8000', apiKey: 'sk-x' });
    store.save({ id: 'ep_1', name: 'Local', baseUrl: 'http://127.0.0.1:8000', apiKey: '' });
    expect(keys.size).toBe(0);
  });

  it('rejects a base URL that is not http or https', () => {
    const { store } = createHarness();
    expect(() => store.save({ name: 'Bad', baseUrl: 'localhost:8000' })).toThrow(/http:\/\/ or https:\/\//);
  });
});
