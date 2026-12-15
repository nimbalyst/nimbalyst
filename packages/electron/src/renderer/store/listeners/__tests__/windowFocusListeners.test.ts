// @vitest-environment node
/**
 * #2191: looping animations kept the GPU and the OS compositor busy while the
 * window sat in the background. The focus listener marks <html> inactive so
 * index.css can pause them, and it must track every focus change, not just the seed.
 */
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../index', async () => ({ store: (await import('jotai')).createStore() }));

let focusChanged: (focused: boolean) => void;
const htmlClasses = new Set<string>();

beforeEach(() => {
  htmlClasses.clear();
  (globalThis as { window?: unknown }).window = {
    electronAPI: {
      invoke: async (channel: string) => (channel === 'window:is-focused' ? false : undefined),
      on: (channel: string, cb: typeof focusChanged) => {
        if (channel === 'window:focus-changed') focusChanged = cb;
        return () => {};
      },
    },
  };
  (globalThis as { document?: unknown }).document = {
    documentElement: {
      classList: {
        toggle: (name: string, force: boolean) => (force ? htmlClasses.add(name) : htmlClasses.delete(name)),
      },
    },
  };
});

it('marks <html> inactive while the window is in the background, following every focus change', async () => {
  const { store } = await import('../../index');
  const { windowFocusedAtom } = await import('../../atoms/windowFocus');
  const { initWindowFocusListeners, WINDOW_INACTIVE_CLASS } = await import('../windowFocusListeners');
  initWindowFocusListeners();

  // Seed: main reports this window is not the key window.
  await vi.waitFor(() => expect(htmlClasses.has(WINDOW_INACTIVE_CLASS)).toBe(true));
  expect(store.get(windowFocusedAtom)).toBe(false);

  focusChanged(true);
  expect(htmlClasses.has(WINDOW_INACTIVE_CLASS)).toBe(false);
  expect(store.get(windowFocusedAtom)).toBe(true);

  focusChanged(false);
  expect(htmlClasses.has(WINDOW_INACTIVE_CLASS)).toBe(true);
  expect(store.get(windowFocusedAtom)).toBe(false);
});
