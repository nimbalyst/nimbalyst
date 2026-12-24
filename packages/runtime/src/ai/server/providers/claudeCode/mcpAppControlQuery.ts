import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { McpAppActionPipe } from './mcpAppActions';
import type { BuildSdkOptionsResult } from './sdkOptionsBuilder';
import { trackClaudeQueryProcess } from './claudeQueryProcess';

export const CLAUDE_QUERY_EXIT_GRACE_MS = 500;

/** The empty stream keeps stdin open for control requests without starting a turn. */
export async function openMcpAppControlQuery({ options, promptInput, promptController }: BuildSdkOptionsResult, signal: AbortSignal,
  attach: (close: () => Promise<void>) => void): Promise<McpAppActionPipe> {
  signal.throwIfAborted();
  if (!options.resume) throw new Error('This Claude Code session has no conversation to resume');
  const process = trackClaudeQueryProcess(options.stderr, signal);
  const sdk = query({ prompt: promptInput as AsyncIterable<SDKUserMessage>, options: {
    ...options,
    persistSession: false,
    spawnClaudeCodeProcess: process.spawnProcess,
  } });
  attach(async () => {
    promptController.end('mcp-app-control-close');
    try { await process.finish(CLAUDE_QUERY_EXIT_GRACE_MS); }
    finally { sdk.close(); }
  });
  // The SDK owns the permission/control replies. Drain its iterator without
  // publishing any events or writing to the agent transcript.
  void (async () => {
    try { for await (const _frame of sdk) { /* control-only */ } }
    catch { /* initialization and control requests report their own errors */ }
  })();
  const initialized = await sdk.initializationResult() as { capabilities?: unknown };
  signal.throwIfAborted();
  const capabilities = Array.isArray(initialized.capabilities)
    ? initialized.capabilities.filter((value): value is string => typeof value === 'string') : [];
  return { query: sdk, capabilities, ended: process.exited };
}
