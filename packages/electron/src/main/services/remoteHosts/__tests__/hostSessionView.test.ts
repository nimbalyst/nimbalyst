// @vitest-environment node
import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HostSessionState, HostTranscriptEntry } from '@nimbalyst/collab-protocol';
import { projectRawMessagesToViewMessages } from '@nimbalyst/runtime/ai/server/transcript/projectRawMessages';
import type { RawMessage } from '@nimbalyst/runtime/ai/server/transcript/TranscriptTransformer';
import { HostProjection } from '../hostProjection';
import { decorateHostTranscript, type HostCardPair, type HostDecisionCard } from '../hostTranscriptView';
import { EMPTY_HOST_CARDS, publicationFromHostSnapshot, reduceHostCards, type HostCardsState } from '../../../../renderer/components/UnifiedAI/hostCards';

/**
 * The host session view's transcript, from the host's rows: the
 * presentation-row check (does a host decision become the card the widgets
 * answer, and only through its own row), the decorations the view needs, and
 * the projection's memory bound over a moving cache.
 */

const QUESTION = { questions: [{ header: 'Color', question: 'Red or blue?', options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }], multiSelect: false }] };
const PLAN = { plan: '# Plan\n1. do it', planFilePath: '/srv/app/plan.md' };

function rowsOf(specs: ReadonlyArray<readonly [source: string, direction: 'input' | 'output', content: unknown, metadata?: Record<string, unknown>]>): HostTranscriptEntry[] {
  return specs.map(([source, direction, content, metadata], i) => ({ seq: (i + 1) * 2, createdAt: 1_000 + i, source, direction, content: typeof content === 'string' ? content : JSON.stringify(content), ...(metadata ? { metadata } : {}), hidden: false }));
}

async function view(rows: HostTranscriptEntry[], provider: string) {
  return new HostProjection().project({ key: 'host:h:s', provider, epoch: 'e1', rows, olderVersion: 0 });
}

function state(decisions: Array<{ decisionId: string; kind: string; state?: 'open' | 'delivering' }>): HostSessionState {
  return {
    sessionId: 's', epoch: 'e1', bootId: 'b', rev: 1, status: 'waiting', turn: null, queue: [], queueTotal: 0, lastTurn: null, headSeq: 0,
    decisions: decisions.map((d) => ({ decisionId: d.decisionId, kind: d.kind as 'askUserQuestion', title: 'Color', promptId: 'p1', state: d.state ?? 'open', openedAt: 1, bodyBytes: 10, renderable: true, declineAvailable: true })),
  };
}

const sdkToolUse = (id: string, name: string, input: unknown) => ['claude-code', 'output', { type: 'assistant', message: { id: `msg_${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } }] as const;
const brokerUse = (source: string, id: string, decisionId: string, name: string, kind: string, input: unknown) => [source, 'output', { type: 'nimbalyst_tool_use', id, name, input }, { decisionId, kind }] as const;
const brokerResult = (source: string, id: string, decisionId: string, kind: string, result: string, isError = false) => [source, 'output', { type: 'nimbalyst_tool_result', tool_use_id: id, result, is_error: isError }, { decisionId, kind }] as const;
const prompt = (source: string, text: string, metadata?: Record<string, unknown>) => (metadata ? [source, 'input', { prompt: text }, metadata] as const : [source, 'input', { prompt: text }] as const);
const ANSWERED = JSON.stringify({ answers: { 'Red or blue?': 'Blue' }, respondedAt: 1 });

describe('presentation rows: a host decision is the card its widget answers', () => {
  it('Claude: the provider row and the host row make one question card paired through the host row; open while listed, the host result once not', async () => {
    const open = rowsOf([prompt('claude-code', 'ask me'), sdkToolUse('toolu_q', 'AskUserQuestion', QUESTION), brokerUse('claude-code', 'toolu_q', 'toolu_q', 'AskUserQuestion', 'askUserQuestion', QUESTION)]);
    const shownOpen = decorateHostTranscript(await view(open, 'claude-code'), open, state([{ decisionId: 'toolu_q', kind: 'askUserQuestion' }]));
    const cards = shownOpen.messages.filter((m) => m.type === 'tool_call');
    expect(cards).toHaveLength(1);
    expect(cards[0].toolCall).toMatchObject({ toolName: 'AskUserQuestion', providerToolCallId: 'toolu_q', status: 'running' });
    expect(cards[0].toolCall!.result).toBeUndefined();
    expect(shownOpen.decisionCards).toEqual([{ toolCallId: 'toolu_q', kind: 'askUserQuestion', provenance: { kind: 'paired', decisionId: 'toolu_q', rowSeq: 6, raisedRowHeld: true }, decisionState: 'open', closedBy: null, callEnded: false }]);

    // Host row first, then the provider's: still one card.
    const reversed = rowsOf([prompt('claude-code', 'ask me'), brokerUse('claude-code', 'toolu_q', 'toolu_q', 'AskUserQuestion', 'askUserQuestion', QUESTION), sdkToolUse('toolu_q', 'AskUserQuestion', QUESTION)]);
    expect((await view(reversed, 'claude-code')).filter((m) => m.type === 'tool_call')).toHaveLength(1);

    const answered = rowsOf([
      prompt('claude-code', 'ask me'), sdkToolUse('toolu_q', 'AskUserQuestion', QUESTION), brokerUse('claude-code', 'toolu_q', 'toolu_q', 'AskUserQuestion', 'askUserQuestion', QUESTION),
      brokerResult('claude-code', 'toolu_q', 'toolu_q', 'askUserQuestion', ANSWERED),
      // A provider result after the host's would replace it in the projection; the card shows the host's.
      ['claude-code', 'output', { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_q', content: 'Request aborted', is_error: true }] } }],
    ]);
    const shownAnswered = decorateHostTranscript(await view(answered, 'claude-code'), answered, state([]));
    const card = shownAnswered.messages.find((m) => m.type === 'tool_call')!;
    expect(card.toolCall).toMatchObject({ status: 'completed', isError: false, result: ANSWERED });
    expect(shownAnswered.decisionCards).toEqual([{ toolCallId: 'toolu_q', kind: 'askUserQuestion', provenance: { kind: 'paired', decisionId: 'toolu_q', rowSeq: 6, raisedRowHeld: true }, decisionState: 'notListed', closedBy: { answered: true, result: ANSWERED }, callEnded: true }]);
  });

  it('Claude plan approval: one ExitPlanMode card paired with its decision; the host result reads as approved', async () => {
    const rows = rowsOf([prompt('claude-code', 'plan it'), sdkToolUse('toolu_p', 'ExitPlanMode', PLAN), brokerUse('claude-code', 'toolu_p', 'toolu_p', 'ExitPlanMode', 'exitPlanMode', PLAN)]);
    const shown = decorateHostTranscript(await view(rows, 'claude-code'), rows, state([{ decisionId: 'toolu_p', kind: 'exitPlanMode' }]));
    expect(shown.messages.filter((m) => m.type === 'tool_call').map((m) => [m.toolCall!.toolName, m.toolCall!.providerToolCallId])).toEqual([['ExitPlanMode', 'toolu_p']]);
    expect(shown.decisionCards).toMatchObject([{ toolCallId: 'toolu_p', kind: 'exitPlanMode', provenance: { kind: 'paired', decisionId: 'toolu_p', raisedRowHeld: true }, decisionState: 'open' }]);
    const approved = [...rows, ...rowsOf([brokerResult('claude-code', 'toolu_p', 'toolu_p', 'exitPlanMode', 'Plan approved')]).map((r) => ({ ...r, seq: 100 }))];
    expect(decorateHostTranscript(await view(approved, 'claude-code'), approved, state([])).messages.find((m) => m.type === 'tool_call')!.toolCall).toMatchObject({ status: 'completed', result: 'Plan approved' });
  });

  it('Codex: the card id carries the raised row’s seq, and the card is paired through that row', async () => {
    const decisionId = 'openai-codex:gen1:item_7';
    const rows = rowsOf([prompt('openai-codex', 'ask me'), brokerUse('openai-codex', 'item_7', decisionId, 'AskUserQuestion', 'askUserQuestion', QUESTION)]);
    const shown = decorateHostTranscript(await view(rows, 'openai-codex'), rows, state([{ decisionId, kind: 'askUserQuestion' }]));
    const card = shown.messages.find((m) => m.type === 'tool_call')!;
    expect(card.toolCall!.providerToolCallId).toMatch(/^nimtc\|item_7\|\d+\|4$/);
    expect(shown.decisionCards).toEqual([{ toolCallId: card.toolCall!.providerToolCallId, kind: 'askUserQuestion', provenance: { kind: 'paired', decisionId, rowSeq: 4, raisedRowHeld: true }, decisionState: 'open', closedBy: null, callEnded: false }]);
  });

  it('Codex: a raw id reused by a later generation pairs each card with its own decision, before and after the first one’s rows are trimmed', async () => {
    const g1 = 'openai-codex:g1:7';
    const g2 = 'openai-codex:g2:7';
    const rows = rowsOf([
      prompt('openai-codex', 'first'), brokerUse('openai-codex', '7', g1, 'AskUserQuestion', 'askUserQuestion', QUESTION),
      brokerResult('openai-codex', '7', g1, 'askUserQuestion', ANSWERED),
      prompt('openai-codex', 'second'), brokerUse('openai-codex', '7', g2, 'AskUserQuestion', 'askUserQuestion', QUESTION),
    ]);
    const projected = await view(rows, 'openai-codex');
    const pairs = new Map<string, HostCardPair>();
    const both = decorateHostTranscript(projected, rows, state([{ decisionId: g2, kind: 'askUserQuestion' }]), pairs);
    expect(both.decisionCards.map((c) => [c.provenance, c.decisionState])).toEqual([[{ kind: 'paired', decisionId: g1, rowSeq: 4, raisedRowHeld: true }, 'notListed'], [{ kind: 'paired', decisionId: g2, rowSeq: 10, raisedRowHeld: true }, 'open']]);
    // The cache trims the first generation's rows; the projector still holds its card.
    const trimmed = rows.filter((r) => r.seq > 6);
    const after = decorateHostTranscript(projected, trimmed, state([{ decisionId: g2, kind: 'askUserQuestion' }]), pairs);
    expect(after.decisionCards.map((c) => [c.provenance.kind === 'paired' && c.provenance.decisionId, c.decisionState, c.provenance.kind === 'paired' && c.provenance.raisedRowHeld])).toEqual([[g1, 'notListed', false], [g2, 'open', true]]);
    // With no earlier pairing, the old card is not paired at all: never with the later decision.
    const fresh = decorateHostTranscript(projected, trimmed, state([{ decisionId: g2, kind: 'askUserQuestion' }]));
    expect(fresh.decisionCards.map((c) => c.provenance)).toEqual([{ kind: 'noneInHeldRows' }, { kind: 'paired', decisionId: g2, rowSeq: 10, raisedRowHeld: true }]);
    // A pair once made does not change, even if a row were to say otherwise.
    const forged = trimmed.map((r) => (r.seq === 10 ? { ...r, metadata: { decisionId: 'openai-codex:g3:7', kind: 'askUserQuestion' } } : r));
    const kept = decorateHostTranscript(projected, forged, state([{ decisionId: 'openai-codex:g3:7', kind: 'askUserQuestion' }]), pairs);
    expect(kept.decisionCards[1]).toMatchObject({ provenance: { kind: 'paired', decisionId: g2, raisedRowHeld: false }, decisionState: 'notListed' });
  });
});

describe('what the view decides from the host', () => {
  it('takes the host’s state as the authority in both directions', async () => {
    const rows = rowsOf([
      prompt('claude-code', 'ask me'), sdkToolUse('toolu_q', 'AskUserQuestion', QUESTION), brokerUse('claude-code', 'toolu_q', 'toolu_q', 'AskUserQuestion', 'askUserQuestion', QUESTION),
      ['claude-code', 'output', { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_q', content: 'Request aborted', is_error: true }] } }],
    ]);
    const projected = await view(rows, 'claude-code');
    expect(projected.find((m) => m.type === 'tool_call')!.toolCall!.result).toBe('Request aborted');
    const card = (shown: ReturnType<typeof decorateHostTranscript>) => ({ call: shown.messages.find((m) => m.type === 'tool_call')!.toolCall!, card: shown.decisionCards[0] });
    // Listed open: answerable whatever the provider row says.
    const open = card(decorateHostTranscript(projected, rows, state([{ decisionId: 'toolu_q', kind: 'askUserQuestion' }])));
    expect(open.call).toMatchObject({ status: 'running', result: undefined });
    expect(open.card.decisionState).toBe('open');
    // Delivering: not open, and no provider result shown either.
    const delivering = card(decorateHostTranscript(projected, rows, state([{ decisionId: 'toolu_q', kind: 'askUserQuestion', state: 'delivering' }])));
    expect(delivering.call.result).toBeUndefined();
    expect(delivering.card.decisionState).toBe('delivering');
    // No longer listed and no host result yet: closed (the widget host says so), not answerable.
    expect(card(decorateHostTranscript(projected, rows, state([]))).card).toMatchObject({ decisionState: 'notListed', closedBy: null });
    // With no current state: neither open nor closed, and the provenance is the same either way.
    const none = card(decorateHostTranscript(projected, rows, null)).card;
    expect(none.decisionState).toBe('unknown');
    expect(none.provenance).toEqual(open.card.provenance);
  });

  it('says whether an unpaired card has its own result, and whether the host shows it was a decision (live check, 2026-12-22)', async () => {
    const sdkResult = (id: string, content: string) => ['claude-code', 'input', { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } }] as const;
    // The CLI let an ExitPlanMode through with no decision: only the provider's call and result.
    const unasked = rowsOf([prompt('claude-code', 'plan it'), sdkToolUse('toolu_p', 'ExitPlanMode', PLAN), sdkResult('toolu_p', 'User has approved your plan.')]);
    expect(decorateHostTranscript(await view(unasked, 'claude-code'), unasked, state([])).decisionCards).toEqual([
      expect.objectContaining({ toolCallId: 'toolu_p', provenance: { kind: 'noneInHeldRows' }, decisionState: 'notListed', callEnded: true }),
    ]);
    const running = rowsOf([prompt('claude-code', 'plan it'), sdkToolUse('toolu_p', 'ExitPlanMode', PLAN)]);
    expect(decorateHostTranscript(await view(running, 'claude-code'), running, state([])).decisionCards[0]).toMatchObject({ provenance: { kind: 'noneInHeldRows' }, callEnded: false });
    // The raised row is older than the rows held, but the host's result row names the call (history); the state says whether it is open now.
    const trimmed = rowsOf([sdkToolUse('toolu_q', 'AskUserQuestion', QUESTION), sdkResult('toolu_q', 'Request aborted'), brokerResult('claude-code', 'toolu_q', 'toolu_q', 'askUserQuestion', ANSWERED)]);
    expect(decorateHostTranscript(await view(trimmed, 'claude-code'), trimmed, state([])).decisionCards[0]).toMatchObject({ provenance: { kind: 'hostWitness' }, decisionState: 'notListed', callEnded: true });
    const listed = rowsOf([sdkToolUse('toolu_q', 'AskUserQuestion', QUESTION), sdkResult('toolu_q', 'Request aborted')]);
    expect(decorateHostTranscript(await view(listed, 'claude-code'), listed, state([{ decisionId: 'toolu_q', kind: 'askUserQuestion' }])).decisionCards[0]).toMatchObject({ provenance: { kind: 'noneInHeldRows' }, decisionState: 'open' });
    // An answer the host ran as a prompt after the turn names the decision too.
    const answeredLater = rowsOf([sdkToolUse('toolu_q', 'AskUserQuestion', QUESTION), sdkResult('toolu_q', 'Request aborted'), prompt('claude-code', 'Blue', { promptId: 'decision:toolu_q' })]);
    expect(decorateHostTranscript(await view(answeredLater, 'claude-code'), answeredLater, state([])).decisionCards[0]).toMatchObject({ provenance: { kind: 'hostWitness' }, decisionState: 'notListed' });
  });

  it('G28: a view opened from a cache that starts after the raised row shows no provider abort as the outcome, before or after the host state lists the question open', async () => {
    const sdkResult = (id: string, content: string) => ['claude-code', 'input', { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: true }] } }] as const;
    // The host raised the question before the provider's own call row; the provider later aborted its wait and the host kept it open.
    // The cached tail starts at the provider's call: the raised row is not held, and the view has no pairs and no state yet.
    const cached = rowsOf([sdkToolUse('toolu_q', 'AskUserQuestion', QUESTION), sdkResult('toolu_q', 'Request aborted')]);
    const projected = await view(cached, 'claude-code');
    let cards: HostCardsState = EMPTY_HOST_CARDS;
    const show = (st: HostSessionState | null, connection: { state: 'ready' } | { state: 'connecting'; attempt: number }, seq: number) => {
      const shown = decorateHostTranscript(projected, cached, st, new Map());
      cards = reduceHostCards(cards, { type: 'publication', pub: publicationFromHostSnapshot('w1', { label: 'lab', epoch: 'e1', connection, state: st ? { status: st.status } : null, decisionCards: shown.decisionCards, outbox: [], resolvedIds: [], pubSeq: seq }) });
      return cards.statuses.get('toolu_q');
    };
    const unknown = { phase: 'held', title: 'Status unknown', text: 'Current state from lab is not loaded here. See the connection status above.' };
    expect(show(null, { state: 'connecting', attempt: 1 }, 1)).toEqual(unknown);
    expect(show(null, { state: 'ready' }, 2)).toEqual(unknown);
    expect(show(state([{ decisionId: 'toolu_q', kind: 'askUserQuestion' }]), { state: 'ready' }, 3)).toEqual({ phase: 'held', title: 'Asked earlier', text: 'This question is waiting on lab, before the messages loaded here.' });
  });

  it('G33: an answered question trimmed down to its answer prompt is closed history, never one that can be answered', async () => {
    const sdkResult = (id: string, content: string) => ['claude-code', 'input', { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: true }] } }] as const;
    // Raised, the provider's own call and abort, the host's answered result, then the answer run as a prompt.
    const all = rowsOf([
      prompt('claude-code', 'ask me'), brokerUse('claude-code', 'toolu_q', 'toolu_q', 'AskUserQuestion', 'askUserQuestion', QUESTION),
      sdkToolUse('toolu_q', 'AskUserQuestion', QUESTION), sdkResult('toolu_q', 'Request aborted'),
      brokerResult('claude-code', 'toolu_q', 'toolu_q', 'askUserQuestion', ANSWERED),
      prompt('claude-code', 'Blue', { promptId: 'decision:toolu_q' }), ['claude-code', 'output', { type: 'text', content: 'Blue it is.' }],
    ]);
    const idle: HostSessionState = { ...state([]), status: 'idle' };
    const projection = new HostProjection();
    const pairs = new Map<string, HostCardPair>();
    let cards: HostCardsState = EMPTY_HOST_CARDS;
    let pubSeq = 0;
    const show = async (rows: HostTranscriptEntry[], olderVersion: number) => {
      const messages = await projection.project({ key: 'host:h:s', provider: 'claude-code', epoch: 'e1', rows, olderVersion });
      const shown = decorateHostTranscript(messages, rows, idle, pairs);
      cards = reduceHostCards(cards, { type: 'publication', pub: publicationFromHostSnapshot('w1', { label: 'lab', epoch: 'e1', connection: { state: 'ready' }, state: { status: 'idle' }, decisionCards: shown.decisionCards, outbox: [], resolvedIds: [], pubSeq: ++pubSeq }) });
      return cards.statuses.get('toolu_q');
    };
    // The window first held the call without the raised row before it, so it has no pair; then its range trims to the answer prompt.
    await show(all.slice(2), 0);
    const trimmed = await show(all.slice(5), 0);
    expect(trimmed?.phase).toBe('held');
    expect(trimmed?.phase === 'held' ? trimmed.text : '').not.toMatch(/can be answered/);
    expect(trimmed).toMatchObject({ phase: 'held', title: 'Closed' });
    // With the earlier rows loaded the same card reads as answered.
    expect(await show(all, 1)).toEqual({ phase: 'answered' });
  });

  it('leaves out only the answer prompt row the host marked with a decision it raised here', async () => {
    const text = 'You asked me: "Red or blue?"\n\nMy answer: Blue';
    const rows = rowsOf([
      prompt('claude-code', text), // typed before the question: not an answer
      prompt('claude-code', 'ask me'), sdkToolUse('toolu_q', 'AskUserQuestion', QUESTION), brokerUse('claude-code', 'toolu_q', 'toolu_q', 'AskUserQuestion', 'askUserQuestion', QUESTION),
      brokerResult('claude-code', 'toolu_q', 'toolu_q', 'askUserQuestion', ANSWERED),
      prompt('claude-code', text, { mode: 'agent', promptId: 'decision:toolu_q' }), // the answer prompt
      ['claude-code', 'output', { type: 'text', content: 'Blue it is.' }],
      prompt('claude-code', text), // typed again afterwards, same text: shown
      prompt('claude-code', 'other', { promptId: 'decision:toolu_unknown' }), // a decision this view never saw: shown
    ]);
    const shown = decorateHostTranscript(await view(rows, 'claude-code'), rows, state([]));
    expect(shown.hiddenAnswerPrompts).toEqual(['toolu_q']);
    expect(shown.messages.map((m) => [m.type, m.type === 'tool_call' ? m.toolCall!.toolName : m.text])).toEqual([
      ['user_message', text], ['user_message', 'ask me'], ['tool_call', 'AskUserQuestion'], ['assistant_message', 'Blue it is.'], ['user_message', text], ['user_message', 'other'],
    ]);
    // A host that does not mark the row: the prompt stays visible.
    const unmarked = rows.map((r) => (r.metadata?.promptId === 'decision:toolu_q' ? { ...r, metadata: { mode: 'agent' } } : r));
    expect(decorateHostTranscript(await view(unmarked, 'claude-code'), unmarked, state([])).hiddenAnswerPrompts).toEqual([]);
  });

  it('lists an open decision whose card is older than the rows held', async () => {
    const rows = rowsOf([prompt('claude-code', 'later prompt')]);
    expect(decorateHostTranscript(await view(rows, 'claude-code'), rows, state([{ decisionId: 'toolu_old', kind: 'askUserQuestion' }])).openWithoutCard).toEqual([{ decisionId: 'toolu_old', kind: 'askUserQuestion', title: 'Color' }]);
  });
});

/** A small deterministic generator (mulberry32), so a failing seed replays. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('projection over a moving cache (seeded)', () => {
  /**
   * A host with rows 1..N (even seqs user prompts, odd seqs replies), a
   * cached range [lo, hi] that grows and is trimmed from the front, older
   * rows a window loaded below it, and replacements. Steps: append, trim,
   * load older, replace (same or new epoch), reproject without change.
   *
   * Invariants after every step:
   * - P1: the messages equal a projection from scratch of every row given
   *   since the last build (the rows shown, plus rows trimmed from the front
   *   since then, which stay visible until the next build).
   * - P2: the rows the runtime has been given since its last build exceed
   *   what is shown by at most one bound's worth plus what this step added.
   * - P3: bytes, the same.
   *
   * Cannot produce: tool calls (whose start and result could straddle a
   * trim), subagents, a provider change, rows that arrive out of seq order.
   */
  const BOUNDS = { maxRows: 12, maxBytes: 600 };
  const text = (seq: number, generation: number) => (seq % 2 === 0 ? `prompt ${seq}.${generation}` : `reply ${seq}.${generation}`);
  const row = (seq: number, generation: number): HostTranscriptEntry => seq % 2 === 0
    ? { seq, createdAt: seq, source: 'claude-code', direction: 'input', content: JSON.stringify({ prompt: text(seq, generation) }), hidden: false }
    : { seq, createdAt: seq, source: 'claude-code', direction: 'output', content: JSON.stringify({ type: 'text', content: text(seq, generation) }), hidden: false };
  const asRaw = (r: HostTranscriptEntry): RawMessage => ({ id: r.seq, sessionId: 'k', source: r.source, direction: r.direction as RawMessage['direction'], content: r.content, createdAt: new Date(r.createdAt), hidden: r.hidden });
  const shape = (messages: Awaited<ReturnType<HostProjection['project']>>) => messages.map((m) => `${m.type}:${m.text}`);

  async function run(seed: number, steps: number): Promise<{ builds: number }> {
    const random = rng(seed);
    const projection = new HostProjection(BOUNDS);
    let epoch = 1;
    let generation = 0;
    let lo = 1;
    let hi = 1;
    let olderFrom: number | null = null;
    let olderVersion = 0;
    for (let step = 0; step < steps; step++) {
      const roll = random();
      let added = 0;
      if (roll < 0.45) {
        added = 1 + Math.floor(random() * 4);
        hi += added;
      } else if (roll < 0.7) {
        // The cache trims from the front; older rows no longer join it and go.
        const newLo = Math.min(hi, lo + 1 + Math.floor(random() * 5));
        if (newLo !== lo && olderFrom !== null) { olderFrom = null; olderVersion++; }
        lo = newLo;
      } else if (roll < 0.85) {
        const from = olderFrom ?? lo;
        if (from > 1) {
          const next = Math.max(1, from - 1 - Math.floor(random() * 4));
          const held = hi - next + 1;
          if (held <= BOUNDS.maxRows) { olderFrom = next; olderVersion++; added = from - next; }
        }
      } else if (roll < 0.95) {
        // Replaced: another epoch, or a reset in the same one; rows read differently now.
        if (random() < 0.5) epoch++;
        generation++;
        olderFrom = null;
        olderVersion++;
        projection.reset();
        added = hi - lo + 1;
      }
      const shown: HostTranscriptEntry[] = [];
      for (let seq = olderFrom ?? lo; seq <= hi; seq++) shown.push(row(seq, generation));
      const messages = await projection.project({ key: 'k', provider: 'claude-code', epoch: `e${epoch}`, rows: shown, olderVersion });
      const stats = projection.stats();
      const where = `seed ${seed} step ${step}`;
      expect(stats.builtFrom, `built from ${where}`).toBeLessThanOrEqual(shown[0].seq);
      const given: HostTranscriptEntry[] = [];
      for (let seq = stats.builtFrom; seq <= hi; seq++) given.push(row(seq, generation));
      const fresh = await projectRawMessagesToViewMessages(given.map(asRaw), 'claude-code');
      expect(shape(messages), `P1 ${where}`).toEqual(shape(fresh));
      expect(stats.held, `held ${where}`).toBe(shown.length);
      expect(stats.processed - stats.held, `P2 ${where}`).toBeLessThanOrEqual(BOUNDS.maxRows + added);
      // A step adds at most the rows it shows.
      const shownBytes = shown.reduce((sum, r) => sum + r.content.length, 0);
      expect(stats.processedBytes - stats.heldBytes, `P3 ${where}`).toBeLessThanOrEqual(BOUNDS.maxBytes + shownBytes);
    }
    return { builds: projection.builds };
  }

  it('matches a projection from scratch and stays within its bound, for many seeds', async () => {
    let builds = 0;
    for (let seed = 1; seed <= 40; seed++) builds += (await run(seed, 120)).builds;
    // The bound is reached and rebuilds happen; a run that never rebuilt would not test P2.
    expect(builds).toBeGreaterThan(40);
  });

  it('a range that only appends and trims keeps the runtime bounded across a long session', async () => {
    const projection = new HostProjection(BOUNDS);
    let lo = 1;
    for (let hi = 1; hi <= 2_000; hi++) {
      if (hi - lo + 1 > 10) lo = hi - 9;
      const shown: HostTranscriptEntry[] = [];
      for (let seq = lo; seq <= hi; seq++) shown.push(row(seq, 0));
      await projection.project({ key: 'k', provider: 'claude-code', epoch: 'e1', rows: shown, olderVersion: 0 });
      expect(projection.stats().processed).toBeLessThanOrEqual(10 + BOUNDS.maxRows + 1);
    }
  });
});

// The cards and decisions seeded model moved to `hostCardsModel.test.ts` (two windows, the outbox, remounts and reloads).

describe('cost of one publication at the cache bound', () => {
  /**
   * A bounded measurement, not a benchmark: main's work per appended row
   * (projection plus decoration) and the JSON size of what one publication
   * sends a window, for a session whose cached rows are just under the
   * cache's byte bound. Numbers are printed for the handoff; the assertions
   * hold only what must not regress: decoration is linear in the cards, and
   * a publication no longer carries the raw rows.
   */
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const time = (fn: () => unknown, runs = 3) => median(Array.from({ length: runs }, () => { const t = performance.now(); fn(); return performance.now() - t; }));

  it('reports work per appended row and publication size, and decorates in time linear in the cards', async () => {
    const body = 'x'.repeat(860);
    const make = (seq: number): HostTranscriptEntry => ({ seq, createdAt: 1_000 + seq, source: 'claude-code', direction: 'input', content: JSON.stringify({ prompt: `${seq} ${body}` }), hidden: false });
    let rows: HostTranscriptEntry[] = [];
    let bytes = 0;
    for (let seq = 1; ; seq++) {
      const row = make(seq);
      const size = Buffer.byteLength(JSON.stringify(row));
      if (bytes + size > 8 * 1024 * 1024 * 0.99) break;
      rows.push(row);
      bytes += size;
    }
    const projection = new HostProjection();
    const project = (r: HostTranscriptEntry[]) => projection.project({ key: 'host:h:s', provider: 'claude-code', epoch: 'e1', rows: r, olderVersion: 0 });
    let t = performance.now();
    let messages = await project(rows);
    const coldProject = performance.now() - t;
    t = performance.now();
    let shown = decorateHostTranscript(messages, rows, state([]));
    const coldDecorate = performance.now() - t;
    const steps: Array<{ project: number; decorate: number }> = [];
    for (let i = 0; i < 5; i++) {
      rows = [...rows.slice(1), make(rows.at(-1)!.seq + 1)];
      t = performance.now();
      messages = await project(rows);
      const p = performance.now() - t;
      t = performance.now();
      shown = decorateHostTranscript(messages, rows, state([]));
      steps.push({ project: p, decorate: performance.now() - t });
    }
    const publication = Buffer.byteLength(JSON.stringify({ messages: shown.messages, decisionCards: shown.decisionCards }));
    const withRows = Buffer.byteLength(JSON.stringify({ rows, messages: shown.messages, decisionCards: shown.decisionCards }));

    // Decoration with many decision cards: 1,000 and 4,000 distinct Codex questions.
    const cardsRows = (n: number) => rowsOf(Array.from({ length: n }, (_, i) => brokerUse('openai-codex', `item_${i}`, `openai-codex:g:${i}`, 'AskUserQuestion', 'askUserQuestion', QUESTION)));
    const r1 = cardsRows(1_000);
    const r4 = cardsRows(4_000);
    const m1 = await view(r1, 'openai-codex');
    const m4 = await view(r4, 'openai-codex');
    // The fastest of several runs: other load only ever adds time, and a ratio of medians failed beside the whole suite.
    const best = (fn: () => unknown, runs = 9) => Math.min(...Array.from({ length: runs }, () => time(fn, 1)));
    const d1 = best(() => decorateHostTranscript(m1, r1, state([])));
    const d4 = best(() => decorateHostTranscript(m4, r4, state([])));
    expect(decorateHostTranscript(m4, r4, state([])).decisionCards.filter((c) => c.provenance.kind === 'paired')).toHaveLength(4_000);

    // Printed to a file only when asked (the test setup captures console output).
    if (process.env.HOST_COST_REPORT) writeFileSync(process.env.HOST_COST_REPORT, `[cost] rows ${rows.length}, raw ${bytes} B; cold project ${coldProject.toFixed(1)} ms, decorate ${coldDecorate.toFixed(1)} ms; per appended row project ${steps.map((s) => s.project.toFixed(1)).join('/')} ms, decorate ${steps.map((s) => s.decorate.toFixed(1)).join('/')} ms; publication ${publication} B (with raw rows ${withRows} B); decorate 1000 cards ${d1.toFixed(1)} ms, 4000 cards ${d4.toFixed(1)} ms\n`);
    expect(publication).toBeLessThan(withRows - bytes * 0.9);
    // Linear, with room for noise: a quadratic pass would be about 16 times slower for 4 times the cards.
    expect(d4 / Math.max(d1, 0.5)).toBeLessThan(8);
  });
});
