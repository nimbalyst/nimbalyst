// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { DashboardViewHandle, EditorHost } from '@nimbalyst/extension-sdk';
import { DashboardEditor } from '../DashboardEditor';

afterEach(cleanup);

function fakeHost(content: string, mountDashboardView?: EditorHost['mountDashboardView']) {
  let fileChanged: ((next: string) => void) | undefined;
  const host = {
    filePath: '/project/queue.dashboard.html',
    fileName: 'queue.dashboard.html',
    theme: 'light',
    isActive: true,
    readOnly: true,
    loadContent: async () => content,
    loadBinaryContent: async () => new ArrayBuffer(0),
    onThemeChanged: () => () => {},
    onFileChanged: (callback: (next: string) => void) => { fileChanged = callback; return () => {}; },
    onSaveRequested: () => () => {},
    setDirty: () => {},
    saveContent: async () => {},
    openHistory: () => {},
    mountDashboardView,
  } as unknown as EditorHost;
  return { host, change: (next: string) => fileChanged?.(next) };
}

it('shows an inert placeholder and never frames the HTML when the host has no isolated view', async () => {
  const { host } = fakeHost('<script>window.ran = true</script><p>secret</p>');
  const view = render(<DashboardEditor host={host} />);
  await waitFor(() => expect(view.getByTestId('dashboard-placeholder')).toBeDefined());
  expect(view.container.querySelector('iframe, object, embed')).toBeNull();
  expect(view.container.innerHTML).not.toContain('secret');
  expect((window as unknown as { ran?: boolean }).ran).toBeUndefined();
});

it('mounts the host view and remounts it when the file changes', async () => {
  const disposed: number[] = [];
  let mounts = 0;
  const mount = vi.fn((_container: HTMLElement, _options: { title?: string }): DashboardViewHandle => {
    const generation = ++mounts;
    return { ready: Promise.resolve(), dispose: () => disposed.push(generation) };
  });
  const { host, change } = fakeHost('<p>first</p>', mount);
  const view = render(<DashboardEditor host={host} />);
  await waitFor(() => expect(mount).toHaveBeenCalledOnce());
  expect(mount.mock.calls[0][0]).toBe(view.getByTestId('dashboard-frame-container'));
  expect(mount.mock.calls[0][1]).toEqual({ title: 'queue.dashboard.html' });
  await waitFor(() => expect(view.getByTestId('dashboard-editor').dataset.dashboardStatus).toBe('preview'));

  // An unchanged document (a watcher echo, a reload) keeps the live frame and its state.
  act(() => change('<p>first</p>'));
  await Promise.resolve();
  expect(mount).toHaveBeenCalledOnce();
  expect(disposed).toEqual([]);

  act(() => change('<p>second</p>'));
  await waitFor(() => expect(mount).toHaveBeenCalledTimes(2));
  // The old frame is destroyed before the new one mounts.
  expect(disposed).toEqual([1]);
  view.unmount();
  expect(disposed).toEqual([1, 2]);
});
