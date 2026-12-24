// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { GeminiPanel } from '../GeminiPanel';
import { activeWorkspacePathAtom } from '../../../../store/atoms/openProjects';

const revealTerminal = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../../../store/listeners/terminalRevealListeners', () => ({ revealTerminal }));
vi.mock('../../SettingsToggle', () => ({
  SettingsToggle: ({ name }: { name: string }) => <div>{name}</div>,
}));
vi.mock('../../../common/AlphaBadge', () => ({ AlphaBadge: () => null, SETTINGS_ALPHA_TOOLTIP: '' }));

const INSTALL_COMMAND = 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
const config = { id: 'antigravity-gemini-agent', name: 'Gemini', enabled: true } as never;

function setup(options: { installed: boolean; workspacePath: string | null; loginStatus?: unknown[] }) {
  const loginStatuses = [...(options.loginStatus ?? [])];
  const invoke = vi.fn(async (channel: string, _payload?: unknown) => {
    switch (channel) {
      case 'cli:getInstallStrategy':
        return { kind: 'script', command: INSTALL_COMMAND, docsUrl: 'x' };
      case 'terminal:create-with-pending-command':
        return options.workspacePath ? { success: true, terminalId: 'term-1' } : { success: true, copiedToClipboard: true };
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
      aiGetHeadlessAgentAvailability: vi.fn(async () => ({
        'antigravity-gemini-agent': options.installed
          ? { installed: true, executablePath: '/Users/me/.local/bin/agy' }
          : { installed: false },
      })),
      invoke,
      on: vi.fn(() => () => {}),
    },
  });
  const store = createStore();
  store.set(activeWorkspacePathAtom, options.workspacePath);
  render(
    <Provider store={store}>
      <GeminiPanel config={config} onToggle={() => {}} />
    </Provider>,
  );
  return invoke;
}

describe('GeminiPanel on the Antigravity CLI', () => {
  beforeEach(() => revealTerminal.mockClear());
  afterEach(() => cleanup());

  it('opens a project terminal with the install command typed in and reveals it', async () => {
    const invoke = setup({ installed: false, workspacePath: '/proj' });
    fireEvent.click(await screen.findByTestId('gemini-install-agy'));
    await screen.findByText(/typed into a new terminal/);
    expect(invoke).toHaveBeenCalledWith('terminal:create-with-pending-command', {
      workspacePath: '/proj',
      command: INSTALL_COMMAND,
      title: 'Install Antigravity CLI',
    });
    expect(revealTerminal).toHaveBeenCalledWith({ workspacePath: '/proj', terminalId: 'term-1' });
  });

  it('falls back to the clipboard with no project open', async () => {
    setup({ installed: false, workspacePath: null });
    fireEvent.click(await screen.findByTestId('gemini-install-agy'));
    await screen.findByText(/copied to the clipboard/);
    expect(revealTerminal).not.toHaveBeenCalled();
  });

  it('runs agy login when signed out, then re-checks the sign-in status', async () => {
    const invoke = setup({
      installed: true,
      workspacePath: '/proj',
      loginStatus: [{ installed: true, signedIn: false }, { installed: true, signedIn: true, email: 'me@example.com' }],
    });
    fireEvent.click(await screen.findByTestId('gemini-sign-in'));
    await waitFor(() => expect(screen.getByTestId('gemini-sign-in-status').textContent).toBe('Signed in as me@example.com'));
    expect(invoke).toHaveBeenCalledWith('gemini-agy:login');
    expect(screen.queryByTestId('gemini-install-agy')).toBeNull();
  });
  it('keeps the newest sign-in status when focus checks complete in reverse order', async () => {
    const pending: Array<(v: unknown) => void> = [];
    const invoke = vi.fn((channel: string) => {
      if (channel === 'gemini-agy:login-status') return new Promise((resolve) => pending.push(resolve));
      if (channel === 'cli:getInstallStrategy') return Promise.resolve({ kind: 'script', command: INSTALL_COMMAND });
      return Promise.resolve(null);
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        aiGetHeadlessAgentAvailability: vi.fn(async () => ({
          'antigravity-gemini-agent': { installed: true, executablePath: '/Users/me/.local/bin/agy' },
        })),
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
    // Panel focus handler and the sign-in section both run their checks; collect them all.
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
