// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { assertRendererMayWriteSetting } from '../keys';

describe('settings the renderer may not write', () => {
  // The OpenAI-compatible endpoint list is written only by the main process,
  // which validates URLs and deletes vault keys with endpoints (#1568).
  it('refuses renderer writes to the OpenAI-compatible endpoint list', () => {
    expect(() => assertRendererMayWriteSetting('ai.openAICompatible.endpoints')).toThrow(/main process/);
  });

  it('allows ordinary settings', () => {
    expect(() => assertRendererMayWriteSetting('ai.provider.openai-compatible')).not.toThrow();
  });
});
