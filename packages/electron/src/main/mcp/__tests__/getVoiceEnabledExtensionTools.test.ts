// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

// mcpWorkspaceResolver imports electron + WindowManager at the top. Mock them so
// the registry helpers can be exercised in a plain node test.
vi.mock('electron', () => ({ BrowserWindow: { fromId: vi.fn(() => null) } }));
vi.mock('../../window/WindowManager', () => ({ findWindowByWorkspace: vi.fn(() => null) }));

// The unknown-workspace path dynamically imports the database init + worktree
// store for worktree resolution. Stub them so the test does not load the whole
// (slow, native-binding) DB module graph -- otherwise it flakes on the 5s
// default timeout under parallel load.
vi.mock('../../database/initialize', () => ({ getDatabase: () => ({}) }));
vi.mock('../../services/WorktreeStore', () => ({
  createWorktreeStore: () => ({ getByPath: async () => null }),
}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  registerExtensionTools,
  getActiveExtensionShortNames,
  getActiveExtensionMcpServers,
  getVoiceEnabledExtensionTools,
  getAvailableExtensionTools,
  type ExtensionToolDefinition,
} from '../mcpWorkspaceResolver';

function tool(name: string, voiceAgent: boolean | undefined): ExtensionToolDefinition {
  return {
    name,
    description: `desc ${name}`,
    inputSchema: { type: 'object', properties: {} },
    extensionId: 'com.test.fixture',
    scope: 'global',
    voiceAgent,
  };
}

describe('getVoiceEnabledExtensionTools', () => {
  it('returns only the voiceAgent-flagged tools for a workspace', async () => {
    const ws = '/tmp/voice-tools-workspace';
    registerExtensionTools(
      ws,
      [tool('memory.search', true), tool('csv.get_schema', false), tool('plans.read', undefined)],
      new Map()
    );

    const voiceTools = await getVoiceEnabledExtensionTools(ws);
    expect(voiceTools.map((t) => t.name)).toEqual(['memory.search']);
  });

  it('returns an empty array for an unknown workspace or undefined path', async () => {
    expect(await getVoiceEnabledExtensionTools('/tmp/never-registered')).toEqual([]);
    expect(await getVoiceEnabledExtensionTools(undefined)).toEqual([]);
  });
});

// #1885: a required filePath on global tools made agents pass a folder as one.
describe('getAvailableExtensionTools filePath injection', () => {
  it('requires filePath only on editor-scoped tools', async () => {
    const ws = '/tmp/filepath-injection-workspace';
    const browser = { ...tool('browser_open_session', undefined), inputSchema: { type: 'object' as const, properties: { url: { type: 'string' } }, required: ['url'] } };
    const sheet = { ...tool('csv.read_range', undefined), scope: 'editor' as const };
    registerExtensionTools(ws, [browser, sheet], new Map());

    const [global, editor] = await getAvailableExtensionTools(ws, undefined);
    expect(global.inputSchema.required).toEqual(['url']);
    expect(global.inputSchema.properties.filePath).toBeDefined();
    expect(editor.inputSchema.required).toEqual(['filePath']);
  });
});

// #2081: a session's MCP config is built synchronously before any MCP
// connection has warmed the worktree -> project cache, so the first session in
// a worktree got no extension servers.
describe('getActiveExtensionShortNames for a worktree nobody has resolved yet', () => {
  it('maps the worktree to its project from the worktree\'s .git file', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ext-worktree-')));
    try {
      const project = path.join(root, 'repo');
      const worktree = path.join(root, 'repo_worktrees', 'first');
      fs.mkdirSync(path.join(project, '.git', 'worktrees', 'first'), { recursive: true });
      fs.mkdirSync(worktree, { recursive: true });
      fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(project, '.git', 'worktrees', 'first')}\n`);
      fs.writeFileSync(path.join(project, '.git', 'worktrees', 'first', 'commondir'), '../..\n');
      registerExtensionTools(project, [{ ...tool('excalidraw.draw', undefined), extensionId: 'com.nimbalyst.excalidraw', interactive: true }], new Map());

      expect(getActiveExtensionShortNames(worktree)).toEqual(['excalidraw']);
      expect(getActiveExtensionMcpServers(worktree)).toEqual([{ shortName: 'excalidraw', interactive: true }]);
      // The worktree store does not know this worktree (its lookup answers null).
      // Once that answer lands, later lookups must still advertise the same tools
      // the first one did, sync and async alike.
      await vi.waitFor(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(getActiveExtensionShortNames(worktree)).toEqual(['excalidraw']);
        expect((await getAvailableExtensionTools(worktree, undefined)).map((t) => t.name)).toEqual(['excalidraw.draw']);
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(getActiveExtensionShortNames(worktree)).toEqual(['excalidraw']);
      // The .git answer is cached: removing the file does not change it, so the
      // synchronous reads happened once for this path.
      fs.rmSync(path.join(worktree, '.git'));
      expect(getActiveExtensionShortNames(worktree)).toEqual(['excalidraw']);
      // A folder that is not a worktree still gets nothing, and does not throw.
      expect(getActiveExtensionShortNames(path.join(root, 'plain'))).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
