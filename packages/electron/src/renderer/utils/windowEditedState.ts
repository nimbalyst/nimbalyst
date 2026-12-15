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

export interface WindowEditorTab {
  id: string;
  filePath: string;
}

/**
 * Something in this window that holds open editors: each mounted TabContent
 * (Files, every Agent workstream, Pages). The close prompt and the window's
 * edited flag read every owner, so an editor outside Files mode is never
 * closed unsaved.
 */
export interface WindowEditorOwner {
  listTabs(): WindowEditorTab[];
  /** Save one tab. An owner that cannot save it leaves it dirty, which keeps the window open. */
  saveTab(tabId: string): Promise<void>;
}

const windowEditorOwners = new Set<WindowEditorOwner>();

/** Returns the unregister function. */
export function registerWindowEditorOwner(owner: WindowEditorOwner): () => void {
  windowEditorOwners.add(owner);
  return () => {
    windowEditorOwners.delete(owner);
  };
}

/** Every editor tab open in this window, across all owners, read now. */
export function listWindowEditorTabs(): WindowEditorTab[] {
  return [...windowEditorOwners].flatMap((owner) => owner.listTabs());
}

const pendingWindowSaves = new Set<Promise<unknown>>();

/**
 * Register a save an editor started on its own, such as when it unmounts on
 * a project or mode switch. Its tabs have already left the inventory, so the
 * close barrier waits for this instead.
 */
export function trackWindowSave(save: Promise<unknown>): void {
  pendingWindowSaves.add(save);
  save.then(
    () => pendingWindowSaves.delete(save),
    () => pendingWindowSaves.delete(save),
  );
}

/** Wait for every tracked save; false when any of them failed. */
async function settleTrackedSaves(): Promise<boolean> {
  let allSaved = true;
  while (pendingWindowSaves.size > 0) {
    const results = await Promise.allSettled([...pendingWindowSaves]);
    if (results.some((result) => result.status === 'rejected')) allSaved = false;
  }
  return allSaved;
}

const SAVE_ALL_PASSES = 3;

/**
 * Save every dirty editor tab in the window. Each pass re-reads every owner,
 * so a tab opened or edited while an earlier save was in flight is saved
 * too. A failing save is logged and the rest still save.
 *
 * Returns:
 *     boolean: True when no tab in the window is left with unsaved edits.
 */
export async function saveDirtyWindowTabs(): Promise<boolean> {
  // An editor that unmounted and failed its own save lost its tab from the
  // inventory with the edit unwritten; keep the window open.
  if (!(await settleTrackedSaves())) return false;
  for (let pass = 0; pass < SAVE_ALL_PASSES; pass += 1) {
    let foundDirty = false;
    for (const owner of [...windowEditorOwners]) {
      for (const tab of owner.listTabs()) {
        if (!isTabDirty(tab.filePath)) continue;
        foundDirty = true;
        try {
          await owner.saveTab(tab.id);
        } catch (err) {
          console.error('[WINDOW CLOSE] Failed to save tab before close:', tab.filePath, err);
        }
      }
    }
    if (!foundDirty) return settleTrackedSaves();
  }
  if (!(await settleTrackedSaves())) return false;
  return !listWindowEditorTabs().some((tab) => isTabDirty(tab.filePath));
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
  /** Read again at every step: tabs can open and change while the prompts are up. */
  getTabs: () => ReadonlyArray<CloseFlowTab>;
  askUnsaved: () => Promise<UnsavedCloseChoice>;
  askUnsynced: (status: DocumentSyncStatus) => Promise<boolean>;
  saveDirtyTabs: () => Promise<boolean>;
}): Promise<'close-window-save' | 'close-window-discard' | null> {
  const dirtyPaths = () => new Set(
    flow.getTabs().flatMap((tab) => (tab?.filePath && isTabDirty(tab.filePath) ? [tab.filePath] : [])),
  );
  let saved = false;
  // The files an explicit "Don't Save" covered. Nothing else may be dropped.
  let discarded = new Set<string>();
  const dirtyAtStart = dirtyPaths();
  if (dirtyAtStart.size > 0) {
    const choice = await flow.askUnsaved();
    if (choice === 'cancel') return null;
    if (choice === 'save') {
      if (!(await flow.saveDirtyTabs())) return null;
      saved = true;
    } else {
      discarded = dirtyAtStart;
    }
  }
  const unsynced = firstUnsyncedCollabStatus(flow.getTabs());
  if (unsynced && !(await flow.askUnsynced(unsynced))) return null;
  // The last check before the window goes. An edit made after Save, after
  // "Don't Save", or while the shared-document prompt was up was never
  // answered for, so it keeps the window open.
  for (const path of dirtyPaths()) {
    if (!discarded.has(path)) return null;
  }
  return saved ? 'close-window-save' : 'close-window-discard';
}
