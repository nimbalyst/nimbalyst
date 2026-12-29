// @vitest-environment node
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { listAgyModels, resolveAgyBinaryPath, type AgyExecFile } from '../agyModels';

describe('listAgyModels', () => {
  it('coalesces concurrent calls for the same command into a single subprocess', async () => {
    let resolveExec!: (value: { stdout: string }) => void;
    const exec = vi.fn<AgyExecFile>(() => new Promise((resolve) => {
      resolveExec = resolve;
    }));

    const first = listAgyModels('/usr/local/bin/agy', {}, exec);
    const second = listAgyModels('/usr/local/bin/agy', {}, exec);
    const third = listAgyModels('/usr/local/bin/agy', {}, exec);

    expect(exec).toHaveBeenCalledTimes(1);

    resolveExec({
      stdout: [
        'gemini-4-neon-low\tGemini 4 Neon (Low)',
        'gemini-4-neon-high\tGemini 4 Neon (High)',
      ].join('\n'),
    });

    const [r1, r2, r3] = await Promise.all([first, second, third]);
    expect(r1).toEqual(r2);
    expect(r2).toEqual(r3);
    expect(r1.map(m => m.id)).toEqual([
      'antigravity-gemini-agent:agy/default',
      'antigravity-gemini-agent:agy/gemini-4-neon',
    ]);
  });

  it('does not reuse an in-flight catalog from another CLI profile', async () => {
    const exec = vi.fn<AgyExecFile>(async (_command, _args, { env }) => ({
      stdout: `gemini-${env.USERPROFILE}\tFixture\n`,
    }));
    const [a, b] = await Promise.all([
      listAgyModels('agy', { USERPROFILE: 'first' }, exec),
      listAgyModels('agy', { USERPROFILE: 'second' }, exec),
    ]);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(a[1].id).toBe('antigravity-gemini-agent:agy/gemini-first');
    expect(b[1].id).toBe('antigravity-gemini-agent:agy/gemini-second');
  });

  it('starts a fresh subprocess after the previous in-flight call settles', async () => {
    const exec = vi.fn<AgyExecFile>()
      .mockRejectedValueOnce(new Error('not signed in'))
      .mockResolvedValueOnce({ stdout: 'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)\n' });

    const failed = await listAgyModels('/opt/bin/agy', {}, exec);
    expect(failed.map(m => m.id)).toEqual(['antigravity-gemini-agent:agy/default']);

    const recovered = await listAgyModels('/opt/bin/agy', {}, exec);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(recovered.map(m => m.id)).toEqual([
      'antigravity-gemini-agent:agy/default',
      'antigravity-gemini-agent:agy/gemini-4-carbon-medium',
    ]);
  });
});

describe('resolveAgyBinaryPath', () => {
  const homeDir = '/Users/dev';
  const editorShim = path.join(homeDir, '.antigravity/antigravity/bin', 'agy');
  const editorLauncher = '/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity';
  const resolve = (links: Record<string, string>, enhancedPath: string) => resolveAgyBinaryPath({
    platform: 'darwin',
    env: {},
    homeDir,
    enhancedPath,
    fileExists: candidate => candidate in links,
    realPath: candidate => links[candidate],
  });

  it('does not return the Antigravity editor launcher when the agent CLI is not installed', () => {
    expect(resolve({ [editorShim]: editorLauncher }, path.dirname(editorShim))).toBeNull();
  });

  it('skips an editor launcher linked from a standard location and finds the agent CLI later on PATH', () => {
    const linkedLauncher = '/usr/local/bin/agy';
    const agentCli = path.join('/opt/tools/bin', 'agy');
    expect(resolve(
      { [linkedLauncher]: editorLauncher, [editorShim]: editorLauncher, [agentCli]: agentCli },
      `${path.dirname(editorShim)}:/opt/tools/bin`,
    )).toBe(agentCli);
  });

  it('keeps a candidate whose real path cannot be read', () => {
    const agentCli = path.join(homeDir, '.local/bin', 'agy');
    expect(resolveAgyBinaryPath({
      platform: 'darwin',
      env: {},
      homeDir,
      enhancedPath: '',
      fileExists: candidate => candidate === agentCli,
      realPath: () => { throw new Error('EACCES'); },
    })).toBe(agentCli);
  });
});
