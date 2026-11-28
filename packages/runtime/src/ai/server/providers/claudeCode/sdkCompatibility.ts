import type { Options } from '@anthropic-ai/claude-agent-sdk';

// Newer models no longer include task tracking in the SDK's default tool set.
export const CLAUDE_TASK_TOOLS = ['TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList', 'TodoWrite'];

export function createClaudeSystemPrompt(prompt: string, isMetaAgent = false): NonNullable<Options['systemPrompt']> {
  const backgroundTiming = 'When launching a long Bash command with run_in_background, set its timeout in milliseconds to cover the expected duration plus startup and shutdown time, within the limit advertised by Bash. For example, a 35-minute job needs more than 2100000 ms. If the expected duration exceeds the supported limit, tell the user before promising a completion report. Respect any explicit time limit from the user.';
  const instructions = [prompt, backgroundTiming].filter(Boolean).join('\n\n');
  // Resumed turns must receive updated voice/workflow instructions. Stable
  // appends already retain cache hits without the SDK freezing their content.
  return isMetaAgent
    ? { type: 'custom', prompt: instructions, snapshot: false }
    : { type: 'preset', preset: 'claude_code', append: instructions, snapshot: false };
}
