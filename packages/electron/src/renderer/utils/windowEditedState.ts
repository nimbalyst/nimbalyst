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

const pendingWindowSaves = new Map<Promise<unknown>, string>();
/**
 * Files whose tracked save failed. Kept after the promise settles, until a
 * later save of the file succeeds or an explicit "Don't Save" covers it, so
 * a failure between two checks is never forgotten.
 */
const failedWindowSavePaths = new Set<string>();

/**
 * Register a save an editor started on its own, such as when it unmounts on
 * a project or mode switch. Its tabs have already left the inventory, so the
 * close decision waits for this and counts its failure instead.
 */
export function trackWindowSave(filePath: string, save: Promise<unknown>): void {
  pendingWindowSaves.set(save, filePath);
  save.then(
    () => {
      pendingWindowSaves.delete(save);
      failedWindowSavePaths.delete(filePath);
    },
    () => {
      pendingWindowSaves.delete(save);
      failedWindowSavePaths.add(filePath);
    },
  );
}

async function settleTrackedSaves(): Promise<void> {
  while (pendingWindowSaves.size > 0) {
    await Promise.allSettled([...pendingWindowSaves.keys()]);
  }
}

/** Every file in the window with an edit not yet on disk: dirty editors plus failed tracked saves. */
function unsavedPaths(tabs: ReadonlyArray<CloseFlowTab>): Set<string> {
  const paths = new Set(failedWindowSavePaths);
  for (const tab of tabs) {
    if (tab?.filePath && isTabDirty(tab.filePath)) paths.add(tab.filePath);
  }
  return paths;
}

/**
 * The window's "has unsaved changes" flag, which main's close handler needs
 * before it asks: any mounted editor with unsaved or unsynced edits, and any
 * unmounted editor whose own save is still running or failed.
 */
export function hasUnsavedWindowChanges(): boolean {
  return pendingWindowSaves.size > 0
    || failedWindowSavePaths.size > 0
    || hasUnsavedOrUnsyncedTabs(listWindowEditorTabs());
}

const SAVE_ALL_PASSES = 3;

/**
 * Save every dirty editor tab in the window. Each pass re-reads every owner,
 * so a tab opened or edited while an earlier save was in flight is saved
 * too. A failing save is logged and the rest still save.
 *
 * Returns:
 *     boolean: True when nothing in the window is left unsaved, including
 *         the saves of editors that unmounted meanwhile.
 */
export async function saveDirtyWindowTabs(): Promise<boolean> {
  for (let pass = 0; pass < SAVE_ALL_PASSES; pass += 1) {
    await settleTrackedSaves();
    let foundDirty = false;
    for (const owner of [...windowEditorOwners]) {
      for (const tab of owner.listTabs()) {
        if (!isTabDirty(tab.filePath)) continue;
        foundDirty = true;
        try {
          await owner.saveTab(tab.id);
          if (!isTabDirty(tab.filePath)) failedWindowSavePaths.delete(tab.filePath);
        } catch (err) {
          console.error('[WINDOW CLOSE] Failed to save tab before close:', tab.filePath, err);
        }
      }
    }
    if (!foundDirty) break;
  }
  await settleTrackedSaves();
  return unsavedPaths(listWindowEditorTabs()).size === 0;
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
  await settleTrackedSaves();
  let saved = false;
  // The files an explicit "Don't Save" covered. Nothing else may be dropped.
  let discarded = new Set<string>();
  const unsavedAtStart = unsavedPaths(flow.getTabs());
  if (unsavedAtStart.size > 0) {
    const choice = await flow.askUnsaved();
    if (choice === 'cancel') return null;
    if (choice === 'save') {
      if (!(await flow.saveDirtyTabs())) return null;
      saved = true;
    } else {
      discarded = unsavedAtStart;
    }
  }
  const unsynced = firstUnsyncedCollabStatus(flow.getTabs());
  if (unsynced && !(await flow.askUnsynced(unsynced))) return null;
  // The last check before the window goes, after any save an editor started
  // while the prompts were up. An edit made after Save, after "Don't Save",
  // or while the shared-document prompt was up was never answered for, so
  // it keeps the window open.
  await settleTrackedSaves();
  for (const path of unsavedPaths(flow.getTabs())) {
    if (!discarded.has(path)) return null;
  }
  // "Don't Save" acknowledged these failures; a later close need not ask again.
  for (const path of discarded) failedWindowSavePaths.delete(path);
  return saved ? 'close-window-save' : 'close-window-discard';
}
