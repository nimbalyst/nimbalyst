// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import OpenAI from 'openai';
import { OpenAIProvider } from '../OpenAIProvider';

describe('OpenAIProvider config', () => {
  it('offers Astra and streams its canonical id with reasoning-compatible request parameters', async () => {
    const id = 'openai:gpt-6.3-astra';
    expect(OpenAIProvider.getDefaultModels()).toContainEqual(expect.objectContaining({ id, contextWindow: 1050000, maxTokens: 128000 }));
    expect(OpenAIProvider.isModelAllowed(id)).toBe(true);
    const provider = new OpenAIProvider();
    await provider.initialize({ apiKey: 'test-openai-key', model: id });
    const create = vi.spyOn(OpenAI.Chat.Completions.prototype, 'create').mockResolvedValue([] as never);
    try {
      for await (const _chunk of provider.sendMessage('hello')) { /* consume the stream */ }
      const request = create.mock.calls[0][0];
      expect(request).toMatchObject({ model: 'gpt-6.3-astra', stream: true, max_completion_tokens: 4000 });
      expect(request).not.toHaveProperty('temperature');
    } finally {
      create.mockRestore();
    }
  });

  it('falls back to the default model when initialized without one', async () => {
    const provider = new OpenAIProvider();

    await provider.initialize({ apiKey: 'test-openai-key' });

    expect((provider as any).config.model).toBe(OpenAIProvider.DEFAULT_MODEL);
  });

  it('preserves the selected model when initialized with one', async () => {
    const provider = new OpenAIProvider();

    await provider.initialize({ apiKey: 'test-openai-key', model: 'gpt-5-mini' });

    expect((provider as any).config.model).toBe('gpt-5-mini');
  });
});
