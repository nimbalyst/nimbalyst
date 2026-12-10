// @vitest-environment node
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { resolveMarkdownLinkTarget } from '../markdownLinkTarget';

describe('file links in nested Markdown', () => {
  let root: string;
  let document: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'md-link-'));
    await mkdir(join(root, 'recordings'));
    document = join(root, 'recordings', 'README.md');
  });
  afterEach(() => rm(root, { recursive: true }));

  it('chooses the adjacent WAV before its same-name project fallback', async () => {
    const adjacent = join(root, 'recordings', 'Mic-full.wav');
    await writeFile(adjacent, 'adjacent');
    await writeFile(join(root, 'Mic-full.wav'), 'root');
    const target = await resolveMarkdownLinkTarget('Mic-full.wav', document, root);
    expect(normalize(target.path)).toBe(adjacent);
    expect(target.isAudio).toBe(true);
  });

  it('retains root fallback, parent links and Markdown routing', async () => {
    await writeFile(join(root, 'my notes.md'), 'root');
    for (const href of ['my%20notes.md', '../my%20notes.md']) {
      const target = await resolveMarkdownLinkTarget(href, document, root);
      expect(normalize(target.path)).toBe(join(root, 'my notes.md'));
      expect(target.isAudio).toBe(false);
    }
  });

  it('reports the primary missing path and excludes files outside the project', async () => {
    await expect(resolveMarkdownLinkTarget('missing.wav', document, root)).rejects.toThrow('recordings/missing.wav');
    const outside = await mkdtemp(join(tmpdir(), 'md-link-other-'));
    try {
      const file = join(outside, 'audio.wav');
      await writeFile(file, 'other project');
      await expect(resolveMarkdownLinkTarget(file, document, root)).rejects.toThrow('File not found in project');
      await symlink(outside, join(root, 'recordings', 'shortcut'), 'junction');
      await expect(resolveMarkdownLinkTarget('shortcut/audio.wav', document, root)).rejects.toThrow('outside the project');
    } finally {
      await rm(outside, { recursive: true });
    }
  });
});
