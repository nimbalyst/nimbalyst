// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';

import type { AgentMessage } from '../../ai/server/types';
import type { ParseContext } from '../../ai/server/transcript/parsers/IRawMessageParser';
import { OpenCodeRawParser } from '../../ai/server/transcript/parsers/OpenCodeRawParser';
import type { RawMessage } from '../../ai/server/transcript/TranscriptTransformer';
import { coalesceOpenCodeTextForSync, createOpenCodeTextCoalescer } from '../openCodeTextCoalescer';
import { decrypt } from '../collabV3Crypto';
import { encryptSessionMessage } from '../encryptSessionMessage';
import { setSyncLocalImageLoader } from '../syncDisplayImages';
import {
  MAX_SYNC_ROW_CONTENT_BYTES,
  setSyncImageCompressor,
  shouldSyncMessageForSessionRoom,
  truncateContentForSync,
} from '../syncContentTruncator';

afterEach(() => { setSyncImageCompressor(null); setSyncLocalImageLoader(null); });

/** Build a claude-code tool_result message carrying one inline image block. */
function screenshotMessage(data: string, mediaType = 'image/png'): string {
  return JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [
        {
          tool_use_id: 'toolu_shot',
          type: 'tool_result',
          content: [{ type: 'image', source: { type: 'base64', media_type: mediaType, data } }],
        },
      ],
    },
    session_id: 'abc',
  });
}

describe('truncateContentForSync', () => {
  it('keeps unknown-provider text whole up to the inline row limit and elides it past that', () => {
    // The limit counts the content as it is escaped into the encrypted envelope, quotes included.
    const fits = 'x'.repeat(MAX_SYNC_ROW_CONTENT_BYTES - 2);
    expect(truncateContentForSync(fits, 'custom-provider').content).toBe(fits);

    const over = truncateContentForSync(fits + 'x', 'custom-provider');
    expect(over.content).toMatch(/^\[Full custom-provider message elided from mobile sync: .+ raw\. View on desktop for the full content\.\]$/);
    expect(over.stats.elidedBytes).toBeGreaterThan(MAX_SYNC_ROW_CONTENT_BYTES - 512);
  });

  it('counts JSON escaping toward the inline row limit', () => {
    const quotes = '"'.repeat(MAX_SYNC_ROW_CONTENT_BYTES / 2);
    expect(truncateContentForSync(quotes, 'custom-provider').content).toContain('elided from mobile sync');
  });

  // SessionRoom.MAX_ENCRYPTED_CONTENT_BYTES compares the base64 ciphertext length to 512 KiB.
  const SERVER_MAX_ENCRYPTED_CONTENT_CHARS = 512 * 1024;
  async function encryptRow(content: string, metadata: Record<string, unknown>) {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const encrypted = await encryptSessionMessage({
      sessionId: 's', source: 'custom-provider', direction: 'output', content, metadata, createdAt: new Date(0),
    } as AgentMessage, key);
    return { encrypted, envelope: JSON.parse(await decrypt(encrypted.encryptedContent, encrypted.iv, key)) };
  }

  it('a content-limit row keeps its content and fits the server inline cap once encrypted', async () => {
    const content = 'x'.repeat(MAX_SYNC_ROW_CONTENT_BYTES - 2);
    const { encrypted, envelope } = await encryptRow(content, { usage: { inputTokens: 1, outputTokens: 2 } });
    expect(encrypted.encryptedContent.length).toBeLessThanOrEqual(SERVER_MAX_ENCRYPTED_CONTENT_CHARS);
    expect(envelope.content).toBe(content);
  });

  it.each([32 * 1024, 600 * 1024])('a content-limit row with %i bytes of metadata still fits the server inline cap', async (metadataBytes) => {
    const content = 'x'.repeat(MAX_SYNC_ROW_CONTENT_BYTES - 2);
    const { encrypted, envelope } = await encryptRow(content, { blob: 'm'.repeat(metadataBytes) });
    expect(encrypted.encryptedContent.length).toBeLessThanOrEqual(SERVER_MAX_ENCRYPTED_CONTENT_CHARS);
    expect(envelope.content).toMatch(/^\[Full custom-provider message elided from mobile sync: /);
  });

  it('leaves a display image path-only when the row metadata leaves no room for its bytes', async () => {
    setSyncLocalImageLoader(async () => ({ data: 'i'.repeat(300 * 1024), mimeType: 'image/jpeg' }));
    const row = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{
      type: 'tool_use', id: 'toolu_display', name: 'mcp__nimbalyst__display_to_user',
      input: { items: [{ description: 'shot', image: { path: '/shot.png' } }] },
    }] } });
    const { encrypted, envelope } = await encryptRow(row, { blob: 'm'.repeat(100 * 1024) });
    expect(encrypted.encryptedContent.length).toBeLessThanOrEqual(SERVER_MAX_ENCRYPTED_CONTENT_CHARS);
    expect(JSON.parse(envelope.content).message.content[0].input.items[0].image).toEqual({ path: '/shot.png' });
  });

  it('bounds tool output field by field, far below the whole-row clamp (#1711)', () => {
    const big = 'x'.repeat(2_000_000);
    const smallResult = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] };
    const largeJson = JSON.stringify(Array.from({ length: 20_000 }, (_, i) => ({ i, v: 'abcdefgh' })));
    const cases: Array<[string, string]> = [
      ['claude-code', JSON.stringify({ type: 'user', message: smallResult, tool_use_result: { stdout: big, stderr: '' } })],
      ['claude-code', JSON.stringify({ type: 'user', message: smallResult, tool_use_result: { file: { filePath: '/a', content: big } } })],
      ['openai-codex', JSON.stringify({ method: 'item/completed', params: { item: { type: 'commandExecution', id: 'c', aggregatedOutput: largeJson } } })],
      ['opencode', JSON.stringify({ rawEvent: { type: 'message.part.updated', properties: { part: { type: 'tool', tool: 'bash', state: { status: 'completed', output: big } } } } })],
      ['copilot-cli', JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: big }] } })],
    ];
    for (const [source, raw] of cases) {
      expect(truncateContentForSync(raw, source).content.length, source).toBeLessThan(32 * 1024);
    }
  });

  it('bounds an OpenCode tool output in the stored bare event shape and keeps the tool part', () => {
    // OpenCodeProvider stores the bare SSE event { type, properties }, with no
    // rawEvent wrapper. A large output must be trimmed in place, not replace
    // the whole event with the elided-message marker the phone shows as text.
    const raw = JSON.stringify({
      type: 'message.part.updated',
      properties: { part: { type: 'tool', tool: 'bash', state: { status: 'completed', output: 'x'.repeat(2_000_000) } } },
    });
    const out = truncateContentForSync(raw, 'opencode').content;
    expect(out.length).toBeLessThan(32 * 1024);
    const part = JSON.parse(out).properties.part;
    expect(part).toMatchObject({ type: 'tool', tool: 'bash', state: { status: 'completed' } });
    expect(part.state.output).toContain('[Output elided from mobile sync; view on desktop]');
  });

  it('truncates the top-level tool_use_result so Edit results do not hit the whole-message marker', () => {
    // Claude Code attaches a `tool_use_result` sibling to message.content on
    // Edit/Write tool-result messages (filePath, oldString, newString,
    // originalFile, structuredPatch). For a large-file edit it is tens of KB and
    // lives OUTSIDE message.content, so per-block truncation never touches it --
    // the message then trips MAX_SYNC_MESSAGE_BYTES and gets replaced by the
    // opaque "[Full claude-code message elided...]" marker, which mobile renders
    // as a stray text bubble. The tool_result block content itself is tiny.
    const raw = JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            tool_use_id: 'toolu_x',
            type: 'tool_result',
            content: 'The file /a/b/MarkdownRenderer.tsx has been updated successfully.',
          },
        ],
      },
      parent_tool_use_id: null,
      session_id: 'abc',
      tool_use_result: {
        filePath: '/a/b/MarkdownRenderer.tsx',
        oldString: 'x'.repeat(6 * 1024),
        newString: 'y'.repeat(6 * 1024),
        originalFile: 'z'.repeat(20 * 1024),
        structuredPatch: Array.from({ length: 200 }, (_, i) => ({ line: i, text: 'patch'.repeat(8) })),
        userModified: false,
      },
    });

    const result = truncateContentForSync(raw, 'claude-code');

    expect(result.stats.bytesAfter).toBeLessThanOrEqual(16 * 1024);
    expect(result.content).not.toContain('Full claude-code message elided');
    // Still valid JSON with the small tool_result intact (so mobile renders the
    // tool completion, not a stray bubble).
    const parsed = JSON.parse(result.content);
    expect(parsed.message.content[0].content).toContain('has been updated successfully');
    expect(parsed.tool_use_result.filePath).toBe('/a/b/MarkdownRenderer.tsx');
  });

  it('strips the dead thinking signature blob from sync but keeps the thinking text', () => {
    const raw = JSON.stringify({
      type: 'assistant',
      message: {
        id: 'msg_1',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'short reasoning', signature: 'A'.repeat(12 * 1024) },
          { type: 'text', text: 'Done.' },
        ],
      },
    });

    const result = truncateContentForSync(raw, 'claude-code');
    const parsed = JSON.parse(result.content);
    const thinkingBlock = parsed.message.content[0];

    expect(thinkingBlock.signature).toBeUndefined();
    expect(thinkingBlock.thinking).toBe('short reasoning');
    expect(parsed.message.content[1].text).toBe('Done.');
    expect(result.stats.elidedBytes).toBeGreaterThan(11 * 1024);
  });

  it('caps known-provider sync rows even after per-block truncation', () => {
    const raw = JSON.stringify({
      message: {
        content: [
          { type: 'tool_result', content: 'a'.repeat(12 * 1024) },
          { type: 'tool_result', content: 'b'.repeat(12 * 1024) },
          { type: 'tool_result', content: 'c'.repeat(12 * 1024) },
          { type: 'tool_use', name: 'read', input: { path: '/tmp/file.txt' } },
        ],
      },
    });

    const result = truncateContentForSync(raw, 'claude-code');

    expect(result.stats.bytesAfter).toBeLessThanOrEqual(16 * 1024);
    expect(result.stats.blocksTruncated).toBeGreaterThan(1);
  });

  it('preserves Codex app-server command events while truncating nested output', () => {
    const raw = JSON.stringify({
      method: 'item/completed',
      params: {
        item: {
          id: 'cmd-1',
          type: 'commandExecution',
          status: 'completed',
          command: 'cat large.log',
          aggregatedOutput: 'x'.repeat(32 * 1024),
          exitCode: 0,
        },
        threadId: 'thread-1',
        turnId: 'turn-1',
      },
    });

    const result = truncateContentForSync(raw, 'openai-codex');

    expect(result.stats.bytesAfter).toBeLessThanOrEqual(16 * 1024);
    expect(result.content).not.toContain('Full openai-codex message elided');
    const parsed = JSON.parse(result.content);
    expect(parsed.method).toBe('item/completed');
    expect(parsed.params.item.aggregatedOutput).toContain('elided from mobile sync');
    expect(parsed.params.item.command).toBe('cat large.log');
  });

  it('preserves Codex app-server MCP events while truncating nested result content', () => {
    const raw = JSON.stringify({
      method: 'item/completed',
      params: {
        item: {
          id: 'mcp-1',
          type: 'mcpToolCall',
          status: 'completed',
          server: 'posthog',
          tool: 'exec',
          arguments: { command: 'info execute-sql' },
          result: {
            content: [{ type: 'text', text: 'schema'.repeat(6 * 1024) }],
          },
        },
        threadId: 'thread-1',
        turnId: 'turn-1',
      },
    });

    const result = truncateContentForSync(raw, 'openai-codex');

    expect(result.stats.bytesAfter).toBeLessThanOrEqual(16 * 1024);
    expect(result.content).not.toContain('Full openai-codex message elided');
    const parsed = JSON.parse(result.content);
    expect(parsed.method).toBe('item/completed');
    expect(parsed.params.item.result.content[0].text).toHaveLength(4 * 1024);
    expect(parsed.params.item.result.content[0].text).toMatch(/^schemaschema/);
    expect(parsed.params.item.result.content[1].text).toContain('elided from mobile sync');
    expect(parsed.params.item.arguments).toEqual({ command: 'info execute-sql' });
  });

  describe('headless CLI agents (Grok Build, Cursor Agent)', () => {
    // `syncContentTruncator` carries a standing "keep in sync with the parser"
    // contract: a record type HeadlessAgentRawParser learns to render must be
    // added to the allowlist, or mobile silently shows less than the desktop.
    const RENDERED_BY_PARSER = ['item.completed', 'tool_call', 'tool_call_update', 'result'];
    const DROPPED_BY_PARSER = ['thought', 'text', 'available_commands', 'usage', 'thinking'];

    it('syncs exactly the record types the parser renders', () => {
      for (const source of ['grok-build', 'cursor-agent']) {
        for (const eventType of RENDERED_BY_PARSER) {
          expect(shouldSyncMessageForSessionRoom(source, { eventType })).toBe(true);
        }
        for (const eventType of DROPPED_BY_PARSER) {
          expect(shouldSyncMessageForSessionRoom(source, { eventType })).toBe(false);
        }
      }
    });

    it('syncs rows with no eventType, which are the user\'s own prompts', () => {
      expect(shouldSyncMessageForSessionRoom('grok-build', {})).toBe(true);
      expect(shouldSyncMessageForSessionRoom('cursor-agent', undefined)).toBe(true);
    });

    it('drops hidden rows', () => {
      expect(
        shouldSyncMessageForSessionRoom('cursor-agent', { eventType: 'tool_call' }, undefined, true),
      ).toBe(false);
    });
  });

  describe('gemini (antigravity)', () => {
    // The same parity contract, but Gemini's answer is "all of them". Its raw
    // log is not a vendor event stream — the host writes exactly three row
    // kinds and `GeminiAntigravityRawParser` renders every one, so any filter
    // added here would take something off mobile that desktop shows. Rows
    // written while Gemini shipped as an extension carry the older source and
    // must keep syncing too.
    const SOURCES = ['antigravity-gemini-agent', 'gemini-antigravity/antigravity-server'];

    it('syncs every row kind, on both the built-in and the legacy source', () => {
      for (const source of SOURCES) {
        for (const role of ['user', 'assistant', 'tool']) {
          expect(shouldSyncMessageForSessionRoom(source, { role })).toBe(true);
        }
        expect(shouldSyncMessageForSessionRoom(source, undefined)).toBe(true);
      }
    });
  });

  it('skips transient Codex app-server delta events from session-room sync', () => {
    expect(
      shouldSyncMessageForSessionRoom('openai-codex', {
        transport: 'app-server',
        eventType: 'item/agentMessage/delta',
      }),
    ).toBe(false);

    expect(
      shouldSyncMessageForSessionRoom('openai-codex', {
        transport: 'app-server',
        eventType: 'turn/diff/updated',
      }),
    ).toBe(false);
  });

  it('keeps completed Codex app-server events syncable', () => {
    expect(
      shouldSyncMessageForSessionRoom('openai-codex', {
        transport: 'app-server',
        eventType: 'item/completed',
      }),
    ).toBe(true);

    expect(
      shouldSyncMessageForSessionRoom('openai-codex', {
        transport: 'app-server',
        eventType: 'item/started',
      }),
    ).toBe(true);
  });

  it('skips transient Claude Code chunk types from session-room sync', () => {
    expect(
      shouldSyncMessageForSessionRoom(
        'claude-code',
        undefined,
        JSON.stringify({ type: 'tool_progress', name: 'Bash' }),
      ),
    ).toBe(false);

    expect(
      shouldSyncMessageForSessionRoom(
        'claude-code',
        undefined,
        JSON.stringify({ type: 'auth_status', isAuthenticating: true }),
      ),
    ).toBe(false);

    expect(
      shouldSyncMessageForSessionRoom(
        'claude-code',
        undefined,
        JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }),
      ),
    ).toBe(false);
  });

  it('skips claude-code thinking_tokens progress ticks from sync', () => {
    expect(
      shouldSyncMessageForSessionRoom(
        'claude-code',
        undefined,
        JSON.stringify({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 150 }),
      ),
    ).toBe(false);
  });

  it('skips transient Claude Code system subtypes (hooks, tasks)', () => {
    expect(
      shouldSyncMessageForSessionRoom(
        'claude-code',
        undefined,
        JSON.stringify({ type: 'system', subtype: 'hook_started', hook: 'PreToolUse' }),
      ),
    ).toBe(false);

    expect(
      shouldSyncMessageForSessionRoom(
        'claude-code',
        undefined,
        JSON.stringify({ type: 'system', subtype: 'task_progress' }),
      ),
    ).toBe(false);
  });

  it('drops the large non-rendering system/init chunk from sync', () => {
    // system/init is ~17 KB of tools/mcp_servers/slash_commands metadata that
    // no transcript consumer (desktop or mobile) renders. Syncing it wasted
    // bytes and -- worse -- the whole-message clamp rewrote it into a bare
    // "[Full claude-code message elided...]" marker string. On mobile that
    // string fails JSON.parse and falls through to the plain-text branch,
    // surfacing as a stray assistant bubble that desktop never shows.
    expect(
      shouldSyncMessageForSessionRoom(
        'claude-code',
        undefined,
        JSON.stringify({ type: 'system', subtype: 'init', session_id: 'abc', tools: [] }),
      ),
    ).toBe(false);
  });

  it('keeps durable Claude Code chunks syncable', () => {
    expect(
      shouldSyncMessageForSessionRoom(
        'claude-code',
        undefined,
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }),
      ),
    ).toBe(true);

    expect(
      shouldSyncMessageForSessionRoom(
        'claude-code',
        undefined,
        JSON.stringify({ type: 'system', subtype: 'compact_boundary' }),
      ),
    ).toBe(true);
  });

  it('drops claude-code result chunks except the num_turns===0 text-backfill case', () => {
    // Normal turn results duplicate the final assistant text and carry
    // usage/cost fields mobile never reads -- drop.
    expect(
      shouldSyncMessageForSessionRoom(
        'claude-code',
        undefined,
        JSON.stringify({ type: 'result', subtype: 'success', num_turns: 3, result: 'final text', usage: { input_tokens: 100 } }),
      ),
    ).toBe(false);

    // Unknown-slash-command turns (num_turns===0) render ONLY via the result
    // chunk -- keep.
    expect(
      shouldSyncMessageForSessionRoom(
        'claude-code',
        undefined,
        JSON.stringify({ type: 'result', subtype: 'success', num_turns: 0, result: 'Unknown command: /foo' }),
      ),
    ).toBe(true);

    // num_turns===0 with no result text renders nothing -- drop.
    expect(
      shouldSyncMessageForSessionRoom(
        'claude-code',
        undefined,
        JSON.stringify({ type: 'result', subtype: 'success', num_turns: 0, result: '   ' }),
      ),
    ).toBe(false);
  });

  it('applies claude-code transient filtering to claude-code-cli sessions', () => {
    expect(
      shouldSyncMessageForSessionRoom(
        'claude-code-cli',
        undefined,
        JSON.stringify({ type: 'tool_progress', name: 'Bash' }),
      ),
    ).toBe(false);

    expect(
      shouldSyncMessageForSessionRoom(
        'claude-code-cli',
        undefined,
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }),
      ),
    ).toBe(true);
  });

  it('drops hidden rows for every source except opencode', () => {
    // Every raw parser early-returns on hidden rows, so they render nothing.
    expect(
      shouldSyncMessageForSessionRoom('claude-code', undefined, JSON.stringify({ type: 'user' }), true),
    ).toBe(false);
    expect(
      shouldSyncMessageForSessionRoom('openai-codex', { transport: 'app-server', eventType: 'item/completed' }, '{}', true),
    ).toBe(false);

    // OpenCode persists its whole SSE stream hidden and renders FROM those
    // hidden output rows -- they must keep syncing.
    expect(
      shouldSyncMessageForSessionRoom(
        'opencode',
        { eventType: 'message.part.delta' },
        JSON.stringify({ type: 'message.part.delta', properties: { field: 'text', delta: 'hi', messageID: 'm1' } }),
        true,
      ),
    ).toBe(true);
  });

  it('drops non-rendering legacy codex transport events', () => {
    expect(
      shouldSyncMessageForSessionRoom('openai-codex', { eventType: 'token_count' }, JSON.stringify({ type: 'token_count', info: {} })),
    ).toBe(false);
    expect(
      shouldSyncMessageForSessionRoom('openai-codex', { eventType: 'thread.started' }, JSON.stringify({ type: 'thread.started', thread_id: 't1' })),
    ).toBe(false);
    expect(
      shouldSyncMessageForSessionRoom(
        'openai-codex',
        { eventType: 'event_msg' },
        JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {} } }),
      ),
    ).toBe(false);

    // Rendered legacy events keep syncing: items carry text/tools/todo_list.
    expect(
      shouldSyncMessageForSessionRoom(
        'openai-codex',
        { eventType: 'item.completed' },
        JSON.stringify({ type: 'item.completed', item: { type: 'message', text: 'hi' } }),
      ),
    ).toBe(true);
    expect(
      shouldSyncMessageForSessionRoom(
        'openai-codex',
        { eventType: 'task_complete' },
        JSON.stringify({ type: 'task_complete', last_agent_message: 'done' }),
      ),
    ).toBe(true);
  });

  it('whitelists opencode SSE events by what the parser can render', () => {
    const opencodeMeta = (eventType: string) => ({ eventType, openCodeProvider: true });

    // Role-map + rendered types keep syncing.
    expect(
      shouldSyncMessageForSessionRoom('opencode', opencodeMeta('message.updated'), JSON.stringify({ type: 'message.updated', properties: { info: { id: 'm1', role: 'assistant' } } }), true),
    ).toBe(true);
    expect(
      shouldSyncMessageForSessionRoom('opencode', opencodeMeta('session.error'), '{}', true),
    ).toBe(true);
    expect(
      shouldSyncMessageForSessionRoom('opencode', opencodeMeta('todo.updated'), '{}', true),
    ).toBe(true);
    expect(
      shouldSyncMessageForSessionRoom('opencode', opencodeMeta('permission.asked'), '{}', true),
    ).toBe(true);
    expect(
      shouldSyncMessageForSessionRoom('opencode', opencodeMeta('permission.updated'), '{}', true),
    ).toBe(true);
    expect(
      shouldSyncMessageForSessionRoom('opencode', opencodeMeta('permission.replied'), '{}', true),
    ).toBe(true);

    // Tool parts render from part.updated; text snapshots there are
    // cumulative dupes of the delta stream.
    expect(
      shouldSyncMessageForSessionRoom(
        'opencode',
        opencodeMeta('message.part.updated'),
        JSON.stringify({ type: 'message.part.updated', properties: { part: { type: 'tool', id: 'p1' } } }),
        true,
      ),
    ).toBe(true);
    expect(
      shouldSyncMessageForSessionRoom(
        'opencode',
        opencodeMeta('message.part.updated'),
        JSON.stringify({ type: 'message.part.updated', properties: { part: { type: 'text', text: 'cumulative snapshot' } } }),
        true,
      ),
    ).toBe(false);

    // Only text-field deltas render.
    expect(
      shouldSyncMessageForSessionRoom(
        'opencode',
        opencodeMeta('message.part.delta'),
        JSON.stringify({ type: 'message.part.delta', properties: { field: 'text', delta: 'hi', messageID: 'm1' } }),
        true,
      ),
    ).toBe(true);
    expect(
      shouldSyncMessageForSessionRoom(
        'opencode',
        opencodeMeta('message.part.delta'),
        JSON.stringify({ type: 'message.part.delta', properties: { field: 'reasoning', delta: 'thinking...', messageID: 'm1' } }),
        true,
      ),
    ).toBe(false);

    // session.idle only yields turn_ended, which the projector drops.
    expect(
      shouldSyncMessageForSessionRoom('opencode', opencodeMeta('session.idle'), '{}', true),
    ).toBe(false);
    // Unknown SSE types hit the parser's default: return [].
    expect(
      shouldSyncMessageForSessionRoom('opencode', opencodeMeta('server.connected'), '{}', true),
    ).toBe(false);

    // Non-SSE rows (no eventType, e.g. user input) always sync.
    expect(shouldSyncMessageForSessionRoom('opencode', {}, 'user prompt text')).toBe(true);
  });

  it('drops non-rendering codex ACP session updates', () => {
    expect(
      shouldSyncMessageForSessionRoom(
        'openai-codex-acp',
        undefined,
        JSON.stringify({ type: 'session/update', sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 100, size: 200000 } }),
      ),
    ).toBe(false);
    expect(
      shouldSyncMessageForSessionRoom(
        'openai-codex-acp',
        undefined,
        JSON.stringify({ type: 'session/request_permission_preview', sessionId: 's1' }),
      ),
    ).toBe(false);

    // Rendered updates keep syncing.
    expect(
      shouldSyncMessageForSessionRoom(
        'openai-codex-acp',
        undefined,
        JSON.stringify({ type: 'session/update', sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } }),
      ),
    ).toBe(true);
    expect(
      shouldSyncMessageForSessionRoom(
        'openai-codex-acp',
        undefined,
        JSON.stringify({ type: 'session/request_permission', sessionId: 's1', request: {} }),
      ),
    ).toBe(true);
  });

  it('drops copilot-cli agent_message_chunk rows (item.completed is self-contained)', () => {
    expect(
      shouldSyncMessageForSessionRoom(
        'copilot-cli',
        { eventType: 'session/update' },
        JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } } } }),
      ),
    ).toBe(false);
    expect(
      shouldSyncMessageForSessionRoom(
        'copilot-cli',
        { eventType: 'session/update' },
        JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'thinking', text: 'hmm' } } } }),
      ),
    ).toBe(false);

    // The completed item carries the full text itself -- keep.
    expect(
      shouldSyncMessageForSessionRoom(
        'copilot-cli',
        { eventType: 'item.completed' },
        JSON.stringify({ type: 'item.completed', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'full text' }] } }),
      ),
    ).toBe(true);
  });

  it('syncs a screenshot tool_result to mobile instead of eliding the whole message', () => {
    // capture_editor_screenshot returns an inline base64 image block, ~200 KB
    // of base64 once sized for mobile -- far over MAX_SYNC_MESSAGE_BYTES.
    // Eliding the message strips the only copy of the image the phone will ever
    // see (there is no desktop -> mobile attachment channel), and leaves mobile
    // a bare non-JSON marker string.
    const imageData = 'A'.repeat(190 * 1024);

    const result = truncateContentForSync(screenshotMessage(imageData), 'claude-code');

    expect(result.content).not.toContain('Full claude-code message elided');
    const parsed = JSON.parse(result.content);
    expect(parsed.message.content[0].content[0].source.data).toBe(imageData);
  });

  it('downscales an oversized screenshot rather than dropping it', () => {
    // Real screenshots run from 200 KB to 1.7 MB (avg ~300 KB). Anything past
    // the per-image cap goes through the platform compressor -- the same one
    // the MCP layer uses -- so it still reaches the phone.
    const original = 'A'.repeat(1500 * 1024);
    let compressorCalls = 0;
    setSyncImageCompressor((data, mimeType) => {
      compressorCalls++;
      expect(data).toBe(original);
      expect(mimeType).toBe('image/png');
      return { data: 'J'.repeat(200 * 1024), mimeType: 'image/jpeg' };
    });

    const result = truncateContentForSync(screenshotMessage(original), 'claude-code');

    expect(compressorCalls).toBe(1);
    expect(result.content).not.toContain('Full claude-code message elided');
    const block = JSON.parse(result.content).message.content[0].content[0];
    expect(block.type).toBe('image');
    expect(block.source.data).toBe('J'.repeat(200 * 1024));
    expect(block.source.media_type).toBe('image/jpeg');
  });

  it('drops a pathologically large image block but keeps the message parseable', () => {
    // No compressor available (or one that cannot get the image small enough):
    // the image must not be allowed to blow up the SessionRoom. Replace the
    // image block itself, not the whole message -- mobile still renders the
    // tool call, and the marker explains why there is no picture.
    const result = truncateContentForSync(
      screenshotMessage('A'.repeat(3 * 1024 * 1024)),
      'claude-code',
    );

    expect(result.content).not.toContain('Full claude-code message elided');
    const parsed = JSON.parse(result.content);
    expect(JSON.stringify(parsed).length).toBeLessThan(16 * 1024);
    expect(parsed.message.content[0].type).toBe('tool_result');
    expect(JSON.stringify(parsed.message.content[0].content)).toContain('elided from mobile sync');
  });
});

describe('OpenCode text parts in session-room sync', () => {
  // Shaped like a recorded session: each part starts with an empty snapshot,
  // streams deltas, and ends with a snapshot carrying the text and time.end.
  const at = Date.parse('2026-12-01T10:00:00Z');
  const ids = { sessionID: 'ses_1', messageID: 'msg_a' };
  function recorded() {
    let n = 0;
    const row = (eventType: string, properties: Record<string, unknown>, direction: 'input' | 'output' = 'output'): AgentMessage => ({
      id: ++n, sessionId: 's1', createdAt: new Date(at + n * 10), source: 'opencode', direction,
      content: direction === 'input' ? String(properties.prompt) : JSON.stringify({ id: `evt_${n}`, type: eventType, properties }),
      metadata: direction === 'input' ? undefined : { eventType, openCodeProvider: true },
      hidden: direction === 'output',
    });
    const snapshot = (partID: string, type: string, text: string, ended = false) =>
      row('message.part.updated', { sessionID: ids.sessionID, part: { id: partID, ...ids, type, text, time: ended ? { start: 1, end: 2 } : { start: 1 } } });
    const deltas = (partID: string, ...texts: string[]) => texts.map(delta => row('message.part.delta', { ...ids, partID, field: 'text', delta }));
    return [
      row('', { prompt: 'Create the file' }, 'input'),
      row('message.updated', { info: { id: 'msg_a', role: 'assistant' } }),
      snapshot('prt_think', 'reasoning', ''),
      ...deltas('prt_think', 'The', ' user wants', ' a file'),
      snapshot('prt_think', 'reasoning', 'The user wants a file', true),
      row('message.part.updated', { sessionID: ids.sessionID, part: { id: 'prt_tool', ...ids, type: 'tool', tool: 'bash', callID: 'call_1', state: { status: 'completed', input: { command: 'touch f' }, output: 'ok' } } }),
      snapshot('prt_text', 'text', ''),
      ...deltas('prt_text', 'Done', '. Created', ' \u{1F4C4} f'),
      snapshot('prt_text', 'text', 'Done. Created \u{1F4C4} f', true),
      // The user interrupts: this part never gets its finishing snapshot.
      snapshot('prt_cut', 'text', ''),
      ...deltas('prt_cut', 'Next I', ' will'),
      row('session.idle', { sessionID: ids.sessionID }),
    ];
  }
  const synced = (rows: AgentMessage[]) => rows.filter(r => shouldSyncMessageForSessionRoom(r.source, r.metadata, r.content, r.hidden));
  const context: ParseContext = {
    sessionId: 's1', hasToolCall: () => false, hasSubagent: () => false,
    findByProviderToolCallId: async () => null, findActiveToolCallByRawProviderId: async () => null,
  };
  /** What the phone's parser shows for the rows it received, adjacent text joined as the transcript joins it. */
  async function rendered(rows: AgentMessage[]): Promise<string[]> {
    const parser = new OpenCodeRawParser();
    const out: string[] = [];
    for (const row of rows) {
      for (const d of await parser.parseMessage(row as unknown as RawMessage, context)) {
        const text = d.type === 'assistant_message' || d.type === 'user_message' ? d.text : undefined;
        if (d.type === 'assistant_message' && out.at(-1)?.startsWith('assistant:')) out[out.length - 1] += text;
        else out.push(text === undefined ? d.type : `${d.type === 'user_message' ? 'user' : 'assistant'}:${text}`);
      }
    }
    return out;
  }

  it('sends one row per text part instead of one per delta, and the phone renders the same transcript', async () => {
    const before = synced(recorded());
    const after = synced(coalesceOpenCodeTextForSync(recorded(), 0));
    // 8 delta rows become 3 text rows; the prompt, role map, tool call and nothing else are unchanged.
    expect(before.filter(r => r.content.includes('"message.part.delta"'))).toHaveLength(8);
    expect(after.filter(r => r.content.includes('"message.part.delta"'))).toHaveLength(3);
    expect(after.length).toBe(before.length - 5);

    expect(await rendered(after)).toEqual(await rendered(before));
    expect((await rendered(after)).filter(line => line.startsWith('assistant:'))).toEqual([
      'assistant:The user wants a file', 'assistant:Done. Created \u{1F4C4} fNext I will',
    ]);

    // A part keeps one identity, so a resend lands on the stored row. Its
    // bytes are the same whether it was sent live or read back later.
    const live = createOpenCodeTextCoalescer({ since: 0 });
    const liveRows = synced(recorded().flatMap(row => live.accept(row)));
    expect(liveRows).toEqual(after);
    const textRows = after.filter(r => r.content.includes('"message.part.delta"')) as Array<AgentMessage & { providerMessageId?: string }>;
    expect(textRows.map(r => r.providerMessageId)).toEqual(['opencode-part:prt_think', 'opencode-part:prt_text', 'opencode-part:prt_cut']);
  });

  it('leaves rows from before coalescing began as they were, and never builds a part from its tail', () => {
    // Deltas already stored one by one would show twice beside a full-text row.
    const rows = recorded();
    expect(coalesceOpenCodeTextForSync(rows, at + 1_000_000)).toEqual(rows);
    expect(coalesceOpenCodeTextForSync(rows)).toEqual(rows);

    // A reconcile window that opens in the middle of the interrupted part
    // holds only its tail. Sending that would replace the text already stored.
    const cutTail = rows.slice(rows.findIndex(r => r.content.includes('"Next I"')) + 1);
    expect(coalesceOpenCodeTextForSync(cutTail, 0).some(r => r.content.includes('"message.part.delta"'))).toBe(false);
    // One that opens in the middle of a finished part still has its finishing snapshot.
    const finishedTail = rows.slice(rows.findIndex(r => r.content.includes('"Done"')) + 1);
    expect(coalesceOpenCodeTextForSync(finishedTail, 0)[0].content).toContain('"delta":"Done. Created');
  });
});
