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
