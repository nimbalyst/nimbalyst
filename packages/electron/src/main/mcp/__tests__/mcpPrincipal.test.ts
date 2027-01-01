// @vitest-environment node
//
// The server took the caller's session and project from the URL, under one token
// shared by every agent, so any agent could act as any session in any project.
// These run the real servers on loopback, over both transports.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  sessions: {} as Record<string, { provider: string; workspacePath: string }>,
  permission: vi.fn(async (..._args: unknown[]) => ({ content: [{ type: 'text', text: '{"behavior":"allow"}' }], isError: false })),
}));

vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: async (id: string) => h.sessions[id] ?? null },
}));
vi.mock('../tools/interactiveToolHandlers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/interactiveToolHandlers')>()),
  handleToolPermission: h.permission,
}));

import { McpConfigService, type McpConfigServiceDeps } from '@nimbalyst/runtime/ai/server/services/McpConfigService';
import { setProjectAskTools } from '../projectAskTools';
import { generateMcpAuthToken, mintMcpToken } from '../mcpAuth';
import { shutdownHttpServer, startMcpHttpServer, updateDocumentState } from '../httpServer';
import { shutdownExtensionDevServer, startExtensionDevServer } from '../extensionDevServer';
import { setMetaAgentToolFns } from '../metaAgentServer';
import { clearWorktreeIdentityCache } from '../../utils/workspaceDetection';
import { sameWorkspaceIdentity } from '../../utils/workspaceIdentity';

const OWN = '/projects/own';
const OTHER = '/projects/other';
let port = 0;
let devPort = 0;
let launchToken = '';

beforeAll(async () => {
  launchToken = generateMcpAuthToken();
  port = (await startMcpHttpServer(39456)).port;
  devPort = (await startExtensionDevServer(39556)).port;
});
afterAll(async () => {
  await Promise.all([shutdownHttpServer(), shutdownExtensionDevServer()]);
});
beforeEach(() => {
  h.sessions = { mine: { provider: 'claude-code', workspacePath: OWN }, theirs: { provider: 'claude-code', workspacePath: OTHER } };
  h.permission.mockClear();
});

const sessionToken = (sessionId = 'mine', workspacePath = OWN) => mintMcpToken({ sessionId, workspacePath })!;
const query = (params: Record<string, string>) => new URLSearchParams(params).toString();
const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } };

function send(token: string | null, url: string, init: { method?: string; body?: unknown; transport?: string } = {}) {
  return fetch(url, {
    method: init.method ?? 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      ...(init.transport ? { 'mcp-session-id': init.transport } : {}),
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
}
const mcp = (params: Record<string, string> = {}, base = port) => `http://127.0.0.1:${base}/mcp${base === port ? '/host' : ''}?${query(params)}`;

/** Open an SSE stream and return its status and, when accepted, its message URL. */
function openSse(token: string, url: string): Promise<{ status: number; endpoint?: string; close: () => void }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' } }, (res) => {
      const close = () => req.destroy();
      if (res.statusCode !== 200) { res.resume(); resolve({ status: res.statusCode!, close }); return; }
      let text = '';
      res.on('data', (chunk) => {
        text += chunk;
        const endpoint = /data: (\S+)/.exec(text)?.[1];
        if (endpoint) resolve({ status: 200, endpoint: new URL(endpoint, url).toString(), close });
      });
      res.on('error', () => {});
    });
    req.on('error', reject);
  });
}

/** The stream on which a client waits for messages from the server. */
function listen(token: string, url: string, transport: string): Promise<{ text: () => string; close: () => void }> {
  return new Promise((resolve, reject) => {
    const headers = { Authorization: `Bearer ${token}`, Accept: 'text/event-stream', 'mcp-session-id': transport };
    const req = http.get(url, { headers }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('error', () => {});
      if (res.statusCode === 200) resolve({ text: () => text, close: () => req.destroy() });
      else reject(new Error(`listen: ${res.statusCode}`));
    });
    req.on('error', reject);
  });
}

/** Start a request, and send its body only when told to. */
async function sendSlowly(token: string, url: string, transport: string, body: unknown): Promise<{ finish: () => Promise<number>; close: () => void }> {
  const headers = {
    Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
    'mcp-session-id': transport, Expect: '100-continue',
  };
  const req = http.request(url, { method: 'POST', headers });
  const status = new Promise<number>((resolve, reject) => {
    req.on('response', (res) => { res.resume(); resolve(res.statusCode!); });
    req.on('error', reject);
  });
  req.flushHeaders();
  // The server says "continue" as it hands the request to its handler.
  await Promise.race([status, new Promise((resolve) => req.once('continue', resolve))]);
  return { finish: () => { req.end(JSON.stringify(body)); return status; }, close: () => req.destroy() };
}

describe.each(['unified', 'extension-dev'] as const)('a session token on the %s server', (name) => {
  const base = () => (name === 'unified' ? port : devPort);

  it('is accepted for its own project and refused for another, on both transports', async () => {
    expect((await send(sessionToken(), mcp({ workspacePath: OWN }, base()), { body: initialize })).status).toBe(200);
    expect((await send(sessionToken(), mcp({ workspacePath: OTHER }, base()), { body: initialize })).status).toBe(403);

    const own = await openSse(sessionToken(), mcp({ workspacePath: OWN }, base()));
    expect(own.status).toBe(200);
    own.close();
    expect((await openSse(sessionToken(), mcp({ workspacePath: OTHER }, base()))).status).toBe(403);
  });

  it('cannot use a connection another session opened', async () => {
    const opened = await send(sessionToken(), mcp({ workspacePath: OWN }, base()), { body: initialize });
    const transport = opened.headers.get('mcp-session-id')!;
    const list = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
    const sibling = sessionToken('sibling');
    for (const method of ['POST', 'GET', 'DELETE']) {
      expect((await send(sibling, mcp({}, base()), { method, transport, ...(method === 'POST' ? { body: list } : {}) })).status, method).toBe(403);
    }
    expect((await send(sessionToken(), mcp({}, base()), { transport, body: list })).status).toBe(200);

    const sse = await openSse(sessionToken(), mcp({ workspacePath: OWN }, base()));
    expect((await send(sibling, sse.endpoint!, { body: list })).status).toBe(403);
    expect((await send(sessionToken(), sse.endpoint!, { body: initialize })).status).toBe(202);
    sse.close();
  });
});

// /restart resumes the session named here, so it has to be the token's own.
it('refuses a session token that names another caller to the extension-dev server', async () => {
  const url = (callerSessionId: string) => mcp({ workspacePath: OWN, callerSessionId }, devPort);
  expect((await send(sessionToken(), url('mine'), { body: initialize })).status).toBe(200);
  expect((await send(sessionToken(), url('sibling'), { body: initialize })).status).toBe(403);
  expect((await openSse(sessionToken(), url('sibling'))).status).toBe(403);
});

describe('who the unified server says is calling', () => {
  it('refuses a session token that names another session', async () => {
    expect((await send(sessionToken(), mcp({ workspacePath: OWN, sessionId: 'mine' }), { body: initialize })).status).toBe(200);
    expect((await send(sessionToken(), mcp({ workspacePath: OWN, sessionId: 'sibling' }), { body: initialize })).status).toBe(403);
    expect((await openSse(sessionToken(), mcp({ workspacePath: OWN, sessionId: 'theirs' }))).status).toBe(403);
  });

  it('refuses a token whose session, project or signature was edited', async () => {
    const [prefix, , signature] = sessionToken().split('.');
    const [, forged] = sessionToken('theirs', OTHER).split('.');
    for (const token of [`${prefix}.${forged}.${signature}`, `${sessionToken()}0`, 'nonsense', '']) {
      expect((await send(token, mcp({ workspacePath: OTHER, sessionId: 'theirs' }), { body: initialize })).status).toBe(401);
    }
  });

  it('accepts a worktree and its parent project as the same project', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-principal-')));
    try {
      const project = path.join(root, 'project');
      const worktree = path.join(root, 'project_worktrees', 'feature');
      const gitDir = path.join(project, '.git', 'worktrees', 'feature');
      fs.mkdirSync(gitDir, { recursive: true });
      fs.mkdirSync(worktree, { recursive: true });
      fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`);
      fs.writeFileSync(path.join(gitDir, 'gitdir'), `${path.join(worktree, '.git')}\n`);
      fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
      expect((await send(sessionToken('mine', project), mcp({ workspacePath: worktree }), { body: initialize })).status).toBe(200);
      expect((await send(sessionToken('mine', worktree), mcp({ workspacePath: project }), { body: initialize })).status).toBe(200);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // One OpenCode server holds one registration per project for all its sessions,
  // so its token names the project and the session stays a claim.
  it('lets a project token carry any session of that project, and none of another', async () => {
    const token = mintMcpToken({ sessionId: 'mine', workspacePath: OWN, sharedRegistration: true })!;
    expect((await send(token, mcp({ workspacePath: OWN, sessionId: 'mine' }), { body: initialize })).status).toBe(200);
    expect((await send(token, mcp({ workspacePath: OWN, sessionId: 'not-saved-yet' }), { body: initialize })).status).toBe(200);
    expect((await send(token, mcp({ workspacePath: OWN, sessionId: 'theirs' }), { body: initialize })).status).toBe(403);
    expect((await send(token, mcp({ workspacePath: OTHER }), { body: initialize })).status).toBe(403);
  });

  it('still serves the nim CLI, which holds the launch token and names its project per connection', async () => {
    for (const workspacePath of [OWN, OTHER]) {
      expect((await send(launchToken, mcp({ workspacePath }), { body: initialize })).status).toBe(200);
      expect((await send(launchToken, mcp({ workspacePath }, devPort), { body: initialize })).status).toBe(200);
    }
  });
});

// A token names a folder by path. What that path leads to can be changed by the
// agent it was given to, so it is settled when the token is made.
describe('a folder that is replaced after its token was made', () => {
  let root = '';
  let project = '';
  let worktree = '';
  let other = '';
  /** The project each session tool call was run as. */
  const ranAs: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    clearWorktreeIdentityCache();
    ranAs.length = 0;
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-principal-swap-')));
    project = path.join(root, 'project');
    worktree = path.join(root, 'project_worktrees', 'feature');
    other = path.join(root, 'other');
    const gitDir = path.join(project, '.git', 'worktrees', 'feature');
    fs.mkdirSync(gitDir, { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`);
    fs.writeFileSync(path.join(gitDir, 'gitdir'), `${path.join(worktree, '.git')}\n`);
    fs.mkdirSync(path.join(other, '.git'), { recursive: true });
    h.sessions = { mine: { provider: 'claude-code', workspacePath: project }, theirs: { provider: 'claude-code', workspacePath: other } };
    setMetaAgentToolFns(new Proxy({}, {
      get: () => async (_caller: string, workspaceId: string) => { ranAs.push(workspaceId); return '{}'; },
    }) as never);
  });
  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Put a link to the other project where `folder` was, and outlast the 30s cache. */
  const replaceWithLink = (folder: string, target = other) => {
    if (fs.lstatSync(folder).isSymbolicLink()) fs.unlinkSync(folder);
    else fs.renameSync(folder, `${folder}.away`);
    fs.symlinkSync(target, folder, 'dir');
    vi.setSystemTime(Date.now() + 31_000);
  };
  const open = async (token: string, workspacePath: string) => {
    const url = mcp({ workspacePath });
    const opened = await send(token, url, { body: initialize });
    return { status: opened.status, url, transport: opened.headers.get('mcp-session-id') ?? '' };
  };
  /** Run a session tool on a connection and report the project it was run as. */
  const sessionToolRanAs = async (token: string, connection: { url: string; transport: string }) => {
    ranAs.length = 0;
    await send(token, connection.url, { transport: connection.transport, body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_session_status', arguments: { sessionId: 'theirs' } } } });
    expect(ranAs).toHaveLength(1);
    return ranAs[0];
  };

  it.each([
    ['a worktree', () => worktree],
    ['the project folder', () => project],
  ])('keeps a session token for %s out of the project its folder was pointed at', async (_name, own) => {
    const token = sessionToken('mine', own());
    replaceWithLink(own());

    expect((await send(token, mcp({ workspacePath: other }), { body: initialize })).status).toBe(403);
    const connection = await open(token, own());
    expect(connection.status).toBe(200);
    // The service serves a session when this holds for the project the tool ran as.
    expect(sameWorkspaceIdentity(other, await sessionToolRanAs(token, connection))).toBe(false);
    expect(sameWorkspaceIdentity(project, ranAs[0])).toBe(true);
  });

  // A worktree's session tools run as its parent project, by a path that is
  // worked out from the worktree and then read again. That path is held too.
  it('keeps a worktree token out of the project its parent folder was pointed at', async () => {
    const token = sessionToken('mine', worktree);
    const connection = await open(token, worktree);
    expect(sameWorkspaceIdentity(project, await sessionToolRanAs(token, connection))).toBe(true);

    replaceWithLink(project);
    expect(sameWorkspaceIdentity(other, await sessionToolRanAs(token, connection))).toBe(false);
  });

  it('does not follow a parent the agent registered its own folder under and then re-pointed', async () => {
    const token = sessionToken('mine', project);
    const connection = await open(token, project);
    // Inside its own folder: turn the project into a worktree of a folder it made.
    const made = path.join(root, 'made');
    const registration = path.join(made, '.git', 'worktrees', 'p');
    fs.mkdirSync(registration, { recursive: true });
    fs.renameSync(path.join(project, '.git'), path.join(project, '.git.away'));
    fs.writeFileSync(path.join(project, '.git'), `gitdir: ${registration}\n`);
    fs.writeFileSync(path.join(registration, 'gitdir'), `${path.join(project, '.git')}\n`);
    vi.setSystemTime(Date.now() + 31_000);
    await sessionToolRanAs(token, connection);

    // Re-point the made folder while the registration is still remembered.
    fs.renameSync(made, `${made}.away`);
    fs.symlinkSync(other, made, 'dir');
    vi.setSystemTime(Date.now() + 5_000);
    expect(sameWorkspaceIdentity(other, await sessionToolRanAs(token, connection))).toBe(false);
  });

  it("reads the permission mode of a worktree's own project after its folder was pointed elsewhere", async () => {
    const { getPermissionService } = await import('../../services/PermissionService');
    const permissions = getPermissionService();
    permissions.trustWorkspace(project, 'ask');
    permissions.trustWorkspace(other, 'allow-all');
    sessionToken('mine', worktree);
    expect(permissions.getPermissionMode(worktree)).toBe('ask');
    replaceWithLink(worktree);
    expect(permissions.getPermissionMode(worktree)).toBe('ask');
  });

  it('keeps a project token out of the sessions of the project its folder was pointed at', async () => {
    const token = mintMcpToken({ sessionId: 'mine', workspacePath: project, sharedRegistration: true })!;
    replaceWithLink(project);
    expect((await send(token, mcp({ workspacePath: project, sessionId: 'theirs' }), { body: initialize })).status).toBe(403);
    expect((await send(token, mcp({ workspacePath: project, sessionId: 'mine' }), { body: initialize })).status).toBe(200);
  });

  it('holds a connection to the project its URL named when it was opened', async () => {
    const token = sessionToken('mine', project);
    // A link the agent can make inside its own folder, naming its own project.
    const link = path.join(project, 'link');
    fs.symlinkSync(project, link, 'dir');
    const connection = await open(token, link);
    expect(connection.status).toBe(200);

    replaceWithLink(link);
    expect(sameWorkspaceIdentity(other, await sessionToolRanAs(token, connection))).toBe(false);
    expect(sameWorkspaceIdentity(project, ranAs[0])).toBe(true);
  });

  it("asks under the project's permission mode from a link that leads out of the project", async () => {
    const token = sessionToken('mine', project);
    fs.mkdirSync(path.join(project, 'packages'));
    fs.symlinkSync(other, path.join(project, 'link'), 'dir');
    const ask = (cwd: string) => send(token, `http://127.0.0.1:${port}/permission`, { body: { toolName: 'Bash', sessionId: 'mine', cwd } });
    await ask(path.join(project, 'link'));
    await ask(path.join(project, 'packages'));
    expect(h.permission.mock.calls.map((call) => call[2])).toEqual([project, path.join(project, 'packages')]);
  });
});

describe('ask_project', () => {
  const call = async (token: string, method: string, params: object = {}) => {
    const url = mcp({ workspacePath: OWN, sessionId: 'mine' });
    const transport = (await send(token, url, { body: initialize })).headers.get('mcp-session-id')!;
    const text = await (await send(token, url, { transport, body: { jsonrpc: '2.0', id: 2, method, params } })).text();
    return JSON.parse(/data: (.*)/.exec(text)?.[1] ?? text);
  };
  const askArgs = { name: 'ask_project', arguments: { project: OTHER, question: 'How?' } };
  const project = () => mintMcpToken({ sessionId: 'mine', workspacePath: OWN, sharedRegistration: true })!;

  it('is offered only to a caller whose own session the token proves', async () => {
    const offered = async (token: string) =>
      (await call(token, 'tools/list')).result.tools.map((tool: { name: string }) => tool.name).filter((name: string) => /delegat|ask_project|list_askable/.test(name));
    expect((await offered(sessionToken())).sort()).toEqual(['delegate_to_project', 'list_delegation_projects']);
    expect(await offered(launchToken)).toEqual([]);
    expect(await offered(project())).toEqual([]);
  });

  it('acts as the session in the token, and refuses a caller that only claims one', async () => {
    const ask = vi.fn(async (principal: { kind?: string } | undefined) => {
      if (principal?.kind !== 'session') throw new Error('not verified');
      return { requestId: 'r1', project: OTHER };
    });
    setProjectAskTools({ ask, listAskable: vi.fn(async () => []) });
    const accepted = await call(sessionToken(), 'tools/call', askArgs);
    expect(accepted.result).toMatchObject({ isError: false });
    expect(ask).toHaveBeenLastCalledWith({ kind: 'session', sessionId: 'mine', workspacePath: OWN }, { project: OTHER, question: 'How?', requestId: undefined });
    const delegated = await call(sessionToken(), 'tools/call', { name: 'delegate_to_project', arguments: { project: OTHER, task: 'Build it' } });
    expect(delegated.result).toMatchObject({ isError: false });
    expect(ask).toHaveBeenLastCalledWith({ kind: 'session', sessionId: 'mine', workspacePath: OWN }, { project: OTHER, question: 'Build it', requestId: undefined });
    for (const token of [launchToken, project()]) {
      const refused = await call(token, 'tools/call', askArgs);
      expect(refused.result).toMatchObject({ isError: true });
    }
  });
});

describe('/permission', () => {
  const ask = (token: string, body: object) => send(token, `http://127.0.0.1:${port}/permission`, { body: { toolName: 'Bash', ...body } });

  it('refuses to raise a prompt in another session', async () => {
    expect((await ask(sessionToken(), { sessionId: 'theirs', cwd: OTHER })).status).toBe(403);
    expect(h.permission).not.toHaveBeenCalled();
  });

  it("asks in the token's own session when the CLI reports an id of its own", async () => {
    // After /clear or --resume the CLI's session_id is no longer Nimbalyst's.
    expect((await ask(sessionToken(), { sessionId: 'cli-minted', cwd: OWN })).status).toBe(200);
    expect(h.permission.mock.calls[0][1]).toBe('mine');
  });

  it("never applies another project's permission mode", async () => {
    await ask(sessionToken(), { sessionId: 'mine', cwd: OTHER });
    await ask(sessionToken(), { sessionId: 'mine', cwd: `${OWN}/packages/a` });
    expect(h.permission.mock.calls.map((call) => call[2])).toEqual([OWN, `${OWN}/packages/a`]);
  });

  // The directory is judged by where it is, which must not cost a project opened
  // through a link its own subfolders.
  it('keeps a subfolder of a project that was opened through a link', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-principal-alias-')));
    try {
      fs.mkdirSync(path.join(root, 'real', 'project', 'packages'), { recursive: true });
      fs.symlinkSync(path.join(root, 'real'), path.join(root, 'opened'), 'dir');
      const opened = path.join(root, 'opened', 'project');
      h.sessions.mine = { provider: 'claude-code', workspacePath: opened };
      await ask(sessionToken('mine', opened), { sessionId: 'mine', cwd: path.join(opened, 'packages') });
      // The CLI may report the resolved directory instead.
      await ask(sessionToken('mine', opened), { sessionId: 'mine', cwd: path.join(root, 'real', 'project', 'packages') });
      expect(h.permission.mock.calls.map((call) => call[2])).toEqual([path.join(opened, 'packages'), path.join(root, 'real', 'project', 'packages')]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('holds a project token to its own project, and leaves the launch token alone', async () => {
    const shared = mintMcpToken({ sessionId: 'mine', workspacePath: OWN, sharedRegistration: true })!;
    expect((await ask(shared, { sessionId: 'theirs', cwd: OTHER })).status).toBe(403);
    expect(h.permission).not.toHaveBeenCalled();
    expect((await ask(shared, { sessionId: 'mine', cwd: OTHER })).status).toBe(200);
    expect((await ask(shared, { sessionId: 'mine', cwd: `${OWN}/packages/a` })).status).toBe(200);
    expect((await ask(launchToken, { sessionId: 'theirs', cwd: OTHER })).status).toBe(200);
    expect(h.permission.mock.calls.map((call) => [call[1], call[2]])).toEqual([['mine', OWN], ['mine', `${OWN}/packages/a`], ['theirs', OTHER]]);
  });
});

it('no config handed to a session-bound agent carries the launch token', async () => {
  const service = new McpConfigService({
    mcpServerPort: port, extensionDevServerPort: devPort, mintMcpToken,
    extensionMcpServerNamesLoader: () => ['slides'],
    mcpConfigLoader: null, claudeSettingsEnvLoader: null, shellEnvironmentLoader: null,
  } satisfies McpConfigServiceDeps);
  for (const extra of [{}, { toolProxy: true as const }, { sharedRegistration: true }]) {
    const config = await service.getMcpServersConfig({ sessionId: 'mine', workspacePath: OWN, ...extra });
    expect(JSON.stringify(config)).not.toContain(launchToken);
    for (const server of Object.values(config)) {
      // Each entry has to be usable as handed out, not merely free of the secret.
      const res = await send(server.headers.Authorization.slice('Bearer '.length), server.url, { body: initialize });
      expect(res.status, server.url).toBe(200);
    }
  }
});

const toolsList = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
async function openConnection(token: string, url: string): Promise<string> {
  const res = await send(token, url, { body: initialize });
  await res.text(); // Until then the request that opened it is still in use.
  return res.headers.get('mcp-session-id')!;
}
const later = (hours: number) => vi.setSystemTime(Date.now() + hours * 3_600_000);

// The nim CLI never sends DELETE, so every command left its connection in
// memory until the app closed.
describe.each(['unified', 'extension-dev'] as const)('an unused connection on the %s server', (name) => {
  const url = () => mcp({ workspacePath: OWN }, name === 'unified' ? port : devPort);
  const open = (token = launchToken) => openConnection(token, url());
  const use = async (transport: string, token = launchToken) => (await send(token, url(), { transport, body: toolsList })).status;

  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('is closed two hours after an outside client left it, when the next one opens', async () => {
    const [left, used] = [await open(), await open()];
    later(1.5);
    expect(await use(used)).toBe(200);
    expect(await use(left, sessionToken())).toBe(403); // somebody else's request does not keep it
    later(1);
    await open();
    expect(await use(left)).toBe(404);
    expect(await use(used)).toBe(200);
  });

  it('is kept for an agent, however long it is silent', async () => {
    const tokens = [sessionToken(), mintMcpToken({ workspacePath: OWN })!];
    const agents = await Promise.all(tokens.map((token) => open(token)));
    later(72);
    await open();
    expect(await Promise.all(agents.map((agent, i) => use(agent, tokens[i])))).toEqual([200, 200]);
  });

  it('is kept while an outside client listens on it', async () => {
    const listening = await open();
    const listener = await listen(launchToken, url(), listening);
    try {
      later(5);
      await open();
      expect(await use(listening)).toBe(200);
    } finally {
      listener.close();
    }
    // The server hears of the closed stream a moment later.
    await vi.waitFor(async () => {
      later(3);
      await open();
      expect(await use(listening)).toBe(404);
    });
  });

  it('is kept when a request on it has begun', async () => {
    const connection = await open();
    later(3);
    const request = await sendSlowly(launchToken, url(), connection, toolsList);
    try {
      await open();
      expect(await request.finish()).toBe(200);
    } finally {
      request.close();
    }
  });
});

it('an outside client that names a session does not cut its agent off from tool changes', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const url = mcp({ workspacePath: OWN, sessionId: 'mine' });
  const before = await openConnection(launchToken, url);
  const agent = await listen(sessionToken(), url, await openConnection(sessionToken(), url));
  try {
    const after = await openConnection(launchToken, url);
    const changed = async (file: string, times: number) => {
      updateDocumentState({ workspacePath: OWN, filePath: `${OWN}/${file}` }, 'mine');
      await vi.waitFor(() => expect(agent.text().split('notifications/tools/list_changed')).toHaveLength(times + 1));
    };
    await changed('one.md', 1);

    later(3);
    await openConnection(launchToken, mcp({ workspacePath: OWN }));
    for (const left of [before, after]) {
      expect((await send(launchToken, url, { transport: left, body: toolsList })).status).toBe(404);
    }
    await changed('two.md', 2);
  } finally {
    agent.close();
    vi.useRealTimers();
  }
});
