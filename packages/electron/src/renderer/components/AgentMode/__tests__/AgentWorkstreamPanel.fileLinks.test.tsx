import React, { forwardRef, useImperativeHandle } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import { agentFilePlacementAtom } from '../../../store/atoms/agentFilePlacement';
import { initWorkstreamState, workstreamStateAtom } from '../../../store/atoms/workstreamState';
import { AgentWorkstreamPanel } from '../AgentWorkstreamPanel';

const { opened } = vi.hoisted(() => ({ opened: vi.fn() }));

// The two ends of a file link click: the transcript that reports it, and the editor tabs that open it.
vi.mock('../../UnifiedAI/SessionTranscript', () => ({
  SessionTranscript: ({ onFileClick }: { onFileClick?: (path: string, location?: object) => void }) => (
    <>
      <button onClick={() => onFileClick?.('/project/notes.md', { line: 188 })}>line link</button>
      <button onClick={() => onFileClick?.('/project/notes.md', { anchor: 'install' })}>heading link</button>
    </>
  ),
}));
vi.mock('../WorkstreamEditorTabs', () => ({
  WorkstreamEditorTabs: forwardRef((_props, ref) => {
    useImperativeHandle(ref, () => ({
      openFile: (path: string, location?: object) => {
        const area = document.querySelector<HTMLElement>('.agent-workstream-editor-area');
        opened(path, location, area?.style.display);
      },
      getActiveFilePath: () => null,
      getActiveTab: () => null,
    }));
    return null;
  }),
}));
vi.mock('../FilesEditedSidebar', () => ({ FilesEditedSidebar: () => null }));
vi.mock('../AgentReviewPanel', () => ({ AgentReviewPanel: () => null }));
vi.mock('../Overview/OverviewPanel', () => ({ OverviewPanel: () => null }));
vi.mock('../../ChatSidebar/ChatSidebar', () => ({ ChatSidebar: () => null }));
vi.mock('../../AgenticCoding/McpSessionStatusChip', () => ({ ActiveSessionMcpStatusChip: () => null }));
vi.mock('../../../utils/agentEditedPage', () => ({ openFileAsWikiPage: async () => false }));
vi.mock('../../../utils/workspaceFileOperations', () => ({ confirmFileOpensInEditor: async () => true }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ['above', 'transcript'],
  ['above', 'split'],
  ['right', 'transcript'],
  ['right', 'split'], // the right panel shows another pane, so the editor is hidden here too
] as const)('passes the link location to a visible editor (files %s, %s layout)', async (placement, layoutMode) => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('electronAPI', { invoke: vi.fn(async () => null), on: vi.fn(() => () => {}) });
  initWorkstreamState('/project');
  const id = `file-link-${placement}-${layoutMode}`;
  store.set(agentFilePlacementAtom, placement);
  store.set(workstreamStateAtom(id), { layoutMode, activeChildId: id, rightPanelMode: 'edited-files' });
  render(
    <Provider store={store}>
      <AgentWorkstreamPanel workspacePath="/project" workstreamId={id} workstreamType="session" isActive />
    </Provider>,
  );

  await act(async () => { fireEvent.click(screen.getByText('line link')); });
  await act(async () => { fireEvent.click(screen.getByText('heading link')); });

  // The editor area must be on screen by then: a reveal inside `display: none` scrolls nothing.
  expect(opened.mock.calls).toEqual([
    ['/project/notes.md', { line: 188 }, 'flex'],
    ['/project/notes.md', { anchor: 'install' }, 'flex'],
  ]);
});
