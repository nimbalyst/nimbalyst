// @vitest-environment node
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentInstaller } from '../AgentInstaller';
import { installAgentPackage } from '../installAgentPackage';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('installAgentPackage', () => {
  function npmTarball(): Buffer {
    fs.mkdirSync(path.join(root, 'src/package'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/package/claude'), 'binary', { mode: 0o755 });
    return execFileSync('tar', ['-cz', '-C', path.join(root, 'src'), 'package']);
  }
  const install = (tarball: Buffer, integrity: string) => installAgentPackage(
    { version: '2.0.0', url: 'https://registry.example/claude.tgz', integrity },
    path.join(root, 'claude-code/2.0.0'),
    { fetch: async () => new Response(new Uint8Array(tarball)), onProgress: () => {} },
  );

  it('unpacks a verified package and removes the previous version', async () => {
    fs.mkdirSync(path.join(root, 'claude-code/1.0.0'), { recursive: true });
    const tarball = npmTarball();
    await install(tarball, `sha512-${createHash('sha512').update(tarball).digest('base64')}`);
    expect(fs.readdirSync(path.join(root, 'claude-code'))).toEqual(['2.0.0']);
    fs.accessSync(path.join(root, 'claude-code/2.0.0/claude'), fs.constants.X_OK);
  });

  it('rejects a package with the wrong checksum and leaves only the previous version', async () => {
    fs.mkdirSync(path.join(root, 'claude-code/1.0.0'), { recursive: true });
    await expect(install(npmTarball(), 'sha512-wrong')).rejects.toThrow(/checksum/);
    expect(fs.readdirSync(path.join(root, 'claude-code'))).toEqual(['1.0.0']);
  });
});

describe('AgentInstaller', () => {
  it('downloads once at a time, reports a failure, and can be retried', async () => {
    let fail!: (error: Error) => void;
    const install = vi.fn(() => new Promise<void>((_, reject) => { fail = reject; }));
    const onInstalled = vi.fn();
    const installer = new AgentInstaller({
      isOnDemand: (id) => id === 'claude-code', install, onInstalled, onChange: () => {}, log: () => {},
    });
    expect(installer.getState('openai-codex')).toBeUndefined();

    const first = installer.install('claude-code');
    await installer.install('claude-code');
    expect(install).toHaveBeenCalledTimes(1);
    fail(new Error('offline'));
    await first;
    expect(installer.getState('claude-code')).toEqual({ phase: 'failed', error: 'offline' });

    install.mockResolvedValueOnce(undefined);
    await installer.install('claude-code');
    expect(onInstalled).toHaveBeenCalledWith('claude-code');
  });
});
