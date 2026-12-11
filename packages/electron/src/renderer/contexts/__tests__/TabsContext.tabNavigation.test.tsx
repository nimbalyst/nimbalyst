// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TabsProvider,
  useActiveTabFileInfo,
  useTabNavigationShortcuts,
  useTabs,
  useTabsActions,
} from '../TabsContext';

const nextTabListeners = new Set<() => void>();
const previousTabListeners = new Set<() => void>();
const onNextTab = vi.fn((callback: () => void) => {
  nextTabListeners.add(callback);
  return () => nextTabListeners.delete(callback);
});
const onPreviousTab = vi.fn((callback: () => void) => {
  previousTabListeners.add(callback);
  return () => previousTabListeners.delete(callback);
});

beforeEach(() => {
  onNextTab.mockClear();
  onPreviousTab.mockClear();
  nextTabListeners.clear();
  previousTabListeners.clear();
  (globalThis as any).window.electronAPI = {
    onNextTab,
    onPreviousTab,
  };
});

function wrapper({ children }: { children: React.ReactNode }) {
  return (
    <TabsProvider workspacePath={null} disablePersistence>
      {children}
    </TabsProvider>
  );
}

describe('useTabNavigationShortcuts', () => {
  it('moves only the active mode\'s tabs, through one central menu listener', () => {
    const { result, rerender } = renderHook(
      ({ isActive }: { isActive: boolean }) => {
        const tabs = useTabs();
        useTabNavigationShortcuts(isActive);
        return tabs;
      },
      { wrapper, initialProps: { isActive: false } },
    );

    expect(onNextTab).not.toHaveBeenCalled();
    expect(onPreviousTab).not.toHaveBeenCalled();

    let firstTabId: string | null = null;
    act(() => {
      firstTabId = result.current.addTab('collab://documents/first');
      result.current.addTab('collab://documents/second');
    });
    act(() => result.current.switchTab(firstTabId!));

    rerender({ isActive: true });
    expect(nextTabListeners.size).toBe(1);
    expect(previousTabListeners.size).toBe(1);

    act(() => nextTabListeners.forEach((listener) => listener()));
    expect(result.current.activeTab?.filePath).toBe('collab://documents/second');

    act(() => previousTabListeners.forEach((listener) => listener()));
    expect(result.current.activeTab?.filePath).toBe('collab://documents/first');

    // One central listener stays installed; an inactive mode stops reacting.
    rerender({ isActive: false });
    act(() => nextTabListeners.forEach((listener) => listener()));
    expect(result.current.activeTab?.filePath).toBe('collab://documents/first');
    expect(onNextTab).toHaveBeenCalledTimes(1);
  });
});

describe('useActiveTabFileInfo', () => {
  // The Files-mode chat shows "Context: <file>" from this value. It must follow
  // tab close without the caller re-rendering for some other reason.
  it('follows the active tab and clears when the last tab closes', () => {
    const { result } = renderHook(
      () => ({ actions: useTabsActions(), info: useActiveTabFileInfo() }),
      { wrapper },
    );
    expect(result.current.info.filePath).toBeNull();

    let firstId: string | null = null;
    let secondId: string | null = null;
    act(() => {
      firstId = result.current.actions.addTab('collab://documents/first');
      secondId = result.current.actions.addTab('collab://documents/second');
    });
    expect(result.current.info.filePath).toBe('collab://documents/second');

    act(() => result.current.actions.removeTab(secondId!));
    expect(result.current.info.filePath).toBe('collab://documents/first');

    act(() => result.current.actions.removeTab(firstId!));
    expect(result.current.info).toEqual({ filePath: null, fileName: null });
  });
});
