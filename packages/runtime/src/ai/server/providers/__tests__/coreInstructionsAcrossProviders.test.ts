// @vitest-environment node
/**
 * The Core instructions a user edits or turns off in settings are snapshotted
 * onto the session (`metadata.claudeInstructionPreferences`) and must reach
 * every provider that sends the Core text, not only Claude (#2098). Codex is
 * covered end to end in OpenAICodexProvider.directive.test.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AISessionsRepository } from '../../../../storage/repositories/AISessionsRepository';
import { OpenCodeProvider } from '../OpenCodeProvider';
import { CopilotCLIProvider } from '../CopilotCLIProvider';
import { OpenAICodexACPProvider } from '../OpenAICodexACPProvider';
import { CursorAgentProvider } from '../CursorAgentProvider';
import { GrokBuildProvider } from '../GrokBuildProvider';
import { GeminiCodingAgentProvider } from '../GeminiCodingAgentProvider';

const DEFAULT_SECTION = '## Visual Communication';

function storeSessionPreference(preference: unknown) {
  vi.spyOn(AISessionsRepository, 'get').mockImplementation(async () => ({
    metadata: { claudeInstructionPreferences: { 'claude-code': preference } },
  }) as any);
}

const providers: Array<[string, () => any]> = [
  ['opencode', () => new OpenCodeProvider()],
  ['copilot-cli', () => new CopilotCLIProvider()],
  ['openai-codex-acp', () => new OpenAICodexACPProvider(undefined, { permissionService: {} as any })],
  ['cursor-agent', () => new CursorAgentProvider()],
  ['grok-build', () => new GrokBuildProvider()],
  ['antigravity-gemini-agent', () => new GeminiCodingAgentProvider()],
];

describe('Core instructions reach every provider (#2098)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(providers)('%s uses the edited Core text saved on the session', async (_name, create) => {
    storeSessionPreference({ enabled: true, customText: 'CUSTOM CORE RULES' });
    const prompt: string = await create().buildTurnSystemPrompt(undefined, 'session-1');

    expect(prompt).toContain('CUSTOM CORE RULES');
    expect(prompt).not.toContain(DEFAULT_SECTION);
  });

  it.each(providers)('%s omits the Core text when it is turned off', async (_name, create) => {
    storeSessionPreference({ enabled: false });
    const prompt: string = await create().buildTurnSystemPrompt(undefined, 'session-1');

    expect(prompt).not.toContain(DEFAULT_SECTION);
  });

  it.each(providers)('%s keeps the default Core text when nothing was changed', async (_name, create) => {
    vi.spyOn(AISessionsRepository, 'get').mockImplementation(async () => ({ metadata: {} }) as any);
    const prompt: string = await create().buildTurnSystemPrompt(undefined, 'session-1');

    expect(prompt).toContain(DEFAULT_SECTION);
  });
});
