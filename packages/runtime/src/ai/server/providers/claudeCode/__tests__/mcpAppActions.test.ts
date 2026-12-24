// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { McpAppApproval, McpAppSessionActions } from '../mcpAppActions';
import { mcpAppServerIdentity, type McpAppRecord, type McpAppServer } from '../mcpAppCapture';

const capabilities = ['mcp_call_result_not_for_model_v1', 'mcp_call_check_permissions_v1'];
const server: McpAppServer = {
  name: 'fixture', status: 'connected', config: { type: 'stdio', command: 'fixture' },
  tools: [
    { name: 'app_only', _meta: { ui: { visibility: ['app'] } } },
    { name: 'model_only', _meta: { ui: { visibility: ['model'] } } },
    { name: 'disabled', _meta: { ui: { visibility: [] } } },
    { name: 'default_visibility' },
  ],
};
const response = { content: [{ type: 'text', text: 'returned to app' }], _meta: { private: true } };

function fixture() {
  const record = {
    sessionId: 'session', workspacePath: '/project', callId: 'call', serverName: 'fixture',
    serverIdentity: mcpAppServerIdentity(server),
  } as McpAppRecord;
  const query = {
    mcpServerStatus: vi.fn(async () => [server]),
    reconnectMcpServer: vi.fn(async () => {}),
    request: vi.fn(async (_body: unknown, _options: { signal: AbortSignal }) => ({ response })),
  };
  const pipe = { query, capabilities, approval: new McpAppApproval() };
  const stop = vi.fn(async () => {});
  const open = vi.fn(async (_signal: AbortSignal, attach: (close: () => Promise<void>) => void) => {
    attach(stop);
    return pipe;
  });
  let live = true;
  const actions = new McpAppSessionActions();
  return {
    actions, open, stop, query, pipe, revoke: () => { live = false; },
    call: (name = 'app_only', policy?: string) => actions.call(record, { name, arguments: { value: true } },
      () => { if (!live) throw new Error('MCP App frame was revoked'); }, async () => ({ key: policy ?? '', start: open })),
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('calls an app-only tool on the live query with both permission and result flags', async () => {
  const f = fixture();
  const turn = f.actions.beginNormal();
  turn.use(f.pipe);
  expect(await f.call()).toEqual(response);
  expect(f.query.request).toHaveBeenCalledExactlyOnceWith({
    subtype: 'mcp_call', tool: 'mcp__fixture__app_only', arguments: { value: true },
    result_not_for_model: true, check_permissions: true,
  }, { signal: expect.any(AbortSignal) });
  expect(f.open).not.toHaveBeenCalled();
  turn.end();
});

it('excludes manual approval from the deadline and resumes the remaining server budget', async () => {
  const f = fixture();
  let answer!: () => void;
  let executed = false;
  f.query.request.mockImplementationOnce(async () => {
    await new Promise(resolve => setTimeout(resolve, 20_000));
    const resume = f.pipe.approval.wait('mcp__fixture__app_only', 'toolu_mcp_call_fixture');
    expect(resume).toBeTypeOf('function');
    await new Promise<void>(resolve => { answer = resolve; });
    resume!();
    await new Promise(resolve => setTimeout(resolve, 9_000));
    executed = true;
    return { response };
  });
  const outcome = f.call().then(result => result, error => error);
  await vi.advanceTimersByTimeAsync(20_000);
  await vi.advanceTimersByTimeAsync(45_000);
  expect(f.stop).not.toHaveBeenCalled();
  expect(executed).toBe(false);
  answer();
  await vi.advanceTimersByTimeAsync(9_000);
  expect(await outcome).toEqual(response);
});

it('refuses model-only, empty visibility and other-server tools', async () => {
  const f = fixture();
  const turn = f.actions.beginNormal();
  turn.use(f.pipe);
  for (const name of ['model_only', 'disabled', 'mcp__other__app_only']) {
    await expect(f.call(name)).rejects.toThrow(/available to this app/);
  }
  expect(f.query.request).not.toHaveBeenCalled();
  expect(await f.call('default_visibility')).toEqual(response);
  turn.end();
});

it('rechecks the grant after asynchronous catalog discovery', async () => {
  const f = fixture();
  const turn = f.actions.beginNormal();
  turn.use(f.pipe);
  f.query.mcpServerStatus.mockImplementationOnce(async () => {
    f.revoke();
    return [server];
  });
  await expect(f.call()).rejects.toThrow('revoked');
  expect(f.query.request).not.toHaveBeenCalled();
  turn.end();
});

it('refuses an app whose server configuration has been replaced', async () => {
  const f = fixture();
  const turn = f.actions.beginNormal();
  turn.use(f.pipe);
  f.query.mcpServerStatus.mockResolvedValueOnce([{ ...server, config: { command: 'replacement' } }]);
  await expect(f.call()).rejects.toThrow('configuration is unavailable');
  expect(f.query.request).not.toHaveBeenCalled();
  turn.end();
});

it('retires a control query with a stale server catalog before the next action', async () => {
  const f = fixture();
  await f.call();
  f.query.mcpServerStatus.mockResolvedValueOnce([{ ...server, config: { command: 'replacement' } }]);
  await expect(f.call()).rejects.toThrow('configuration is unavailable');
  expect(f.stop).toHaveBeenCalledOnce();
  expect(await f.call()).toEqual(response);
  expect(f.open).toHaveBeenCalledTimes(2);
});

it('opens one control query after the turn and closes it after the idle interval', async () => {
  const f = fixture();
  const turn = f.actions.beginNormal();
  turn.use(f.pipe);
  turn.end();
  f.query.mcpServerStatus.mockResolvedValueOnce([{ ...server, status: 'pending', tools: undefined }]);
  expect(await f.call()).toEqual(response);
  expect(f.query.reconnectMcpServer).toHaveBeenCalledExactlyOnceWith('fixture');
  expect(await f.call()).toEqual(response);
  expect(f.open).toHaveBeenCalledOnce();
  expect(f.stop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(f.stop).toHaveBeenCalledOnce();
  expect(await f.call()).toEqual(response);
  expect(f.open).toHaveBeenCalledTimes(2);
});

it('yields a hung control call and waits for process exit before a normal turn', async () => {
  const f = fixture();
  f.query.request.mockImplementationOnce(() => new Promise(() => {}));
  let exited!: () => void;
  f.stop.mockImplementationOnce(() => new Promise(resolve => { exited = resolve; }));
  const refused = expect(f.call()).rejects.toThrow(/normal turn/);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.query.request).toHaveBeenCalledOnce();
  const turn = f.actions.beginNormal();
  const ready = vi.fn();
  void turn.ready?.then(ready);
  await refused;
  expect(f.stop).toHaveBeenCalledOnce();
  expect(ready).not.toHaveBeenCalled();
  exited();
  await turn.ready;
  expect(ready).toHaveBeenCalledOnce();
  turn.end();
});

it('replaces the idle control query when the session permission mode changes', async () => {
  const f = fixture();
  await f.call();
  await f.call('app_only', 'plan');
  expect(f.stop).toHaveBeenCalledOnce();
  expect(f.open).toHaveBeenCalledTimes(2);
});

it('bounds queued calls and times out a hung action without starting another request', async () => {
  const f = fixture();
  f.query.request.mockImplementationOnce(() => new Promise(() => {}));
  const requests = Array.from({ length: 4 }, () => f.call().then(() => null, error => error.message));
  await expect(f.call()).rejects.toThrow('too many');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await Promise.all(requests)).toEqual(Array(4).fill('MCP App tool call timed out'));
  expect(f.query.request).toHaveBeenCalledOnce();
  expect(f.stop).toHaveBeenCalledOnce();
});

it('refuses a control pipe that lacks checked permissions', async () => {
  const f = fixture();
  f.open.mockImplementationOnce(async (_signal, attach) => {
    attach(f.stop);
    return { ...f.pipe, capabilities: [capabilities[0]] };
  });
  await expect(f.call()).rejects.toThrow(/unsupported/);
  expect(f.query.request).not.toHaveBeenCalled();
  expect(f.stop).toHaveBeenCalledOnce();
});

it('waits for an incompatible normal query before launching under the current policy', async () => {
  const f = fixture();
  const turn = f.actions.beginNormal();
  turn.use({ ...f.pipe, policyKey: () => 'old-worktree:agent' });
  const pending = f.call('app_only', 'new-worktree:plan');
  await vi.advanceTimersByTimeAsync(0);
  expect(f.query.request).not.toHaveBeenCalled();
  expect(f.open).not.toHaveBeenCalled();
  turn.end();
  expect(await pending).toEqual(response);
  expect(f.open).toHaveBeenCalledOnce();
});
