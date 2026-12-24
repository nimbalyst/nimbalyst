import { atom, type Atom, type Getter } from 'jotai';
import { store } from '@nimbalyst/runtime/store';
import type { RunSheetSessionLive, RunSheetSessionState } from '@nimbalyst/runtime/editor/plugins/RunSheetPlugin/runSheetHost';
import { atomFamily } from '../debug/atomFamilyRegistry';
import {
  RUN_SHEET_CHANNELS,
  type RunSheetResolution,
  type RunSheetResolveRequest,
  type RunSheetResolveResult,
} from '../../../shared/runSheet';
import { fileChangedOnDiskAtomFamily } from './fileWatch';
import {
  selectedActiveSessionIdAtom,
  sessionHasPendingInteractivePromptAtom,
  sessionProcessingAtom,
  sessionRegistryAtom,
  sessionStatusAtom,
  sessionStoreAtom,
} from './sessions';
import {
  overviewPanelAvailableAtom,
  setWorkstreamRightPanelModeAtom,
  workstreamRightPanelModeAtom,
  workstreamStateAtom,
} from './workstreamState';

// ============================================================
// Stable derived values
// ============================================================

function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const keysA = Object.keys(a as object);
  const keysB = Object.keys(b as object);
  return keysA.length === keysB.length
    && keysA.every((key) => Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

/** A derived atom that keeps its previous value when the next one is shallowly equal. */
function stableAtom<T>(compute: (get: Getter) => T): Atom<T> {
  let previous: { value: T } | null = null;
  return atom((get) => {
    const next = compute(get);
    if (previous && shallowEqual(previous.value, next)) return previous.value;
    previous = { value: next };
    return next;
  });
}

// ============================================================
// Which sheet covers a session
// ============================================================

/**
 * `stale` marks a result kept from an earlier look: it may be out of date
 * until the refresh that starts on the next look confirms or replaces it.
 * Only a confirmed result may switch or fall back the right panel.
 */
export type RunSheetLookup =
  | { status: 'pending' }
  | { status: 'error' }
  | { status: 'none'; stale?: true }
  | ({ status: 'found'; stale?: true } & RunSheetResolution);

/** Re-run the lookup of a key that something is showing (after a read error). */
const lookupRefreshers = new Map<string, () => void>();

// External worktrees sit outside the workspace watcher. Lookups and tabs
// share one open-file registration until the last subscriber leaves.
const externalObservation = atomFamily((path: string) => {
  const registration = atom(null);
  registration.onMount = () => {
    const token = crypto.randomUUID();
    void window.electronAPI.invoke('file:register-open', token, path, 'observe').catch(console.error);
    return () => {
      void window.electronAPI.invoke('file:unregister-open', token).catch(console.error);
    };
  };
  return registration;
});

function observeExternal(workspacePath: string, path: string) {
  const prefix = workspacePath.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
  if (path.replace(/\\/g, '/').startsWith(prefix)) return;
  return store.sub(externalObservation(path), () => {});
}

/** Keep the last result so returning to the same sheet preserves drafts.
 * Only watch the paths main checked while at least one viewer is mounted. */
const lookupBySelection = atomFamily((key: string) => {
  const lookup = atom<RunSheetLookup>({ status: 'pending' });
  if (!key) return lookup;
  const [workspacePath, sessionId] = key.split('\0');

  lookup.onMount = (set) => {
    let generation = 0;
    lookupRefreshers.set(key, () => void refresh());
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: Array<() => void> = [];
    const refresh = async () => {
      const current = ++generation;
      try {
        const result = await window.electronAPI.invoke(RUN_SHEET_CHANNELS.resolve, { workspacePath, sessionId }) as RunSheetResolveResult;
        if (current !== generation) return;
        const previousSubscriptions = unsubscribe;
        const schedule = () => {
          clearTimeout(timer);
          timer = setTimeout(refresh, 150);
        };
        const candidates = result?.candidatePaths ?? [];
        // Availability must stay current even when another mode is showing.
        unsubscribe = candidates.map(path => store.sub(fileChangedOnDiskAtomFamily(path), schedule));
        // Subscribe first so unchanged candidates keep their registration.
        for (const path of candidates) {
          const release = observeExternal(workspacePath, path);
          if (release) unsubscribe.push(release);
        }
        previousSubscriptions.forEach(stop => stop());
        const next: RunSheetLookup = result?.filePath
          ? { status: 'found', filePath: result.filePath, coordinatorSessionId: result.coordinatorSessionId }
          : { status: 'none' };
        set(previous => shallowEqual(previous, next) ? previous : next);
      } catch (error) {
        if (current !== generation) return;
        console.error('[runSheet] resolve failed for', sessionId, error);
        set({ status: 'error' });
      }
    };
    void refresh();
    return () => {
      generation++;
      clearTimeout(timer);
      unsubscribe.forEach(stop => stop());
      lookupRefreshers.delete(key);
      // Nothing watches the paths now, so the kept result may go out of date.
      set(previous => previous.status === 'found' || previous.status === 'none' ? { ...previous, stale: true } : { status: 'pending' });
    };
  };
  return lookup;
});

export function runSheetLookupAtom(request: RunSheetResolveRequest | null) {
  return lookupBySelection(request ? request.workspacePath + '\0' + request.sessionId : '');
}

export function retryRunSheetLookup(request: RunSheetResolveRequest): void {
  lookupRefreshers.get(request.workspacePath + '\0' + request.sessionId)?.();
}

const NO_LOOKUP: RunSheetLookup = { status: 'none' };

/**
 * The session a workstream shows and the sheet lookup for it, shared by the
 * right panel, its switcher and the window menu, so all of them read one
 * active lookup. No session, and the planning extension disabled, read as no
 * sheet without asking main.
 */
export const workstreamRunSheetAtom = atomFamily((key: string) => {
  const [workspacePath, workstreamId] = key.split('\0');
  return stableAtom((get) => {
    const sessionId = workstreamId ? get(selectedActiveSessionIdAtom(workstreamId)) : null;
    if (!sessionId || !get(overviewPanelAvailableAtom)) return { sessionId, lookup: NO_LOOKUP };
    return { sessionId, lookup: get(runSheetLookupAtom({ workspacePath, sessionId })) };
  });
});

// ============================================================
// Live session facts
// ============================================================

function shortModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const index = model.indexOf(':');
  return index >= 0 ? model.slice(index + 1) : model;
}

/**
 * The state the run sheet host reports for a session, in the priority order of
 * SessionStatusIndicator: waiting for input, then running, then error.
 */
export function sessionLiveState(input: { exists: boolean; waiting: boolean; running: boolean; status?: unknown }): RunSheetSessionState {
  if (!input.exists) return 'unknown';
  if (input.waiting) return 'waiting';
  if (input.running) return 'running';
  if (input.status === 'error') return 'error';
  return 'idle';
}

export const runSheetSessionLiveAtom = atomFamily((sessionId: string) =>
  stableAtom<RunSheetSessionLive>((get) => {
    const meta = get(sessionRegistryAtom).get(sessionId);
    const loaded = get(sessionStoreAtom(sessionId));
    const exists = !!meta || !!loaded;
    const effort = (loaded?.metadata as Record<string, unknown> | undefined)?.effortLevel;
    return {
      sessionId,
      exists,
      title: meta?.title ?? loaded?.title,
      model: shortModel(meta?.model ?? loaded?.model),
      effort: typeof effort === 'string' ? effort : undefined,
      state: sessionLiveState({
        exists,
        waiting: get(sessionHasPendingInteractivePromptAtom(sessionId)),
        running: get(sessionProcessingAtom(sessionId)),
        status: get(sessionStatusAtom(sessionId)),
      }),
    };
  })
);

// ============================================================
// Panel width and auto-select
// ============================================================

export const overviewWidthAtom = atomFamily((workstreamId: string) =>
  atom((get) => get(workstreamStateAtom(workstreamId)).overviewWidth)
);

/**
 * The first confirmed sheet of a workstream is its one chance to select
 * Progress (the decision of 2026-12-16). It switches only an open panel still
 * on the untouched default Changes mode; otherwise Progress is just offered in
 * the mode lists. Either way the chance is used, so reopening, editing or
 * recreating the sheet never switches later. Returns whether it switched.
 */
export const offerProgressAtom = atom(null, (get, set, workstreamId: string): boolean => {
  const state = get(workstreamStateAtom(workstreamId));
  if (state.overviewAutoSelected) return false;
  set(workstreamStateAtom(workstreamId), { overviewAutoSelected: true });
  const untouched = !state.rightPanelModePicked && state.filesSidebarVisible
    && get(workstreamRightPanelModeAtom(workstreamId)) === 'edited-files';
  if (!untouched) return false;
  set(setWorkstreamRightPanelModeAtom, { workstreamId, mode: 'overview' });
  return true;
});
