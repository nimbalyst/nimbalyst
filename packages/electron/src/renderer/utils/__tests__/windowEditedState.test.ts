// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { store, editorDirtyAtom, makeEditorKey } from '@nimbalyst/runtime/store';
import { hasUnsavedOrUnsyncedTabs, resolveUnsavedClose, saveDirtyTabs } from '../windowEditedState';

describe('hasUnsavedOrUnsyncedTabs', () => {
  const dirtyPath = '/ws/notes.md';

  afterEach(() => {
    store.set(editorDirtyAtom(makeEditorKey(dirtyPath)), false);
  });

  it('reports a dirty tab so the window close can ask first', () => {
    store.set(editorDirtyAtom(makeEditorKey(dirtyPath)), true);
    expect(hasUnsavedOrUnsyncedTabs([{ filePath: '/ws/clean.md' }, { filePath: dirtyPath }])).toBe(true);
  });

  it('reports nothing when every tab is saved', () => {
    expect(hasUnsavedOrUnsyncedTabs([{ filePath: dirtyPath }, { filePath: null }, undefined])).toBe(false);
  });
});

describe('closing a window with unsaved changes', () => {
  const first = '/ws/first.md';
  const second = '/ws/second.md';

  afterEach(() => {
    store.set(editorDirtyAtom(makeEditorKey(first)), false);
    store.set(editorDirtyAtom(makeEditorKey(second)), false);
  });

  /** Stands in for TabContent's saveTabById: saving clears the tab's dirty flag. */
  function saver(paths: Record<string, string>, failing: string[] = []) {
    const saved: string[] = [];
    const saveTabById = async (tabId: string) => {
      if (failing.includes(tabId)) throw new Error('disk full');
      saved.push(tabId);
      store.set(editorDirtyAtom(makeEditorKey(paths[tabId])), false);
    };
    return { saved, saveTabById };
  }

  it('saves every dirty tab, not only the active one, before closing', async () => {
    store.set(editorDirtyAtom(makeEditorKey(first)), true);
    store.set(editorDirtyAtom(makeEditorKey(second)), true);
    const tabs = [{ id: 't1', filePath: first }, { id: 't2', filePath: second }, { id: 't3', filePath: '/ws/clean.md' }];
    const { saved, saveTabById } = saver({ t1: first, t2: second });

    const action = await resolveUnsavedClose('save', () => saveDirtyTabs(tabs, saveTabById));
    expect(saved).toEqual(['t1', 't2']);
    expect(action).toBe('close-window-save');
  });

  it('keeps the window open when a dirty tab fails to save', async () => {
    store.set(editorDirtyAtom(makeEditorKey(first)), true);
    store.set(editorDirtyAtom(makeEditorKey(second)), true);
    const tabs = [{ id: 't1', filePath: first }, { id: 't2', filePath: second }];
    const { saved, saveTabById } = saver({ t1: first, t2: second }, ['t1']);

    const action = await resolveUnsavedClose('save', () => saveDirtyTabs(tabs, saveTabById));
    expect(saved).toEqual(['t2']);
    expect(action).toBeNull();
  });

  it('keeps the window open when the prompt is dismissed, and discards only on an explicit choice', async () => {
    let saves = 0;
    const saveAll = async () => { saves += 1; return true; };
    expect(await resolveUnsavedClose('cancel', saveAll)).toBeNull();
    expect(await resolveUnsavedClose('discard', saveAll)).toBe('close-window-discard');
    expect(saves).toBe(0);
  });
});
