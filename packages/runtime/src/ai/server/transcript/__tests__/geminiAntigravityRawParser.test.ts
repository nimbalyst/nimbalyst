// @vitest-environment node
/**
 * Covers the Gemini transcript parser, including the rows written while the
 * provider shipped as an extension.
 *
 * The continuity case is the point of this file. Moving Gemini in-tree changes
 * the `source` stamped on new rows (`gemini-antigravity/antigravity-server` ->
 * `antigravity-gemini-agent`) but must NOT change how an existing session's
 * rows are read — the provider id on the session row is unchanged, the content
 * shape is unchanged, and a user's old Gemini conversations have to keep
 * rendering. A regression here blanks history silently rather than failing.
 */
import { describe, expect, it } from 'vitest';

import { GeminiAntigravityRawParser } from '../parsers/GeminiAntigravityRawParser';
import { selectRawParser } from '../processDescriptor';
import type { RawMessage } from '../TranscriptTransformer';
import type { ParseContext } from '../parsers/IRawMessageParser';

const CONTEXT = {} as ParseContext;
const AT = new Date('2026-08-26T12:00:00.000Z');

function raw(overrides: Partial<RawMessage>): RawMessage {
  return {
    id: 1,
    sessionId: 's1',
    source: 'antigravity-gemini-agent',
    direction: 'output',
    content: '',
    createdAt: AT,
    ...overrides,
  };
}

describe('selectRawParser', () => {
  it('routes antigravity-gemini-agent to its own parser', () => {
    // Before this, Gemini fell through to the claude-code default, where a tool
    // row parsed as JSON, matched no Claude shape, and vanished.
    expect(selectRawParser('antigravity-gemini-agent')).toBe('gemini-antigravity');
  });
});

describe('GeminiAntigravityRawParser', () => {
  const parser = new GeminiAntigravityRawParser();

  it('reads a prompt row as a user message', async () => {
    const out = await parser.parseMessage(
      raw({ direction: 'input', content: 'respond with: hi', metadata: { role: 'user' } }),
      CONTEXT,
    );
    expect(out).toEqual([
      { type: 'user_message', text: 'respond with: hi', mode: 'agent', createdAt: AT },
    ]);
  });

  it('preserves image attachments from input row metadata on the user message', async () => {
    const attachments = [
      {
        id: 'att-1',
        type: 'image' as const,
        filename: 'pasted-image-2026-12-07T21-41-20.png',
        filepath: '/tmp/pasted-image-2026-12-07T21-41-20.png',
        mimeType: 'image/png',
        size: 12345,
        addedAt: 1796679680549,
      },
    ];
    const out = await parser.parseMessage(
      raw({
        direction: 'input',
        content: 'Look at @pasted-image-2026-12-07T21-41-20.png',
        metadata: { role: 'user', mode: 'planning', attachments },
      }),
      CONTEXT,
    );
    expect(out).toEqual([
      {
        type: 'user_message',
        text: 'Look at @pasted-image-2026-12-07T21-41-20.png',
        mode: 'planning',
        attachments,
        createdAt: AT,
      },
    ]);
  });

  it('emits an attachment-only user message when input content is blank', async () => {
    const attachments = [
      {
        id: 'att-2',
        type: 'image' as const,
        filename: 'screenshot.png',
        filepath: '/tmp/screenshot.png',
        mimeType: 'image/png',
        size: 4096,
        addedAt: 1796679680549,
      },
    ];
    const out = await parser.parseMessage(
      raw({
        direction: 'input',
        content: '   ',
        metadata: { role: 'user', attachments },
      }),
      CONTEXT,
    );
    expect(out).toEqual([
      {
        type: 'user_message',
        text: '',
        mode: 'agent',
        attachments,
        createdAt: AT,
      },
    ]);
  });

  it('reads an answer row as an assistant message', async () => {
    const out = await parser.parseMessage(
      raw({ content: 'Here is the answer.', metadata: { role: 'assistant' } }),
      CONTEXT,
    );
    expect(out).toEqual([
      { type: 'assistant_message', text: 'Here is the answer.', createdAt: AT },
    ]);
  });

  it('keeps an answer that happens to be valid JSON as prose', async () => {
    // An answer discussing a JSON payload must not be parsed as a tool row and
    // dropped. The role, not the content shape, decides.
    const out = await parser.parseMessage(
      raw({ content: '{"result": "the config uses this shape"}', metadata: { role: 'assistant' } }),
      CONTEXT,
    );
    expect(out).toHaveLength(1);
    expect(out[0].type).toBe('assistant_message');
  });

  it('restores a permission widget and its decision while preserving quoted assistant JSON', async () => {
    const context = { hasToolCall: () => false, findByProviderToolCallId: async () => null } as unknown as ParseContext;
    const content = JSON.stringify({ type: 'nimbalyst_tool_use', id: 'approval', name: 'ToolPermission', input: { toolName: 'Bash' } });
    const result = JSON.stringify({ type: 'nimbalyst_tool_result', tool_use_id: 'approval', result: 'denied' });
    expect(await parser.parseMessage(raw({ content }), context)).toMatchObject([
      { type: 'tool_call_started', providerToolCallId: 'approval', toolName: 'ToolPermission' },
    ]);
    expect(await parser.parseMessage(raw({ content: result }), context)).toMatchObject([
      { type: 'tool_call_completed', providerToolCallId: 'approval', result: 'denied' },
    ]);
    expect(await parser.parseMessage(raw({ content, metadata: { role: 'assistant' } }), context)).toMatchObject([
      { type: 'assistant_message', text: content },
    ]);
  });

  it.each([
    ['mcp__nimbalyst__update_session_meta', { before: { tags: [] }, after: { tags: ['test'] }, summary: 'Added test' }],
    ['Run mcp_nimbalyst-trackers_tracker_list', { structured: { items: [] }, summary: 'No items' }],
    ['mcp__nimbalyst-host__list_spawned_sessions', { sessions: [{ id: 'child' }] }],
  ] as const)('projects the MCP payload from a saved Gemini ACP result for %s', async (name, payload) => {
    const text = JSON.stringify(payload);
    const result = { success: true, status: 'completed', output: text, result: [text] };
    const events = await parser.parseMessage(raw({
      metadata: { role: 'tool' }, content: JSON.stringify({ name, args: {}, result }),
    }), CONTEXT);
    expect(events[0]).toMatchObject({ toolName: name.startsWith('Run ') ? 'mcp__nimbalyst-trackers__tracker_list' : name });
    expect(events[1]).toMatchObject({ result: text, isError: false });
  });

  it('restores the selected extension identity and arguments from a saved proxy call', async () => {
    const name = 'mcp__nimbalyst-developer__developer_git_log';
    const args = { limit: 4 };
    const events = await parser.parseMessage(raw({
      metadata: { role: 'tool' }, content: JSON.stringify({
        name: 'Run mcp_nimbalyst_call_tool', args: { name, arguments_json: JSON.stringify(args) },
        result: { success: true, status: 'completed', output: 'history' },
      }),
    }), CONTEXT);
    expect(events[0]).toMatchObject({ toolName: name, arguments: args });
    expect(events[1]).toMatchObject({ isError: false, result: 'history' });
  });

  it('retains screenshot image blocks and explicit ACP errors', async () => {
    const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' };
    const name = 'mcp__nimbalyst__capture_editor_screenshot';
    const parse = (result: unknown) => parser.parseMessage(raw({
      metadata: { role: 'tool' }, content: JSON.stringify({ name, result }),
    }), CONTEXT);
    expect((await parse({ success: true, status: 'completed', result: [image] }))[1]).toMatchObject({
      isError: false, result: JSON.stringify({ content: [image] }),
    });
    expect((await parse({ success: false, error: 'Window closed' }))[1]).toMatchObject({
      isError: true, result: 'Window closed',
    });
  });

  it('matches a host-owned commit proposal and its outcome by the generated proposal ID', async () => {
    const context = { hasToolCall: () => false, findByProviderToolCallId: async () => null } as unknown as ParseContext;
    const proposal = { type: 'git_commit_proposal', proposalId: 'host-id', filesToStage: ['guide.md'], autoApproved: false };
    expect(await parser.parseMessage(raw({ source: 'mcp', content: JSON.stringify(proposal) }), context)).toMatchObject([
      { type: 'tool_call_started', toolName: 'developer_git_commit_proposal', providerToolCallId: 'host-id', arguments: { filesToStage: ['guide.md'] } },
    ]);
    const response = { type: 'git_commit_proposal_response', proposalId: 'host-id', action: 'committed', commitHash: 'abc' };
    expect(await parser.parseMessage(raw({ source: 'nimbalyst', content: JSON.stringify(response) }), context)).toMatchObject([
      { type: 'tool_call_completed', providerToolCallId: 'host-id', status: 'completed', result: JSON.stringify({ action: 'committed', commitHash: 'abc' }) },
    ]);
  });

  it('expands a tool row into a started/completed pair with the file it targeted', async () => {
    const out = await parser.parseMessage(
      raw({
        content: JSON.stringify({
          name: 'write_file',
          args: { path: 'src/a.ts', content: 'x' },
          result: 'Wrote src/a.ts (1 bytes, 1 line(s)).',
        }),
        metadata: { role: 'tool', toolUseId: 'agy-123-0' },
      }),
      CONTEXT,
    );

    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      type: 'tool_call_started',
      toolName: 'write_file',
      targetFilePath: 'src/a.ts',
      providerToolCallId: 'agy-123-0',
    });
    expect(out[1]).toMatchObject({
      type: 'tool_call_completed',
      providerToolCallId: 'agy-123-0',
      status: 'completed',
      isError: false,
    });
  });

  it('marks a failed tool call as an error', async () => {
    const out = await parser.parseMessage(
      raw({
        content: JSON.stringify({
          name: 'run_command',
          args: { command: 'false' },
          result: { isError: true, error: 'Tool "run_command" is not available in this session.' },
        }),
        metadata: { role: 'tool', toolUseId: 'agy-123-1' },
      }),
      CONTEXT,
    );
    expect(out[1]).toMatchObject({ type: 'tool_call_completed', status: 'error', isError: true });
  });

  describe('rows written while Gemini was an extension', () => {
    // Verbatim shape from an existing session row: the source names the
    // extension's backend module, and there is no toolUseId in the metadata.
    const LEGACY_SOURCE = 'gemini-antigravity/antigravity-server';

    it('still reads a legacy prompt row', async () => {
      const out = await parser.parseMessage(
        raw({
          source: LEGACY_SOURCE,
          direction: 'input',
          content: 'respond with: hi',
          metadata: {
            role: 'user',
            timestamp: 1784728188693,
            model: 'gemini-3.5-flash-extra-low',
            documentContext: { mode: 'agent' },
          },
        }),
        CONTEXT,
      );
      expect(out).toEqual([
        { type: 'user_message', text: 'respond with: hi', mode: 'agent', createdAt: AT },
      ]);
    });

    it('gives a legacy tool row a stable synthetic id derived from the row', async () => {
      const legacy = raw({
        id: 4242,
        source: LEGACY_SOURCE,
        content: JSON.stringify({ name: 'read_file', args: { path: 'a.ts' }, result: 'contents' }),
        metadata: { role: 'tool', timestamp: 1784728188693 },
      });

      const first = await parser.parseMessage(legacy, CONTEXT);
      const second = await parser.parseMessage(legacy, CONTEXT);

      // Derived from the row id, so re-parsing the same session does not mint a
      // second, duplicate tool card.
      expect(first[0]).toMatchObject({ providerToolCallId: 'gemini-tool-4242' });
      expect(second[0]).toMatchObject({ providerToolCallId: 'gemini-tool-4242' });
    });
  });

  it('drops a corrupt tool row rather than showing it as conversation', async () => {
    const out = await parser.parseMessage(
      raw({ content: 'not json at all', metadata: { role: 'tool' } }),
      CONTEXT,
    );
    expect(out).toEqual([]);
  });
});
