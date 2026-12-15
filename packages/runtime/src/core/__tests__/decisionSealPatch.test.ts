// @vitest-environment node
/**
 * Sealing one decision block in a markdown file lands only on the question
 * the person read, and keeps every byte outside that fence. Ported from the
 * desktop (`runSheetSeal.test.ts`) and phone (`answerOnly.test.ts`) copies
 * when the patch moved here, so nothing is lost when those copies go.
 */

import { describe, expect, it } from 'vitest';

import { decisionQuestionFingerprint, parseDecisionFence } from '../decisionFence';
import { sealDecisionInMarkdown } from '../decisionSealPatch';

const Q1 = 'id: q1\nask: Deploy to staging?\noptions: [Yes, No]';
const FINGERPRINT = decisionQuestionFingerprint(parseDecisionFence(Q1)!);
const at = new Date('2026-12-15T14:00:00.000Z');
const yes = { outcome: 'Yes', resolvedBy: 'operator', votes: [] };

function sheetText(question = Q1): string {
  return [
    '---', 'runSheet:', '  allowed: []', '---', '# Effort', '',
    '```steps', 'stages: [built, reviewed]', 'items:', '  - { id: 1, title: One, stage: built }', '```', '',
    '```decision', question, '```', '',
  ].join('\n');
}

describe('sealDecisionInMarkdown', () => {
  it('replaces only the fence body, keeping CRLF, tilde fences and every other byte', () => {
    const crlf = [
      '---', 'runSheet: {}', '---', '<!-- keep -->', '~~~decision', 'id: q1', 'ask: Deploy to staging?', 'options: [Yes, No]', 'note: unknown key', '~~~', 'tail text', '',
    ].join('\r\n');
    const fingerprint = decisionQuestionFingerprint(parseDecisionFence('id: q1\nask: Deploy to staging?\noptions: [Yes, No]\nnote: unknown key')!);
    const result = sealDecisionInMarkdown(crlf, { explicitId: 'q1', questionFingerprint: fingerprint }, yes, at);
    if (!result.ok) throw new Error(result.reason);
    const before = crlf.split('\r\n');
    const after = result.content.split('\r\n');
    expect(after.slice(0, 5)).toEqual(before.slice(0, 5));
    expect(after.slice(-3)).toEqual(before.slice(-3));
    expect(result.content).not.toMatch(/[^\r]\n/);
    expect(result.content).toContain('note: unknown key');
    expect(result.content).toContain('resolved: "Yes"');
  });

  it('keeps everything before the fence byte for byte and ends every line with CRLF in a CRLF id-less sheet', () => {
    const idless = 'ask: Deploy both?\noptions: [Deploy both, Hold]';
    const crlf = sheetText(idless).replace(/\n/g, '\r\n');
    const fingerprint = decisionQuestionFingerprint(parseDecisionFence(idless)!);
    const result = sealDecisionInMarkdown(crlf, { explicitId: null, questionFingerprint: fingerprint }, { ...yes, outcome: 'Deploy both' }, at);
    if (!result.ok) throw new Error(result.reason);
    expect(result.content.split('```decision')[0]).toBe(crlf.split('```decision')[0]);
    expect(result.content.endsWith('```\r\n')).toBe(true);
    expect(result.content.split('\n').every((line, index, all) => index === all.length - 1 || line.endsWith('\r'))).toBe(true);
  });

  it('seals a question written without an id by its fingerprint, with the id it was shown under', () => {
    const idless = 'ask: Deploy to staging?\noptions: [Yes, No]';
    const shown = parseDecisionFence(idless)!.id;
    const fingerprint = decisionQuestionFingerprint(parseDecisionFence(idless)!);
    const result = sealDecisionInMarkdown(sheetText(idless), { explicitId: null, questionFingerprint: fingerprint }, yes, at);
    if (!result.ok) throw new Error(result.reason);
    const ids = [...result.content.matchAll(/^id: (\S+)$/gm)].map((match) => match[1]);
    expect(ids).toEqual([shown]);
  });

  it('refuses id-less twins as ambiguous', () => {
    const idless = 'ask: Deploy to staging?\noptions: [Yes, No]';
    const fingerprint = decisionQuestionFingerprint(parseDecisionFence(idless)!);
    const twice = sheetText(idless).replace('```decision', `\`\`\`decision\n${idless}\n\`\`\`\n\n\`\`\`decision`);
    expect(sealDecisionInMarkdown(twice, { explicitId: null, questionFingerprint: fingerprint }, yes, at)).toEqual({ ok: false, reason: 'ambiguous-question' });
  });

  it('refuses a stale id-less answer once an identical copy of the question exists, sealed or not (V25)', () => {
    const idless = 'ask: Deploy to staging?\noptions: [Yes, No]';
    const target = { explicitId: null, questionFingerprint: decisionQuestionFingerprint(parseDecisionFence(idless)!) };
    const sealedA = sealDecisionInMarkdown(sheetText(idless), target, yes, at);
    if (!sealedA.ok) throw new Error(sealedA.reason);
    expect(sealDecisionInMarkdown(sealedA.content, target, yes, at)).toMatchObject({ ok: false, reason: 'already-sealed' });
    const withB = `${sealedA.content}\n\`\`\`decision\n${idless}\n\`\`\`\n`;
    expect(sealDecisionInMarkdown(withB, target, { ...yes, outcome: 'No' }, at)).toEqual({ ok: false, reason: 'ambiguous-question' });
  });

  it('refuses a question rewritten under the same id, a removed question, a reworded id-less one, and one already answered', () => {
    const target = { explicitId: 'q1', questionFingerprint: FINGERPRINT };
    const rewritten = sheetText('id: q1\nask: Deploy to production?\noptions: [Yes, No]');
    expect(sealDecisionInMarkdown(rewritten, target, yes, at)).toEqual({ ok: false, reason: 'question-changed' });
    expect(sealDecisionInMarkdown(sheetText('id: q2\nask: Other?\noptions: [A]'), target, yes, at)).toEqual({ ok: false, reason: 'question-not-found' });
    expect(sealDecisionInMarkdown(sheetText('ask: Reworded?\noptions: [Yes, No]'), { explicitId: null, questionFingerprint: FINGERPRINT }, yes, at)).toEqual({
      ok: false,
      reason: 'question-not-found-or-changed',
    });
    const sealed = sealDecisionInMarkdown(sheetText(), target, yes, at);
    if (!sealed.ok) throw new Error(sealed.reason);
    expect(sealDecisionInMarkdown(sealed.content, target, { ...yes, outcome: 'No' }, at)).toEqual({
      ok: false,
      reason: 'already-sealed',
      currentOutcome: 'Yes',
      resolvedBy: 'operator',
    });
  });

  it('refuses an outcome the question does not offer, and never targets an unclosed fence', () => {
    expect(sealDecisionInMarkdown(sheetText(), { explicitId: 'q1', questionFingerprint: FINGERPRINT }, { ...yes, outcome: [] as never }, at)).toMatchObject({
      ok: false,
      reason: 'invalid-answer',
    });
    const unclosed = sheetText().replace(/```\n$/, '');
    expect(sealDecisionInMarkdown(unclosed, { explicitId: 'q1', questionFingerprint: FINGERPRINT }, yes, at)).toEqual({ ok: false, reason: 'question-not-found' });
  });
});
