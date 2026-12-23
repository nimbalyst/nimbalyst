// @vitest-environment node
import { expect, it } from 'vitest';
import { enqueueClaudeCliTranscriptWrite } from '../claudeCliTranscriptWrites';

it('puts the idle boundary after pending output and before the next turn, including turns with no text', async () => {
  const rows: string[] = [];
  let finish!: () => void;
  const writing = new Promise<void>(resolve => { finish = resolve; });
  const output = enqueueClaudeCliTranscriptWrite('cli', async () => { await writing; rows.push('task report'); });
  const boundary = enqueueClaudeCliTranscriptWrite('cli', async () => { rows.push('idle boundary'); });
  const next = enqueueClaudeCliTranscriptWrite('cli', async () => { rows.push('later terminal reply'); });
  expect(rows).toEqual([]);
  finish();
  await Promise.all([output, boundary, next]);
  expect(rows).toEqual(['task report', 'idle boundary', 'later terminal reply']);
  await enqueueClaudeCliTranscriptWrite('empty', async () => { rows.push('empty idle boundary'); });
  expect(rows.at(-1)).toBe('empty idle boundary');
});
