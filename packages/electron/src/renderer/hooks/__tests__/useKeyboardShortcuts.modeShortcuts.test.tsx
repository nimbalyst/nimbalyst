// @vitest-environment jsdom
/**
 * The mode shortcuts double as pane toggles: pressing a mode's own chord while
 * that mode is already active collapses/expands its left pane instead of
 * re-selecting the mode. Cmd+T was the odd one out until it joined Cmd+E and
 * Cmd+K, and nothing on screen distinguishes "switched again" from "toggled".
 */
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { store } from '@nimbalyst/runtime/store';
import { isShortcutClaimedByTarget, useKeyboardShortcuts } from '../useKeyboardShortcuts';
import { viewModeAtom } from '../../store/atoms/agentMode';
import { activeWorkspacePathAtom, multiProjectModeAtom, openProjectsAtom } from '../../store/atoms/openProjects';
import { titleBarCreateMenusAtom } from '../../store/atoms/titleBarCreate';
import type { ContentMode } from '../../types/WindowModeTypes';
import { settingAtom } from '../../store/atoms/settingAtomFamily';

vi.mock('../../analytics/track', () => ({ track: vi.fn(), setTraits: vi.fn(), analyticsClient: { capture: vi.fn(), people: { set: vi.fn() } } }));

const setActiveMode = vi.fn();
const toggleActiveLeftPane = vi.fn();
const exitFullscreenPanel = vi.fn();

function Harness({ activeMode, isFullscreenPanelActive = false, orgModeAvailable = true }: {
  activeMode: ContentMode;
  isFullscreenPanelActive?: boolean;
  orgModeAvailable?: boolean;
}): React.ReactElement {
  useKeyboardShortcuts({
    activeMode,
    workspaceMode: true,
    setActiveMode,
    activeModeStateRef: { current: activeMode },
    editorModeRef: { current: null },
    toggleAgentCollapsed: vi.fn(),
    toggleActiveLeftPane,
    openHistoryForCurrentDocument: vi.fn(),
    isFullscreenPanelActive,
    exitFullscreenPanel,
    orgModeAvailable,
  });
  return <div />;
}

/** Dispatch the app modifier + key, matching the hook's platform detection. */
function pressAppModifier(key: string, extra: KeyboardEventInit = {}): void {
  const isMac = navigator.platform.startsWith('Mac');
  window.dispatchEvent(new KeyboardEvent('keydown', {
    key,
    metaKey: isMac,
    ctrlKey: !isMac,
    bubbles: true,
    ...extra,
  }));
}

beforeEach(() => {
  setActiveMode.mockReset();
  toggleActiveLeftPane.mockReset();
  exitFullscreenPanel.mockReset();
});

describe('Cmd+T', () => {
  it('switches into Tracker mode from another mode', () => {
    render(<Harness activeMode="files" />);
    pressAppModifier('t');

    expect(setActiveMode).toHaveBeenCalledWith('tracker');
    expect(toggleActiveLeftPane).not.toHaveBeenCalled();
  });

  it('toggles the left pane instead of re-switching when already in Tracker mode', () => {
    render(<Harness activeMode="tracker" />);
    pressAppModifier('t');

    expect(toggleActiveLeftPane).toHaveBeenCalledTimes(1);
    expect(setActiveMode).not.toHaveBeenCalled();
  });

  it('surfaces Tracker mode rather than toggling an unseen pane behind a fullscreen panel', () => {
    render(<Harness activeMode="tracker" isFullscreenPanelActive />);
    pressAppModifier('t');

    expect(exitFullscreenPanel).toHaveBeenCalledTimes(1);
    expect(setActiveMode).toHaveBeenCalledWith('tracker');
    expect(toggleActiveLeftPane).not.toHaveBeenCalled();
  });

  it('leaves Cmd+T to Quick Track while its popup is open', () => {
    const { getByRole } = render(
      <>
        <Harness activeMode="files" />
        <div className="tracker-quick-create-popup">
          <input aria-label="Quick Track title" />
        </div>
      </>,
    );
    const isMac = navigator.platform.startsWith('Mac');

    getByRole('textbox').dispatchEvent(new KeyboardEvent('keydown', {
      key: 't',
      metaKey: isMac,
      ctrlKey: !isMac,
      bubbles: true,
    }));

    expect(setActiveMode).not.toHaveBeenCalled();
    expect(toggleActiveLeftPane).not.toHaveBeenCalled();
  });
});

describe('Cmd+B', () => {
  // The hook listens in the capture phase, so a preventDefault here reaches
  // Lexical's own root handler as "already handled" and bold silently dies.
  it('leaves Cmd+B to the editor when focus is in a rich-text surface', () => {
    const { container } = render(
      <>
        <Harness activeMode="files" />
        <div contentEditable suppressContentEditableWarning><span>text</span></div>
      </>,
    );
    const isMac = navigator.platform.startsWith('Mac');
    const event = new KeyboardEvent('keydown', {
      key: 'b',
      metaKey: isMac,
      ctrlKey: !isMac,
      bubbles: true,
      cancelable: true,
    });
    container.querySelector('span')!.dispatchEvent(event);

    expect(toggleActiveLeftPane).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it('toggles the left pane outside a rich-text surface', () => {
    render(<Harness activeMode="files" />);
    pressAppModifier('b');

    expect(toggleActiveLeftPane).toHaveBeenCalledTimes(1);
  });
});

describe('shortcuts an editor claims', () => {
  // A focused surface can opt out of an app chord with
  // `data-claims-shortcuts="mod+k mod+b"` (the CSV grid: link and bold).
  function pressInside(key: string): KeyboardEvent {
    const isMac = navigator.platform.startsWith('Mac');
    const event = new KeyboardEvent('keydown', { key, metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true });
    document.querySelector('[data-testid="claimed-cell"]')!.dispatchEvent(event);
    return event;
  }

  it('matches the nearest claiming ancestor, one chord at a time', () => {
    const { container } = render(<div data-claims-shortcuts="mod+k"><span>cell</span></div>);
    const span = container.querySelector('span');
    expect(isShortcutClaimedByTarget(span, 'mod+k')).toBe(true);
    expect(isShortcutClaimedByTarget(span, 'mod+b')).toBe(false);
    expect(isShortcutClaimedByTarget(null, 'mod+k')).toBe(false);
  });

  it('leaves Cmd+K and Cmd+B to a claiming target', () => {
    render(
      <>
        <Harness activeMode="files" />
        <div data-claims-shortcuts="mod+k mod+b"><span data-testid="claimed-cell" /></div>
      </>,
    );
    expect(pressInside('k').defaultPrevented).toBe(false);
    expect(pressInside('b').defaultPrevented).toBe(false);
    expect(setActiveMode).not.toHaveBeenCalled();
    expect(toggleActiveLeftPane).not.toHaveBeenCalled();
  });

  it('still switches to Agent mode and toggles the pane everywhere else', () => {
    render(<Harness activeMode="files" />);
    pressAppModifier('k');
    pressAppModifier('b');
    expect(setActiveMode).toHaveBeenCalledWith('agent');
    expect(toggleActiveLeftPane).toHaveBeenCalledTimes(1);
  });
});

describe('Cmd+D inside a drawing (#1677)', () => {
  // The drawing editor duplicates the selection on Cmd+D; the capture-phase
  // Collab switch used to consume it before the canvas saw it.
  it('leaves Cmd+D to a surface that claims mod+d', () => {
    const { container } = render(
      <>
        <Harness activeMode="files" />
        <div data-claims-shortcuts="mod+d"><canvas /></div>
      </>,
    );
    const isMac = navigator.platform.startsWith('Mac');
    const event = new KeyboardEvent('keydown', { key: 'd', metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true });
    container.querySelector('canvas')!.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(setActiveMode).not.toHaveBeenCalled();
  });

  it('still switches to Collab mode everywhere else', () => {
    render(<Harness activeMode="files" />);
    pressAppModifier('d');
    expect(setActiveMode).toHaveBeenCalledWith('collab');
  });
});

describe('Cmd+Alt+M', () => {
  // Option rewrites the character on macOS (Option+M is "µ"), so the chord is
  // matched on `code` as well — a `key`-only match silently never fires.
  it('switches into Org mode when the project has an organization', () => {
    render(<Harness activeMode="files" />);
    pressAppModifier('µ', { altKey: true, code: 'KeyM' });

    expect(setActiveMode).toHaveBeenCalledWith('org');
  });

  it('does nothing when the project has no organization', () => {
    render(<Harness activeMode="files" orgModeAvailable={false} />);
    pressAppModifier('m', { altKey: true, code: 'KeyM' });

    expect(setActiveMode).not.toHaveBeenCalled();
  });
});

describe('Cmd+Alt+W', () => {
  // The chord is shown beside the title bar's "New Worktree" item and must do
  // what that item does: open the create dialog, where the base branch, name and
  // repositories are chosen -- not create a worktree with a generated name.
  const openDialog = vi.fn();
  const publishAgentMenu = (disabled = false) => store.set(titleBarCreateMenusAtom, {
    agent: {
      mode: 'agent',
      items: [{ id: 'worktree', label: 'New Worktree', icon: 'account_tree', onSelect: openDialog, disabled }],
    },
  });

  beforeEach(() => {
    openDialog.mockReset();
    store.set(titleBarCreateMenusAtom, {});
  });

  // Same Option-rewrite trap as Cmd+Alt+M: macOS reports Option+W as "∑", so
  // requiring `key === 'w'` alongside `altKey` made the chord unreachable (#1415).
  it('opens the new-worktree dialog in agent mode', () => {
    publishAgentMenu();
    render(<Harness activeMode="agent" />);
    pressAppModifier('∑', { altKey: true, code: 'KeyW' });

    expect(openDialog).toHaveBeenCalledTimes(1);
    expect(setActiveMode).not.toHaveBeenCalled();
  });

  it('does nothing where the item is disabled, as outside a git repository', () => {
    publishAgentMenu(true);
    render(<Harness activeMode="agent" />);
    pressAppModifier('w', { altKey: true, code: 'KeyW' });

    expect(openDialog).not.toHaveBeenCalled();
  });

  it('from another mode, opens the dialog once agent mode publishes its menu, and only once', () => {
    const { rerender } = render(<Harness activeMode="files" />);
    pressAppModifier('w', { altKey: true, code: 'KeyW' });
    expect(setActiveMode).toHaveBeenCalledWith('agent');

    rerender(<Harness activeMode="agent" />);
    expect(openDialog).not.toHaveBeenCalled();

    act(() => publishAgentMenu());
    act(() => publishAgentMenu());
    expect(openDialog).toHaveBeenCalledTimes(1);
  });
});

describe('Cmd+Shift+K', () => {
  // With Shift held the browser reports the uppercase letter, so requiring
  // `key === 'k'` alongside `shiftKey` made the chord unreachable (#1415).
  it('switches to agent mode with the kanban view', () => {
    // The layout atom is a proxy over the active workspace and drops writes
    // when there is none, so give it a path before pressing the chord.
    store.set(activeWorkspacePathAtom, '/tmp/kanban-shortcut-workspace');
    try {
      render(<Harness activeMode="files" />);
      pressAppModifier('K', { shiftKey: true, code: 'KeyK' });

      expect(setActiveMode).toHaveBeenCalledWith('agent');
      expect(store.get(viewModeAtom)).toBe('kanban');
    } finally {
      store.set(activeWorkspacePathAtom, null);
    }
  });
});

describe('project rail Cmd+1..9 (#1431)', () => {
  // AZERTY types '&' on the unshifted Digit1 key, and needs Shift for the
  // digit itself, so a `key`-only match with `!shiftKey` never fired there.
  beforeEach(() => {
    store.set(multiProjectModeAtom, true);
    store.set(openProjectsAtom, [{ path: '/tmp/rail-a' }, { path: '/tmp/rail-b' }] as never);
    store.set(activeWorkspacePathAtom, '/tmp/rail-a');
  });

  it('switches to the second project on AZERTY (key "é", code Digit2)', () => {
    render(<Harness activeMode="files" />);
    pressAppModifier('é', { code: 'Digit2' });
    expect(store.get(activeWorkspacePathAtom)).toBe('/tmp/rail-b');
  });

  it('switches on a US layout as before', () => {
    render(<Harness activeMode="files" />);
    pressAppModifier('2', { code: 'Digit2' });
    expect(store.get(activeWorkspacePathAtom)).toBe('/tmp/rail-b');
  });

  it('does not switch with Shift held', () => {
    render(<Harness activeMode="files" />);
    pressAppModifier('2', { code: 'Digit2', shiftKey: true });
    expect(store.get(activeWorkspacePathAtom)).toBe('/tmp/rail-a');
  });
});

describe('a shortcut turned off in the Keyboard Shortcuts dialog', () => {
  // The key must reach the focused element as if the app had no such shortcut.
  const turnOff = (ids: string[]) => store.set(settingAtom('keyboard.disabledShortcuts'), ids);

  it('neither runs nor consumes Cmd+D while view.collabMode is off', () => {
    turnOff(['view.collabMode']);
    try {
      render(<Harness activeMode="files" />);
      const isMac = navigator.platform.startsWith('Mac');
      const event = new KeyboardEvent('keydown', { key: 'd', metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(setActiveMode).not.toHaveBeenCalled();
    } finally {
      turnOff([]);
    }
  });

  it('leaves the other shortcuts working', () => {
    turnOff(['view.collabMode']);
    try {
      render(<Harness activeMode="files" />);
      pressAppModifier('t');
      expect(setActiveMode).toHaveBeenCalledWith('tracker');
    } finally {
      turnOff([]);
    }
  });

  it('turns off the project rail switch by its own id', () => {
    store.set(multiProjectModeAtom, true);
    store.set(openProjectsAtom, [{ path: '/tmp/rail-a' }, { path: '/tmp/rail-b' }] as never);
    store.set(activeWorkspacePathAtom, '/tmp/rail-a');
    turnOff(['window.switchProject']);
    try {
      render(<Harness activeMode="files" />);
      pressAppModifier('2', { code: 'Digit2' });
      expect(store.get(activeWorkspacePathAtom)).toBe('/tmp/rail-a');
    } finally {
      turnOff([]);
    }
  });
});

describe('on a Russian layout', () => {
  const turnOff = (ids: string[]) => store.set(settingAtom('keyboard.disabledShortcuts'), ids);

  it.each([
    ['е', 'KeyT', 'tracker'],
    ['в', 'KeyD', 'collab'],
    ['л', 'KeyK', 'agent'],
  ])('switches modes with %s on %s', (key, code, mode) => {
    render(<Harness activeMode="files" />);
    pressAppModifier(key, { code });
    expect(setActiveMode).toHaveBeenCalledTimes(1);
    expect(setActiveMode).toHaveBeenCalledWith(mode);
  });

  it('toggles the left pane with the B key, unless it is turned off', () => {
    render(<Harness activeMode="files" />);
    pressAppModifier('и', { code: 'KeyB' });
    expect(toggleActiveLeftPane).toHaveBeenCalledTimes(1);
    turnOff(['view.toggleSidebar']);
    try {
      pressAppModifier('и', { code: 'KeyB' });
      expect(toggleActiveLeftPane).toHaveBeenCalledTimes(1);
    } finally {
      turnOff([]);
    }
  });

  it('leaves the B key to a rich-text editor, where it is bold', () => {
    const { container } = render(
      <>
        <Harness activeMode="files" />
        <div contentEditable suppressContentEditableWarning><span>text</span></div>
      </>,
    );
    const isMac = navigator.platform.startsWith('Mac');
    const event = new KeyboardEvent('keydown', {
      key: 'и', code: 'KeyB', metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true,
    });
    container.querySelector('span')!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(toggleActiveLeftPane).not.toHaveBeenCalled();
  });
});
