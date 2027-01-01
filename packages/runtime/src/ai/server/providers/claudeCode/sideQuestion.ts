import { query, type Options, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { CLAUDE_QUERY_EXIT_GRACE_MS } from './mcpAppControlQuery';
import { trackClaudeQueryProcess } from './claudeQueryProcess';
import { buildSdkOptions, type BuildSdkOptionsResult } from './sdkOptionsBuilder';
import { loadClaudeQueryEnvironment } from './turnPrologue';
import { resolveClaudeCodeModelVariant } from '../../types';
import { CLAUDE_CODE_SAFE_FALLBACK_MODEL } from '../../../modelConstants';
import type { ThinkingMode } from '../../effortLevels';

/**
 * `/btw` side questions. The CLI answers them with its `side_question` control
 * request: a one-off, tool-free reply built from the session's context that is
 * never written to the transcript. The SDK exposes it as the (untyped)
 * `Query.askSideQuestion`.
 */

/** A side question never waits longer than this for its answer. */
export const SIDE_QUESTION_TIMEOUT_MS = 180_000;

export interface SideQuestionAnswer {
  answer: string;
  /** The CLI produced the text itself instead of the model (for example an error notice). */
  synthetic: boolean;
}

type SideQuestionResponse = { response: string; synthetic?: boolean } | null;
type SideQuestionCapable = {
  askSideQuestion?: (question: string, options?: { signal?: AbortSignal }) => Promise<SideQuestionResponse>;
};

/** Ask on an SDK query whose CLI process is already running. */
export async function askSideQuestionOnQuery(sdk: unknown, question: string, signal: AbortSignal): Promise<SideQuestionAnswer> {
  signal.throwIfAborted();
  const capable = sdk as SideQuestionCapable | null;
  if (typeof capable?.askSideQuestion !== 'function') {
    throw new Error('This version of Claude Code does not support side questions');
  }
  const result = await capable.askSideQuestion(question, { signal });
  signal.throwIfAborted();
  const answer = typeof result?.response === 'string' ? result.response.trim() : '';
  if (!answer) throw new Error('Claude returned no answer to the side question');
  return { answer, synthetic: result?.synthetic === true };
}

/**
 * Options for a query that exists only to carry the side question. It resumes
 * the conversation so the answer has its context, but it starts no turn,
 * writes no session file, runs no tools and starts no MCP servers.
 */
export function sideQuestionQueryOptions(options: Options): Options {
  const {
    promptSuggestions: _promptSuggestions,
    extraArgs: _extraArgs,
    ...rest
  } = options;
  return {
    ...rest,
    persistSession: false,
    tools: [],
    allowedTools: [],
    mcpServers: {},
    hooks: {},
    canUseTool: async () => ({ behavior: 'deny', message: 'Side questions cannot use tools' }),
  };
}

/** Open a short-lived query, ask the question on it, and shut its process down. */
export async function runColdSideQuestion(built: BuildSdkOptionsResult, question: string, signal: AbortSignal): Promise<SideQuestionAnswer> {
  signal.throwIfAborted();
  const process = trackClaudeQueryProcess(built.options.stderr, signal);
  const sdk = query({
    prompt: built.promptInput as AsyncIterable<SDKUserMessage>,
    options: { ...sideQuestionQueryOptions(built.options), spawnClaudeCodeProcess: process.spawnProcess },
  });
  // Drain frames so the SDK keeps reading control responses; nothing here is published.
  void (async () => {
    try { for await (const _frame of sdk) { /* side question only */ } }
    catch { /* the side question reports its own failure */ }
  })();
  try {
    await sdk.initializationResult();
    return await askSideQuestionOnQuery(sdk, question, signal);
  } finally {
    built.promptController.end('side-question-close');
    try { await process.finish(CLAUDE_QUERY_EXIT_GRACE_MS); }
    finally { sdk.close(); }
  }
}

export interface SideQuestionTarget {
  /** The session's running query, when a turn is in flight. */
  liveQuery: () => unknown | null;
  /** Options for a fresh query that resumes the session. */
  buildColdOptions: () => Promise<BuildSdkOptionsResult>;
}

/**
 * Prefer the running query: its CLI already holds the conversation, including
 * the turn in progress. If that query ends while the question is pending, ask
 * again on a fresh one instead of failing.
 */
export async function askSideQuestion(target: SideQuestionTarget, question: string, signal: AbortSignal): Promise<SideQuestionAnswer> {
  const text = question.trim();
  if (!text) throw new Error('Type a question after /btw');
  const live = target.liveQuery();
  if (live) {
    try {
      return await askSideQuestionOnQuery(live, text, signal);
    } catch (error) {
      if (signal.aborted || target.liveQuery() === live) throw error;
    }
  }
  const built = await target.buildColdOptions();
  return runColdSideQuestion(built, text, signal);
}

export interface ColdSideQuestionParams {
  workspacePath: string;
  /** Claude's own session id; without one the question has no conversation context. */
  providerSessionId?: string | null;
  config: { model?: string; apiKey?: string; thinkingMode?: ThinkingMode };
  abortController: AbortController;
}

/**
 * Build cold-query options through the same builder as a real turn, so auth,
 * binary path, model and environment match the session. The tool and MCP
 * dependencies are inert because `sideQuestionQueryOptions` replaces them.
 */
export async function buildColdSideQuestionOptions(params: ColdSideQuestionParams): Promise<BuildSdkOptionsResult> {
  const { workspacePath, providerSessionId, config, abortController } = params;
  const environment = await loadClaudeQueryEnvironment();
  const inertHook = () => async () => ({});
  return buildSdkOptions({
    resolveModelVariant: () => resolveClaudeCodeModelVariant(config.model, CLAUDE_CODE_SAFE_FALLBACK_MODEL),
    getMcpServersSnapshot: async () => ({}),
    createCanUseToolHandler: () => undefined,
    toolHooksService: { createPreToolUseHook: inertHook, createPostToolUseHook: inertHook, createPermissionDeniedHook: inertHook },
    teammateManager: { resolveTeamContext: async () => undefined },
    sessions: { getSessionId: () => providerSessionId ?? undefined },
    config: { model: config.model, apiKey: config.apiKey, thinkingMode: config.thinkingMode },
    abortController,
  }, {
    ...environment,
    workspacePath,
    sessionId: providerSessionId ? 'side-question' : undefined,
    message: '',
    systemPrompt: '',
    currentMode: 'agent',
    imageContentBlocks: [],
    documentContentBlocks: [],
    controlOnly: true,
  });
}
