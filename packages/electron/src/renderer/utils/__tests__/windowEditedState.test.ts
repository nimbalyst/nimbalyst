// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { store, editorDirtyAtom, makeEditorKey } from '@nimbalyst/runtime/store';
import {
  hasUnsavedOrUnsyncedTabs,
  hasUnsavedWindowChanges,
  listWindowEditorTabs,
  registerWindowEditorOwner,
  runUnsavedCloseFlow,
  saveDirtyWindowTabs,
  trackWindowSave,
  type UnsavedCloseChoice,
  type WindowEditorTab,
} from '../windowEditedState';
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
  const filesA = '/ws/files-a.md';
  const filesB = '/ws/files-b.md';
  const agentDoc = '/ws/agent.md';
  const newTab = '/ws/opened-while-saving.md';
  const shared = 'collab://org/doc-1';
  const unregister: Array<() => void> = [];

  afterEach(() => {
    for (const path of [filesA, filesB, agentDoc, newTab]) store.set(editorDirtyAtom(makeEditorKey(path)), false);
    store.set(collabConnectionStatusAtom(shared), 'connected' as never);
    unregister.splice(0).forEach((fn) => fn());
  });

  const dirty = (path: string) => store.set(editorDirtyAtom(makeEditorKey(path)), true);
  const isDirty = (path: string) => store.get(editorDirtyAtom(makeEditorKey(path)));

  /**
   * One mounted editor owner (a TabContent). Saving clears the tab's dirty
   * flag after a tick, unless the tab is in `failing` or the owner has no saver.
   */
  function owner(tabs: WindowEditorTab[], options: { failing?: string[]; canSave?: boolean; onSave?: (tabId: string) => void } = {}) {
    const saved: string[] = [];
    const instance = {
      tabs,
      saved,
      listTabs: () => [...tabs],
      saveTab: async (tabId: string) => {
        if (options.canSave === false) return;
        await new Promise(resolve => setTimeout(resolve, 0));
        options.onSave?.(tabId);
        if (options.failing?.includes(tabId)) throw new Error('disk full');
        saved.push(tabId);
        store.set(editorDirtyAtom(makeEditorKey(tabs.find(tab => tab.id === tabId)!.filePath)), false);
      },
    };
    unregister.push(registerWindowEditorOwner(instance));
    return instance;
  }

  function prompts(answers: { unsaved?: UnsavedCloseChoice; unsynced?: boolean }) {
    const asked: string[] = [];
    return {
      asked,
      askUnsaved: async () => { asked.push('unsaved'); return answers.unsaved ?? 'cancel'; },
      askUnsynced: async () => { asked.push('unsynced'); return answers.unsynced ?? false; },
    };
  }

  const close = (answers: { unsaved?: UnsavedCloseChoice; unsynced?: boolean }) => {
    const ask = prompts(answers);
    return { ask, run: () => runUnsavedCloseFlow({ getTabs: listWindowEditorTabs, ...ask, saveDirtyTabs: saveDirtyWindowTabs }) };
  };

  it('counts an Agent-only dirty editor in the window edited flag', () => {
    owner([{ id: 'f1', filePath: filesA }]);
    owner([{ id: 'a1', filePath: agentDoc }]);
    dirty(agentDoc);
    expect(hasUnsavedOrUnsyncedTabs(listWindowEditorTabs())).toBe(true);
  });

  it('saves dirty Files and Agent tabs, with a clean active Files tab, before closing', async () => {
    const files = owner([{ id: 'f1', filePath: filesA }, { id: 'f2', filePath: filesB }, { id: 'f3', filePath: '/ws/clean.md' }]);
    const agent = owner([{ id: 'a1', filePath: agentDoc }]);
    dirty(filesA);
    dirty(filesB);
    dirty(agentDoc);
    const { ask, run } = close({ unsaved: 'save' });

    expect(await run()).toBe('close-window-save');
    expect(files.saved).toEqual(['f1', 'f2']);
    expect(agent.saved).toEqual(['a1']);
    expect(ask.asked).toEqual(['unsaved']);
  });

  it('saves a tab opened and edited while an earlier save was still running', async () => {
    const files = owner([{ id: 'f1', filePath: filesA }], {
      onSave: (tabId) => {
        if (tabId !== 'f1') return;
        files.tabs.push({ id: 'f-new', filePath: newTab });
        dirty(newTab);
      },
    });
    dirty(filesA);

    expect(await close({ unsaved: 'save' }).run()).toBe('close-window-save');
    expect(files.saved).toEqual(['f1', 'f-new']);
    expect(isDirty(newTab)).toBe(false);
  });

  it('keeps the window open when a dirty tab fails to save or its owner cannot save it', async () => {
    owner([{ id: 'f1', filePath: filesA }], { failing: ['f1'] });
    dirty(filesA);
    expect(await close({ unsaved: 'save' }).run()).toBeNull();
    expect(isDirty(filesA)).toBe(true);

    unregister.splice(0).forEach((fn) => fn());
    owner([{ id: 'a1', filePath: agentDoc }], { canSave: false });
    dirty(agentDoc);
    expect(await close({ unsaved: 'save' }).run()).toBeNull();
  });

  it('keeps the window open when the prompt is dismissed, and discards only on an explicit choice', async () => {
    const files = owner([{ id: 'f1', filePath: filesA }]);
    dirty(filesA);

    expect(await close({ unsaved: 'cancel' }).run()).toBeNull();
    expect(await close({ unsaved: 'discard' }).run()).toBe('close-window-discard');
    expect(files.saved).toEqual([]);
  });

  it('asks about an inactive Pages document with unconfirmed edits after the file tabs are saved', async () => {
    owner([{ id: 'f1', filePath: filesA }]);
    owner([{ id: 'p1', filePath: shared }]);
    dirty(filesA);
    store.set(collabConnectionStatusAtom(shared), 'offline-unsynced' as never);

    const keep = close({ unsaved: 'save', unsynced: false });
    expect(await keep.run()).toBeNull();
    expect(keep.ask.asked).toEqual(['unsaved', 'unsynced']);

    const leave = close({ unsynced: true });
    expect(await leave.run()).toBe('close-window-discard');
    expect(leave.ask.asked).toEqual(['unsynced']);
  });

  it('refuses to close when an editor is edited while the shared-document prompt is up', async () => {
    const files = owner([{ id: 'f1', filePath: filesA }, { id: 'f2', filePath: filesB }]);
    owner([{ id: 'p1', filePath: shared }]);
    dirty(filesA);
    store.set(collabConnectionStatusAtom(shared), 'offline-unsynced' as never);

    const action = await runUnsavedCloseFlow({
      getTabs: listWindowEditorTabs,
      askUnsaved: async () => 'save',
      askUnsynced: async () => { dirty(filesB); return true; },
      saveDirtyTabs: saveDirtyWindowTabs,
    });
    expect(files.saved).toEqual(['f1']);
    expect(action).toBeNull();
  });

  it('does not discard a local edit made while only a shared document was being confirmed', async () => {
    const files = owner([{ id: 'f1', filePath: filesA }]);
    owner([{ id: 'p1', filePath: shared }]);
    store.set(collabConnectionStatusAtom(shared), 'offline-unsynced' as never);

    const action = await runUnsavedCloseFlow({
      getTabs: listWindowEditorTabs,
      askUnsaved: async () => 'discard',
      askUnsynced: async () => { dirty(filesA); return true; },
      saveDirtyTabs: saveDirtyWindowTabs,
    });
    expect(action).toBeNull();
    expect(files.saved).toEqual([]);
    expect(isDirty(filesA)).toBe(true);
  });

  it("does not let Don't Save cover a tab that became dirty after the choice", async () => {
    owner([{ id: 'f1', filePath: filesA }, { id: 'f2', filePath: filesB }]);
    owner([{ id: 'p1', filePath: shared }]);
    dirty(filesA);
    store.set(collabConnectionStatusAtom(shared), 'offline-unsynced' as never);

    const coveredOnly = await runUnsavedCloseFlow({
      getTabs: listWindowEditorTabs,
      askUnsaved: async () => 'discard',
      askUnsynced: async () => true,
      saveDirtyTabs: saveDirtyWindowTabs,
    });
    expect(coveredOnly).toBe('close-window-discard');

    const widened = await runUnsavedCloseFlow({
      getTabs: listWindowEditorTabs,
      askUnsaved: async () => 'discard',
      askUnsynced: async () => { dirty(filesB); return true; },
      saveDirtyTabs: saveDirtyWindowTabs,
    });
    expect(widened).toBeNull();
  });

  it.each([
    ['finishes', true, 'close-window-save'],
    ['fails', false, null],
  ] as const)('waits for the save an editor started as it unmounted (project switch), and closes only if it %s', async (_label, succeeds, expected) => {
    owner([{ id: 'f1', filePath: filesA }]);
    dirty(filesA);
    // The Agent editor unmounts during the close: it leaves the inventory and
    // starts its own save of the dirty tab, as TabContent's cleanup does.
    const agent = { listTabs: () => [{ id: 'a1', filePath: agentDoc }], saveTab: async () => {} };
    const stop = registerWindowEditorOwner(agent);
    dirty(agentDoc);
    stop();
    let finish!: () => void;
    trackWindowSave(agentDoc, new Promise<void>((resolve, reject) => {
      finish = () => {
        if (succeeds) {
          store.set(editorDirtyAtom(makeEditorKey(agentDoc)), false);
          resolve();
        } else {
          reject(new Error('disk full'));
        }
      };
    }));

    let settled = false;
    const result = close({ unsaved: 'save' }).run().then((action) => { settled = true; return action; });
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(settled).toBe(false);
    finish();
    expect(await result).toBe(expected);
  });

  it('remembers an unmounting editor whose save failed while another save was running', async () => {
    const stopAgent = registerWindowEditorOwner({ listTabs: () => [{ id: 'a1', filePath: agentDoc }], saveTab: async () => {} });
    unregister.push(stopAgent);
    owner([{ id: 'f1', filePath: filesA }], {
      onSave: () => {
        // The Agent editor unmounts while f1 is saving; its own save fails.
        stopAgent();
        store.set(editorDirtyAtom(makeEditorKey(agentDoc)), false);
        trackWindowSave(agentDoc, Promise.reject(new Error('disk full')));
      },
    });
    dirty(filesA);
    dirty(agentDoc);

    expect(await close({ unsaved: 'save' }).run()).toBeNull();
    // A later close still knows, until Don't Save covers it.
    const again = close({ unsaved: 'save' });
    expect(await again.run()).toBeNull();
    expect(again.ask.asked).toEqual(['unsaved']);
    expect(await close({ unsaved: 'discard' }).run()).toBe('close-window-discard');
    const after = close({ unsaved: 'cancel' });
    expect(await after.run()).toBe('close-window-discard');
    expect(after.ask.asked).toEqual([]);
  });

  it('waits for and counts a save an editor started while the shared-document prompt was up', async () => {
    owner([{ id: 'p1', filePath: shared }]);
    store.set(collabConnectionStatusAtom(shared), 'offline-unsynced' as never);

    const action = await runUnsavedCloseFlow({
      getTabs: listWindowEditorTabs,
      askUnsaved: async () => 'discard',
      askUnsynced: async () => {
        trackWindowSave(agentDoc, new Promise<void>((_, reject) => setTimeout(() => reject(new Error('disk full')), 5)));
        return true;
      },
      saveDirtyTabs: saveDirtyWindowTabs,
    });
    expect(action).toBeNull();
    expect(await close({ unsaved: 'discard', unsynced: true }).run()).toBe('close-window-discard');
  });

  it('keeps the window marked edited while an unmounted editor save is pending or failed', async () => {
    // The only dirty editor unmounts; its tabs leave the inventory.
    const stop = registerWindowEditorOwner({ listTabs: () => [{ id: 'a1', filePath: agentDoc }], saveTab: async () => {} });
    dirty(agentDoc);
    stop();
    store.set(editorDirtyAtom(makeEditorKey(agentDoc)), false);
    let fail!: () => void;
    trackWindowSave(agentDoc, new Promise<void>((_, reject) => { fail = () => reject(new Error('disk full')); }));

    // What App sends to main as the window's edited flag, which main's close
    // handler requires before it asks.
    expect(hasUnsavedWindowChanges()).toBe(true);
    fail();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(hasUnsavedWindowChanges()).toBe(true);

    expect(await close({ unsaved: 'discard' }).run()).toBe('close-window-discard');
    expect(hasUnsavedWindowChanges()).toBe(false);
  });

  it('clears the edited flag once an unmounted editor save succeeds', async () => {
    let finish!: () => void;
    trackWindowSave(agentDoc, new Promise<void>((resolve) => { finish = resolve; }));
    expect(hasUnsavedWindowChanges()).toBe(true);
    finish();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(hasUnsavedWindowChanges()).toBe(false);
  });

  it('forgets an owner that unmounted, as on a project switch', () => {
    const stop = registerWindowEditorOwner({ listTabs: () => [{ id: 'x', filePath: agentDoc }], saveTab: async () => {} });
    dirty(agentDoc);
    expect(hasUnsavedOrUnsyncedTabs(listWindowEditorTabs())).toBe(true);
    stop();
    expect(listWindowEditorTabs()).toEqual([]);
  });
});
