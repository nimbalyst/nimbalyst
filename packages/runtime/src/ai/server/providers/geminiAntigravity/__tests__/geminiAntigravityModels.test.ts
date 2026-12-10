// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_GEMINI_MODEL_KEY,
  discoverGeminiModels,
  isOfferedFlashModel,
  isOfferedGeminiModel,
  resolveDesktopFlashSelection,
  selectGeminiModels,
} from '../geminiAntigravityModels';
import { AntigravityServerManager, type AntigravityModelInfo } from '../AntigravityServerManager';

function model(overrides: Partial<AntigravityModelInfo>): AntigravityModelInfo {
  return {
    key: 'model-key',
    enum: 'MODEL_PLACEHOLDER',
    displayName: 'Gemini 3.7 Flash (Medium)',
    apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
    ...overrides,
  };
}

function catalogOf(...entries: Array<[key: string, displayName: string]>) {
  return new Map<string, AntigravityModelInfo>(
    entries.map(([key, displayName], i) => [
      key,
      model({ key, displayName, enum: `MODEL_PLACEHOLDER_M${i}` }),
    ]),
  );
}

/** Keys/labels below are verbatim from GetAvailableModels on Antigravity 2.12.2. */
describe('selectGeminiModels', () => {
  it('drops retired Flash tiers that the catalog still lists and the account is still entitled to', () => {
    // The #1519 case: the backend refuses these at request time, but they are
    // present in the catalog and present in clientModelConfigs, so entitlement
    // filtering alone leaves them in the picker.
    const catalog = catalogOf(
      ['gemini-3-flash-agent', 'Gemini 3.5 Flash (High)'],
      ['gemini-3.5-flash-low', 'Gemini 3.5 Flash (Medium)'],
      ['gemini-3.6-flash-high', 'Gemini 3.6 Flash (High)'],
      ['gemini-3.7-flash-medium', 'Gemini 3.7 Flash (Medium)'],
    );
    const entitled = new Set([...catalog.values()].map((m) => m.enum));

    expect(selectGeminiModels(catalog, entitled)).toEqual([
      { key: 'gemini-3.7-flash-medium', displayName: 'Gemini 3.7 Flash (Medium)' },
    ]);
  });

  it('offers every 3.7 and 3.8 Flash tier', () => {
    const catalog = catalogOf(
      ['gemini-3.7-flash-high', 'Gemini 3.7 Flash (High)'],
      ['gemini-3.7-flash-low', 'Gemini 3.7 Flash (Low)'],
      ['gemini-3.7-flash-medium', 'Gemini 3.7 Flash (Medium)'],
      ['gemini-3.8-flash-high', 'Gemini 3.8 Flash (High)'],
      ['gemini-3.8-flash-low', 'Gemini 3.8 Flash (Low)'],
      ['gemini-3.8-flash-medium', 'Gemini 3.8 Flash (Medium)'],
    );

    expect(selectGeminiModels(catalog, new Set()).map((m) => m.key)).toEqual([
      'gemini-3.7-flash-high',
      'gemini-3.7-flash-low',
      'gemini-3.7-flash-medium',
      'gemini-3.8-flash-high',
      'gemini-3.8-flash-low',
      'gemini-3.8-flash-medium',
    ]);
  });

  it('excludes unlabelled tiered slots and non-Google entries', () => {
    const catalog = catalogOf(['gemini-3.7-flash-tiered', '']);
    catalog.set('claude-something', model({
      key: 'claude-something',
      enum: 'MODEL_CLAUDE',
      displayName: 'Gemini 3.8 Flash (High)',
      apiProvider: 'API_PROVIDER_ANTHROPIC',
    }));

    expect(selectGeminiModels(catalog, new Set())).toEqual([]);
  });

  it('still honours entitlement for a current generation', () => {
    const catalog = catalogOf(['gemini-3.8-flash-medium', 'Gemini 3.8 Flash (Medium)']);

    expect(selectGeminiModels(catalog, new Set(['MODEL_SOMETHING_ELSE']))).toEqual([]);
  });

  it('offers entitled top-tier Gemini models such as Hydrogen, Carbon, Neon, and Pro (#2068)', () => {
    const catalog = catalogOf(
      ['gemini-4-hydrogen-low', 'Gemini 4 Hydrogen (Low)'],
      ['gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Medium)'],
      ['gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'],
      ['gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (XHigh)'],
      ['gemini-4-carbon', 'Gemini 4 Carbon'],
      ['gemini-4-neon-medium', 'Gemini 4 Neon (Medium)'],
      ['gemini-3.1-pro-high', 'Gemini 3.1 Pro (High)'],
      ['gemini-3.5-flash-low', 'Gemini 3.5 Flash (Medium)'],
      ['gemini-3.1-flash-image', 'Gemini 3.1 Flash Image'],
      ['gemini-3.5-flash-lite', 'Gemini 3.5 Flash Lite'],
      ['gemini-4-hydrogen-sonar', ''],
    );
    const entitled = new Set([
      catalog.get('gemini-4-hydrogen-low')!.enum,
      catalog.get('gemini-4-hydrogen-medium')!.enum,
      catalog.get('gemini-4-hydrogen-high')!.enum,
      catalog.get('gemini-4-hydrogen-xhigh')!.enum,
      catalog.get('gemini-4-carbon')!.enum,
      catalog.get('gemini-4-neon-medium')!.enum,
      catalog.get('gemini-3.5-flash-low')!.enum,
    ]);

    expect(selectGeminiModels(catalog, entitled)).toEqual([
      { key: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon' },
      { key: 'gemini-4-hydrogen-high', displayName: 'Gemini 4 Hydrogen (High)' },
      { key: 'gemini-4-hydrogen-low', displayName: 'Gemini 4 Hydrogen (Low)' },
      { key: 'gemini-4-hydrogen-medium', displayName: 'Gemini 4 Hydrogen (Medium)' },
      { key: 'gemini-4-hydrogen-xhigh', displayName: 'Gemini 4 Hydrogen (XHigh)' },
      { key: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)' },
    ]);
  });

  it('uses clientModelConfigs labels when GetAvailableModels leaves displayName empty without duplicating aliases', () => {
    const catalog = new Map<string, AntigravityModelInfo>([
      ['gemini-4-carbon', model({ key: 'gemini-4-carbon', enum: 'MODEL_CARBON', displayName: '' })],
      ['gemini-4-neon', model({ key: 'gemini-4-neon', enum: 'MODEL_NEON', displayName: 'Gemini 4 Neon' })],
      ['gemini-4-neon-internal', model({ key: 'gemini-4-neon-internal', enum: 'MODEL_NEON', displayName: '' })],
      ['gemini-4-hydrogen-sonar', model({ key: 'gemini-4-hydrogen-sonar', enum: 'MODEL_SONAR', displayName: '' })],
    ]);
    const entitled = new Set(['MODEL_CARBON', 'MODEL_NEON']);
    const labels = new Map([
      ['MODEL_CARBON', 'Gemini 4 Carbon'],
      ['MODEL_NEON', 'Gemini 4 Neon'],
    ]);

    expect(selectGeminiModels(catalog, entitled, new Set(), labels)).toEqual([
      { key: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon' },
      { key: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
    ]);
  });
});

describe('selectGeminiModels with unknown entitlement', () => {
  // GetUserStatus failed or returned no configs: nothing says which non-Flash
  // models this account may use, so only the current Flash agent is offered.
  it('offers only current Flash models', () => {
    const catalog = catalogOf(
      ['gemini-3.8-flash-medium', 'Gemini 3.8 Flash (Medium)'],
      ['gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'],
      ['gemini-4-carbon', 'Gemini 4 Carbon'],
    );

    expect(selectGeminiModels(catalog, new Set())).toEqual([
      { key: 'gemini-3.8-flash-medium', displayName: 'Gemini 3.8 Flash (Medium)' },
    ]);
  });
});

describe('resolveDesktopFlashSelection', () => {
  const catalog = catalogOf(
    ['gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Medium)'],
    ['gemini-4-carbon', 'Gemini 4 Carbon'],
    ['gemini-4-neon', 'Gemini 4 Neon'],
  );
  const enumOf = (key: string) => catalog.get(key)!.enum;
  const statusListing = (...keys: string[]) => ({
    cascadeModelConfigData: { clientModelConfigs: keys.map((key) => ({ modelOrAlias: { model: enumOf(key) } })) },
  });

  // With no Flash entitled, the cold default is the first offered model in the
  // account's own clientModelConfigs order, not a name or effort heuristic.
  it('defaults to the first offered model in the account order when no Flash is entitled', () => {
    expect(resolveDesktopFlashSelection(DEFAULT_GEMINI_MODEL_KEY, catalog, statusListing('gemini-4-neon', 'gemini-4-hydrogen-medium', 'gemini-4-carbon')))
      .toBe(enumOf('gemini-4-neon'));
    expect(resolveDesktopFlashSelection(DEFAULT_GEMINI_MODEL_KEY, catalog, statusListing('gemini-4-carbon', 'gemini-4-hydrogen-medium')))
      .toBe(enumOf('gemini-4-carbon'));
  });

  it('has no default when entitlement is unknown and no Flash model is listed', () => {
    expect(resolveDesktopFlashSelection(DEFAULT_GEMINI_MODEL_KEY, catalog, null)).toBeUndefined();
  });
});

describe('isOfferedFlashModel', () => {
  it('accepts a generation newer than the floor without a code change', () => {
    // The point of a floor rather than an allowlist: the next generation is
    // offered the moment the server reports it.
    expect(isOfferedFlashModel('Gemini 3.9 Flash (High)')).toBe(true);
    expect(isOfferedFlashModel('Gemini 4.0 Flash')).toBe(true);
    // Compared component-wise, so a two-digit minor sorts after 3.9, not before 3.2.
    expect(isOfferedFlashModel('Gemini 3.10 Flash')).toBe(true);
  });

  it('rejects lookalike products that merely share the prefix', () => {
    // Real labels from the 2.12.2 catalog -- different products, not Flash tiers.
    expect(isOfferedFlashModel('Gemini 3.5 Flash Lite')).toBe(false);
    expect(isOfferedFlashModel('Gemini 3.1 Flash Image')).toBe(false);
    expect(isOfferedFlashModel('Gemini 3.1 Pro (High)')).toBe(false);
  });
});

describe('isOfferedGeminiModel', () => {
  it('accepts current Flash models and top-tier non-Flash Gemini agent models', () => {
    expect(isOfferedGeminiModel('Gemini 3.8 Flash (High)', 'gemini-3.8-flash-high')).toBe(true);
    expect(isOfferedGeminiModel('Gemini 4 Hydrogen (XHigh)', 'gemini-4-hydrogen-xhigh')).toBe(true);
    expect(isOfferedGeminiModel('Gemini 4 Carbon', 'gemini-4-carbon')).toBe(true);
    expect(isOfferedGeminiModel('Gemini 4 Neon (Medium)', 'gemini-4-neon-medium')).toBe(true);
    expect(isOfferedGeminiModel('Gemini 3.1 Pro (High)', 'gemini-3.1-pro-high')).toBe(true);
  });

  it('rejects retired Flash tiers, unlabelled slots, and non-agent Google products', () => {
    expect(isOfferedGeminiModel('Gemini 3.5 Flash (High)', 'gemini-3-flash-agent')).toBe(false);
    expect(isOfferedGeminiModel('Gemini 3.6 Flash (High)', 'gemini-3.6-flash-high')).toBe(false);
    expect(isOfferedGeminiModel('Gemini 3.5 Flash Lite', 'gemini-3.5-flash-lite')).toBe(false);
    expect(isOfferedGeminiModel('Gemini 3.1 Flash Image', 'gemini-3.1-flash-image')).toBe(false);
    expect(isOfferedGeminiModel('Image', 'gemini-3.1-flash-image')).toBe(false);
    expect(isOfferedGeminiModel('Gemini Embedding 001', 'gemini-embedding-001')).toBe(false);
    expect(isOfferedGeminiModel('', 'gemini-4-hydrogen-sonar')).toBe(false);
    expect(isOfferedGeminiModel('Gemini Tab', 'tab_flash_lite_preview')).toBe(false);
  });
});

it('offers a version-independent desktop default when no server is running', async () => {
  const server = new AntigravityServerManager();
  vi.spyOn(server, 'findRunningEndpoint').mockResolvedValue(null);
  const start = vi.spyOn(server, 'ensureRunning');
  expect(await discoverGeminiModels(server)).toEqual([{ key: DEFAULT_GEMINI_MODEL_KEY, displayName: 'Gemini (Desktop default)' }]);
  expect(start).not.toHaveBeenCalled();
});
