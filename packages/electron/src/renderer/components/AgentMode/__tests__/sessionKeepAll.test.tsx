import React from 'react';
import { createStore, Provider } from 'jotai';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { sessionChildrenAtom } from '../../../store/atoms/sessions';
import { setSessionPendingReviewFilesAtom } from '../../../store/atoms/sessionFiles';
import { PendingReviewBanner } from '../../AIChat/PendingReviewBanner';
import { FilesEditedSidebar } from '../FilesEditedSidebar';

const notifications = vi.hoisted(() => ({ showWarning: vi.fn(), showError: vi.fn() }));
vi.mock('../../../services/ErrorNotificationService', () => ({ errorNotificationService: notifications }));
vi.mock('../../../store/listeners/fileStateListeners', () => ({
  loadInitialSessionFileState: vi.fn(), registerWorktreePath: vi.fn(), registerSessionWorkspace: vi.fn(),
}));
vi.mock('@nimbalyst/runtime/ui/AgentTranscript/components/FileEditsSidebar', () => ({ FileEditsSidebar: () => null }));
vi.mock('../ShellTrackingNotice', () => ({ ShellTrackingNotice: () => null }));
vi.mock('../FilesScopeDropdown', () => ({ FilesScopeDropdown: () => null }));
vi.mock('../GitOperationsPanel', () => ({ GitOperationsPanel: () => null }));
vi.mock('../TaskListPanel', () => ({ TaskListPanel: () => null }));
vi.mock('../TodoPanel', () => ({ TodoPanel: () => null }));
vi.mock('../TeammatePanel', () => ({ TeammatePanel: () => null }));
vi.mock('../TrackerPanel', () => ({ TrackerPanel: () => null }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each(['banner', 'sidebar'])('%s sends its pending scope and leaves skipped drafts visible', async surface => {
  const store = createStore();
  store.set(sessionChildrenAtom('parent'), ['child']);
  store.set(setSessionPendingReviewFilesAtom, { sessionId: 'child', pendingFiles: ['/worktree/draft.md'] });
  const clearPendingForSession = vi.fn(async (_path: string, id: string) => ({
    count: 0, clearedFiles: [], skippedFiles: id === 'child' ? ['/worktree/draft.md'] : [],
  }));
  vi.stubGlobal('electronAPI', { history: { clearPendingForSession } });
  render(<Provider store={store}>
    {surface === 'banner' ? <PendingReviewBanner workspacePath="/worktree" sessionId="child" />
      : <FilesEditedSidebar workstreamId="parent" activeSessionId="child" workspacePath="/primary"
          worktreePath="/worktree" worktreeId="test" onFileClick={vi.fn()} />}
  </Provider>);
  fireEvent.click(screen.getByTitle('Accept all pending AI changes'));
  await waitFor(() => expect(notifications.showWarning).toHaveBeenCalledTimes(1));
  expect(clearPendingForSession.mock.calls).toEqual(surface === 'banner'
    ? [['/worktree', 'child']] : [['/worktree', 'parent'], ['/worktree', 'child']]);
  expect((screen.getByTitle('Accept all pending AI changes') as HTMLButtonElement).disabled).toBe(false);
});
