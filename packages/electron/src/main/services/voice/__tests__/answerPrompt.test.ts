import { describe, expect, it, vi, beforeEach } from 'vitest';

// voiceSessionLoader pulls in WindowManager (electron) and the runtime repo;
// MobileSessionControlHandler pulls in the whole AI/electron stack. Stub all
// three so the answer mapping can be tested in node.
const findWindowByWorkspace = vi.fn();
vi.mock('../../../window/WindowManager', () => ({
  findWindowByWorkspace: (...a: any[]) => findWindowByWorkspace(...a),
}));

const list = vi.fn();
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { list: (...a: any[]) => list(...a) },
}));

vi.mock('../voicePromptLiveness', () => ({ sessionHasLivePrompt: () => true }));

const resolveVoicePromptResponse = vi.fn();
vi.mock('../../ai/MobileSessionControlHandler', () => ({
  resolveVoicePromptResponse: (...a: any[]) => resolveVoicePromptResponse(...a),
}));

import { answerSessionPromptForVoice } from '../answerPrompt';

const WS = '/ws';

/** A fake window whose executeJavaScript resolves ai:loadSession by id. */
function makeWindow(sessionsById: Record<string, any>) {
  return {
    isDestroyed: () => false,
    webContents: {
      executeJavaScript: vi.fn(async (code: string) => {
        const match = code.match(/'ai:loadSession',\s*("(?:[^"\\]|\\.)*")/);
        const id = match ? JSON.parse(match[1]) : '';
        return sessionsById[id] ?? null;
      }),
    },
  };
}

function sessionWith(prompt: any) {
  return {
    title: 'Pending session',
    createdAt: Date.now() - 60000,
    messages: [
      { type: 'user_message', text: 'go' },
      { type: 'interactive_prompt', interactivePrompt: prompt },
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  list.mockResolvedValue([]);
});

describe('answerSessionPromptForVoice', () => {
  it('never interprets a negated or qualified approval as yes', async () => {
    findWindowByWorkspace.mockReturnValue(makeWindow({ s1: sessionWith({ promptType: 'permission_request', status: 'pending', requestId: 'p', toolName: 'Bash' }) }));
    for (const answer of ["don't approve", "yes, but don't run it", 'not yet', 'yes if the tests pass']) {
      resolveVoicePromptResponse.mockClear();
      await answerSessionPromptForVoice(WS, 's1', answer);
      expect(resolveVoicePromptResponse.mock.calls.some(([, payload]) => payload.response.decision === 'allow')).toBe(false);
    }
  });
  it('maps a spoken answer to the matching option of a pending question', async () => {
    findWindowByWorkspace.mockReturnValue(
      makeWindow({
        's1': sessionWith({
          promptType: 'ask_user_question',
          status: 'pending',
          requestId: 'req-1',
          questions: [
            { question: 'Default theme?', header: 'Theme', options: [{ label: 'Dark' }, { label: 'Light' }] },
          ],
        }),
      }),
    );

    const out = await answerSessionPromptForVoice(WS, 's1', 'use dark mode');

    expect(out.success).toBe(true);
    expect(resolveVoicePromptResponse).toHaveBeenCalledTimes(1);
    const [sessionId, payload] = resolveVoicePromptResponse.mock.calls[0];
    expect(sessionId).toBe('s1');
    expect(payload).toEqual({
      promptType: 'ask_user_question',
      promptId: 'req-1',
      response: { answers: { 'Default theme?': 'Dark' } },
    });
  });

  it('interprets yes/no for a pending permission request', async () => {
    findWindowByWorkspace.mockReturnValue(
      makeWindow({
        's1': sessionWith({
          promptType: 'permission_request',
          status: 'pending',
          requestId: 'req-2',
          toolName: 'Bash',
          rawCommand: 'npm test',
        }),
      }),
    );

    const out = await answerSessionPromptForVoice(WS, 's1', 'yes go ahead');

    expect(out.success).toBe(true);
    const [, payload] = resolveVoicePromptResponse.mock.calls[0];
    expect(payload).toEqual({
      promptType: 'tool_permission',
      promptId: 'req-2',
      response: { decision: 'allow', scope: 'once' },
    });
  });

  it('refuses multi-question prompts (a single spoken answer is ambiguous)', async () => {
    findWindowByWorkspace.mockReturnValue(
      makeWindow({
        's1': sessionWith({
          promptType: 'ask_user_question',
          status: 'pending',
          requestId: 'req-3',
          questions: [
            { question: 'Theme?', header: 'Theme', options: [{ label: 'Dark' }] },
            { question: 'Language?', header: 'Lang', options: [{ label: 'TS' }] },
          ],
        }),
      }),
    );

    const out = await answerSessionPromptForVoice(WS, 's1', 'dark');

    expect(out.success).toBe(false);
    expect(out.error).toMatch(/multiple questions/i);
    expect(resolveVoicePromptResponse).not.toHaveBeenCalled();
  });

  it('approves a commit proposal recorded as a tool call with exactly its files and message', async () => {
    const proposal = (status: string) => ({
      title: 'Commit',
      messages: [{
        type: 'tool_call',
        toolCall: {
          toolName: 'mcp__nimbalyst__developer_git_commit_proposal', providerToolCallId: 'toolu_c', status,
          arguments: { commitMessage: 'fix: voice', filesToStage: [{ path: 'a.ts', status: 'modified' }, 'b.ts'] },
        },
      }],
    });
    findWindowByWorkspace.mockReturnValue(makeWindow({ s1: proposal('running') }));
    expect((await answerSessionPromptForVoice(WS, 's1', 'approve')).success).toBe(true);
    expect(resolveVoicePromptResponse).toHaveBeenCalledWith('s1', {
      promptType: 'git_commit',
      promptId: 'toolu_c',
      response: { action: 'committed', files: ['a.ts', 'b.ts'], message: 'fix: voice' },
    });
    resolveVoicePromptResponse.mockClear();
    findWindowByWorkspace.mockReturnValue(makeWindow({ s1: proposal('completed') }));
    expect((await answerSessionPromptForVoice(WS, 's1', 'approve')).success).toBe(false);
    expect(resolveVoicePromptResponse).not.toHaveBeenCalled();
  });

  // #1756: voice never names the target branch, so it must not approve a commit into another worktree.
  it('refuses to approve a commit into another worktree and leaves it open, but can still cancel it', async () => {
    findWindowByWorkspace.mockReturnValue(makeWindow({ s1: { title: 'Commit', messages: [{
      type: 'tool_call',
      toolCall: {
        toolName: 'mcp__nimbalyst__developer_git_commit_proposal', providerToolCallId: 'toolu_w', status: 'running',
        arguments: { commitMessage: 'fix: w', filesToStage: ['a.ts'], targetWorktree: { path: '/repo_wt/feature', branch: 'feature' } },
      },
    }] } }));
    const out = await answerSessionPromptForVoice(WS, 's1', 'approve');
    expect(out).toMatchObject({ success: false, error: expect.stringMatching(/commit card on desktop/) });
    expect(resolveVoicePromptResponse).not.toHaveBeenCalled();
    expect((await answerSessionPromptForVoice(WS, 's1', 'no')).success).toBe(true);
    expect(resolveVoicePromptResponse).toHaveBeenCalledWith('s1', expect.objectContaining({ response: { action: 'cancelled' } }));
  });

  it('reports when there is no pending prompt to answer', async () => {
    findWindowByWorkspace.mockReturnValue(
      makeWindow({
        's1': sessionWith({
          promptType: 'ask_user_question',
          status: 'resolved',
          requestId: 'req-4',
          questions: [{ question: 'Theme?', header: 'Theme' }],
        }),
      }),
    );

    const out = await answerSessionPromptForVoice(WS, 's1', 'dark');

    expect(out.success).toBe(false);
    expect(out.error).toMatch(/not waiting/i);
    expect(resolveVoicePromptResponse).not.toHaveBeenCalled();
  });
});
