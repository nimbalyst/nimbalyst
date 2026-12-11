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

  it('admits names that merely begin with two dots', () => {
    writeFileSync(path.join(workspace, '..draft.md'), '# draft');
    mkdirSync(path.join(workspace, '..notes'));
    writeFileSync(path.join(workspace, '..notes', 'a.md'), '# a');
    for (const rel of ['..draft.md', path.join('..notes', 'a.md')]) {
      expect(resolveOpenFileDeepLinkTarget(path.join(workspace, rel), deps([workspace]))).toEqual({
        ok: true, filePath: path.join(workspace, rel), workspacePath: workspace,
      });
    }
  });

  // macOS volumes are case-insensitive by default, so a link may spell a path
  // in a different case than the recorded workspace. The real-path check then
  // decides, on the case the disk reports.
  describe('letter case', () => {
    const onDisk = new Map([
      ['/users/a/project', '/Users/a/Project'],
      ['/users/a/project/docs/plan.md', '/Users/a/Project/docs/plan.md'],
    ]);
    const fake = (platform: NodeJS.Platform, caseInsensitiveVolume: boolean) => ({
      platform,
      recentWorkspaces: ['/Users/a/Project'],
      realpath: vi.fn((p: string) => {
        const hit = caseInsensitiveVolume ? onDisk.get(p.toLowerCase()) : [...onDisk.values()].find((v) => v === p);
        if (!hit) throw new Error('ENOENT');
        return hit;
      }),
      isFile: () => true,
    });

    it('admits a differently cased path on macOS and reports it in the case on disk', () => {
      expect(resolveOpenFileDeepLinkTarget('/users/a/project/Docs/PLAN.md', fake('darwin', true))).toEqual({
        ok: true, filePath: '/Users/a/Project/docs/plan.md', workspacePath: '/Users/a/Project',
      });
    });

    it('reports a differently cased path as missing on a case-sensitive macOS volume', () => {
      expect(resolveOpenFileDeepLinkTarget('/users/a/project/docs/plan.md', fake('darwin', false))).toEqual({ ok: false, reason: 'missing' });
    });

    it('keeps the comparison case-sensitive on Linux, without touching the filesystem', () => {
      const d = fake('linux', false);
      expect(resolveOpenFileDeepLinkTarget('/users/a/project/docs/plan.md', d)).toEqual({ ok: false, reason: 'outside-workspace' });
      expect(d.realpath).not.toHaveBeenCalled();
    });

    // The same resolver main passes on macOS, against the real disk.
    it.runIf(process.platform === 'darwin')('admits a differently cased real path through the native resolver', () => {
      const shouted = path.join(workspace, 'DOCS', 'PLAN.MD');
      let caseInsensitiveVolume = true;
      try { statSync(shouted); } catch { caseInsensitiveVolume = false; }
      const result = resolveOpenFileDeepLinkTarget(shouted, {
        platform: 'darwin',
        recentWorkspaces: [workspace],
        realpath: (p) => realpathSync.native(p),
        isFile: (p) => statSync(p).isFile(),
      });
      expect(result).toEqual(caseInsensitiveVolume
        ? { ok: true, filePath: path.join(workspace, 'docs', 'plan.md'), workspacePath: workspace }
        : { ok: false, reason: 'missing' });
    });

    it('still refuses a sibling folder whose name differs by more than case', () => {
      const d = fake('darwin', true);
      expect(resolveOpenFileDeepLinkTarget('/users/a/project-other/x.md', d)).toEqual({ ok: false, reason: 'outside-workspace' });
      expect(d.realpath).not.toHaveBeenCalled();
    });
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
