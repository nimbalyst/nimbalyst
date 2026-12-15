// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { decisionQuestionFingerprint, parseDecisionFence } from '../../../../core/decisionFence';
import { AnswerOnlySeal, REFUSAL_TEXT, type AnsweredMessage } from '../answerOnly';

const QUESTION = 'id: deploy-scope\nask: Deploy both?\noptions: [Deploy both, Hold the deploy]';
const SHEET = [
  '---',
  'runSheet:',
  '  tracker: NIM-1',
  '---',
  '# Effort 1: example',
  '',
  '```steps',
  'items:',
  '  - { id: 1, title: One,   stage: built }',
  '```',
  '',
  '```decision',
  QUESTION,
  '```',
  '',
].join('\n');

function harness() {
  const posted: AnsweredMessage[] = [];
  const seal = new AnswerOnlySeal({
    post: (message) => posted.push(message),
    now: () => new Date(2026, 11, 15, 21, 30),
  });
  seal.loaded(SHEET);
  return { seal, posted };
}

const SECOND = 'id: second\nask: Ship it?\noptions: [Yes, No]';
const secondRequest = () => request({
  explicitId: 'second',
  questionFingerprint: decisionQuestionFingerprint(parseDecisionFence(SECOND)!),
  seal: { outcome: 'Yes', resolvedBy: 'You', votes: [] },
});

function request(overrides: Partial<Parameters<AnswerOnlySeal['sealBlock']>[0]> = {}) {
  return {
    filePath: null,
    explicitId: 'deploy-scope',
    questionFingerprint: decisionQuestionFingerprint(parseDecisionFence(QUESTION)!),
    seal: { outcome: 'Deploy both', resolvedBy: 'You', votes: [] },
    ...overrides,
  };
}

describe('AnswerOnlySeal', () => {
  it('in answer-only mode, an answer posts the loaded file with only that fence sealed', async () => {
    const { seal, posted } = harness();
    seal.setEnabled(true);
    const pending = seal.sealBlock(request());
    expect(posted).toHaveLength(1);
    const [message] = posted;
    expect(message.type).toBe('decisionAnswered');
    const before = SHEET.split('```decision')[0];
    expect(message.content.startsWith(before)).toBe(true);
    expect(message.content).toContain('resolved: Deploy both');
    expect(message.content).toContain('  - { id: 1, title: One,   stage: built }');
    seal.answerResult(message.revision, true);
    await expect(pending).resolves.toEqual({ handled: true, ok: true });
  });

  it('outside answer-only mode it declines, so the block seals as it always has, and posts nothing', async () => {
    const { seal, posted } = harness();
    await expect(seal.sealBlock(request())).resolves.toEqual({ handled: false });
    expect(posted).toEqual([]);
  });

  it('posts only the revision and the sealed file', () => {
    const { seal, posted } = harness();
    seal.setEnabled(true);
    void seal.sealBlock(request());
    expect(Object.keys(posted[0]).sort()).toEqual(['content', 'revision', 'type']);
  });

  it('no second answer is posted while one is unconfirmed', async () => {
    const { seal, posted } = harness();
    seal.setEnabled(true);
    void seal.sealBlock(request());
    await expect(seal.sealBlock(request())).resolves.toMatchObject({ handled: true, ok: false });
    expect(posted).toHaveLength(1);
  });

  // Native's stored row is the only authority for what is shown: an
  // acknowledgement changes nothing until native loads the stored file.
  it('an acknowledgement does not change the base; the stored file loaded afterwards does', async () => {
    const { seal, posted } = harness();
    seal.setEnabled(true);
    const first = seal.sealBlock(request());
    seal.answerResult(posted[0].revision, true);
    seal.answerResult(posted[0].revision, true); // a repeated ack changes nothing
    await expect(first).resolves.toEqual({ handled: true, ok: true });
    expect(seal.currentBase).toBe(SHEET);
    seal.loaded(posted[0].content);
    await expect(seal.sealBlock(request())).resolves.toEqual({
      handled: true,
      ok: false,
      error: REFUSAL_TEXT['already-sealed'],
    });
    expect(posted).toHaveLength(1);
  });

  // Review P9: reloading the same file while an answer is unconfirmed must not
  // leave later answers built on a stale copy.
  it('the same file reloaded mid-answer, then the stored answer, leaves a second question answerable', async () => {
    const sheet = `${SHEET}\n\`\`\`decision\n${SECOND}\n\`\`\`\n`;
    const { seal, posted } = harness();
    seal.loaded(sheet);
    seal.setEnabled(true);
    const first = seal.sealBlock(request());
    seal.loaded(sheet);
    seal.answerResult(posted[0].revision, true);
    await first;
    seal.loaded(posted[0].content);
    expect(seal.currentBase).toBe(posted[0].content);
    const next = seal.sealBlock(secondRequest());
    expect(posted).toHaveLength(2);
    expect(posted[1].content).toContain('resolved: Deploy both');
    expect(posted[1].content).toContain('resolved: "Yes"');
    seal.answerResult(posted[1].revision, true);
    await expect(next).resolves.toEqual({ handled: true, ok: true });
  });

  // Review P1, bundle half: an acknowledgement never replaces a newer loaded file.
  it('a newer file loaded while an answer is unconfirmed stays the base after the acknowledgement', async () => {
    const { seal, posted } = harness();
    seal.setEnabled(true);
    const first = seal.sealBlock(request());
    const newer = SHEET.replace('# Effort 1: example', '# Effort 1: example\n\nnew note');
    seal.loaded(newer);
    seal.answerResult(posted[0].revision, true);
    await first;
    expect(seal.currentBase).toBe(newer);
  });

  it('a failed save shows its error and leaves the question open to retry with the next revision', async () => {
    const { seal, posted } = harness();
    seal.setEnabled(true);
    const first = seal.sealBlock(request());
    seal.answerResult(posted[0].revision, false);
    await expect(first).resolves.toEqual({ handled: true, ok: false, error: 'Your answer was not saved on this device. Try again.' });
    expect(seal.currentBase).toBe(SHEET);
    const retry = seal.sealBlock(request());
    expect(posted).toHaveLength(2);
    expect(posted[1].revision).toBe(posted[0].revision + 1);
    expect(posted[1].content).toBe(posted[0].content);
    seal.answerResult(posted[1].revision, true);
    await expect(retry).resolves.toEqual({ handled: true, ok: true });
  });

  it('answers against the newest loaded version and refuses a question that was reworded since', async () => {
    const { seal, posted } = harness();
    seal.setEnabled(true);
    seal.loaded(SHEET.replace('Deploy both?', 'Deploy both now?'));
    await expect(seal.sealBlock(request())).resolves.toEqual({
      handled: true,
      ok: false,
      error: REFUSAL_TEXT['question-changed'],
    });
    expect(posted).toEqual([]);
  });

  it('a question asked twice is refused with its own sentence, and nothing is posted', async () => {
    const { seal, posted } = harness();
    seal.setEnabled(true);
    seal.loaded(SHEET + '\n```decision\n' + QUESTION + '\n```\n');
    await expect(seal.sealBlock(request())).resolves.toEqual({ handled: true, ok: false, error: REFUSAL_TEXT['ambiguous-question'] });
    expect(posted).toEqual([]);
  });
});
