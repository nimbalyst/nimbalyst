// @vitest-environment node
/**
 * #2191: looping animations kept the GPU and the OS compositor busy. The focus
 * listener marks <html> inactive so index.css can pause them in the background,
 * and it puts every running loop on one shared clock so their stepped ticks land
 * on the same frame instead of interleaving.
 */
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../index', async () => ({ store: (await import('jotai')).createStore() }));

type FakeAnimation = { playState: string; startTime: number | null; effect: { getTiming: () => { iterations: number } } };
const fakeAnimation = (playState: string, startTime: number, iterations = Infinity): FakeAnimation =>
  ({ playState, startTime, effect: { getTiming: () => ({ iterations }) } });

let focusChanged: (focused: boolean) => void;
let animationStart: (event: { target: unknown }) => void;
let documentAnimations: FakeAnimation[];
const htmlClasses = new Set<string>();

beforeEach(() => {
  htmlClasses.clear();
  documentAnimations = [];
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
    getAnimations: () => documentAnimations,
    addEventListener: (type: string, cb: typeof animationStart) => {
      if (type === 'animationstart') animationStart = cb;
    },
    removeEventListener: () => {},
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

it('puts running loops on the shared clock, leaves paused and finite animations alone, and realigns on focus', async () => {
  const running = fakeAnimation('running', 437);
  const paused = fakeAnimation('paused', 120);
  const oneShot = fakeAnimation('running', 50, 1);
  documentAnimations = [running, paused, oneShot];

  const { initWindowFocusListeners } = await import('../windowFocusListeners');
  initWindowFocusListeners();
  expect(running.startTime).toBe(0);
  expect(paused.startTime).toBe(120); // setting startTime would un-pause it
  expect(oneShot.startTime).toBe(50);

  // A loop that starts later is lined up as it starts.
  const mounted = fakeAnimation('running', 812);
  animationStart({ target: { getAnimations: () => [mounted] } });
  expect(mounted.startTime).toBe(0);

  // The window comes back: the paused loop has resumed on its own clock and is lined up again.
  paused.playState = 'running';
  paused.startTime = 9_310;
  focusChanged(true);
  expect(paused.startTime).toBe(0);
});
