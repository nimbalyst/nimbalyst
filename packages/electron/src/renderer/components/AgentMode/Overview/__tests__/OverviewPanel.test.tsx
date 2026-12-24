import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { Provider } from 'jotai';
import { store } from '@nimbalyst/runtime/store';

vi.mock('../../../TabContent/TabContent', () => ({
  TabContent: ({ onDirtyChange }: { onDirtyChange: (value: boolean) => void }) => (
    <input aria-label="draft" onInput={() => onDirtyChange(true)} />
  ),
}));

import { OverviewPanel } from '../OverviewPanel';
import { useProgressActivation } from '../useOverviewAutoSelect';
import { runSheetLookupAtom } from '../../../../store/atoms/runSheet';
import { sessionRegistryAtom } from '../../../../store/atoms/sessions';
import {
  initWorkstreamState,
  overviewPanelAvailableAtom,
  workstreamRightPanelModeAtom,
  workstreamStateAtom,
  workstreamStatesLoadedAtom,
} from '../../../../store/atoms/workstreamState';
const WS = '/ws';
const SHEET = '/ws/nimbalyst-local/orchestration/coord.md';


beforeEach(() => {
  (window as any).electronAPI = { invoke: vi.fn(async () => null), on: () => () => {} };
});

describe('switching sessions and activation', () => {
  const resolveWith = (resolve: (sessionId: string) => unknown) => {
    (window as any).electronAPI.invoke.mockImplementation(async (channel: string, request: any) => {
      if (channel === 'run-sheet:resolve') return resolve(request.sessionId);
      if (channel === 'workspace:get-state') return {};
      return null;
    });
  };
  const meta = (id: string, createdBySessionId?: string) => [id, { id, sessionType: 'session', createdBySessionId } as any] as const;

  it('hides the old editor during discovery and retains the draft for a moved sibling', async () => {
    const panel = (id: string, filePath?: string) => (
      <Provider store={store}>
        <OverviewPanel workspacePath={WS} sessionId={id} visible lookup={filePath
          ? { status: 'found', filePath, coordinatorSessionId: 'coord' } : { status: 'pending' }} />
      </Provider>
    );
    const view = render(panel('kid-a', SHEET));
    const draft = await screen.findByLabelText('draft');
    fireEvent.change(draft, { target: { value: 'unsubmitted' } });
    view.rerender(panel('moved'));
    expect(draft.closest('[hidden]')).not.toBeNull();
    view.rerender(panel('moved', SHEET));
    expect(screen.getByDisplayValue('unsubmitted')).toBe(draft);
    view.rerender(panel('stranger', '/ws/nimbalyst-local/orchestration/other.md'));
    await waitFor(() => expect(screen.queryByDisplayValue('unsubmitted')).toBeNull());
  });

  it('keeps a dirty sheet attached on a failed flush until the user discards it', async () => {
    const panel = (found: boolean) => <OverviewPanel workspacePath={WS} sessionId="session" visible
      lookup={found ? { status: 'found', filePath: SHEET, coordinatorSessionId: 'coord' } : { status: 'none' }} />;
    const view = render(panel(true));
    const draft = await screen.findByLabelText('draft');
    fireEvent.input(draft, { target: { value: 'do not drop' } });
    view.rerender(panel(false));
    fireEvent.click(await screen.findByText('Keep draft'));
    expect(draft.isConnected).toBe(true);
    view.rerender(panel(true));
    expect(screen.getByDisplayValue('do not drop')).toBe(draft);
    view.rerender(panel(false));
    fireEvent.click(await screen.findByText('Discard draft'));
    await waitFor(() => expect(draft.isConnected).toBe(false));
  });

  it('selects Progress for the first confirmed sheet, and only a confirmed absence falls back to Changes', async () => {
    store.set(sessionRegistryAtom, new Map([meta('w-first'), meta('w-gone'), meta('w-stale')]));
    initWorkstreamState(WS);
    store.set(workstreamStatesLoadedAtom, true);
    store.set(overviewPanelAvailableAtom, true);
    const activate = (id: string) => renderHook(() => useProgressActivation(id, WS, true), {
      wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
    });

    resolveWith((id) => id === 'w-first'
      ? { filePath: SHEET, coordinatorSessionId: 'w-first', candidatePaths: [SHEET] }
      : id === 'w-gone' ? { filePath: null, candidatePaths: [] } : new Promise(() => {}));
    activate('w-first');
    await waitFor(() => expect(store.get(workstreamRightPanelModeAtom('w-first'))).toBe('overview'));
    expect(store.get(workstreamStateAtom('w-first')).overviewAutoSelected).toBe(true);

    store.set(workstreamStateAtom('w-gone'), { rightPanelMode: 'overview', overviewAutoSelected: true });
    activate('w-gone');
    await waitFor(() => expect(store.get(workstreamRightPanelModeAtom('w-gone'))).toBe('edited-files'));

    // A result kept from an earlier look, still resolving: nothing changes.
    store.set(workstreamStateAtom('w-stale'), { rightPanelMode: 'overview', overviewAutoSelected: true });
    store.set(runSheetLookupAtom({ workspacePath: WS, sessionId: 'w-stale' }), { status: 'none', stale: true });
    activate('w-stale');
    await act(async () => { await Promise.resolve(); });
    expect(store.get(workstreamRightPanelModeAtom('w-stale'))).toBe('overview');
  });
});
