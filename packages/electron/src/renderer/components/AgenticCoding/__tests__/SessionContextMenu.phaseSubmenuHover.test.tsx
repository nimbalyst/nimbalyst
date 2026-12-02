// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, cleanup, fireEvent, screen, act } from '@testing-library/react';

// Keep the component isolated: jotai atom reads return defaults, store atoms
// are stubs. Factories are inlined to avoid the vi.mock hoisting TDZ.
vi.mock('jotai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('jotai')>()),
  useAtomValue: () => undefined,
  useSetAtom: () => () => {},
}));
vi.mock('@nimbalyst/runtime', () => ({ MaterialSymbol: () => null, copyToClipboard: () => {} }));
vi.mock('../../../store', () => ({
  sessionShareAtom: () => ({}),
  shareKeysAtom: {},
  removeSessionShareAtom: {},
  buildShareUrl: () => '',
}));
vi.mock('../../../store/atoms/sessions', () => ({ sessionRegistryAtom: {} }));
vi.mock('../../../store/atoms/sessionKanban', () => ({
  setSessionPhaseAtom: {},
  SESSION_PHASE_COLUMNS: [
    { value: 'planning', label: 'Planning', color: '#000' },
    { value: 'complete', label: 'Complete', color: '#000' },
  ],
}));
vi.mock('../../../services/ErrorNotificationService', () => ({ errorNotificationService: {} }));
vi.mock('../../../dialogs', () => ({ dialogRef: { current: null }, DIALOG_IDS: {} }));

import { SessionContextMenu } from '../SessionContextMenu';

const renderMenu = () =>
  render(
    <SessionContextMenu sessionId="s1" title="Session" position={{ x: 10, y: 10 }} onClose={() => {}} />,
  );

describe('SessionContextMenu phase submenu hover', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  const phaseRow = () => screen.getByText('Set Phase').closest('.relative') as HTMLElement;

  it('stays open while the pointer crosses the gap into the submenu', () => {
    renderMenu();
    fireEvent.mouseEnter(phaseRow());
    expect(screen.getByText('Complete')).toBeTruthy();

    // Pointer leaves the "Set Phase" row (gap, or a diagonal over the next row)...
    fireEvent.mouseLeave(phaseRow());
    act(() => { vi.advanceTimersByTime(50); });
    expect(screen.queryByText('Complete')).toBeTruthy();

    // ...then arrives in the submenu, which is inside the row's subtree.
    fireEvent.mouseEnter(phaseRow());
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.queryByText('Complete')).toBeTruthy();
  });

  it('closes once the pointer has really left', () => {
    renderMenu();
    fireEvent.mouseEnter(phaseRow());
    fireEvent.mouseLeave(phaseRow());
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.queryByText('Complete')).toBeNull();
  });
});
