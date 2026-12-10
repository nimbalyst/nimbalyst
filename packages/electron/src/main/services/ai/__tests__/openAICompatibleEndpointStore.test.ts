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

    // Editing without touching the key keeps it.
    store.save({ id: 'ep_1', name: 'Renamed', baseUrl: 'http://10.0.0.5:9000' });

    expect(store.list()).toEqual([
      { id: 'ep_1', name: 'Renamed', baseUrl: 'http://10.0.0.5:9000', manualModelIds: [], hasApiKey: true },
    ]);
    expect(store.resolve('ep_1')).toEqual(expect.objectContaining({ apiKey: 'sk-1', baseUrl: 'http://10.0.0.5:9000' }));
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
