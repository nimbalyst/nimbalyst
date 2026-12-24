/**
 * Centralized listener for this window's OS focus state (NIM-849).
 *
 * Follows the centralized-listener architecture: components NEVER subscribe to
 * IPC directly; this listener keeps `windowFocusedAtom` in sync from the main
 * process's per-window `browser-window-focus`/`blur` events, and components read
 * the atom.
 *
 * Main's per-window signal is the reliable replacement for `document.hasFocus()`,
 * which is true for every window while the app is active and so let background
 * windows' Claude CLI sessions all spawn on app activation (rate-limit stampede).
 */

import { store } from '../index';
import { windowFocusedAtom } from '../atoms/windowFocus';
import { installLoopingAnimationAlignment, realignLoopingAnimations } from '../../utils/loopingAnimations';

/** Set on <html> while this window is in the background; index.css pauses looping animations under it (#2191). */
export const WINDOW_INACTIVE_CLASS = 'nim-window-inactive';

export function initWindowFocusListeners(): () => void {
  let stopAlignment: (() => void) | undefined;
  const applyWindowFocus = (focused: boolean) => {
    store.set(windowFocusedAtom, !!focused);
    document.documentElement.classList.toggle(WINDOW_INACTIVE_CLASS, !focused);
    // Reading animations flushes the style change so resumed loops can rejoin the clock.
    if (focused && stopAlignment) realignLoopingAnimations();
  };
  const unsubscribe = window.electronAPI.on('window:focus-changed', applyWindowFocus);

  // Seed the initial state — the foreground window resolves true, background
  // windows false — so the launch gate is correct before any focus event fires.
  window.electronAPI
    .invoke('window:is-focused')
    .then(applyWindowFocus)
    .catch(() => {
      // The focus-changed subscription still keeps us live.
    });

  // Session launch depends on focus tracking even when animation setup fails.
  try {
    stopAlignment = installLoopingAnimationAlignment();
  } catch (error) {
    console.warn('[windowFocus] Could not align looping animations', error);
  }

  return () => {
    unsubscribe();
    stopAlignment?.();
  };
}
