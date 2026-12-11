/**
 * A tool call on a row a fork shows from its parent's history (#2117).
 *
 * The parent's own transcript renders the same tool call, with the same
 * provider tool call id, through the live widgets. Those widgets keep drafts,
 * submission state and the mounted-question registry keyed by that id, so a
 * live widget on the fork's copy would read and write the parent's state (and
 * hide the parent's pending-question fallback). This card is drawn from the
 * row's recorded arguments and result alone: no atom, no registry, no host,
 * nothing to click. It changes only when the fork reloads its history.
 */

import React from 'react';
import type { TranscriptViewMessage } from '../../../ai/server/types';
import { stripMcpPrefix } from '../../../ai/server/interactivePromptTools';
import { MaterialSymbol } from '../../icons/MaterialSymbol';
import { formatToolDisplayName } from '../utils/toolNameFormatter';
import {
  erroredQuestionOutcome,
  parseAnswers,
  parseCancelledResult,
  toolResultText,
} from './CustomToolWidgets/askUserQuestionResult';
import { parseRequestUserInputResult } from './CustomToolWidgets/requestUserInputFieldLogic';

const NOT_ANSWERED = 'Not answered in the original session';
const MAX_TEXT = 2000;

function clip(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}...` : text;
}

function formatValue(value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.map(formatValue).filter(Boolean).join(', ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function stringifyArgs(args: unknown): string {
  if (args === undefined || args === null) return '';
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

interface Line {
  label: string;
  detail?: string;
  value: string;
}

interface QuestionView {
  lines: Line[];
  status: string;
  title?: string;
}

/** Questions and recorded answers for AskUserQuestion; null when the arguments are not that shape. */
function askLines(toolCall: NonNullable<TranscriptViewMessage['toolCall']>): QuestionView | null {
  const questions: any[] = Array.isArray((toolCall.arguments as any)?.questions) ? (toolCall.arguments as any).questions : [];
  if (questions.length === 0) return null;
  const errored = erroredQuestionOutcome(toolCall);
  const result = toolCall.result;
  const answers = errored ? {} : parseAnswers(toolCall.arguments, result);
  const cancelled = errored ? errored.kind === 'cancelled' : parseCancelledResult(result).cancelled;
  const lines = questions.map((q): Line => ({
    label: typeof q?.question === 'string' ? q.question : '',
    detail: Array.isArray(q?.options)
      ? q.options.map((o: any) => (typeof o?.label === 'string' ? o.label : '')).filter(Boolean).join(' / ')
      : undefined,
    value: formatValue(answers[q?.question]),
  }));
  const answered = lines.some(l => l.value);
  return { lines, status: answered ? 'Answered' : cancelled ? 'Cancelled' : errored?.kind === 'blocked' ? 'Blocked' : NOT_ANSWERED };
}

/** Fields and recorded answers for PromptForUserInput / RequestUserInput. */
function formLines(toolCall: NonNullable<TranscriptViewMessage['toolCall']>): QuestionView | null {
  const args = toolCall.arguments as any;
  const fields: any[] = Array.isArray(args?.fields) ? args.fields : [];
  if (fields.length === 0) return null;
  const parsed = toolCall.isError ? null : parseRequestUserInputResult(toolCall.result);
  const answers = parsed?.answers ?? {};
  const lines = fields.map((f): Line => ({
    label: typeof f?.label === 'string' ? f.label : String(f?.id ?? ''),
    value: formatValue((answers as Record<string, unknown>)[f?.id]),
  }));
  const answered = lines.some(l => l.value);
  return {
    lines,
    title: typeof args?.title === 'string' ? args.title : undefined,
    status: answered ? 'Answered' : parsed?.cancelled ? 'Cancelled' : NOT_ANSWERED,
  };
}

export const InheritedToolCard: React.FC<{ toolMsg: TranscriptViewMessage }> = ({ toolMsg }) => {
  const toolCall = toolMsg.toolCall;
  if (!toolCall) return null;
  const bareName = stripMcpPrefix(toolCall.toolName || '');
  const displayName = formatToolDisplayName(toolCall.toolName || '') || toolCall.toolName || 'Tool';
  const question = bareName === 'AskUserQuestion'
    ? askLines(toolCall)
    : bareName === 'PromptForUserInput' || bareName === 'RequestUserInput'
      ? formLines(toolCall)
      : null;
  const resultText = question ? '' : clip(toolResultText(toolCall.result).trim());
  const argsText = question ? '' : clip(stringifyArgs(toolCall.arguments));

  return (
    <div className="inherited-tool-card rounded border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] px-3 py-2 text-xs text-[var(--nim-text-muted)]" data-testid="inherited-tool-card">
      <div className="flex items-center gap-2">
        <MaterialSymbol icon="history" size={14} />
        <span className="font-medium text-[var(--nim-text)]">{displayName}</span>
        {question && <span className="ml-auto text-[var(--nim-text-faint)]" data-testid="inherited-tool-card-status">{question.status}</span>}
      </div>
      {question && (
        <div className="mt-1.5 flex flex-col gap-1.5 select-text">
          {question.title && <div className="text-[var(--nim-text)]">{question.title}</div>}
          {question.lines.map((line, i) => (
            <div key={i}>
              <div className="text-[var(--nim-text)]">{line.label}</div>
              {line.detail && <div className="text-[var(--nim-text-faint)]">{line.detail}</div>}
              {line.value && <div className="italic">Answer: {line.value}</div>}
            </div>
          ))}
        </div>
      )}
      {argsText && (
        <pre className="mt-1.5 mb-0 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] select-text">{argsText}</pre>
      )}
      {resultText && (
        <pre className="mt-1.5 mb-0 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-[var(--nim-text-faint)] select-text">{resultText}</pre>
      )}
    </div>
  );
};
