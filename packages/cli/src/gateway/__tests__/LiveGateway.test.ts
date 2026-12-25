// @vitest-environment node
/**
 * LiveGateway routes tracker writes through the in-app MCP server. NIM-857:
 * `defineType`/`deleteType` previously ignored `result.isError`, so when the
 * MCP tool failed (e.g. `tracker_delete_type` throwing "no such function: ANY"
 * on the SQLite backend) the CLI still printed a false "Deleted" success. These
 * tests pin the contract that a tool-level error surfaces as a thrown error.
 */
import { describe, it, expect, vi } from 'vitest';
import { connectionError, ExitCode } from '../../cli/exitCodes.js';
import { LiveGateway } from '../LiveGateway.js';
import type { McpToolResult } from '../mcpClient.js';

function makeGateway(callTool: (...args: any[]) => Promise<McpToolResult>) {
  const gateway = new LiveGateway({ pid: 1, port: 1234, token: 'test-token' });
  // Replace the private MCP client with a stub so no real socket is opened.
  (gateway as any).client = { callTool: vi.fn(callTool) };
  return gateway;
}

describe('LiveGateway tool-error propagation (NIM-857)', () => {
  it('deleteType throws when the MCP tool returns isError', async () => {
    const gateway = makeGateway(async () => ({
      isError: true,
      summary: 'Error deleting tracker type: no such function: ANY',
      raw: {},
    }));

    await expect(gateway.deleteType('/tmp/ws', 'incident')).rejects.toThrow(/no such function: ANY/);
  });

  it('deleteType resolves when the MCP tool succeeds', async () => {
    const gateway = makeGateway(async () => ({
      isError: false,
      summary: "Deleted tracker type 'incident'.",
      structured: { action: 'deleted-type', type: 'incident' },
      raw: {},
    }));

    await expect(gateway.deleteType('/tmp/ws', 'incident')).resolves.toBeUndefined();
  });

  it('defineType throws when the MCP tool returns isError', async () => {
    const gateway = makeGateway(async () => ({
      isError: true,
      summary: 'Error defining tracker type: invalid schema',
      raw: {},
    }));

    await expect(
      gateway.defineType('/tmp/ws', { type: 'incident' }),
    ).rejects.toThrow(/invalid schema/);
  });

  it('defineType resolves when the MCP tool succeeds', async () => {
    const gateway = makeGateway(async () => ({
      isError: false,
      summary: "Defined tracker type 'incident'.",
      structured: { action: 'defined-type', type: 'incident' },
      raw: {},
    }));

    await expect(
      gateway.defineType('/tmp/ws', { type: 'incident' }),
    ).resolves.toBeUndefined();
  });
});

describe('LiveGateway tracker list adaptation', () => {
  it('forwards the all-items sentinel and preserves custom release fields', async () => {
    const callTool = vi.fn(async () => ({
      isError: false,
      summary: 'listed',
      structured: {
        items: [{
          id: 'release-1',
          issueKey: 'NIM-1',
          type: 'release',
          typeTags: ['release'],
          title: 'Next release',
          status: 'in-progress',
          customFields: {
            version: '0.71.0',
            items: [{ itemId: 'bug-1' }],
          },
        }],
      },
      raw: {},
    }));
    const gateway = makeGateway(callTool);

    const [release] = await gateway.listTrackers({
      workspace: '/ws',
      type: 'release',
      limit: -1,
    });

    // Always requests the full per-item payload: the CLI maps custom fields
    // (release version, members) that the lean agent default omits.
    expect(callTool).toHaveBeenCalledWith('/ws', 'tracker_list', {
      type: 'release',
      limit: -1,
      full: true,
    });
    expect(release.fields).toMatchObject({
      version: '0.71.0',
      items: [{ itemId: 'bug-1' }],
    });
  });

  // `--inbox` delegates to the MCP tool rather than reimplementing the
  // predicate, so an agent's queue and the app's inbox can't drift apart.
  it('forwards --inbox to the tracker_list tool', async () => {
    const callTool = vi.fn(async () => ({
      isError: false,
      summary: 'listed',
      structured: { items: [] },
      raw: {},
    }));
    const gateway = makeGateway(callTool);

    await gateway.listTrackers({ workspace: '/ws', inbox: true });

    expect(callTool).toHaveBeenCalledWith('/ws', 'tracker_list', { inbox: true, full: true });
  });
});

// `tracker_get` used to omit `archived` entirely, and the `?? false`
// below turned the absent key into a confident `false` -- so an archived item
// read back as active through `nim tracker get --json` permanently. Comments
// arrive as a top-level key (not in the customFields bag), so they need their
// own mapping or they land nowhere.
describe('LiveGateway tracker get adaptation', () => {
  function makeGetGateway(item: Record<string, unknown>) {
    return makeGateway(async () => ({
      isError: false,
      summary: 'retrieved',
      structured: { action: 'retrieved', item },
      raw: {},
    }));
  }

  it('carries archive and sync state through to the record', async () => {
    const gateway = makeGetGateway({
      id: 'bug-1',
      type: 'bug',
      title: 'Probe',
      archived: true,
      archivedAt: '2026-08-10T16:38:19.899Z',
      syncStatus: 'synced',
    });

    const record = await gateway.getTracker('/ws', 'bug-1');

    expect(record?.archived).toBe(true);
    expect(record?.syncStatus).toBe('synced');
  });

  it('maps top-level comments into system, not fields', async () => {
    const gateway = makeGetGateway({
      id: 'bug-1',
      type: 'bug',
      title: 'Probe',
      comments: [{ id: 'comment_1', body: 'PROBE-XYZZY', deleted: false }],
    });

    const record = await gateway.getTracker('/ws', 'bug-1');

    expect(record?.system.comments).toEqual([
      { id: 'comment_1', body: 'PROBE-XYZZY', deleted: false },
    ]);
    expect(record?.fields.comments).toBeUndefined();
  });

  it('leaves comments unset when the item carries none', async () => {
    const gateway = makeGetGateway({ id: 'bug-1', type: 'bug', title: 'Probe', comments: [] });

    const record = await gateway.getTracker('/ws', 'bug-1');

    expect(record?.system.comments).toBeUndefined();
    expect(record?.fields.comments).toBeUndefined();
  });
});

describe('LiveGateway tracker type list adaptation', () => {
  const workspace = '/fixture/workspace';

  it('rejects the native text error through the real MCP client normalizer', async () => {
    // Exact handler prefix/envelope; the exception detail is synthetic.
    const summary = 'Error listing tracker types: fixture schema loader failed';
    const fetchStub = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const request = JSON.parse(init?.body as string);
      if (request.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} }), {
          headers: { 'Content-Type': 'application/json', 'mcp-session-id': 'fixture-session' },
        });
      }
      if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (request.method !== 'tools/call') throw new Error('Unexpected inert MCP request');
      expect(request.params).toEqual({ name: 'tracker_list_types', arguments: { workspacePath: workspace } });
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: request.id,
        result: { content: [{ type: 'text', text: summary }], isError: true },
      }), { headers: { 'Content-Type': 'application/json' } });
    });

    try {
      // No replacement client: exercise callTool -> normalizeToolResult -> listTypes.
      // Every fetch is intercepted above; this test cannot reach the app.
      const gateway = new LiveGateway({ pid: 1, port: 1234, token: 'fixture-token' });
      await expect(gateway.listTypes(workspace)).rejects.toMatchObject({
        code: ExitCode.CONNECTION,
        message: summary,
      });
      expect(fetchStub).toHaveBeenCalledTimes(3);
    } finally {
      fetchStub.mockRestore();
    }
  });

  it('rejects isError even when a collection is present', async () => {
    const gateway = makeGateway(async () => ({
      isError: true,
      summary: 'Error listing tracker types: fixture failure',
      structured: { action: 'listed-types', count: 0, items: [] },
      raw: {},
    }));
    await expect(gateway.listTypes(workspace)).rejects.toMatchObject({
      code: ExitCode.CONNECTION,
      message: 'Error listing tracker types: fixture failure',
    });
  });

  it('uses the existing connection error code when an error has no summary', async () => {
    const gateway = makeGateway(async () => ({ isError: true, raw: {} }));
    await expect(gateway.listTypes(workspace)).rejects.toMatchObject({
      code: ExitCode.CONNECTION,
      message: 'Failed to list tracker types.',
    });
  });

  it('preserves a genuine empty native success and the workspace/tool arguments', async () => {
    const gateway = makeGateway(async () => ({
      isError: false,
      structured: { action: 'listed-types', count: 0, items: [] },
      raw: {},
    }));
    await expect(gateway.listTypes(workspace)).resolves.toEqual([]);
    expect((gateway as any).client.callTool).toHaveBeenCalledWith(workspace, 'tracker_list_types', {});
  });

  it('preserves native identifiers, order, duplicates and existing summary fields', async () => {
    const items = [
      { type: 'Zulu', name: 'ignored', displayName: 'Zulu type', builtin: false, tableView: { defaultColumns: ['title'] } },
      { type: 'alpha', displayName: 'Alpha type', builtin: true },
      { type: 'alpha', displayName: 'Another alpha', builtin: false },
    ];
    const gateway = makeGateway(async () => ({
      isError: false,
      structured: { action: 'listed-types', count: items.length, items },
      raw: {},
    }));
    await expect(gateway.listTypes(workspace)).resolves.toEqual([
      { type: 'Zulu', displayName: 'Zulu type', builtin: false, defaultColumns: ['title'] },
      { type: 'alpha', displayName: 'Alpha type', builtin: true, defaultColumns: undefined },
      { type: 'alpha', displayName: 'Another alpha', builtin: false, defaultColumns: undefined },
    ]);
  });

  it('preserves the untagged types collection and nullish name fallback', async () => {
    const gateway = makeGateway(async () => ({
      structured: { types: [{ type: null, name: 'Legacy', displayName: 'Legacy type', tableView: { defaultColumns: ['title'] } }] },
      raw: {},
    }));
    await expect(gateway.listTypes(workspace)).resolves.toEqual([
      { type: 'Legacy', displayName: 'Legacy type', builtin: undefined, defaultColumns: ['title'] },
    ]);
  });

  it('preserves types precedence when both compatibility collections exist', async () => {
    const gateway = makeGateway(async () => ({
      structured: { types: [{ name: 'preferred' }], items: [{ type: 'other' }] },
      raw: {},
    }));
    await expect(gateway.listTypes(workspace)).resolves.toEqual([
      { type: 'preferred', displayName: undefined, builtin: undefined, defaultColumns: undefined },
    ]);
  });

  it('preserves an untagged items list and nullish collection fallback', async () => {
    const gateway = makeGateway(async () => ({ structured: { types: null, items: [] }, raw: {} }));
    await expect(gateway.listTypes(workspace)).resolves.toEqual([]);
  });

  it('preserves valid optional compatibility metadata', async () => {
    const gateway = makeGateway(async () => ({ structured: { count: 1, types: [{ name: 'legacy' }] }, raw: {} }));
    await expect(gateway.listTypes(workspace)).resolves.toEqual([
      { type: 'legacy', displayName: undefined, builtin: undefined, defaultColumns: undefined },
    ]);
  });

  it.each([
    ['missing payload', undefined],
    ['null payload', null],
    ['array payload', []],
    ['text payload', 'not a type collection'],
    ['missing collection', {}],
    ['unrecognized error payload', { error: 'fixture error' }],
    ['null collection', { items: null }],
    ['non-array collection', { items: {} }],
    ['malformed preferred collection', { types: {}, items: [] }],
    ['null item', { items: [null] }],
    ['array item', { items: [[]] }],
    ['primitive item', { items: ['plan'] }],
    ['missing identifier', { items: [{}] }],
    ['empty identifier', { items: [{ type: '' }] }],
    ['invalid identifier without a name substitution', { items: [{ type: 0, name: 'legacy' }] }],
    ['wrong action', { action: 'deleted-type', count: 0, items: [] }],
    ['null action', { action: null, count: 0, items: [] }],
    ['native missing count', { action: 'listed-types', items: [] }],
    ['partial native collection', { action: 'listed-types', count: 2, items: [{ type: 'plan' }] }],
    ['native count mismatch', { action: 'listed-types', count: 1, items: [] }],
    ['native nonnumeric count', { action: 'listed-types', count: '0', items: [] }],
    ['negative compatibility count', { count: -1, types: [] }],
    ['null compatibility count', { count: null, types: [] }],
    ['partial compatibility collection', { count: 2, types: [{ name: 'legacy' }] }],
  ])('rejects %s with the connection error code', async (_label, structured) => {
    const gateway = makeGateway(async () => ({ isError: false, structured, raw: {} }));
    await expect(gateway.listTypes(workspace)).rejects.toMatchObject({
      code: ExitCode.CONNECTION,
      message: 'Invalid or incomplete tracker type list response.',
    });
  });

  it('propagates a transport/RPC connection error unchanged', async () => {
    const error = connectionError('MCP tool tracker_list_types failed: fixture RPC error');
    const gateway = makeGateway(async () => { throw error; });
    await expect(gateway.listTypes(workspace)).rejects.toBe(error);
  });
});
