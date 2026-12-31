// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { dialogRef } from '../../../contexts/DialogContext';
import { DIALOG_IDS } from '../../../dialogs/registry';
import { AgyRequiredNotice } from '../AgyRequiredNotice';
import { agyActionRequiredAtom } from '../../../store/atoms/sessionTranscript';


function setup(
  action: 'install' | 'login',
  loginResult = { success: true },
) {
  const invoke = vi.fn(async (channel: string) => {
    if (channel === 'gemini-agy:login') return loginResult;
    return null;
  });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { invoke, on: vi.fn(() => () => {}) } });
  const store = createStore();
  store.set(agyActionRequiredAtom('s1'), action);
  render(
    <Provider store={store}>
      <AgyRequiredNotice sessionId="s1" />
    </Provider>,
  );
  return { invoke, store };
}

describe('AgyRequiredNotice', () => {
  afterEach(() => cleanup());

  it('opens the install dialog for Gemini', () => {
    const open = vi.fn();
    dialogRef.current = { open } as never;
    setup('install');
    fireEvent.click(screen.getByTestId('agy-required-install'));
    expect(open).toHaveBeenCalledWith(DIALOG_IDS.INSTALL_AGENT, { agentId: 'antigravity-gemini-agent' });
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
});
