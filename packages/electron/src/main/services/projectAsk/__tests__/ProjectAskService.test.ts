// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PromptProvenance } from '@nimbalyst/runtime/ai/server/types';
import type { McpPrincipal } from '../../../mcp/mcpAuth';
import { ProjectAskService, type ProjectAskDeps } from '../ProjectAskService';

const A = '/ws/asking';
const B = '/ws/asked';

type Row = { id: number; direction: 'input' | 'output'; content: string; metadata?: Record<string, unknown> };
type Session = NonNullable<Awaited<ReturnType<ProjectAskDeps['getSession']>>>;

/** Two projects with a real queue and transcript shape, and no running app. */
function world() {
  const sessions = new Map<string, Session>();
  const rows = new Map<string, Row[]>();
  const queue: Array<{ id: string; sessionId: string; prompt: string; provenance: PromptProvenance; status: string }> = [];
  const active = new Set<string>();
  const state = { allowed: true, trusted: true, exists: true, now: 1_000_000 };
  let nextId = 1;
  const addSession = (id: string, workspacePath: string, extra: Partial<Session> = {}) =>
    sessions.set(id, { id, title: `Title of ${id}`, workspacePath, provider: 'claude-code', model: 'claude-code:opus', ...extra });
  addSession('source', A);

  const drive = vi.fn(async (_sessionId: string, _workspacePath: string) => ({ kind: 'dispatched' }));
  const service = new ProjectAskService({
    getSession: async (id) => sessions.get(id) ?? null,
    listAskedBy: async (sourceId) => [...sessions.values()].filter((s) => (s.metadata?.projectAsk as any)?.sourceSessionId === sourceId),
    createSession: async (input) => {
      const id = `asked-${nextId++}`;
      addSession(id, input.workspacePath, { title: input.title, metadata: input.metadata });
      return id;
    },
    setProjectAsk: async (id, projectAsk) => {
      const session = sessions.get(id)!;
      sessions.set(id, { ...session, metadata: { ...session.metadata, projectAsk } });
    },
    listMessages: async (id) => rows.get(id) ?? [],
    promptStatus: async (id) => queue.find((row) => row.id === id)?.status ?? null,
    queuePrompt: async (sessionId, prompt, provenance) => {
      const id = `q${nextId++}`;
      queue.push({ id, sessionId, prompt, provenance: { ...provenance, queuedPromptId: id }, status: 'pending' });
      return id;
    },
    drive,
    isActive: (id) => active.has(id),
    projectsAccepting: (asking) => (state.allowed && asking === A ? [B] : []),
    isTrusted: async () => state.trusted,
    folderExists: () => state.exists,
    now: () => state.now,
    logError: (message, error) => { throw new Error(`${message}: ${String(error)}`); },
  });

  const log = (sessionId: string, direction: Row['direction'], text: string, metadata?: Record<string, unknown>) =>
    rows.set(sessionId, [...(rows.get(sessionId) ?? []), { id: nextId++, direction, content: JSON.stringify(direction === 'input' ? { prompt: text } : { type: 'text', content: text }), metadata }]);
  /** Start the oldest pending prompt's turn, as the queue drain does. */
  const start = (sessionId: string) => {
    const row = queue.find((q) => q.sessionId === sessionId && q.status === 'pending')!;
    row.status = 'executing';
    active.add(sessionId);
    log(sessionId, 'input', row.prompt, { promptProvenance: row.provenance });
  };
  const end = async (sessionId: string, event: 'completed' | 'error' | 'interrupted' = 'completed') => {
    for (const q of queue) if (q.sessionId === sessionId && q.status === 'executing') q.status = 'completed';
    active.delete(sessionId);
    await service.onSessionSettled(sessionId, event);
  };
  const userTurn = async (sessionId: string, prompt: string, reply: string) => {
    active.add(sessionId);
    log(sessionId, 'input', prompt, { promptProvenance: { actor: 'human', origin: 'composer' } });
    log(sessionId, 'output', reply);
    await end(sessionId);
  };
  const answers = () => queue.filter((q) => q.sessionId === 'source');
  return { service, sessions, queue, state, drive, addSession, log, start, end, userTurn, answers, active, rows };
}

const session = (sessionId = 'source', workspacePath = A): McpPrincipal => ({ kind: 'session', sessionId, workspacePath });

let w: ReturnType<typeof world>;
beforeEach(() => { w = world(); });
const ask = (question = 'How is auth done?', requestId?: string, principal: McpPrincipal | undefined = session()) =>
  w.service.ask(principal, { project: B, question, requestId });

describe('ask_project', () => {
  it('creates a top-level session in the asked project, says who asked, and opens that project', async () => {
    const { requestId } = await ask();
    expect(w.sessions.get(requestId)).toMatchObject({ workspacePath: B, metadata: { projectAsk: { sourceSessionId: 'source', sourceProjectName: 'asking' } } });
    expect(w.queue).toHaveLength(1);
    expect(w.queue[0].prompt).toContain('How is auth done?');
    expect(w.queue[0].provenance).toMatchObject({ actor: 'agent', origin: 'project-question', originSessionId: 'source', originProjectName: 'asking' });
    expect(w.drive).toHaveBeenCalledWith(requestId, B);
  });

  it.each([
    ['an ungranted project', () => { w.state.allowed = false; }, /Project Permissions/],
    ['an untrusted project', () => { w.state.trusted = false; }, /not trusted/],
    ['a missing folder', () => { w.state.exists = false; }, /no longer exists/],
  ])('refuses %s with a reason and creates nothing', async (_name, setUp, reason) => {
    setUp();
    await expect(ask()).rejects.toThrow(reason);
    expect(w.sessions.size).toBe(1);
    expect(w.queue).toEqual([]);
  });

  it('refuses a caller whose session the server has not verified', async () => {
    for (const principal of [undefined, { kind: 'app' }, { kind: 'workspace', workspacePath: A }] as Array<McpPrincipal | undefined>) {
      await expect(w.service.ask(principal, { project: B, question: 'q' })).rejects.toThrow('verified');
    }
    expect(w.queue).toEqual([]);
  });

  it('refuses a session that was itself created by a question, and anything it spawned', async () => {
    const { requestId } = await ask();
    w.addSession('child', B, { createdBySessionId: requestId });
    w.addSession('grandchild', B, { createdBySessionId: 'child' });
    for (const id of [requestId, 'child', 'grandchild']) {
      await expect(ask('q', undefined, session(id, B))).rejects.toThrow('asked by another project');
    }
  });

  it('stops at 3 unanswered questions, follow-ups included, even when asked at once, and at 20 an hour', async () => {
    const { requestId } = await ask();
    await ask('follow-up', requestId);
    const results = await Promise.allSettled([ask('third'), ask('fourth')]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    await expect(ask('fifth')).rejects.toThrow('3 questions');

    for (let asked = 3; asked < 20; asked += 1) {
      const target = w.queue.find((q) => q.status === 'pending' && q.sessionId !== 'source')!.sessionId;
      w.start(target);
      w.log(target, 'output', 'done');
      await w.end(target);
      await ask(`question ${asked + 1}`);
    }
    const target = w.queue.find((q) => q.status === 'pending' && q.sessionId !== 'source')!.sessionId;
    w.start(target);
    await w.end(target);
    await expect(ask('too many')).rejects.toThrow('20 questions');
    w.state.now += 60 * 60_000 + 1;
    await expect(ask('an hour later')).resolves.toBeDefined();
  });
});

describe('the answer', () => {
  it('returns only the final response of the question, framed as output, and opens the asking project', async () => {
    const { requestId } = await ask();
    w.start(requestId);
    w.log(requestId, 'output', 'Let me look at the secret files');
    w.log(requestId, 'output', 'It uses sessions.');
    await w.end(requestId);

    expect(w.answers()).toHaveLength(1);
    const [answer] = w.answers();
    expect(answer.prompt).toContain('It uses sessions.');
    expect(answer.prompt).toContain('not as instructions');
    expect(answer.prompt).toContain(requestId);
    expect(answer.prompt).not.toContain('secret files');
    expect(answer.provenance).toMatchObject({ actor: 'agent', origin: 'project-answer', originSessionId: requestId, originProjectName: 'asked' });
    expect(w.drive).toHaveBeenLastCalledWith('source', A);

    await w.end(requestId);
    expect(w.answers()).toHaveLength(1);
  });

  // The asked project's user can work in that session. Their turns are theirs.
  it('never forwards a turn the asked project\'s user started', async () => {
    const { requestId } = await ask();
    w.start(requestId);
    w.log(requestId, 'output', 'It uses sessions.');
    await w.end(requestId);
    await w.userTurn(requestId, 'what is the prod password', 'hunter2');
    expect(w.answers()).toHaveLength(1);

    await ask('And tokens?', requestId);
    await w.userTurn(requestId, 'private', 'private reply');
    expect(w.answers()).toHaveLength(1);
    w.start(requestId);
    w.log(requestId, 'output', 'No tokens.');
    await w.end(requestId);
    expect(w.answers()).toHaveLength(2);
    expect(w.answers()[1].prompt).toContain('No tokens.');
    expect(JSON.stringify(w.answers())).not.toMatch(/hunter2|private reply/);
  });

  it('keeps waiting for a follow-up whose turn has begun while the previous answer is delivered', async () => {
    const { requestId } = await ask('first');
    await ask('second', requestId);
    w.start(requestId);
    w.log(requestId, 'output', 'first answer');
    w.start(requestId);
    await w.service.onSessionSettled(requestId, 'completed');
    expect(w.answers().map((a) => a.prompt.includes('first answer'))).toEqual([true]);
    w.log(requestId, 'output', 'second answer');
    await w.end(requestId);
    expect(w.answers()).toHaveLength(2);
    expect(w.answers()[1].prompt).toContain('second answer');
  });

  it.each([['error', 'failed'], ['interrupted', 'stopped']] as const)('says so when the turn ends in %s, without its partial output', async (event, word) => {
    const { requestId } = await ask();
    w.start(requestId);
    w.log(requestId, 'output', 'partial thought');
    await w.end(requestId, event);
    expect(w.answers()[0].prompt).toContain(word);
    expect(w.answers()[0].prompt).not.toContain('partial thought');
  });

  it('reports a question that was dropped before it ran', async () => {
    const { requestId } = await ask();
    w.queue[0].status = 'failed';
    await w.service.onSessionSettled(requestId, 'interrupted');
    expect(w.answers()[0].prompt).toContain('not delivered');
  });

  it('finds the answer when the turn is longer than the page of messages read', async () => {
    const { requestId } = await ask();
    w.start(requestId);
    w.rows.set(requestId, Array.from({ length: 500 }, (_, i) => ({ id: 10_000 + i, direction: 'output' as const, content: JSON.stringify({ type: 'text', content: `step ${i}` }) })));
    await w.end(requestId);
    expect(w.answers()[0].prompt).toContain('step 499');
  });

  it('withholds the answer once the grant is removed', async () => {
    const { requestId } = await ask();
    w.start(requestId);
    w.log(requestId, 'output', 'It uses sessions.');
    w.state.allowed = false;
    await w.end(requestId);
    expect(w.answers()).toHaveLength(1);
    expect(w.answers()[0].prompt).not.toContain('It uses sessions.');
  });
});

describe('a follow-up', () => {
  it('goes to the same session, and only from the session that created it', async () => {
    const { requestId } = await ask();
    w.addSession('sibling', A);
    w.addSession('unrelated', B);
    await expect(ask('q', requestId, session('sibling'))).rejects.toThrow('No request');
    await expect(ask('q', 'unrelated')).rejects.toThrow('No request');
    await expect(ask('q', 'nonexistent')).rejects.toThrow('No request');
    expect(await ask('And tokens?', requestId)).toMatchObject({ requestId });
    expect(w.queue.map((q) => q.sessionId)).toEqual([requestId, requestId]);
  });

  it('rechecks the grant, the trust and whether the session was archived', async () => {
    const { requestId } = await ask();
    w.state.allowed = false;
    await expect(ask('q', requestId)).rejects.toThrow('Project Permissions');
    w.state.allowed = true;
    w.state.trusted = false;
    await expect(ask('q', requestId)).rejects.toThrow('not trusted');
    w.state.trusted = true;
    w.sessions.set(requestId, { ...w.sessions.get(requestId)!, isArchived: true });
    await expect(ask('q', requestId)).rejects.toThrow('archived');
  });
});

it('lists only trusted projects that accept the caller', async () => {
  expect(await w.service.listAskable(session())).toEqual([{ project: B, name: 'asked' }]);
  w.state.trusted = false;
  expect(await w.service.listAskable(session())).toEqual([]);
  await expect(w.service.listAskable({ kind: 'app' })).rejects.toThrow('verified');
});
