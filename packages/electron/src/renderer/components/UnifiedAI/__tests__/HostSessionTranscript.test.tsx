// @vitest-environment jsdom
import React from 'react';
import { Provider, createStore } from 'jotai';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The host session view's wiring: the prompt id it names before sending, the
 * composer against the outbox, and what a host that is not ready leaves
 * enabled. The rules themselves are in hostSessionOutbox.test.ts and the
 * card transitions in hostCards.test.ts.
 */

const mocks = vi.hoisted(() => ({ acquire: vi.fn(() => () => {}), /** The token this window knows the route under. */ token: 1 as number | undefined }));
vi.mock('../../../store/listeners/remoteHostListeners', () => ({ hostRouteToken: () => mocks.token }));
vi.mock('../../../store/listeners/remoteSessionViews', async () => {
  const { atom } = await import('jotai');
  const snapshot = atom<unknown>(null);
  const error = atom<string | null>(null);
  return { acquireRemoteSession: mocks.acquire, remoteSessionSnapshotAtom: () => snapshot, remoteSessionErrorAtom: () => error };
});
const composer = vi.hoisted(() => ({ props: null as any }));
vi.mock('../AIInput', async () => {
  const React = await import('react');
  return {
    AIInput: React.forwardRef((props: any, _ref) => { composer.props = props; return (
      <div>
        <textarea aria-label="Message" value={props.value} onChange={(event) => props.onChange(event.target.value)} />
        <button disabled={props.disabled} onClick={() => props.onSend(props.value)}>Send</button>
        {props.isLoading && <button onClick={() => props.onCancel()}>Stop</button>}
      </div>
    ); }),
  };
});
vi.mock('@nimbalyst/runtime/ui/AgentTranscript/components/RichTranscriptView', () => ({ RichTranscriptView: () => <div /> }));

import { HostSessionTranscript } from '../HostSessionTranscript';
import { remoteSessionSnapshotAtom } from '../../../store/listeners/remoteSessionViews';

const KEY = 'host:rh_1:s1';

function snapshot(host: Record<string, unknown> = {}) {
  return {
    session: { id: KEY, title: 'Remote session', provider: 'claude-code', messages: [{ id: 1, type: 'user_message', text: 'hi' }] },
    connected: true, hostOnline: true, syncing: false, executing: false, queuedPrompts: [],
    host: {
      routeId: 'rh_1', hostId: 'host-1', sessionId: 's1', label: 'lab', connection: { state: 'ready' }, epoch: 'e1', tailSeq: 1, cursor: 1,
      state: { status: 'idle', turn: null, queue: [], lastTurn: null, decisions: [] },
      cached: false, outbox: [], decisionCards: [], openWithoutCard: [], older: { loaded: 0, oldestSeq: 1, hasOlder: null, limitReached: false }, resolvedIds: [],
      ...host,
    },
  };
}

afterEach(() => { cleanup(); vi.clearAllMocks(); mocks.token = 1; });

function mount(invoke: (channel: string, ...args: any[]) => Promise<unknown>) {
  (window as any).electronAPI = { invoke: vi.fn(invoke) };
  const store = createStore();
  store.set(remoteSessionSnapshotAtom(KEY) as any, snapshot());
  render(<Provider store={store}><HostSessionTranscript sessionId={KEY} workspacePath="/repo" mode="agent" /></Provider>);
  const message = () => screen.getByLabelText('Message') as HTMLTextAreaElement;
  const sendButton = () => screen.getByText('Send') as HTMLButtonElement;
  return { store, message, sendButton, invoke: (window as any).electronAPI.invoke as ReturnType<typeof vi.fn> };
}

describe('host session view', () => {
  it('names the prompt, holds the composer until the outbox shows it saved, and keeps the text when nothing was saved', async () => {
    let reply!: (value: unknown) => void;
    const v = mount(async (channel) => channel === 'ai:queueRemotePrompt' ? new Promise((resolve) => { reply = resolve; }) : undefined);
    expect(mocks.acquire).toHaveBeenCalledWith(KEY, '/repo');
    fireEvent.change(v.message(), { target: { value: 'first' } });
    fireEvent.click(v.sendButton());
    await waitFor(() => expect(v.invoke).toHaveBeenCalledWith('ai:queueRemotePrompt', KEY, '/repo', 'first', [], expect.objectContaining({ promptId: expect.any(String) })));
    const promptId = (v.invoke.mock.calls.find((c) => c[0] === 'ai:queueRemotePrompt')![5] as { promptId: string }).promptId;
    // Out, not yet saved: the text stays and the composer is disabled.
    expect(v.message().value).toBe('first');
    expect(v.sendButton().disabled).toBe(true);
    // Main's snapshot shows it saved: the composer clears and the prompt is listed as waiting.
    act(() => { v.store.set(remoteSessionSnapshotAtom(KEY) as any, snapshot({ outbox: [{ id: promptId, op: 'submitPrompt', state: 'pending', sessionId: 's1', text: 'first', createdAt: 1, active: true, wasSent: true }] })); });
    await waitFor(() => expect(v.message().value).toBe(''));
    screen.getByText('Prompt saved, waiting for lab.');
    await act(async () => { reply({ ok: true, id: promptId, result: { promptId, status: 'queued', duplicate: false } }); });
    act(() => { v.store.set(remoteSessionSnapshotAtom(KEY) as any, snapshot({ resolvedIds: [promptId] })); });
    await waitFor(() => expect(screen.queryByText('Prompt saved, waiting for lab.')).toBeNull());

    // Nothing saved: the text is still there to send again.
    fireEvent.change(v.message(), { target: { value: 'second' } });
    fireEvent.click(v.sendButton());
    await act(async () => { reply({ ok: false, id: '', state: 'notSaved', message: 'Request could not be saved, so it was not sent.' }); });
    await screen.findByText('This prompt was not saved or sent. The reason given was: “Request could not be saved, so it was not sent.”');
    expect(v.message().value).toBe('second');
    expect(v.sendButton().disabled).toBe(false);
  });

  it('says when it cannot tell what is waiting, and leaves no send or stop on a host that is not reachable', async () => {
    const v = mount(async () => undefined);
    act(() => { v.store.set(remoteSessionSnapshotAtom(KEY) as any, snapshot({ outbox: null, outboxError: 'the file could not be read' })); });
    await screen.findByText(/Cannot tell what is waiting to be sent to lab\. The reason given was: “the file could not be read”/);

    act(() => { v.store.set(remoteSessionSnapshotAtom(KEY) as any, snapshot({ connection: { state: 'unreachable', since: Date.UTC(2026, 11, 21, 9), lastFailure: { code: 'cannotConnect', message: 'Could not connect to devbox.' } }, state: { status: 'running', turn: { promptId: 'p' }, queue: [], lastTurn: null, decisions: [] } })); });
    await screen.findByText(/Could not reach lab since .*Could not connect to devbox\./);
    expect(v.sendButton().disabled).toBe(true);
    // The last-known running turn offers no Stop while the host cannot be reached.
    expect(screen.queryByText('Stop')).toBeNull();
    expect(screen.getByTestId('host-session-status').dataset.tone).toBe('problem');

    act(() => { v.store.set(remoteSessionSnapshotAtom(KEY) as any, snapshot({ connection: { state: 'ready' }, state: { status: 'running', turn: { promptId: 'p' }, queue: [], lastTurn: null, decisions: [] } })); });
    fireEvent.click(await screen.findByText('Stop'));
    await waitFor(() => expect(v.invoke).toHaveBeenCalledWith('ai:cancelRemoteSession', KEY, '/repo'));
  });

  it('G21: a strip action whose reply arrives after the publication built after it keeps the entry\'s actions', async () => {
    let reply!: (value: unknown) => void;
    const v = mount(async (channel) => channel === 'remote-hosts:check-status' ? new Promise((resolve) => { reply = resolve; }) : undefined);
    const waiting = { id: 'a-1', op: 'answerDecision', state: 'needsUser', sessionId: 's1', decisionId: 'toolu_q', message: 'lab has no record of this.', createdAt: 1, active: false, wasSent: true };
    act(() => { v.store.set(remoteSessionSnapshotAtom(KEY) as any, snapshot({ outbox: [waiting], pubSeq: 11 })); });
    fireEvent.click(await screen.findByText('Check status'));
    await waitFor(() => expect(v.invoke).toHaveBeenCalledWith('remote-hosts:check-status', 'rh_1', 'a-1'));
    // Main's publication built after the call reaches the window first; the reply stamped 11 comes after it.
    act(() => { v.store.set(remoteSessionSnapshotAtom(KEY) as any, snapshot({ outbox: [waiting], pubSeq: 12 })); });
    await act(async () => { reply({ ok: true, id: 'a-1', result: { decisionId: 'toolu_q', answerId: 'a-1', outcome: 'notRecorded', message: 'lab has no record of this.' }, afterPubSeq: 11 }); });
    // Nothing more is owed by main: the actions stay.
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(expect.arrayContaining(['Send again', 'Check status']));
  });

  it('sends an effort and a model only once the person chose them, and shows the session\'s own model or none', async () => {
    const v = mount(async (channel) => channel === 'ai:queueRemotePrompt' ? { ok: true, id: 'x' } : undefined);
    const sent = async (text: string) => {
      const before = v.invoke.mock.calls.filter((c) => c[0] === 'ai:queueRemotePrompt').length;
      fireEvent.change(v.message(), { target: { value: text } });
      await act(async () => { fireEvent.click(v.sendButton()); });
      const all = v.invoke.mock.calls.filter((c) => c[0] === 'ai:queueRemotePrompt');
      expect(all).toHaveLength(before + 1);
      const { promptId: _id, ...options } = all.at(-1)![5] as Record<string, unknown>;
      return options;
    };
    // No model known: none is made up. The mode is on screen for this agent.
    expect([composer.props.currentModel, composer.props.effortLevel, composer.props.provider]).toEqual(['', null, 'claude-code']);
    expect(await sent('one')).toEqual({ mode: 'agent' });
    act(() => { const s = snapshot(); v.store.set(remoteSessionSnapshotAtom(KEY) as any, { ...s, session: { ...s.session, model: 'claude-code:opus' } }); });
    expect(composer.props.currentModel).toBe('claude-code:opus');
    expect(await sent('two')).toEqual({ mode: 'agent' });
    act(() => { composer.props.onEffortLevelChange('low'); composer.props.onModelChange('claude-code:sonnet'); composer.props.onModeChange('planning'); });
    expect([composer.props.currentModel, composer.props.effortLevel]).toEqual(['claude-code:sonnet', 'low']);
    expect(await sent('three')).toEqual({ mode: 'planning', effortLevel: 'low', model: 'claude-code:sonnet' });
  });

  it('a strip action holds its place while the call is out', async () => {
    let reply!: (value: unknown) => void;
    const v = mount(async (channel) => channel === 'remote-hosts:send-again' ? new Promise((resolve) => { reply = resolve; }) : undefined);
    const waiting = { id: 'a-1', op: 'answerDecision', state: 'needsUser', sessionId: 's1', decisionId: 'toolu_q', createdAt: 1, active: false, wasSent: true };
    act(() => { v.store.set(remoteSessionSnapshotAtom(KEY) as any, snapshot({ outbox: [waiting], pubSeq: 11 })); });
    fireEvent.click(await screen.findByText('Send again'));
    expect((await screen.findByText('Sending again…') as HTMLButtonElement).disabled).toBe(true);
    // The other action is offered as before.
    fireEvent.click(screen.getByText('Check status'));
    await waitFor(() => expect(v.invoke).toHaveBeenCalledWith('remote-hosts:check-status', 'rh_1', 'a-1'));
    await act(async () => { reply({ ok: false, id: 'a-1', state: 'refused', message: 'Press Retry', refusal: { code: 'internal', message: 'Press Retry' }, afterPubSeq: 10 }); });
    await screen.findByText('Send again');
    expect(screen.getByRole('alert').textContent).toBe('lab did not accept it.');
    // Main's later publications: the entry as the call left it, then being sent. What the call came to is over.
    act(() => { v.store.set(remoteSessionSnapshotAtom(KEY) as any, snapshot({ outbox: [waiting], pubSeq: 12 })); });
    expect(screen.queryByRole('alert')).not.toBeNull();
    act(() => { v.store.set(remoteSessionSnapshotAtom(KEY) as any, snapshot({ outbox: [{ ...waiting, state: 'pending', active: true }], pubSeq: 13 })); });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a strip action or a stop still out when the host is replaced or removed says nothing about it afterwards', async () => {
    for (const gone of [2, undefined]) {
      mocks.token = 1;
      let reject!: (error: Error) => void;
      const v = mount(async (channel) => (channel === 'remote-hosts:send-again' || channel === 'ai:cancelRemoteSession') ? new Promise((_resolve, fail) => { reject = fail; }) : undefined);
      const waiting = { id: 'a-1', op: 'answerDecision', state: 'needsUser', sessionId: 's1', decisionId: 'toolu_q', createdAt: 1, active: false, wasSent: true };
      const running = { status: 'running', turn: { promptId: 'p' }, queue: [], lastTurn: null, decisions: [] };
      act(() => { v.store.set(remoteSessionSnapshotAtom(KEY) as any, snapshot({ outbox: [waiting], pubSeq: 11, state: running })); });
      for (const press of ['Send again', 'Stop']) {
        mocks.token = 1;
        fireEvent.click(await screen.findByText(press));
        mocks.token = gone;
        await act(async () => { reject(new Error('old host failed')); await Promise.resolve(); });
        expect(screen.queryByRole('alert'), `${press}, ${gone}`).toBeNull();
      }
      cleanup();
    }
  });

  it('loads older rows from the oldest row shown', async () => {
    const v = mount(async (channel) => channel === 'remote-hosts:load-older' ? { added: 0, hasOlder: false, limitReached: false, epoch: 'e1', messages: [], oldestSeq: 0 } : undefined);
    act(() => { v.store.set(remoteSessionSnapshotAtom(KEY) as any, snapshot({ older: { loaded: 0, oldestSeq: 42, hasOlder: null, limitReached: false } })); });
    fireEvent.click(await screen.findByText('Load earlier messages'));
    await waitFor(() => expect(v.invoke).toHaveBeenCalledWith('remote-hosts:load-older', KEY, 42));
    await screen.findByText('This is the start of the session.');
  });
});
