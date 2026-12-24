// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { FAILURE_CAUSES, classifyFailure } from '../failureCause';

describe('classifyFailure', () => {
  it.each([
    ['spawn claude ENOENT', 'cli_missing'],
    ['Cursor CLI is not installed.', 'cli_missing'],
    ['No project folder is set for this session.', 'no_workspace'],
    ["You've hit your usage limit. Try again at 5pm.", 'usage_limit'],
    ['Your credit balance is too low to access the API', 'billing'],
    ['prompt is too long: 210000 tokens > 200000 maximum', 'context_limit'],
    ['This content was flagged for possible cybersecurity risk.', 'content_policy'],
    ['The model `gpt-x` does not exist or you do not have access to it.', 'model_unavailable'],
    ['Codex Exec exited with code 1: Error loading config.toml: url is not supported', 'invalid_config'],
    ['Claude Code process exited with code 1', 'process_exit'],
    ['spawn EBADF', 'resource_limit'],
    ['read ECONNRESET', 'network'],
    ['Not logged in · Please run /login', 'auth'],
    ['Stopped before the agent started. Your message is back in the composer.', 'cancelled'],
    ['a sentence no rule knows', 'unknown'],
  ])('%s -> %s', (message, cause) => {
    expect(classifyFailure(new Error(message)).cause).toBe(cause);
  });

  it('reads Node error codes that the message leaves out', () => {
    expect(classifyFailure(Object.assign(new Error('spawn failed'), { code: 'EACCES' })).cause).toBe('permission_denied');
  });

  it('lets a structured flag win over the message', () => {
    expect(classifyFailure('network fetch failed', { isAuthError: true }).cause).toBe('auth');
    expect(classifyFailure('Claude Code process exited', { isProcessCrash: true }).cause).toBe('process_crash');
    expect(classifyFailure('limit', { usageLimitType: 'five_hour' }).cause).toBe('usage_limit');
  });

  it('reports a status only where the message introduces one', () => {
    expect(classifyFailure('API Error: 529 {"type":"error"}')).toEqual({ cause: 'overloaded', httpStatus: 529 });
    expect(classifyFailure('unexpected status 502 Bad Gateway: upstream')).toEqual({ cause: 'server_error', httpStatus: 502 });
    expect(classifyFailure('could not read 500 rows')).toEqual({ cause: 'unknown' });
  });

  // extractResultChunkErrorMessage falls back to the whole result as JSON,
  // which carries model output that can contain any of the matched words.
  it('ignores model output inside an SDK result', () => {
    const result = { type: 'result', subtype: 'error_during_execution', is_error: true, note: 'fetch the api key, then timeout', errors: [] };
    expect(classifyFailure(JSON.stringify(result, null, 2)).cause).toBe('execution_error');
    expect(classifyFailure(JSON.stringify({ ...result, errors: ['read ECONNRESET'] })).cause).toBe('network');
  });

  it('never returns message text', () => {
    const { cause } = classifyFailure('/Users/jane/secret.txt jane@example.com exploded');
    expect(FAILURE_CAUSES).toContain(cause);
  });
});
