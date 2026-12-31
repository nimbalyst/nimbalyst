// @vitest-environment jsdom
/**
 * Moving between tracker items with the chat panel open. The panel stays
 * mounted, so this runs the real ChatSidebar: its one-time session pick is what
 * left the next item on "Failed to load chat session" (#2346).
 */
import { Provider } from 'jotai';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import { sessionRegistryAtom, type SessionMeta } from '../../../store/atoms/sessions';
import { setTrackerModeLayoutAtom, trackerModeLayoutAtom } from '../../../store/atoms/trackers';
import { TrackerItemChatPanel } from '../TrackerItemChatPanel';

vi.mock('../../UnifiedAI/SessionTranscript', () => ({
  SessionTranscript: ({ sessionId }: { sessionId: string }) => (
    <div data-testid="session-transcript" data-session-id={sessionId} />
  ),
}));

vi.mock('../../AIChat/SessionDropdown', () => ({
  SessionDropdown: ({ onSessionSelect }: { onSessionSelect: (id: string) => void }) => (
    <button type="button" onClick={() => onSessionSelect('older')}>Pick older session</button>
  ),
}));

vi.mock('../../../store', async () => {
  const { atom } = await import('jotai');
  return {
    sessionListChatAtom: atom([]),
    refreshSessionListAtom: atom(null, () => {}),
    initSessionList: vi.fn(),
  };
});

const SESSIONS = ['recent', 'older', 'linked'];

function panel(itemId: string) {
  return (
    <Provider store={store}>
      <TrackerItemChatPanel itemId={itemId} workspacePath="/ws" isActive />
    </Provider>
  );
}

const shownSession = () => screen.queryByTestId('session-transcript')?.getAttribute('data-session-id');
const pairings = () => store.get(trackerModeLayoutAtom).documentChatSessions;

describe('TrackerItemChatPanel item switching', () => {
  let releaseSessionList: () => void;

  beforeEach(() => {
    const listed = new Promise<void>((resolve) => { releaseSessionList = resolve; });
    (window as any).electronAPI = {
      invoke: vi.fn(async (channel: string) => {
        if (channel !== 'sessions:list') return { success: true };
        await listed;
        return { success: true, sessions: SESSIONS.map((id) => ({ id, worktreeId: null, childCount: 0 })) };
      }),
    };
    store.set(sessionRegistryAtom, new Map(SESSIONS.map((id) => [id, { id, title: id } as SessionMeta])));
    store.set(setTrackerModeLayoutAtom, { documentChatSessions: {} });
  });

  afterEach(cleanup);

  /** Let the sidebar's first session pick run to the end. */
  async function finishInitialPick() {
    releaseSessionList();
    await waitFor(() => expect(window.electronAPI.invoke).toHaveBeenCalledWith('sessions:list', '/ws', expect.anything()));
    await waitFor(() => expect(document.querySelector('.chat-sidebar-loading')).toBeNull());
  }

  it('stays on the current session for an item with none of its own, without pairing them', async () => {
    const view = render(panel('item-a'));
    await finishInitialPick();
    expect(shownSession()).toBe('recent');

    view.rerender(panel('item-b'));
    view.rerender(panel('item-c'));

    expect(shownSession()).toBe('recent');
    expect(pairings()).toEqual({ 'item-a': 'recent' });
  });

  it('shows a session when the item changes before the first one is picked', async () => {
    const view = render(panel('item-a'));
    view.rerender(panel('item-b'));
    await finishInitialPick();

    expect(shownSession()).toBe('recent');
  });

  it('shows each item its own session and pairs a new choice only with the item on screen', async () => {
    store.set(setTrackerModeLayoutAtom, { documentChatSessions: { 'item-a': 'linked' } });
    const view = render(panel('item-a'));
    await finishInitialPick();

    view.rerender(panel('item-b'));
    act(() => screen.getByText('Pick older session').click());
    expect(shownSession()).toBe('older');

    view.rerender(panel('item-a'));
    expect(shownSession()).toBe('linked');
    view.rerender(panel('item-b'));
    expect(shownSession()).toBe('older');
    expect(pairings()).toEqual({ 'item-a': 'linked', 'item-b': 'older' });
  });

  it('keeps the session opened from an item instead of replacing it with the most recent one', async () => {
    store.set(setTrackerModeLayoutAtom, { documentChatSessions: { 'item-a': 'linked' } });
    render(panel('item-a'));
    await finishInitialPick();

    expect(shownSession()).toBe('linked');
    expect(pairings()).toEqual({ 'item-a': 'linked' });
  });

  it('does not let a late first pick replace the next item\'s own session', async () => {
    store.set(setTrackerModeLayoutAtom, { documentChatSessions: { 'item-b': 'linked' } });
    const view = render(panel('item-a'));
    view.rerender(panel('item-b'));
    await finishInitialPick();

    expect(shownSession()).toBe('linked');
    expect(pairings()).toEqual({ 'item-b': 'linked' });
  });
});
