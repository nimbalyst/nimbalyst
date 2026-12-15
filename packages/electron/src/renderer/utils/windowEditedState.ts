import { store, editorDirtyAtom, makeEditorKey } from '@nimbalyst/runtime/store';
import { isCollabUri } from '@nimbalyst/collab-protocol';
import type { DocumentSyncStatus } from '@nimbalyst/runtime/sync';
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

type CloseFlowTab = { id?: string; filePath?: string | null } | null | undefined;

function firstUnsyncedCollabStatus(tabs: ReadonlyArray<CloseFlowTab>): DocumentSyncStatus | null {
  for (const tab of tabs) {
    if (!tab?.filePath || !isCollabUri(tab.filePath)) continue;
    const status = store.get(collabConnectionStatusAtom(tab.filePath));
    if (hasCollabUnsyncedChanges(status)) return status;
  }
  return null;
}

/**
 * Answer a close request for a window with unsaved or unsynced tabs, across
 * every open tab rather than only the active one.
 *
 * Dirty file tabs are asked about first: dismissing that prompt keeps the
 * window open, only "Don't Save" discards, and "Save" continues only once
 * every dirty tab saved. A shared document whose edits the server has not
 * confirmed is asked about next, since saving cannot help it.
 *
 * Returns:
 *     The IPC channel that ends the window, or null to keep it open.
 */
export async function runUnsavedCloseFlow(flow: {
  tabs: ReadonlyArray<CloseFlowTab>;
  askUnsaved: () => Promise<UnsavedCloseChoice>;
  askUnsynced: (status: DocumentSyncStatus) => Promise<boolean>;
  saveDirtyTabs: () => Promise<boolean>;
}): Promise<'close-window-save' | 'close-window-discard' | null> {
  let saved = false;
  if (flow.tabs.some((tab) => !!tab?.filePath && isTabDirty(tab.filePath))) {
    const choice = await flow.askUnsaved();
    if (choice === 'cancel') return null;
    if (choice === 'save') {
      if (!(await flow.saveDirtyTabs())) return null;
      saved = true;
    }
  }
  const unsynced = firstUnsyncedCollabStatus(flow.tabs);
  if (unsynced && !(await flow.askUnsynced(unsynced))) return null;
  return saved ? 'close-window-save' : 'close-window-discard';
}
