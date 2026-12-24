import { store } from '@nimbalyst/runtime/store';
import { getExtensionLoader, type ExtensionLoader } from '@nimbalyst/runtime/extensions/ExtensionLoader';
import { setRunSheetHost, type RunSheetHost } from '@nimbalyst/runtime/editor/plugins/RunSheetPlugin/runSheetHost';
import { RUN_SHEET_FEATURE_EXTENSION_ID, runSheetCoordinatorIdFromPath } from '../../shared/runSheet';
import { activeWorkspacePathAtom } from '../store/atoms/openProjects';
import { overviewPanelAvailableAtom } from '../store/atoms/workstreamState';
import { runSheetSessionLiveAtom } from '../store/atoms/runSheet';

function resolveOwner(owner: string, filePath: string): string {
  if (owner !== 'this') return owner;
  return runSheetCoordinatorIdFromPath(filePath) ?? owner;
}

/** Enabled: loaded and enabled, or registered but not yet evaluated (deferred or loading). */
export function isPlanningExtensionEnabled(loader: Pick<ExtensionLoader, 'getExtension' | 'getExtensionLoadState'>): boolean {
  const loaded = loader.getExtension(RUN_SHEET_FEATURE_EXTENSION_ID);
  if (loaded) return loaded.enabled;
  const state = loader.getExtensionLoadState(RUN_SHEET_FEATURE_EXTENSION_ID);
  return state === 'deferred' || state === 'loading';
}

const runSheetHost: RunSheetHost = {
  getSession: (owner, filePath) => store.get(runSheetSessionLiveAtom(resolveOwner(owner, filePath))),
  subscribeSession: (owner, filePath, onChange) =>
    store.sub(runSheetSessionLiveAtom(resolveOwner(owner, filePath)), onChange),
  openSession: (owner, filePath) => {
    window.dispatchEvent(new CustomEvent('open-ai-session', {
      detail: { sessionId: resolveOwner(owner, filePath), workspacePath: store.get(activeWorkspacePathAtom) ?? '' },
    }));
  },
};

export function applyRunSheetFeature(enabled: boolean): void {
  if (registeredState === enabled) return;
  registeredState = enabled;
  setRunSheetHost(enabled ? runSheetHost : null);
  store.set(overviewPanelAvailableAtom, enabled);
}

let registeredState: boolean | null = null;
let registered = false;

export function registerRunSheetHost(): void {
  if (registered) return;
  registered = true;
  const loader = getExtensionLoader();
  applyRunSheetFeature(isPlanningExtensionEnabled(loader));
  loader.subscribe(() => applyRunSheetFeature(isPlanningExtensionEnabled(loader)));
}
