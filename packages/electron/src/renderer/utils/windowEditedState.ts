import { store, editorDirtyAtom, makeEditorKey } from '@nimbalyst/runtime/store';
import { isCollabUri } from '@nimbalyst/collab-protocol';
import {
  collabConnectionStatusAtom,
  hasCollabUnsyncedChanges,
} from '../store/atoms/collabEditor';

/**
 * True when any open tab has unsaved edits, or is a collaborative document
 * whose local changes the server has not confirmed yet. The window's
 * "edited" flag and the close prompt follow this value.
 */
export function hasUnsavedOrUnsyncedTabs(tabs: ReadonlyArray<{ filePath?: string | null } | null | undefined>): boolean {
  return tabs.some((tab) => {
    if (!tab?.filePath) return false;
    if (store.get(editorDirtyAtom(makeEditorKey(tab.filePath)))) return true;
    if (!isCollabUri(tab.filePath)) return false;
    return hasCollabUnsyncedChanges(store.get(collabConnectionStatusAtom(tab.filePath)));
  });
}

function isTabDirty(filePath: string): boolean {
  return store.get(editorDirtyAtom(makeEditorKey(filePath)));
}

/**
 * Save every open tab with unsaved edits, in tab order. A failing save is
 * logged and the rest still save.
 *
 * Returns:
 *     boolean: True when no tab is left with unsaved edits.
 */
export async function saveDirtyTabs(
  tabs: ReadonlyArray<{ id?: string; filePath?: string | null } | null | undefined>,
  saveTabById: (tabId: string) => Promise<void>,
): Promise<boolean> {
  for (const tab of tabs) {
    if (!tab?.id || !tab.filePath || !isTabDirty(tab.filePath)) continue;
    try {
      await saveTabById(tab.id);
    } catch (err) {
      console.error('[WINDOW CLOSE] Failed to save tab before close:', tab.filePath, err);
    }
  }
  return !tabs.some((tab) => !!tab?.filePath && isTabDirty(tab.filePath));
}

export type UnsavedCloseChoice = 'save' | 'discard' | 'cancel';

/**
 * What the close prompt's answer does to the window. Dismissing the prompt
 * keeps the window open; only an explicit "Don't Save" discards, and "Save"
 * closes only once every dirty tab saved.
 *
 * Returns:
 *     The IPC channel that ends the window, or null to keep it open.
 */
export async function resolveUnsavedClose(
  choice: UnsavedCloseChoice,
  saveAll: () => Promise<boolean>,
): Promise<'close-window-save' | 'close-window-discard' | null> {
  if (choice === 'cancel') return null;
  if (choice === 'discard') return 'close-window-discard';
  return (await saveAll()) ? 'close-window-save' : null;
}
