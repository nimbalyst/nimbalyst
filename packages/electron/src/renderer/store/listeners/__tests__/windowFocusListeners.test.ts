// @vitest-environment node
/**
 * #2191: looping animations kept the GPU and the OS compositor busy. The focus
 * listener marks <html> inactive so index.css can pause them in the background,
 * and it puts every running loop on one shared clock so their stepped ticks land
 * on the same frame instead of interleaving.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../index', async () => ({ store: (await import('jotai')).createStore() }));

class FakeCSSAnimation {
  timeline = document.timeline;
  constructor(public playState: string, public startTime: number, public iterations = Infinity) {}
  effect = { getTiming: () => ({ iterations: this.iterations }) };
}

let focusChanged: (focused: boolean) => void;
let animationStart: (event: { target: unknown }) => void;
let documentAnimations: FakeCSSAnimation[];
const htmlClasses = new Set<string>();

beforeEach(() => {
  htmlClasses.clear();
  documentAnimations = [];
  vi.stubGlobal('CSSAnimation', FakeCSSAnimation);
  vi.stubGlobal('window', {
    electronAPI: {
      invoke: async (channel: string) => (channel === 'window:is-focused' ? false : undefined),
      on: (channel: string, cb: typeof focusChanged) => {
        if (channel === 'window:focus-changed') focusChanged = cb;
        return () => {};
      },
    },
  });
  vi.stubGlobal('document', {
    timeline: {},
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
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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
  const running = new FakeCSSAnimation('running', 437);
  const paused = new FakeCSSAnimation('paused', 120);
  const oneShot = new FakeCSSAnimation('running', 50, 1);
  documentAnimations = [running, paused, oneShot];

  const { initWindowFocusListeners } = await import('../windowFocusListeners');
  initWindowFocusListeners();
  expect(running.startTime).toBe(0);
  expect(paused.startTime).toBe(120); // setting startTime would un-pause it
  expect(oneShot.startTime).toBe(50);

  // A loop that starts later is lined up as it starts.
  const mounted = new FakeCSSAnimation('running', 812);
  animationStart({ target: { getAnimations: () => [mounted] } });
  expect(mounted.startTime).toBe(0);

  // The window comes back: the paused loop has resumed on its own clock and is lined up again.
  paused.playState = 'running';
  paused.startTime = 9_310;
  focusChanged(true);
  expect(paused.startTime).toBe(0);
});

it('preserves script animations and CSS loops on other timelines', async () => {
  const scripted = { ...new FakeCSSAnimation('running', 123) };
  const scrollDriven = new FakeCSSAnimation('running', 456);
  scrollDriven.timeline = { ...document.timeline };
  documentAnimations = [scripted, scrollDriven];
  const { initWindowFocusListeners } = await import('../windowFocusListeners');
  const dispose = initWindowFocusListeners();
  focusChanged(true);
  expect(scripted.startTime).toBe(123);
  expect(scrollDriven.startTime).toBe(456);
  dispose();
});

it('continues aligning other loops when setting a start time fails', async () => {
  const rejected = new FakeCSSAnimation('running', 123);
  const next = new FakeCSSAnimation('running', 456);
  Object.defineProperty(rejected, 'startTime', { set() { throw new Error('unavailable'); } });
  documentAnimations = [rejected, next];
  const { initWindowFocusListeners } = await import('../windowFocusListeners');
  const dispose = initWindowFocusListeners();
  expect(next.startTime).toBe(0);
  dispose();
});

it('seeds and tracks focus even when the initial animation scan fails', async () => {
  const { store } = await import('../../index');
  const { windowFocusedAtom } = await import('../../atoms/windowFocus');
  const { initWindowFocusListeners, WINDOW_INACTIVE_CLASS } = await import('../windowFocusListeners');
  const scan = vi.spyOn(document, 'getAnimations').mockImplementation(() => { throw new Error('scan failed'); });
  const subscribe = vi.spyOn(window.electronAPI, 'on');
  const seed = vi.spyOn(window.electronAPI, 'invoke');
  const dispose = initWindowFocusListeners();
  expect(subscribe).toHaveBeenCalledBefore(scan);
  expect(seed).toHaveBeenCalledBefore(scan);
  await vi.waitFor(() => expect(htmlClasses.has(WINDOW_INACTIVE_CLASS)).toBe(true));
  focusChanged(true);
  expect(store.get(windowFocusedAtom)).toBe(true);
  focusChanged(false);
  expect(store.get(windowFocusedAtom)).toBe(false);
  dispose();
});
