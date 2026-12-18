// @vitest-environment node
import * as path from 'path';
import { mkdir, writeFile } from 'node:fs/promises';
import { app, type BrowserWindow as ElectronWindow } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildExtensionFindFilesPlan } from '../extensionFindFilesPlan';
import { windowStates, windows } from '../../window/windowState';
import type { WindowState } from '../../types';

type TestHandler = (event: { sender: unknown }, workspacePath: string, worktreePath?: string) => Promise<unknown>;
type CatalogChangeListener = (change: 'ownership' | 'catalog', workspacePath: string) => void;

const {
  handlers, findWindowIdForWorkspacePath, getBackendToolCatalogForWorkspace, fromWebContents, setTranscriptToolChangeListener,
} = vi.hoisted(() => ({
  handlers: new Map<string, TestHandler>(),
  findWindowIdForWorkspacePath: vi.fn(async (_workspacePath: string) => 1),
  getBackendToolCatalogForWorkspace: vi.fn(async (workspacePath: string) => ({
    workspacePath: workspacePath.replace(/\/worktree$/, ''),
    tools: [{ name: 'fixture.inspect', extensionId: 'other.fixture' }],
  })),
  fromWebContents: vi.fn<() => ElectronWindow | null>(),
  setTranscriptToolChangeListener: vi.fn<(listener: CatalogChangeListener) => void>(),
}));

vi.mock('electron', async () => ({
  app: (await import('../../../../test-stubs/privateUserData')).testApp,
  BrowserWindow: { fromWebContents, getAllWindows: () => [] },
}));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (name: string, handler: TestHandler) => handlers.set(name, handler),
  safeOn: vi.fn(),
}));
vi.mock('../../mcp/mcpWorkspaceResolver', () => ({
  findWindowIdForWorkspacePath,
  getBackendToolCatalogForWorkspace,
  resolveBackendWorkspacePath: vi.fn(async (worktreePath: string) => worktreePath.replace(/\/worktree$/, '')),
  setTranscriptToolChangeListener,
}));
vi.mock('../../extensions/extensionDevRebuild', () => ({
  rebuildExtensionForDev: async (
    request: { extensionId: string; extensionPath: string },
    deps: { broadcastReload: (request: { extensionId: string; extensionPath: string }) => Promise<void> },
  ) => {
    await deps.broadcastReload(request);
    return { success: true };
  },
}));

describe('buildExtensionFindFilesPlan', () => {
  const workspacePath = path.resolve('/tmp/workspace');

  it('scopes scans to the literal directory prefix before the first glob', () => {
    const plan = buildExtensionFindFilesPlan(
      workspacePath,
      'nimbalyst-local/automations/*.md'
    );

    expect(plan.normalizedPattern).toBe('nimbalyst-local/automations/*.md');
    expect(plan.scanRoot).toBe(path.join(workspacePath, 'nimbalyst-local', 'automations'));
  });

  it('keeps the workspace root when the pattern starts with a glob', () => {
    const plan = buildExtensionFindFilesPlan(workspacePath, '**/*.md');

    expect(plan.scanRoot).toBe(workspacePath);
  });

  it('stops at the first globbed segment and keeps only the static prefix', () => {
    const plan = buildExtensionFindFilesPlan(
      workspacePath,
      'src/*/fixtures/*.json'
    );

    expect(plan.scanRoot).toBe(path.join(workspacePath, 'src'));
  });

  it('normalizes windows separators before deriving the scan root', () => {
    const plan = buildExtensionFindFilesPlan(
      workspacePath,
      'nimbalyst-local\\automations\\*.md'
    );

    expect(plan.normalizedPattern).toBe('nimbalyst-local/automations/*.md');
    expect(plan.scanRoot).toBe(path.join(workspacePath, 'nimbalyst-local', 'automations'));
  });
});

describe('extensions:owns-tool-window', () => {
  afterEach(() => {
    windows.delete(1);
    windows.delete(2);
    windowStates.delete(1);
    windowStates.delete(2);
    vi.restoreAllMocks();
  });

  it('confirms only the tool renderer even when two windows host the project', async () => {
    const { registerExtensionHandlers } = await import('../ExtensionHandlers');
    const project = '/workspace/project';
    const send = vi.fn();
    const primary = { id: 1, isDestroyed: () => false, webContents: { send } } as unknown as ElectronWindow;
    const secondary = { id: 2, isDestroyed: () => false, webContents: { send: vi.fn() } } as unknown as ElectronWindow;
    for (const window of [primary, secondary]) {
      windows.set(window.id, window);
      windowStates.set(window.id, { mode: 'workspace', workspacePath: project } as WindowState);
    }
    fromWebContents.mockReturnValue(secondary);
    registerExtensionHandlers();
    const handler = handlers.get('extensions:owns-tool-window')!;

    await expect(handler({ sender: {} }, project)).resolves.toBe(false);
    fromWebContents.mockReturnValue(primary);
    await expect(handler({ sender: {} }, project)).resolves.toBe(true);
    expect(findWindowIdForWorkspacePath).toHaveBeenCalledWith(project);
    await expect(handler({ sender: {} }, '/unrelated')).resolves.toBe(false);
    expect(findWindowIdForWorkspacePath).toHaveBeenCalledTimes(2);
    await expect(handler({ sender: {} }, project, `${project}/worktree`)).resolves.toBe(true);
    expect(findWindowIdForWorkspacePath).toHaveBeenLastCalledWith(`${project}/worktree`);
    await expect(handler({ sender: {} }, project, '/another/worktree')).resolves.toBe(false);
    const catalog = handlers.get('extensions:backend-transcript-tool-catalog')!;
    const worktree = `${project}/worktree`;
    windowStates.get(primary.id)!.additionalWorkspacePaths = [worktree];
    await expect(catalog({ sender: {} }, worktree)).resolves.toEqual({
      workspacePath: path.resolve(project),
      names: ['fixture.inspect'],
    });
    await expect(catalog({ sender: {} }, '/unrelated')).rejects.toThrow('not open');
    expect(getBackendToolCatalogForWorkspace).toHaveBeenCalledExactlyOnceWith(worktree);
    setTranscriptToolChangeListener.mock.lastCall![0]('catalog', worktree);
    setTranscriptToolChangeListener.mock.lastCall![0]('ownership', worktree);
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledWith('extensions:transcript-tool-catalog-changed', 'catalog', path.resolve(project));
      expect(send).toHaveBeenCalledWith('extensions:transcript-tool-catalog-changed', 'ownership', path.resolve(project));
    });
  });
});

describe('Agent panel manifest discovery', () => {
  it('reads replacements after dev install or reload and forgets uninstalled extensions', async () => {
    const { getDiscoveredExtensionManifest, registerExtensionHandlers } = await import('../ExtensionHandlers');
    const extensionId = 'com.test.panel-lifecycle';
    const original = path.join(app.getPath('userData'), 'first', 'fixture');
    const replacement = path.join(app.getPath('userData'), 'second', 'fixture');
    const writeManifest = async (directory: string, title: string) => {
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, 'manifest.json'), JSON.stringify({
        id: extensionId, name: 'Panel lifecycle fixture', version: '1.0.0', main: 'index.js',
        contributions: {
          agentPanels: [{ id: 'inspector', title, icon: 'dashboard', component: 'Inspector' }],
        },
      }));
    };
    const discoverTitle = async () =>
      (await getDiscoveredExtensionManifest(extensionId))?.contributions?.agentPanels?.[0]?.title;
    const event = { sender: {} };
    registerExtensionHandlers();
    const install = handlers.get('extensions:dev-install')!;
    const reload = handlers.get('extensions:dev-reload')!;
    const uninstall = handlers.get('extensions:dev-uninstall')!;

    await writeManifest(original, 'Original');
    await writeManifest(replacement, 'Replacement');
    await expect(install(event, original)).resolves.toMatchObject({ success: true });
    await expect(discoverTitle()).resolves.toBe('Original');
    await expect(install(event, replacement)).resolves.toMatchObject({ success: true });
    await expect(discoverTitle()).resolves.toBe('Replacement');

    await writeManifest(replacement, 'Reloaded');
    await expect(reload(event, extensionId, replacement)).resolves.toMatchObject({ success: true });
    await expect(discoverTitle()).resolves.toBe('Reloaded');
    await expect(uninstall(event, extensionId)).resolves.toMatchObject({ success: true });
    await expect(getDiscoveredExtensionManifest(extensionId)).resolves.toBeNull();
  });
});
