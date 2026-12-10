// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LMStudioProvider } from '../LMStudioProvider';

/** Build a streamed chat-completions response from SSE `data:` payloads. */
function sseResponse(payloads: unknown[]): Response {
  const body = payloads.map((p) => `data: ${JSON.stringify(p)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function toolCallRound(id: string, name: string, args: Record<string, unknown>) {
  return sseResponse([
    { choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ]);
}

function textRound(text: string) {
  return sseResponse([
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]);
}

async function collect(iter: AsyncIterableIterator<any>) {
  const chunks: any[] = [];
  for await (const chunk of iter) chunks.push(chunk);
  return chunks;
}

function requestBody(fetchMock: ReturnType<typeof vi.fn>, call: number) {
  return JSON.parse((fetchMock.mock.calls[call][1] as RequestInit).body as string);
}

describe('LMStudioProvider tool loop (#1951)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let provider: LMStudioProvider;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    provider = new LMStudioProvider();
    (provider as any).config = { model: 'lmstudio:test-model' };
    (provider as any).resolvedModel = 'test-model';
    (provider as any).toolHandler = {};
    vi.spyOn(provider as any, 'logAgentMessage').mockResolvedValue(undefined);
    vi.spyOn(provider as any, 'executeToolCall').mockResolvedValue({ success: true, output: 'file contents' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends the tool result back and continues until the model answers without tool calls', async () => {
    fetchMock
      .mockResolvedValueOnce(toolCallRound('call_1', 'readFile', { path: 'a.md' }))
      .mockResolvedValueOnce(textRound('The file says hello.'));

    const chunks = await collect(provider.sendMessage('read a.md', undefined, 'session-1'));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const second = requestBody(fetchMock, 1);
    const assistant = second.messages.find((m: any) => m.role === 'assistant' && m.tool_calls);
    expect(assistant.tool_calls).toEqual([
      { id: 'call_1', type: 'function', function: { name: 'readFile', arguments: JSON.stringify({ path: 'a.md' }) } },
    ]);
    const toolMsg = second.messages[second.messages.length - 1];
    expect(toolMsg).toEqual({
      role: 'tool',
      tool_call_id: 'call_1',
      content: JSON.stringify({ success: true, output: 'file contents' }),
    });

    const completes = chunks.filter((c) => c.type === 'complete');
    expect(completes).toHaveLength(1);
    expect(chunks[chunks.length - 1].type).toBe('complete');
    expect(chunks.some((c) => c.type === 'text' && c.content === 'The file says hello.')).toBe(true);
  });

  it('has no round cap: keeps going until the model answers without tool calls', async () => {
    const rounds = 205;
    for (let i = 0; i < rounds; i++) {
      fetchMock.mockResolvedValueOnce(toolCallRound(`call_${i}`, 'readFile', { path: `f${i}.md` }));
    }
    fetchMock.mockResolvedValueOnce(textRound('all read'));

    const chunks = await collect(provider.sendMessage('read everything', undefined, 'session-1'));

    expect(fetchMock).toHaveBeenCalledTimes(rounds + 1);
    expect(chunks.some((c) => c.type === 'error')).toBe(false);
    expect(chunks[chunks.length - 1].type).toBe('complete');
  });

  it('runs a tool whose arguments stream as an empty string, then continues', async () => {
    fetchMock
      .mockResolvedValueOnce(sseResponse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_0', type: 'function', function: { name: 'getDocumentInfo', arguments: '' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]))
      .mockResolvedValueOnce(textRound('done'));

    await collect(provider.sendMessage('info', undefined, 'session-1'));

    expect((provider as any).executeToolCall).toHaveBeenCalledWith('getDocumentInfo', {});
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestBody(fetchMock, 1).messages.at(-2).tool_calls[0].function.arguments).toBe('{}');
  });

  it('keeps tool calls and results from earlier turns in the rebuilt history', async () => {
    fetchMock.mockResolvedValueOnce(textRound('ok'));

    const history = [
      { role: 'user', content: 'read a.md', timestamp: 1 },
      {
        role: 'tool',
        content: '',
        timestamp: 2,
        toolCall: { id: 'call_1', name: 'readFile', arguments: { path: 'a.md' }, result: { success: true } },
      },
      { role: 'assistant', content: 'It says hello.', timestamp: 3 },
    ];

    await collect(provider.sendMessage('thanks', undefined, 'session-1', history));

    const body = requestBody(fetchMock, 0);
    const roles = body.messages.map((m: any) => m.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'user']);
    expect(body.messages[2].tool_calls[0]).toEqual({
      id: 'call_1',
      type: 'function',
      function: { name: 'readFile', arguments: JSON.stringify({ path: 'a.md' }) },
    });
    expect(body.messages[3]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: JSON.stringify({ success: true }) });
  });
});
