// @vitest-environment node
/**
 * Tests for TranscriptRuntime -- the in-memory canonical event runtime
 * that replaces the persisted ai_transcript_events table.
 *
 * Phase 3 of canonical-transcript-deprecation. Where the legacy
 * TranscriptMigrationService tested lazy-migration watermark semantics, the
 * runtime owns the watermark internally and rebuilds canonical events on
 * cache miss. Tests target the new contract: cache-on-first-use,
 * incremental processNewMessages, MRU eviction.
 */

import { describe, it, expect, vi } from 'vitest';
import { TranscriptRuntime } from '../TranscriptRuntime';
import { InMemoryTranscriptEventStore } from '../InMemoryTranscriptEventStore';
import { LIVE_EVENT_NOTIFY_LIMIT, RAW_MESSAGE_PAGE_SIZE, type IRawMessageStore, type RawMessage } from '../TranscriptTransformer';
import type { TranscriptEvent } from '../types';
import { EXTENSION_TOOL_PRESENTED_SOURCE, EXTENSION_TOOL_RESPONSE_SOURCE } from '../parsers/extensionToolRows';
import { transcriptPromptSenderLabel } from '../../promptAttribution';

function makeRawStore(messages: RawMessage[]): IRawMessageStore {
  // Hold the live array so tests that push after construction see new rows.
  return {
    async getMessages(sessionId: string, afterId?: number): Promise<RawMessage[]> {
      const after = afterId ?? 0;
      return messages.filter((m) => m.sessionId === sessionId && m.id > after);
    },
  };
}

function userInput(id: number, sessionId: string, text: string, createdAt = new Date('2026-01-01')): RawMessage {
  return {
    id,
    sessionId,
    source: 'claude-code',
    direction: 'input',
    content: JSON.stringify({ prompt: text }),
    createdAt,
  };
}

describe('TranscriptRuntime', () => {
  it('restores the panel sender and the original message text from a queued prompt log', async () => {
    const sessionId = 'extension-panel-session';
    const row = userInput(1, sessionId, '[Nimbalyst: Message from extension "com.test.colors" panel "palette".]\nSelected blue');
    row.metadata = { promptProvenance: {
      actor: 'extension', origin: 'extension-panel', extensionId: 'com.test.colors', panelId: 'palette',
    } };
    const runtime = new TranscriptRuntime(makeRawStore([row]));
    const [message] = await runtime.getViewMessages(sessionId, 'claude-code');
    expect(message).toMatchObject({
      text: 'Selected blue',
      promptActor: 'extension',
      promptOrigin: 'extension-panel',
      extensionPanel: { extensionId: 'com.test.colors', panelId: 'palette' },
    });
    expect(transcriptPromptSenderLabel(message)).toBe('From com.test.colors panel');
  });

  it.each([
    ['a titled session', { originSessionId: 'abcdef12-3456', originSessionTitle: 'Fix the menu' }, 'From Fix the menu'],
    ['a session in another project', { originSessionId: 'abcdef12-3456', originSessionTitle: 'Fix the menu', originProjectName: 'website' }, 'From Fix the menu in project website'],
    ['a row written before titles were recorded', { originSessionId: 'abcdef12-3456' }, 'From session abcdef12'],
    ['a batch from several sessions', {}, 'From another session'],
  ])('never presents a prompt from %s as the user\'s', async (_name, sender, label) => {
    const row = userInput(1, 'recipient', 'Please review the diff');
    row.metadata = { promptProvenance: { actor: 'agent', origin: 'session-orchestration', ...sender } };
    const human = userInput(2, 'recipient', 'Mine');
    human.metadata = { promptProvenance: { actor: 'human', origin: 'composer' } };
    const messages = await new TranscriptRuntime(makeRawStore([row, human])).getViewMessages('recipient', 'claude-code');
    expect(messages.map(transcriptPromptSenderLabel)).toEqual([label, undefined]);
  });

  it('resolves the same tool among multiple calls in a raw row when replay omits the preceding prose', async () => {
    const sessionId = 'raw-widget-sources';
    const provider = 'claude-code';
    const toolName = 'mcp__nimbalyst-colors__colors_pick';
    const calls = ['first', 'second'].map(id => ({ type: 'tool_use', id, name: toolName, input: { id } }));
    const row: RawMessage = {
      id: 100, sessionId, source: provider, direction: 'output', createdAt: new Date(),
      content: JSON.stringify({ type: 'assistant', message: {
        id: 'assistant-row', content: [{ type: 'text', text: 'Here are the choices.' }, ...calls],
      } }),
    };
    const runtime = new TranscriptRuntime(makeRawStore([row]));
    const tools = (await runtime.getViewMessages(sessionId, provider)).filter(msg => msg.type === 'tool_call');
    const [first, second] = tools.map(msg => msg.toolCall!.rawReference!);
    expect(first).not.toEqual(second);

    row.content = JSON.stringify({ type: 'assistant', message: { id: 'assistant-row', content: calls } });
    await runtime.forceReparseSession(sessionId, provider);
    expect((await runtime.findToolCallByRawReference(sessionId, provider, second))?.providerToolCallId).toBe('second');
    expect((await runtime.findToolCallByRawReference(sessionId, provider, first))?.providerToolCallId).toBe('first');
  });

  const codexPublicationOrders = [
    { name: 'A starts after B publishes', events: ['publishA', 'answerA', 'publishB', 'startA', 'finishA'], waiting: 'B' },
    { name: 'A starts before B publishes and finishes late', events: ['publishA', 'answerA', 'startA', 'publishB', 'finishA'], waiting: 'B' },
    { name: 'three publications with every native row delayed', events: [
      'publishA', 'answerA', 'publishB', 'answerB', 'publishC', 'answerC', 'startA', 'finishA', 'startB', 'finishB', 'startC', 'finishC',
    ] },
    { name: 'three delayed native generations have edit groups without turn IDs', groupOnly: true, events: [
      'publishA', 'answerA', 'publishB', 'answerB', 'publishC', 'answerC', 'startA', 'finishA', 'startB', 'finishB', 'startC', 'finishC',
    ] },
    { name: 'three publications with interleaved starts and out-of-order completions', events: [
      'publishA', 'answerA', 'publishB', 'startA', 'answerB', 'startB', 'publishC', 'finishB', 'startC', 'finishA', 'answerC', 'finishC',
    ] },
    { name: 'an unscoped completion with a different generation queued', events: [
      'publishA', 'answerA', 'startA', 'publishB', 'finishUnknown', 'startB',
    ], waiting: 'B', unresolved: true },
    { name: 'a new turn reports an already bound edit group', events: [
      'publishA', 'answerA', 'startA', 'publishB', 'startConflict', 'startB',
    ], waiting: 'B', unresolved: true },
  ];

  it.each(codexPublicationOrders)('preserves raw-only Codex generations when $name', async ({ events, waiting, unresolved, groupOnly }) => {
    const provider = 'openai-codex';
    const sessionId = 'extension-generations';
    const callId = 'item_0';
    const toolName = 'mcp__nimbalyst-forms__forms_choose';
    const editGroup = (label: string) => `nimtc|${callId}|0|${label.charCodeAt(0)}`;
    const rows: RawMessage[] = [];
    const runtime = new TranscriptRuntime(makeRawStore(rows));
    const cards = async (view: TranscriptRuntime) => (await view.getViewMessages(sessionId, provider)).map(message => message.toolCall);
    const append = async (source: string, content: unknown, metadata?: Record<string, unknown>) => {
      const id = rows.length + 1;
      rows.push({ id, sessionId, source, direction: 'output', createdAt: new Date(id), content: JSON.stringify(content), metadata });
      await runtime.processNewMessages(sessionId, provider);
    };
    const warn = unresolved ? vi.spyOn(console, 'warn').mockImplementation(() => {}) : undefined;
    try {
      const pending = new Set<string>();
      for (const step of events) {
        const [, action, label] = /^(publish|answer|start|finish)(.+)$/.exec(step)!;
        const identity = { version: 1, callId, waitId: `wait-${label}`, extensionId: 'example.forms', toolName };
        if (action === 'publish') {
          await append(EXTENSION_TOOL_PRESENTED_SOURCE, { type: 'extension_tool_presented', ...identity, arguments: {}, presented: label });
          pending.add(label);
        } else if (action === 'answer') {
          await append(EXTENSION_TOOL_RESPONSE_SOURCE, { type: 'extension_tool_response', ...identity, status: 'submitted', value: label });
          pending.delete(label);
        } else {
          const started = action === 'start';
          const group = label === 'Conflict' ? editGroup('A') : editGroup(label);
          await append(provider, { method: started ? 'item/started' : 'item/completed', params: {
            ...(label !== 'Unknown' && !groupOnly && { turnId: `turn-${label}` }), item: { id: callId, type: 'mcpToolCall',
              server: 'nimbalyst-forms', tool: 'forms_choose', arguments: {}, status: started ? 'inProgress' : 'completed', result: 'native echo' },
          } }, { transport: 'app-server', ...(label !== 'Unknown' && { editGroupId: group }) });
        }
        const replay = new TranscriptRuntime(makeRawStore(rows));
        const live = await runtime.getViewMessages(sessionId, provider);
        expect(await cards(replay), step).toEqual(live.map(message => message.toolCall));
        if (action === 'start' && label !== 'Conflict') {
          for (const projected of [runtime, replay]) {
            const bound = await projected.findToolCallByProviderId(sessionId, editGroup(label), provider);
            expect(bound?.payload.extensionInteraction, step).toMatchObject({ identity: { waitId: `wait-${label}` } });
          }
        }
        for (const pendingLabel of pending) {
          const waitingCard = live.find(message => message.toolCall?.extensionInteraction?.identity.waitId === `wait-${pendingLabel}`);
          expect(waitingCard?.toolCall?.status, step).toBe('running');
        }
      }
      const calls = (await runtime.getViewMessages(sessionId, provider)).flatMap(message => message.toolCall ? [message.toolCall] : []);
      expect(calls.map(call => ({ wait: call.extensionInteraction?.identity.waitId, status: call.status, answer: call.extensionInteraction?.answer })))
        .toEqual(events.filter(step => step.startsWith('publish')).map(step => {
          const label = step.at(-1)!;
          return { wait: `wait-${label}`, status: label === waiting ? 'running' : 'completed',
            answer: label === waiting ? undefined : { status: 'submitted', value: label } };
        }));
      if (warn) expect(warn).toHaveBeenCalledWith(expect.stringContaining('Unresolved Codex extension tool'), expect.anything());
    } finally {
      warn?.mockRestore();
    }
  });

  it('binds a late native start to an already answered raw-only Codex publication once', async () => {
    const rows: RawMessage[] = [];
    const runtime = new TranscriptRuntime(makeRawStore(rows));
    const sessionId = 'late-native-start';
    const provider = 'openai-codex';
    const identity = { version: 1, callId: 'item_0', waitId: 'host-wait', extensionId: 'example.forms',
      toolName: 'mcp__nimbalyst-forms__forms_choose' };
    const append = async (source: string, content: unknown, metadata?: Record<string, unknown>) => {
      rows.push({ id: rows.length + 1, sessionId, source, direction: 'output', createdAt: new Date(rows.length + 1),
        content: JSON.stringify(content), metadata });
      await runtime.processNewMessages(sessionId, provider);
    };
    await append(EXTENSION_TOOL_PRESENTED_SOURCE, { type: 'extension_tool_presented', ...identity, arguments: {}, presented: null });
    await append(EXTENSION_TOOL_RESPONSE_SOURCE, { type: 'extension_tool_response', ...identity, status: 'submitted', value: 'kept answer' });
    const native = (turnId: string, editGroupId: string, method: string) => append(provider, { method, params: { turnId, item: {
      id: identity.callId, type: 'mcpToolCall', server: 'nimbalyst-forms', tool: 'forms_choose', arguments: {},
      status: method === 'item/completed' ? 'completed' : 'inProgress', result: 'native echo',
    } } }, { transport: 'app-server', editGroupId });
    await native('original', 'nimtc|item_0|0|1', 'item/started');
    await native('original', 'nimtc|item_0|0|1', 'item/completed');
    const calls = async (view: TranscriptRuntime) => (await view.getViewMessages(sessionId, provider)).filter(message => message.type === 'tool_call');
    for (const view of [runtime, new TranscriptRuntime(makeRawStore(rows))]) {
      expect(await calls(view)).toEqual([expect.objectContaining({
        toolCall: expect.objectContaining({ status: 'completed', result: '"kept answer"' }),
      })]);
    }
    await native('next', 'nimtc|item_0|1|2', 'item/started');
    expect((await calls(runtime)).map(card => card.toolCall?.status)).toEqual(['completed', 'running']);
  });

  it.each([false, true])('keeps reused Codex raw IDs distinct in live projection and cold replay (native first: %s)', async nativeFirst => {
    const rows: RawMessage[] = [];
    const runtime = new TranscriptRuntime(makeRawStore(rows));
    const sessionId = 'reuse-extension';
    const provider = 'openai-codex';
    const callId = 'item_0';
    const toolName = 'mcp__nimbalyst-forms__forms_choose';
    const append = async (source: string, content: unknown, metadata?: Record<string, unknown>) => {
      rows.push({ id: rows.length + 1, sessionId, source, direction: 'output', createdAt: new Date(rows.length + 1), content: JSON.stringify(content), metadata });
      await runtime.processNewMessages(sessionId, provider);
    };
    const identity = (turn: number) => ({ version: 1, callId, waitId: `wait-${turn}`, extensionId: 'example.forms',
      toolName, codexTurnId: `turn-${turn}`, ...(turn === 1 && { codexEditGroupId: `nimtc|item_0|0|${turn}` }) });
    const native = (turn: number, method: string) => append(provider, { method, params: { turnId: `turn-${turn}`, item: {
      id: callId, type: 'mcpToolCall', server: 'nimbalyst-forms', tool: 'forms_choose', arguments: { turn },
      status: method === 'item/completed' ? 'completed' : 'inProgress', result: 'provider echo',
    } } }, { transport: 'app-server', editGroupId: `nimtc|item_0|0|${turn}` });
    for (const turn of [1, 2]) {
      if (nativeFirst) await native(turn, 'item/started');
      await append(EXTENSION_TOOL_PRESENTED_SOURCE, { type: 'extension_tool_presented', ...identity(turn), arguments: { turn }, presented: { turn } });
      if (!nativeFirst) await native(turn, 'item/started');
      if (turn === 1) await append(EXTENSION_TOOL_RESPONSE_SOURCE, { type: 'extension_tool_response', ...identity(turn), status: 'submitted', value: 'first answer' });
    }
    await native(1, 'item/completed');
    for (const view of [runtime, new TranscriptRuntime(makeRawStore(rows))]) {
      const calls = (await view.getViewMessages(sessionId, provider)).filter(message => message.type === 'tool_call');
      expect(calls.map(message => message.toolCall?.extensionInteraction?.identity.waitId)).toEqual(['wait-1', 'wait-2']);
      expect(calls[0].toolCall).toMatchObject({ status: 'completed', result: '"first answer"' });
      expect(calls[1].toolCall).toMatchObject({ status: 'running', arguments: { turn: 2 } });
    }
  });

  it.each([false, true])('projects one durable Codex extension call across reload (native first: %s)', async nativeFirst => {
    const rows: RawMessage[] = [];
    const runtime = new TranscriptRuntime(makeRawStore(rows));
    const sessionId = 'extension-forms';
    const provider = 'openai-codex';
    const identity = { version: 1, callId: 'call_extension_test', waitId: 'wait-forms',
      extensionId: 'example.forms', toolName: 'mcp__nimbalyst-forms__forms_choose' };
    const append = async (source: string, content: unknown, metadata?: Record<string, unknown>) => {
      rows.push({ id: rows.length + 1, sessionId, source, direction: 'output', createdAt: new Date(rows.length + 1),
        content: JSON.stringify(content), metadata });
      await runtime.processNewMessages(sessionId, provider);
    };
    const item = { id: identity.callId, type: 'mcpToolCall', server: 'nimbalyst-forms', tool: 'forms_choose', arguments: { label: 'Form' } };
    const metadata = { transport: 'app-server', editGroupId: 'nimtc|call_extension_test|0|1' };
    const started = () => append(provider, { method: 'item/started', params: { turnId: 'turn', item } }, metadata);
    if (nativeFirst) await started();
    await append(EXTENSION_TOOL_PRESENTED_SOURCE, { type: 'extension_tool_presented', ...identity, arguments: item.arguments, presented: { choices: ['Yes'] } });
    if (!nativeFirst) await started();
    const live = (await runtime.getViewMessages(sessionId, provider)).filter(message => message.type === 'tool_call');
    expect(live).toHaveLength(1);
    expect(live[0].toolCall?.extensionInteraction).toEqual({ identity, presented: { choices: ['Yes'] } });
    await append(EXTENSION_TOOL_RESPONSE_SOURCE, { type: 'extension_tool_response', ...identity, status: 'cancelled', reason: 'timeout' });
    await append(provider, { method: 'item/completed', params: { turnId: 'turn', item: {
      ...item, result: { content: [{ type: 'text', text: 'provider echo' }] },
    } } }, metadata);

    const reloaded = new TranscriptRuntime(makeRawStore(rows));
    const cards = (await reloaded.getViewMessages(sessionId, provider)).filter(message => message.type === 'tool_call');
    expect(cards).toHaveLength(1);
    expect(cards[0].toolCall).toMatchObject({
      status: 'completed', isError: false, result: '{"cancelled":true,"reason":"timeout"}',
      extensionInteraction: { identity, presented: { choices: ['Yes'] }, answer: { status: 'cancelled', reason: 'timeout' } },
    });
  });

  describe('Codex commit proposal identity', () => {
    for (const nativeFirst of [false, true]) {
      it(`keeps one completed card across batches and replay (nativeFirst=${nativeFirst})`, async () => {
        const rows: RawMessage[] = [];
        const runtime = new TranscriptRuntime(makeRawStore(rows));
        const append = async (content: unknown, metadata?: Record<string, unknown>) => {
          rows.push({ id: rows.length + 1, sessionId: 'commit', source: 'openai-codex',
            direction: 'output', content: JSON.stringify(content), metadata,
            createdAt: new Date(1792862293000 + rows.length) });
          await runtime.processNewMessages('commit', 'openai-codex');
        };
        // Reused raw IDs must still produce separate proposals in later turns.
        for (const turn of [1, 2]) {
          const id = 'item_0';
          const args = { commitMessage: `commit ${turn}`, filesToStage: ['file.ts'] };
          const enriched = { ...args, filesToStage: ['/repo/file.ts'], repoPath: '/repo',
            targetWorktree: { path: '/repo', branch: 'feature' } };
          const hostStart = { type: 'nimbalyst_tool_use', id,
            name: 'developer_git_commit_proposal', input: enriched };
          const item = { type: 'mcpToolCall', id, server: 'nimbalyst',
            tool: 'developer_git_commit_proposal', arguments: args, status: 'inProgress' };
          const metadata = { transport: 'app-server', editGroupId: `nimtc|item_0|1792862293286|${turn}` };
          const start = { method: 'item/started', params: { turnId: `turn-${turn}`, item } };
          if (nativeFirst) { await append(start, metadata); await append(hostStart); }
          else { await append(hostStart); await append(start, metadata); }
          const pending = await runtime.getViewMessages('commit', 'openai-codex');
          expect(pending.filter(m => m.type === 'tool_call')).toHaveLength(turn);
          expect(pending.at(-1)?.toolCall?.arguments).toEqual(enriched);
          await append({ method: 'item/completed', params: { turnId: `turn-${turn}`, item: { ...item,
            status: 'completed', result: { content: [{ type: 'text', text: `Commit hash: abc123${turn}` }] },
          } } }, metadata);
          const completed = await runtime.getViewMessages('commit', 'openai-codex');
          expect(completed.filter(m => m.type === 'tool_call')).toHaveLength(turn);
          expect(completed.at(-1)?.toolCall).toMatchObject({ status: 'completed', result: `Commit hash: abc123${turn}` });
        }
        await runtime.forceReparseSession('commit', 'openai-codex');
        const replayed = await runtime.getViewMessages('commit', 'openai-codex');
        expect(replayed.filter(m => m.type === 'tool_call')).toHaveLength(2);
        expect(replayed.filter(m => m.type === 'tool_call').map(m => m.toolCall?.status)).toEqual(['completed', 'completed']);
      });
    }
  });

  // #1890: the host's row carries the resolved targetWorktree the widget needs
  // to show the manual-approval card. It must reach the event whichever row
  // the parser sees first, in one batch or across batches.
  describe('Claude commit proposal host arguments', () => {
    const id = 'toolu_commit';
    const args = { commitMessage: 'commit', filesToStage: ['file.ts'] };
    const enriched = { ...args, filesToStage: ['/wt/file.ts'], repoPath: '/wt',
      targetWorktree: { path: '/wt', branch: 'feature' }, autoApproved: false };
    const sdkStart = { type: 'assistant', message: { id: 'msg_1', model: 'claude-opus-4-6', content: [
      { type: 'tool_use', id, name: 'mcp__nimbalyst-mcp__developer_git_commit_proposal', input: args },
    ] } };
    const hostStart = { type: 'nimbalyst_tool_use', id, name: 'developer_git_commit_proposal', input: enriched };
    const cases: Array<[string, unknown[][]]> = [
      ['SDK first, same batch', [[sdkStart, hostStart]]],
      ['SDK first, earlier batch', [[sdkStart], [hostStart]]],
      ['host first', [[hostStart], [sdkStart]]],
    ];
    for (const [name, batches] of cases) {
      it(`exposes the host arguments on one card (${name})`, async () => {
        const rows: RawMessage[] = [];
        const runtime = new TranscriptRuntime(makeRawStore(rows));
        for (const batch of batches) {
          for (const content of batch) {
            rows.push({ id: rows.length + 1, sessionId: 'c', source: 'claude-code', direction: 'output',
              content: JSON.stringify(content), createdAt: new Date(1792862293000 + rows.length) });
          }
          await runtime.processNewMessages('c', 'claude-code');
        }
        const calls = (await runtime.getViewMessages('c', 'claude-code')).filter(m => m.type === 'tool_call');
        expect(calls).toHaveLength(1);
        expect(calls[0].toolCall?.arguments).toEqual(enriched);
      });
    }
  });

  it('builds canonical events on first access for an unseen session', async () => {
    const raw = makeRawStore([userInput(1, 's1', 'hello world')]);
    const runtime = new TranscriptRuntime(raw);
    const events = await runtime.getCanonicalEvents('s1', 'claude-code');
    expect(events.length).toBe(1);
    expect(events[0].eventType).toBe('user_message');
    expect(events[0].searchableText).toBe('hello world');
  });

  it('getViewMessages bounds the resident window to the most recent events (nimbalyst#892)', async () => {
    const N = 30;
    const raw = makeRawStore(
      Array.from({ length: N }, (_, i) => userInput(i + 1, 's1', `msg ${i + 1}`)),
    );
    const runtime = new TranscriptRuntime(raw);

    // maxEvents: 0 -> full history (opt-out)
    const full = await runtime.getViewMessages('s1', 'claude-code', { maxEvents: 0 });
    expect(full.length).toBe(N);

    // default cap (5000) is well above N -> no regression for normal sessions
    const def = await runtime.getViewMessages('s1', 'claude-code');
    expect(def.length).toBe(N);

    // an explicit small window only materializes the tail, not the whole history
    const windowed = await runtime.getViewMessages('s1', 'claude-code', { maxEvents: 5 });
    expect(windowed.length).toBeLessThan(full.length);
    expect(windowed.length).toBeLessThanOrEqual(5);
  });

  it('reports needsTransformation = true only for sessions not yet cached', async () => {
    const raw = makeRawStore([userInput(1, 's1', 'hi')]);
    const runtime = new TranscriptRuntime(raw);
    expect(await runtime.needsTransformation('s1')).toBe(true);
    await runtime.getCanonicalEvents('s1', 'claude-code');
    expect(await runtime.needsTransformation('s1')).toBe(false);
  });

  it('forceReparseSession evicts the cache so the next read rebuilds', async () => {
    const raw = makeRawStore([userInput(1, 's1', 'first')]);
    const runtime = new TranscriptRuntime(raw);
    await runtime.getCanonicalEvents('s1', 'claude-code');
    expect(await runtime.needsTransformation('s1')).toBe(false);

    await runtime.forceReparseSession('s1', 'claude-code');
    expect(await runtime.needsTransformation('s1')).toBe(true);
  });

  it('processNewMessages picks up newly written raw messages without rebuilding the prior batch', async () => {
    const messages = [userInput(1, 's1', 'first message')];
    const raw = makeRawStore(messages);
    const runtime = new TranscriptRuntime(raw);

    const initial = await runtime.getCanonicalEvents('s1', 'claude-code');
    expect(initial.length).toBe(1);

    messages.push(userInput(2, 's1', 'second message'));

    const newEvents = await runtime.processNewMessages('s1', 'claude-code');
    expect(newEvents.length).toBe(1);
    expect(newEvents[0].searchableText).toBe('second message');

    const all = await runtime.getCanonicalEvents('s1', 'claude-code');
    expect(all.map((e) => e.searchableText)).toEqual(['first message', 'second message']);
  });

  it('carries one store generation through callbacks, snapshots, projection and tool updates', async () => {
    const messages: RawMessage[] = [
      {
        id: 1,
        sessionId: 's1',
        source: 'openai-codex',
        direction: 'output',
        createdAt: new Date(0),
        metadata: { transport: 'app-server', editGroupId: 'nimtc|tool|0|1' },
        content: JSON.stringify({
          method: 'item/started',
          params: {
            threadId: 'thread',
            turnId: 'turn',
            item: {
              id: 'tool',
              type: 'mcpToolCall',
              server: 'synthetic',
              tool: 'tool',
              arguments: {},
            },
          },
        }),
      },
    ];
    const runtime = new TranscriptRuntime(makeRawStore(messages));
    const notifications: Array<{ id: number; transcriptGeneration?: number }> = [];
    runtime.setOnEventWritten((event) => notifications.push(event));
    const initial = await runtime.getCanonicalEvents('s1', 'openai-codex');
    const generation = initial[0].transcriptGeneration;
    expect(generation).toEqual(expect.any(Number));
    expect(notifications[0]).toBe(initial[0]);
    expect((await runtime.getViewMessages('s1', 'openai-codex'))[0].transcriptGeneration).toBe(
      generation,
    );
    messages.push({
      ...messages[0],
      id: 2,
      content: JSON.stringify({
        method: 'item/completed',
        params: {
          threadId: 'thread',
          turnId: 'turn',
          item: {
            id: 'tool',
            type: 'mcpToolCall',
            server: 'synthetic',
            tool: 'tool',
            arguments: {},
            status: 'completed',
            result: 'done',
          },
        },
      }),
    });
    await runtime.processNewMessages('s1', 'openai-codex');
    const completed = await runtime.getCanonicalEvents('s1', 'openai-codex');
    expect(completed).toHaveLength(1);
    expect(completed[0].payload.status).toBe('completed');
    expect(completed[0].transcriptGeneration).toBe(generation);
    expect(notifications.every((event) => event.transcriptGeneration === generation)).toBe(true);
    await runtime.forceReparseSession('s1', 'openai-codex');
    const rebuilt = await runtime.getCanonicalEvents('s1', 'openai-codex');
    expect(rebuilt[0].transcriptGeneration).toBeGreaterThan(generation!);
  });

  it('keeps event ids and generation for a held session across two other sessions at cap two', async () => {
    const raw = makeRawStore(['a', 'a', 'b', 'c'].map((id, i) => userInput(i + 1, id, `prompt ${i}`)));
    const onEvict = vi.fn();
    const runtime = new TranscriptRuntime(raw, { cacheCap: 2, onEvict });
    const read = async (id: string) => (await runtime.getCanonicalEvents(id, 'claude-code'))
      .map(({ id, transcriptGeneration }) => ({ id, transcriptGeneration }));
    const release = runtime.holdSession('a');
    const before = await read('a');
    expect(before).toHaveLength(2);
    await read('b');
    await read('c');
    expect(await read('a')).toEqual(before);
    expect(await runtime.needsTransformation('b')).toBe(true);
    expect(onEvict.mock.calls).toEqual([['b', 2, false, 'capacity']]);

    await runtime.forceReparseSession('a', 'claude-code');
    expect(onEvict).toHaveBeenLastCalledWith('a', 1, true, 'reparse');
    await read('a');
    release();
    await read('b');
    await read('c');
    expect(await runtime.needsTransformation('a')).toBe(true);
  });

  it('keeps every store over cap while held and trims on the last release for a session', async () => {
    const onEvict = vi.fn();
    const runtime = new TranscriptRuntime(makeRawStore([]), { cacheCap: 2, onEvict });
    const ids = ['a', 'b', 'c'];
    const [releaseA, releaseB, releaseC] = ids.map(id => runtime.holdSession(id));
    const releaseSecondB = runtime.holdSession('b');
    for (const id of ids) await runtime.getCanonicalEvents(id, 'claude-code');
    expect(onEvict).not.toHaveBeenCalled();
    releaseB();
    for (const id of ids) expect(await runtime.needsTransformation(id)).toBe(false);
    releaseSecondB();
    expect(onEvict.mock.calls).toEqual([['b', 2, false, 'capacity']]);
    expect(await runtime.needsTransformation('b')).toBe(true);
    releaseA();
    releaseC();
    expect(onEvict).toHaveBeenCalledTimes(1);
  });

  it('MRU eviction discards the least recently used session when the cap is reached', async () => {
    const sessions = ['s1', 's2', 's3'];
    const raw = makeRawStore(sessions.map((sid, i) => userInput(i + 1, sid, `prompt ${sid}`)));
    const runtime = new TranscriptRuntime(raw, { cacheCap: 2 });

    await runtime.getCanonicalEvents('s1', 'claude-code'); // MRU: [s1]
    await runtime.getCanonicalEvents('s2', 'claude-code'); // MRU: [s1, s2]
    expect(await runtime.needsTransformation('s1')).toBe(false);
    expect(await runtime.needsTransformation('s2')).toBe(false);

    await runtime.getCanonicalEvents('s3', 'claude-code'); // MRU: [s2, s3], s1 evicted
    expect(await runtime.needsTransformation('s1')).toBe(true);
    expect(await runtime.needsTransformation('s2')).toBe(false);
    expect(await runtime.needsTransformation('s3')).toBe(false);
  });

  // GitHub #1581: tool-call lookups scanned every staged event, so rebuilding a
  // large Codex session on load was quadratic and froze the main process
  // (~5s here before the fix, ~150ms after).
  it('rebuilds a large Codex session in linear time', async () => {
    const messages: RawMessage[] = [];
    const createdAt = new Date('2026-01-01');
    const push = (method: string, item: Record<string, unknown>) =>
      messages.push({
        id: messages.length + 1,
        sessionId: 's1',
        source: 'openai-codex',
        direction: 'output',
        content: JSON.stringify({ method, params: { item, threadId: 't', turnId: 'u' } }),
        createdAt,
        metadata: { transport: 'app-server' },
      });
    const toolCalls = 12_000;
    for (let i = 0; i < toolCalls; i++) {
      const item = { type: 'mcpToolCall', id: `exec-${i}`, server: 'nimbalyst', tool: 'x', arguments: {} };
      push('item/started', { ...item, status: 'inProgress', result: null });
      push('item/completed', { ...item, status: 'completed', result: { content: [{ type: 'text', text: 'ok' }] } });
    }
    const runtime = new TranscriptRuntime(makeRawStore(messages));

    const start = performance.now();
    const events = await runtime.getCanonicalEvents('s1', 'openai-codex');
    const elapsed = performance.now() - start;

    expect(events).toHaveLength(toolCalls);
    expect(events.every((e) => e.payload.status === 'completed')).toBe(true);
    expect(elapsed).toBeLessThan(2000);
  });

  // The SQLite worker rejects any single response over 256 MB. Reading a whole
  // raw log in one query left a 57k-row session stuck on "Session not found".
  describe('paged raw-log reads', () => {
    const prompts = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => `prompt ${from + i}`);

    function guardedStore(messages: RawMessage[], failReadAfterId?: { id: number | null }) {
      const reads: number[] = [];
      const store: IRawMessageStore = {
        async getMessages(sessionId, afterId, limit) {
          if (failReadAfterId && afterId === failReadAfterId.id) {
            failReadAfterId.id = null;
            throw new Error('database closed');
          }
          const rows = messages.filter((m) => m.sessionId === sessionId && m.id > (afterId ?? 0)).slice(0, limit);
          // Stand-in for the worker's response size guard.
          if (rows.length > RAW_MESSAGE_PAGE_SIZE) throw new Error('Query result is too large to return');
          reads.push(rows.length);
          return rows;
        },
      };
      return { store, reads };
    }

    it('rebuilds and processes new messages one bounded page at a time', async () => {
      const total = RAW_MESSAGE_PAGE_SIZE * 2 + 7;
      const messages = prompts(1, total).map((text, i) => userInput(i + 1, 's1', text));
      const { store, reads } = guardedStore(messages);
      const runtime = new TranscriptRuntime(store);

      const events = await runtime.getCanonicalEvents('s1', 'claude-code');
      expect(events.map((e) => e.searchableText)).toEqual(prompts(1, total));
      expect(reads).toEqual([RAW_MESSAGE_PAGE_SIZE, RAW_MESSAGE_PAGE_SIZE, 7]);

      const added = RAW_MESSAGE_PAGE_SIZE + 3;
      prompts(total + 1, added).forEach((text, i) => messages.push(userInput(total + i + 1, 's1', text)));
      const newEvents = await runtime.processNewMessages('s1', 'claude-code');
      expect(newEvents.map((e) => e.searchableText)).toEqual(prompts(total + 1, added));
      expect(await runtime.processNewMessages('s1', 'claude-code')).toEqual([]);
    });

    it('resumes after the last finished page when a later page read fails', async () => {
      const messages = [userInput(1, 's1', 'prompt 1')];
      const failure = { id: null as number | null };
      const { store } = guardedStore(messages, failure);
      const runtime = new TranscriptRuntime(store);
      await runtime.getCanonicalEvents('s1', 'claude-code');

      const added = RAW_MESSAGE_PAGE_SIZE + 5;
      prompts(2, added).forEach((text, i) => messages.push(userInput(i + 2, 's1', text)));
      failure.id = 1 + RAW_MESSAGE_PAGE_SIZE;
      await expect(runtime.processNewMessages('s1', 'claude-code')).rejects.toThrow('database closed');

      const rest = await runtime.processNewMessages('s1', 'claude-code');
      expect(rest.map((e) => e.searchableText)).toEqual(prompts(2 + RAW_MESSAGE_PAGE_SIZE, 5));
      const all = await runtime.getCanonicalEvents('s1', 'claude-code');
      expect(all.map((e) => e.searchableText)).toEqual(prompts(1, 1 + added));
    });

    // A tool call whose start is on one page and whose result is on the next
    // must still end up as one completed card, on a rebuild and when the rows
    // arrive as new messages.
    it('completes tool calls whose result is on the next page', async () => {
      const messages: RawMessage[] = [];
      const push = (method: string, item: Record<string, unknown>) => messages.push({
        id: messages.length + 1, sessionId: 's1', source: 'openai-codex', direction: 'output',
        content: JSON.stringify({ method, params: { item, threadId: 't', turnId: 'u' } }),
        createdAt: new Date('2026-01-01'), metadata: { transport: 'app-server' },
      });
      const calls = Math.ceil(RAW_MESSAGE_PAGE_SIZE * 0.6);
      const item = (i: number) => ({ type: 'mcpToolCall', id: `exec-${i}`, server: 'nimbalyst', tool: 'x', arguments: {} });
      // Every start first, then every result, so later results land on page 2.
      for (let i = 0; i < calls; i++) push('item/started', { ...item(i), status: 'inProgress', result: null });
      for (let i = 0; i < calls; i++) {
        push('item/completed', { ...item(i), status: 'completed', result: { content: [{ type: 'text', text: `ok ${i}` }] } });
      }

      const { store, reads } = guardedStore(messages);
      const rebuilt = await new TranscriptRuntime(store).getCanonicalEvents('s1', 'openai-codex');
      expect(reads.length).toBeGreaterThan(1);
      expect(rebuilt).toHaveLength(calls);
      expect(rebuilt.every((e) => e.payload.status === 'completed')).toBe(true);

      const live: RawMessage[] = [];
      const runtime = new TranscriptRuntime(guardedStore(live).store);
      await runtime.getCanonicalEvents('s1', 'openai-codex');
      live.push(...messages);
      await runtime.processNewMessages('s1', 'openai-codex');
      const streamed = await runtime.getCanonicalEvents('s1', 'openai-codex');
      expect(streamed).toHaveLength(calls);
      expect(streamed.every((e) => e.payload.status === 'completed')).toBe(true);
    });
  });

  // GitHub #919: a session evicted while its own rebuild was paging got a new
  // store for the remaining pages. The rebuild split across two generations and
  // the cache kept only the tail: 602 of 1,101 messages, starting at "Reply 500".
  describe('eviction while a rebuild is paging', () => {
    const codexRow = (id: number, sessionId: string, item: Record<string, unknown>, createdAt = new Date(id)): RawMessage => ({
      id, sessionId, source: 'openai-codex', direction: 'output', createdAt, metadata: { transport: 'app-server' },
      content: JSON.stringify({ method: 'item/completed', params: { threadId: 't', turnId: 'u', item } }),
    });
    const codexPrompt = (id: number, sessionId: string, text: string): RawMessage => ({
      id, sessionId, source: 'openai-codex', direction: 'input', content: JSON.stringify({ prompt: text }), createdAt: new Date(0),
    });

    /**
     * Session A holds a prompt and 1,100 items (three raw pages); every other
     * session holds one prompt. `hooks.midRebuild` runs once, inside the read
     * of A's second page.
     */
    function setup(cacheCap: number, others: string[]) {
      const raw: RawMessage[] = [
        codexPrompt(1, 'A', 'Long request'),
        ...Array.from({ length: 1100 }, (_, i) => codexRow(i + 2, 'A', i % 2 === 0
          ? { type: 'agentMessage', id: `message-${i}`, text: `Reply ${i}` }
          : { type: 'commandExecution', id: `tool-${i}`, command: `step ${i}`, status: 'completed', aggregatedOutput: 'ok' })),
        ...others.map((sid, i) => codexPrompt(5000 + i, sid, `Prompt ${sid}`)),
      ];
      const hooks: { midRebuild: (() => Promise<unknown> | void) | null } = { midRebuild: null };
      const runtime = new TranscriptRuntime({
        async getMessages(sessionId, afterId = 0, limit) {
          if (sessionId === 'A' && afterId >= RAW_MESSAGE_PAGE_SIZE && hooks.midRebuild) {
            const hook = hooks.midRebuild;
            hooks.midRebuild = null;
            await hook();
          }
          const rows = raw.filter((r) => r.sessionId === sessionId && r.id > afterId);
          return limit === undefined ? rows : rows.slice(0, limit);
        },
      }, { cacheCap });
      // A's events sent to the UI one by one, and the generation of each
      // rebuild announced in their place (#2063).
      const streamed: TranscriptEvent[] = [];
      const rebuiltGenerations: number[] = [];
      runtime.setOnEventWritten((e) => { if (e.sessionId === 'A') streamed.push(e); });
      runtime.setOnSessionRebuilt((sessionId, generation) => { if (sessionId === 'A') rebuiltGenerations.push(generation!); });
      let nextRowId = 1200;
      const appendToA = (text = 'Newest') => raw.push(codexRow(nextRowId, 'A', { type: 'agentMessage', id: `tail-${nextRowId++}`, text }, new Date(5000)));
      const cached = async (sessionIds: string[]) => {
        const out: string[] = [];
        for (const sid of sessionIds) if (!(await runtime.needsTransformation(sid))) out.push(sid);
        return out;
      };
      return { runtime, hooks, streamed, rebuiltGenerations, appendToA, cached };
    }

    it('keeps the rebuild in one generation when another session is touched mid-rebuild', async () => {
      const { runtime, hooks, rebuiltGenerations, appendToA } = setup(1, ['B', 'C']);
      const complete = (await runtime.getViewMessages('A', 'openai-codex')).length;
      expect(complete).toBe(1101);
      await runtime.getCanonicalEvents('B', 'openai-codex'); // evicts A
      hooks.midRebuild = () => runtime.getCanonicalEvents('C', 'openai-codex');
      appendToA();

      await runtime.processNewMessages('A', 'openai-codex');
      const after = await runtime.getViewMessages('A', 'openai-codex');

      expect(after).toHaveLength(complete + 1);
      expect(after[0]).toMatchObject({ type: 'user_message', text: 'Long request' });
      expect(after.at(-1)?.text).toBe('Newest');
      expect(rebuiltGenerations).toHaveLength(1);
      expect(new Set(after.map((m) => m.transcriptGeneration))).toEqual(new Set(rebuiltGenerations));
    });

    // GitHub #2063: the rebuild sent each of the session's events to every
    // window again, 1,102 sends per window for the one new row here.
    it('announces the rebuild of an evicted session once instead of streaming its history', async () => {
      const { runtime, streamed, rebuiltGenerations, appendToA } = setup(1, ['B']);
      await runtime.getViewMessages('A', 'openai-codex');
      // A first read hands its caller the result; nobody else needs the events.
      expect(streamed).toHaveLength(0);
      expect(rebuiltGenerations).toHaveLength(0);
      await runtime.getCanonicalEvents('B', 'openai-codex'); // evicts A
      appendToA();

      await runtime.processNewMessages('A', 'openai-codex');

      const rebuilt = await runtime.getViewMessages('A', 'openai-codex');
      expect(rebuilt).toHaveLength(1102);
      expect(streamed).toHaveLength(0);
      expect(rebuiltGenerations).toEqual([rebuilt[0].transcriptGeneration]);

      // The turn goes on streaming event by event afterwards.
      appendToA('After the rebuild');
      await runtime.processNewMessages('A', 'openai-codex');
      expect(streamed).toHaveLength(1);
      expect(streamed[0].searchableText).toContain('After the rebuild');
      expect(rebuiltGenerations).toHaveLength(1);
    });

    it('streams every event of a pass at the limit', async () => {
      const raw: RawMessage[] = [];
      const runtime = new TranscriptRuntime(makeRawStore(raw));
      const streamed: TranscriptEvent[] = [];
      let rebuilds = 0;
      runtime.setOnEventWritten((e) => streamed.push(e));
      runtime.setOnSessionRebuilt(() => { rebuilds++; });
      const append = (count: number) => {
        for (let i = 0; i < count; i++) {
          const id = raw.length + 1;
          raw.push(codexRow(id, 'S', { type: 'commandExecution', id: `tool-${id}`, command: `step ${id}`, status: 'completed', aggregatedOutput: 'ok' }));
        }
      };

      append(LIVE_EVENT_NOTIFY_LIMIT);
      await runtime.processNewMessages('S', 'openai-codex');
      expect(new Set(streamed.map((e) => e.id)).size).toBe(LIVE_EVENT_NOTIFY_LIMIT);
      expect(rebuilds).toBe(0);

      // Rows appended to a cached session in bulk are announced the same way.
      streamed.length = 0;
      append(LIVE_EVENT_NOTIFY_LIMIT + 1);
      await runtime.processNewMessages('S', 'openai-codex');
      expect(streamed).toHaveLength(0);
      expect(rebuilds).toBe(1);
    });

    it('evicts down to the cap once the rebuild finishes', async () => {
      const { runtime, hooks, appendToA, cached } = setup(1, ['B', 'C', 'D']);
      const all = ['A', 'B', 'C', 'D'];
      await runtime.getViewMessages('A', 'openai-codex');
      await runtime.getCanonicalEvents('B', 'openai-codex'); // evicts A
      let cachedMidRebuild: string[] = [];
      let cEvents = 0;
      hooks.midRebuild = async () => {
        cEvents = (await runtime.getCanonicalEvents('C', 'openai-codex')).length;
        cachedMidRebuild = await cached(all);
      };
      appendToA();

      await runtime.processNewMessages('A', 'openai-codex');

      // C was read in full, then evicted once idle; A stayed although older.
      expect(cEvents).toBe(1);
      expect(cachedMidRebuild).toEqual(['A']);
      expect(await cached(all)).toEqual(['A']);
      // A is evictable again now that its rebuild finished.
      await runtime.getCanonicalEvents('D', 'openai-codex');
      expect(await cached(all)).toEqual(['D']);
      expect(await runtime.getViewMessages('A', 'openai-codex')).toHaveLength(1102);
      expect(await cached(all)).toEqual(['A']);
    });

    it('waits for a running rebuild before a forced reparse evicts the session', async () => {
      const { runtime, hooks, rebuiltGenerations, appendToA } = setup(1, ['B']);
      await runtime.getViewMessages('A', 'openai-codex');
      await runtime.getCanonicalEvents('B', 'openai-codex'); // evicts A
      let reparse: Promise<boolean> | null = null;
      hooks.midRebuild = () => { reparse = runtime.forceReparseSession('A', 'openai-codex'); };
      appendToA();

      await runtime.processNewMessages('A', 'openai-codex');
      expect(rebuiltGenerations).toHaveLength(1);
      const [rebuildGeneration] = rebuiltGenerations;
      expect(await reparse).toBe(true);
      expect(await runtime.needsTransformation('A')).toBe(true);

      const reparsed = await runtime.getViewMessages('A', 'openai-codex');
      expect(reparsed).toHaveLength(1102);
      expect(reparsed[0]).toMatchObject({ type: 'user_message', text: 'Long request' });
      expect(reparsed[0].transcriptGeneration).toBeGreaterThan(rebuildGeneration);
    });

    it('releases a session whose call failed, so a forced reparse and the next read still run', async () => {
      const { runtime, hooks, appendToA, cached } = setup(1, ['B']);
      await runtime.getViewMessages('A', 'openai-codex');
      await runtime.getCanonicalEvents('B', 'openai-codex'); // evicts A
      hooks.midRebuild = () => { throw new Error('database closed'); };
      appendToA();

      await expect(runtime.processNewMessages('A', 'openai-codex')).rejects.toThrow('database closed');
      await runtime.forceReparseSession('A', 'openai-codex');
      expect(await cached(['A', 'B'])).toEqual([]);
      expect(await runtime.getViewMessages('A', 'openai-codex')).toHaveLength(1102);
    });

    // Same window after the build: each read evicted the other session between
    // its build and its read, so both returned no events.
    it('reads each session in full when two are built at once past the cap', async () => {
      const { runtime } = setup(1, ['B', 'C']);
      const [b, c] = await Promise.all([
        runtime.getCanonicalEvents('B', 'openai-codex'),
        runtime.getCanonicalEvents('C', 'openai-codex'),
      ]);
      expect(b.map((e) => e.searchableText)).toEqual(['Prompt B']);
      expect(c.map((e) => e.searchableText)).toEqual(['Prompt C']);
    });
  });
});

describe('InMemoryTranscriptEventStore tool-call lookups', () => {
  const toolCall = (sessionId: string, providerToolCallId: string, status: string, sequence: number) => ({
    sessionId,
    sequence,
    createdAt: new Date('2026-01-01'),
    eventType: 'tool_call' as const,
    searchableText: null,
    payload: { toolName: 'x', status },
    parentEventId: null,
    searchable: false,
    subagentId: null,
    provider: 'openai-codex',
    providerToolCallId,
  });

  it('matches raw and synthetic ids per session, preferring the latest active call', async () => {
    const store = new InMemoryTranscriptEventStore();
    const done = await store.insertEvent(toolCall('s1', 'raw|1', 'completed', 0));
    const synth = await store.insertEvent(toolCall('s1', `nimtc|${encodeURIComponent('raw|1')}|9`, 'running', 1));
    await store.insertEvent(toolCall('s2', 'raw|1', 'running', 0));

    expect((await store.findByProviderToolCallId('raw|1', 's1'))?.id).toBe(done.id);
    expect((await store.findActiveToolCallByRawProviderId('raw|1', 's1'))?.id).toBe(synth.id);

    await store.mergeEventPayload(synth.id, { status: 'completed' });
    expect(await store.findActiveToolCallByRawProviderId('raw|1', 's1')).toBeNull();

    await store.deleteSessionEvents('s1');
    expect(await store.getEventById(done.id)).toBeNull();
    expect((await store.findByProviderToolCallId('raw|1', 's2'))?.sessionId).toBe('s2');
  });
});
