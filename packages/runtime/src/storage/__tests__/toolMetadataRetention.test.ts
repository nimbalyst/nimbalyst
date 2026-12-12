// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { stripToolMetadataFromRow } from '../toolMetadataRetention';

const stamp = '2026-12-12T00:00:00Z';
const input = { file_path: '/work/file', old_string: 'ä'.repeat(1024), new_string: 'b' };
const call = { type: 'tool_use', id: 'edit', name: 'Edit', input };
const assistant = {
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'text', text: 'I made this edit.' }, call] },
  wire_tool_inputs: { edit: input, unmatched: { other: true } },
};
const init = {
  type: 'system', subtype: 'init', model: 'model', session_id: 'sdk-session', cwd: '/work',
  tools: Array.from({ length: 128 }, (_, i) => 'mcp__workspace__tool_' + i),
  mcp_servers: [{ name: 'workspace', status: 'connected' }], skills: ['review'],
};

function row(chunk: unknown) {
  return { source: 'claude-code', direction: 'output', messageKind: null, metadata: '{"x":1}', content: JSON.stringify(chunk) };
}

describe('one-time tool metadata cleanup', () => {
  it('removes only proven duplicates and accounts for the actual UTF-8 savings', () => {
    const original = row(assistant);
    const result = stripToolMetadataFromRow(original, stamp)!;
    expect(JSON.parse(result.content)).toEqual({ ...assistant, wire_tool_inputs: { unmatched: { other: true } } });
    expect(result.metadata).toBe(original.metadata);
    expect(result.removed.reduce((sum, entry) => sum + entry.bytes, 0))
      .toBe(Buffer.byteLength(original.content) - Buffer.byteLength(result.content));
    expect(stripToolMetadataFromRow({ ...original, content: result.content }, stamp)).toBeNull();
  });

  it('drops the saved list of available tools, retaining the rest of the session header', () => {
    const original = row(init);
    const result = stripToolMetadataFromRow(original, stamp)!;
    const { tools, ...header } = init;
    expect(JSON.parse(result.content)).toEqual({
      ...header, nimbalyst_tool_list_removed: { count: tools.length, removedAt: stamp },
    });
    expect(stripToolMetadataFromRow({ ...original, content: result.content }, stamp)).toBeNull();
  });

  it('leaves distinct wire arguments, conversations, other providers and unrecognized frames intact', () => {
    const differentInput = { ...input, new_string: 'another edit' };
    for (const candidate of [
      row({ ...assistant, wire_tool_inputs: { edit: differentInput } }),
      row({ ...assistant, wire_tool_inputs: { differentId: input } }),
      row({ ...assistant, message: { role: 'user', content: [call] } }),
      row({ ...init, tools: [{ description: 'custom' }] }),
      row({ ...init, subtype: 'other' }),
      row({ ...init, tools: ['small'] }),
      { ...row(init), content: '{invalid' },
      { ...row(init), direction: 'input' },
      { ...row(init), source: 'other' },
    ]) {
      expect(stripToolMetadataFromRow(candidate, stamp)).toBeNull();
    }
  });

  it('skips wire copies that compare equal only after JSON number rounding', () => {
    const original = row(assistant);
    const content = original.content.replace('"new_string":"b"', '"new_string":9007199254740992')
      .replace('"new_string":"b"', '"new_string":9007199254740993');
    expect(stripToolMetadataFromRow({ ...original, content }, stamp)).toBeNull();
  });

  it('accepts historical JSON spacing without normalizing whitespace in a command', () => {
    const command = { command: 'printf "a   b"\n' + 'x'.repeat(900) };
    const history = {
      type: 'assistant', message: { role: 'assistant', content: [{ ...call, name: 'Bash', input: command }] },
      wire_tool_inputs: { edit: command },
    };
    const result = stripToolMetadataFromRow({ ...row(history), content: JSON.stringify(history, null, 2) }, stamp)!;
    expect(JSON.parse(result.content)).toEqual({ type: 'assistant', message: history.message });
  });
});
