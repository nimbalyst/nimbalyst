import { describe, it, expect } from 'vitest';
import { slimClaudeCodeChunkForStorage } from '../toolChunkUtils';

describe('slimClaudeCodeChunkForStorage', () => {
  it('keeps private MCP result fields out of storage even if malformed as scalars', () => {
    const chunk = {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'app', content: 'Visible result' }] },
      tool_use_result: { content: 'Visible result', structuredContent: 'private data', _meta: 'private metadata' },
    };
    expect(slimClaudeCodeChunkForStorage(chunk)).toEqual({
      ...chunk,
      tool_use_result: { content: 'Visible result' },
    });
    expect(chunk.tool_use_result._meta).toBe('private metadata');
  });

  it('omits block metadata from array MCP result sidecars', () => {
    const chunk = {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'app', content: 'Visible result' }] },
      tool_use_result: [{ type: 'text', text: 'Visible result', _meta: { secret: true } }],
    };
    expect(slimClaudeCodeChunkForStorage(chunk)).toEqual({
      ...chunk, tool_use_result: [{ type: 'text', text: 'Visible result' }],
    });
  });

  it('drops heavy tool_use_result fields but keeps small scalars and the message', () => {
    const chunk = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'The file was updated' }] },
      uuid: 'u1',
      tool_use_result: {
        filePath: '/a/b/File.tsx',
        userModified: false,
        replaceAll: false,
        oldString: 'x'.repeat(5000),
        newString: 'y'.repeat(5000),
        originalFile: 'z'.repeat(20000),
        structuredPatch: Array.from({ length: 100 }, (_, i) => ({ line: i })),
      },
    };

    const slim = slimClaudeCodeChunkForStorage(chunk) as any;

    // Heavy fields gone, small scalars kept.
    expect(slim.tool_use_result).toEqual({
      filePath: '/a/b/File.tsx',
      userModified: false,
      replaceAll: false,
    });
    // Message (the rendered part) untouched.
    expect(slim.message.content[0].content).toBe('The file was updated');
    expect(slim.uuid).toBe('u1');
    // Original input is not mutated.
    expect((chunk.tool_use_result as any).originalFile).toHaveLength(20000);
  });

  it('strips thinking-block signatures but keeps thinking text', () => {
    const chunk = {
      type: 'assistant',
      message: {
        id: 'msg_1',
        content: [
          { type: 'thinking', thinking: 'reasoning', signature: 'A'.repeat(12000) },
          { type: 'text', text: 'answer' },
        ],
      },
    };

    const slim = slimClaudeCodeChunkForStorage(chunk) as any;

    expect(slim.message.content[0]).toEqual({ type: 'thinking', thinking: 'reasoning' });
    expect(slim.message.content[1]).toEqual({ type: 'text', text: 'answer' });
    // Original untouched.
    expect((chunk.message.content[0] as any).signature).toHaveLength(12000);
  });

  // An array-shaped tool_use_result used to skip the slim pass entirely, so a
  // screenshot was stored twice in one row -- once here, once in message.content.
  it('drops image blocks from an array tool_use_result but keeps text blocks', () => {
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'i'.repeat(400_000) } };
    const chunk = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [image] }] },
      tool_use_result: [{ type: 'text', text: 'Screenshot captured' }, image],
    };

    const slim = slimClaudeCodeChunkForStorage(chunk) as any;

    expect(slim.tool_use_result).toEqual([{ type: 'text', text: 'Screenshot captured' }]);
    // The copy the transcript actually renders is untouched.
    expect(slim.message.content[0].content[0]).toBe(image);
    // Input not mutated.
    expect(chunk.tool_use_result).toHaveLength(2);
  });

  it('leaves an all-text array tool_use_result alone', () => {
    const chunk = {
      type: 'user',
      message: { role: 'user', content: [] },
      tool_use_result: [{ type: 'text', text: 'Query executed successfully.' }],
    };
    expect(slimClaudeCodeChunkForStorage(chunk)).toBe(chunk);
  });

  it('returns the chunk unchanged when there is nothing to trim', () => {
    const chunk = { type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] }, uuid: 'u' };
    expect(slimClaudeCodeChunkForStorage(chunk)).toBe(chunk);
  });

  it('passes through string chunks and non-objects', () => {
    expect(slimClaudeCodeChunkForStorage('plain')).toBe('plain');
    expect(slimClaudeCodeChunkForStorage(null)).toBe(null);
  });
});
