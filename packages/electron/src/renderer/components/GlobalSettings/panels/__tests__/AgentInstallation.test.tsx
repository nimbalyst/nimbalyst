import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import type { CliAgentId } from '@nimbalyst/runtime/ai/server/customCliPath';
import type { AgentReadiness } from '../../../../../shared/agentReadiness';
import { dialogRef } from '../../../../contexts/DialogContext';
import { agentReadinessSnapshotAtom } from '../../../../store/atoms/agentReadiness';
import { AgentInstallation } from '../agentCli/AgentInstallation';
import { AgentPanel } from '../agentCli/AgentPanel';
import { ClaudeCodePanel } from '../ClaudeCodePanel';
import { OpenAICodexPanel } from '../OpenAICodexPanel';

afterEach(cleanup);

function Page({ agentId, startEnabled, startPath, inheritedPath }: { agentId: CliAgentId; startEnabled: boolean; startPath: string; inheritedPath?: string }) {
  const [enabled, setEnabled] = React.useState(startEnabled);
  const customPath = React.useState(startPath);
  return (
    <AgentPanel agentId={agentId} enabled={enabled} onToggle={setEnabled}>
      <AgentInstallation agentId={agentId} customPath={customPath} inheritedPath={inheritedPath} />
    </AgentPanel>
  );
}

/** `installed.auto` is the CLI that is found without a path. */
function setup(agentId: CliAgentId, installed: Record<string, string>, { enabled = true, path = '', inheritedPath, builtInInstalled = true }: {
  enabled?: boolean; path?: string; inheritedPath?: string; builtInInstalled?: boolean;
} = {}) {
  const invoke = vi.fn(async (channel: string, _agent?: unknown, candidate?: unknown): Promise<unknown> => {
    if (channel !== 'cli:checkInstallation') return undefined;
    const found = candidate ? Object.values(installed).find((each) => each === candidate) : installed.auto;
    return found ? { installed: true, version: '1.2.3', path: found } : { installed: false };
  });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { invoke } });
  const store = createStore();
  store.set(agentReadinessSnapshotAtom, { agents: [{ id: agentId, installed: builtInInstalled } as AgentReadiness], settled: true, updatedAt: 0 });
  const open = vi.fn();
  dialogRef.current = { open } as never;
  render(<Provider store={store}><Page agentId={agentId} startEnabled={enabled} startPath={path} inheritedPath={inheritedPath} /></Provider>);
  return { invoke, open };
}

it('shows what runs the agent, and takes over what the dialog chose', async () => {
  const { open } = setup('openai-codex', { auto: '/usr/bin/codex' });
  await screen.findByText('Built-in agent');
  fireEvent.click(screen.getByText('Change...'));
  const { onChoose, ...data } = open.mock.calls[0][1];
  expect(data).toMatchObject({ agentId: 'openai-codex', customPath: '', builtIn: true });

  act(() => onChoose('/usr/bin/codex'));
  await screen.findByText('Codex CLI (1.2.3)');
  screen.getByText('/usr/bin/codex');
});

it('offers to install a built-in agent that is missing', async () => {
  setup('openai-codex', {}, { builtInInstalled: false });
  await screen.findByText('Built-in agent: not installed');
  screen.getByText('Install...');
});

it('says when nothing runs at the custom path', async () => {
  setup('opencode', { auto: '/usr/bin/opencode' }, { path: '/wrong' });
  await screen.findByText('OpenCode CLI: nothing runs at this path');
  screen.getByText('/wrong');
});

it('looks again when the dialog chose the CLI that is found without a path', async () => {
  const installed: Record<string, string> = {};
  const { open } = setup('opencode', installed);
  await screen.findByText('OpenCode CLI: not installed');
  fireEvent.click(screen.getByText('Install...'));
  installed.auto = '/usr/bin/opencode';
  act(() => open.mock.calls[0][1].onChoose(''));
  await screen.findByText('/usr/bin/opencode');
});

it('uses the path of all projects while the project has none', async () => {
  const { open } = setup('claude-code', { all: '/opt/all', own: '/opt/own' }, { inheritedPath: '/opt/all' });
  await screen.findByText('/opt/all');
  screen.getByText('Same as all projects.');
  fireEvent.click(screen.getByText('Change...'));
  act(() => open.mock.calls[0][1].onChoose('/opt/own'));
  await screen.findByText('/opt/own');
  screen.getByText('Set for this project only.');
});

it('notices a CLI that was installed outside the app when the window gets focus', async () => {
  const installed: Record<string, string> = {};
  setup('copilot-cli', installed);
  await screen.findByText(/not installed/);
  installed.auto = '/usr/bin/found';
  act(() => { window.dispatchEvent(new Event('focus')); });
  await screen.findByText('/usr/bin/found');
});

it('neither shows nor looks for the CLI until the agent is enabled', async () => {
  const { invoke } = setup('opencode', { auto: '/usr/bin/found' }, { enabled: false });
  expect(screen.queryByText('Installation')).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('checkbox'));
  await waitFor(() => screen.getByText('/usr/bin/found'));
});

it.each([
  ['claude-code', 'claude-code:check-login', ClaudeCodePanel],
  ['openai-codex', 'openai-codex:check-login', OpenAICodexPanel],
] as const)('shows the settings of %s and checks its sign-in only once it is installed', async (agentId, channel, Panel) => {
  const invoke = vi.fn(async (called: string) => (called === channel ? { isLoggedIn: false, error: 'Check failed' } : undefined));
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { invoke } });
  const store = createStore();
  const show = (installed: boolean) => store.set(agentReadinessSnapshotAtom, { agents: [{ id: agentId, installed } as AgentReadiness], settled: true, updatedAt: 0 });
  show(false);
  const props = { config: { enabled: true }, cli: { config: {} }, apiKeys: {}, availableModels: [] } as unknown as React.ComponentProps<typeof ClaudeCodePanel> & React.ComponentProps<typeof OpenAICodexPanel>;
  render(<Provider store={store}><Panel {...props} /></Provider>);
  await screen.findByText('Built-in agent: not installed');
  expect(invoke).not.toHaveBeenCalledWith(channel);
  expect(screen.queryByText('Available models')).toBeNull();
  act(() => show(true));
  await screen.findByText('Check failed');
  screen.getByText('Available models');
});

it('shows one model list on the Claude page: that of Claude Agent while it is on, else that of the Claude Code CLI', async () => {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { invoke: vi.fn(async () => undefined) } });
  const model = (id: string) => [{ id, name: id, provider: id }];
  const page = (enabled: boolean) => {
    const props = {
      config: { enabled }, availableModels: model('agent-model'), apiKeys: {},
      cli: { config: { enabled: true }, availableModels: model('cli-model') },
    } as unknown as React.ComponentProps<typeof ClaudeCodePanel>;
    return <Provider store={createStore()}><ClaudeCodePanel {...props} /></Provider>;
  };
  const view = render(page(true));
  await screen.findByText('agent-model');
  expect(screen.queryByText('cli-model')).toBeNull();
  view.rerender(page(false));
  await screen.findByText('cli-model');
  expect(screen.queryByText('agent-model')).toBeNull();
});
