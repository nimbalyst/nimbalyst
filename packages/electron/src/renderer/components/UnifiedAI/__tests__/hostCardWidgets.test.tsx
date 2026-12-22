// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider } from 'jotai';
import { store } from '@nimbalyst/runtime/store/store';
import { registerInteractiveWidgetHost, unregisterInteractiveWidgetHost } from '@nimbalyst/runtime/store/atoms/interactiveWidgetHost';
import { AskUserQuestionWidget } from '@nimbalyst/runtime/ui/AgentTranscript/components/CustomToolWidgets/AskUserQuestionWidget';
import { ExitPlanModeWidget } from '@nimbalyst/runtime/ui/AgentTranscript/components/CustomToolWidgets/ExitPlanModeWidget';
import type { InteractiveWidgetHost } from '@nimbalyst/runtime/ui/AgentTranscript/components/CustomToolWidgets/InteractiveWidgetHost';
import { createHostWidgetHost } from '../hostWidgetHost';
import { publicationFromHostSnapshot, type HostCardsSnapshotPart, type HostDecisionCardView } from '../hostCards';
import { dispatchHostCards, hostCardsAtom, resetHostCards } from '../../../store/atoms/hostCardsStore';
import { acquireRemoteSession, initRemoteSessionListeners } from '../../../store/listeners/remoteSessionViews';

/**
 * The real question and plan widgets over the real card state and widget
 * host adapter, with `remote-hosts:answer-decision` as the only stub. What
 * a person can do on each card, and what each click sends.
 */

const QUESTION = { questions: [{ header: 'Color', question: 'Red or blue?', options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }], multiSelect: false }] };
const PLAN = { planFilePath: '/srv/app/plan.md' };

function toolMessage(name: string, id: string, args: unknown, extra: Record<string, unknown> = {}): any {
  return { id: 1, sequence: 1, createdAt: new Date(), type: 'tool_call', toolCall: { toolName: name, toolDisplayName: name, status: 'running', description: null, arguments: args, providerToolCallId: id, ...extra } };
}
/** A card main publishes; `paired: false` for a call no held host row shows raised. */
const card = (id: string, kind: string, over: Partial<HostDecisionCardView> & { paired?: boolean } = {}): HostDecisionCardView => {
  const { paired = true, ...rest } = over;
  return { toolCallId: id, kind, provenance: paired ? { kind: 'paired', decisionId: id, rowSeq: 2, raisedRowHeld: true } : { kind: 'noneInHeldRows' }, decisionState: 'open', closedBy: null, callEnded: false, ...rest };
};
/** Main's publication counter: each `part()` is one later publication. */
let pubN = 0;
function part(cards: HostDecisionCardView[], over: Partial<HostCardsSnapshotPart> = {}): HostCardsSnapshotPart {
  return { label: 'lab', epoch: 'e1', connection: { state: 'ready' }, state: { status: 'waiting' }, decisionCards: cards, outbox: [], resolvedIds: [], pubSeq: ++pubN, ...over };
}

let n = 0;
const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const c of cleanups.splice(0)) c();
});

/** One session: its key, a watch, an adapter registered for it, and the IPC calls it made. */
function session(reply: (input: any, call: number) => unknown | Promise<unknown>) {
  const key = `host:h:s${++n}`;
  const calls: any[] = [];
  const stop = vi.fn(async () => {});
  let ids = 0;
  const invoke = vi.fn(async (_channel: string, _key: string, input: any) => { calls.push(input); return reply(input, calls.length); });
  const host = createHostWidgetHost({ sessionKey: key, workspacePath: '/w', store, invoke, stop, newId: () => `${key}-a${++ids}` });
  registerInteractiveWidgetHost(key, host);
  cleanups.push(() => { unregisterInteractiveWidgetHost(key, host); resetHostCards(key, store); });
  const publish = (p: HostCardsSnapshotPart, watchId = 'w1') => act(() => dispatchHostCards(key, { type: 'publication', pub: publicationFromHostSnapshot(watchId, p) }, store));
  return { key, calls, stop, invoke, host, publish };
}

// Main names the publication its reply follows: the next `part()` is built after it.
const outcome = (input: any, rest: Record<string, unknown>) => ({ decisionId: input.decisionId, answerId: input.answerId, afterPubSeq: pubN, ...rest });
const option = (label: string) => screen.getAllByTestId('ask-user-question-option').find((el) => el.dataset.optionLabel === label)!;
const state = () => screen.getByTestId(/ask-user-question-widget|exit-plan-mode-widget/).dataset.state;
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

describe('host question and plan cards, mounted', () => {
  it('1 (G9): a queued answer refused later opens again with the refusal and what was chosen, and the next Submit and Cancel each send a new answer', async () => {
    const s = session((input) => outcome(input, { outcome: 'storeFailed', disposition: 'queued', message: 'Request is saved and queued' }));
    s.publish(part([card('q1', 'askUserQuestion')]));
    render(<Provider store={store}><AskUserQuestionWidget message={toolMessage('AskUserQuestion', 'q1', QUESTION)} isExpanded={false} onToggle={() => {}} sessionId={s.key} /></Provider>);
    fireEvent.click(option('Red'));
    fireEvent.click(screen.getByTestId('ask-user-question-submit'));
    await flush();
    expect(state()).toBe('held');
    expect(screen.getByTestId('ask-user-question-held').textContent).toMatch(/saved on this computer/);
    s.publish(part([card('q1', 'askUserQuestion')], { outbox: [{ id: s.calls[0].answerId, op: 'answerDecision', state: 'refused', decisionId: 'q1', refusal: { code: 'providerNotSignedIn', message: 'Claude is not signed in on lab.' }, createdAt: 1 }] }));
    expect(state()).toBe('pending');
    expect(screen.getByTestId('ask-user-question-note').textContent).toBe('The agent was not signed in on lab. Answering again sends a new answer.');
    expect(option('Red').dataset.selected).toBe('true');
    fireEvent.click(option('Blue'));
    fireEvent.click(screen.getByTestId('ask-user-question-submit'));
    await flush();
    expect(s.calls).toHaveLength(2);
    expect(s.calls[1].answerId).not.toBe(s.calls[0].answerId);
    expect(s.calls[1].answer).toEqual({ type: 'answer', value: { answers: { 'Red or blue?': 'Blue' } } });
    // Decline goes the same way.
    s.publish(part([card('q1', 'askUserQuestion')], { outbox: [{ id: s.calls[1].answerId, op: 'answerDecision', state: 'refused', decisionId: 'q1', refusal: { code: 'x', message: 'Refused.' }, createdAt: 2 }] }));
    fireEvent.click(screen.getByTestId('ask-user-question-cancel'));
    await flush();
    expect(s.calls[2]).toMatchObject({ answer: { type: 'decline' } });
    s.publish(part([card('q1', 'askUserQuestion')], { outbox: [{ id: s.calls[2].answerId, op: 'answerDecision', state: 'refused', decisionId: 'q1', refusal: { code: 'x', message: 'Refused.' }, createdAt: 3 }] }));
    fireEvent.click(screen.getByTestId('ask-user-question-cancel'));
    await flush();
    expect(s.calls).toHaveLength(4);
    expect(new Set(s.calls.map((c) => c.answerId)).size).toBe(4);
  });

  it('2 (N2a): an immediate retryable failure leaves every control live, and the same answer again resends the same id', async () => {
    const s = session((input, i) => outcome(input, i % 2 === 1 ? { outcome: 'notSent', message: 'lab is not reachable' } : { outcome: 'answerRejected', detail: 'hostStorageFailed', retry: 'sameId' }));
    s.publish(part([card('p1', 'exitPlanMode'), card('q1', 'askUserQuestion')]));
    render(<Provider store={store}><ExitPlanModeWidget message={toolMessage('ExitPlanMode', 'p1', PLAN)} isExpanded={false} onToggle={() => {}} sessionId={s.key} /></Provider>);
    for (const testId of ['exit-plan-mode-approve', 'exit-plan-mode-approve', 'exit-plan-mode-cancel', 'exit-plan-mode-cancel']) {
      fireEvent.click(screen.getByTestId(testId));
      await flush();
      expect(state()).toBe('pending');
      expect(screen.getByTestId('exit-plan-mode-notice').textContent).toMatch(/Answering again resends the same answer/);
    }
    fireEvent.click(screen.getByTestId('exit-plan-mode-deny'));
    fireEvent.change(screen.getByTestId('exit-plan-mode-feedback-input'), { target: { value: 'smaller steps' } });
    fireEvent.click(screen.getByTestId('exit-plan-mode-send-feedback'));
    await flush();
    expect(s.calls.map((c) => c.answer.type === 'decline' ? 'decline' : c.answer.value.approved ? 'approve' : 'deny')).toEqual(['approve', 'approve', 'decline', 'decline', 'deny']);
    expect(s.calls[1].answerId).toBe(s.calls[0].answerId);
    expect(s.calls[3].answerId).toBe(s.calls[2].answerId);
    expect(s.calls[4].answerId).not.toBe(s.calls[0].answerId);
    expect(s.stop).not.toHaveBeenCalled();
    cleanup();
    render(<Provider store={store}><AskUserQuestionWidget message={toolMessage('AskUserQuestion', 'q1', QUESTION)} isExpanded={false} onToggle={() => {}} sessionId={s.key} /></Provider>);
    fireEvent.click(option('Red'));
    fireEvent.click(screen.getByTestId('ask-user-question-submit'));
    await flush();
    fireEvent.click(screen.getByTestId('ask-user-question-submit'));
    await flush();
    expect(s.calls.slice(5).map((c) => c.answerId)).toEqual([s.calls[5].answerId, s.calls[5].answerId]);
    expect(state()).toBe('pending');
  });

  it('3 (G10): a reply to a view that was let go changes nothing on its replacement, which knows the card is closed', async () => {
    let release!: (value: unknown) => void;
    const s = session(() => new Promise((resolve) => { release = resolve; }));
    s.publish(part([card('p1', 'exitPlanMode'), card('q1', 'askUserQuestion')]));
    render(<Provider store={store}>
      <ExitPlanModeWidget message={toolMessage('ExitPlanMode', 'p1', PLAN)} isExpanded={false} onToggle={() => {}} sessionId={s.key} />
      <AskUserQuestionWidget message={toolMessage('AskUserQuestion', 'q1', QUESTION)} isExpanded={false} onToggle={() => {}} sessionId={s.key} />
    </Provider>);
    fireEvent.click(screen.getByTestId('exit-plan-mode-approve'));
    await flush();
    act(() => resetHostCards(s.key, store));
    s.publish(part([card('p1', 'exitPlanMode', { decisionState: 'notListed' }), card('q1', 'askUserQuestion', { decisionState: 'notListed' })]), 'w2');
    expect(screen.queryByTestId('exit-plan-mode-approve')).toBeNull();
    expect(screen.queryByTestId('ask-user-question-submit')).toBeNull();
    await act(async () => { release(outcome(s.calls[0], { outcome: 'notSent', message: 'lab is not reachable' })); await Promise.resolve(); });
    await flush();
    expect(screen.queryByTestId('exit-plan-mode-approve')).toBeNull();
    expect(screen.getByTestId('exit-plan-mode-held').textContent).toMatch(/asked earlier on lab; how it closed is not in the messages loaded here/);
  });

  it('4 (N9a): with two views registered, letting one go leaves the card under the host', async () => {
    const s = session(() => ({}));
    const second = createHostWidgetHost({ sessionKey: s.key, workspacePath: '/w', store, invoke: vi.fn(), stop: vi.fn(), newId: () => 'x' });
    registerInteractiveWidgetHost(s.key, second);
    s.publish(part([card('q1', 'askUserQuestion', { decisionState: 'notListed' })]));
    render(<Provider store={store}><AskUserQuestionWidget message={toolMessage('AskUserQuestion', 'q1', QUESTION)} isExpanded={false} onToggle={() => {}} sessionId={s.key} /></Provider>);
    expect(state()).toBe('held');
    act(() => unregisterInteractiveWidgetHost(s.key, second));
    expect(state()).toBe('held');
    act(() => unregisterInteractiveWidgetHost(s.key, s.host as InteractiveWidgetHost));
    registerInteractiveWidgetHost(s.key, second);
    act(() => unregisterInteractiveWidgetHost(s.key, second));
    // With no host-session view left the card has no host at all; it never shows a Submit that sends.
    expect((screen.queryByTestId('ask-user-question-submit') as HTMLButtonElement | null)?.disabled ?? true).toBe(true);
  });

  it('5 (N10, N6a, N11): the host decides over the transcript: skipped, errored and denied results, and a plan path that is text', () => {
    const s = session(() => ({}));
    s.publish(part([
      card('q1', 'askUserQuestion'),
      card('q2', 'askUserQuestion', { decisionState: 'notListed', closedBy: { answered: false, result: '{"outcome":"unknown","reason":null}' } }),
      card('q3', 'askUserQuestion', { decisionState: 'notListed', closedBy: { answered: false, result: '{"outcome":"interrupted","reason":null}' } }),
      card('p1', 'exitPlanMode', { decisionState: 'notListed', closedBy: { answered: false, result: '{"outcome":"interrupted","reason":null}' } }),
      card('p2', 'exitPlanMode', { decisionState: 'notListed', closedBy: { answered: true, result: 'Plan denied: handle the missing error case' } }),
      card('p3', 'exitPlanMode'),
    ]));
    const view = (node: React.ReactNode) => render(<Provider store={store}>{node}</Provider>);
    // Superseded by a later message in the transcript, yet still open on the host.
    view(<AskUserQuestionWidget message={toolMessage('AskUserQuestion', 'q1', QUESTION)} isExpanded={false} onToggle={() => {}} sessionId={s.key} superseded />);
    expect(state()).toBe('pending');
    expect(screen.getByTestId('ask-user-question-submit')).not.toBeNull();
    cleanup();
    for (const [id, text] of [['q2', /whether it was applied is unknown/], ['q3', /closed when lab restarted/]] as const) {
      view(<AskUserQuestionWidget message={toolMessage('AskUserQuestion', id, QUESTION, { isError: true, status: 'error', result: id === 'q2' ? '{"outcome":"unknown","reason":null}' : '{"outcome":"interrupted","reason":null}' })} isExpanded={false} onToggle={() => {}} sessionId={s.key} />);
      expect(state()).toBe('held');
      expect(screen.getByTestId('ask-user-question-held').textContent).toMatch(text);
      expect(screen.getByTestId('ask-user-question-widget').textContent).not.toMatch(/[{}]|Blocked/);
      cleanup();
    }
    view(<ExitPlanModeWidget message={toolMessage('ExitPlanMode', 'p1', PLAN, { isError: true, result: '{"outcome":"interrupted","reason":null}' })} isExpanded={false} onToggle={() => {}} sessionId={s.key} />);
    expect(screen.getByTestId('exit-plan-mode-held').textContent).toBe('This closed when lab restarted.');
    expect(screen.getByTestId('exit-plan-mode-widget').textContent).not.toMatch(/[{}]/);
    cleanup();
    view(<ExitPlanModeWidget message={toolMessage('ExitPlanMode', 'p2', PLAN, { status: 'completed', result: 'Plan denied: handle the missing error case' })} isExpanded={false} onToggle={() => {}} sessionId={s.key} />);
    expect(state()).toBe('denied');
    cleanup();
    view(<ExitPlanModeWidget message={toolMessage('ExitPlanMode', 'p3', PLAN)} isExpanded={false} onToggle={() => {}} sessionId={s.key} />);
    const path = screen.getByTestId('exit-plan-mode-plan-path');
    expect(path.textContent).toBe('/srv/app/plan.md');
    expect(path.closest('button')).toBeNull();
    expect(screen.queryByTestId('exit-plan-mode-new-session')).toBeNull();
  });

  it('7 (H2): a call that never was a decision on the host shows its own result read-only, with nothing to click', () => {
    const s = session(() => { throw new Error('nothing is sent'); });
    const unasked = (id: string, kind: string) => card(id, kind, { paired: false, decisionState: 'notListed', callEnded: true });
    s.publish(part([unasked('p1', 'exitPlanMode'), unasked('q1', 'askUserQuestion')], { state: { status: 'idle' } }));
    const plan = render(<Provider store={store}><ExitPlanModeWidget message={toolMessage('ExitPlanMode', 'p1', PLAN, { status: 'completed', result: 'User has approved your plan. You can now start coding.' })} isExpanded={false} onToggle={() => {}} sessionId={s.key} /></Provider>);
    expect(state()).toBe('approved');
    expect(screen.getByTestId('exit-plan-mode-approved').textContent).toBe('Approved');
    expect(screen.queryAllByRole('button')).toEqual([]);
    expect(screen.getByTestId('exit-plan-mode-plan-path').textContent).toBe('Plan: /srv/app/plan.md');
    expect(screen.queryByText(/Load earlier/)).toBeNull();
    plan.unmount();
    render(<Provider store={store}><AskUserQuestionWidget message={toolMessage('AskUserQuestion', 'q1', QUESTION, { status: 'completed', result: 'User has answered your questions: "Red or blue?"="Red". You can now continue.' })} isExpanded={false} onToggle={() => {}} sessionId={s.key} /></Provider>);
    expect(state()).toBe('completed');
    expect(screen.getAllByText(/^Selected:/).map((el) => el.textContent)).toEqual(['Selected: Red']);
    expect(screen.queryAllByRole('button')).toEqual([]);
    expect(s.calls).toEqual([]);
  });

  it('6 (N2b): Stop for now stops the turn only after the host applied this decline', async () => {
    const replies = [
      (input: any) => outcome(input, { outcome: 'decisionClosed', state: 'answered' }),
      (input: any) => outcome(input, { outcome: 'storeFailed', disposition: 'queued', message: 'q' }),
      (input: any) => outcome(input, { outcome: 'applied', state: 'declined', duplicate: false }),
    ];
    for (const [i, reply] of replies.entries()) {
      const s = session(reply);
      s.publish(part([card('p1', 'exitPlanMode')]));
      render(<Provider store={store}><ExitPlanModeWidget message={toolMessage('ExitPlanMode', 'p1', PLAN)} isExpanded={false} onToggle={() => {}} sessionId={s.key} /></Provider>);
      fireEvent.click(screen.getByTestId('exit-plan-mode-cancel'));
      await flush();
      await flush();
      expect(s.calls).toHaveLength(1);
      expect(s.stop).toHaveBeenCalledTimes(i === 2 ? 1 : 0);
      expect(screen.queryByTestId('exit-plan-mode-cancel')).toBeNull();
      cleanup();
    }
  });

  it('the snapshot listener feeds a watched host session\'s cards in the same turn, leaves a sandbox session alone, and resets on the last release', () => {
    let listener: ((payload: unknown) => void) | null = null;
    const watchIds: string[] = [];
    (window as any).electronAPI = {
      on: (channel: string, fn: (payload: unknown) => void) => { if (channel === 'ai:remoteSessionSnapshot') listener = fn; return () => { listener = null; }; },
      invoke: vi.fn(async (channel: string, ...args: unknown[]) => { if (channel === 'ai:watchRemoteSession') watchIds.push(args[2] as string); }),
    };
    const stopListening = initRemoteSessionListeners();
    cleanups.push(() => { stopListening(); delete (window as any).electronAPI; });
    const key = `host:h:s${++n}`;
    const release = acquireRemoteSession(key, '/w');
    const releaseSandbox = acquireRemoteSession('sandbox-session', '/w');
    const snapshot = (id: string, host?: HostCardsSnapshotPart) => ({ session: { id, messages: [] }, connected: true, hostOnline: true, syncing: false, executing: false, queuedPrompts: [], ...(host ? { host } : {}) });
    listener!({ watchId: watchIds[0], snapshot: snapshot(key, part([card('q1', 'askUserQuestion')])) });
    expect(store.get(hostCardsAtom(key))).toMatchObject({ watchId: watchIds[0], epoch: 'e1' });
    expect(store.get(hostCardsAtom(key)).statuses.get('q1')).toEqual({ phase: 'open' });
    listener!({ watchId: watchIds[1], snapshot: snapshot('sandbox-session') });
    expect([...hostCardsAtom.getParams()]).not.toContain('sandbox-session');
    releaseSandbox();
    release();
    expect(store.get(hostCardsAtom(key)).watchId).toBeNull();
    expect(store.get(hostCardsAtom(key)).cards.size).toBe(0);
  });
});
