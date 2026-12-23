import { describe, it, expect, vi } from 'vitest';
import { flushNextClaudeCliQueuedPrompt, type FlushQueuedPrompt } from '../claudeCliQueueFlush';
import { beginSessionStop } from '../sessionStopGeneration';
import { QUEUED_PROMPT_STOPPED_MESSAGE } from '../../PGLiteQueuedPromptsStore';

function harness(pending: FlushQueuedPrompt[]) {
  const claim = vi.fn(async (id: string) => pending.find((p) => p.id === id) ?? null);
  const complete = vi.fn(async () => undefined);
  const fail = vi.fn(async () => undefined);
  const submit = vi.fn(async () => ({ submitted: true }));
  const notifyClaimed = vi.fn();
  const deps = {
    listPending: vi.fn(async () => pending),
    claim,
    complete,
    fail,
    submit,
    notifyClaimed,
  };
  return { deps, claim, complete, fail, submit, notifyClaimed };
}

describe('flushNextClaudeCliQueuedPrompt', () => {
  it('claims + submits the oldest pending prompt and marks it completed', async () => {
    const h = harness([
      { id: 'q1', prompt: 'first', attachments: [{ filepath: '/tmp/a.png' }] },
      { id: 'q2', prompt: 'second' },
    ]);
    const result = await flushNextClaudeCliQueuedPrompt({ sessionId: 's1', workspacePath: '/w' }, h.deps);
    expect(result).toBe(true);
    expect(h.claim).toHaveBeenCalledWith('q1');
    expect(h.submit).toHaveBeenCalledWith({
      sessionId: 's1',
      workspacePath: '/w',
      prompt: 'first',
      attachments: [{ filepath: '/tmp/a.png' }],
      beforeFirstByte: expect.any(Function),
    });
    expect(h.complete).toHaveBeenCalledWith('q1');
    expect(h.fail).not.toHaveBeenCalled();
  });

  // The CLI types into a terminal, where an unlabeled agent message is
  // indistinguishable from the user typing it.
  it('labels a prompt from another session, and leaves the user\'s own and slash commands alone', async () => {
    const fromAgent = { promptProvenance: { actor: 'agent', origin: 'session-orchestration', originSessionId: 'sender-1' } } as const;
    const typed = async (row: FlushQueuedPrompt) => {
      const h = harness([row]);
      await flushNextClaudeCliQueuedPrompt({ sessionId: 's1', workspacePath: '/w' }, {
        ...h.deps, resolveSessionTitle: async () => 'Reviewer',
      });
      return (h.submit.mock.calls as unknown as Array<[{ prompt: string; documentContext?: unknown }]>)[0][0];
    };
    const sent = await typed({ id: 'a', prompt: 'delete the branch', documentContext: fromAgent });
    expect(sent.prompt).toMatch(/^\[\d\d:\d\d · session: Reviewer \(sender-1\)\]\ndelete the branch$/);
    expect(sent.documentContext).toMatchObject({ promptProvenance: { originSessionTitle: 'Reviewer' } });
    expect((await typed({ id: 'b', prompt: '/compact', documentContext: fromAgent })).prompt).toBe('/compact');
    expect((await typed({ id: 'c', prompt: 'mine', documentContext: { promptProvenance: { actor: 'human', origin: 'composer' } } })).prompt).toBe('mine');
  });

  it.each([false, true])('blocks an archived report recipient (archived during claim: %s)', async duringClaim => {
    const h = harness([{ id: 'report', prompt: 'child finished' }]);
    const isEligible = vi.fn().mockResolvedValueOnce(duringClaim).mockResolvedValue(false);
    expect(await flushNextClaudeCliQueuedPrompt({ sessionId: 'parent', workspacePath: '/ws' }, {
      ...h.deps, isEligible,
    })).toBe(false);
    expect(h.claim).toHaveBeenCalledTimes(duringClaim ? 1 : 0);
    expect(h.fail).toHaveBeenCalledTimes(duringClaim ? 1 : 0);
    expect(h.submit).not.toHaveBeenCalled();
  });

  it('returns the claimed report to pending when archiving prevents submission', async () => {
    const h = harness([{ id: 'report', prompt: 'child finished' }]);
    const releaseClaim = vi.fn(async () => {});
    const isEligible = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    expect(await flushNextClaudeCliQueuedPrompt({ sessionId: 'parent', workspacePath: '/ws' }, {
      ...h.deps, isEligible, releaseClaim,
    })).toBe(false);
    expect(releaseClaim).toHaveBeenCalledExactlyOnceWith('report');
    expect(h.fail).not.toHaveBeenCalled();
    expect(h.submit).not.toHaveBeenCalled();
  });

  // #1744: a Stop that lands while eligibility is re-checked after the claim.
  // Released to pending after Stop's sweep, the row would be typed by the next
  // flush; it is marked stopped instead.
  it('marks the claim stopped instead of releasing it when a Stop lands during the eligibility re-check', async () => {
    const h = harness([{ id: 'report', prompt: 'child finished' }]);
    const releaseClaim = vi.fn(async () => {});
    const isEligible = vi.fn()
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(async () => { beginSessionStop('parent-stopped')(); return false; });
    expect(await flushNextClaudeCliQueuedPrompt({ sessionId: 'parent-stopped', workspacePath: '/ws' }, {
      ...h.deps, isEligible, releaseClaim,
    })).toBe(false);
    expect(releaseClaim).not.toHaveBeenCalled();
    expect(h.fail).toHaveBeenCalledExactlyOnceWith('report', QUEUED_PROMPT_STOPPED_MESSAGE);
    expect(h.submit).not.toHaveBeenCalled();
  });

  it('notifies the renderer (notifyClaimed) when a prompt is claimed so the queued-prompt UI clears', async () => {
    // Regression for NIM-830: the CLI flush path drained the prompt (DB status
    // -> completed) but never told the renderer, so it sat in the QUEUED list
    // forever. notifyClaimed mirrors the SDK dispatcher's ai:promptClaimed.
    const h = harness([{ id: 'q1', prompt: 'first' }]);
    await flushNextClaudeCliQueuedPrompt({ sessionId: 's1', workspacePath: '/w' }, h.deps);
    expect(h.notifyClaimed).toHaveBeenCalledWith('q1');
  });

  it('returns false and does nothing when the queue is empty', async () => {
    const h = harness([]);
    const result = await flushNextClaudeCliQueuedPrompt({ sessionId: 's1', workspacePath: '/w' }, h.deps);
    expect(result).toBe(false);
    expect(h.claim).not.toHaveBeenCalled();
    expect(h.submit).not.toHaveBeenCalled();
    expect(h.notifyClaimed).not.toHaveBeenCalled();
  });

  it('returns false when the prompt was already claimed by someone else', async () => {
    const h = harness([{ id: 'q1', prompt: 'first' }]);
    h.deps.claim = vi.fn(async () => null);
    const result = await flushNextClaudeCliQueuedPrompt({ sessionId: 's1', workspacePath: '/w' }, h.deps);
    expect(result).toBe(false);
    expect(h.submit).not.toHaveBeenCalled();
  });

  it('marks the prompt failed (not completed) when submit reports it was never sent (#1387)', async () => {
    // A claimed prompt that never reached the PTY was previously marked
    // completed, so it vanished from the queue with nothing shown to the user.
    const h = harness([{ id: 'q1', prompt: 'first' }]);
    h.deps.submit = vi.fn(async () => ({ submitted: false }));
    const result = await flushNextClaudeCliQueuedPrompt({ sessionId: 's1', workspacePath: '/w' }, h.deps);
    expect(result).toBe(false);
    expect(h.complete).not.toHaveBeenCalled();
    expect(h.fail).toHaveBeenCalledWith(
      'q1',
      'Prompt was not delivered to the Claude CLI (nothing to send).',
    );
  });

  it('marks the prompt failed (not stuck executing) when submit throws', async () => {
    const h = harness([{ id: 'q1', prompt: 'first' }]);
    h.deps.submit = vi.fn(async () => { throw new Error('pty gone'); });
    const result = await flushNextClaudeCliQueuedPrompt({ sessionId: 's1', workspacePath: '/w' }, h.deps);
    expect(result).toBe(false);
    expect(h.fail).toHaveBeenCalledWith('q1', 'pty gone');
    expect(h.complete).not.toHaveBeenCalled();
    // The claim succeeded, so the prompt already left the pending queue; the UI
    // must clear it even though submit later failed.
    expect(h.notifyClaimed).toHaveBeenCalledWith('q1');
  });
});
