// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DocumentModel } from '../DocumentModel';
import { DocumentModelRegistry, createHistoryAdapters } from '../DocumentModelRegistry';
import type { DocumentBackingStore } from '../types';

function createMockStore(): DocumentBackingStore & { dispose: () => void } {
  return {
    load: vi.fn(async () => ''),
    save: vi.fn(async () => {}),
    onExternalChange: vi.fn(() => () => {}),
    dispose: vi.fn(),
  };
}

describe('DocumentModelRegistry', () => {
  beforeEach(() => {
    DocumentModelRegistry.clear();
    // Override factory to use mock stores
    DocumentModelRegistry.setModelFactory((filePath: string) => {
      return new DocumentModel(filePath, createMockStore(), {
        autosaveInterval: 0, // Disable for tests
        getPendingTags: async () => [],
        updateTagStatus: async () => {},
      });
    });
  });

  afterEach(() => {
    DocumentModelRegistry.clear();
    DocumentModelRegistry.setModelFactory(null);
  });

  it('creates a new model on first getOrCreate', () => {
    const { model, handle } = DocumentModelRegistry.getOrCreate('/test/a.md');
    expect(model).toBeInstanceOf(DocumentModel);
    expect(model.filePath).toBe('/test/a.md');
    expect(handle.id).toBeDefined();
    handle.detach();
  });

  it('reuses existing model on second getOrCreate', () => {
    const { model: m1, handle: h1 } = DocumentModelRegistry.getOrCreate('/test/a.md');
    const { model: m2, handle: h2 } = DocumentModelRegistry.getOrCreate('/test/a.md');
    expect(m1).toBe(m2);
    expect(m1.getAttachCount()).toBe(2);
    h1.detach();
    h2.detach();
  });

  it('normalizes paths (double slashes)', () => {
    const { model: m1, handle: h1 } = DocumentModelRegistry.getOrCreate('/test//a.md');
    const { model: m2, handle: h2 } = DocumentModelRegistry.getOrCreate('/test/a.md');
    expect(m1).toBe(m2);
    h1.detach();
    h2.detach();
  });

  it('preserves virtual:// URI scheme without collapsing // to /', () => {
    const uri = 'virtual://com.nimbalyst.browser/tab-1?url=https%3A%2F%2Fexample.com';
    const { model, handle } = DocumentModelRegistry.getOrCreate(uri);
    expect(model.filePath).toBe(uri);
    expect(DocumentModelRegistry.has(uri)).toBe(true);
    expect(DocumentModelRegistry.get(uri)).toBe(model);
    handle.detach();
  });

  it('keeps a trailing slash in a virtual tab query as part of its identity', () => {
    const uri = 'virtual://reader/page?next=';
    const withSlash = DocumentModelRegistry.getOrCreate(uri + '/');
    const withoutSlash = DocumentModelRegistry.getOrCreate(uri);
    expect(withSlash.model.filePath).toBe(uri + '/');
    expect(withSlash.model).not.toBe(withoutSlash.model);
    withSlash.handle.detach();
    withoutSlash.handle.detach();
  });

  it('reuses the same model for a doubled slash after a Windows drive letter', () => {
    const doubled = DocumentModelRegistry.getOrCreate('C://work/note.md');
    const canonical = DocumentModelRegistry.getOrCreate('C:/work/note.md');
    expect(doubled.model.filePath).toBe('C:/work/note.md');
    expect(doubled.model).toBe(canonical.model);
    doubled.handle.detach();
    canonical.handle.detach();
  });

  it('disposes model when ref count reaches zero via release', () => {
    const { model, handle } = DocumentModelRegistry.getOrCreate('/test/a.md');
    expect(DocumentModelRegistry.has('/test/a.md')).toBe(true);

    DocumentModelRegistry.release('/test/a.md', handle);
    expect(DocumentModelRegistry.has('/test/a.md')).toBe(false);
  });

  it('does not dispose model if other refs remain', () => {
    const { handle: h1 } = DocumentModelRegistry.getOrCreate('/test/a.md');
    const { handle: h2 } = DocumentModelRegistry.getOrCreate('/test/a.md');

    DocumentModelRegistry.release('/test/a.md', h1);
    expect(DocumentModelRegistry.has('/test/a.md')).toBe(true);

    DocumentModelRegistry.release('/test/a.md', h2);
    expect(DocumentModelRegistry.has('/test/a.md')).toBe(false);
  });

  it('get() returns null for non-existent path', () => {
    expect(DocumentModelRegistry.get('/test/nope.md')).toBeNull();
  });

  it('get() returns model for existing path', () => {
    const { model, handle } = DocumentModelRegistry.getOrCreate('/test/a.md');
    expect(DocumentModelRegistry.get('/test/a.md')).toBe(model);
    handle.detach();
  });

  it('getRegisteredPaths returns all active paths', () => {
    const { handle: h1 } = DocumentModelRegistry.getOrCreate('/test/a.md');
    const { handle: h2 } = DocumentModelRegistry.getOrCreate('/test/b.md');

    const paths = DocumentModelRegistry.getRegisteredPaths();
    expect(paths).toContain('/test/a.md');
    expect(paths).toContain('/test/b.md');
    expect(paths).toHaveLength(2);

    h1.detach();
    h2.detach();
  });

  it('flushAll flushes all dirty models', async () => {
    const { model: m1, handle: h1 } = DocumentModelRegistry.getOrCreate('/test/a.md');
    const { model: m2, handle: h2 } = DocumentModelRegistry.getOrCreate('/test/b.md');

    const save1 = vi.fn();
    const save2 = vi.fn();
    h1.onSaveRequested(save1);
    h2.onSaveRequested(save2);

    h1.setDirty(true);
    // h2 is not dirty

    await DocumentModelRegistry.flushAll();

    expect(save1).toHaveBeenCalledTimes(1);
    expect(save2).not.toHaveBeenCalled();

    h1.detach();
    h2.detach();
  });

  it('clear() disposes all models', () => {
    const { handle: h1 } = DocumentModelRegistry.getOrCreate('/test/a.md');
    const { handle: h2 } = DocumentModelRegistry.getOrCreate('/test/b.md');

    DocumentModelRegistry.clear();
    expect(DocumentModelRegistry.getRegisteredPaths()).toHaveLength(0);
  });

  describe('rename', () => {
    it('re-keys the registry entry without creating a new model', () => {
      const { model: original, handle } = DocumentModelRegistry.getOrCreate('/test/old.md');
      handle.setDirty(true);

      expect(DocumentModelRegistry.rename('/test/old.md', '/test/new.md')).toBe(true);

      expect(DocumentModelRegistry.has('/test/old.md')).toBe(false);
      expect(DocumentModelRegistry.has('/test/new.md')).toBe(true);
      // Same model object -- dirty buffer preserved
      expect(DocumentModelRegistry.get('/test/new.md')).toBe(original);
      expect(original.isDirty()).toBe(true);
      expect(original.filePath).toBe('/test/new.md');

      handle.detach();
    });

    it('is a no-op when the file is not open', () => {
      expect(DocumentModelRegistry.rename('/test/not-open.md', '/test/other.md')).toBe(false);
      expect(DocumentModelRegistry.has('/test/other.md')).toBe(false);
    });

    it('existing getOrCreate after rename returns the same model', () => {
      const { model: original, handle } = DocumentModelRegistry.getOrCreate('/test/old.md');

      expect(DocumentModelRegistry.rename('/test/old.md', '/test/new.md')).toBe(true);

      // A second consumer opens the new path -- should get the existing model
      const { model: reacquired, handle: h2 } = DocumentModelRegistry.getOrCreate('/test/new.md');
      expect(reacquired).toBe(original);

      handle.detach();
      h2.detach();
    });

    it('releases a renamed model even when the caller still passes the old path', () => {
      const { handle } = DocumentModelRegistry.getOrCreate('/test/old.md');

      expect(DocumentModelRegistry.rename('/test/old.md', '/test/new.md')).toBe(true);
      DocumentModelRegistry.release('/test/old.md', handle);

      expect(DocumentModelRegistry.has('/test/new.md')).toBe(false);
    });

    it('refuses to overwrite an already-open destination model', () => {
      const { model: source, handle: h1 } = DocumentModelRegistry.getOrCreate('/test/source.md');
      const { model: destination, handle: h2 } = DocumentModelRegistry.getOrCreate('/test/destination.md');

      expect(DocumentModelRegistry.rename('/test/source.md', '/test/destination.md')).toBe(false);

      expect(DocumentModelRegistry.get('/test/source.md')).toBe(source);
      expect(DocumentModelRegistry.get('/test/destination.md')).toBe(destination);
      expect(source.filePath).toBe('/test/source.md');
      expect(destination.filePath).toBe('/test/destination.md');

      h1.detach();
      h2.detach();
    });
  });

  describe('history adapters', () => {
    const originalApi = (globalThis as { window?: unknown }).window;

    function stubHistoryApi(history: unknown): void {
      (globalThis as { window?: unknown }).window = { electronAPI: { history, invoke: vi.fn() } };
    }

    afterEach(() => {
      (globalThis as { window?: unknown }).window = originalApi;
    });

    /**
     * Absence and transport failure must not share a return value. A swallowed
     * `updateTagStatus` failure reads as a completed review, so resolution tears
     * the session down while the tag is still pending -- reopening the file then
     * finds an invisible diff (NIM-5359, defect I).
     */
    it('propagates a typed failure instead of reporting success or emptiness', async () => {
      stubHistoryApi({
        getPendingTags: vi.fn(async () => { throw new Error('history db busy'); }),
        updateTagStatus: vi.fn(async () => { throw new Error('history db busy'); }),
      });
      const adapters = createHistoryAdapters();

      await expect(adapters.getPendingTags('/test/a.md')).rejects.toMatchObject({
        name: 'HistoryAdapterError',
        operation: 'getPendingTags',
      });
      await expect(adapters.updateTagStatus('/test/a.md', 'tag-1', 'reviewed')).rejects.toMatchObject({
        name: 'HistoryAdapterError',
        operation: 'updateTagStatus',
      });
    });

    it('still treats a missing history API as ordinary absence', async () => {
      stubHistoryApi(undefined);
      const adapters = createHistoryAdapters();

      await expect(adapters.getPendingTags('/test/a.md')).resolves.toEqual([]);
      await expect(adapters.updateTagStatus('/test/a.md', 'tag-1', 'reviewed')).resolves.toBeUndefined();
    });
  });
});
