import * as path from 'path';
import { describe, expect, it } from 'vitest';

import {
  BROWSER_TRANSCRIPT_IMAGE_DIRNAME,
  browserJarForCreate,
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
