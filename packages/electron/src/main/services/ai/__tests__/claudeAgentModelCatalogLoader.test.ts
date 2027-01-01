// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../utils/logger', () => ({
  logger: { ai: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
}));
vi.mock('@nimbalyst/runtime/electron/claudeCodeEnvironment', () => ({
  setupClaudeCodeEnvironment: vi.fn(),
  resolveClaudeCodeExecutablePath: vi.fn(),
}));
vi.mock('../../SettingsService', () => ({ getSettingsService: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));

import {
  onClaudeAgentModelCatalogChanged,
  refreshClaudeAgentModelCatalog,
  resetClaudeAgentModelCatalogLoader,
} from '../claudeAgentModelCatalogLoader';
import {
  getClaudeAgentModelCatalog,
  resetClaudeAgentModelCatalog,
} from '@nimbalyst/runtime/ai/claudeAgentModelCatalog';

const opus = (version: string) => ({ value: 'opus', resolvedModel: `claude-opus-${version.replace('.', '-')}`, displayName: `Opus ${version}` });

afterEach(() => {
  resetClaudeAgentModelCatalogLoader();
  resetClaudeAgentModelCatalog();
});

describe('refreshClaudeAgentModelCatalog', () => {
  it('loads the SDK list, announces a change once, and re-reads only when forced or stale', async () => {
    let now = 1_000;
    let answer = [opus('5.5')];
    const listModels = vi.fn(async () => answer);
    const deps = { listModels, now: () => now };
    const changed = vi.fn();
    onClaudeAgentModelCatalogChanged(changed);

    expect(await refreshClaudeAgentModelCatalog({}, deps)).toBe(true);
    expect(getClaudeAgentModelCatalog()?.[0].label).toBe('Opus 5.5');

    // Within the hour: cached, no SDK read.
    answer = [opus('5.6')];
    expect(await refreshClaudeAgentModelCatalog({}, deps)).toBe(false);
    expect(listModels).toHaveBeenCalledTimes(1);

    // Settings forces a read and picks up the new release.
    expect(await refreshClaudeAgentModelCatalog({ force: true }, deps)).toBe(true);
    expect(getClaudeAgentModelCatalog()?.[0].label).toBe('Opus 5.6');

    // Same answer after the hour: read again, but no change to announce.
    now += 60 * 60 * 1000;
    expect(await refreshClaudeAgentModelCatalog({}, deps)).toBe(false);
    expect(listModels).toHaveBeenCalledTimes(3);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('shares one SDK read between concurrent callers', async () => {
    const listModels = vi.fn(async () => [opus('5.6')]);
    const deps = { listModels, now: () => 0 };
    const [a, b] = await Promise.all([
      refreshClaudeAgentModelCatalog({ force: true }, deps),
      refreshClaudeAgentModelCatalog({ force: true }, deps),
    ]);
    expect([a, b]).toEqual([true, true]);
    expect(listModels).toHaveBeenCalledTimes(1);
  });

  it('keeps the current list when the SDK cannot answer', async () => {
    await refreshClaudeAgentModelCatalog({}, { listModels: async () => [opus('5.5')], now: () => 0 });
    const result = await refreshClaudeAgentModelCatalog({ force: true }, {
      listModels: async () => { throw new Error('signed out'); },
      now: () => 0,
    });
    expect(result).toBe(false);
    expect(getClaudeAgentModelCatalog()?.[0].label).toBe('Opus 5.5');
  });
});
