// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { parseOpenFileDeepLink, resolveOpenFileDeepLinkTarget } from '../openFileLinks';

describe('open-file deep links', () => {
  it('parses the host form with an absolute path', () => {
    expect(
      parseOpenFileDeepLink('nimbalyst://open?path=%2FUsers%2Fme%2Fnotes%2Fplan.md'),
    ).toEqual({ path: '/Users/me/notes/plan.md' });
  });

  it('parses the empty-host form and preserves spaces and unicode', () => {
    expect(
      parseOpenFileDeepLink(
        'nimbalyst:///open?path=' +
          encodeURIComponent('/Users/me/Мои заметки/план недели.md'),
      ),
    ).toEqual({ path: '/Users/me/Мои заметки/план недели.md' });
  });

  it('accepts a positive integer line and ignores a workspace parameter', () => {
    // The workspace is decided from the file's real path, never from the link.
    expect(
      parseOpenFileDeepLink(
        'nimbalyst://open?path=%2Fws%2Fsrc%2Fmain.ts&line=42&workspace=%2Fws',
      ),
    ).toEqual({ path: '/ws/src/main.ts', line: 42 });
  });

  it('rejects invalid line values outright instead of degrading', () => {
    for (const line of ['0', '-1', 'abc', '1.5', '']) {
      expect(
        parseOpenFileDeepLink(`nimbalyst://open?path=%2Fws%2Fa.md&line=${line}`),
      ).toBeNull();
    }
  });

  it('requires an absolute, NUL-free path', () => {
    expect(parseOpenFileDeepLink('nimbalyst://open')).toBeNull();
    expect(parseOpenFileDeepLink('nimbalyst://open?path=relative%2Fa.md')).toBeNull();
    expect(parseOpenFileDeepLink('nimbalyst://open?path=%2Fws%2Fa%00.md')).toBeNull();
  });

  it('rejects foreign protocols, other hosts, extra segments, and fragments', () => {
    expect(parseOpenFileDeepLink('https://open?path=%2Fws%2Fa.md')).toBeNull();
    expect(parseOpenFileDeepLink('nimbalyst://opened?path=%2Fws%2Fa.md')).toBeNull();
    expect(parseOpenFileDeepLink('nimbalyst://open/extra?path=%2Fws%2Fa.md')).toBeNull();
    expect(parseOpenFileDeepLink('nimbalyst://open?path=%2Fws%2Fa.md#frag')).toBeNull();
    expect(parseOpenFileDeepLink('not a url')).toBeNull();
  });
});

describe('open-file deep link gate', () => {
  let root: string;
  let workspace: string;
  let outside: string;
  const deps = (recentWorkspaces: string[], platform: NodeJS.Platform = 'darwin') => ({
    platform,
    recentWorkspaces,
    realpath: vi.fn((p: string) => realpathSync(p)),
    isFile: (p: string) => statSync(p).isFile(),
  });

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nim-open-link-')));
    workspace = path.join(root, 'ws');
    outside = path.join(root, 'outside');
    mkdirSync(path.join(workspace, 'docs'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(path.join(workspace, 'docs', 'plan.md'), '# plan');
    writeFileSync(path.join(outside, 'secret.md'), 'secret');
    symlinkSync(path.join(outside, 'secret.md'), path.join(workspace, 'escape.md'));
    symlinkSync(workspace, path.join(root, 'ws-link'));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('admits a regular file inside a recent workspace', () => {
    expect(resolveOpenFileDeepLinkTarget(path.join(workspace, 'docs', 'plan.md'), deps([workspace]))).toEqual({
      ok: true, filePath: path.join(workspace, 'docs', 'plan.md'), workspacePath: workspace,
    });
  });

  it('admits a file through a symlinked recent workspace and reports it under the recorded workspace path', () => {
    const linked = path.join(root, 'ws-link');
    expect(resolveOpenFileDeepLinkTarget(path.join(linked, 'docs', 'plan.md'), deps([linked]))).toEqual({
      ok: true, filePath: path.join(linked, 'docs', 'plan.md'), workspacePath: linked,
    });
  });

  it('rejects a path outside every recent workspace without touching the filesystem', () => {
    const d = deps([workspace]);
    expect(resolveOpenFileDeepLinkTarget(path.join(outside, 'secret.md'), d)).toEqual({ ok: false, reason: 'outside-workspace' });
    expect(resolveOpenFileDeepLinkTarget('/net/attacker.example/share/x.md', d)).toEqual({ ok: false, reason: 'outside-workspace' });
    expect(resolveOpenFileDeepLinkTarget(path.join(outside, 'secret.md'), deps([]))).toEqual({ ok: false, reason: 'outside-workspace' });
    expect(d.realpath).not.toHaveBeenCalled();
  });

  it('rejects traversal out of a workspace before touching the filesystem', () => {
    const d = deps([workspace]);
    expect(resolveOpenFileDeepLinkTarget(`${workspace}/../outside/secret.md`, d)).toEqual({ ok: false, reason: 'outside-workspace' });
    expect(resolveOpenFileDeepLinkTarget(`${workspace}-other/x.md`, d)).toEqual({ ok: false, reason: 'outside-workspace' });
    expect(d.realpath).not.toHaveBeenCalled();
  });

  it('rejects a symlink inside the workspace that points outside it', () => {
    expect(resolveOpenFileDeepLinkTarget(path.join(workspace, 'escape.md'), deps([workspace]))).toEqual({ ok: false, reason: 'outside-workspace' });
  });

  it('rejects a missing file and a directory', () => {
    expect(resolveOpenFileDeepLinkTarget(path.join(workspace, 'nope.md'), deps([workspace]))).toEqual({ ok: false, reason: 'missing' });
    expect(resolveOpenFileDeepLinkTarget(path.join(workspace, 'docs'), deps([workspace]))).toEqual({ ok: false, reason: 'not-a-file' });
  });

  // A UNC path makes Windows contact the named host (SMB, NTLM) as soon as
  // anything stats it, and device paths reach the filesystem the same way.
  it('rejects UNC and device paths before any filesystem call, even inside a UNC workspace', () => {
    for (const unsafe of [
      '\\\\attacker.example\\share\\x.md',
      '//attacker.example/share/x.md',
      '\\\\?\\C:\\ws\\x.md',
      '\\\\.\\C:\\ws\\x.md',
      '\\\\?\\UNC\\attacker.example\\share\\x.md',
    ]) {
      const d = deps(['C:\\ws', '\\\\attacker.example\\share'], 'win32');
      expect(resolveOpenFileDeepLinkTarget(unsafe, d)).toEqual({ ok: false, reason: 'device-path' });
      expect(d.realpath).not.toHaveBeenCalled();
    }
    const posix = deps(['//attacker.example/share']);
    expect(resolveOpenFileDeepLinkTarget('//attacker.example/share/x.md', posix)).toEqual({ ok: false, reason: 'device-path' });
    expect(posix.realpath).not.toHaveBeenCalled();
  });
});
