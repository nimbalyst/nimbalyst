// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Provider } from 'jotai';
import { ToolsMcpPanel } from '../ToolsMcpPanel';

afterEach(cleanup);

const defaultText = 'First line\n\n  Second line.';
const customText = '  Keep the indentation.\n\nOne thought per line.\n';

function mockSettings() {
  const preferences = new Map<string, { enabled: boolean; customText?: string }>();
  const invoke = vi.fn(async (channel: string, provider?: string, next?: { enabled: boolean; customText?: string }) => {
    if (channel === 'mcp-config:get-tool-budget') {
      return { eagerEstTokens: 99, groups: [
        { configKey: 'nimbalyst', displayName: 'Core', source: 'core', loadPolicy: 'eager', toolCount: 2, estTokens: 99, enabled: true, lockedOn: true },
        { configKey: 'nimbalyst-trackers', displayName: 'Trackers', source: 'first-party', loadPolicy: 'deferred', toolCount: 1, estTokens: 20, enabled: true, lockedOn: false },
      ] };
    }
    if (channel === 'mcp-config:set-claude-instructions' && provider && next) preferences.set(provider, next);
    return { defaultText: provider === 'claude-code-cli' ? 'CLI default' : defaultText, preference: preferences.get(provider ?? '') ?? { enabled: true } };
  });
  window.electronAPI = { ...window.electronAPI, invoke };
  return invoke;
}

it('edits the inspected instructions, retains custom text while off, and restores the provider default', async () => {
  const invoke = mockSettings();
  render(<ToolsMcpPanel workspacePath="/project" />);
  fireEvent.click(await screen.findByRole('button', { name: 'View instructions' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  const input = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Instructions' });
  expect(input.value).toBe(defaultText);
  fireEvent.change(input, { target: { value: customText } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  const saved = { enabled: true, customText };
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('mcp-config:set-claude-instructions', 'claude-code', saved, { enabled: true }, '/project'));
  const builtIn = await screen.findByText('Built-in default');
  fireEvent.click(builtIn);
  expect(builtIn.parentElement?.querySelector('pre')?.textContent).toBe(defaultText);
  fireEvent.click(await screen.findByRole('button', { name: 'Turn off' }));
  const off = { enabled: false, customText };
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('mcp-config:set-claude-instructions', 'claude-code', off, saved, '/project'));
  fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('mcp-config:set-claude-instructions', 'claude-code', saved, off, '/project'));
  fireEvent.click(await screen.findByRole('button', { name: 'Restore default' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('mcp-config:set-claude-instructions', 'claude-code', { enabled: true }, saved, '/project'));
});

it('uses the CLI preview and retains a draft through a failed save, collapse and reload', async () => {
  const invoke = mockSettings();
  render(<ToolsMcpPanel workspacePath="/project" />);
  fireEvent.click(await screen.findByRole('button', { name: 'View instructions' }));
  await screen.findByRole('button', { name: 'Edit' });
  const selector = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Agent' });
  fireEvent.change(selector, { target: { value: 'claude-code-cli' } });
  await screen.findByText('CLI default');
  expect(screen.queryByRole('checkbox', { name: 'Show actual prompt additions in chat' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  const input = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Instructions' });
  expect(input.value).toBe('CLI default');
  fireEvent.change(input, { target: { value: customText } });
  expect(selector.disabled).toBe(true);
  const current = { enabled: false, customText: 'Edited elsewhere' };
  fireEvent.click(screen.getByRole('button', { name: 'Hide instructions' }));
  invoke.mockResolvedValueOnce({ defaultText: 'CLI default', preference: current });
  fireEvent.click(screen.getByRole('button', { name: 'View instructions' }));
  await screen.findByText('Instructions off');
  expect(input.value).toBe(customText);
  invoke.mockRejectedValueOnce(new Error('The saved instructions changed in another window.'));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect((await screen.findByRole('alert')).textContent).toContain('another window');
  expect(invoke.mock.calls.at(-1)).toEqual(['mcp-config:set-claude-instructions', 'claude-code-cli', { enabled: true, customText }, { enabled: true }, '/project']);
  invoke.mockResolvedValueOnce({ defaultText: 'CLI default', preference: current });
  fireEvent.click(screen.getByRole('button', { name: 'Reload saved instructions' }));
  expect((await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Instructions' })).value).toBe(customText);
  fireEvent.click(await screen.findByText('Compare with saved instructions'));
  expect(screen.getByText('Edited elsewhere').textContent).toBe('Edited elsewhere');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('mcp-config:set-claude-instructions', 'claude-code-cli', { enabled: false, customText }, current, '/project'));
});

it('can enable the chat inspector without changing the instructions sent to Claude', async () => {
  const invoke = mockSettings();
  const settingsSet = vi.fn().mockResolvedValue(undefined);
  window.electronAPI = { ...window.electronAPI, settingsSet };
  render(<Provider><ToolsMcpPanel /></Provider>);
  fireEvent.click(await screen.findByRole('button', { name: 'View instructions' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Show actual prompt additions in chat' }));
  await waitFor(() => expect(settingsSet).toHaveBeenCalledWith('ai.showPromptAdditions', true));
  expect(invoke.mock.calls.some(([channel]) => channel === 'mcp-config:set-claude-instructions')).toBe(false);
});

it('reads the current prompt on reopen and waits for a tracker change to persist before refreshing', async () => {
  const invoke = mockSettings();
  render(<ToolsMcpPanel workspacePath="/project" />);
  fireEvent.click(await screen.findByRole('button', { name: 'View instructions' }));
  await screen.findByRole('button', { name: 'Edit' });
  fireEvent.click(screen.getByRole('button', { name: 'Hide instructions' }));
  const current = { defaultText: 'Current workspace default', preference: { enabled: true } };
  invoke.mockResolvedValueOnce(current);
  fireEvent.click(screen.getByRole('button', { name: 'View instructions' }));
  await screen.findByText(current.defaultText);
  let finishWrite!: () => void;
  invoke.mockImplementationOnce(() => new Promise(resolve => { finishWrite = () => resolve(current); }));
  invoke.mockResolvedValueOnce({ ...current, defaultText: 'Default without tracker instructions' });
  const toggle = within(screen.getByTestId('tool-group-nimbalyst-trackers')).getByRole<HTMLInputElement>('checkbox');
  fireEvent.click(toggle);
  expect(toggle.disabled).toBe(true);
  expect(invoke.mock.calls.at(-1)).toEqual(['workspace:update-state', '/project', { trackersEnabled: false }]);
  await act(async () => finishWrite());
  await screen.findByText('Default without tracker instructions');
  expect(toggle.checked).toBe(false);
});
