// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { ClaudeMcpAppCapture, McpAppRecords, type McpAppServer } from '../mcpAppCapture';
import { slimClaudeCodeChunkForStorage } from '../toolChunkUtils';

// Vitest's clock replaces global timers. Drive the provider's deadline through
// the same clock when it uses the node:timers/promises adapter.
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, value: unknown, options?: { signal?: AbortSignal }) => new Promise(resolve => {
    const timer = setTimeout(resolve, ms, value);
    options?.signal?.addEventListener('abort', () => clearTimeout(timer), { once: true });
  }),
}));

const caps = ['mcp_tool_ui_meta_v1', 'mcp_read_resource_v1'];
const uri = 'ui://fixture/app.html';
const session = { sessionId: 'session', workspacePath: '/project' };
const status: McpAppServer = { status: 'connected', name: 'my.app', source: 'project',
  tools: [{ name: 'ordinary' }, { name: 'show', _meta: { ui: { resourceUri: uri, csp: { connectDomains: ['https://wrong.test'] } } } }] };
const addedTool = { name: 'new', _meta: { ui: { resourceUri: uri } } };
const setup = (records = new McpAppRecords()) => {
  const query = {
    mcpServerStatus: vi.fn(async () => [status]),
    readMcpResource: vi.fn(async () => ({ contents: [{
      uri, mimeType: 'text/html;profile=mcp-app', text: '<p>app HTML</p>',
      _meta: { ui: { csp: { connectDomains: ['https://resource.test'] } } },
    }] })),
    initializationResult: vi.fn(async () => ({ capabilities: caps })),
  };
  return { records, query, capture: new ClaudeMcpAppCapture(records, session, query) };
};
const init = (capabilities: string[]) => ({ type: 'system', subtype: 'init', capabilities });
const call = (id = 'call', name = 'mcp__my_app__show') => ({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id, name, input: { value: 1 } }] },
});
const result = (id = 'call') => ({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'visible result' }] },
  tool_use_result: { content: 'visible result', structuredContent: { data: 'private' }, _meta: { secret: 'private' } },
});

describe('Claude MCP App capture', () => {
  it('holds transport slots across multiple presentation deadlines', async () => {
    vi.useFakeTimers();
    try {
      const { capture, query } = setup();
      let outstanding = 0;
      let peak = 0;
      const complete: Array<() => void> = [];
      query.readMcpResource.mockImplementation(() => {
        peak = Math.max(peak, ++outstanding);
        return new Promise(resolve => complete.push(() => {
          outstanding--;
          resolve({ contents: [] });
        }));
      });
      capture.observe(init(caps));
      for (let batch = 0; batch < 3; batch++) {
        for (let index = 0; index < 8; index++) capture.observe(call(`${batch}-${index}`));
        await vi.advanceTimersByTimeAsync(4100);
      }
      expect(peak).toBe(8);
      expect(outstanding).toBe(8);
      complete.shift()?.();
      await vi.advanceTimersByTimeAsync(0);
      capture.observe(call('after-settlement'));
      await vi.advanceTimersByTimeAsync(0);
      expect(query.readMcpResource).toHaveBeenCalledTimes(9);
      complete.forEach(resolve => resolve());
      await capture.settle();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores known ordinary tools without evicting an app or rereading status', async () => {
    const { capture, records, query } = setup(new McpAppRecords(1));
    capture.observe(init(caps));
    capture.observe(call());
    capture.observe(result());
    await capture.settle();
    for (let index = 0; index < 10; index++) {
      capture.observe({ type: 'assistant', message: { content: [{
        type: 'tool_use', id: `ordinary-${index}`, name: 'mcp__my_app__ordinary',
      }] } });
      await capture.settle();
    }
    expect(query.mcpServerStatus).toHaveBeenCalledTimes(1);
    expect(records.get('session', 'call')).toBeDefined();
  });

  it.each([
    { name: 'my.app', toolName: 'mcp__my_app__new' },
    { name: 'new.server', toolName: 'mcp__new_server__new' },
  ])('discovers a new UI tool on $name after a miss for a different tool', async ({ name, toolName }) => {
    const { capture, records, query } = setup();
    capture.observe(init(caps));
    await capture.refreshStatuses();
    capture.observe(call('miss', 'mcp__missing__tool'));
    await capture.settle();
    capture.observe(call('repeat-miss', 'mcp__missing__tool'));
    await capture.settle();
    expect(query.mcpServerStatus).toHaveBeenCalledTimes(2);
    const newCatalog = name === status.name
      ? [{ ...status, tools: [...(status.tools ?? []), addedTool] }]
      : [status, { ...status, name, tools: [addedTool] }];
    query.mcpServerStatus.mockResolvedValueOnce(newCatalog);
    capture.observe(call('new', toolName));
    capture.observe(result('new'));
    await capture.settle();
    expect(query.mcpServerStatus).toHaveBeenCalledTimes(3);
    expect(query.readMcpResource).toHaveBeenCalledExactlyOnceWith(name, uri);
    expect(records.get('session', 'new')?.result.structuredContent).toEqual({ data: 'private' });
  });

  it('retains an unknown tool call and result while the same query refreshes its catalog', async () => {
    const { capture, records, query } = setup();
    capture.observe(init(caps));
    await capture.refreshStatuses();
    const refresh = Promise.withResolvers<McpAppServer[]>();
    query.mcpServerStatus.mockReturnValueOnce(refresh.promise);
    const catalog = capture.refreshStatuses();
    capture.observe(call('during-refresh', 'mcp__my_app__new'));
    capture.observe(result('during-refresh'));
    const finish = capture.finishTurn();
    expect(query.readMcpResource).not.toHaveBeenCalled();
    refresh.resolve([{ ...status, tools: [addedTool] }]);
    await catalog;
    await finish;
    expect(query.mcpServerStatus).toHaveBeenCalledTimes(2);
    expect(query.readMcpResource).toHaveBeenCalledExactlyOnceWith('my.app', uri);
    expect(records.get('session', 'during-refresh')?.result.structuredContent).toEqual({ data: 'private' });
  });

  it('requires both capabilities in the latest init for this query', async () => {
    const { capture, query, records } = setup();
    capture.observe(call());
    expect(query.mcpServerStatus).not.toHaveBeenCalled();
    capture.observe(init(caps));
    capture.observe(init([caps[0]]));
    capture.observe(call());
    capture.observe(result());
    await capture.settle();
    expect(query.mcpServerStatus).toHaveBeenCalledTimes(1);
    expect(query.readMcpResource).not.toHaveBeenCalled();
    expect(query.initializationResult).not.toHaveBeenCalled();
    expect(records.get('session', 'call')).toBeUndefined();
  });

  it('captures the original result before slimming and keeps it after the query ends', async () => {
    const { capture, records, query } = setup();
    capture.observe(init(caps));
    capture.observe(call());
    await vi.waitFor(() => expect(query.readMcpResource).toHaveBeenCalledWith('my.app', uri));
    const raw = result();
    capture.observe(raw);
    const storage = JSON.stringify(slimClaudeCodeChunkForStorage(raw));
    await capture.settle();
    expect(records.get('session', 'call')).toMatchObject({
      serverName: 'my.app', html: '<p>app HTML</p>', csp: { connectDomains: ['https://resource.test'] },
      input: { value: 1 }, result: {
        content: [{ type: 'text', text: 'visible result' }],
        structuredContent: { data: 'private' }, _meta: { secret: 'private' },
      },
    });
    expect(storage).toContain('visible result');
    expect(storage).not.toMatch(/private|structuredContent|_meta|resource.test|app HTML/);
  });

  it('refuses empty visibility and ambiguous normalized server names', async () => {
    const { capture, query, records } = setup();
    query.mcpServerStatus.mockResolvedValueOnce([{ ...status, tools: [{
      name: 'show', _meta: { ui: { resourceUri: uri, visibility: [] } },
    }] }]);
    capture.observe(init(caps));
    capture.observe(call('hidden'));
    await capture.settle();
    query.mcpServerStatus.mockResolvedValueOnce([status, { ...status, name: 'my_app' }]);
    await capture.refreshStatuses();
    capture.observe(call('collision'));
    capture.observe(result('collision'));
    await capture.settle();
    expect(query.readMcpResource).not.toHaveBeenCalled();
    expect(records.get('session', 'hidden')).toBeUndefined();
    expect(records.get('session', 'collision')).toBeUndefined();
  });

  it('renders a model-visible tool resource when the app cannot call the tool', async () => {
    const { capture, query, records } = setup();
    query.mcpServerStatus.mockResolvedValueOnce([{ ...status, tools: [{
      name: 'show', _meta: { ui: { resourceUri: uri, visibility: ['model'] } },
    }] }]);
    capture.observe(init(caps));
    capture.observe(call());
    capture.observe(result());
    await capture.settle();
    expect(records.get('session', 'call')).toBeDefined();
  });

  it('bounds retained and pending calls, and refuses late completion after revocation', async () => {
    const { capture, records } = setup(new McpAppRecords(1, 1000));
    capture.observe(init(caps));
    capture.observe(call('first'));
    capture.observe(result('first'));
    capture.observe(call('second'));
    capture.observe(result('second'));
    await capture.settle();
    expect(records.get('session', 'first')).toBeUndefined();
    expect(records.get('session', 'second')).toBeDefined();

    capture.observe(call('late'));
    capture.observe(result('late'));
    records.revokeSession('session');
    await capture.settle();
    expect(records.get('session', 'late')).toBeUndefined();
    expect(records.get('session', 'second')).toBeUndefined();
  });

  it('ignores oversize HTML and never assigns a sidecar to multiple results', async () => {
    const { capture, records, query } = setup(new McpAppRecords(10, 1000));
    capture.observe(init(caps));
    query.readMcpResource.mockResolvedValueOnce({ contents: [{
      uri, mimeType: 'text/html;profile=mcp-app', text: 'x'.repeat(1001), _meta: { ui: { csp: { connectDomains: [] } } },
    }] });
    capture.observe(call('large'));
    capture.observe(result('large'));
    await capture.settle();
    const original = result('multi');
    capture.observe(call('multi'));
    capture.observe({ ...original, message: { content: [
      ...original.message.content, { type: 'tool_result', tool_use_id: 'other', content: 'elsewhere' },
    ] } });
    await capture.settle();
    expect(records.get('session', 'large')).toBeUndefined();
    expect(records.get('session', 'multi')?.result).toEqual({
      content: [{ type: 'text', text: 'visible result' }],
    });
  });

  it('keeps records through unrelated configuration writes and revokes replaced servers', async () => {
    const { capture, records } = setup();
    records.reconcileConfig('/project', { 'my.app': { command: 'before' }, other: { command: 'other' } });
    capture.observe(init(caps));
    capture.observe(call());
    capture.observe(result());
    await capture.settle();
    const original = records.get('session', 'call');
    expect(original).toBeDefined();

    records.reconcileConfig('/project', { 'my.app': { command: 'before' }, other: { command: 'updated' } });
    expect(records.get('session', 'call')).toBe(original);
    records.reconcileConfig('/project', { 'my.app': { command: 'replacement' } });
    expect(records.get('session', 'call')).toBeUndefined();
  });

  it('revokes only the query whose latest init withdraws a required capability', async () => {
    const { capture, records } = setup();
    capture.observe(init(caps));
    capture.observe(call('old'));
    capture.observe(result('old'));
    await capture.settle();
    const latest = setup(records).capture;
    latest.observe(init(caps));
    latest.observe(call());
    latest.observe(result());
    await latest.settle();
    latest.observe(init([caps[0]]));
    expect(records.get('session', 'call')).toBeUndefined();
    expect(records.get('session', 'old')).toBeDefined();
    records.revokeServer('my.app');
    expect(records.get('session', 'old')).toBeUndefined();
  });

  it('aborting a later query preserves ready apps from earlier queries in the same session', async () => {
    const { capture, records } = setup();
    capture.observe(init(caps));
    capture.observe(call('earlier'));
    capture.observe(result('earlier'));
    await capture.finishTurn();
    const later = setup(records).capture;
    later.observe(init(caps));
    later.observe(call('later'));
    later.observe(result('later'));
    await later.settle();
    expect(records.get('session', 'later')).toBeDefined();
    later.abort();
    expect(records.get('session', 'later')).toBeUndefined();
    expect(records.get('session', 'earlier')).toBeDefined();
  });
});
