// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { getClaudeCodeModelLabel, getClaudeCodeModelShortLabel, persistSessionMetadataUpdate, supportsEffortLevel } from '../modelUtils';
import { registerClaudeCustomModelsFromCatalog } from '@nimbalyst/runtime/ai/claudeCustomModels';
import { registerModelEffortLevels } from '@nimbalyst/runtime/ai/server/effortLevels';

describe('supportsEffortLevel', () => {
  it.each([
    'claude-code:opus',
    'claude-code:opus-4-6',
    'claude-code:sonnet',
    'claude-code:fable',
    'claude-code-cli:fable-1m',
    'claude-code:opus-4-7',
    'claude-code-cli:opus-4-7-1m',
    'claude-code:sonnet-4-6',
    'claude-code-cli:sonnet-4-6-1m',
    'claude-code:haiku',
  ])('supports current Claude Code effort-capable variants: %s', (modelId) => {
    expect(supportsEffortLevel(modelId)).toBe(true);
  });

  it.each([
    'openai-codex:gpt-5.4',
    'openai-codex-acp:gpt-5.4',
  ])('supports effort for both Codex providers: %s', (modelId) => {
    expect(supportsEffortLevel(modelId)).toBe(true);
  });

  it.each([
    undefined,
    'claude-code:haiku-4-5',
    'claude-code:unknown',
    'claude:claude-fable-5',
  ])('does not expose effort for unsupported models: %s', (modelId) => {
    expect(supportsEffortLevel(modelId)).toBe(false);
  });
});

describe('Gemini CLI effort families', () => {
  it('show the effort selector only for models whose catalog row reports levels, including legacy combined ids', () => {
    registerModelEffortLevels([
      { id: 'antigravity-gemini-agent:agy/gemini-4-neon', effortLevels: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'antigravity-gemini-agent:agy/gemini-pro-orchestrator' },
    ]);
    expect(supportsEffortLevel('antigravity-gemini-agent:agy/gemini-4-neon')).toBe(true);
    expect(supportsEffortLevel('antigravity-gemini-agent:agy/gemini-4-neon-high')).toBe(true);
    expect(supportsEffortLevel('antigravity-gemini-agent:agy/gemini-pro-orchestrator')).toBe(false);
    expect(supportsEffortLevel('antigravity-gemini-agent:agy/default')).toBe(false);
    expect(supportsEffortLevel('antigravity-gemini-agent:gemini-3.7-flash-high')).toBe(false);
  });
});

describe('custom Claude gateway models', () => {
  it('take their label from the catalog and their capabilities from behavesAs', () => {
    registerClaudeCustomModelsFromCatalog([
      { id: 'claude-code:custom/Fast', name: 'Claude Agent · Fast Combo', provider: 'claude-code', behavesAs: 'claude-opus-4-8' },
      { id: 'claude-code:custom/Plain', name: 'Claude Agent · Plain', provider: 'claude-code' },
    ]);
    expect(getClaudeCodeModelLabel('claude-code:custom/Fast')).toBe('Claude Agent · Fast Combo');
    expect(getClaudeCodeModelShortLabel('claude-code:custom/Fast')).toBe('Fast Combo');
    expect(supportsEffortLevel('claude-code:custom/Fast')).toBe(true);
    expect(supportsEffortLevel('claude-code:custom/Plain')).toBe(false);
    expect(getClaudeCodeModelShortLabel('claude-code:custom/Unknown')).toBe('Unknown');
  });
});

describe('persistSessionMetadataUpdate', () => {
  const update = { model: 'antigravity-gemini-agent:agy/gemini-4-neon', metadata: { effortLevel: 'medium' } };

  it('reports success only when the handler confirms the write', async () => {
    const invoke = vi.fn(async () => ({ success: true }));
    await expect(persistSessionMetadataUpdate(invoke, 's1', update)).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith('sessions:update-metadata', 's1', update);
  });

  it('reports failure when the handler returns success: false instead of throwing', async () => {
    // sessions:update-metadata catches its own errors (session not found, a
    // refused provider switch) and resolves { success: false }.
    const invoke = vi.fn(async () => ({ success: false, error: 'Session not found' }));
    await expect(persistSessionMetadataUpdate(invoke, 's1', update)).resolves.toBe(false);
  });

  it('reports failure when the call throws', async () => {
    const invoke = vi.fn(async () => { throw new Error('ipc closed'); });
    await expect(persistSessionMetadataUpdate(invoke, 's1', update)).resolves.toBe(false);
  });
});
