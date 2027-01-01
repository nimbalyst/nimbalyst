import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import { activeWorkspacePathAtom } from '../../../../store/atoms/openProjects';
import type { OllamaUsageSettings } from '../../../../../shared/ollamaAccountUsage';
import { OllamaUsageSettingsControl } from '../OllamaUsageSettingsControl';

vi.mock('../../../../store/atoms/openProjects', async () => {
  const { atom } = await import('jotai');
  return { activeWorkspacePathAtom: atom<string | null>(null) };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows the switch for a saved Ollama Cloud endpoint or an already enabled project', async () => {
  const store = createStore();
  store.set(activeWorkspacePathAtom, '/alpha');
  const invoke = vi.fn(async (_channel: string, path: string) => ({ enabled: path === '/beta', endpointId: null }));
  vi.stubGlobal('electronAPI', { invoke });
  const reloadEndpoints = vi.fn();
  const local = { id: 'local', name: 'Local', baseUrl: 'http://localhost:11434', hasApiKey: false };
  const cloud = { id: 'cloud', name: 'Cloud', baseUrl: 'https://ollama.com/v1', hasApiKey: false };
  const control = (endpoints: typeof local[]) => (
    <Provider store={store}><OllamaUsageSettingsControl endpoints={endpoints} reloadEndpoints={reloadEndpoints} /></Provider>
  );
  const { rerender } = render(control([local]));
  const name = 'Show Ollama Cloud usage for this project';
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('ollama-usage:get-settings', '/alpha'));
  expect(screen.queryByRole('checkbox', { name })).toBeNull();
  rerender(control([local, cloud]));
  expect((await screen.findByRole<HTMLInputElement>('checkbox', { name })).checked).toBe(false);
  rerender(control([local]));
  act(() => store.set(activeWorkspacePathAtom, '/beta'));
  expect((await screen.findByRole<HTMLInputElement>('checkbox', { name })).checked).toBe(true);
});

it('offers only saved Ollama Cloud keys and keeps the new project settings after a late save', async () => {
  const store = createStore();
  store.set(activeWorkspacePathAtom, '/alpha');
  const late = Promise.withResolvers<boolean>();
  const invoke = vi.fn(async (channel: string, path: string, _settings?: OllamaUsageSettings) => {
    if (channel === 'ollama-usage:set-settings') return late.promise;
    return path === '/alpha' ? { enabled: true, endpointId: null } : { enabled: true, endpointId: 'official' };
  });
  vi.stubGlobal('electronAPI', { invoke });
  render(<Provider store={store}>
    <OllamaUsageSettingsControl reloadEndpoints={vi.fn()} endpoints={[
      { id: 'official', name: 'Cloud', baseUrl: 'https://ollama.com/v1', hasApiKey: true },
      { id: 'unkeyed', name: 'Missing key', baseUrl: 'https://ollama.com/v1', hasApiKey: false },
      { id: 'other', name: 'Local', baseUrl: 'https://ollama.com.example.test/v1', hasApiKey: true },
    ]} />
  </Provider>);
  const selectorLabel = 'Ollama Cloud endpoint';
  const select = await screen.findByRole<HTMLSelectElement>('combobox', { name: selectorLabel });
  expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Select an endpoint', 'Cloud']);
  fireEvent.change(select, { target: { value: 'official' } });
  expect(invoke).toHaveBeenCalledWith('ollama-usage:set-settings', '/alpha', { enabled: true, endpointId: 'official' });
  act(() => store.set(activeWorkspacePathAtom, '/beta'));
  await waitFor(() => expect(screen.getByRole<HTMLSelectElement>('combobox', { name: selectorLabel }).value).toBe('official'));
  await act(async () => late.resolve(true));
  expect(screen.getByRole<HTMLSelectElement>('combobox', { name: selectorLabel }).value).toBe('official');
});
