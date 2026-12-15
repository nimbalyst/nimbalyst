// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { store, editorDirtyAtom, makeEditorKey } from '@nimbalyst/runtime/store';
import { hasUnsavedOrUnsyncedTabs } from '../windowEditedState';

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
