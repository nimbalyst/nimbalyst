/**
 * Why an AI turn, an agent start or an MCP connection failed, reduced to a
 * closed list.
 *
 * The message is inspected here and never returned: it can hold prompts, file
 * paths and account details. A failure nothing matches is `unknown`, which is
 * the number to watch -- a high share means a rule is missing.
 */

export const FAILURE_CAUSES = [
  // Names used since v0.45; saved reports filter on them.
  'resume_mismatch',
  'stream_closed',
  'network',
  'auth',
  'timeout',
  'rate_limit',
  'overloaded',
  'unknown',
  // Split out of `unknown`.
  'cli_missing',
  'usage_limit',
  'billing',
  'context_limit',
  'model_unavailable',
  'content_policy',
  'session_expired',
  'invalid_config',
  'invalid_request',
  'server_error',
  'process_crash',
  'process_exit',
  'permission_denied',
  'resource_limit',
  'no_workspace',
  'bedrock_tool',
  'command_stderr',
  'execution_error',
  'turn_limit',
  'cancelled',
] as const;
export type FailureCause = (typeof FAILURE_CAUSES)[number];

/** The parts of a provider's error chunk that already say what went wrong. */
export interface FailureFlags {
  isAuthError?: boolean;
  isCodexAuthRequired?: boolean;
  isAgyLoginRequired?: boolean;
  isAgyInstallRequired?: boolean;
  isBedrockToolError?: boolean;
  isExpiredSessionError?: boolean;
  isServerError?: boolean;
  isProcessCrash?: boolean;
  isCommandStderr?: boolean;
  usageLimitType?: string;
}

export interface ClassifiedFailure {
  cause: FailureCause;
  /** HTTP error status, when the failure named one. */
  httpStatus?: number;
}

const HTTP_STATUSES = new Set([400, 401, 402, 403, 404, 408, 409, 413, 422, 429, 500, 502, 503, 504, 529]);

function failureText(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const { message, code } = error as { message?: unknown; code?: unknown };
    const text = typeof message === 'string' && message ? message : String(error);
    return typeof code === 'string' ? `${code} ${text}` : text;
  }
  return String(error ?? '');
}

/** Only a number introduced as a status counts; a bare "500" may be anything. */
function httpStatusFrom(text: string): number | undefined {
  const match = text.match(/(?:api error|http(?:\/[\d.]+)?|status(?:[ _]?code)?)["']?\s*[:=(]?\s*(\d{3})\b/i)
    ?? text.match(/^\s*(\d{3})\s+(?:[A-Z{]|$)/);
  const status = match ? Number(match[1]) : undefined;
  return status !== undefined && HTTP_STATUSES.has(status) ? status : undefined;
}

function causeFromFlags(flags: FailureFlags): FailureCause | null {
  if (flags.isCommandStderr) return 'command_stderr';
  if (flags.isAgyInstallRequired) return 'cli_missing';
  if (flags.usageLimitType !== undefined) return 'usage_limit';
  if (flags.isCodexAuthRequired || flags.isAgyLoginRequired || flags.isAuthError) return 'auth';
  if (flags.isExpiredSessionError) return 'session_expired';
  if (flags.isBedrockToolError) return 'bedrock_tool';
  if (flags.isProcessCrash) return 'process_crash';
  return null;
}

/** Ordered: the first match wins, so a specific cause precedes the word it contains. */
const MESSAGE_RULES: ReadonlyArray<readonly [FailureCause, RegExp]> = [
  ['resume_mismatch', /session resume mismatch/],
  ['cancelled', /stopped before the agent started|operation was aborted|aborterror|request was aborted/],
  ['stream_closed', /stream closed/],
  ['turn_limit', /error_max_turns|error_max_budget_usd|maximum number of turns/],
  ['rate_limit', /rate.?limit|too many requests/],
  ['usage_limit', /usage limit|session limit|weekly limit|hit your limit|limit reached|quota/],
  ['billing', /credit balance|billing|payment required|insufficient (?:credits|funds)/],
  ['context_limit', /prompt is too long|context window|context length|context_length_exceeded|maximum context|input is too long/],
  ['content_policy', /flagged for|usage policy|content policy|content_filter|violat\w+ (?:our|the) .*polic/],
  ['session_expired', /no conversation found|session not found|conversation not found|can no longer be resumed|no rollout found|thread not found/],
  ['model_unavailable', /model[^.\n]{0,80}(?:not found|not supported|does not exist|not available|no access|unavailable)|issue with the selected model|invalid model|unknown model|model_not_found/],
  ['invalid_config', /error loading config|config\.toml|invalid configuration|invalid settings/],
  ['no_workspace', /no project folder|project folder (?:no longer exists|is missing|does not exist)|spawn enotdir/],
  ['cli_missing', /enoent|command not found|not installed|executable not found|binary not found|not recognized as an internal/],
  ['resource_limit', /\bemfile\b|\benfile\b|\benospc\b|\benomem\b|\bebadf\b|too many open files|no space left|out of memory/],
  ['permission_denied', /\beacces\b|\beperm\b|permission denied|operation not permitted/],
  ['overloaded', /overloaded|at capacity|capacity/],
  ['auth', /api key|unauthorized|authentication|not logged in|not signed in|sign in to|log ?in to|please run \/login|\/login\b|token (?:has )?expired|invalid_grant|forbidden/],
  ['timeout', /timeout|timed out|etimedout/],
  ['network', /network|econnrefused|econnreset|enotfound|eai_again|epipe|socket hang up|connection (?:error|closed|reset|refused|lost)|fetch|stream disconnected|error sending request/],
  ['process_crash', /sig(?:segv|abrt|ill|bus|trap)|access violation|segmentation fault|terminated by signal/],
  ['process_exit', /exited (?:with|unexpectedly|before)|exit code|process exited|terminated by|closed stdin|write after end|app-server (?:exited|closed)/],
  ['server_error', /internal server error|server_error|api_error|bad gateway|service unavailable/],
  ['execution_error', /error_during_execution/],
  ['invalid_request', /invalid_request_error|invalid request|bad request/],
];

function causeFromStatus(status: number): FailureCause {
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'billing';
  if (status === 408 || status === 504) return 'timeout';
  if (status === 429) return 'rate_limit';
  if (status === 529) return 'overloaded';
  if (status >= 500) return 'server_error';
  return 'invalid_request';
}

export function classifyFailure(error: unknown, flags: FailureFlags = {}): ClassifiedFailure {
  // Classification never needs an unbounded payload.
  const text = failureText(error).slice(0, 4_000);
  const httpStatus = httpStatusFrom(text);
  const withStatus = (cause: FailureCause): ClassifiedFailure =>
    httpStatus === undefined ? { cause } : { cause, httpStatus };

  const flagged = causeFromFlags(flags);
  if (flagged) return withStatus(flagged);

  // An SDK result with no message arrives as its own JSON. Its other fields
  // hold model output, so only the subtype and error list are read.
  const matchText = (sdkResultText(text) ?? text).toLowerCase();
  for (const [cause, pattern] of MESSAGE_RULES) {
    if (pattern.test(matchText)) return withStatus(cause);
  }
  if (httpStatus !== undefined) return withStatus(causeFromStatus(httpStatus));
  return { cause: flags.isServerError ? 'server_error' : 'unknown' };
}

function sdkResultText(text: string): string | null {
  if (!/^\s*\{/.test(text) || !/"type":\s*"result"/.test(text)) return null;
  const subtype = text.match(/"subtype":\s*"([a-z_]+)"/)?.[1] ?? '';
  const errors = text.match(/"errors":\s*\[([\s\S]*?)\]/)?.[1] ?? '';
  return `${errors} ${subtype}`;
}
