// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleProvider } from '../OpenAICompatibleProvider';
import { ModelIdentifier } from '../../ModelIdentifier';
import {
  formatOpenAICompatibleModelId,
  parseOpenAICompatibleModelId,
  resolveApiRoot,
  type ResolvedOpenAICompatibleEndpoint,
} from '../openAICompatible/openAICompatibleEndpoints';

function sseResponse(payloads: unknown[]): Response {
  const body = payloads.map((p) => `data: ${JSON.stringify(p)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200 });
}

const textReply = () => sseResponse([{ choices: [{ delta: { content: 'hi' } }] }]);

async function drain(iter: AsyncIterableIterator<any>) {
  const chunks: any[] = [];
  for await (const chunk of iter) chunks.push(chunk);
  return chunks;
}

describe('OpenAI-compatible model ids', () => {
  it('splits on the first slash so server ids may contain slashes and colons', () => {
    expect(parseOpenAICompatibleModelId('openai-compatible:ep_abc/meta-llama/Llama-3-70b')).toEqual({
      endpointId: 'ep_abc',
      modelId: 'meta-llama/Llama-3-70b',
    });
    // The session stores the full id; the provider receives the part after
    // the first colon, which itself contains a colon.
    const modelPart = ModelIdentifier.parse(formatOpenAICompatibleModelId('ep_abc', 'qwen2.5:14b')).model;
    expect(modelPart).toBe('ep_abc/qwen2.5:14b');
    expect(parseOpenAICompatibleModelId(modelPart)).toEqual({ endpointId: 'ep_abc', modelId: 'qwen2.5:14b' });
    expect(parseOpenAICompatibleModelId('no-slash')).toBeNull();
  });

  it('adds /v1 only to a bare host', () => {
    expect(resolveApiRoot('http://localhost:11434/')).toBe('http://localhost:11434/v1');
    expect(resolveApiRoot('https://openrouter.ai/api/v1')).toBe('https://openrouter.ai/api/v1');
    expect(resolveApiRoot('https://host/openai/v1beta/')).toBe('https://host/openai/v1beta');
  });
});

describe('OpenAICompatibleProvider', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let endpoints: Record<string, ResolvedOpenAICompatibleEndpoint>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    endpoints = {
      ep_keyed: { id: 'ep_keyed', name: 'Router', baseUrl: 'https://router.example/api/v1', apiKey: 'sk-test' },
      ep_open: { id: 'ep_open', name: 'Local vLLM', baseUrl: 'http://127.0.0.1:8000', manualModelIds: ['manual-model'] },
    };
    OpenAICompatibleProvider.configureEndpoints({
      list: async () => Object.values(endpoints),
      resolve: async (id) => endpoints[id] ?? null,
    });
  });

  afterEach(() => {
    OpenAICompatibleProvider.configureEndpoints(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function createProvider(model: string) {
    const provider = new OpenAICompatibleProvider();
    vi.spyOn(provider as any, 'logAgentMessage').mockResolvedValue(undefined);
    await provider.initialize({ model });
    return provider;
  }

  it('sends the bearer key to the endpoint API root and the server model id', async () => {
    fetchMock.mockResolvedValue(textReply());
    const provider = await createProvider('ep_keyed/meta-llama/Llama-3-70b');

    await drain(provider.sendMessage('hello', undefined, 's1'));

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://router.example/api/v1/chat/completions');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
    expect(JSON.parse(init.body as string).model).toBe('meta-llama/Llama-3-70b');
  });

  it('sends no Authorization header for an endpoint without a key', async () => {
    fetchMock.mockResolvedValue(textReply());
    const provider = await createProvider('ep_open/qwen2.5:14b');

    await drain(provider.sendMessage('hello', undefined, 's1'));

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8000/v1/chat/completions');
    expect(init.headers as Record<string, string>).not.toHaveProperty('Authorization');
  });

  it('applies an edited URL on the next turn', async () => {
    fetchMock.mockImplementation(async () => textReply());
    const provider = await createProvider('ep_open/m');
    await drain(provider.sendMessage('one', undefined, 's1'));

    endpoints.ep_open = { ...endpoints.ep_open, baseUrl: 'http://10.0.0.5:9000/v1' };
    await drain(provider.sendMessage('two', undefined, 's1'));

    expect(fetchMock.mock.calls[1][0]).toBe('http://10.0.0.5:9000/v1/chat/completions');
  });

  it('fails clearly, naming the endpoint, when the endpoint was removed', async () => {
    await expect(createProvider('ep_gone/some-model')).rejects.toThrow(/endpoint "ep_gone".*some-model.*removed/);

    const provider = await createProvider('ep_open/m');
    delete endpoints.ep_open;
    const chunks = await drain(provider.sendMessage('hello', undefined, 's1'));

    expect(chunks).toEqual([{ type: 'error', error: expect.stringMatching(/endpoint "ep_open".*removed/) }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never fetches a stored base URL that is not http or https', async () => {
    endpoints.ep_bad = { id: 'ep_bad', name: 'Bad', baseUrl: 'data:text/plain,hi', manualModelIds: ['m'] };

    await expect(createProvider('ep_bad/m')).rejects.toThrow(/http:\/\/ or https:\/\//);
    await expect(OpenAICompatibleProvider.fetchEndpointModelIds(endpoints.ep_bad)).rejects.toThrow(/http:\/\/ or https:\/\//);
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [] }), { status: 200 }));
    await OpenAICompatibleProvider.listModels();
    expect(fetchMock.mock.calls.map((c) => c[0])).not.toContain('data:text/plain,hi/models');
    expect(fetchMock.mock.calls.every((c) => /^https?:/.test(c[0] as string))).toBe(true);
  });

  it('lists each endpoint models plus manual ids, keeping manual ids when listing fails', async () => {
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url === 'https://router.example/api/v1/models') {
        expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
        return new Response(JSON.stringify({ data: [{ id: 'meta-llama/Llama-3-70b' }] }), { status: 200 });
      }
      return new Response('nope', { status: 404, statusText: 'Not Found' });
    });

    const models = await OpenAICompatibleProvider.listModels();

    expect(models.map((m) => m.id)).toEqual([
      'openai-compatible:ep_keyed/meta-llama/Llama-3-70b',
      'openai-compatible:ep_open/manual-model',
    ]);
    expect(models[0]).toEqual(expect.objectContaining({ provider: 'openai-compatible', name: 'Router / meta-llama/Llama-3-70b' }));
  });
});
