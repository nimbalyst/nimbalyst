// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { ingestMobileQueuedPrompts } from '../mobileQueuedPromptIngest';
import { onMcpAppMessagesReset, reserveMcpAppMessage, resetMcpAppMessages } from '../mcpAppMessageLimit';

function makeDeps(overrides: Partial<Parameters<typeof ingestMobileQueuedPrompts>[0]> = {}) {
  const existing = new Set<string>();
  return {
    existing,
    deps: {
      getExisting: vi.fn(async (id: string) => (existing.has(id) ? { id, status: 'pending' } : null)),
      createPrompt: vi.fn(async (input: { id: string }) => {
        existing.add(input.id);
        return input;
      }),
      publishQueueState: vi.fn(async () => {}),
      publishSessionDeleted: vi.fn(async () => ({ published: true })),
      getSession: vi.fn(async () => ({ provider: 'claude-code', workspacePath: '/w' })),
      trackQueued: vi.fn(),
      notifyWindow: vi.fn(),
      requestDrive: vi.fn(),
      logInfo: vi.fn(),
      logWarn: vi.fn(),
      logError: vi.fn(),
      ...overrides,
    },
  };
}

describe('ingestMobileQueuedPrompts', () => {
  it('resets the app message limit and clears its notice when a typed mobile prompt is admitted', async () => {
    const sessionId = 'mobile-app-limit';
    const notify = vi.fn();
    onMcpAppMessagesReset(notify);
    try {
      for (let index = 0; index < 5; index++) expect(reserveMcpAppMessage(sessionId)).toBeTypeOf('function');
      expect(reserveMcpAppMessage(sessionId)).toBeUndefined();
      expect(await ingestMobileQueuedPrompts(makeDeps().deps, sessionId, [{ id: 'mobile-app-reset', prompt: 'Typed on phone' }])).toBe(1);
      expect(notify).toHaveBeenCalledWith(sessionId);
      expect(reserveMcpAppMessage(sessionId)).toBeTypeOf('function');
    } finally {
      onMcpAppMessagesReset(undefined);
      resetMcpAppMessages(sessionId);
    }
  });

  it('publishes the pending queue back to sync before driving, so the phone sees its own prompt as queued', async () => {
    // #1193: the phone inserts no local row when it sends, and the index room
    // excludes the sender from its own broadcast, so this push is the only thing
    // that can render the prompt in the iOS queue pane while it is pending.
    const { deps } = makeDeps();
    const order: string[] = [];
    deps.publishQueueState = vi.fn(async () => {
      order.push('publish');
    });
    deps.requestDrive = vi.fn(() => {
      order.push('drive');
    });

    const inserted = await ingestMobileQueuedPrompts(deps, 'session-1', [
      { id: 'mobile-1', prompt: 'from the phone' },
    ]);

    expect(inserted).toBe(1);
    expect(deps.publishQueueState).toHaveBeenCalledWith('session-1');
    // Publishing after the drive could send a snapshot that a fast claim has
    // already superseded with its own empty publish.
    expect(order).toEqual(['publish', 'drive']);
  });

  it('does not re-insert or re-publish an unchanged pending prompt', async () => {
    const { existing, deps } = makeDeps();
    existing.add('mobile-1');

    const inserted = await ingestMobileQueuedPrompts(deps, 'session-1', [
      { id: 'mobile-1', prompt: 'from the phone' },
      { id: 'local-2', prompt: 'composed on this desktop' },
    ]);

    expect(inserted).toBe(0);
    expect(deps.createPrompt).not.toHaveBeenCalled();
    expect(deps.publishQueueState).not.toHaveBeenCalled();
    expect(deps.requestDrive).not.toHaveBeenCalled();
  });

  it.each(['executing', 'completed', 'failed'])('repairs a replayed %s prompt without executing it again', async (status) => {
    const { deps } = makeDeps({ getExisting: vi.fn(async () => ({ status })) });
    expect(await ingestMobileQueuedPrompts(deps, 'session-1', [
      { id: 'mobile-1', prompt: 'old' }, { id: 'local-2', prompt: 'old desktop prompt' },
    ])).toBe(0);
    expect(deps.publishQueueState).toHaveBeenCalledOnce();
    expect(deps.createPrompt).not.toHaveBeenCalled();
    expect(deps.requestDrive).not.toHaveBeenCalled();
  });

  it('serializes duplicate listeners and retains a new prompt alongside a consumed replay', async () => {
    const { existing, deps } = makeDeps();
    deps.getExisting = vi.fn(async (id: string) => id === 'old'
      ? { id, status: 'completed' }
      : existing.has(id) ? { id, status: 'pending' } : null);
    const prompts = [{ id: 'old', prompt: 'consumed' }, { id: 'new', prompt: 'still needed' }];
    await Promise.all([
      ingestMobileQueuedPrompts(deps, 'session-1', prompts),
      ingestMobileQueuedPrompts(deps, 'session-1', prompts),
    ]);
    expect(deps.createPrompt).toHaveBeenCalledOnce();
    expect(deps.createPrompt).toHaveBeenCalledWith(expect.objectContaining({ id: 'new' }));
    expect(deps.requestDrive).toHaveBeenCalledOnce();
  });

  it('leaves a prompt alone when this desktop has no row for its session', async () => {
    // #2064: queued_prompts.session_id references ai_sessions, so this insert
    // can only fail. The failure was swallowed and nothing was published, so
    // the same prompt came back on every index fetch. The index carries every
    // device's sessions; an unstamped one may belong to another desktop.
    const { deps } = makeDeps({
      getSession: vi.fn(async () => null),
      createPrompt: vi.fn(async () => { throw new Error('FOREIGN KEY constraint failed'); }),
    });

    const inserted = await ingestMobileQueuedPrompts(deps, 'session-1', [
      { id: 'mobile-1', prompt: 'from the phone' },
    ]);

    expect(inserted).toBe(0);
    expect(deps.createPrompt).not.toHaveBeenCalled();
    expect(deps.logError).not.toHaveBeenCalled();
    expect(deps.publishSessionDeleted).not.toHaveBeenCalled();
    expect(deps.publishQueueState).not.toHaveBeenCalled();
    expect(deps.requestDrive).not.toHaveBeenCalled();
  });

  it('sends the delete again when the index names this desktop as host of a session it no longer has', async () => {
    // #2064: the session was deleted here but the index still has it, so the
    // phone keeps showing it with a prompt that can never run. A delete removes
    // both from the phone; the index stops dispatching the prompt.
    const { deps } = makeDeps({ getSession: vi.fn(async () => null) });
    const prompts = [{ id: 'mobile-1', prompt: 'from the phone' }];

    expect(await ingestMobileQueuedPrompts(deps, 'hosted-gone', prompts, { hostStampedHere: true })).toBe(0);
    // A delete that is still waiting is asked for again, but reported once.
    deps.publishSessionDeleted = vi.fn(async () => ({ published: false, reason: 'index delete deferred' }));
    expect(await ingestMobileQueuedPrompts(deps, 'hosted-gone', prompts, { hostStampedHere: true })).toBe(0);

    expect(deps.publishSessionDeleted).toHaveBeenCalledWith('hosted-gone');
    expect(deps.createPrompt).not.toHaveBeenCalled();
    expect(deps.publishQueueState).not.toHaveBeenCalled();
    expect(deps.logWarn).toHaveBeenCalledOnce();
    expect(deps.logWarn).toHaveBeenCalledWith(expect.stringContaining('sent its delete to sync'));
    expect(deps.logError).not.toHaveBeenCalled();
  });

  it('inserts a prompt once when one delivery lists it twice', async () => {
    const { deps } = makeDeps();
    const prompt = { id: 'mobile-1', prompt: 'from the phone' };

    expect(await ingestMobileQueuedPrompts(deps, 'session-1', [prompt, prompt])).toBe(1);
    expect(deps.createPrompt).toHaveBeenCalledOnce();
  });

  it('refuses to route a session with no workspacePath rather than guessing a window', async () => {
    const { deps } = makeDeps({
      getSession: vi.fn(async () => ({ provider: 'claude-code', workspacePath: undefined })),
    });

    await ingestMobileQueuedPrompts(deps, 'session-1', [{ id: 'mobile-1', prompt: 'p' }]);

    expect(deps.notifyWindow).not.toHaveBeenCalled();
    expect(deps.requestDrive).not.toHaveBeenCalled();
    expect(deps.logError).toHaveBeenCalledWith(expect.stringContaining('no workspacePath'));
  });
});
