// @vitest-environment node

import { describe, it, expect, vi } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import fixture from './fixtures/opencode-2.5.1.json';
import {
  OpenCodeV2EventTranslator,
  createOpenCodeV2Client,
  parseOpenCodeServerPassword,
  parseServerSentEvents,
} from '../OpenCodeV2Client';
import {
  normalizeOpenCodePermissionReply,
  normalizeOpenCodePermissionRequest,
} from '../../../protocols/openCodePermissions';
import { OpenCodeRawParser } from '../../../transcript/parsers/OpenCodeRawParser';

// Fixture: responses and event streams recorded from a real `opencode serve`
// 2.5.1 (#2029), with paths and host names replaced.

function translateAll(events: any[]) {
  const translator = new OpenCodeV2EventTranslator();
  return events.flatMap((event) => translator.translate(event));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('OpenCode 2.x event translation (#2029)', () => {
  it('turns a recorded shell tool turn into 1.x tool, text, usage and idle events', () => {
    const events = translateAll(fixture.toolTurn);

    const tools = events.filter((e) => e.type === 'message.part.updated' && (e.properties as any).part.type === 'tool');
    const completed = tools.filter((e) => (e.properties as any).part.state.status === 'completed');
    expect(completed.length).toBe(2);
    expect((completed[0].properties as any).part).toMatchObject({
      tool: 'shell',
      sessionID: 'ses_d9e443b31ffeCQKbUpw9trhwi4',
      state: { input: { command: 'echo hello' }, output: 'hello\n' },
    });
    expect(tools.some((e) => (e.properties as any).part.state.status === 'running')).toBe(true);

    const text = events
      .filter((e) => e.type === 'message.part.delta')
      .map((e) => (e.properties as any).delta)
      .join('');
    expect(text).toBe('done');

    const usage = events.filter((e) => e.type === 'message.updated').map((e) => (e.properties as any).info);
    expect(usage[usage.length - 1]).toMatchObject({
      role: 'assistant',
      providerID: 'opencode',
      modelID: 'big-pickle',
      tokens: { input: 9603, output: 12 },
    });

    expect(events[events.length - 1]).toEqual({
      type: 'session.idle',
      properties: { sessionID: 'ses_d9e443b31ffeCQKbUpw9trhwi4' },
    });
  });

  it('turns a recorded permission request and reply into shapes the permission normalizers accept', () => {
    const events = translateAll(fixture.permissionTurn);
    const asked = events.find((e) => e.type === 'permission.asked');
    const replied = events.find((e) => e.type === 'permission.replied');

    expect(normalizeOpenCodePermissionRequest(asked!.properties!)).toMatchObject({
      id: 'per_261bd1ffc001BE3q16WzGHnxf9',
      sessionId: 'ses_d9e42ee32ffe6XGZg2vx6cv3AW',
      permission: 'read',
      patterns: ['sample.env'],
    });
    expect(normalizeOpenCodePermissionReply(replied!.properties!)).toMatchObject({
      id: 'per_261bd1ffc001BE3q16WzGHnxf9',
      response: 'once',
    });
  });

  it('reports a failed execution as an error before idle, and a failed tool as a tool error', () => {
    const failed = translateAll(fixture.failedExecutionTurn);
    expect(failed.map((e) => e.type).slice(-2)).toEqual(['session.error', 'session.idle']);
    expect((failed[failed.length - 2].properties as any).error.data.message).toMatch(/Model unavailable/);

    const toolError = translateAll(fixture.failedToolTurn).find(
      (e) => e.type === 'message.part.updated' && (e.properties as any).part.state?.status === 'error',
    );
    expect((toolError!.properties as any).part).toMatchObject({
      tool: 'read',
      state: { error: 'File not found: does-not-exist.txt' },
    });
  });

  it('produces a transcript with tool calls, the permission, assistant text and turn end when parsed as persisted raw events', async () => {
    const parser = new OpenCodeRawParser();
    const context = {
      sessionId: 'nim-session-1',
      hasToolCall: () => false,
      hasSubagent: () => false,
      findByProviderToolCallId: vi.fn(async () => null),
      findActiveToolCallByRawProviderId: vi.fn(async () => null),
    };
    const descriptors: any[] = [];
    for (const [index, event] of translateAll(fixture.permissionTurn).entries()) {
      descriptors.push(...await parser.parseMessage({
        id: index,
        sessionId: 'nim-session-1',
        source: 'opencode',
        direction: 'output',
        content: JSON.stringify(event),
        createdAt: new Date('2026-12-10T00:00:00Z'),
        hidden: true,
      } as any, context as any));
    }

    const started = descriptors.filter((d) => d.type === 'tool_call_started').map((d) => d.toolName);
    expect(started).toEqual(expect.arrayContaining(['read', 'ToolPermission']));
    expect(descriptors.some((d) => d.type === 'tool_call_completed')).toBe(true);
    const text = descriptors.filter((d) => d.type === 'assistant_message').map((d) => d.text).join('');
    expect(text).toContain('PLACEHOLDER');
    expect(descriptors[descriptors.length - 1].type).toBe('turn_ended');
  });

  it('ends an interrupted turn with idle', () => {
    const events = translateAll(fixture.interruptedTurn);
    expect(events[events.length - 1].type).toBe('session.idle');
    expect(events.some((e) => e.type === 'session.error')).toBe(false);
  });
});

describe('OpenCode 2.x server output', () => {
  it('reads the generated password from serve output', () => {
    expect(parseOpenCodeServerPassword('server listening on http://127.0.0.1:1\nserver password abc-DEF_12\n')).toBe('abc-DEF_12');
    expect(parseOpenCodeServerPassword('server listening on http://127.0.0.1:1\n')).toBeNull();
  });

  it('parses event-stream frames split across chunks and skips heartbeats', async () => {
    const encoder = new TextEncoder();
    const chunks = ['data: {"type":"a"', '}\n\n: heartbeat\n\nda', 'ta: {"type":"b"}\n\n'];
    async function* body() {
      for (const chunk of chunks) yield encoder.encode(chunk);
    }
    const out: unknown[] = [];
    for await (const event of parseServerSentEvents(body())) out.push(event);
    expect(out).toEqual([{ type: 'a' }, { type: 'b' }]);
  });
});

describe('OpenCode 2.x client requests', () => {
  function setup(routes: Record<string, (init: RequestInit) => Response>) {
    const calls: Array<{ method: string; path: string; headers: Record<string, string>; body?: any }> = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      const method = init.method ?? 'GET';
      calls.push({
        method,
        path,
        headers: init.headers as Record<string, string>,
        ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
      });
      const handler = routes[`${method} ${path}`];
      return handler ? handler(init) : jsonResponse({ _tag: 'NotFound', message: 'no route' }, 404);
    });
    const client = createOpenCodeV2Client({ baseUrl: 'http://127.0.0.1:4096', password: 'pw', fetchImpl: fetchImpl as any, catalogRetryIntervalMs: 1 });
    return { client, calls };
  }

  it('creates a session in the workspace directory with basic auth', async () => {
    const { client, calls } = setup({ 'POST /api/session': () => jsonResponse(fixture.sessionCreate) });
    const result = await client.session.create({ body: {}, query: { directory: '/workspace/project' } });

    expect(result.data.id).toBe(fixture.sessionCreate.data.id);
    expect(calls[0].body).toEqual({ location: { directory: '/workspace/project' } });
    expect(calls[0].headers.authorization).toBe(`Basic ${Buffer.from('opencode:pw').toString('base64')}`);
    expect(decodeURIComponent(calls[0].headers['x-opencode-directory'])).toBe('/workspace/project');
  });

  it('selects model and agent on the session, then sends text and file attachments', async () => {
    const { client, calls } = setup({
      'POST /api/session/s1/model': () => jsonResponse(null, 204),
      'POST /api/session/s1/agent': () => jsonResponse(null, 204),
      'POST /api/session/s1/prompt': () => jsonResponse({ data: { id: 'msg_1' } }),
    });
    await client.session.prompt({
      path: { id: 's1' },
      query: { directory: '/workspace/project' },
      body: {
        parts: [
          { type: 'text', text: 'look at this' },
          { type: 'file', mime: 'image/png', filename: 'a.png', url: 'data:image/png;base64,AAAA' },
        ],
        model: { providerID: 'opencode', modelID: 'big-pickle' },
        agent: 'plan',
      },
    });

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /api/session/s1/model',
      'POST /api/session/s1/agent',
      'POST /api/session/s1/prompt',
    ]);
    expect(calls[0].body).toEqual({ model: { id: 'big-pickle', providerID: 'opencode' } });
    expect(calls[1].body).toEqual({ agent: 'plan' });
    expect(calls[2].body).toEqual({
      text: 'look at this',
      files: [{ uri: 'data:image/png;base64,AAAA', mime: 'image/png', name: 'a.png' }],
    });
  });

  it('maps abort, compaction, MCP registration and permission replies to the 2.x routes', async () => {
    const { client, calls } = setup({
      'POST /api/session/s1/interrupt': () => jsonResponse({ interrupted: true }),
      'POST /api/session/s1/compact': () => jsonResponse({ data: { id: 'msg_c', type: 'compaction' } }),
      'PUT /api/experimental/mcp/nimbalyst': () => jsonResponse(null, 204),
      'POST /api/session/s1/permission/per_1/reply': () => jsonResponse(null, 204),
    });

    await client.session.abort({ path: { id: 's1' } });
    expect(await client.session.summarize({ path: { id: 's1' }, body: { providerID: 'opencode', modelID: 'big-pickle' } }))
      .toEqual({ data: true });
    await client.mcp.add({
      body: { name: 'nimbalyst', config: { type: 'remote', url: 'http://127.0.0.1:9/mcp', headers: { a: 'b' } } },
      query: { directory: '/workspace/project' },
    });
    expect(await client.postSessionIdPermissionsPermissionId({
      path: { id: 's1', permissionID: 'per_1' },
      body: { response: 'always' },
    })).toEqual({ data: true });

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /api/session/s1/interrupt',
      'POST /api/session/s1/compact',
      'PUT /api/experimental/mcp/nimbalyst',
      'POST /api/session/s1/permission/per_1/reply',
    ]);
    expect(calls[2].body).toEqual({ config: { type: 'remote', url: 'http://127.0.0.1:9/mcp', headers: { a: 'b' } } });
    expect(calls[3].body).toEqual({ decision: 'always' });
  });

  it('returns a permission reply failure as an error instead of throwing', async () => {
    const { client } = setup({
      'POST /api/session/s1/permission/per_x/reply': () =>
        jsonResponse({ _tag: 'PermissionNotFoundError', message: 'Permission request not found: per_x' }, 404),
    });
    const result = await client.postSessionIdPermissionsPermissionId({
      path: { id: 's1', permissionID: 'per_x' },
      body: { response: 'once' },
    });
    expect(String(result.error)).toMatch(/Permission request not found/);
  });

  it('waits for a directory whose providers are still loading instead of returning an empty catalog', async () => {
    // Observed on 2.5.1: the first catalog request for a new directory answers
    // with empty lists, and the providers appear about 500ms later.
    let modelCalls = 0;
    let providerCalls = 0;
    const empty = { location: fixture.model.location, data: [] };
    const { client } = setup({
      'GET /api/model': () => jsonResponse(++modelCalls === 1 ? empty : fixture.model),
      'GET /api/provider': () => jsonResponse(++providerCalls === 1 ? empty : fixture.provider),
    });

    const providers = (await client.provider.list({ query: { directory: '/workspace/project' } })).data;
    expect(Object.keys(providers.all[0].models)).toContain('big-pickle');
    expect(modelCalls).toBe(2);
  });

  it('maps the recorded model, provider, agent and command catalogs onto the 1.x shapes', async () => {
    const { client } = setup({
      'GET /api/model': () => jsonResponse(fixture.model),
      'GET /api/provider': () => jsonResponse(fixture.provider),
      'GET /api/agent': () => jsonResponse(fixture.agent),
      'GET /api/command': () => jsonResponse(fixture.command),
    });

    const providers = (await client.provider.list({ query: { directory: '/workspace/project' } })).data;
    expect(providers.connected).toEqual(['opencode']);
    expect(providers.all[0]).toMatchObject({ id: 'opencode', name: 'OpenCode' });
    expect(providers.all[0].models['big-pickle']).toMatchObject({
      id: 'big-pickle',
      name: 'Big Pickle',
      limit: { context: 200000, output: 32000 },
      tool_call: true,
      cost: { input: 0, output: 0 },
    });

    const agents = (await client.app.agents({})).data;
    // `title` is a hidden internal agent in the recording.
    expect(agents.map((a: any) => a.name)).toEqual(['build', 'general', 'plan']);
    expect(agents.find((a: any) => a.name === 'plan').permission.edit).toBe('deny');
    expect(agents.find((a: any) => a.name === 'build').permission.edit).toBe('allow');

    const commands = (await client.command.list({})).data!;
    expect(commands.map((c) => c.name)).toEqual(['init', 'review', 'goal', 'automation']);
  });
});

describe('OpenCode 2.x workspace directory over real fetch', () => {
  // Real `fetch` and a real HTTP server, so header values go through the same
  // ByteString conversion they do in the app. A 2.5.1 server percent-decodes
  // `x-opencode-directory`; raw UTF-8 bytes are read as Latin-1 and miss.
  async function receivedDirectories(directories: string[]): Promise<string[]> {
    const received: string[] = [];
    const server = createServer((req, res) => {
      received.push(String(req.headers['x-opencode-directory']));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: { id: 'ses_1' } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const { port } = server.address() as AddressInfo;
      const client = createOpenCodeV2Client({ baseUrl: `http://127.0.0.1:${port}`, password: 'pw' });
      for (const directory of directories) {
        const result = await client.session.create({ query: { directory } });
        expect(result.data.id).toBe('ses_1');
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    return received;
  }

  it('sends a non-ASCII or Windows workspace path in a form the server decodes back to the same path', async () => {
    const directories = ['/Users/alice/项目', 'C:\\Users\\Иван\\repo', '/Users/zoë/café'];
    const received = await receivedDirectories(directories);
    expect(received.map((value) => decodeURIComponent(value))).toEqual(directories);
  });

  it('sends an ASCII path with a space or a literal percent so it decodes unchanged', async () => {
    const directories = ['/Users/alice/my project', '/Users/alice/a%41b'];
    const received = await receivedDirectories(directories);
    expect(received.map((value) => decodeURIComponent(value))).toEqual(directories);
  });
});
