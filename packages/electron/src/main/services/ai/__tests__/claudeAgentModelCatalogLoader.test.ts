// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../utils/logger', () => ({
  logger: { ai: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
}));
vi.mock('@nimbalyst/runtime/electron/claudeCodeEnvironment', () => ({ setupClaudeCodeEnvironment: vi.fn() }));
vi.mock('../claudeExecutable', () => ({ resolveClaudeExecutableForProvider: vi.fn() }));
vi.mock('../modelEnablementFilter', () => ({ resolveProviderEnabled: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));

import {
  onClaudeAgentModelCatalogChanged,
  refreshClaudeAgentModelCatalog,
  resetClaudeAgentModelCatalogLoader,
} from '../claudeAgentModelCatalogLoader';
import {
  getClaudeAgentModelCatalog,
  resetClaudeAgentModelCatalog,
  type ClaudeCatalogProvider,
} from '@nimbalyst/runtime/ai/claudeAgentModelCatalog';

const opus = (version: string) => ({ value: 'opus', resolvedModel: `claude-opus-${version.replace('.', '-')}`, displayName: 'Opus' });
const label = (provider: ClaudeCatalogProvider) => getClaudeAgentModelCatalog(provider)?.[0].label;

/** Two installs whose Opus version is also what identifies the binary. */
function installs() {
  const versions: Record<string, string> = { '/bundled/claude': '5.5', '/home/me/claude': '5.6' };
  return {
    versions,
    resolveExecutable: (provider: ClaudeCatalogProvider) => provider === 'claude-code' ? '/bundled/claude' : '/home/me/claude',
    identify: (executable: string) => versions[executable],
    listModels: vi.fn(async (executable: string) => [opus(versions[executable])]),
  };
}

afterEach(() => {
  resetClaudeAgentModelCatalogLoader();
  resetClaudeAgentModelCatalog();
});

describe('refreshClaudeAgentModelCatalog', () => {
  it("gives each agent its own binary's list", async () => {
    const deps = installs();
    await Promise.all([
      refreshClaudeAgentModelCatalog('claude-code', deps),
      refreshClaudeAgentModelCatalog('claude-code-cli', deps),
    ]);
    expect(label('claude-code')).toBe('Opus 5.5');
    expect(label('claude-code-cli')).toBe('Opus 5.6');
  });

  it('reads again only when the binary changes, and announces which agent changed', async () => {
    const deps = installs();
    const changed = vi.fn();
    onClaudeAgentModelCatalogChanged(changed);

    expect(await refreshClaudeAgentModelCatalog('claude-code-cli', deps)).toBe(true);
    expect(await refreshClaudeAgentModelCatalog('claude-code-cli', deps)).toBe(false);
    expect(deps.listModels).toHaveBeenCalledTimes(1);

    deps.versions['/home/me/claude'] = '5.7';
    expect(await refreshClaudeAgentModelCatalog('claude-code-cli', deps)).toBe(true);
    expect(label('claude-code-cli')).toBe('Opus 5.7');
    expect(changed.mock.calls).toEqual([['claude-code-cli'], ['claude-code-cli']]);
  });

  it('shares one read between concurrent callers', async () => {
    const deps = installs();
    await Promise.all([refreshClaudeAgentModelCatalog('claude-code', deps), refreshClaudeAgentModelCatalog('claude-code', deps)]);
    expect(deps.listModels).toHaveBeenCalledTimes(1);
  });

  it('keeps the current list when a read fails, and tries again on the next call', async () => {
    const deps = installs();
    await refreshClaudeAgentModelCatalog('claude-code', deps);
    deps.versions['/bundled/claude'] = '5.6';
    deps.listModels.mockRejectedValueOnce(new Error('signed out'));

    expect(await refreshClaudeAgentModelCatalog('claude-code', deps)).toBe(false);
    expect(label('claude-code')).toBe('Opus 5.5');
    expect(await refreshClaudeAgentModelCatalog('claude-code', deps)).toBe(true);
    expect(label('claude-code')).toBe('Opus 5.6');
  });
});
