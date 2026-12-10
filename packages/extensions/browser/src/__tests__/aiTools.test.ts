// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../browserClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../browserClient')>();
  return {
    ...actual,
    buildPreviewUrl: vi.fn(async () => 'nim-preview://workspace/index.html'),
    createBrowserSession: vi.fn(async (sessionId: string, url: string) => ({
      sessionId,
      url,
      title: '',
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
    })),
  };
});

import { aiTools } from '../aiTools';
import { createBrowserSession } from '../browserClient';

const tool = (name: string) => {
  const t = aiTools.find((x) => x.name === name);
  if (!t) throw new Error(`missing ${name}`);
  return t;
};

describe('browser agent tools open sessions in the calling project', () => {
  beforeEach(() => vi.mocked(createBrowserSession).mockClear());

  it("open_session passes the calling agent's project, whichever project the window shows", async () => {
    await tool('browser.open_session').handler(
      { url: 'https://example.com', headless: true },
      { workspacePath: '/Users/me/project-a' } as never,
    );
    expect(createBrowserSession).toHaveBeenCalledWith(
      expect.any(String),
      'https://example.com',
      expect.objectContaining({ headless: true, workspacePath: '/Users/me/project-a', createdByAgent: true }),
    );
  });

  it("open_local_preview passes the calling agent's project", async () => {
    await tool('browser.open_local_preview').handler(
      { filePath: '/Users/me/project-a/index.html', headless: false },
      { workspacePath: '/Users/me/project-a' } as never,
    );
    expect(createBrowserSession).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ workspacePath: '/Users/me/project-a', createdByAgent: true }),
    );
  });
});
