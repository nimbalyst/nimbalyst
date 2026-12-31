/** Agents that run a command-line program, which the user can replace with their own. */
export type CliAgentId =
  | 'claude-code'
  | 'openai-codex'
  | 'opencode'
  | 'copilot-cli'
  | 'grok-build'
  | 'cursor-agent'
  | 'antigravity-gemini-agent';

let load: ((agent: CliAgentId) => string) | null = null;

/** Supplies the custom CLI path of an agent; an empty string means none. */
export function setCustomCliPathLoader(loader: typeof load): void {
  load = loader;
}

/**
 * The CLI the user chose for an agent for all projects. It is used as it is: a wrong path
 * has to fail, not run another CLI. Claude also has a path per project (`customClaudeCodePathLoader`).
 */
export function getCustomCliPath(agent: CliAgentId): string | undefined {
  return load?.(agent) || undefined;
}
