import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';

import {
  BROWSER_TRANSCRIPT_IMAGE_DIRNAME,
  browserJarForCreate,
  createUnlessClosed,
  PendingBrowserCreates,
  getBrowserTranscriptImageDir,
} from '../BrowserSessionHandlers';
import { resolveBrowserPartitionName } from '../../services/BrowserSessionService';

describe('getBrowserTranscriptImageDir', () => {
  it('stores transcript screenshots under a durable .nimbalyst subdirectory', () => {
    const workspacePath = path.join('/tmp', 'workspace');

    expect(getBrowserTranscriptImageDir(workspacePath)).toBe(
      path.join(workspacePath, '.nimbalyst', BROWSER_TRANSCRIPT_IMAGE_DIRNAME),
    );
  });

  it('normalizes the workspace path before joining the transcript image directory', () => {
    const workspacePath = path.join('/tmp', 'workspace', '..', 'workspace', '.');

    expect(getBrowserTranscriptImageDir(workspacePath)).toBe(
      path.join('/tmp', 'workspace', '.nimbalyst', BROWSER_TRANSCRIPT_IMAGE_DIRNAME),
    );
  });
});

describe('browserJarForCreate', () => {
  // One window holds projects A and B; B is the active project on screen.
  const A = '/Users/me/project-a';
  const B = '/Users/me/project-b';
  const jar = (req: { partition?: string; workspacePath?: string }): string =>
    resolveBrowserPartitionName(req.partition, req.workspacePath);

  it("gives a headless session opened by A's agent A's jar, not the active project's", () => {
    const req = browserJarForCreate({ headless: true, workspacePath: A }, B);
    expect(jar(req)).toBe(resolveBrowserPartitionName(undefined, A));
    expect(jar(req)).not.toBe(resolveBrowserPartitionName(undefined, B));
  });

  it('gives an agent session with no known project the in-memory partition, never the active project', () => {
    expect(jar(browserJarForCreate({ headless: true }, B))).toBe('browser-preview');
    expect(jar(browserJarForCreate({ agentOwned: true }, B))).toBe('browser-preview');
    // An agent tool that asked for a non-headless session is still an agent's.
    expect(jar(browserJarForCreate({ createdByAgent: true }, B))).toBe('browser-preview');
  });

  it("ignores an agent's explicit partition, so it cannot name another project's jar", () => {
    const bJar = resolveBrowserPartitionName(undefined, B);
    const req = browserJarForCreate({ headless: true, workspacePath: A, partition: bJar }, B);
    expect(jar(req)).toBe(resolveBrowserPartitionName(undefined, A));
  });

  it('keeps a user tab in the project it was opened in, falling back to the window project', () => {
    expect(jar(browserJarForCreate({ workspacePath: A }, B))).toBe(resolveBrowserPartitionName(undefined, A));
    expect(jar(browserJarForCreate({}, B))).toBe(resolveBrowserPartitionName(undefined, B));
    expect(jar(browserJarForCreate({ partition: 'persist:custom' }, B))).toBe('persist:custom');
  });
});

describe('createUnlessClosed', () => {
  it('does not open a page when its tab was closed while project resolution was pending', async () => {
    const pending = new PendingBrowserCreates();
    let release!: (p: string) => void;
    const resolving = new Promise<string>((r) => (release = r));
    const create = vi.fn(() => ({ ok: true }));

    const result = createUnlessClosed(pending, 'browser-virtual:agent-1', () => resolving, create);
    // The tab closes (browser-session:destroy) before resolution finishes.
    expect(pending.cancel('browser-virtual:agent-1')).toBe(true);
    release('/Users/me/project-a');

    await expect(result).resolves.toEqual({ closed: true });
    expect(create).not.toHaveBeenCalled();
    expect(pending.cancel('browser-virtual:agent-1')).toBe(false);
  });

  it('creates normally when nothing closed it, and a later close does not reach a finished create', async () => {
    const pending = new PendingBrowserCreates();
    const create = vi.fn((project: string) => ({ project }));
    await expect(
      createUnlessClosed(pending, 'browser-virtual:agent-2', async () => '/p', create),
    ).resolves.toEqual({ closed: false, value: { project: '/p' } });
    expect(pending.cancel('browser-virtual:agent-2')).toBe(false);
  });
});
