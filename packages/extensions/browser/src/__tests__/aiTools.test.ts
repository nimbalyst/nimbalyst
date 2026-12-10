// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { aiTools } from '../aiTools';

const tool = (name: string) => {
  const t = aiTools.find((x) => x.name === name);
  if (!t) throw new Error(`missing ${name}`);
  return t;
};

// Every IPC call the tools make lands here, standing in for main.
const invoke = vi.fn(async (_channel: string, payload: { sessionId?: string; url?: string }) => ({
  success: true,
  state: { sessionId: payload?.sessionId ?? '', url: payload?.url ?? '', title: '', isLoading: false, canGoBack: false, canGoForward: false },
  url: 'nim-preview://workspace/index.html',
  sessionIds: [],
  info: {},
  result: 1,
  path: '/work/.nimbalyst/transcript-images/x.png',
}));

beforeEach(() => {
  invoke.mockClear();
  (globalThis as any).window = { electronAPI: { invoke, on: () => () => {} } };
});

const payloadsOf = (channel: string) =>
  invoke.mock.calls.filter(([ch]) => ch === channel).map(([, payload]) => payload as Record<string, unknown>);

describe('browser agent tools open sessions in the calling project', () => {
  it("open_session passes the calling agent's project, whichever project the window shows", async () => {
    await tool('browser.open_session').handler(
      { url: 'https://example.com', headless: true },
      { workspacePath: '/Users/me/project-a' } as never,
    );
    expect(payloadsOf('browser-session:create')[0]).toEqual(
      expect.objectContaining({ url: 'https://example.com', headless: true, workspacePath: '/Users/me/project-a', createdByAgent: true }),
    );
  });

  it("open_local_preview passes the calling agent's project", async () => {
    await tool('browser.open_local_preview').handler(
      { filePath: '/Users/me/project-a/index.html', headless: false },
      { workspacePath: '/Users/me/project-a' } as never,
    );
    expect(payloadsOf('browser-session:create')[0]).toEqual(
      expect.objectContaining({ workspacePath: '/Users/me/project-a', createdByAgent: true }),
    );
  });
});

describe("every browser tool names the calling agent's project on each session call (#1728)", () => {
  // Main refuses an agent-made call on a session the named project does not
  // own; a call without the marker would be taken for the user's own action.
  const params = { sessionId: 'browser:/work/b/login.browser.json:uuid', url: 'https://example.com', filePath: '/work/index.html', text: 't', script: '1' };
  const sessionChannels = () => invoke.mock.calls.filter(([ch]) => ch !== 'browser-session:build-preview-url');

  for (const [label, context, caller] of [
    ['with a project', { workspacePath: '/work' }, { workspacePath: '/work' }],
    ['with no established project', {}, {}],
  ] as const) {
    it(`marks every session call ${label}`, async () => {
      for (const t of aiTools) {
        // The editor's session stands in for a document target with no sessionId.
        const editorAPI = { getSessionId: () => 'browser:/work/b/login.browser.json:uuid' };
        await t.handler({ ...params }, { ...context, editorAPI } as never);
        await t.handler({ ...params, sessionId: undefined }, { ...context, editorAPI } as never);
      }
      const calls = sessionChannels();
      expect(calls.length).toBeGreaterThan(aiTools.length);
      for (const [channel, payload] of calls) {
        expect((payload as { agentCaller?: unknown }).agentCaller, channel).toEqual(caller);
      }
    });
  }

  it('reports a refusal from main instead of success', async () => {
    invoke.mockResolvedValueOnce({ success: false, error: 'No browser session: x' } as never);
    const res = await tool('browser.reload').handler({ sessionId: 'x' }, { workspacePath: '/work' } as never);
    expect(res).toEqual({ success: false, error: 'No browser session: x' });
  });
});
