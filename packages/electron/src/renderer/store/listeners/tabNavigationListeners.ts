/**
 * Central listener for View > Next Tab / Previous Tab (`next-tab`,
 * `previous-tab` from the application menu).
 *
 * One subscription for the whole renderer. Each menu event bumps
 * `tabStepRequestAtom`; the active mode's tab strip watches the atom through
 * `subscribeTabStepRequests` and moves (Editor and Collab mode through
 * `useTabNavigationShortcuts`, Agent mode through `AgentMode`, #1671).
 *
 * Installed on first use and kept for the life of the window.
 */

import { atom } from 'jotai';
import { store } from '@nimbalyst/runtime/store';

export type TabStep = -1 | 1;

export const tabStepRequestAtom = atom<{ offset: TabStep; seq: number }>({ offset: 1, seq: 0 });

let installed = false;

export function initTabNavigationListeners(): void {
  if (installed) return;
  const api = typeof window === 'undefined' ? undefined : window.electronAPI;
  if (!api?.onNextTab || !api.onPreviousTab) return;
  installed = true;
  const step = (offset: TabStep) => store.set(tabStepRequestAtom, (prev) => ({ offset, seq: prev.seq + 1 }));
  api.onNextTab(() => step(1));
  api.onPreviousTab(() => step(-1));
}

/** Run `onStep` for every Next/Previous Tab request until the returned cleanup is called. */
export function subscribeTabStepRequests(onStep: (offset: TabStep) => void): () => void {
  initTabNavigationListeners();
  return store.sub(tabStepRequestAtom, () => onStep(store.get(tabStepRequestAtom).offset));
}
