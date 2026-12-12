// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { isOutputImageKey, stripSavedOutputFromRow } from '../outputRetention';
import { isTombstoned, tombstoneRawContent } from '../toolOutputRetention';
import { rawMessagesToCanonicalEvents } from '../../ai/server/transcript/projectRawMessages';
import type { RawMessage } from '../../ai/server/transcript/TranscriptTransformer';
import { utf8ByteLen } from '../../utils/contentBytes';
import { CodexAppServerRawParser } from '../../ai/server/transcript/parsers/CodexAppServerRawParser';
import type { ParseContext } from '../../ai/server/transcript/parsers/IRawMessageParser';

const STAMP = '2026-12-11T12:00:00.000Z';
const PNG = 'iVBORw0KGgo' + 'A'.repeat(40_000);

function row(content: unknown, extra: Partial<{ source: string; direction: string; messageKind: string | null; metadata: string | null }> = {}) {
  return {
    source: 'claude-code',
    direction: 'output',
    messageKind: 'tool',
    metadata: null,
    ...extra,
    content: typeof content === 'string' ? content : JSON.stringify(content),
  };
}

function netSaved(before: { content: string; metadata: string | null }, after: { content: string; metadata: string | null }): number {
  return utf8ByteLen(before.content) + utf8ByteLen(before.metadata ?? '')
    - utf8ByteLen(after.content) - utf8ByteLen(after.metadata ?? '');
}

function sumBytes(removed: { bytes: number }[]): number {
  return removed.reduce((n, r) => n + r.bytes, 0);
}

describe('stripSavedOutputFromRow: outputImages', () => {
  it('removes a Claude MCP screenshot and its tool_use_result duplicate, one picture, net bytes', () => {
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } };
    const input = row({
      type: 'user',
      message: { role: 'user', content: [{ tool_use_id: 'toolu_1', type: 'tool_result', content: [{ type: 'text', text: 'Screenshot captured' }, image] }] },
      tool_use_result: [{ type: 'text', text: 'Screenshot captured' }, { type: 'image', data: PNG, mimeType: 'image/png' }],
    });

    const out = stripSavedOutputFromRow(input, STAMP, 'outputImages')!;

    expect(out).not.toBeNull();
    expect(out.content).not.toContain('AAAA');
    expect(out.removed).toHaveLength(2);
    expect(new Set(out.removed.map((r) => r.key)).size).toBe(1);
    expect(sumBytes(out.removed)).toBe(netSaved(input, out));
    expect(out.removed.every((r) => r.bytes > 0)).toBe(true);
    // The tool card still has its text and its tool_use_id.
    const parsed = JSON.parse(out.content);
    expect(parsed.message.content[0].tool_use_id).toBe('toolu_1');
    expect(parsed.message.content[0].content[0].text).toBe('Screenshot captured');
    // Idempotent.
    expect(stripSavedOutputFromRow({ ...input, content: out.content }, STAMP, 'outputImages')).toBeNull();
  });
});

function codexContext(): ParseContext {
  return {
    sessionId: 's-1',
    hasToolCall: () => false,
    hasSubagent: () => false,
    findByProviderToolCallId: async () => null,
    findActiveToolCallByRawProviderId: async () => null,
  };
}

function imageGenerationRow(savedPath: string | null) {
  return row({
    method: 'item/completed',
    params: {
      threadId: 't-1',
      turnId: 'turn-1',
      item: {
        id: 'img-1', type: 'imageGeneration', status: 'completed', revisedPrompt: 'A gate icon',
        result: PNG, failure: null, ...(savedPath ? { savedPath } : {}),
      },
    },
  }, { source: 'openai-codex' });
}

async function parseCompletedResult(content: string): Promise<string> {
  const parser = new CodexAppServerRawParser();
  const descs = await parser.parseMessage({
    id: 1, sessionId: 's-1', source: 'openai-codex', direction: 'output', content,
    createdAt: new Date(STAMP), metadata: { transport: 'app-server' },
  }, codexContext());
  const completed = descs.find((d) => d.type === 'tool_call_completed') as { result: string } | undefined;
  return completed!.result;
}

describe('codex image generation', () => {
  it('removes the base64 PNG and the card keeps rendering the saved file', async () => {
    const input = imageGenerationRow('/Users/me/.codex/generated_images/t-1/img-1.png');
    const out = stripSavedOutputFromRow(input, STAMP, 'outputImages')!;
    expect(out.content).not.toContain('AAAA');
    expect(sumBytes(out.removed)).toBe(netSaved(input, out));
    expect(JSON.parse(await parseCompletedResult(out.content))).toEqual({
      savedPath: '/Users/me/.codex/generated_images/t-1/img-1.png',
      revisedPrompt: 'A gate icon',
    });
  });

  it('never hands the removal marker to the card as image data when there was no saved file', async () => {
    const input = imageGenerationRow(null);
    const out = stripSavedOutputFromRow(input, STAMP, 'outputImages')!;
    const result = JSON.parse(await parseCompletedResult(out.content));
    expect(result.data).toBeUndefined();
    expect(result.revisedPrompt).toBe('A gate icon');
  });
});

const BIG = 'stdout line\n'.repeat(5000);
const anthropicImage = (data = PNG) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
const mcpImage = (data = PNG) => ({ type: 'image', data, mimeType: 'image/png' });

function toolResultRow(content: unknown, extra: Record<string, unknown> = {}) {
  return row({
    type: 'user',
    message: { role: 'user', content: [{ tool_use_id: 'toolu_1', type: 'tool_result', content, is_error: false }] },
    ...extra,
  });
}

describe('stripSavedOutputFromRow: what neither category touches', () => {
  const promptRow = row({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: 'look' }, anthropicImage()] },
  });

  it.each(['outputImages', 'toolOutputs'] as const)('%s leaves an imported Claude prompt image to the prompt category', (category) => {
    expect(stripSavedOutputFromRow(promptRow, STAMP, category)).toBeNull();
  });

  it.each(['outputImages', 'toolOutputs'] as const)('%s never touches an input row', (category) => {
    expect(stripSavedOutputFromRow({ ...toolResultRow([anthropicImage()]), direction: 'input' }, STAMP, category)).toBeNull();
  });

  it.each(['outputImages', 'toolOutputs'] as const)('%s never touches a Nimbalyst interactive answer', (category) => {
    const answer = row({ type: 'nimbalyst_tool_result', tool_use_id: 'q1', result: JSON.stringify({ answers: { q: 'x'.repeat(4000) } }) });
    expect(stripSavedOutputFromRow(answer, STAMP, category)).toBeNull();
  });

  it.each(['outputImages', 'toolOutputs'] as const)('%s leaves sources it has no shape for alone', (category) => {
    for (const source of ['gemini-antigravity/antigravity-server', 'opencode', 'voice', 'claude']) {
      expect(stripSavedOutputFromRow({ ...toolResultRow([anthropicImage(), { type: 'text', text: BIG }]), source }, STAMP, category)).toBeNull();
    }
  });

  it.each(['outputImages', 'toolOutputs'] as const)('%s returns null for content that is not JSON', (category) => {
    expect(stripSavedOutputFromRow(row('not json ' + PNG), STAMP, category)).toBeNull();
  });

  it('toolOutputs keeps a tool call: name, arguments and the Edit diff', () => {
    const call = row({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Edit', input: { file_path: '/a.ts', old_string: 'x'.repeat(5000), new_string: 'y'.repeat(5000) } }] },
    }, { messageKind: 'tool' });
    expect(stripSavedOutputFromRow(call, STAMP, 'toolOutputs')).toBeNull();
    expect(stripSavedOutputFromRow(call, STAMP, 'outputImages')).toBeNull();
  });
});

describe('stripSavedOutputFromRow: outputImages shapes', () => {
  it('removes the Read sidecar copy {type:image, file:{base64}} with the message copy, one picture', () => {
    const input = toolResultRow([anthropicImage()], {
      tool_use_result: { type: 'image', file: { base64: PNG, type: 'image/png', originalSize: 30000, dimensions: { originalWidth: 800 } } },
    });
    const out = stripSavedOutputFromRow(input, STAMP, 'outputImages')!;
    expect(out.content).not.toContain('AAAA');
    expect(out.removed).toHaveLength(2);
    expect(new Set(out.removed.map((r) => r.key)).size).toBe(1);
    expect(sumBytes(out.removed)).toBe(netSaved(input, out));
    const parsed = JSON.parse(out.content);
    // The sidecar keeps its shape and small fields; only the bytes go.
    expect(parsed.tool_use_result.file.originalSize).toBe(30000);
    expect(isTombstoned(parsed.tool_use_result.file.base64)).toBe(true);
    expect(stripSavedOutputFromRow({ ...input, content: out.content }, STAMP, 'outputImages')).toBeNull();
  });

  it('removes an image in an assistant message and keeps its text and tool calls', () => {
    const input = row({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Here' }, anthropicImage(), { type: 'tool_use', id: 't', name: 'Bash', input: { command: 'ls' } }] },
    }, { messageKind: 'assistant' });
    const out = stripSavedOutputFromRow(input, STAMP, 'outputImages')!;
    const blocks = JSON.parse(out.content).message.content;
    expect(blocks[0]).toEqual({ type: 'text', text: 'Here' });
    expect(blocks[1].type).toBe('text');
    expect(blocks[1].text).toContain('image/png');
    expect(blocks[2]).toEqual({ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'ls' } });
    expect(stripSavedOutputFromRow(input, STAMP, 'toolOutputs')).toBeNull();
  });

  it.each(['outputImages', 'toolOutputs'] as const)('%s keeps a top-level image in a user row beside a tool_result: it may be the user\'s', (category) => {
    const userImage = anthropicImage('iVBORw0KGgo' + 'U'.repeat(30_000));
    const input = row({
      type: 'user',
      message: {
        role: 'user',
        content: [
          { tool_use_id: 'toolu_1', type: 'tool_result', content: [{ type: 'text', text: BIG }, anthropicImage()] },
          { type: 'text', text: 'and here is what I see' },
          userImage,
        ],
      },
    });
    const out = stripSavedOutputFromRow(input, STAMP, category)!;
    const blocks = JSON.parse(out.content).message.content;
    // The nested tool image goes; the user's text and picture stay byte for byte.
    expect(out.content).not.toContain('AAAA');
    expect(blocks[1]).toEqual({ type: 'text', text: 'and here is what I see' });
    expect(blocks[2]).toEqual(userImage);
    // A row whose only image is top-level has nothing to remove.
    const onlyTopLevel = row({
      type: 'user',
      message: { role: 'user', content: [{ tool_use_id: 'toolu_1', type: 'tool_result', content: 'ok' }, userImage] },
    });
    expect(stripSavedOutputFromRow(onlyTopLevel, STAMP, category)).toBeNull();
  });

  it('leaves text output alone and finds nothing in a text-only tool result', () => {
    expect(stripSavedOutputFromRow(toolResultRow(BIG), STAMP, 'outputImages')).toBeNull();
    const mixed = stripSavedOutputFromRow(toolResultRow([{ type: 'text', text: BIG }, anthropicImage()]), STAMP, 'outputImages')!;
    expect(JSON.parse(mixed.content).message.content[0].content[0].text).toBe(BIG);
  });

  it('removes a codex MCP image and keeps its text and structured result', () => {
    const input = row({
      type: 'item.completed',
      item: {
        id: 'm1', type: 'mcp_tool_call', server: 'browser', tool: 'screenshot', status: 'completed',
        result: { content: [{ type: 'text', text: 'shot' }, mcpImage()], structuredContent: { width: 800 } },
      },
    }, { source: 'openai-codex' });
    const out = stripSavedOutputFromRow(input, STAMP, 'outputImages')!;
    const item = JSON.parse(out.content).item;
    expect(item.result.content[0]).toEqual({ type: 'text', text: 'shot' });
    expect(item.result.content[1].type).toBe('text');
    expect(item.result.structuredContent).toEqual({ width: 800 });
    expect(item.tool).toBe('screenshot');
    expect(sumBytes(out.removed)).toBe(netSaved(input, out));
  });

  it('skips an image too small to be worth its marker', () => {
    expect(stripSavedOutputFromRow(toolResultRow([anthropicImage('iVBOR')]), STAMP, 'outputImages')).toBeNull();
  });
});

describe('stripSavedOutputFromRow: toolOutputs', () => {
  it('tombstones a large Bash result and keeps the card: tool_use_id and is_error', () => {
    const input = toolResultRow(BIG);
    const out = stripSavedOutputFromRow(input, STAMP, 'toolOutputs')!;
    const block = JSON.parse(out.content).message.content[0];
    expect(isTombstoned(block.content)).toBe(true);
    expect(block.tool_use_id).toBe('toolu_1');
    expect(block.is_error).toBe(false);
    expect(out.removed.every((r) => !isOutputImageKey(r.key))).toBe(true);
    expect(sumBytes(out.removed)).toBe(netSaved(input, out));
    expect(stripSavedOutputFromRow({ ...input, content: out.content }, STAMP, 'toolOutputs')).toBeNull();
  });

  it('includes the images in a tool result, keyed as pictures (the overlap with outputImages)', () => {
    const input = toolResultRow([{ type: 'text', text: BIG }, anthropicImage()], { tool_use_result: [mcpImage()] });
    const tools = stripSavedOutputFromRow(input, STAMP, 'toolOutputs')!;
    const images = stripSavedOutputFromRow(input, STAMP, 'outputImages')!;
    const imageKeys = (r: { key: string }[]) => new Set(r.filter((x) => isOutputImageKey(x.key)).map((x) => x.key));
    expect(imageKeys(tools.removed)).toEqual(imageKeys(images.removed));
    expect(imageKeys(tools.removed).size).toBe(1);
    expect(tools.content).not.toContain('AAAA');
    // After either category runs, the other finds no image bytes left.
    expect(stripSavedOutputFromRow({ ...input, content: tools.content }, STAMP, 'outputImages')).toBeNull();
    const afterImages = stripSavedOutputFromRow({ ...input, content: images.content }, STAMP, 'toolOutputs')!;
    expect(afterImages.removed.every((r) => !isOutputImageKey(r.key))).toBe(true);
  });

  it('reclaims the Edit sidecar (pre-edit file, structuredPatch) and keeps its small scalars', () => {
    const input = toolResultRow('The file /a.ts has been updated.', {
      tool_use_result: { filePath: '/a.ts', originalFile: 'line\n'.repeat(4000), structuredPatch: [{ lines: ['-a'.repeat(400)] }], userModified: false },
    });
    const out = stripSavedOutputFromRow(input, STAMP, 'toolOutputs')!;
    const tur = JSON.parse(out.content).tool_use_result;
    expect(tur.filePath).toBe('/a.ts');
    expect(tur.userModified).toBe(false);
    expect(isTombstoned(tur.originalFile)).toBe(true);
    expect(isTombstoned(tur.structuredPatch)).toBe(true);
  });

  it('tombstones a PDF the Read tool returned as a document block', () => {
    const pdf = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBER' + 'B'.repeat(20_000) } };
    const input = toolResultRow([pdf]);
    expect(stripSavedOutputFromRow(input, STAMP, 'outputImages')).toBeNull();
    const out = stripSavedOutputFromRow(input, STAMP, 'toolOutputs')!;
    expect(out.content).not.toContain('BBBB');
    expect(JSON.parse(out.content).message.content[0].content[0].type).toBe('text');
  });

  it('codex command output: discards aggregatedOutput, keeps command, cwd, exit code and status', () => {
    const input = row({
      method: 'item/completed',
      params: { item: { id: 'c1', type: 'commandExecution', command: 'npm test', cwd: '/repo', status: 'completed', exitCode: 0, aggregatedOutput: BIG } },
    }, { source: 'openai-codex' });
    const out = stripSavedOutputFromRow(input, STAMP, 'toolOutputs')!;
    const item = JSON.parse(out.content).params.item;
    expect(item).toMatchObject({ id: 'c1', type: 'commandExecution', command: 'npm test', cwd: '/repo', status: 'completed', exitCode: 0 });
    expect(isTombstoned(item.aggregatedOutput)).toBe(true);
  });

  it('codex file change: the diff is a call record and is kept', () => {
    const input = row({
      method: 'item/completed',
      params: { item: { id: 'f1', type: 'fileChange', status: 'completed', changes: [{ path: '/a.ts', kind: 'update', diff: '+x\n'.repeat(3000) }] } },
    }, { source: 'openai-codex' });
    expect(stripSavedOutputFromRow(input, STAMP, 'toolOutputs')).toBeNull();
  });

  it('codex MCP result: tombstones text, the image and the repeated structuredContent', () => {
    const input = row({
      type: 'item.completed',
      item: { id: 'm1', type: 'mcp_tool_call', server: 's', tool: 'query', status: 'completed', result: { content: [{ type: 'text', text: BIG }, mcpImage()], structuredContent: { rows: BIG } } },
    }, { source: 'openai-codex' });
    const out = stripSavedOutputFromRow(input, STAMP, 'toolOutputs')!;
    const item = JSON.parse(out.content).item;
    expect(item.tool).toBe('query');
    expect(isTombstoned(item.result.content[0].text)).toBe(true);
    expect(isTombstoned(item.result.content[1].text)).toBe(true);
    expect(isTombstoned(item.result.structuredContent)).toBe(true);
    expect(sumBytes(out.removed)).toBe(netSaved(input, out));
  });
});

describe('stripSavedOutputFromRow: byte accounting', () => {
  it('sums to the exact stored UTF-8 drop for pretty-printed, non-ASCII rows', () => {
    const body = 'résumé ✓ '.repeat(2000);
    const input = row(JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ tool_use_id: 'toolu_1', type: 'tool_result', content: [{ type: 'text', text: body }, anthropicImage()] }] },
    }, null, 2));
    for (const category of ['outputImages', 'toolOutputs'] as const) {
      const out = stripSavedOutputFromRow(input, STAMP, category)!;
      expect(sumBytes(out.removed)).toBe(netSaved(input, out));
      expect(out.removed.every((r) => r.bytes > 0)).toBe(true);
    }
  });

  it('leaves metadata as it was', () => {
    const input = { ...toolResultRow([anthropicImage()]), metadata: '{"k":1}' };
    expect(stripSavedOutputFromRow(input, STAMP, 'outputImages')!.metadata).toBe('{"k":1}');
  });
});

describe('transcript projection after output cleanup', () => {
  const callRow = JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'mcp__browser__screenshot', input: { url: 'http://x' } }] },
  });

  function raw(id: number, content: string): RawMessage {
    return { id, sessionId: 's-1', source: 'claude-code', direction: 'output', content, createdAt: new Date(STAMP) };
  }

  it.each(['outputImages', 'toolOutputs'] as const)('%s: the tool card keeps its name, arguments and completion', async (category) => {
    const result = toolResultRow([{ type: 'text', text: BIG }, anthropicImage()], { tool_use_result: [mcpImage()] });
    const stripped = stripSavedOutputFromRow(result, STAMP, category)!;
    const before = await rawMessagesToCanonicalEvents([raw(1, callRow), raw(2, result.content)], 'claude-code');
    const after = await rawMessagesToCanonicalEvents([raw(1, callRow), raw(2, stripped.content)], 'claude-code');
    expect(after.map((e) => e.eventType)).toEqual(before.map((e) => e.eventType));
    const json = JSON.stringify(after);
    expect(json).toContain('mcp__browser__screenshot');
    expect(json).toContain('http://x');
    expect(json).not.toContain('AAAA');
    expect(json).toContain('Output discarded to reclaim disk');
  });
});

describe('toolOutputs never removes the agent\'s words, the user\'s input, or call arguments', () => {
  it('a Claude assistant row is left alone whatever its kind label says', () => {
    const assistant = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: BIG }] } };
    for (const messageKind of ['assistant', 'tool', 'meta', null]) {
      expect(stripSavedOutputFromRow(row(assistant, { messageKind }), STAMP, 'toolOutputs')).toBeNull();
    }
  });

  it('a Claude user row with string content (a status or a prompt) is left alone', () => {
    const status = { type: 'user', message: { role: 'user', content: BIG } };
    for (const messageKind of ['tool', 'meta', null]) {
      expect(stripSavedOutputFromRow(row(status, { messageKind }), STAMP, 'toolOutputs')).toBeNull();
    }
  });

  it('a user text block beside a tool_result survives byte for byte', () => {
    const input = row({
      type: 'user',
      message: { role: 'user', content: [{ tool_use_id: 'toolu_1', type: 'tool_result', content: BIG }, { type: 'text', text: BIG }] },
    });
    const out = stripSavedOutputFromRow(input, STAMP, 'toolOutputs')!;
    expect(JSON.parse(out.content).message.content[1]).toEqual({ type: 'text', text: BIG });
  });

  it('a Gemini tool row, args.content included, is never touched', () => {
    const gemini = { name: 'write_file', args: { file_path: '/a.ts', content: BIG }, result: BIG };
    for (const source of ['gemini-antigravity/antigravity-server', 'antigravity-gemini-agent']) {
      for (const category of ['outputImages', 'toolOutputs'] as const) {
        expect(stripSavedOutputFromRow(row(gemini, { source }), STAMP, category)).toBeNull();
      }
    }
  });

  it.each([
    ['agentMessage', 'app-server'],
    ['agent_message', 'sdk'],
    ['userMessage', 'app-server'],
    ['user_message', 'sdk'],
    ['reasoning', 'app-server'],
    ['todoList', 'app-server'],
    ['plan', 'app-server'],
    ['error', 'app-server'],
  ])('a codex %s item (%s) is never rewritten, even carrying output-named fields', (type, transport) => {
    const item = { id: 'i1', type, text: BIG, output: BIG, result: { content: [{ type: 'text', text: BIG }, mcpImage()] }, content: [{ type: 'text', text: BIG }, mcpImage()] };
    const chunk = transport === 'sdk' ? { type: 'item.completed', item } : { method: 'item/completed', params: { item } };
    for (const source of ['openai-codex', 'copilot-cli', 'grok-build', 'cursor-agent']) {
      for (const category of ['outputImages', 'toolOutputs'] as const) {
        expect(stripSavedOutputFromRow(row(chunk, { source, messageKind: null }), STAMP, category)).toBeNull();
      }
    }
  });

  it('a codex item with no type is not guessed at', () => {
    const chunk = { type: 'item.completed', item: { id: 'i1', output: BIG, result: BIG } };
    expect(stripSavedOutputFromRow(row(chunk, { source: 'openai-codex', messageKind: null }), STAMP, 'toolOutputs')).toBeNull();
  });

  it('a generic codex tool item does lose its output, and keeps its arguments', () => {
    const chunk = { method: 'item/completed', params: { item: { id: 'w1', type: 'webSearch', query: 'q', status: 'completed', output: BIG } } };
    const out = stripSavedOutputFromRow(row(chunk, { source: 'openai-codex', messageKind: 'tool' }), STAMP, 'toolOutputs')!;
    const item = JSON.parse(out.content).params.item;
    expect(item).toMatchObject({ id: 'w1', type: 'webSearch', query: 'q', status: 'completed' });
    expect(isTombstoned(item.output)).toBe(true);
  });

  it('an input row of any provider shape is never touched', () => {
    for (const content of [{ prompt: BIG }, { type: 'user', message: { role: 'user', content: [{ tool_use_id: 't', type: 'tool_result', content: BIG }] } }]) {
      expect(stripSavedOutputFromRow(row(content, { direction: 'input', messageKind: 'user' }), STAMP, 'toolOutputs')).toBeNull();
    }
  });
});

describe('codex items: only known tool types are rewritten', () => {
  const fields = { text: BIG, output: BIG, aggregated_output: BIG, aggregatedOutput: BIG, result: { content: [{ type: 'text', text: BIG }, mcpImage()], structuredContent: { rows: BIG } } };

  it.each(['futureMessage', 'collabAgentToolCall', 'fileChange', 'file_change', 'dynamicToolCall'])(
    'an item of type %s keeps every field in both categories, on both transports',
    (type) => {
      for (const chunk of [
        { type: 'item.completed', item: { id: 'i1', type, ...fields } },
        { method: 'item/completed', params: { item: { id: 'i1', type, ...fields } } },
      ]) {
        for (const source of ['openai-codex', 'copilot-cli', 'grok-build', 'cursor-agent']) {
          for (const category of ['outputImages', 'toolOutputs'] as const) {
            expect(stripSavedOutputFromRow(row(chunk, { source, messageKind: 'tool' }), STAMP, category)).toBeNull();
          }
        }
      }
    },
  );

  it('an image generation item with a different type name keeps its PNG', () => {
    const chunk = { method: 'item/completed', params: { item: { id: 'g', type: 'futureImageTool', result: PNG, savedPath: '/p.png' } } };
    expect(stripSavedOutputFromRow(row(chunk, { source: 'openai-codex' }), STAMP, 'outputImages')).toBeNull();
    expect(stripSavedOutputFromRow(row(chunk, { source: 'openai-codex' }), STAMP, 'toolOutputs')).toBeNull();
  });

  it.each([
    ['SDK command_execution', { type: 'item.completed', item: { id: 'c', type: 'command_execution', command: 'ls', exit_code: 0, status: 'completed', aggregated_output: BIG } }, 'item.aggregated_output'],
    ['SDK web_search', { type: 'item.completed', item: { id: 'w', type: 'web_search', query: 'q', output: BIG } }, 'item.output'],
    ['SDK mcp_tool_call', { type: 'item.completed', item: { id: 'm', type: 'mcp_tool_call', server: 's', tool: 't', result: { content: [{ type: 'text', text: BIG }] } } }, 'item.result.content.0.text'],
    ['app-server commandExecution', { method: 'item/completed', params: { item: { id: 'c', type: 'commandExecution', command: 'ls', exitCode: 0, aggregatedOutput: BIG } } }, 'params.item.aggregatedOutput'],
    ['app-server mcpToolCall', { method: 'item/completed', params: { item: { id: 'm', type: 'mcpToolCall', server: 's', tool: 't', result: { content: [{ type: 'text', text: BIG }] } } } }, 'params.item.result.content.0.text'],
  ])('a known %s item still loses its output and keeps its call fields', (_label, chunk, path) => {
    const out = stripSavedOutputFromRow(row(chunk, { source: 'openai-codex', messageKind: 'tool' }), STAMP, 'toolOutputs')!;
    const parsed = JSON.parse(out.content);
    const value = path.split('.').reduce((v: any, k) => v?.[k], parsed);
    expect(isTombstoned(value)).toBe(true);
    const item = parsed.item ?? parsed.params.item;
    expect(item.id).toBe((chunk as any).item?.id ?? (chunk as any).params.item.id);
    expect(item.type).toBe((chunk as any).item?.type ?? (chunk as any).params.item.type);
  });
});

describe('interactive questions and the user\'s answers are never removed', () => {
  const draft = 'answers'.repeat(4000);
  const answerJson = JSON.stringify({ answers: { draft }, respondedBy: 'desktop', respondedAt: 1 });

  // Every entry is a row a tool_result rewrite would otherwise shrink.
  const interactiveRows: Array<[string, { source: string; content: string }]> = [
    ['Claude sidecar answers (sync parity fixture)', { source: 'claude-code', content: JSON.stringify({ type: 'user', tool_use_result: { answers: { draft } }, message: { content: [{ type: 'tool_result', content: JSON.stringify({ answers: { draft } }) }] } }) }],
    ['Claude SDK AskUserQuestion answer text and sidecar', { source: 'claude-code', content: JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'q', content: `User has answered your questions: "Plan?"="${draft}". You can now continue with the user's answers in mind.` }] }, tool_use_result: { questions: [{ question: 'Plan?' }], answers: { 'Plan?': draft } } }) }],
    ['Claude SDK answer text alone', { source: 'claude-code', content: JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'q', content: [{ type: 'text', text: `User has answered your question: ${draft}` }] }] } }) }],
    ['Claude rejection carrying the user\'s words', { source: 'claude-code', content: JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'p', is_error: true, content: `The user doesn't want to proceed with this tool use. The tool use was rejected. The user said:\n${draft}` }] } }) }],
    ['Claude Nimbalyst MCP AskUserQuestion / PromptForUserInput result', { source: 'claude-code', content: JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'q', content: [{ type: 'text', text: answerJson }] }] } }) }],
    ['Claude Nimbalyst answer as a string result', { source: 'claude-code', content: JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'q', content: answerJson }] } }) }],
    ['Codex mcpToolCall AskUserQuestion', { source: 'openai-codex', content: JSON.stringify({ method: 'item/completed', params: { item: { id: 'm', type: 'mcpToolCall', server: 'nimbalyst', tool: 'AskUserQuestion', status: 'completed', result: { content: [{ type: 'text', text: answerJson }] } } } }) }],
    ['Codex SDK mcp_tool_call PromptForUserInput', { source: 'openai-codex', content: JSON.stringify({ type: 'item.completed', item: { id: 'm', type: 'mcp_tool_call', server: 'nimbalyst', tool: 'PromptForUserInput', result: { content: [{ type: 'text', text: draft }] } } }) }],
    ['Codex mcpToolCall answer from a tool with another name', { source: 'openai-codex', content: JSON.stringify({ method: 'item/completed', params: { item: { id: 'm', type: 'mcpToolCall', server: 'x', tool: 'ask', result: answerJson } } }) }],
    ['Claude ask_user_question_response row', { source: 'claude-code', content: JSON.stringify({ type: 'ask_user_question_response', questionId: 'q', answers: { draft }, tool_use_result: { answers: { draft } } }) }],
  ];

  it.each(interactiveRows)('%s: kept by both manual categories', (_label, r) => {
    for (const category of ['outputImages', 'toolOutputs'] as const) {
      expect(stripSavedOutputFromRow(row(r.content, { source: r.source }), STAMP, category)).toBeNull();
    }
  });

  it.each(interactiveRows)('%s: kept by the automatic tool output pass', (_label, r) => {
    expect(tombstoneRawContent(r.content, r.source, STAMP)).toBeNull();
  });

  // Controls: the same shapes carrying ordinary output are still cleaned.
  const ordinaryRows: Array<[string, { source: string; content: string }]> = [
    ['Claude Bash output', { source: 'claude-code', content: JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b', content: draft }] } }) }],
    ['Claude MCP JSON without answers', { source: 'claude-code', content: JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'm', content: [{ type: 'text', text: JSON.stringify({ rows: [draft] }) }] }] } }) }],
    ['Claude Edit sidecar', { source: 'claude-code', content: JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'e', content: 'updated' }] }, tool_use_result: { filePath: '/a', originalFile: draft } }) }],
    ['Codex mcpToolCall ordinary tool', { source: 'openai-codex', content: JSON.stringify({ method: 'item/completed', params: { item: { id: 'm', type: 'mcpToolCall', server: 'db', tool: 'query', result: { content: [{ type: 'text', text: draft }] } } } }) }],
  ];

  it.each(ordinaryRows)('control, %s: still cleaned by toolOutputs and the automatic pass', (_label, r) => {
    expect(stripSavedOutputFromRow(row(r.content, { source: r.source }), STAMP, 'toolOutputs')).not.toBeNull();
    expect(tombstoneRawContent(r.content, r.source, STAMP)).not.toBeNull();
  });
});
