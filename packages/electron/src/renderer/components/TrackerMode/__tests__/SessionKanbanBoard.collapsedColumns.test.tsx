// @vitest-environment jsdom
import React from 'react';
import { Provider } from 'jotai';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import { SessionKanbanBoard } from '../SessionKanbanBoard';
import { initAgentModeLayout, pruneAgentModeWorkspaceState } from '../../../store/atoms/agentMode';
import { sessionRegistryAtom, type SessionMeta } from '../../../store/atoms/sessions';

const states: Record<string, any> = {};

beforeEach(async () => {
  vi.useFakeTimers();
  for (const key of Object.keys(states)) delete states[key];
  window.electronAPI = {
    invoke: vi.fn(async (channel: string, path: string, updates?: any) => {
      if (channel === 'workspace:get-state') return states[path];
      if (channel === 'workspace:update-state') states[path] = JSON.parse(JSON.stringify(updates));
      return { success: true };
    }),
  } as any;
  const session = { id: 's1', title: 's1', provider: 'claude-code', phase: 'planning', childCount: 0, updatedAt: 1, createdAt: 1 };
  store.set(sessionRegistryAtom, new Map([['s1', session as SessionMeta]]));
  await initAgentModeLayout('/project');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const openBoard = () => render(<Provider store={store}><SessionKanbanBoard /></Provider>);
const collapseButtons = () => document.querySelectorAll('[title="Collapse column"]').length;

it('keeps a column collapsed after leaving the board and after a restart, per workspace (#1855)', async () => {
  let board = openBoard();
  const allExpanded = collapseButtons();
  fireEvent.click(document.querySelector('[data-phase="backlog"] [title="Collapse column"]')!);
  expect(collapseButtons()).toBe(allExpanded - 1);

  board.unmount();
  board = openBoard();
  expect(document.querySelector('[data-phase="backlog"] [title="Collapse column"]')).toBeNull();
  expect(collapseButtons()).toBe(allExpanded - 1);
  board.unmount();

  await vi.runAllTimersAsync();
  pruneAgentModeWorkspaceState('/project');

  await initAgentModeLayout('/other');
  board = openBoard();
  expect(collapseButtons()).toBe(allExpanded);
  board.unmount();

  await initAgentModeLayout('/project');
  openBoard();
  expect(collapseButtons()).toBe(allExpanded - 1);

  fireEvent.click(document.querySelector('[data-phase="backlog"]')!);
  expect(collapseButtons()).toBe(allExpanded);
});

const collapseBacklog = () => fireEvent.click(document.querySelector('[data-phase="backlog"] [title="Collapse column"]')!);

it('keeps a toggle when the workspace is switched away and back before any timer runs', async () => {
  openBoard();
  const allExpanded = collapseButtons();
  collapseBacklog();
  cleanup();

  await initAgentModeLayout('/other');
  await initAgentModeLayout('/project');
  openBoard();
  expect(collapseButtons()).toBe(allExpanded - 1);
});

it('saves a toggle at once, so a reload cannot drop it', () => {
  openBoard();
  collapseBacklog();
  expect(states['/project'].agenticCodingWindowState.sessionHistoryLayout.collapsedKanbanColumns).toEqual(['backlog']);
});
