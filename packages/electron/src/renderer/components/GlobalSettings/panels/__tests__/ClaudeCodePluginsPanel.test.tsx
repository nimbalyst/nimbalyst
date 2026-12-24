// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ClaudeCodePluginsPanel } from '../ClaudeCodePluginsPanel';

vi.mock('../../../../hooks/useTheme', () => ({ useTheme: () => ({ theme: 'dark' }) }));
vi.mock('../../../../analytics/track', () => ({ track: vi.fn() }));
vi.mock('../../../../dialogs/requestConfirmation', () => ({ requestConfirmation: vi.fn() }));

const originalApi = window.electronAPI;
afterEach(() => {
  cleanup();
  window.electronAPI = originalApi;
});

it('shows a failed installed list and lets the user retry instead of reporting zero plugins', async () => {
  let failed = true;
  const invoke = vi.fn(async (channel: string) => {
    if (channel === 'claude-plugin:fetch-marketplace') return { success: true, data: { plugins: [], categories: [] } };
    return failed ? { success: false, error: 'Cannot read /tmp/installed_plugins.json' } : { success: true, data: [] };
  });
  window.electronAPI = { ...originalApi, invoke } as typeof window.electronAPI;
  render(<ClaudeCodePluginsPanel />);
  fireEvent.click(await screen.findByRole('button', { name: /^Installed/ }));
  expect(await screen.findByText(/Cannot read .*installed_plugins.json/)).toBeDefined();
  expect(screen.queryByText('No plugins installed yet')).toBeNull();
  failed = false;
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('No plugins installed yet')).toBeDefined();
});
