// @vitest-environment jsdom

import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider as JotaiProvider } from 'jotai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { store } from '../../../store';
import type { AgentReadinessSnapshot } from '../../../../shared/agentReadiness';
import { ActionPromptsDropdown } from '../ActionPromptsDropdown';

vi.mock('../../../analytics/track', () => ({ track: vi.fn() }));

const agent = (id: string, label: string) => ({ id, label, installed: true, signedIn: true, enabled: true, detail: '', settled: true });
const readiness = {
  agents: [agent('claude-code', 'Claude Agent'), agent('openai-codex', 'OpenAI Codex')],
  settled: true,
  updatedAt: 1,
} as AgentReadinessSnapshot;

beforeEach(() => {
  (window as any).electronAPI = {
    on: () => () => {},
    invoke: vi.fn(async (channel: string) => {
      if (channel === 'agent-readiness:get') return readiness;
      if (channel === 'action-prompts:list') {
        return { actions: [], diagnostics: [], filePath: '/p/nimbalyst-local/ai-actions.md', fileExists: false };
      }
      return undefined;
    }),
  };
});

afterEach(() => {
  cleanup();
  delete (window as any).electronAPI;
});

async function openMenu(props: { sessionHasMessages: boolean; onLaunchNewSession: (action: any) => void }) {
  render(
    <JotaiProvider store={store as any}>
      <ActionPromptsDropdown
        workspacePath="/p"
        onInsert={vi.fn()}
        sessionProvider="claude-code"
        {...props}
      />
    </JotaiProvider>,
  );
  // Let the readiness and action-list requests land.
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
  fireEvent.click(screen.getByTestId('action-prompts-dropdown'));
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

it('lists a review on the other agent with no actions file, and launches it in the background', async () => {
  const onLaunchNewSession = vi.fn();
  await openMenu({ sessionHasMessages: true, onLaunchNewSession });

  screen.getByTestId('action-prompts-builtin-header');
  // The session's own agent is not offered as its reviewer.
  expect(screen.queryByText('Review with Claude Agent')).toBeNull();
  fireEvent.click(screen.getByText('Review with OpenAI Codex'));

  expect(onLaunchNewSession).toHaveBeenCalledTimes(1);
  const launched = onLaunchNewSession.mock.calls[0][0];
  expect(launched.config).toMatchObject({ launch: 'new-session', foreground: false, autoSubmit: true });
  expect(launched.config.model).toMatch(/^openai-codex:/);
  expect(launched.body).toContain('originating session');
});

it('lists no review for a session that has no messages yet', async () => {
  await openMenu({ sessionHasMessages: false, onLaunchNewSession: vi.fn() });

  expect(screen.queryByTestId('action-prompts-builtin-header')).toBeNull();
  expect(screen.queryByText('Review with OpenAI Codex')).toBeNull();
  expect(screen.queryByTestId('action-prompts-builtin-toggle')).toBeNull();
});
