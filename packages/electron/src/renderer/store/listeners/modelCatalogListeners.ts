/**
 * Central listener for main's model-catalog change announcement (#1895).
 * Components never subscribe to IPC directly; they read modelCatalogChangeAtom.
 */
import { store } from '../index';
import { modelCatalogChangeAtom } from '../atoms/modelCatalogAtoms';

export function initModelCatalogListeners(): () => void {
  return window.electronAPI.on('ai:model-catalog-changed', (payload: { provider?: unknown } | null) => {
    const provider = typeof payload?.provider === 'string' ? payload.provider : '';
    store.set(modelCatalogChangeAtom, (prev) => ({ version: (prev?.version ?? 0) + 1, provider }));
  });
}
