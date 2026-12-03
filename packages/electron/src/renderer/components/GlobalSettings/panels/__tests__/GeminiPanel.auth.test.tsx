// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { act } from 'react';
import { GeminiPanel } from '../GeminiPanel';
import { geminiAuthVersionAtom, geminiLoginErrorAtom } from '../../../../store/atoms/geminiUsageAtoms';

vi.mock('../../SettingsToggle', () => ({
  SettingsToggle: ({ name }: { name: string }) => <div>{name}</div>,
}));
vi.mock('../../../common/AlphaBadge', () => ({
  AlphaBadge: () => null,
  SETTINGS_ALPHA_TOOLTIP: '',
}));

describe('GeminiPanel Google auth section', () => {
  const invokeMock = vi.fn();
  const listeners = new Map<string, (...args: unknown[]) => void>();

  beforeEach(() => {
    invokeMock.mockReset();
    listeners.clear();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        aiGetHeadlessAgentAvailability: vi.fn(async () => ({
          'antigravity-gemini-agent': { installed: true, executablePath: '/Applications/Antigravity.app' },
        })),
        invoke: invokeMock,
        on: vi.fn((channel: string, cb: (...args: unknown[]) => void) => {
          listeners.set(channel, cb);
          return () => listeners.delete(channel);
        }),
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows CLI sign-in instructions without polling the desktop account for a CLI-only install', async () => {
    const executablePath = '/opt/homebrew/bin/agy';
    vi.mocked(window.electronAPI.aiGetHeadlessAgentAvailability).mockResolvedValueOnce({
      'antigravity-gemini-agent': { installed: true, signedIn: true, defaultEnabled: true, effectiveEnabled: true, executablePath },
    });
    render(<GeminiPanel config={{ id: 'antigravity-gemini-agent', name: 'Gemini', enabled: true } as never} onToggle={() => {}} />);
    await screen.findByText(executablePath);
    screen.getByText('agy acp --login');
    expect(invokeMock).not.toHaveBeenCalledWith('gemini-auth:status');
  });

  it('renders signed-in account with Switch account, Refresh, and Sign out actions', async () => {
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === 'gemini-auth:status') {
        return {
          installed: true,
          isLoggedIn: true,
          email: 'user@example.com',
          name: 'User',
          planName: 'Pro',
          tier: 'TEAMS_TIER_PRO',
          loginInProgress: false,
          loginAuthUrl: null,
        };
      }
      if (channel === 'gemini-auth:switch-account') {
        return { success: true, started: true };
      }
      return { success: true };
    });

    render(<GeminiPanel config={{ id: 'antigravity-gemini-agent', name: 'Gemini', enabled: true } as never} onToggle={() => {}} />);

    await screen.findByText('Signed in with Google');
    screen.getByText('user@example.com • Pro');

    fireEvent.click(screen.getByTestId('gemini-switch-account'));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('gemini-auth:switch-account');
    });
  });

  it('renders Sign in with Google when signed out and shows in-progress banner during OAuth', async () => {
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === 'gemini-auth:status') {
        return {
          installed: true,
          isLoggedIn: false,
          email: null,
          name: null,
          planName: null,
          tier: null,
          loginInProgress: true,
          loginAuthUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        };
      }
      return { success: true };
    });

    render(<GeminiPanel config={{ id: 'antigravity-gemini-agent', name: 'Gemini', enabled: true } as never} onToggle={() => {}} />);

    await screen.findByTestId('gemini-login-google');
    await screen.findByTestId('gemini-auth-in-progress');

    fireEvent.click(screen.getByText('Open browser'));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        'gemini-auth:open-url',
        'https://accounts.google.com/o/oauth2/v2/auth',
      );
    });
  });

  it('re-fetches status and shows the sign-in error when the central auth listener reports a change', async () => {
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === 'gemini-auth:status') {
        return {
          installed: true,
          isLoggedIn: false,
          email: null,
          name: null,
          planName: null,
          tier: null,
          loginInProgress: false,
          loginAuthUrl: null,
        };
      }
      return { success: true };
    });
    const store = createStore();

    render(
      <Provider store={store}>
        <GeminiPanel config={{ id: 'antigravity-gemini-agent', name: 'Gemini', enabled: true } as never} onToggle={() => {}} />
      </Provider>,
    );
    await screen.findByTestId('gemini-login-google');
    const statusCalls = () => invokeMock.mock.calls.filter(([c]) => c === 'gemini-auth:status').length;
    const before = statusCalls();

    act(() => {
      store.set(geminiLoginErrorAtom, 'Google sign-in did not complete');
      store.set(geminiAuthVersionAtom, (v) => v + 1);
    });

    await waitFor(() => expect(statusCalls()).toBe(before + 1));
    await screen.findByText('Google sign-in did not complete');
  });
});
