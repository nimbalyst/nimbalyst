// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { store, editorDirtyAtom, makeEditorKey } from '@nimbalyst/runtime/store';
import { hasUnsavedOrUnsyncedTabs, runUnsavedCloseFlow, saveDirtyTabs, type UnsavedCloseChoice } from '../windowEditedState';
import { collabConnectionStatusAtom } from '../../store/atoms/collabEditor';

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
  const shared = 'collab://org/doc-1';

  afterEach(() => {
    store.set(editorDirtyAtom(makeEditorKey(first)), false);
    store.set(editorDirtyAtom(makeEditorKey(second)), false);
    store.set(collabConnectionStatusAtom(shared), 'connected' as never);
  });

  /** Stands in for TabContent's saveTabById: saving clears the tab's dirty flag. */
  function saver(paths: Record<string, string>, failing: string[] = []) {
    const saved: string[] = [];
    const saveTabById = async (tabId: string) => {
      await new Promise(resolve => setTimeout(resolve, 0));
      if (failing.includes(tabId)) throw new Error('disk full');
      saved.push(tabId);
      store.set(editorDirtyAtom(makeEditorKey(paths[tabId])), false);
    };
    return { saved, saveTabById };
  }

  function prompts(answers: { unsaved?: UnsavedCloseChoice; unsynced?: boolean }) {
    const asked: string[] = [];
    return {
      asked,
      askUnsaved: async () => { asked.push('unsaved'); return answers.unsaved ?? 'cancel'; },
      askUnsynced: async () => { asked.push('unsynced'); return answers.unsynced ?? false; },
    };
  }

  it('saves every dirty tab, including inactive ones, before closing', async () => {
    store.set(editorDirtyAtom(makeEditorKey(first)), true);
    store.set(editorDirtyAtom(makeEditorKey(second)), true);
    // The active tab is the clean third one.
    const tabs = [{ id: 't1', filePath: first }, { id: 't2', filePath: second }, { id: 't3', filePath: '/ws/clean.md' }];
    const { saved, saveTabById } = saver({ t1: first, t2: second });
    const ask = prompts({ unsaved: 'save' });

    const action = await runUnsavedCloseFlow({ tabs, ...ask, saveDirtyTabs: () => saveDirtyTabs(tabs, saveTabById) });
    expect(saved).toEqual(['t1', 't2']);
    expect(ask.asked).toEqual(['unsaved']);
    expect(action).toBe('close-window-save');
  });

  it('keeps the window open when a dirty tab fails to save', async () => {
    store.set(editorDirtyAtom(makeEditorKey(first)), true);
    store.set(editorDirtyAtom(makeEditorKey(second)), true);
    const tabs = [{ id: 't1', filePath: first }, { id: 't2', filePath: second }];
    const { saved, saveTabById } = saver({ t1: first, t2: second }, ['t1']);

    const action = await runUnsavedCloseFlow({
      tabs, ...prompts({ unsaved: 'save' }), saveDirtyTabs: () => saveDirtyTabs(tabs, saveTabById),
    });
    expect(saved).toEqual(['t2']);
    expect(store.get(editorDirtyAtom(makeEditorKey(first)))).toBe(true);
    expect(action).toBeNull();
  });

  it('keeps the window open when the prompt is dismissed, and discards only on an explicit choice', async () => {
    store.set(editorDirtyAtom(makeEditorKey(first)), true);
    const tabs = [{ id: 't1', filePath: first }];
    let saves = 0;
    const saveAll = async () => { saves += 1; return true; };

    expect(await runUnsavedCloseFlow({ tabs, ...prompts({ unsaved: 'cancel' }), saveDirtyTabs: saveAll })).toBeNull();
    expect(await runUnsavedCloseFlow({ tabs, ...prompts({ unsaved: 'discard' }), saveDirtyTabs: saveAll })).toBe('close-window-discard');
    expect(saves).toBe(0);
  });

  it('asks about an inactive shared document with unconfirmed edits after the file tabs are saved', async () => {
    store.set(editorDirtyAtom(makeEditorKey(first)), true);
    store.set(collabConnectionStatusAtom(shared), 'offline-unsynced' as never);
    const tabs = [{ id: 't1', filePath: first }, { id: 'c1', filePath: shared }];
    const { saveTabById } = saver({ t1: first });

    const keep = prompts({ unsaved: 'save', unsynced: false });
    expect(await runUnsavedCloseFlow({ tabs, ...keep, saveDirtyTabs: () => saveDirtyTabs(tabs, saveTabById) })).toBeNull();
    expect(keep.asked).toEqual(['unsaved', 'unsynced']);

    const close = prompts({ unsynced: true });
    expect(await runUnsavedCloseFlow({ tabs, ...close, saveDirtyTabs: async () => true })).toBe('close-window-discard');
    expect(close.asked).toEqual(['unsynced']);
  });
});
