// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { GeminiPanel } from '../GeminiPanel';

vi.mock('../../SettingsToggle', () => ({
  SettingsToggle: ({ name }: { name: string }) => <div>{name}</div>,
}));
vi.mock('../../../common/AlphaBadge', () => ({ AlphaBadge: () => null, SETTINGS_ALPHA_TOOLTIP: '' }));

const config = { id: 'antigravity-gemini-agent', name: 'Gemini', enabled: true } as never;

function setup(options: { installed: boolean; loginStatus?: unknown[] }) {
  const loginStatuses = [...(options.loginStatus ?? [])];
  const invoke = vi.fn(async (channel: string, _payload?: unknown) => {
    switch (channel) {
      case 'cli:checkInstallation':
        return options.installed ? { installed: true, version: '1.5.31', path: '/Users/me/.local/bin/agy' } : { installed: false };
      case 'gemini-agy:login-status':
        return loginStatuses.length > 1 ? loginStatuses.shift() : loginStatuses[0];
      case 'gemini-agy:login':
        return { success: true };
      default:
        return null;
    }
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      invoke,
      on: vi.fn(() => () => {}),
    },
  });
  const store = createStore();
  render(
    <Provider store={store}>
      <GeminiPanel config={config} onToggle={() => {}} />
    </Provider>,
  );
  return invoke;
}

describe('GeminiPanel on the Antigravity CLI', () => {
  afterEach(() => cleanup());

  it('runs agy login when signed out, then re-checks the sign-in status', async () => {
    const invoke = setup({
      installed: true,
      loginStatus: [{ installed: true, signedIn: false }, { installed: true, signedIn: true, email: 'me@example.com' }],
    });
    fireEvent.click(await screen.findByTestId('gemini-sign-in'));
    await waitFor(() => expect(screen.getByTestId('gemini-sign-in-status').textContent).toBe('Signed in as me@example.com'));
    expect(invoke).toHaveBeenCalledWith('gemini-agy:login');
  });
  it('keeps the newest sign-in status when focus checks complete in reverse order', async () => {
    const pending: Array<(v: unknown) => void> = [];
    const invoke = vi.fn((channel: string) => {
      if (channel === 'gemini-agy:login-status') return new Promise((resolve) => pending.push(resolve));
      if (channel === 'cli:checkInstallation') return Promise.resolve({ installed: true, path: '/Users/me/.local/bin/agy' });
      return Promise.resolve(null);
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        invoke,
        on: vi.fn(() => () => {}),
      },
    });
    render(
      <Provider store={createStore()}>
        <GeminiPanel config={config} onToggle={() => {}} />
      </Provider>,
    );
    await waitFor(() => expect(pending).toHaveLength(1));
    // A focus starts another check.
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(2));
    const count = pending.length;
    // Newest answers first (signed in), then the older probe answers late (signed out).
    pending[count - 1]({ installed: true, signedIn: true, email: 'me@example.com' });
    await waitFor(() => expect(screen.getByTestId('gemini-sign-in-status').textContent).toBe('Signed in as me@example.com'));
    for (let i = 0; i < count - 1; i++) pending[i]({ installed: true, signedIn: false });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByTestId('gemini-sign-in-status').textContent).toBe('Signed in as me@example.com');
  });
});
