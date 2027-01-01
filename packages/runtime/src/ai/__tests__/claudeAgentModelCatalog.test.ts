// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildClaudeAgentCatalog,
  registerClaudeAgentCatalogFromModels,
  resetClaudeAgentModelCatalog,
  setClaudeAgentModelCatalog,
  type ClaudeSdkModelInfo,
} from '../claudeAgentModelCatalog';
import { ModelIdentifier, getClaudeCodeVariants, resolveClaudeCodeModelVariant, CLAUDE_CODE_VARIANTS } from '../server/types';
import { getClaudeCodeModelLabel, getClaudeCodeModelShortLabel } from '../modelLabels';
import { buildClaudeAgentModelRows } from '../server/providers/claudeCode/claudeAgentModelRows';

const EFFORT = ['low', 'medium', 'high', 'xhigh', 'max'];
const row = (value: string, displayName: string, resolvedModel = value, effort: string[] | undefined = EFFORT): ClaudeSdkModelInfo =>
  ({ value, resolvedModel, displayName, supportedEffortLevels: effort });

/** `supportedModels()` as Agent SDK 0.3.355 answered it on a Max account. */
const SDK_0_3_355: ClaudeSdkModelInfo[] = [
  row('default', 'Default (recommended)', 'claude-opus-5-6'),
  row('opus', 'Opus 5.6', 'claude-opus-5-6'),
  row('claude-opus-5-5', 'Opus 5.5'),
  row('sonnet', 'Sonnet 5.6', 'claude-sonnet-5-6'),
  row('claude-sonnet-5-5', 'Sonnet 5.5'),
  row('fable', 'Fable 5.2', 'claude-fable-5-2'),
  row('haiku', 'Haiku 5.5', 'claude-haiku-5-5'),
  row('claude-fable-5-1', 'Fable 5.1'),
  row('claude-haiku-4-5-20251001', 'Haiku 4.5', 'claude-haiku-4-5-20251001', undefined),
  row('claude-sonnet-5', 'Sonnet 5'),
  row('claude-opus-5', 'Opus 5'),
  row('claude-fable-5', 'Fable 5'),
  row('claude-opus-4-8', 'Opus 4.8'),
  row('claude-opus-4-7', 'Opus 4.7'),
  row('claude-opus-4-6', 'Opus 4.6', 'claude-opus-4-6', ['low', 'medium', 'high', 'max']),
  row('claude-sonnet-4-6', 'Sonnet 4.6', 'claude-sonnet-4-6', ['low', 'medium', 'high', 'max']),
];

afterEach(() => resetClaudeAgentModelCatalog());

describe('buildClaudeAgentCatalog', () => {
  it('maps SDK rows onto the persisted picker variant ids, in SDK order', () => {
    expect(buildClaudeAgentCatalog(SDK_0_3_355).map(e => [e.variant, e.sdkModel, e.label])).toEqual([
      ['opus', 'claude-opus-5-6', 'Opus 5.6'],
      ['opus-5-5', 'claude-opus-5-5', 'Opus 5.5'],
      ['sonnet', 'claude-sonnet-5-6', 'Sonnet 5.6'],
      ['sonnet-5-5', 'claude-sonnet-5-5', 'Sonnet 5.5'],
      ['fable', 'claude-fable-5-2', 'Fable 5.2'],
      ['haiku', 'claude-haiku-5-5', 'Haiku 5.5'],
      ['fable-5-1', 'claude-fable-5-1', 'Fable 5.1'],
      ['haiku-4-5', 'claude-haiku-4-5-20251001', 'Haiku 4.5'],
      ['sonnet-5', 'claude-sonnet-5', 'Sonnet 5'],
      ['opus-5', 'claude-opus-5', 'Opus 5'],
      ['fable-5', 'claude-fable-5', 'Fable 5'],
      ['opus-4-8', 'claude-opus-4-8', 'Opus 4.8'],
      ['opus-4-7', 'claude-opus-4-7', 'Opus 4.7'],
      ['opus-4-6', 'claude-opus-4-6', 'Opus 4.6'],
      ['sonnet-4-6', 'claude-sonnet-4-6', 'Sonnet 4.6'],
    ]);
  });

  it('adds the version of the model an alias runs when the SDK names it without one', () => {
    // `supportedModels()` as Claude Code 2.1.358 answers it.
    expect(buildClaudeAgentCatalog([
      row('opus', 'Opus', 'claude-opus-5-6'),
      row('haiku', 'Haiku', 'claude-haiku-4-5-20251001'),
    ]).map(e => e.label)).toEqual(['Opus 5.6', 'Haiku 4.5']);
  });

  it('drops gateway models and an explicit row for the model an alias already runs', () => {
    const variants = buildClaudeAgentCatalog([
      row('opus', 'Opus 5.6', 'claude-opus-5-6'),
      row('claude-opus-5-6', 'Opus 5.6'),
      { value: 'Fast', resolvedModel: 'Fast', displayName: 'Fast Combo' },
    ]).map(e => e.variant);
    expect(variants).toEqual(['opus']);
  });
});

describe('Claude Agent model resolution with the SDK catalog', () => {
  it('runs the model the SDK lists for each row, so the label and the model agree', () => {
    setClaudeAgentModelCatalog(SDK_0_3_355);
    expect(resolveClaudeCodeModelVariant('claude-code:opus', 'claude-code:opus')).toBe('claude-opus-5-6');
    expect(resolveClaudeCodeModelVariant('claude-code:opus-1m', 'claude-code:opus')).toBe('claude-opus-5-6[1m]');
    expect(resolveClaudeCodeModelVariant('claude-code:opus-5-5', 'claude-code:opus')).toBe('claude-opus-5-5');
    expect(resolveClaudeCodeModelVariant('claude-code:haiku-4-5', 'claude-code:opus')).toBe('claude-haiku-4-5-20251001');
    expect(getClaudeCodeModelLabel('claude-code:opus')).toBe('Claude Agent · Opus 5.6');
    expect(getClaudeCodeModelShortLabel('claude-code-cli:opus-1m')).toBe('Opus 5.6 (1M)');
  });

  it('maps a version an alias currently runs to that alias', () => {
    setClaudeAgentModelCatalog(SDK_0_3_355);
    expect(ModelIdentifier.create('claude-code', 'opus-5-6').combined).toBe('claude-code:opus');
  });

  it('keeps a session saved on an explicit version on that version before the catalog loads', () => {
    expect(ModelIdentifier.create('claude-code', 'opus-5-5').combined).toBe('claude-code:opus-5-5');
    expect(resolveClaudeCodeModelVariant('claude-code:opus-5-5', 'claude-code:opus')).toBe('claude-opus-5-5');
    // An alias is left for the SDK to resolve to its current release.
    expect(resolveClaudeCodeModelVariant('claude-code:opus', 'claude-code:opus')).toBe('opus');
  });

  it('lists the static variants until the SDK answers, and ignores an answer with no Claude model', () => {
    expect(getClaudeCodeVariants()).toEqual(CLAUDE_CODE_VARIANTS);
    expect(setClaudeAgentModelCatalog([row('default', 'Default', 'claude-opus-5-6')])).toBe(false);
    expect(getClaudeCodeVariants()).toEqual(CLAUDE_CODE_VARIANTS);
    expect(setClaudeAgentModelCatalog(SDK_0_3_355)).toBe(true);
    expect(setClaudeAgentModelCatalog(SDK_0_3_355)).toBe(false);
  });
});

describe('buildClaudeAgentModelRows', () => {
  it("lists, labels and rebuilds each agent's own models", () => {
    setClaudeAgentModelCatalog([row('opus', 'Opus', 'claude-opus-5-5')], 'claude-code');
    setClaudeAgentModelCatalog([row('opus', 'Opus', 'claude-opus-5-6')], 'claude-code-cli');
    const rows = [
      ...buildClaudeAgentModelRows('claude-code', 'Claude Agent'),
      ...buildClaudeAgentModelRows('claude-code-cli', 'Claude Code CLI'),
    ];
    resetClaudeAgentModelCatalog();
    registerClaudeAgentCatalogFromModels(rows);
    expect(getClaudeCodeModelLabel('claude-code:opus')).toBe('Claude Agent · Opus 5.5');
    expect(getClaudeCodeModelLabel('claude-code-cli:opus')).toBe('Claude Code CLI · Opus 5.6');
    expect(ModelIdentifier.create('claude-code-cli', 'opus-5-6').combined).toBe('claude-code-cli:opus');
    expect(ModelIdentifier.create('claude-code', 'opus-5-6').combined).toBe('claude-code:opus-5-6');
  });

  it('builds picker rows the renderer can rebuild the same catalog from', () => {
    setClaudeAgentModelCatalog(SDK_0_3_355);
    const rows = buildClaudeAgentModelRows('claude-code', 'Claude Agent');
    const opus = rows.find(r => r.id === 'claude-code:opus');
    expect(opus).toMatchObject({ name: 'Claude Agent · Opus 5.6', resolvedModelId: 'claude-opus-5-6', contextWindow: 1_000_000, effortLevels: EFFORT });
    expect(rows.find(r => r.id === 'claude-code:opus-1m')?.name).toBe('Claude Agent · Opus 5.6 (1M)');
    expect(rows.find(r => r.id === 'claude-code:opus-5-5')?.contextWindow).toBe(1_000_000);
    expect(rows.find(r => r.id === 'claude-code:haiku-4-5')?.contextWindow).toBe(200_000);

    resetClaudeAgentModelCatalog();
    expect(registerClaudeAgentCatalogFromModels(rows)).toBe(true);
    expect(getClaudeCodeModelShortLabel('claude-code:opus')).toBe('Opus 5.6');
    expect(getClaudeCodeVariants()).toContain('opus-5-5');
  });
});
