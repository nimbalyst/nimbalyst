// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createSharedMcpServer } from '../httpServer';
import { dispatchMetaAgentTool, setMetaAgentToolFns } from '../metaAgentServer';
import * as editorTools from '../tools/editorToolHandlers';
import * as interactiveTools from '../tools/interactiveToolHandlers';
import * as trackerTools from '../tools/trackerToolHandlers';
import { getTrackerSchemaScopeWorkspace } from '../../services/tracker/trackerSchemaScope';
import { documentServices } from '../../window/WindowManager';
import { clearWorktreeIdentityCache } from '../../utils/workspaceDetection';

/**
 * The dispatcher is where the caller's workspace spelling used to be thrown
 * away: a worktree caller was canonicalized to its parent's realpath, which is
 * a string no window and no session row is keyed by
 * (https://github.com/nimbalyst/nimbalyst/issues/1551).
 *
 * Real directories and a real symlink, because the behavior under test is
 * `realpath`'s.
 */
function createFixture() {
  const tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nim-dispatch-ws-')));
  const realRoot = path.join(tmpRoot, 'real');
  const project = path.join(realRoot, 'project');
  fs.mkdirSync(project, { recursive: true });
  fs.symlinkSync(realRoot, path.join(tmpRoot, 'link'), 'junction');

  const aliasProject = path.join(tmpRoot, 'link', 'project');
  const worktree = path.join(tmpRoot, 'link', 'project_worktrees', 'feature');
  const registrationDir = path.join(aliasProject, '.git', 'worktrees', 'feature');
  fs.mkdirSync(registrationDir, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${registrationDir}\n`);
  fs.writeFileSync(path.join(registrationDir, 'gitdir'), `${path.join(worktree, '.git')}\n`);

  return { tmpRoot, aliasProject, worktree, canonical: fs.realpathSync.native(project) };
}

describe('dispatchMetaAgentTool workspace resolution (#1551)', () => {
  let fixture: ReturnType<typeof createFixture>;
  const seen: Array<{ tool: string; workspaceId: string }> = [];

  beforeEach(() => {
    clearWorktreeIdentityCache();
    seen.length = 0;
    fixture = createFixture();

    const record = (tool: string) => async (_sessionId: string, workspaceId: string) => {
      seen.push({ tool, workspaceId });
      return '{}';
    };
    setMetaAgentToolFns({
      listWorktrees: record('list_worktrees'),
      createSession: record('create_session'),
      spawnSession: record('spawn_session'),
      getSessionStatus: record('get_session_status'),
      getSessionResult: record('get_session_result'),
      listQueuedPrompts: record('list_queued_prompts'),
      sendPrompt: record('send_prompt'),
      notifyUser: record('notify_user'),
      respondToPrompt: record('respond_to_prompt'),
      listSpawnedSessions: record('list_spawned_sessions'),
    } as any);
  });

  afterEach(() => {
    clearWorktreeIdentityCache();
    fs.rmSync(fixture.tmpRoot, { recursive: true, force: true });
  });

  it('hands a worktree caller the parent project as the user opened it, not its realpath', async () => {
    await dispatchMetaAgentTool('spawn_session', 'caller', fixture.worktree, { prompt: 'go' });

    expect(seen).toEqual([{ tool: 'spawn_session', workspaceId: fixture.aliasProject }]);
    expect(seen[0].workspaceId).not.toBe(fixture.canonical);
  });

  it('applies the same resolution to every session tool, prefix included', async () => {
    await dispatchMetaAgentTool('mcp__nimbalyst-host__create_session', 'caller', fixture.worktree, {});
    await dispatchMetaAgentTool('list_spawned_sessions', 'caller', fixture.worktree, {});
    await dispatchMetaAgentTool('get_session_status', 'caller', fixture.worktree, { sessionId: 'child' });

    expect(seen.map((call) => call.workspaceId)).toEqual([
      fixture.aliasProject,
      fixture.aliasProject,
      fixture.aliasProject,
    ]);
  });

  it('leaves a plain project caller on its own spelling', async () => {
    await dispatchMetaAgentTool('spawn_session', 'caller', fixture.aliasProject, { prompt: 'go' });

    expect(seen[0].workspaceId).toBe(fixture.aliasProject);
  });
});

/**
 * Tracker rows are keyed by the project, so a worktree session has to reach its
 * parent project's items (https://github.com/nimbalyst/nimbalyst/issues/2310).
 */
describe('tracker tools workspace resolution (#2310)', () => {
  let fixture: ReturnType<typeof createFixture>;

  beforeEach(() => {
    clearWorktreeIdentityCache();
    fixture = createFixture();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    documentServices.clear();
    clearWorktreeIdentityCache();
    fs.rmSync(fixture.tmpRoot, { recursive: true, force: true });
  });

  async function callTool(workspacePath: string, name: string, args: Record<string, unknown> = {}) {
    const server = createSharedMcpServer(workspacePath, 'session-1');
    const client = new Client({ name: 'worktree-test', version: '1' });
    const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverWire);
      await client.connect(clientWire);
      return await client.callTool({ name, arguments: args });
    } finally {
      await client.close();
      await server.close();
    }
  }

  it('lists the parent project items from a worktree session', async () => {
    documentServices.set(fixture.aliasProject, {
      listTrackerItems: async () => [{
        id: 'tsk_1',
        type: 'task',
        typeTags: ['task'],
        title: 'Created in the project',
        status: 'to-do',
        workspace: fixture.aliasProject,
      }],
    } as any);

    const result = await callTool(fixture.worktree, 'tracker_list');

    const payload = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(payload.structured.count).toBe(1);
    expect(payload.structured.items[0].id).toBe('tsk_1');
  });

  // The position of the workspace argument differs between the handlers.
  it.each([
    ['tracker_list', 'handleTrackerList', 1],
    ['tracker_ready', 'handleTrackerReady', 1],
    ['work_radar', 'handleWorkRadar', 1],
    ['tracker_get', 'handleTrackerGet', 1],
    ['tracker_list_types', 'handleTrackerListTypes', 1],
    ['tracker_define_type', 'handleTrackerDefineType', 1],
    ['tracker_delete_type', 'handleTrackerDeleteType', 1],
    ['tracker_create', 'handleTrackerCreate', 1],
    ['tracker_update', 'handleTrackerUpdate', 1],
    ['tracker_link_session', 'handleTrackerLinkSession', 2],
    ['tracker_unlink_session', 'handleTrackerUnlinkSession', 2],
    ['tracker_link_file', 'handleTrackerLinkFile', 2],
    ['tracker_add_comment', 'handleTrackerAddComment', 1],
    ['tracker_importer_list', 'handleTrackerImporterList', 1],
    ['tracker_importer_search', 'handleTrackerImporterSearch', 1],
    ['tracker_import', 'handleTrackerImport', 1],
    ['tracker_resnapshot', 'handleTrackerResnapshot', 1],
    ['tracker_get_by_urn', 'handleTrackerGetByUrn', 1],
  ] as const)('runs %s, and its schema lookups, against the parent project', async (tool, handler, position) => {
    let schemaScope: string | undefined;
    const spy = vi.spyOn(trackerTools, handler).mockImplementation((async () => {
      schemaScope = getTrackerSchemaScopeWorkspace();
      return { content: [{ type: 'text', text: 'ok' }], isError: false };
    }) as any);

    await callTool(fixture.worktree, tool);

    expect((spy.mock.calls[0] as unknown[])[position]).toBe(fixture.aliasProject);
    expect(schemaScope).toBe(fixture.aliasProject);
  });

  it('leaves a plain project session on its own spelling', async () => {
    const spy = vi.spyOn(trackerTools, 'handleTrackerList')
      .mockResolvedValue({ content: [{ type: 'text', text: 'ok' }], isError: false });

    await callTool(fixture.aliasProject, 'tracker_list');
    await callTool(`${fixture.aliasProject}/`, 'tracker_list');

    expect(spy.mock.calls.map((call) => call[1])).toEqual([fixture.aliasProject, `${fixture.aliasProject}/`]);
  });

  it('keeps the worktree for tools that act on its files and git state', async () => {
    const done = { content: [{ type: 'text', text: 'ok' }], isError: false };
    const applyDiff = vi.spyOn(editorTools, 'handleApplyDiff').mockResolvedValue(done as any);
    const commit = vi.spyOn(interactiveTools, 'handleGitCommitProposal').mockResolvedValue(done as any);

    await callTool(fixture.worktree, 'applyDiff');
    await callTool(fixture.worktree, 'developer_git_commit_proposal');

    expect(applyDiff.mock.calls[0][2]).toBe(fixture.worktree);
    expect(commit.mock.calls[0][2]).toBe(fixture.worktree);
  });
});
