// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import type { CliAgentId } from '@nimbalyst/runtime/ai/server/customCliPath';
import { activeWorkspacePathAtom } from '../../../store/atoms/openProjects';
import { InstallAgentDialog, type InstallAgentDialogData } from '../InstallAgentDialog';

afterEach(cleanup);

/** `installed` are the paths where a CLI runs; the first one is found automatically. */
function setup(agentId: CliAgentId, { installed = [], replies = {}, project = '/proj', data }: {
  installed?: string[];
  replies?: Record<string, () => unknown>;
  project?: string | null;
  data?: Partial<InstallAgentDialogData>;
} = {}) {
  const invoke = vi.fn(async (channel: string, _agent?: unknown, path?: string) => {
    if (channel !== 'cli:checkInstallation') return replies[channel]?.();
    const found = path ? installed.find((candidate) => candidate === path) : installed[0];
    return found ? { installed: true, version: '1.2.3', path: found } : { installed: false };
  });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { invoke } });
  const store = createStore();
  store.set(activeWorkspacePathAtom, project);
  const onClose = vi.fn();
  const onChoose = vi.fn();
  const view = render(<Provider store={store}><InstallAgentDialog onClose={onClose} data={{ agentId, onChoose, ...data }} /></Provider>);
  return { invoke, onClose, onChoose, view };
}

it('installs with npm, and points an agent that has a built-in version at the CLI', async () => {
  const { onClose, onChoose } = setup('openai-codex', { replies: { 'cli:install': () => ({ installed: true, path: '/npm/codex' }) } });
  fireEvent.click(screen.getByLabelText(/Codex CLI/));
  fireEvent.click(screen.getByText('Install'));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(onChoose).toHaveBeenCalledWith('/npm/codex');
});

it('uses a CLI that is already installed without a custom path when the agent finds it itself', async () => {
  const { invoke, onChoose } = setup('opencode', { installed: ['/usr/bin/opencode'] });
  fireEvent.click(await screen.findByText('Use'));
  await waitFor(() => expect(onChoose).toHaveBeenCalledWith(''));
  expect(invoke).not.toHaveBeenCalledWith('cli:install', expect.anything());
});

it('stays open with the reason when npm fails', async () => {
  const { onClose, onChoose } = setup('opencode', { replies: { 'cli:install': () => { throw new Error('EACCES'); } } });
  fireEvent.click(screen.getByText('Install'));
  await screen.findByText('EACCES');
  expect(onClose).not.toHaveBeenCalled();
  expect(onChoose).not.toHaveBeenCalled();
});

it('changes no setting when it is closed while npm is running', async () => {
  let finish = (_status: unknown) => {};
  const { onChoose, view } = setup('openai-codex', { replies: { 'cli:install': () => new Promise((resolve) => { finish = resolve; }) } });
  fireEvent.click(screen.getByLabelText(/Codex CLI/));
  fireEvent.click(screen.getByText('Install'));
  await screen.findByText('Working...');
  view.unmount();
  finish({ installed: true, path: '/npm/codex' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(onChoose).not.toHaveBeenCalled();
});

it('opens a terminal for a vendor script and gets out of its way', async () => {
  const { invoke, onClose } = setup('cursor-agent', { replies: { 'terminal:create-with-pending-command': () => ({ success: true, terminalId: 't1' }) } });
  fireEvent.click(screen.getByText('Install in terminal'));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(invoke).toHaveBeenCalledWith('terminal:create-with-pending-command', {
    workspacePath: '/proj', command: 'curl -fsSL https://cursor.com/install | bash', title: 'Install Cursor CLI',
  });
});

it('says that the command is on the clipboard when no project is open', async () => {
  const { onClose } = setup('cursor-agent', { project: null, replies: { 'terminal:create-with-pending-command': () => ({ success: true, copiedToClipboard: true }) } });
  fireEvent.click(screen.getByText('Install in terminal'));
  await screen.findByText(/copied to the clipboard/);
  expect(onClose).not.toHaveBeenCalled();
});

it('accepts another executable only when it runs', async () => {
  const { onChoose } = setup('grok-build', { installed: ['/usr/bin/grok', '/opt/grok'] });
  const field = screen.getByLabelText('Path to the executable');
  fireEvent.focus(field);
  fireEvent.change(field, { target: { value: '/wrong' } });
  fireEvent.click(screen.getByText('Use'));
  await screen.findByText('No working CLI at this path.');
  fireEvent.change(field, { target: { value: ' /opt/grok ' } });
  fireEvent.click(screen.getByText('Use'));
  await waitFor(() => expect(onChoose).toHaveBeenCalledWith('/opt/grok'));
});

const selected = () => (screen.getAllByRole('radio') as HTMLInputElement[]).find((radio) => radio.checked)?.closest('label')?.textContent;

it('starts with what is in use, and switches back to the built-in agent by clearing the path', async () => {
  const { onChoose } = setup('claude-code', { installed: ['/usr/bin/claude'], data: { customPath: '/usr/bin/claude' } });
  await waitFor(() => expect(selected()).toMatch(/^Claude Code CLI/));
  fireEvent.click(screen.getByLabelText(/Built-in agent/));
  fireEvent.click(screen.getByText('Use'));
  await waitFor(() => expect(onChoose).toHaveBeenCalledWith(''));
});

it('starts with the custom path when that is in use', async () => {
  setup('opencode', { installed: ['/usr/bin/opencode'], data: { customPath: '/opt/mine' } });
  await screen.findByText(/found/);
  expect(selected()).toMatch(/^Another executable/);
  expect((screen.getByLabelText('Path to the executable') as HTMLInputElement).value).toBe('/opt/mine');
});

it('offers a project the choice of all projects instead of the built-in agent', async () => {
  setup('claude-code', { data: { customPath: '', inheritedPath: '/opt/all' } });
  expect(selected()).toMatch(/^Same as all projects.*\/opt\/all/);
  expect(screen.queryByText('Built-in agent')).toBeNull();
});
