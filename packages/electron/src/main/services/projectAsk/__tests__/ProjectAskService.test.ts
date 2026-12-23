// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PromptProvenance } from '@nimbalyst/runtime/ai/server/types';
import type { McpPrincipal } from '../../../mcp/mcpAuth';
import { ProjectAskService, type ProjectAskDeps } from '../ProjectAskService';

const A = '/ws/asking';
const B = '/ws/asked';

type Row = { id: number; direction: 'input' | 'output'; content: string; metadata?: Record<string, unknown>; hidden?: boolean };
type Session = NonNullable<Awaited<ReturnType<ProjectAskDeps['getSession']>>>;

/** Two projects with a real queue and transcript shape, and no running app. */
function world() {
  const sessions = new Map<string, Session>();
  const rows = new Map<string, Row[]>();
  const queue: Array<{ id: string; sessionId: string; prompt: string; provenance: PromptProvenance; status: string }> = [];
  const active = new Set<string>();
  const hooks: { beforeOutputs?: () => void } = {};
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
    listMessages: async (id: string, limit: number) => (rows.get(id) ?? []).slice(-limit),
    listInputs: async (id: string) => (rows.get(id) ?? []).filter((row) => row.direction === 'input' || row.metadata?.claudeCliTurnBoundary === 'completed'),
    listOutputs: async (id: string, turn: { afterId: number; beforeId: number | null }, limit: number) => {
      hooks.beforeOutputs?.();
      const found = (rows.get(id) ?? []).filter((row) =>
        row.direction === 'output' && row.id > turn.afterId && (turn.beforeId === null || row.id < turn.beforeId)).slice(-limit);
      return found.map((row) => ({ sessionId: id, source: 'agent', createdAt: new Date(0), ...row }));
    },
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
  } as ProjectAskDeps);

  const add = (sessionId: string, row: Omit<Row, 'id'>) => rows.set(sessionId, [...(rows.get(sessionId) ?? []), { id: nextId++, ...row }]);
  const log = (sessionId: string, direction: Row['direction'], text: string, metadata?: Record<string, unknown>) =>
    add(sessionId, { direction, metadata, content: JSON.stringify(direction === 'input' ? { prompt: text } : { type: 'assistant', message: { id: `m${nextId}`, content: [{ type: 'text', text }] } }) });
  const useTool = (sessionId: string) =>
    add(sessionId, { direction: 'output', content: JSON.stringify({ type: 'assistant', message: { id: `m${nextId}`, content: [{ type: 'tool_use', id: `t${nextId}`, name: 'Read', input: {} }] } }) });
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
  return { service, sessions, queue, state, hooks, drive, addSession, add, log, useTool, start, end, userTurn, answers, active, rows };
}

const session = (sessionId = 'source', workspacePath = A): McpPrincipal => ({ kind: 'session', sessionId, workspacePath });

let w: ReturnType<typeof world>;
beforeEach(() => { w = world(); });
const ask = (question = 'How is auth done?', requestId?: string, principal: McpPrincipal | undefined = session()) =>
  w.service.ask(principal, { project: B, question, requestId });

/** A row as OpenAICodexACPProvider stores it: one per streamed chunk. */
const acp = (update: object) => ({ direction: 'output' as const, content: JSON.stringify({ type: 'session/update', sessionId: 's', update }) });

describe('ask_project', () => {
  it('waits through intermediate CLI responses and returns only the task turn after an idle boundary', async () => {
    w.addSession('source', A, { provider: 'claude-code-cli' });
    const { requestId } = await ask();
    w.sessions.get(requestId)!.provider = 'claude-code-cli';
    w.start(requestId);
    w.log(requestId, 'output', 'Intermediate response');
    await w.service.onSessionSettled(requestId, 'completed');
    expect(w.answers()).toEqual([]);
    w.useTool(requestId);
    w.log(requestId, 'output', 'Final report');
    w.add(requestId, { direction: 'output', content: '{}', hidden: true, metadata: { claudeCliTurnBoundary: 'completed' } });
    w.log(requestId, 'output', 'Later raw terminal private reply');
    await w.end(requestId);
    expect(w.answers()[0].prompt).toContain('Final report');
    expect(w.answers()[0].prompt).not.toContain('private reply');
  });

  it('still returns a report after the source project moved and its request keeps the old label', async () => {
    const { requestId } = await ask();
    const state = w.sessions.get(requestId)!.metadata!.projectAsk as { sourceProject: string };
    state.sourceProject = '/old/source-path';
    w.start(requestId);
    w.log(requestId, 'output', 'Report after move');
    await w.end(requestId);
    expect(w.answers()[0].prompt).toContain('Report after move');
  });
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

  it('does not grant delegation through an ancestry cycle or a chain beyond the traversal limit', async () => {
    w.addSession('cycle', A, { createdBySessionId: 'cycle' });
    await expect(ask('q', undefined, session('cycle'))).rejects.toThrow('ancestry');
    for (let depth = 0; depth < 51; depth += 1) {
      w.addSession(`deep-${depth}`, A, { createdBySessionId: depth === 50 ? 'source' : `deep-${depth + 1}` });
    }
    await expect(ask('q', undefined, session('deep-0'))).rejects.toThrow('ancestry');
    expect(w.queue).toEqual([]);
  });

  it('keeps delegated descendants restricted after a move, fork or deleted creator without restricting an ordinary orphan', async () => {
    w.addSession('delegated-orphan', A, { metadata: { projectDelegated: true }, createdBySessionId: null });
    await expect(ask('q', undefined, session('delegated-orphan'))).rejects.toThrow('asked by another project');
    w.addSession('ordinary-orphan', A, { createdBySessionId: 'deleted-parent' });
    await expect(ask('q', undefined, session('ordinary-orphan'))).resolves.toHaveProperty('requestId');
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
    w.useTool(requestId);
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

  // A settlement can come late: the app was busy, or the limits check ran it.
  it('never forwards a later turn, however long, when the question settles late', async () => {
    const { requestId } = await ask();
    w.start(requestId);
    w.log(requestId, 'output', 'It uses sessions.');
    w.queue[0].status = 'completed';
    w.active.delete(requestId);
    w.log(requestId, 'input', 'private', { promptProvenance: { actor: 'human', origin: 'composer' } });
    for (let i = 0; i < 600; i += 1) w.log(requestId, 'output', `private step ${i}`);
    await w.service.onSessionSettled(requestId, 'completed');
    expect(w.answers()).toHaveLength(1);
    expect(w.answers()[0].prompt).toContain('It uses sessions.');
    expect(w.answers()[0].prompt).not.toContain('private');
  });

  it('treats a prompt of unknown origin as someone else\'s turn, but not one the turn itself took in', async () => {
    const { requestId } = await ask();
    w.start(requestId);
    w.log(requestId, 'output', 'Looking.');
    w.log(requestId, 'input', 'also check tokens', { deliveredMidTurn: true });
    w.log(requestId, 'input', '[Teammate message]', { messageType: 'teammate_message_injected' });
    w.useTool(requestId);
    w.log(requestId, 'output', 'It uses sessions.');
    w.log(requestId, 'input', '<SYSTEM_REMINDER>name it</SYSTEM_REMINDER>', { promptType: 'system_reminder' });
    w.log(requestId, 'output', 'Named the session.', { promptType: 'system_reminder' });
    w.log(requestId, 'input', 'typed by hand');
    w.log(requestId, 'output', 'private reply');
    await w.end(requestId);
    expect(w.answers()[0].prompt).toContain('It uses sessions.');
    expect(w.answers()[0].prompt).not.toMatch(/Named the session|private reply/);
  });

  it('leaves out a turn that starts while the answer is being read', async () => {
    const { requestId } = await ask();
    w.start(requestId);
    w.log(requestId, 'output', 'It uses sessions.');
    w.queue[0].status = 'completed';
    w.active.delete(requestId);
    w.hooks.beforeOutputs = () => {
      w.hooks.beforeOutputs = undefined;
      w.log(requestId, 'input', 'private', { promptProvenance: { actor: 'human', origin: 'composer' } });
      w.log(requestId, 'output', 'private reply');
    };
    await w.service.onSessionSettled(requestId, 'completed');
    expect(w.answers()[0].prompt).toContain('It uses sessions.');
    expect(w.answers()[0].prompt).not.toContain('private reply');
  });

  it('finds the answer of a turn longer than one page, and one streamed over more rows than that', async () => {
    const { requestId } = await ask();
    w.start(requestId);
    for (let i = 0; i < 600; i += 1) { w.log(requestId, 'output', `step ${i}`); w.useTool(requestId); }
    w.log(requestId, 'output', 'It uses sessions.');
    await w.end(requestId);
    expect(w.answers()[0].prompt).toContain('It uses sessions.');
    expect(w.answers()[0].prompt).not.toContain('step');

    const second = (await ask('second')).requestId;
    w.sessions.set(second, { ...w.sessions.get(second)!, provider: 'openai-codex-acp' });
    w.start(second);
    for (let i = 0; i < 1200; i += 1) w.add(second, acp({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `w${i} ` } }));
    await w.end(second);
    expect(w.answers()[1].prompt).toContain('w0 w1 ');
    expect(w.answers()[1].prompt).toContain('w1199');
  });

  // Each provider stores its own event shape; these are the rows it writes.
  it.each<[string, Array<{ content: unknown; hidden?: boolean; metadata?: Record<string, unknown> }>]>([
    ['openai-codex-acp', [
      acp({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Looking around' } }),
      acp({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Read', kind: 'read' }),
      acp({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private reasoning' } }),
      acp({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'It uses ' } }),
      acp({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'sessions.' } }),
      acp({ sessionUpdate: 'usage_update', used: 1, size: 2 }),
    ]],
    ['openai-codex', [
      { metadata: { transport: 'app-server' }, content: { method: 'item/completed', params: { item: { id: 'r', type: 'reasoning', text: 'private reasoning' } } } },
      { metadata: { transport: 'app-server' }, content: { method: 'item/completed', params: { item: { id: 'a', type: 'agentMessage', text: 'It uses sessions.' } } } },
    ]],
    ['opencode', [
      { hidden: true, content: { type: 'message.updated', properties: { info: { id: 'm1', role: 'assistant' } } } },
      { hidden: true, content: { type: 'message.part.updated', properties: { part: { id: 'p1', messageID: 'm1', type: 'reasoning', text: '' } } } },
      { hidden: true, content: { type: 'message.part.delta', properties: { messageID: 'm1', partID: 'p1', field: 'text', delta: 'private reasoning' } } },
      { hidden: true, content: { type: 'message.part.updated', properties: { part: { id: 'p2', messageID: 'm1', type: 'text', text: '' } } } },
      { hidden: true, content: { type: 'message.part.delta', properties: { messageID: 'm1', partID: 'p2', field: 'text', delta: 'It uses ' } } },
      { hidden: true, content: { type: 'message.part.delta', properties: { messageID: 'm1', partID: 'p2', field: 'text', delta: 'sessions.' } } },
    ]],
    ...['copilot-cli', 'cursor-agent', 'grok-build'].map((provider): [string, Array<{ content: unknown }>] => [provider, [
      { content: { type: 'item.completed', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It uses sessions.' }] } } },
    ]]),
    ['antigravity-gemini-agent', [{ content: 'It uses sessions.' }]],
    ['claude-code-cli', [{ content: { type: 'assistant', message: { id: 'm', content: [{ type: 'thinking', thinking: 'private reasoning' }, { type: 'text', text: 'It uses sessions.' }] } } }]],
  ])('reads the answer from the rows %s stores, without its reasoning', async (provider, stored) => {
    const { requestId } = await ask();
    w.sessions.set(requestId, { ...w.sessions.get(requestId)!, provider });
    w.start(requestId);
    for (const { content, ...row } of stored) w.add(requestId, { direction: 'output', ...row, content: typeof content === 'string' ? content : JSON.stringify(content) });
    await w.end(requestId);
    expect(w.answers()[0].prompt).toContain('\n\nIt uses sessions.');
    expect(w.answers()[0].prompt).not.toContain('private reasoning');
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

  // The limits check settles answers that arrived unnoticed, inside the same call.
  it('does not reopen a question that was answered while the follow-up was being checked', async () => {
    const { requestId } = await ask();
    w.start(requestId);
    w.log(requestId, 'output', 'It uses sessions.');
    w.queue[0].status = 'completed';
    w.active.delete(requestId);
    await ask('And tokens?', requestId);
    expect(w.answers()).toHaveLength(1);
    const followUp = w.queue.find((q) => q.prompt.includes('And tokens?'))!;
    expect((w.sessions.get(requestId)!.metadata!.projectAsk as { open: string[] }).open).toEqual([followUp.id]);
    w.start(requestId);
    w.log(requestId, 'output', 'No tokens.');
    await w.end(requestId);
    expect(w.answers()).toHaveLength(2);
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
