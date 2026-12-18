import { atom } from 'jotai';
import type { LoadedAgentPanel } from '@nimbalyst/runtime/extensions/ExtensionLoader';

/** The current window's loaded, enabled Agent right-panel contributions. */
export const extensionAgentPanelsAtom = atom<LoadedAgentPanel[]>([]);

export const syncExtensionAgentPanelsAtom = atom(null, (get, set, panels: LoadedAgentPanel[]) => {
  const current = get(extensionAgentPanelsAtom);
  const currentById = new Map(current.map(panel => [panel.id, panel]));
  const next = panels.map(panel => {
    const previous = currentById.get(panel.id);
    const contribution = panel.contribution;
    return previous &&
      previous.extensionId === panel.extensionId &&
      previous.component === panel.component &&
      previous.contribution.id === contribution.id &&
      previous.contribution.title === contribution.title &&
      previous.contribution.icon === contribution.icon &&
      previous.contribution.component === contribution.component
      ? previous : panel;
  });
  if (next.length !== current.length || next.some((panel, index) => panel !== current[index])) {
    set(extensionAgentPanelsAtom, next);
  }
});
