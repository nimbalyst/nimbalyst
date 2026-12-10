// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createOpenAICompatibleEndpointStore } from '../openAICompatibleEndpointStore';

function createHarness() {
  let stored: unknown = undefined;
  const keys = new Map<string, string>();
  const onChanged = vi.fn();
  let nextId = 0;
  const store = createOpenAICompatibleEndpointStore({
    readEndpoints: () => stored,
    writeEndpoints: (endpoints) => { stored = JSON.parse(JSON.stringify(endpoints)); },
    getKey: (name) => keys.get(name),
    hasKey: (name) => keys.has(name),
    setKey: (name, value) => { keys.set(name, value); },
    deleteKey: (name) => { keys.delete(name); },
    onChanged,
    generateId: () => `ep_${++nextId}`,
  });
  return { store, keys, onChanged, stored: () => stored };
}

describe('OpenAI-compatible endpoint store (#1568)', () => {
  it('keeps the generated id and key slot when the endpoint is renamed or re-pointed', () => {
    const { store, keys } = createHarness();
    const created = store.save({ name: 'Router', baseUrl: 'https://router.example/api/v1', apiKey: 'sk-1' });

    expect(created.id).toBe('ep_1');
    expect(keys.get('openai_compatible.ep_1')).toBe('sk-1');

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
    expect(keys.get('openai_compatible.ep_1')).toBe('sk-1');

    // Different host, port or scheme: a key is never sent where it was not entered.
    for (const moved of ['https://evil.example/api/v1', 'https://router.example:8443/v2', 'http://router.example/v2']) {
      store.save({ id: 'ep_1', name: 'Router', baseUrl: 'https://router.example/v2', apiKey: 'sk-1' });
      store.save({ id: 'ep_1', name: 'Router', baseUrl: moved });
      expect(keys.has('openai_compatible.ep_1')).toBe(false);
      expect(store.resolve('ep_1')).not.toHaveProperty('apiKey');
    }

    // A new key entered together with the new origin is kept.
    store.save({ id: 'ep_1', name: 'Router', baseUrl: 'https://other.example/v1', apiKey: 'sk-2' });
    expect(keys.get('openai_compatible.ep_1')).toBe('sk-2');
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
    expect(keys.get('openai_compatible.ep_2')).toBe('sk-b');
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
