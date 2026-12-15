// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { AgyRequiredNotice } from '../AgyRequiredNotice';
import { agyActionRequiredAtom } from '../../../store/atoms/sessionTranscript';

const revealTerminal = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../../store/listeners/terminalRevealListeners', () => ({ revealTerminal }));

const INSTALL_COMMAND = 'curl -fsSL https://antigravity.google/cli/install.sh | bash';

function setup(
  action: 'install' | 'login',
  loginResult = { success: true },
  terminalResult: unknown = { success: true, terminalId: 'term-9' },
) {
  const invoke = vi.fn(async (channel: string) => {
    if (channel === 'cli:getInstallStrategy') return { kind: 'script', command: INSTALL_COMMAND };
    if (channel === 'terminal:create-with-pending-command') return terminalResult;
    if (channel === 'gemini-agy:login') return loginResult;
    return null;
  });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { invoke, on: vi.fn(() => () => {}) } });
  const store = createStore();
  store.set(agyActionRequiredAtom('s1'), action);
  render(
    <Provider store={store}>
      <AgyRequiredNotice sessionId="s1" workspacePath="/proj" />
    </Provider>,
  );
  return { invoke, store };
}

describe('AgyRequiredNotice', () => {
  beforeEach(() => revealTerminal.mockClear());
  afterEach(() => cleanup());

  it('opens the install terminal in the session project', async () => {
    const { invoke } = setup('install');
    fireEvent.click(screen.getByTestId('agy-required-install'));
    await screen.findByTestId('agy-required-message');
    expect(invoke).toHaveBeenCalledWith('terminal:create-with-pending-command', {
      workspacePath: '/proj',
      command: INSTALL_COMMAND,
      title: 'Install Antigravity CLI',
    });
    expect(revealTerminal).toHaveBeenCalledWith({ workspacePath: '/proj', terminalId: 'term-9' });
  });

  it('runs agy login and clears itself when sign-in succeeds', async () => {
    const { invoke, store } = setup('login');
    fireEvent.click(screen.getByTestId('agy-required-sign-in'));
    await waitFor(() => expect(store.get(agyActionRequiredAtom('s1'))).toBeNull());
    expect(invoke).toHaveBeenCalledWith('gemini-agy:login');
    expect(screen.queryByTestId('agy-required-notice')).toBeNull();
  });

  it('stays up with the reason when sign-in fails', async () => {
    const { store } = setup('login', { success: false, error: 'agy login exited with code 1' } as never);
    fireEvent.click(screen.getByTestId('agy-required-sign-in'));
    await screen.findByText('agy login exited with code 1');
    expect(store.get(agyActionRequiredAtom('s1'))).toBe('login');
  });
  it('shows the failure, not the typed message, when the terminal could not take the command', async () => {
    setup('install', { success: true }, { success: false, error: 'The terminal exited before its first prompt.' });
    fireEvent.click(screen.getByTestId('agy-required-install'));
    const message = await screen.findByTestId('agy-required-message');
    expect(message.textContent).toBe('The terminal exited before its first prompt.');
    expect(revealTerminal).not.toHaveBeenCalled();
  });
});
