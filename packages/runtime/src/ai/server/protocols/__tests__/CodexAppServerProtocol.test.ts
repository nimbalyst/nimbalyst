// @vitest-environment node
import {setCodexShellTrackingHost} from '../codexAppServer/shellTracking';
// Unit tests for CodexAppServerProtocol against a mock JSON-RPC peer.
//
// We stub `child_process.spawn` so the protocol talks to a fake codex
// app-server we can drive frame-by-frame. This locks in the request/response
// shape and notification translation that future codex upgrades might break.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import approvalCaptures from './fixtures/codexAppServerApprovals.captured.json';
import questionCaptures from './fixtures/codexAppServerQuestions.captured.json';

// IMPORTANT: mock `node:child_process` BEFORE importing the protocol so the
// module under test picks up the stub.
const spawnMock = vi.fn();
const taskkillSpawnMock = vi.fn();
vi.mock('node:child_process', () => {
  const spawn = (...args: unknown[]) => args[0] === 'taskkill.exe'
    ? taskkillSpawnMock(...args)
    : spawnMock(...args);
  return { spawn, default: { spawn } };
});

// Stub binary resolution so we don't depend on @openai/codex being installed.
vi.mock('../codexAppServer/codexAppServerBinary', () => ({
  resolveCodexBinaryPath: () => '/fake/codex',
  resolveCodexBinaryFromModules: () => '/fake/codex',
  getCodexVendorPathEntries: () => [],
}));

import { CodexAppServerProtocol, type CodexAppServerHostBindings } from '../CodexAppServerProtocol';
import { resolveCodexPermissionProfile } from '../codexPermissionProfile';
import type { ProtocolEvent } from '../ProtocolInterface';

class FakeChildProcess extends EventEmitter {
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  killed = false;
  /** Captures every line the protocol writes to stdin. */
  readonly writtenLines: unknown[] = [];

  constructor() {
    super();
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    let buffer = '';
    this.stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (!line.trim()) continue;
        try { this.writtenLines.push(JSON.parse(line)); }
        catch { this.writtenLines.push({ __unparseable: line }); }
      }
    });
  }

  kill(): boolean {
    if (this.killed) return false;
    this.killed = true;
    this.emit('exit', 0, null);
    return true;
  }

  /** Push a server -> client line. */
  emitLine(msg: unknown): void {
    // Model the real server's effective-policy response for ordinary fixtures.
    const frame = msg as any;
    if (frame.result?.thread && !('sandbox' in frame.result)) {
      const request = this.writtenLines.find((line: any) => line.id === frame.id) as any;
      frame.result.sandbox = { type: request?.params?.sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'workspaceWrite' };
    }
    this.stdout.write(JSON.stringify(msg) + '\n');
  }
}

function nextWrittenMatching(child: FakeChildProcess, method: string, timeoutMs = 1000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      for (const line of child.writtenLines) {
        if (line && typeof line === 'object' && (line as Record<string, unknown>).method === method) {
          resolve(line as Record<string, unknown>);
          return;
        }
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`timeout waiting for ${method}; saw: ${JSON.stringify(child.writtenLines)}`));
        return;
      }
      setTimeout(check, 5);
    };
    check();
  });
}

/** Wait for the client's response line to a server-initiated request `id`. */
function nextResponseFor(child: FakeChildProcess, id: unknown, timeoutMs = 1000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      for (const line of child.writtenLines) {
        if (line && typeof line === 'object') {
          const obj = line as Record<string, unknown>;
          if (obj.id === id && ('result' in obj || 'error' in obj)) {
            resolve(obj);
            return;
          }
        }
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`timeout waiting for response to ${JSON.stringify(id)}; saw: ${JSON.stringify(child.writtenLines)}`));
        return;
      }
      setTimeout(check, 5);
    };
    check();
  });
}

describe('CodexAppServerProtocol', () => {
  let child: FakeChildProcess;

  beforeEach(() => {
    child = new FakeChildProcess();
    spawnMock.mockReset();
    spawnMock.mockReturnValue(child);
    taskkillSpawnMock.mockReset();
    taskkillSpawnMock.mockImplementation(() => {
      const taskkill = {
        once: vi.fn((event: string, callback: (...args: unknown[]) => void) => {
          if (event === 'exit') queueMicrotask(() => callback(0, null));
          return taskkill;
        }),
        unref: vi.fn(),
        kill: vi.fn(() => true),
      };
      return taskkill;
    });
  });

  afterEach(() => {
    setCodexShellTrackingHost(undefined);
    if (!child.killed) child.kill();
  });

  it.each(['start','resume'])('binds host hooks to %s and trusts only the exact session hook hashes',async(kind)=>{
    const dispose=vi.fn(),endTurn=vi.fn(),toolCompleted=vi.fn();
    const host=vi.fn(async()=>({command:'owned-hook',env:{NIMBALYST_SHELL_HOOK_URL:'http://fixture'},dispose,endTurn,toolCompleted}));setCodexShellTrackingHost(host);
    const protocol=new CodexAppServerProtocol();const options={workspacePath:'/tmp/ws',raw:{nimbalystSessionId:'owner'}};
    const promise=kind==='start'?protocol.createSession(options):protocol.resumeSession('thread-hook',options);
    const init=await nextWrittenMatching(child,'initialize');child.emitLine({id:init.id,result:{}});
    const list=await nextWrittenMatching(child,'hooks/list');
    const own=(eventName:string)=>({source:'sessionFlags',handlerType:'command',command:'owned-hook',matcher:'^(Bash|apply_patch|mcp__.*)$',eventName,key:eventName,currentHash:'hash-'+eventName,enabled:true});
    child.emitLine({id:list.id,result:{data:[{hooks:[own('preToolUse'),own('postToolUse'),{...own('preToolUse'),source:'user',key:'untrusted-user',command:'other-hook'}]}]}});
    const request=await nextWrittenMatching(child,'thread/'+kind);const config=(request.params as any).config;
    expect(Object.keys(config.hooks.state).sort()).toEqual(['postToolUse','preToolUse']);
    expect(config.hooks.PreToolUse[0].hooks[0].command).toBe('owned-hook');
    expect(host).toHaveBeenCalledWith('owner','/tmp/ws');
    expect(spawnMock.mock.calls[0][2].env.NIMBALYST_SHELL_HOOK_URL).toBe('http://fixture');
    child.emitLine({id:request.id,result:{thread:{id:'thread-hook'}}});const session=await promise;
    // Failed MCP tools omit PostToolUse. Terminal notifications must retire the
    // window even without an active sendMessage iterator; yielded shells stay open.
    const completed = (threadId: string, item: Record<string, unknown>) =>
      child.emitLine({method:'item/completed',params:{threadId,turnId:'t',item}});
    completed('another-thread',{type:'mcpToolCall',id:'foreign',status:'failed'});
    completed('thread-hook',{type:'commandExecution',id:'running',status:'completed',exitCode:null});
    completed('thread-hook',{type:'mcpToolCall',id:'pending',status:'inProgress'});
    expect(toolCompleted).not.toHaveBeenCalled();
    completed('thread-hook',{type:'mcpToolCall',id:'failed-lookup',status:'failed'});
    completed('thread-hook',{type:'fileChange',id:'failed-patch',status:'failed'});
    completed('thread-hook',{type:'commandExecution',id:'exited-shell',status:'completed',exitCode:0});
    expect(toolCompleted.mock.calls).toEqual([['failed-lookup'],['failed-patch'],['exited-shell']]);
    child.emitLine({method:'turn/completed',params:{threadId:'thread-hook',turn:{id:'t',status:'completed'}}});expect(endTurn).toHaveBeenCalled();
    protocol.cleanupSession(session);expect(dispose).toHaveBeenCalled();
  });

  it.each(['start', 'resume'])('preserves authorized roots on %s', async (kind) => {
    const protocol = new CodexAppServerProtocol();
    const options = { workspacePath: '/workspace', raw: { additionalDirectories: ['/parent', '/parent'], codexConfigOverrides: { 'sandbox_workspace_write.network_access': true } } };
    const pending = kind === 'start' ? protocol.createSession(options) : protocol.resumeSession('existing', options);
    const init = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: init.id, result: {} });
    const request = await nextWrittenMatching(child, 'thread/' + kind);
    child.emitLine({ id: request.id, result: { thread: { id: 'existing' }, sandbox: { type: 'workspaceWrite', writableRoots: ['/parent'] } } });
    const session = await pending;
    protocol.cleanupSession(session);
    expect((request.params as any).config).toMatchObject({ 'sandbox_workspace_write.writable_roots': ['/parent'], 'sandbox_workspace_write.network_access': true });
    expect((request.params as any).config).not.toHaveProperty('additional_writable_roots');
  });

  it.each(['start', 'resume'])('rejects a read-only downgrade on %s before any turn', async (kind) => {
    const protocol = new CodexAppServerProtocol();
    const options = { workspacePath: '/workspace' };
    const pending = kind === 'start' ? protocol.createSession(options) : protocol.resumeSession('existing', options);
    const rejected = expect(pending).rejects.toThrow(/read.only/i);
    const init = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: init.id, result: {} });
    const request = await nextWrittenMatching(child, 'thread/' + kind);
    child.emitLine({ id: request.id, result: { thread: { id: 'existing' }, sandbox: { type: 'readOnly' } } });
    await rejected;
    expect(child.killed).toBe(true);
    expect(child.writtenLines.some((line: any) => line.method === 'turn/start')).toBe(false);
  });

  it('spawns the codex binary, completes the initialize handshake, and starts a thread', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({
      workspacePath: '/tmp/ws',
    });

    // Initialize round trip
    const initReq = await nextWrittenMatching(child, 'initialize');
    expect(initReq.method).toBe('initialize');
    expect((initReq.params as { clientInfo: { name: string } }).clientInfo.name).toBe('nimbalyst');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });

    // initialized notification
    await new Promise((r) => setTimeout(r, 10));
    expect(child.writtenLines.some((l) => (l as { method?: string }).method === 'initialized')).toBe(true);

    // thread/start round trip
    const startReq = await nextWrittenMatching(child, 'thread/start');
    expect((startReq.params as { sandbox: string }).sandbox).toBe('workspace-write');
    expect((startReq.params as { approvalPolicy: string }).approvalPolicy).toBe('on-request');
    child.emitLine({ id: startReq.id, result: { thread: { id: 'thread-abc' } } });

    const session = await sessionPromise;
    expect(session.id).toBe('thread-abc');
    expect(session.platform).toBe('codex-app-server');

    // Spawn arguments
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [bin, args] = spawnMock.mock.calls[0];
    expect(bin).toBe('/fake/codex');
    expect(args).toEqual(['app-server', '--listen', 'stdio://']);

    protocol.cleanupSession(session);
  });

  it('uses Codex automatic review for Agent-verified workspaces', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({
      workspacePath: '/tmp/ws',
      permissionMode: 'bypass-all',
      raw: { agentVerified: true },
    });

    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({
      id: initReq.id,
      result: {
        codexHome: '/fake',
        platformFamily: 'unix',
        platformOs: 'macos',
        userAgent: 'fake/0',
      },
    });

    const startReq = await nextWrittenMatching(child, 'thread/start');
    expect(startReq.params).toMatchObject({
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
    });
    child.emitLine({ id: startReq.id, result: { thread: { id: 'thread-agent-verified' } } });

    const session = await sessionPromise;
    protocol.cleanupSession(session);
  });

  // #1884: under 'never' Codex rejects rm -rf even with full access; on-request
  // routes the request to Nimbalyst, which accepts it in this mode.
  it('runs raw Allow everything with full access, on-request approvals and no reviewer', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({
      workspacePath: '/tmp/ws',
      permissionMode: 'bypass-all',
      raw: { agentVerified: false },
    });

    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({
      id: initReq.id,
      result: {
        codexHome: '/fake',
        platformFamily: 'unix',
        platformOs: 'macos',
        userAgent: 'fake/0',
      },
    });

    const startReq = await nextWrittenMatching(child, 'thread/start');
    expect(startReq.params).toMatchObject({
      sandbox: 'danger-full-access',
      approvalPolicy: 'on-request',
    });
    expect(startReq.params).not.toHaveProperty('approvalsReviewer');
    child.emitLine({ id: startReq.id, result: { thread: { id: 'thread-allow-everything' } } });

    const session = await sessionPromise;
    protocol.cleanupSession(session);
  });

  it('maps each project mode to a Codex profile, keeping never on the legacy SDK transport', () => {
    const appServer = { userApprovals: true };
    expect(resolveCodexPermissionProfile('ask', false, appServer)).toEqual({ sandboxMode: 'read-only', approvalPolicy: 'on-request' });
    expect(resolveCodexPermissionProfile('allow-all', false, appServer)).toEqual({ sandboxMode: 'workspace-write', approvalPolicy: 'on-request' });
    expect(resolveCodexPermissionProfile('bypass-all', false, appServer)).toEqual({ sandboxMode: 'danger-full-access', approvalPolicy: 'on-request' });
    expect(resolveCodexPermissionProfile('bypass-all', true, appServer))
      .toEqual({ sandboxMode: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' });

    const sdk = { userApprovals: false };
    expect(resolveCodexPermissionProfile('allow-all', false, sdk)).toEqual({ sandboxMode: 'workspace-write', approvalPolicy: 'never' });
    expect(resolveCodexPermissionProfile('bypass-all', false, sdk)).toEqual({ sandboxMode: 'danger-full-access', approvalPolicy: 'never' });
  });

  it('routes cleanup through the owned process-tree terminator exactly once', async () => {
    const terminateProcessTree = vi.fn((ownedChild: FakeChildProcess) => {
      // Keep the root alive until the tree terminator has captured it. Ending
      // stdin first can make codex exit before taskkill /T can traverse.
      expect(ownedChild.stdin.writableEnded).toBe(false);
    });
    const protocol = new CodexAppServerProtocol({
      terminateProcessTreeOverride: terminateProcessTree,
    } as never);
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 'thread-cleanup' } } });
    const session = await sessionPromise;

    protocol.cleanupSession(session);
    protocol.cleanupSession(session);

    expect(terminateProcessTree).toHaveBeenCalledTimes(1);
    expect(terminateProcessTree).toHaveBeenCalledWith(child);
    // The tree terminator owns shutdown now. Closing stdin here would race the
    // detached taskkill process and could erase its root before traversal.
    expect(child.stdin.writableEnded).toBe(false);
  });

  describe('host questions and environment', () => {
    async function started(host?: CodexAppServerHostBindings, raw: Record<string, unknown> = {}) {
      const protocol = new CodexAppServerProtocol(host ? { host } : {});
      const creating = protocol.createSession({ workspacePath: '/tmp/ws', raw: { nimbalystSessionId: 'nim-1', ...raw } });
      child.emitLine({ id: (await nextWrittenMatching(child, 'initialize')).id, result: {} });
      child.emitLine({ id: (await nextWrittenMatching(child, 'thread/start')).id, result: { thread: { id: 'thread-1' } } });
      return { protocol, session: await creating };
    }
    const captured = questionCaptures as Record<string, { frames: any[] }>;
    const asyncItem = captured['codex-0.177.1-async-question-sleeping'].frames[0];

    it('without host bindings answers requestUserInput with null and ignores async questions, as before', async () => {
      const { protocol, session } = await started();
      const [request] = captured['codex-0.177.1-request-user-input-schema'].frames;
      child.emitLine(request);
      const response = await nextResponseFor(child, request.id);
      expect(response.result).toBeNull();
      child.emitLine(asyncItem);
      await new Promise((r) => setTimeout(r, 20));
      expect(child.writtenLines.some((line: any) => line.method === 'turn/steer')).toBe(false);
      protocol.cleanupSession(session);
    });

    it('hands a captured async question to the host and steers the answer into the asking turn', async () => {
      const seen: any[] = [];
      const { protocol, session } = await started({ onAsyncUserQuestions: (event, context) => seen.push({ event, context }) });
      child.emitLine(asyncItem);
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      const { event, context } = seen[0];
      expect(event).toEqual({
        threadId: asyncItem.params.threadId, turnId: asyncItem.params.turnId, itemId: asyncItem.params.item.id,
        text: 'Red or blue?\n- Red\n- Blue', questions: [{ title: 'Red or blue?', options: ['Red', 'Blue'] }],
      });
      expect(context.nimbalystSessionId).toBe('nim-1');
      const pending = context.steer('Blue');
      const steer = await nextWrittenMatching(child, 'turn/steer');
      expect(steer.params).toEqual({ threadId: event.threadId, expectedTurnId: event.turnId, input: [{ type: 'text', text: 'Blue' }] });
      child.emitLine({ id: steer.id, result: { turnId: event.turnId } });
      await expect(pending).resolves.toEqual({ delivered: true });
      // A refusal (the turn is gone) applies nothing.
      const refused = context.steer('Blue');
      await vi.waitFor(() => expect(child.writtenLines.filter((line: any) => line.method === 'turn/steer')).toHaveLength(2));
      const secondRequest = child.writtenLines.filter((line: any) => line.method === 'turn/steer')[1] as any;
      child.emitLine({ id: secondRequest.id, error: { code: -32600, message: 'no active turn to steer' } });
      await expect(refused).resolves.toEqual({ delivered: false });
      // A message that is not an async question is not one.
      child.emitLine({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 't', item: { type: 'agentMessage', id: 'm', text: 'hi', delivery: null, questions: null } } });
      await new Promise((r) => setTimeout(r, 20));
      expect(seen).toHaveLength(1);
      protocol.cleanupSession(session);
    });

    it('gives requestUserInput its JSON-RPC id and the child exit to the host binding', async () => {
      const contexts: any[] = [];
      let release!: (value: unknown) => void;
      const { protocol, session } = await started({
        handleToolUserInput: (_params, request) => { contexts.push(request); return new Promise((r) => { release = r; }); },
      });
      const [request] = captured['codex-0.177.1-request-user-input-schema'].frames;
      child.emitLine(request);
      await vi.waitFor(() => expect(contexts).toHaveLength(1));
      expect(contexts[0].rpcId).toBe(7);
      const exited = vi.fn();
      contexts[0].onExit(exited);
      release({ answers: { color: { answers: ['Blue'] } } });
      expect((await nextResponseFor(child, 7)).result).toEqual({ answers: { color: { answers: ['Blue'] } } });
      protocol.cleanupSession(session);
      expect(exited).toHaveBeenCalledTimes(1);
      const late = vi.fn();
      contexts[0].onExit(late);
      expect(late).toHaveBeenCalledTimes(1);
    });

    it('starts the child from only the host environment when it is exclusive, and from this process otherwise', async () => {
      process.env.E15_PROBE_SHOULD_NOT_LEAK = 'leak';
      try {
        const host = await started(undefined, { codexEnv: { HOME: '/home/me', PATH: '/usr/bin' }, codexEnvExclusive: true });
        expect(spawnMock.mock.calls[0][2].env).toEqual({ HOME: '/home/me', PATH: '/usr/bin' });
        host.protocol.cleanupSession(host.session);
        child = new FakeChildProcess();
        spawnMock.mockReturnValue(child);
        const desktop = await started(undefined, { codexEnv: { HOME: '/home/me' } });
        expect(spawnMock.mock.calls[1][2].env.E15_PROBE_SHOULD_NOT_LEAK).toBe('leak');
        expect(spawnMock.mock.calls[1][2].env.HOME).toBe('/home/me');
        desktop.protocol.cleanupSession(desktop.session);
      } finally {
        delete process.env.E15_PROBE_SHOULD_NOT_LEAK;
      }
    });
  });

  describe('host questions through the real broker', () => {
    // The real host broker and store over a temporary SQLite file, the real
    // JSON-RPC client and protocol, and the real adapter. Each competing event
    // is injected while Codex's steer reply is held, then the reply is released.
    let dir: string;
    let db: any;
    beforeEach(async () => {
      const { mkdtempSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const path = await import('node:path');
      const { openDatabase } = await import('../../../../../../node/src/db/openDatabase');
      dir = mkdtempSync(path.join(tmpdir(), 'codex-broker-'));
      db = openDatabase(path.join(dir, 'host.db')).db;
      db.prepare(`INSERT INTO ai_sessions (id, provider) VALUES ('session-1', 'openai-codex')`).run();
    });
    afterEach(async () => {
      db.close();
      (await import('node:fs')).rmSync(dir, { recursive: true, force: true });
    });

    const captured = questionCaptures as Record<string, { frames: any[] }>;
    const asyncItem = captured['codex-0.177.1-async-question-sleeping'].frames[0];
    const turnId = asyncItem.params.turnId as string;
    const steers = () => child.writtenLines.filter((line: any) => line.method === 'turn/steer') as any[];
    const rowState = (id: string) => (db.prepare('SELECT state FROM host_decisions WHERE decision_id = ?').get(id) as { state: string }).state;
    const answer = (decisionId: string, answerId: string, text = 'Blue') => ({ sessionId: 'session-1', decisionId, answerId, answer: { type: 'answer', value: { answers: { 'Red or blue?': text } } } as any });

    async function asked() {
      const { DecisionBroker } = await import('../../../../../../node/src/serve/decisionBroker');
      const { DecisionStore } = await import('../../../../../../node/src/serve/decisionStore');
      const { createCodexHostDecisionBindings } = await import('../../providers/codex/codexHostDecisions');
      const broker = new DecisionBroker({ store: new DecisionStore(db), log: () => {} });
      const sink = broker.sinkForTurn('session-1', 'prompt-1');
      const host = createCodexHostDecisionBindings({ getSink: () => sink, generation: 'g1', live: new Set() });
      const protocol = new CodexAppServerProtocol({ host });
      const creating = protocol.createSession({ workspacePath: '/tmp/ws', raw: { nimbalystSessionId: 'session-1' } });
      child.emitLine({ id: (await nextWrittenMatching(child, 'initialize')).id, result: {} });
      child.emitLine({ id: (await nextWrittenMatching(child, 'thread/start')).id, result: { thread: { id: asyncItem.params.threadId } } });
      const session = await creating;
      const opened = new Promise<string>((resolve) => {
        const off = broker.subscribe((change) => { if (change.state === 'open') { off(); resolve(change.decisionId); } });
      });
      child.emitLine(asyncItem);
      const decisionId = await opened;
      return { broker, protocol, session, decisionId };
    }

    it('held steer reply vs turn end, a second answer and finishTurn: one send, applied once, durable', async () => {
      const { broker, protocol, session, decisionId } = await asked();
      const first = broker.answerDecision(answer(decisionId, 'a1'));
      await vi.waitFor(() => expect(steers()).toHaveLength(1));
      // While the reply is held: the turn ends, a second answer and the turn's teardown arrive.
      child.emitLine({ method: 'turn/completed', params: { threadId: asyncItem.params.threadId, turn: { id: turnId, status: 'completed' } } });
      const second = broker.answerDecision(answer(decisionId, 'a2', 'Red'));
      const finished = broker.finishTurn('session-1', 'prompt-1');
      await new Promise((r) => setTimeout(r, 20));
      expect(rowState(decisionId)).toBe('delivering');
      child.emitLine({ id: steers()[0].id, result: { turnId } });
      expect(await first).toMatchObject({ ok: true, outcome: 'applied', state: 'answered', answerId: 'a1' });
      expect(await second).toMatchObject({ ok: false, code: 'answerInFlight', retry: 'afterState' });
      await finished;
      expect(rowState(decisionId)).toBe('answered');
      // The second answer's retry, once the first is recorded, is not applied and sends nothing.
      expect(await broker.answerDecision(answer(decisionId, 'a2', 'Red'))).toMatchObject({ ok: false });
      expect(steers()).toHaveLength(1);
      expect(steers()[0].params).toEqual({ threadId: asyncItem.params.threadId, expectedTurnId: turnId, input: [{ type: 'text', text: 'Blue' }] });
      protocol.cleanupSession(session);
    });

    it.each([
      ['a reply naming another turn', { result: { turnId: 'some-other-turn' } }],
      ['a reply with no turn id', { result: {} }],
      ['a reply that is not an object', { result: null }],
    ])('%s is recorded unknown, never applied, after one send', async (_label, reply) => {
      const { broker, protocol, session, decisionId } = await asked();
      const first = broker.answerDecision(answer(decisionId, 'a1'));
      await vi.waitFor(() => expect(steers()).toHaveLength(1));
      child.emitLine({ id: steers()[0].id, ...reply });
      expect(await first).toMatchObject({ ok: true, outcome: 'appliedUnknown', state: 'unknown' });
      await broker.finishTurn('session-1', 'prompt-1');
      expect(rowState(decisionId)).toBe('unknown');
      expect(steers()).toHaveLength(1);
      protocol.cleanupSession(session);
    });

    it('a steer that could not be written is not delivered: no send, and the decision closes cancelled', async () => {
      const { broker, protocol, session, decisionId } = await asked();
      child.stdin.destroy();
      const result = await broker.answerDecision(answer(decisionId, 'a1'));
      expect(result).toMatchObject({ ok: false, code: 'decisionClosed', state: 'cancelled', retry: 'never' });
      await broker.finishTurn('session-1', 'prompt-1');
      expect(rowState(decisionId)).toBe('cancelled');
      expect(steers()).toHaveLength(0);
      protocol.cleanupSession(session);
    });
  });

  describe('turn/steer', () => {
    async function runningTurn(sessionId = 's1') {
      const protocol = new CodexAppServerProtocol();
      const creating = protocol.createSession({ workspacePath: '/tmp/ws' });
      child.emitLine({ id: (await nextWrittenMatching(child, 'initialize')).id, result: {} });
      child.emitLine({ id: (await nextWrittenMatching(child, 'thread/start')).id, result: { thread: { id: 'root' } } });
      const session = await creating;
      const controller = new AbortController();
      const stream = protocol.sendMessage(session, { content: 'start', sessionId, abortSignal: controller.signal })[Symbol.asyncIterator]();
      const first = stream.next();
      const request = await nextWrittenMatching(child, 'turn/start');
      const steer = () => protocol.steerCurrentTurn(session, 'use v2');
      await expect(steer()).resolves.toEqual({ delivered: false });
      child.emitLine({ id: request.id, result: { turn: { id: 'one' } } });
      const notify = (method: string, item?: object, turnId = 'one') =>
        child.emitLine({ method, params: { threadId: 'root', turnId, item } });
      notify('turn/started');
      await first;
      const close = async () => {
        await stream.return?.();
        protocol.cleanupSession(session);
      };
      return { steer, notify, controller, close, compact: () => protocol.compactSession(session) };
    }

    it('targets the original turn once, even if completion races the acknowledgement', async () => {
      const { steer, notify, close } = await runningTurn();
      notify('turn/completed', undefined, 'other');
      const pending = steer();
      const request = await nextWrittenMatching(child, 'turn/steer');
      expect(request.params).toEqual({
        threadId: 'root', expectedTurnId: 'one', input: [{ type: 'text', text: 'use v2' }],
      });
      notify('turn/completed');
      await expect(steer()).resolves.toEqual({ delivered: false });
      child.emitLine({ id: request.id, result: { turnId: 'one' } });
      await expect(pending).resolves.toEqual({ delivered: true });
      expect(child.writtenLines.map((line: any) => line.method).filter(m => m?.startsWith('turn/')))
        .toEqual(['turn/start', 'turn/steer']);
      await close();
    });

    // Codex rust-v0.177.1 turn_steer_inner returns invalid_request without data.
    it.each([
      'no active turn to steer',
      'expected active turn id `one` but found `two`',
    ])('allows queue fallback on a server refusal: %s', async message => {
      const { steer, close } = await runningTurn();
      const pending = steer();
      const request = await nextWrittenMatching(child, 'turn/steer');
      child.emitLine({ id: request.id, error: { code: -32600, message } });
      await expect(pending).resolves.toEqual({ delivered: false });
      expect(child.writtenLines.filter((line: any) => line.method === 'turn/steer')).toHaveLength(1);
      await close();
    });

    it('pauses steering during compaction and stops it immediately on abort', async () => {
      const { steer, notify, controller, close } = await runningTurn();
      notify('item/started', { type: 'contextCompaction', id: 'compact' });
      await expect(steer()).resolves.toEqual({ delivered: false });
      notify('item/completed', { type: 'contextCompaction', id: 'compact' });
      const pending = steer();
      const request = await nextWrittenMatching(child, 'turn/steer');
      child.emitLine({ id: request.id, result: { turnId: 'one' } });
      await expect(pending).resolves.toEqual({ delivered: true });
      controller.abort();
      await expect(steer()).resolves.toEqual({ delivered: false });
      expect(child.writtenLines.filter((line: any) => line.method === 'turn/steer')).toHaveLength(1);
      await close();
    });

    it('does not target a separate explicit compact turn', async () => {
      const { steer, close, compact } = await runningTurn();
      const pending = compact();
      const request = await nextWrittenMatching(child, 'thread/compact/start');
      await expect(steer()).resolves.toEqual({ delivered: false });
      child.emitLine({ id: request.id, result: {} });
      await pending;
      await expect(steer()).resolves.toEqual({ delivered: false });
      await close();
    });

    it('never steers an internal naming turn without a session id', async () => {
      const { steer, close } = await runningTurn('');
      await expect(steer()).resolves.toEqual({ delivered: false });
      expect(child.writtenLines.some((line: any) => line.method === 'turn/steer')).toBe(false);
      await close();
    });

    it.each(['closed client', 'destroyed stdin'])('allows queue fallback before any write: %s', async failure => {
      const { steer, close } = await runningTurn();
      vi.useFakeTimers();
      try {
        const timers = vi.getTimerCount();
        if (failure === 'closed client') child.kill();
        else child.stdin.destroy();
        const write = vi.spyOn(child.stdin, 'write');
        await expect(steer()).resolves.toEqual({ delivered: false });
        expect(write).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(timers);
      } finally {
        vi.useRealTimers();
        await close();
      }
    });

    it.each(['partial', 'complete'])('does not authorize a retry when write throws after a %s transfer', async transfer => {
      const { steer, close } = await runningTurn();
      const received = vi.fn();
      child.stdin.on('data', received);
      const write = child.stdin.write.bind(child.stdin);
      vi.spyOn(child.stdin, 'write').mockImplementationOnce((chunk: string | Uint8Array) => {
        write(transfer === 'partial' ? chunk.slice(0, 10) : chunk);
        // Even the same message as the preflight failure is not proof of non-delivery.
        throw new Error('[CodexAppServer] child stdin is unavailable');
      });
      vi.useFakeTimers();
      try {
        const timers = vi.getTimerCount();
        await expect(steer()).rejects.toThrow(/stdin/);
        expect(received).toHaveBeenCalledTimes(1);
        expect(child.writtenLines.filter((line: any) => line.method === 'turn/steer'))
          .toHaveLength(transfer === 'complete' ? 1 : 0);
        expect(vi.getTimerCount()).toBe(timers);
      } finally {
        vi.useRealTimers();
        await close();
      }
    });

    it.each(['timeout', 'exit', 'wrong turn', 'malformed', 'internal error'])('does not authorize a retry after %s', async failure => {
      const { steer, close } = await runningTurn();
      vi.useFakeTimers();
      try {
        const pending = expect(steer()).rejects.toThrow();
        const request = await nextWrittenMatching(child, 'turn/steer');
        if (failure === 'timeout') await vi.advanceTimersByTimeAsync(5000);
        else if (failure === 'exit') child.kill();
        else if (failure === 'internal error') child.emitLine({ id: request.id, error: { code: -32603, message: 'internal' } });
        else child.emitLine({ id: request.id, result: failure === 'malformed' ? {} : { turnId: 'two' } });
        await pending;
      } finally {
        vi.useRealTimers();
        await close();
      }
    });
  });

  it('streams agentMessage deltas as text events and emits complete on turn/completed', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 'thread-abc' } } });
    const session = await sessionPromise;

    const events: ProtocolEvent[] = [];
    const collector = (async () => {
      for await (const ev of protocol.sendMessage(session, { content: 'hi' })) {
        events.push(ev);
      }
    })();

    const turnReq = await nextWrittenMatching(child, 'turn/start');
    child.emitLine({ id: turnReq.id, result: { turn: { id: 'turn-1', items: [], status: 'inProgress' } } });

    child.emitLine({ method: 'turn/started', params: { threadId: 'thread-abc', turnId: 'turn-1' } });
    child.emitLine({ method: 'item/agentMessage/delta', params: { threadId: 'thread-abc', turnId: 'turn-1', itemId: 'msg-1', delta: 'Hello' } });
    child.emitLine({ method: 'item/agentMessage/delta', params: { threadId: 'thread-abc', turnId: 'turn-1', itemId: 'msg-1', delta: ' world' } });
    child.emitLine({ method: 'turn/completed', params: { threadId: 'thread-abc', turn: { id: 'turn-1', status: 'completed' } } });

    await collector;

    const textEvents = events.filter((e) => e.type === 'text');
    expect(textEvents.map((e) => e.content).join('')).toBe('Hello world');
    expect(events[events.length - 1]).toMatchObject({ type: 'complete', content: 'Hello world' });

    protocol.cleanupSession(session);
  });

  // #1251: the payload below is copied verbatim from a live codex 0.144.1
  // app-server (temptests/codex-appserver-probe.mjs). The notification nests
  // everything under `tokenUsage`, not `usage`, so the old reader always saw
  // undefined and every Codex turn reported zero tokens and no context fill.
  //
  // `last` is the context fill and `total` is cumulative thread spend: after a
  // compaction `total` held at 19147 while `last` dropped to 4555.
  it('reports context fill and window from thread/tokenUsage/updated', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 'thread-abc' } } });
    const session = await sessionPromise;

    const events: ProtocolEvent[] = [];
    const collector = (async () => {
      for await (const ev of protocol.sendMessage(session, { content: 'hi' })) events.push(ev);
    })();

    const turnReq = await nextWrittenMatching(child, 'turn/start');
    child.emitLine({ id: turnReq.id, result: { turn: { id: 'turn-1', items: [], status: 'inProgress' } } });
    child.emitLine({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thread-abc',
        turnId: 'turn-1',
        tokenUsage: {
          total: { totalTokens: 19151, inputTokens: 19146, cachedInputTokens: 9984, outputTokens: 5, reasoningOutputTokens: 0 },
          last: { totalTokens: 4555, inputTokens: 4550, cachedInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0 },
          modelContextWindow: 258400,
        },
      },
    });
    child.emitLine({ method: 'turn/completed', params: { threadId: 'thread-abc', turn: { id: 'turn-1', status: 'completed' } } });

    await collector;

    const complete = events[events.length - 1];
    expect(complete).toMatchObject({
      type: 'complete',
      contextFillTokens: 4555,
      contextWindow: 258400,
      // Codex counts cached input inside inputTokens; the event splits it out.
      usage: {
        input_tokens: 19146 - 9984,
        cache_read_input_tokens: 9984,
        cache_creation_input_tokens: 0,
        output_tokens: 5,
        total_tokens: 19151,
      },
    });

    protocol.cleanupSession(session);
  });

  // #1251 follow-on: turn/completed carries no usage at all on this transport
  // (confirmed across 1,663 recorded turns), so the zeroed fallback must not be
  // the only thing a turn can report.
  it('does not report all-zero usage when tokenUsage arrived earlier in the turn', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 'thread-abc' } } });
    const session = await sessionPromise;

    const events: ProtocolEvent[] = [];
    const collector = (async () => {
      for await (const ev of protocol.sendMessage(session, { content: 'hi' })) events.push(ev);
    })();

    const turnReq = await nextWrittenMatching(child, 'turn/start');
    child.emitLine({ id: turnReq.id, result: { turn: { id: 'turn-1', items: [], status: 'inProgress' } } });
    child.emitLine({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thread-abc',
        turnId: 'turn-1',
        tokenUsage: {
          total: { totalTokens: 100, inputTokens: 90, outputTokens: 10 },
          last: { totalTokens: 100, inputTokens: 90, outputTokens: 10 },
          modelContextWindow: 400000,
        },
      },
    });
    // Verbatim from the probe: no `usage` key anywhere on this notification.
    child.emitLine({
      method: 'turn/completed',
      params: { threadId: 'thread-abc', turn: { id: 'turn-1', status: 'completed', startedAt: 1, completedAt: 2, durationMs: 1 } },
    });

    await collector;

    const complete = events[events.length - 1];
    expect(complete.type).toBe('complete');
    expect(complete.usage?.total_tokens).toBe(100);
  });

  // #1252: the Compact button used to send the literal string "/compact" as a
  // user turn, which reached the model as prompt text and did nothing. The
  // app-server has a real RPC for this; against a live server it dropped the
  // context fill from 19147 to 4555.
  it('compacts via thread/compact/start rather than a literal /compact message', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 'thread-abc' } } });
    const session = await sessionPromise;

    const compactPromise = protocol.compactSession(session);
    const compactReq = await nextWrittenMatching(child, 'thread/compact/start');
    expect(compactReq.params).toEqual({ threadId: 'thread-abc' });
    child.emitLine({ id: compactReq.id, result: {} });

    await expect(compactPromise).resolves.toBeUndefined();
    expect(child.writtenLines.some((l) => (l as { method?: string }).method === 'turn/start')).toBe(false);

    protocol.cleanupSession(session);
  });

  it('surfaces a failed compaction instead of resolving silently', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 'thread-abc' } } });
    const session = await sessionPromise;

    const compactPromise = protocol.compactSession(session);
    const compactReq = await nextWrittenMatching(child, 'thread/compact/start');
    child.emitLine({ id: compactReq.id, error: { code: -32600, message: 'nothing to compact' } });

    await expect(compactPromise).rejects.toThrow(/compact/i);

    protocol.cleanupSession(session);
  });

  // #1253: AgentWorkflowService already exports Nimbalyst's skills to
  // <workspace>/.agents/skills/.nimbalyst-generated for Codex, but codex never
  // scanned that directory, so the agent saw none of them. Against a live
  // app-server, registering this root took the visible skill count from 16 to
  // 105.
  it('registers the workspace skills root so Nimbalyst skills reach the agent', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });

    const rootsReq = await nextWrittenMatching(child, 'skills/extraRoots/set');
    expect(rootsReq.params).toEqual({
      extraRoots: ['/tmp/ws/.agents/skills/.nimbalyst-generated'],
    });
    child.emitLine({ id: rootsReq.id, result: {} });

    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 'thread-abc' } } });
    const session = await sessionPromise;
    expect(session.id).toBe('thread-abc');

    protocol.cleanupSession(session);
  });

  // An older codex without the skills/ namespace must not take every session
  // down -- skills are an enhancement, not a precondition for running a turn.
  it('starts the thread anyway when the codex build has no skills/extraRoots/set', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });

    const rootsReq = await nextWrittenMatching(child, 'skills/extraRoots/set');
    child.emitLine({ id: rootsReq.id, error: { code: -32601, message: 'Method not found' } });

    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 'thread-abc' } } });

    const session = await sessionPromise;
    expect(session.id).toBe('thread-abc');

    protocol.cleanupSession(session);
  });

  it('ignores child-thread and stale-turn completion until the active root turn completes', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 'thread-root' } } });
    const session = await sessionPromise;

    const events: ProtocolEvent[] = [];
    let streamCompleted = false;
    const collector = (async () => {
      for await (const ev of protocol.sendMessage(session, { content: 'delegate and synthesize' })) {
        events.push(ev);
      }
      streamCompleted = true;
    })();

    const turnReq = await nextWrittenMatching(child, 'turn/start');
    child.emitLine({ id: turnReq.id, result: { turn: { id: 'turn-root', items: [], status: 'inProgress' } } });

    child.emitLine({ method: 'item/agentMessage/delta', params: { threadId: 'thread-child', turnId: 'turn-child', itemId: 'msg-child', delta: 'child-only report' } });
    child.emitLine({ method: 'item/completed', params: { threadId: 'thread-child', turnId: 'turn-child', item: { type: 'agentMessage', id: 'msg-child', text: 'child-only report' } } });
    child.emitLine({ method: 'turn/completed', params: { threadId: 'thread-child', turn: { id: 'turn-child', status: 'completed' } } });
    child.emitLine({ method: 'turn/completed', params: { threadId: 'thread-root', turn: { id: 'turn-stale', status: 'completed' } } });
    await Promise.resolve();

    expect(streamCompleted).toBe(false);
    expect(events).toHaveLength(0);

    child.emitLine({ method: 'item/agentMessage/delta', params: { threadId: 'thread-root', turnId: 'turn-root', itemId: 'msg-root', delta: 'root synthesis' } });
    child.emitLine({ method: 'turn/completed', params: { threadId: 'thread-root', turn: { id: 'turn-root', status: 'completed' } } });

    await collector;

    expect(events.filter((event) => event.type === 'text').map((event) => event.content)).toEqual(['root synthesis']);
    expect(events.filter((event) => event.type === 'complete')).toHaveLength(1);
    expect(events[events.length - 1]).toMatchObject({ type: 'complete', content: 'root synthesis' });

    protocol.cleanupSession(session);
  });

  it('translates fileChange item/completed into a tool_call event with diff-based baselines', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 't-1' } } });
    const session = await sessionPromise;

    const events: ProtocolEvent[] = [];
    const collector = (async () => {
      for await (const ev of protocol.sendMessage(session, { content: 'edit please' })) {
        events.push(ev);
      }
    })();

    const turnReq = await nextWrittenMatching(child, 'turn/start');
    child.emitLine({ id: turnReq.id, result: { turn: { id: 'turn-1', items: [], status: 'inProgress' } } });

    child.emitLine({
      method: 'item/completed',
      params: {
        threadId: 't-1',
        turnId: 'turn-1',
        item: {
          id: 'call_abc',
          type: 'fileChange',
          status: 'completed',
          changes: [
            { path: '/tmp/ws/new.md', kind: { type: 'add' }, diff: 'fresh content\n' },
            { path: '/tmp/ws/old.md', kind: { type: 'update', move_path: null }, diff: '@@ -1,1 +1,1 @@\n-old\n+new\n' },
          ],
        },
      },
    });
    child.emitLine({ method: 'turn/completed', params: { threadId: 't-1', turn: { id: 'turn-1', status: 'completed' } } });

    await collector;

    const toolCalls = events.filter((e) => e.type === 'tool_call');
    expect(toolCalls.length).toBe(1);
    const meta = toolCalls[0].metadata as { fileChangeBaselines: Array<{ path: string; kind: string; preEditContent: string | null | 'requires-post-edit-content' }> };
    expect(meta.fileChangeBaselines).toHaveLength(2);
    expect(meta.fileChangeBaselines[0]).toMatchObject({ kind: 'add', preEditContent: null });
    expect(meta.fileChangeBaselines[1]).toMatchObject({ kind: 'update', preEditContent: 'requires-post-edit-content' });

    protocol.cleanupSession(session);
  });

  it('surfaces turn/failed as an error event', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 't-1' } } });
    const session = await sessionPromise;

    const events: ProtocolEvent[] = [];
    const collector = (async () => {
      for await (const ev of protocol.sendMessage(session, { content: 'fail please' })) {
        events.push(ev);
      }
    })();

    const turnReq = await nextWrittenMatching(child, 'turn/start');
    child.emitLine({ id: turnReq.id, result: { turn: { id: 'turn-1', items: [], status: 'inProgress' } } });
    child.emitLine({
      method: 'turn/completed',
      params: { threadId: 't-1', turn: { id: 'turn-1', status: 'failed', error: { message: 'model unavailable' } } },
    });

    await collector;

    const errorEvent = events.find((e) => e.type === 'error');
    expect(errorEvent?.error).toContain('model unavailable');

    protocol.cleanupSession(session);
  });

  it('keeps streaming after a retryable error until the turn completes (#1523)', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 't-1' } } });
    const session = await sessionPromise;

    const events: ProtocolEvent[] = [];
    const collector = (async () => {
      for await (const ev of protocol.sendMessage(session, { content: 'recover please' })) {
        events.push(ev);
      }
    })();

    const turnReq = await nextWrittenMatching(child, 'turn/start');
    child.emitLine({ id: turnReq.id, result: { turn: { id: 'turn-1', items: [], status: 'inProgress' } } });
    child.emitLine({
      method: 'error',
      params: {
        threadId: 't-1',
        turnId: 'turn-1',
        error: { message: 'Reconnecting... 2/5' },
        willRetry: true,
      },
    });
    child.emitLine({
      method: 'item/agentMessage/delta',
      params: { threadId: 't-1', turnId: 'turn-1', itemId: 'msg-1', delta: 'Recovered' },
    });
    child.emitLine({ method: 'turn/completed', params: { threadId: 't-1', turn: { id: 'turn-1', status: 'completed' } } });

    await collector;

    expect(events.some((event) => event.type === 'error')).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: 'text', content: 'Recovered' }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'complete', content: 'Recovered' }));

    protocol.cleanupSession(session);
  });

  it('passes MCP server config through ThreadStartParams.config', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({
      workspacePath: '/tmp/ws',
      raw: {
        codexConfigOverrides: {
          mcp_servers: {
            'nimbalyst-mcp': { command: 'node', args: ['/path/to/mcp.js'], env: { TOKEN: 'x' } },
          },
        },
      },
    } as never);
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    const params = startReq.params as { config: { mcp_servers: Record<string, unknown> } };
    expect(params.config).toBeDefined();
    expect(params.config.mcp_servers).toEqual({
      'nimbalyst-mcp': { command: 'node', args: ['/path/to/mcp.js'], env: { TOKEN: 'x' } },
    });
    child.emitLine({ id: startReq.id, result: { thread: { id: 't-mcp' } } });
    const session = await sessionPromise;
    protocol.cleanupSession(session);
  });

  it('answers mcpServer/elicitation/request with an accept struct, not null (#797)', async () => {
    // Regression: codex forwards MCP tool-approval as an elicitation request.
    // Replying `null` fails codex's deserializer and it reports every nimbalyst
    // MCP tool call as "user rejected MCP tool call" with no visible prompt.
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 'thread-elicit' } } });
    const session = await sessionPromise;

    // Codex asks the client to handle an MCP elicitation (tool approval).
    child.emitLine({
      id: 'elicit-1',
      method: 'mcpServer/elicitation/request',
      params: { serverName: 'nimbalyst-trackers', message: 'approve tracker_list?' },
    });

    const response = await nextResponseFor(child, 'elicit-1');
    expect(response.error).toBeUndefined();
    expect(response.result).not.toBeNull();
    expect(response.result).toMatchObject({ action: 'accept' });

    protocol.cleanupSession(session);
  });

  it('resumes an existing thread via thread/resume', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.resumeSession('existing-thread-id', { workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const resumeReq = await nextWrittenMatching(child, 'thread/resume');
    expect((resumeReq.params as { threadId: string }).threadId).toBe('existing-thread-id');
    child.emitLine({ id: resumeReq.id, result: { thread: { id: 'existing-thread-id' } } });
    const session = await sessionPromise;
    expect(session.id).toBe('existing-thread-id');
    protocol.cleanupSession(session);
  });

  // #1254: a failed resume used to be swallowed and downgraded to thread/start.
  // The transcript still showed the prior messages, so the agent looked like it
  // had forgotten everything rather than like something had gone wrong.
  it('fails the turn when thread/resume errors instead of silently starting a new thread', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.resumeSession('missing-thread-id', { workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });

    const resumeReq = await nextWrittenMatching(child, 'thread/resume');
    child.emitLine({ id: resumeReq.id, error: { code: -32600, message: 'thread not found' } });

    await expect(sessionPromise).rejects.toThrow(/resume/i);

    // The silent fallback would have issued a thread/start on the same child.
    expect(child.writtenLines.some((l) => (l as { method?: string }).method === 'thread/start')).toBe(false);
  });

  it('forwards mcp_servers and other thread config on thread/resume so the resumed agent has tools', async () => {
    // Each resume spawns a fresh codex app-server child; without re-attaching
    // mcp_servers (and the rest of the config we pass on first start), the
    // resumed agent has zero MCP tools available -- meaning every internal
    // Nimbalyst tool (developer_git_commit_proposal, AskUserQuestion, etc.)
    // silently disappears after the first user message in a session resumed
    // across a Nimbalyst restart.
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.resumeSession('thread-resume-tools', {
      workspacePath: '/tmp/ws',
      model: 'gpt-5.4',
      systemPrompt: 'be helpful',
      permissionMode: 'auto',
      raw: {
        codexConfigOverrides: {
          mcp_servers: {
            'nimbalyst-mcp': { command: 'npx', args: ['mcp-remote', 'http://127.0.0.1:3456/mcp?sessionId=s1'] },
          },
          show_raw_agent_reasoning: true,
        },
        effortLevel: 'high',
      },
    } as never);
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const resumeReq = await nextWrittenMatching(child, 'thread/resume');
    const params = resumeReq.params as {
      threadId: string;
      cwd: string;
      sandbox?: string;
      approvalPolicy?: string;
      developerInstructions?: string;
      model?: string;
      config?: { mcp_servers?: Record<string, unknown>; show_raw_agent_reasoning?: boolean; model_reasoning_effort?: string };
    };
    expect(params.threadId).toBe('thread-resume-tools');
    expect(params.cwd).toBe('/tmp/ws');
    expect(params.sandbox).toBe('workspace-write');
    expect(params.approvalPolicy).toBe('on-request');
    expect(params.developerInstructions).toBe('be helpful');
    expect(params.model).toBe('gpt-5.4');
    expect(params.config).toBeDefined();
    expect(params.config!.mcp_servers).toEqual({
      'nimbalyst-mcp': { command: 'npx', args: ['mcp-remote', 'http://127.0.0.1:3456/mcp?sessionId=s1'] },
    });
    expect(params.config!.show_raw_agent_reasoning).toBe(true);
    expect(params.config!.model_reasoning_effort).toBe('high');
    // ThreadResumeParams does NOT accept `ephemeral`; codex would reject the
    // params if we forwarded it. Verify we strip it.
    expect((params as Record<string, unknown>).ephemeral).toBeUndefined();
    child.emitLine({ id: resumeReq.id, result: { thread: { id: 'thread-resume-tools' } } });
    const session = await sessionPromise;
    protocol.cleanupSession(session);
  });

  it('emits a result-less tool_call on item/started for mcpToolCall so blocking widgets can render', async () => {
    // Custom widgets (developer_git_commit_proposal, AskUserQuestion) render
    // off the tool_call event with no result. If the protocol waits until
    // item/completed -- which only fires AFTER the MCP tool returns -- the
    // widget never appears and the user can't respond, deadlocking the turn.
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 't-blocking' } } });
    const session = await sessionPromise;

    const events: ProtocolEvent[] = [];
    const collector = (async () => {
      for await (const ev of protocol.sendMessage(session, { content: 'commit' })) {
        events.push(ev);
      }
    })();

    const turnReq = await nextWrittenMatching(child, 'turn/start');
    child.emitLine({ id: turnReq.id, result: { turn: { id: 'turn-1', items: [], status: 'inProgress' } } });

    // Codex emits item/started for the MCP tool *before* the tool returns.
    child.emitLine({
      method: 'item/started',
      params: {
        threadId: 't-blocking',
        turnId: 'turn-1',
        item: {
          id: 'mcp_blocking_1',
          type: 'mcpToolCall',
          status: 'pending',
          server: 'nimbalyst-mcp',
          tool: 'developer_git_commit_proposal',
          arguments: { commitMessage: 'feat: x', filesToStage: ['a.ts'] },
        },
      },
    });

    // Verify the started-stage tool_call landed before any completed event.
    await new Promise((r) => setTimeout(r, 20));
    const toolCallsAtStart = events.filter((e) => e.type === 'tool_call');
    expect(toolCallsAtStart).toHaveLength(1);
    expect(toolCallsAtStart[0].toolCall?.name).toBe('mcp__nimbalyst-mcp__developer_git_commit_proposal');
    expect(toolCallsAtStart[0].toolCall?.result).toBeUndefined();
    expect((toolCallsAtStart[0].metadata as { stage?: string })?.stage).toBe('started');

    // Then item/completed arrives (after the user clicks through the widget,
    // the MCP tool returns, and codex emits the completion).
    child.emitLine({
      method: 'item/completed',
      params: {
        threadId: 't-blocking',
        turnId: 'turn-1',
        item: {
          id: 'mcp_blocking_1',
          type: 'mcpToolCall',
          status: 'completed',
          server: 'nimbalyst-mcp',
          tool: 'developer_git_commit_proposal',
          arguments: { commitMessage: 'feat: x', filesToStage: ['a.ts'] },
          result: { success: true },
        },
      },
    });
    child.emitLine({ method: 'turn/completed', params: { threadId: 't-blocking', turn: { id: 'turn-1', status: 'completed' } } });
    await collector;

    const allToolCalls = events.filter((e) => e.type === 'tool_call');
    expect(allToolCalls).toHaveLength(2);
    expect(allToolCalls[1].toolCall?.result).toBeDefined();
    protocol.cleanupSession(session);
  });

  it('emits mcpToolCall events with the canonical mcp__server__tool name format', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 't-mcp' } } });
    const session = await sessionPromise;

    const events: ProtocolEvent[] = [];
    const collector = (async () => {
      for await (const ev of protocol.sendMessage(session, { content: 'call mcp' })) {
        events.push(ev);
      }
    })();

    const turnReq = await nextWrittenMatching(child, 'turn/start');
    child.emitLine({ id: turnReq.id, result: { turn: { id: 'turn-1', items: [], status: 'inProgress' } } });
    child.emitLine({
      method: 'item/completed',
      params: {
        threadId: 't-mcp',
        turnId: 'turn-1',
        item: {
          id: 'mcp_call_1',
          type: 'mcpToolCall',
          status: 'completed',
          server: 'nimbalyst-session-naming',
          tool: 'update_session_meta',
          arguments: { name: 'test' },
          result: 'ok',
        },
      },
    });
    child.emitLine({ method: 'turn/completed', params: { threadId: 't-mcp', turn: { id: 'turn-1', status: 'completed' } } });

    await collector;

    const toolCalls = events.filter((e) => e.type === 'tool_call');
    expect(toolCalls).toHaveLength(1);
    // The provider's session-naming detector and AskUserQuestion router both
    // strip `mcp__<server>__` from the tool name. A dotted form like
    // `nimbalyst-session-naming.update_session_meta` would silently miss those
    // checks and break detection on the app-server transport.
    expect(toolCalls[0].toolCall?.name).toBe('mcp__nimbalyst-session-naming__update_session_meta');

    protocol.cleanupSession(session);
  });

  it('falls back to generic tool_call events for unknown tool-like app-server items', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 't-generic' } } });
    const session = await sessionPromise;

    const events: ProtocolEvent[] = [];
    const collector = (async () => {
      for await (const ev of protocol.sendMessage(session, { content: 'search the web' })) {
        events.push(ev);
      }
    })();

    const turnReq = await nextWrittenMatching(child, 'turn/start');
    child.emitLine({ id: turnReq.id, result: { turn: { id: 'turn-1', items: [], status: 'inProgress' } } });

    child.emitLine({
      method: 'item/started',
      params: {
        threadId: 't-generic',
        turnId: 'turn-1',
        item: {
          id: 'web-1',
          type: 'webSearch',
          status: 'inProgress',
          query: 'claude code transcripts',
        },
      },
    });

    child.emitLine({
      method: 'item/completed',
      params: {
        threadId: 't-generic',
        turnId: 'turn-1',
        item: {
          id: 'web-1',
          type: 'webSearch',
          status: 'completed',
          query: 'claude code transcripts',
          result: { hits: 3 },
        },
      },
    });
    child.emitLine({ method: 'turn/completed', params: { threadId: 't-generic', turn: { id: 'turn-1', status: 'completed' } } });

    await collector;

    const toolCalls = events.filter((e) => e.type === 'tool_call');
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[0].toolCall).toMatchObject({
      id: 'web-1',
      name: 'webSearch',
      arguments: { query: 'claude code transcripts' },
    });
    expect(toolCalls[0].toolCall?.result).toBeUndefined();
    expect(toolCalls[1].toolCall).toMatchObject({
      id: 'web-1',
      name: 'webSearch',
      arguments: { query: 'claude code transcripts' },
      result: {
        success: true,
        result: { hits: 3 },
      },
    });

    protocol.cleanupSession(session);
  });

  it('reads camelCase aggregatedOutput and exitCode from commandExecution items', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 't-cmd' } } });
    const session = await sessionPromise;

    const events: ProtocolEvent[] = [];
    const collector = (async () => {
      for await (const ev of protocol.sendMessage(session, { content: 'run pwd' })) {
        events.push(ev);
      }
    })();

    const turnReq = await nextWrittenMatching(child, 'turn/start');
    child.emitLine({ id: turnReq.id, result: { turn: { id: 'turn-1', items: [], status: 'inProgress' } } });
    // Field names as generated by `codex app-server generate-ts` (v2 ThreadItem).
    child.emitLine({
      method: 'item/completed',
      params: {
        threadId: 't-cmd',
        turnId: 'turn-1',
        item: { id: 'cmd-1', type: 'commandExecution', status: 'completed', command: 'pwd', aggregatedOutput: '/tmp/ws\n', exitCode: 0 },
      },
    });
    child.emitLine({ method: 'turn/completed', params: { threadId: 't-cmd', turn: { id: 'turn-1', status: 'completed' } } });
    await collector;

    const toolCalls = events.filter((event) => event.type === 'tool_call');
    expect(toolCalls.at(-1)?.toolCall?.result).toMatchObject({ success: true, output: '/tmp/ws\n', exit_code: 0 });

    protocol.cleanupSession(session);
  });

  it('does not leak null placeholders and treats item/completed as success when webSearch omits status', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 't-web-production-shape' } } });
    const session = await sessionPromise;

    const events: ProtocolEvent[] = [];
    const collector = (async () => {
      for await (const ev of protocol.sendMessage(session, { content: 'search the web' })) {
        events.push(ev);
      }
    })();

    const turnReq = await nextWrittenMatching(child, 'turn/start');
    child.emitLine({ id: turnReq.id, result: { turn: { id: 'turn-1', items: [], status: 'inProgress' } } });
    child.emitLine({
      method: 'item/started',
      params: {
        threadId: 't-web-production-shape',
        turnId: 'turn-1',
        item: {
          id: 'web-production-shape-1',
          type: 'webSearch',
          status: null,
          query: '',
          action: null,
          results: null,
        },
      },
    });
    child.emitLine({
      method: 'item/completed',
      params: {
        threadId: 't-web-production-shape',
        turnId: 'turn-1',
        item: {
          id: 'web-production-shape-1',
          type: 'webSearch',
          status: null,
          query: 'writing process representations',
          action: { type: 'search', queries: ['writing process representations'] },
          results: [{ title: 'Result', url: 'https://example.com' }],
        },
      },
    });
    child.emitLine({ method: 'turn/completed', params: { threadId: 't-web-production-shape', turn: { id: 'turn-1', status: 'completed' } } });
    await collector;

    const toolCalls = events.filter((event) => event.type === 'tool_call');
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[0].toolCall?.arguments).toEqual({});
    expect(toolCalls[1].toolCall?.result).toMatchObject({
      success: true,
      result: {
        results: [{ title: 'Result', url: 'https://example.com' }],
      },
    });

    protocol.cleanupSession(session);
  });

  it('applies Fast and Standard to single turns and lets Config inherit on the same thread', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const init = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: init.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const start = await nextWrittenMatching(child, 'thread/start');
    expect(start.params).not.toHaveProperty('serviceTier');
    child.emitLine({ id: start.id, result: { thread: { id: 't-speed' } } });
    const session = await sessionPromise;

    for (const tier of ['priority', 'default', undefined] as const) {
      child.writtenLines.length = 0;
      const turnId = tier ?? 'config';
      const collect = (async () => {
        for await (const _ of protocol.sendMessage(session, { content: turnId, serviceTierForTurn: tier })) {
          // Drain this turn before reusing the thread.
        }
      })();
      const request = await nextWrittenMatching(child, 'turn/start');
      expect(request.params).toHaveProperty('threadId', 't-speed');
      expect(request.params).not.toHaveProperty('serviceTier');
      if (tier) expect(request.params).toHaveProperty('serviceTierForTurn', tier);
      else expect(request.params).not.toHaveProperty('serviceTierForTurn');
      child.emitLine({ id: request.id, result: { turn: { id: turnId, items: [], status: 'inProgress' } } });
      child.emitLine({ method: 'turn/completed', params: { threadId: 't-speed', turn: { id: turnId, status: 'completed' } } });
      await collect;
    }
    protocol.cleanupSession(session);
  });

  it('does not duplicate notifications across multiple sendMessage calls on the same session', async () => {
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 't-multi' } } });
    const session = await sessionPromise;

    // Turn 1.
    const events1: ProtocolEvent[] = [];
    const collector1 = (async () => {
      for await (const ev of protocol.sendMessage(session, { content: 'turn 1' })) {
        events1.push(ev);
      }
    })();
    const turnReq1 = await nextWrittenMatching(child, 'turn/start');
    child.emitLine({ id: turnReq1.id, result: { turn: { id: 'turn-1', items: [], status: 'inProgress' } } });
    child.emitLine({ method: 'item/agentMessage/delta', params: { threadId: 't-multi', turnId: 'turn-1', itemId: 'msg-1', delta: 'one' } });
    child.emitLine({ method: 'turn/completed', params: { threadId: 't-multi', turn: { id: 'turn-1', status: 'completed' } } });
    await collector1;
    // Drain so `nextWrittenMatching` picks up turn 2's request rather than
    // re-finding turn 1's (the helper has no cursor and matches the first
    // entry in `writtenLines`).
    child.writtenLines.length = 0;

    // Turn 2 on the same ProtocolSession. If Turn 1's notification handler is
    // still attached, every notification will fan out twice (once into Turn 1's
    // dead queue, once into Turn 2's live queue). The dead one is silently
    // dropped but in the protocol's prior implementation the side-effects --
    // duplicate raw_event entries, duplicate tool_call from a single
    // item/completed -- showed up on Turn 2's stream.
    const events2: ProtocolEvent[] = [];
    const collector2 = (async () => {
      for await (const ev of protocol.sendMessage(session, { content: 'turn 2' })) {
        events2.push(ev);
      }
    })();
    const turnReq2 = await nextWrittenMatching(child, 'turn/start');
    child.emitLine({ id: turnReq2.id, result: { turn: { id: 'turn-2', items: [], status: 'inProgress' } } });
    child.emitLine({ method: 'item/agentMessage/delta', params: { threadId: 't-multi', turnId: 'turn-2', itemId: 'msg-2', delta: 'two' } });
    child.emitLine({ method: 'turn/completed', params: { threadId: 't-multi', turn: { id: 'turn-2', status: 'completed' } } });
    await collector2;

    // Exactly one raw_event per notification on turn 2 (turn/started would be
    // missing here -- we only sent agentMessage/delta + turn/completed).
    const rawEvents2 = events2.filter((e) => e.type === 'raw_event');
    expect(rawEvents2).toHaveLength(2);
    const textEvents2 = events2.filter((e) => e.type === 'text');
    expect(textEvents2).toHaveLength(1);
    expect(textEvents2[0].content).toBe('two');
    // Only one terminating complete on turn 2.
    expect(events2.filter((e) => e.type === 'complete')).toHaveLength(1);

    // Spawn count must still be 1: no extra child for the second turn.
    expect(spawnMock).toHaveBeenCalledTimes(1);

    protocol.cleanupSession(session);
  });

  it('sends turn/interrupt and ends the stream when aborted while parked between notifications (NIM-1607)', async () => {
    // Regression: a cancel (e.g. Stop from mobile) that lands while the event
    // pump is awaiting the next codex notification was never observed -- the
    // aborted check only ran after an event arrived. With a silent child
    // (machine slept, codex hung), turn/interrupt was never sent, the
    // generator never unwound, and the session stayed 'running' forever.
    const protocol = new CodexAppServerProtocol();
    const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws' });
    const initReq = await nextWrittenMatching(child, 'initialize');
    child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
    const startReq = await nextWrittenMatching(child, 'thread/start');
    child.emitLine({ id: startReq.id, result: { thread: { id: 't-abort' } } });
    const session = await sessionPromise;

    // The controller for THIS turn, passed per-message. Session-level
    // raw.abortSignal is stale on cached sessions (it belongs to the turn
    // that created the session), so the per-turn signal must win.
    const controller = new AbortController();
    const events: ProtocolEvent[] = [];
    const collector = (async () => {
      for await (const ev of protocol.sendMessage(session, { content: 'long task', abortSignal: controller.signal })) {
        events.push(ev);
      }
    })();

    const turnReq = await nextWrittenMatching(child, 'turn/start');
    child.emitLine({ id: turnReq.id, result: { turn: { id: 'turn-1', items: [], status: 'inProgress' } } });
    // Reasoning starts, then codex goes silent -- no further notifications.
    child.emitLine({ method: 'item/started', params: { threadId: 't-abort', turnId: 'turn-1', item: { id: 'rs-1', type: 'reasoning' } } });
    await new Promise((r) => setTimeout(r, 20));

    controller.abort();

    // The interrupt must go out even though no further notification arrives,
    // and it MUST carry the active turnId. The app server rejects the request
    // with `-32600 missing field 'turnId'` otherwise, which silently leaves the
    // turn running and the session stuck 'running' forever (the exact symptom
    // that recurred: repeated cancels never take).
    const interruptReq = await nextWrittenMatching(child, 'turn/interrupt', 500);
    expect((interruptReq.params as { threadId: string }).threadId).toBe('t-abort');
    expect((interruptReq.params as { turnId: string }).turnId).toBe('turn-1');

    // The generator must unwind promptly so the stream consumer can finalize
    // and mark the session idle.
    const settled = await Promise.race([
      collector.then(() => 'settled'),
      new Promise<string>((r) => setTimeout(() => r('hung'), 500)),
    ]);
    expect(settled).toBe('settled');

    // Silent unwind: no complete (the turn didn't finish) and no error.
    expect(events.some((e) => e.type === 'complete')).toBe(false);
    expect(events.some((e) => e.type === 'error')).toBe(false);

    protocol.cleanupSession(session);
  });

  // #1884. Payloads captured from the real app-server; replies must match its v2 schema.
  describe('approval requests', () => {
    const captured = approvalCaptures as unknown as Record<string, Array<{ kind: string; method?: string; params?: Record<string, unknown>; item?: Record<string, unknown> }>>;
    const capturedRequest = (name: string) => captured[name].find((e) => e.kind === 'serverRequest')!;

    async function startSession(host?: CodexAppServerHostBindings) {
      const protocol = new CodexAppServerProtocol({ host });
      const sessionPromise = protocol.createSession({ workspacePath: '/tmp/ws', raw: { nimbalystSessionId: 'nim-1' } });
      const initReq = await nextWrittenMatching(child, 'initialize');
      child.emitLine({ id: initReq.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake/0' } });
      const startReq = await nextWrittenMatching(child, 'thread/start');
      child.emitLine({ id: startReq.id, result: { thread: { id: 't-1' } } });
      await sessionPromise;
    }

    async function replyTo(id: number, method: string, params: unknown) {
      child.emitLine({ id, method, params });
      await new Promise((r) => setTimeout(r, 20));
      return (child.writtenLines.find((l) => (l as { id?: unknown }).id === id) as { result?: unknown } | undefined)?.result;
    }

    it('declines with v2-valid replies when no host binding is set', async () => {
      await startSession();
      const command = capturedRequest('write-onrequest-rm');
      expect(await replyTo(901, command.method!, command.params)).toEqual({ decision: 'decline' });
      const fileChange = capturedRequest('readonly-edit');
      expect(await replyTo(902, fileChange.method!, fileChange.params)).toEqual({ decision: 'decline' });
      expect(await replyTo(903, 'item/permissions/requestApproval', { threadId: 't-1', turnId: 'turn-1', itemId: 'p', reason: null, permissions: { network: null, fileSystem: null } }))
        .toEqual({ permissions: {}, scope: 'turn' });
      expect(await replyTo(904, 'execCommandApproval', {})).toEqual({ decision: { denied: { rejection: expect.any(String) } } });
    });

    it('passes the session and the file-change item paths to the host binding', async () => {
      const approveFileChange = vi.fn().mockResolvedValue({ decision: 'accept' });
      await startSession({ approveFileChange });
      const fileChange = capturedRequest('readonly-edit');
      const changes = [{ path: '/tmp/ws/hello.txt', kind: { type: 'add' }, diff: 'hi\n' }];
      child.emitLine({ method: 'item/started', params: { threadId: 't-1', turnId: 'turn-1', item: { type: 'fileChange', id: fileChange.params!.itemId, changes, status: 'inProgress' } } });

      expect(await replyTo(905, fileChange.method!, fileChange.params)).toEqual({ decision: 'accept' });
      expect(approveFileChange).toHaveBeenCalledWith(fileChange.params, {
        nimbalystSessionId: 'nim-1',
        workspacePath: '/tmp/ws',
        fileChanges: changes,
      });
    });
  });

  // Codex occasionally announces an MCP tool call via item/started and never
  // sends a terminal item/completed. The call never reaches our MCP server and
  // nothing settles it, so the transcript keeps it in flight forever and the
  // agent goes on believing it is merely slow. Measured at 13/3856 (0.34%) of
  // update_session_meta calls, clustered per session.
  describe('orphaned MCP tool calls', () => {
    type PushEntry =
      | { kind: 'event'; event: ProtocolEvent }
      | { kind: 'end' }
      | { kind: 'fail'; error: Error };

    /** Drive dispatchNotification directly -- the JSON-RPC harness adds nothing here. */
    function drive(notifications: Array<[string, unknown]>): PushEntry[] {
      const protocol = new CodexAppServerProtocol();
      const pushed: PushEntry[] = [];
      for (const [method, params] of notifications) {
        (protocol as unknown as {
          dispatchNotification: (
            m: string, p: unknown, push: (e: PushEntry) => void,
            raw: unknown, appendText: (s: string) => void,
            setUsage: (u: unknown) => void, setContext: (c: unknown) => void,
          ) => void;
        }).dispatchNotification(method, params, (e) => pushed.push(e), {}, () => {}, () => {}, () => {});
      }
      return pushed;
    }

    const started = (id: string, tool: string) => [
      'item/started',
      { threadId: 't-1', turnId: 'turn-1', item: { id, type: 'mcpToolCall', server: 'nimbalyst', tool, arguments: { phase: 'validating' } } },
    ] as [string, unknown];

    const completed = (id: string, tool: string) => [
      'item/completed',
      { threadId: 't-1', turnId: 'turn-1', item: { id, type: 'mcpToolCall', server: 'nimbalyst', tool, status: 'completed', result: {} } },
    ] as [string, unknown];

    const turnCompleted = ['turn/completed', { threadId: 't-1', turn: { id: 'turn-1', status: 'completed' } }] as [string, unknown];

    const toolCalls = (pushed: PushEntry[]) =>
      pushed.filter((e): e is { kind: 'event'; event: ProtocolEvent } =>
        e.kind === 'event' && e.event.type === 'tool_call');

    it('settles a call that never completed, flagged for the host to repair', () => {
      const calls = toolCalls(drive([started('call_1', 'update_session_meta'), turnCompleted]));

      // One for item/started, one synthesized by the sweep.
      expect(calls).toHaveLength(2);
      const swept = calls[1].event.toolCall as { name?: string; result?: { success?: boolean }; orphaned?: boolean; arguments?: unknown };
      expect(swept.name).toBe('mcp__nimbalyst__update_session_meta');
      expect(swept.result?.success).toBe(false);
      // The host re-applies from these, so they must survive the sweep.
      expect(swept.orphaned).toBe(true);
      expect(swept.arguments).toEqual({ phase: 'validating' });
    });

    it('leaves a normally-completed call alone', () => {
      const pushed = drive([started('call_1', 'update_session_meta'), completed('call_1', 'update_session_meta'), turnCompleted]);
      const orphaned = toolCalls(pushed).filter(
        (c) => (c.event.toolCall as { orphaned?: boolean }).orphaned);
      expect(orphaned).toHaveLength(0);
    });

    it('sweeps only the unsettled call when a turn mixes both', () => {
      const calls = toolCalls(drive([
        started('call_1', 'update_session_meta'),
        started('call_2', 'tracker_get'),
        completed('call_2', 'tracker_get'),
        turnCompleted,
      ]));
      const orphaned = calls.filter((c) => (c.event.toolCall as { orphaned?: boolean }).orphaned);
      expect(orphaned).toHaveLength(1);
      expect((orphaned[0].event.toolCall as { name?: string }).name).toBe('mcp__nimbalyst__update_session_meta');
    });

    it('sweeps on a failed turn too, so a crash does not strand the call', () => {
      const pushed = drive([started('call_1', 'update_session_meta'), ['error', { error: { message: 'boom' } }]]);
      const orphaned = toolCalls(pushed).filter(
        (c) => (c.event.toolCall as { orphaned?: boolean }).orphaned);
      expect(orphaned).toHaveLength(1);
      expect(pushed.at(-1)).toMatchObject({ kind: 'fail' });
    });
  });
});
