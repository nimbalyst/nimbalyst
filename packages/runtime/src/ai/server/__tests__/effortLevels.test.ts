import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EFFORT_LEVEL,
  DEFAULT_THINKING_MODE,
  clampEffortLevel,
  getAvailableEffortLevels,
  parseThinkingMode,
  resolveEffortCeiling,
  resolveEffortLevel,
  resolveSessionEffortLevel,
  resolveThinkingMode,
  sessionEffortChange,
  effortDefaultsAfterChange,
  resolveDefaultEffortForModel,
  collectModelEffortDefaults,
  getModelEffortLevelsVersion,
  getRegisteredEffortLevels,
  registerModelEffortLevels,
  resetModelEffortLevelsForTests,
  subscribeModelEffortLevels,
} from '../effortLevels';

describe('resolveEffortLevel', () => {
  it('uses the explicit per-session effort when set', () => {
    expect(resolveEffortLevel('low', 'max')).toBe('low');
    expect(resolveEffortLevel('high', 'max')).toBe('high');
  });

  it('falls back to the app default when the session has no effort', () => {
    // The selector displays the app default but never writes it to session
    // metadata; the effective effort must follow that default (GitHub #546).
    expect(resolveEffortLevel(undefined, 'max')).toBe('max');
    expect(resolveEffortLevel(null, 'xhigh')).toBe('xhigh');
    expect(resolveEffortLevel('', 'max')).toBe('max');
  });

  it('returns undefined when neither session nor app default is set', () => {
    expect(resolveEffortLevel(undefined, undefined)).toBeUndefined();
    expect(resolveEffortLevel(null, undefined)).toBeUndefined();
  });

  it('coerces an invalid stored session value to the default level', () => {
    expect(resolveEffortLevel('bogus', 'max')).toBe(DEFAULT_EFFORT_LEVEL);
  });
});

describe('thinking mode parsing', () => {
  it('defaults to enabled (preserving the SDK adaptive-thinking default)', () => {
    expect(DEFAULT_THINKING_MODE).toBe('enabled');
    expect(parseThinkingMode(undefined)).toBe('enabled');
    expect(parseThinkingMode(null)).toBe('enabled');
  });

  it('accepts enabled and disabled modes', () => {
    expect(parseThinkingMode('enabled')).toBe('enabled');
    expect(parseThinkingMode('disabled')).toBe('disabled');
  });

  it('falls back to the default for unknown values', () => {
    expect(parseThinkingMode('on')).toBe('enabled');
    expect(parseThinkingMode('off')).toBe('enabled');
    expect(parseThinkingMode('')).toBe('enabled');
  });
});

describe('resolveThinkingMode', () => {
  it('uses the explicit per-session mode when set', () => {
    expect(resolveThinkingMode('disabled', 'enabled')).toBe('disabled');
    expect(resolveThinkingMode('enabled', 'disabled')).toBe('enabled');
  });

  it('falls back to the app default when the session has no mode', () => {
    expect(resolveThinkingMode(undefined, 'disabled')).toBe('disabled');
    expect(resolveThinkingMode(null, 'disabled')).toBe('disabled');
    expect(resolveThinkingMode('', 'disabled')).toBe('disabled');
  });

  it('falls back to enabled when neither is set', () => {
    expect(resolveThinkingMode(undefined, undefined)).toBe('enabled');
    expect(resolveThinkingMode(null, undefined)).toBe('enabled');
  });

  it('sanitizes an invalid session value instead of trusting it', () => {
    expect(resolveThinkingMode('off', 'disabled')).toBe(DEFAULT_THINKING_MODE);
  });
});

describe('per-model effort ceilings', () => {
  // Ceilings mirror `supported_reasoning_levels` in the codex binary's model
  // catalog. Sending a level above a model's ceiling is rejected by codex, and
  // nothing else in the tree records which model stops where.
  it.each([
    ['gpt-6-astra', 'ultra'],
    ['gpt-6.2-sol', 'ultra'],
    ['gpt-6.3-astra', 'ultra'],
    ['gpt-6.2-astra', 'ultra'],
    ['gpt-6.1-sol', 'ultra'],
    ['gpt-6.1-terra', 'ultra'],
    ['gpt-6-sol', 'ultra'],
    ['gpt-6-luna', 'max'],
    ['gpt-5.6-sol', 'ultra'],
    ['gpt-5.6-terra', 'ultra'],
    ['gpt-5.6-luna', 'max'],
    ['gpt-5.5', 'xhigh'],
    ['gpt-5.4', 'xhigh'],
    ['gpt-5.4-mini', 'xhigh'],
  ] as const)('clamps ultra to %s\'s ceiling of %s', (model, ceiling) => {
    expect(resolveEffortCeiling(model)).toBe(ceiling);
    expect(clampEffortLevel('ultra', model)).toBe(ceiling);
    expect(clampEffortLevel('low', model)).toBe('low');
  });

  it('resolves the ceiling from a provider-prefixed id', () => {
    expect(clampEffortLevel('ultra', 'openai-codex:gpt-6-astra')).toBe('ultra');
    expect(clampEffortLevel('max', 'openai-codex:gpt-5.4')).toBe('xhigh');
  });

  it('clamps an unrecognized codex model to xhigh', () => {
    // Preserves the behavior every codex model had before per-model ceilings,
    // so a model we have not catalogued can never send a level codex rejects.
    expect(clampEffortLevel('ultra', 'openai-codex:gpt-7-unreleased')).toBe('xhigh');
  });

  it('never offers ultra outside codex', () => {
    // ultra exists only in the codex catalog; Claude's slider stops at max.
    expect(clampEffortLevel('ultra', 'claude-code:opus')).toBe('max');
    expect(getAvailableEffortLevels('claude-code:opus').map((l) => l.key)).not.toContain('ultra');
    expect(getAvailableEffortLevels(undefined).map((l) => l.key)).not.toContain('ultra');
  });

  it('offers exactly the levels a model accepts', () => {
    expect(getAvailableEffortLevels('gpt-6-astra').map((l) => l.key)).toEqual([
      'low', 'medium', 'high', 'xhigh', 'max', 'ultra',
    ]);
    expect(getAvailableEffortLevels('gpt-5.4').map((l) => l.key)).toEqual([
      'low', 'medium', 'high', 'xhigh',
    ]);
  });
});

describe('resolveSessionEffortLevel', () => {
  it('keeps a legacy combined agy id at its suffix even when metadata holds an incidental effort', () => {
    // Sessions created before the Gemini effort selector existed were written
    // with the app default (high/max) in metadata while the user picked `-low`
    // in the model id. That metadata was never a choice, so it must not win.
    const legacy = 'antigravity-gemini-agent:agy/gemini-4-neon-low';
    expect(resolveSessionEffortLevel('high', legacy, 'max')).toBe('low');
    expect(resolveSessionEffortLevel(undefined, legacy, 'high')).toBe('low');
    expect(resolveSessionEffortLevel('', legacy, 'high')).toBe('low');
  });

  it('uses the session effort, then the app default, once the model carries no effort', () => {
    // An explicit change on a legacy session rewrites the model to its family
    // id first (agyEffortFamilyModelId), so from then on metadata is the choice.
    expect(resolveSessionEffortLevel('xhigh', 'antigravity-gemini-agent:agy/gemini-4-neon', 'high')).toBe('xhigh');
    expect(resolveSessionEffortLevel(undefined, 'antigravity-gemini-agent:agy/gemini-4-neon', 'high')).toBe('high');
    expect(resolveSessionEffortLevel(undefined, 'claude-code:opus', 'max')).toBe('max');
    expect(resolveSessionEffortLevel(undefined, 'antigravity-gemini-agent:agy/gemini-4-neon', undefined)).toBeUndefined();
  });
});

describe('sessionEffortChange', () => {
  it('moves a legacy low session with an incidental stored high to the chosen medium in one update', () => {
    const family = 'antigravity-gemini-agent:agy/gemini-4-neon';
    const stored = { model: `${family}-low`, metadata: { effortLevel: 'high', unrelated: 'kept' } as Record<string, unknown> };
    expect(resolveSessionEffortLevel(stored.metadata.effortLevel, stored.model, 'max')).toBe('low');

    const update = sessionEffortChange(stored.model, 'medium');
    // One payload: the model and the effort land together or not at all.
    expect(update).toEqual({ model: family, metadata: { effortLevel: 'medium' } });

    // Apply it the way the session store does (model replaced, metadata shallow-merged).
    const metadata: Record<string, unknown> = { ...stored.metadata, ...update.metadata };
    const after = { model: update.model ?? stored.model, metadata };
    expect(resolveSessionEffortLevel(after.metadata.effortLevel, after.model, 'max')).toBe('medium');
    expect(after.metadata.unrelated).toBe('kept');
  });

  it('changes only the effort for a model that carries none', () => {
    expect(sessionEffortChange('antigravity-gemini-agent:agy/gemini-4-neon', 'xhigh')).toEqual({ metadata: { effortLevel: 'xhigh' } });
    expect(sessionEffortChange('claude-code:opus', 'max')).toEqual({ metadata: { effortLevel: 'max' } });
  });
});

describe('effortDefaultsAfterChange', () => {
  it('moves a legacy combined default model to its family so the new default effort applies to the next session', () => {
    const legacyDefault = 'antigravity-gemini-agent:agy/gemini-4-carbon-low';
    // Before: the next session would start at the default's suffix, not the chosen effort.
    expect(resolveSessionEffortLevel(undefined, legacyDefault, 'medium')).toBe('low');

    const defaults = effortDefaultsAfterChange('medium', legacyDefault);
    expect(defaults).toEqual({ defaultEffortLevel: 'medium', defaultModel: 'antigravity-gemini-agent:agy/gemini-4-carbon' });
    expect(resolveSessionEffortLevel(undefined, defaults.defaultModel, defaults.defaultEffortLevel)).toBe('medium');
  });

  it('leaves any other default model alone', () => {
    expect(effortDefaultsAfterChange('high', 'claude-code:opus')).toEqual({ defaultEffortLevel: 'high' });
    expect(effortDefaultsAfterChange('high', 'antigravity-gemini-agent:agy/gemini-4-neon')).toEqual({ defaultEffortLevel: 'high' });
    expect(effortDefaultsAfterChange('high', undefined)).toEqual({ defaultEffortLevel: 'high' });
  });
});

describe('levels a model catalog reports', () => {
  it('applies discovered Codex levels to bare thread ids without changing direct API levels', () => {
    const id = 'gpt-6.3-astra';
    registerModelEffortLevels([{ id: `openai-codex:${id}`, effortLevels: ['low', 'high'] }]);
    try {
      expect(clampEffortLevel('max', id)).toBe('high');
      expect(clampEffortLevel('ultra', `openai:${id}`)).toBe('max');
    } finally {
      resetModelEffortLevelsForTests();
    }
  });

  it('offers exactly the reported levels, clamps to them, and covers a legacy combined id of the family', () => {
    resetModelEffortLevelsForTests();
    const seen: number[] = [];
    const unsubscribe = subscribeModelEffortLevels(() => seen.push(getModelEffortLevelsVersion()));
    registerModelEffortLevels([
      { id: 'antigravity-gemini-agent:agy/gemini-4-carbon', effortLevels: ['low', 'medium', 'high'] },
      { id: 'antigravity-gemini-agent:agy/gemini-pro-orchestrator' },
    ]);
    unsubscribe();
    expect(seen).toHaveLength(1);

    const carbon = 'antigravity-gemini-agent:agy/gemini-4-carbon';
    expect(getAvailableEffortLevels(carbon).map(level => level.key)).toEqual(['low', 'medium', 'high']);
    expect(resolveEffortCeiling(carbon)).toBe('high');
    expect(clampEffortLevel('max', carbon)).toBe('high');
    // A session saved with the old combined id gets the family's levels.
    expect(getRegisteredEffortLevels('antigravity-gemini-agent:agy/gemini-4-carbon-low')).toEqual(['low', 'medium', 'high']);
    // A suffix the family never offered is not treated as one of its variants.
    expect(getRegisteredEffortLevels('antigravity-gemini-agent:agy/gemini-4-carbon-xhigh')).toEqual([]);
    // A model reported without levels, or never reported, has none.
    expect(getRegisteredEffortLevels('antigravity-gemini-agent:agy/gemini-pro-orchestrator')).toEqual([]);
    expect(getRegisteredEffortLevels('antigravity-gemini-agent:agy/unknown')).toEqual([]);
    resetModelEffortLevelsForTests();
  });
});

describe('resolveDefaultEffortForModel', () => {
  const defaults = {
    pinned: { 'claude-code:sonnet': 'high', 'claude-code:opus': 'medium' } as const,
    lastByModel: { 'claude-code:opus': 'max', 'claude-code:haiku': 'low' } as const,
    globalLast: 'xhigh' as const,
  };

  it('uses the pinned default for the model over its last-used effort', () => {
    expect(resolveDefaultEffortForModel('claude-code:opus', defaults)).toBe('medium');
    expect(resolveDefaultEffortForModel('claude-code:sonnet', defaults)).toBe('high');
  });

  it('falls back to the effort last used with that model, then the global last-used', () => {
    expect(resolveDefaultEffortForModel('claude-code:haiku', defaults)).toBe('low');
    expect(resolveDefaultEffortForModel('openai-codex:gpt-6-astra', defaults)).toBe('xhigh');
    expect(resolveDefaultEffortForModel(undefined, defaults)).toBe('xhigh');
    expect(resolveDefaultEffortForModel('claude-code:fable', {})).toBeUndefined();
  });

  it('keys pins per provider, so the CLI and SDK copies of a model are independent', () => {
    expect(resolveDefaultEffortForModel('claude-code-cli:sonnet', defaults)).toBe('xhigh');
  });

  it('finds the family pin for a legacy combined Gemini CLI id', () => {
    const gemini = { pinned: { 'antigravity-gemini-agent:agy/gemini-4-carbon': 'medium' } as const, globalLast: 'high' as const };
    expect(resolveDefaultEffortForModel('antigravity-gemini-agent:agy/gemini-4-carbon-low', gemini)).toBe('medium');
  });

  it('ignores stored values that are not effort levels', () => {
    const corrupt = { pinned: { 'claude-code:opus': 'turbo' } as unknown as Record<string, 'low'>, globalLast: 'high' as const };
    expect(resolveDefaultEffortForModel('claude-code:opus', corrupt)).toBe('high');
  });
});

describe('collectModelEffortDefaults', () => {
  it('merges every provider\'s pins into one map and drops invalid entries', () => {
    expect(collectModelEffortDefaults({
      'claude-code': { enabled: true, modelEffortDefaults: { 'claude-code:sonnet': 'high' } },
      'openai-codex': { enabled: true, modelEffortDefaults: { 'openai-codex:gpt-6.2-sol': 'ultra', 'openai-codex:x': 'bogus' } },
      lmstudio: { enabled: false },
      broken: null,
    })).toEqual({ 'claude-code:sonnet': 'high', 'openai-codex:gpt-6.2-sol': 'ultra' });
  });
});
