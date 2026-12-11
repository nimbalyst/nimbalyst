// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import {
  executeExtensionTool,
  registerExtensionTools,
  setEnsureEditorCallback,
  unregisterExtensionTools,
} from '../ExtensionAIToolsBridge';
import {
  createEditorAPIOwnerToken,
  getEditorAPI,
  registerEditorAPI,
  unregisterEditorAPI,
} from '../ExtensionEditorAPIRegistry';
import type { LoadedExtension } from '../types';

function makeExtension(tools: LoadedExtension['module']['aiTools']): LoadedExtension {
  return {
    manifest: {
      id: 'com.test.fixture',
      name: 'Fixture',
      version: '0.0.0',
      main: 'index.js',
    },
    module: { aiTools: tools },
    context: {
      manifest: {
        id: 'com.test.fixture',
        name: 'Fixture',
        version: '0.0.0',
        main: 'index.js',
      },
      extensionPath: '/tmp/fixture',
      services: {} as LoadedExtension['context']['services'],
      subscriptions: [],
    },
    enabled: true,
    dispose: async () => {},
  };
}

describe('ExtensionAIToolsBridge access modes', () => {
  afterEach(() => {
    unregisterExtensionTools('com.test.fixture');
    unregisterEditorAPI('/workspace/doc.fixture');
    setEnsureEditorCallback(async () => {}, () => {});
  });

  it('executes a qualified renderer tool only for the requested extension', async () => {
    let calls = 0;
    registerExtensionTools(makeExtension([{
      name: 'check_owner', description: 'Count calls', scope: 'global', access: { kind: 'filesystem' },
      handler: async () => { calls++; return { success: true }; },
    }]));
    const run = (expectedExtensionId: string) =>
      executeExtensionTool('fixture.check_owner', {}, { workspacePath: '/workspace', expectedExtensionId });
    expect((await run('com.test.other')).success).toBe(false);
    expect(calls).toBe(0);
    expect((await run('com.test.fixture')).success).toBe(true);
    expect(calls).toBe(1);
  });

  it('keeps identically named tools callable by owner through extension unload', async () => {
    const visits: string[] = [];
    for (const id of ['com.test.fixture', 'com.test.other']) {
      const extension = makeExtension([{
        name: 'shared.check', description: 'Record owner', scope: 'global', access: { kind: 'filesystem' },
        handler: async () => { visits.push(id); return { success: true }; },
      }]);
      extension.manifest.id = id;
      registerExtensionTools(extension);
    }
    try {
      for (const expectedExtensionId of ['com.test.fixture', 'com.test.other']) {
        await executeExtensionTool('shared.check', {}, { expectedExtensionId });
      }
      unregisterExtensionTools('com.test.other');
      await executeExtensionTool('shared.check', {}, {});
      expect(visits).toEqual(['com.test.fixture', 'com.test.other', 'com.test.fixture']);
    } finally {
      unregisterExtensionTools('com.test.other');
    }
  });

  it('does not mount or flush editors for filesystem tools with a filePath', async () => {
    let ensureCalls = 0;
    let releaseCalls = 0;
    let sawEditorAPI = false;

    setEnsureEditorCallback(
      async () => { ensureCalls++; },
      () => { releaseCalls++; }
    );

    registerExtensionTools(makeExtension([
      {
        name: 'read_disk',
        description: 'Read from disk',
        access: { kind: 'filesystem' },
        handler: async (_params, context) => {
          sawEditorAPI = context.editorAPI !== undefined;
          return { success: true };
        },
      },
    ]));

    const result = await executeExtensionTool(
      'fixture.read_disk',
      { filePath: '/workspace/doc.fixture' },
      { workspacePath: '/workspace', activeFilePath: '/workspace/doc.fixture' }
    );

    expect(result.success).toBe(true);
    expect(ensureCalls).toBe(0);
    expect(releaseCalls).toBe(0);
    expect(sawEditorAPI).toBe(false);
  });

  it('mounts editor-write tools and waits for the registered save callback', async () => {
    let ensureCalls = 0;
    let releaseCalls = 0;
    let saveCompleted = false;
    let sawEditorAPI = false;

    setEnsureEditorCallback(
      async (filePath) => {
        ensureCalls++;
        registerEditorAPI(filePath, { ready: true }, async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          saveCompleted = true;
        });
      },
      () => { releaseCalls++; }
    );

    registerExtensionTools(makeExtension([
      {
        name: 'write_editor',
        description: 'Write through editor',
        access: { kind: 'editor-write' },
        handler: async (_params, context) => {
          sawEditorAPI = context.editorAPI !== undefined;
          return { success: true };
        },
      },
    ]));

    const result = await executeExtensionTool(
      'fixture.write_editor',
      { filePath: '/workspace/doc.fixture' },
      { workspacePath: '/workspace', activeFilePath: '/workspace/doc.fixture' }
    );

    expect(result.success).toBe(true);
    expect(ensureCalls).toBe(1);
    expect(releaseCalls).toBe(1);
    expect(sawEditorAPI).toBe(true);
    expect(saveCompleted).toBe(true);
  });

  it('mounts editor-read tools but never flushes the editor', async () => {
    let ensureCalls = 0;
    let flushCalls = 0;
    let sawEditorAPI = false;

    setEnsureEditorCallback(
      async (filePath) => {
        ensureCalls++;
        registerEditorAPI(filePath, { ready: true }, async () => { flushCalls++; });
      },
      () => {}
    );

    registerExtensionTools(makeExtension([
      {
        name: 'read_editor',
        description: 'Inspect editor state without mutating it',
        access: { kind: 'editor-read' },
        handler: async (_params, context) => {
          sawEditorAPI = context.editorAPI !== undefined;
          return { success: true };
        },
      },
    ]));

    const result = await executeExtensionTool(
      'fixture.read_editor',
      { filePath: '/workspace/doc.fixture' },
      { workspacePath: '/workspace', activeFilePath: '/workspace/doc.fixture' }
    );

    expect(result.success).toBe(true);
    expect(ensureCalls).toBe(1);
    expect(sawEditorAPI).toBe(true);
    expect(flushCalls).toBe(0);
  });

  it('legacy readOnly tools map to editor-read (mount, no flush)', async () => {
    let flushCalls = 0;

    setEnsureEditorCallback(
      async (filePath) => {
        registerEditorAPI(filePath, { ready: true }, async () => { flushCalls++; });
      },
      () => {}
    );

    registerExtensionTools(makeExtension([
      {
        name: 'legacy_read',
        description: 'Legacy read-only tool',
        readOnly: true,
        handler: async () => ({ success: true }),
      },
    ]));

    const result = await executeExtensionTool(
      'fixture.legacy_read',
      { filePath: '/workspace/doc.fixture' },
      { workspacePath: '/workspace', activeFilePath: '/workspace/doc.fixture' }
    );

    expect(result.success).toBe(true);
    expect(flushCalls).toBe(0);
  });

  it('an undeclared tool still routes through the conflict-aware flush (compat default)', async () => {
    // The untrusted-developer guarantee: a tool that forgets to declare `access`
    // must not lose its writes (so legacy write tools keep working) AND its only
    // path to disk is the host's flush callback -- which is conflict-aware and
    // refuses to clobber an out-of-band write. Here we assert the routing: the
    // default mounts an editor and invokes the (single, host-owned) flush.
    let flushCalls = 0;

    setEnsureEditorCallback(
      async (filePath) => {
        registerEditorAPI(filePath, { ready: true }, async () => { flushCalls++; });
      },
      () => {}
    );

    registerExtensionTools(makeExtension([
      {
        name: 'undeclared',
        description: 'Tool with no access mode declared',
        handler: async () => ({ success: true }),
      },
    ]));

    const result = await executeExtensionTool(
      'fixture.undeclared',
      { filePath: '/workspace/doc.fixture' },
      { workspacePath: '/workspace', activeFilePath: '/workspace/doc.fixture' }
    );

    expect(result.success).toBe(true);
    expect(flushCalls).toBe(1);
  });
});

describe('ExtensionEditorAPIRegistry ownership', () => {
  const filePath = '/workspace/owned.fixture';

  afterEach(() => {
    unregisterEditorAPI(filePath);
  });

  it('ignores stale teardown and gives visible owners priority with hidden fallback', () => {
    const staleHiddenOwner = createEditorAPIOwnerToken('stale-hidden');
    const visibleOwner = createEditorAPIOwnerToken('visible');
    const currentHiddenOwner = createEditorAPIOwnerToken('current-hidden');
    const visibleAPI = { owner: 'visible' };
    const hiddenAPI = { owner: 'hidden' };

    registerEditorAPI(filePath, { owner: 'stale-hidden' }, undefined, {
      ownerToken: staleHiddenOwner,
      priority: 'hidden',
    });
    registerEditorAPI(filePath, visibleAPI, undefined, {
      ownerToken: visibleOwner,
      priority: 'visible',
    });
    unregisterEditorAPI(filePath, staleHiddenOwner);
    expect(getEditorAPI(filePath)).toBe(visibleAPI);

    registerEditorAPI(filePath, hiddenAPI, undefined, {
      ownerToken: currentHiddenOwner,
      priority: 'hidden',
    });
    expect(getEditorAPI(filePath)).toBe(visibleAPI);

    unregisterEditorAPI(filePath, visibleOwner);
    expect(getEditorAPI(filePath)).toBe(hiddenAPI);
  });

  it('resolves a tool\'s relative paths and backend calls against the calling session\'s project', async () => {
    // #1299: a tool ran with the session's project in its context, but its
    // filesystem resolved relative paths against the window's first project.
    const reads: string[] = [];
    const backendCalls: Array<string | undefined> = [];
    const extension = makeExtension([
      {
        name: 'read_relative',
        description: 'Read a relative path',
        access: { kind: 'filesystem' },
        handler: async (_params, context) => {
          await context.extensionContext.services.filesystem.readFile('notes/a.md');
          await context.extensionContext.services.filesystem.readFile('/abs/b.md');
          await context.extensionContext.services.ai!.callBackendTool('fixture.status', {});
          return { success: true };
        },
      },
    ]);
    extension.context.services = {
      filesystem: {
        readFile: async (path: string) => { reads.push(path); return ''; },
        writeFile: async () => {},
        fileExists: async () => true,
        findFiles: async () => [],
      },
      ai: {
        callBackendTool: async (_name: string, _args?: Record<string, unknown>, workspacePath?: string) => {
          backendCalls.push(workspacePath);
          return {};
        },
      },
    } as unknown as LoadedExtension['context']['services'];
    registerExtensionTools(extension);

    const result = await executeExtensionTool('fixture.read_relative', {}, { workspacePath: '/ws/b' });

    expect(result).toEqual(expect.objectContaining({ success: true }));
    expect(reads).toEqual(['/ws/b/notes/a.md', '/abs/b.md']);
    expect(backendCalls).toEqual(['/ws/b']);
  });
});
