/**
 * Sealing one decision block inside a markdown file, as text, and finding the
 * block the person read. Used by the phone's answer-only run sheet view
 * (`editor/plugins/DecisionPlugin/answerOnly.ts`), which answers against its
 * stored copy of the file rather than an editable buffer.
 *
 * Pure: given the file content as it is on disk now, the question the person
 * saw (its explicit id, if the fence had one, and its fingerprint) and their
 * answer, returns the file with only that one fence body replaced, or the
 * reason it cannot be sealed. Every byte outside the fence body is kept as it
 * was, including the line endings.
 *
 * The question is identified by what the person read, not by id alone: a
 * coordinator can rewrite a question and keep its id, and an answer to the old
 * question must not land on the new one (V17). A fence written without an id
 * is found by its fingerprint only when exactly one fence in the file asks
 * that question, and gets one stable id in the same write.
 *
 * React-free, editor-free and free of Node built-ins, so a browser bundle
 * imports it by deep path (`@nimbalyst/runtime/core/decisionSealPatch`).
 */

import { decisionOutcomeSummary, type DecisionBlockSource } from '@nimbalyst/collab-protocol';

import {
  decisionExplicitId,
  decisionQuestionFingerprint,
  parseDecisionFence,
  sealDecisionFence,
  type DecisionSealInput,
} from './decisionFence';
import { scanMarkdownFences, type MarkdownFence } from './runSheet';

export type RunSheetSealRefusal =
  /** No decision block with that id, or none matching an id-less question. */
  | 'question-not-found'
  /** The block with that id now asks something else. */
  | 'question-changed'
  /** An id-less question that no unsealed block matches any more. */
  | 'question-not-found-or-changed'
  /** More than one block matches (any of them sealed or not), so the target cannot be told apart. */
  | 'ambiguous-question'
  | 'already-sealed'
  | 'unparseable'
  /** `sealDecisionFence` refused the outcome for this question (for example, nothing chosen). */
  | 'invalid-answer';

export interface RunSheetSealTarget {
  /** The id written in the fence when it was shown; null when it had none. */
  explicitId: string | null;
  questionFingerprint: string;
}

export type RunSheetSealPatchResult =
  | {
      ok: true;
      /** The whole file with the one fence body sealed. */
      content: string;
    }
  | {
      ok: false;
      reason: RunSheetSealRefusal;
      /** For `already-sealed`: what the block was answered with, and by whom. */
      currentOutcome?: string;
      resolvedBy?: string;
      /** For `invalid-answer`: the seal guard's own reason. */
      detail?: string;
    };

export interface DecisionFenceAt {
  /** Index into `lines` of the first body line. */
  bodyStartLine: number;
  /** Index into `lines` one past the last body line (the closing fence line). */
  bodyEndLine: number;
  /** The body, `\r` stripped, as the parser reads it. */
  body: string;
  source: DecisionBlockSource | null;
  /** The fence as `scanMarkdownFences` found it. */
  fence: MarkdownFence;
}

function stripCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/** Closed `decision` fences, with their line spans in `lines` (the file split on `\n`). */
export function decisionFences(markdown: string, lines: string[] = markdown.split('\n')): DecisionFenceAt[] {
  const out: DecisionFenceAt[] = [];
  for (const fence of scanMarkdownFences(markdown)) {
    if (fence.language !== 'decision') continue;
    // An unclosed fence runs to the end of the file; sealing it would have to
    // invent the closing line, so it is not a target.
    if (fence.closeLine === null) continue;
    const body = lines.slice(fence.bodyStartLine, fence.bodyEndLine).map(stripCr).join('\n');
    out.push({ bodyStartLine: fence.bodyStartLine, bodyEndLine: fence.bodyEndLine, body, source: parseDecisionFence(body), fence });
  }
  return out;
}

/** Why no single block matched what the person read. */
export type DecisionMatchMiss =
  /** No block with that explicit id. */
  | 'not-found'
  /** The block with that id asks something else now. */
  | 'changed'
  /** No block asks that id-less question (it is gone or was reworded). */
  | 'not-found-or-changed'
  /** More than one block matches. */
  | 'ambiguous';

/**
 * The one block the person read, sealed or not. By explicit id, then the
 * fingerprint must still match; with no id, by fingerprint, counting every
 * block that asks it (sealed or not, with an id or without), so only a single
 * copy is a target (V25).
 */
export function matchDecisionFence(
  fences: readonly DecisionFenceAt[],
  target: RunSheetSealTarget,
): { ok: true; fence: DecisionFenceAt; source: DecisionBlockSource } | { ok: false; miss: DecisionMatchMiss } {
  if (target.explicitId !== null) {
    const matches = fences.filter((fence) => fence.source && decisionExplicitId(fence.source) === target.explicitId);
    if (matches.length === 0) return { ok: false, miss: 'not-found' };
    if (matches.length > 1) return { ok: false, miss: 'ambiguous' };
    const source = matches[0].source!;
    if (decisionQuestionFingerprint(source) !== target.questionFingerprint) return { ok: false, miss: 'changed' };
    return { ok: true, fence: matches[0], source };
  }
  const same = fences.filter((fence) => fence.source && decisionQuestionFingerprint(fence.source) === target.questionFingerprint);
  if (same.length === 0) return { ok: false, miss: 'not-found-or-changed' };
  if (same.length > 1) return { ok: false, miss: 'ambiguous' };
  return { ok: true, fence: same[0], source: same[0].source! };
}

function alreadySealed(source: DecisionBlockSource): Extract<RunSheetSealPatchResult, { ok: false }> {
  return {
    ok: false,
    reason: 'already-sealed',
    currentOutcome: decisionOutcomeSummary(source),
    resolvedBy: source.sealed?.resolvedBy,
  };
}

const SEAL_MISS: Record<DecisionMatchMiss, RunSheetSealRefusal> = {
  'not-found': 'question-not-found',
  changed: 'question-changed',
  'not-found-or-changed': 'question-not-found-or-changed',
  ambiguous: 'ambiguous-question',
};

type Located = { ok: true; fence: DecisionFenceAt } | Extract<RunSheetSealPatchResult, { ok: false }>;

export function locateDecisionFenceForSeal(markdown: string, lines: string[], target: RunSheetSealTarget): Located {
  const match = matchDecisionFence(decisionFences(markdown, lines), target);
  if (!match.ok) return { ok: false, reason: SEAL_MISS[match.miss] };
  if (match.source.sealed) return alreadySealed(match.source);
  return { ok: true, fence: match.fence };
}

/**
 * Seals the target question in `markdown`. `resolvedAt` is the time the
 * writer stamps on the write.
 */
export function sealDecisionInMarkdown(
  markdown: string,
  target: RunSheetSealTarget,
  seal: DecisionSealInput,
  resolvedAt: Date,
): RunSheetSealPatchResult {
  const lines = markdown.split('\n');
  const located = locateDecisionFenceForSeal(markdown, lines, target);
  if (!located.ok) return located;
  const { fence } = located;

  const sealed = sealDecisionFence(fence.body, { ...seal, resolvedAt });
  if (!sealed.ok) {
    return sealed.reason === 'unparseable'
      ? { ok: false, reason: 'unparseable' }
      : { ok: false, reason: 'invalid-answer', detail: sealed.reason };
  }

  // Keep the file's own line ending on the replaced lines: CRLF when the
  // fence's opening line had one.
  const crlf = fence.bodyStartLine > 0 && lines[fence.bodyStartLine - 1].endsWith('\r');
  const replacement = sealed.content.split('\n').map((line) => (crlf ? `${line}\r` : line));
  const next = [
    ...lines.slice(0, fence.bodyStartLine),
    ...replacement,
    ...lines.slice(fence.bodyEndLine),
  ].join('\n');
  return { ok: true, content: next };
}
