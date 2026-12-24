// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sendEvent = vi.hoisted(() => vi.fn());
vi.mock('../AnalyticsService', () => ({ AnalyticsService: { getInstance: () => ({ sendEvent }) } }));

import {
  resetFailureTelemetryForTests,
  trackMainProcessError,
  trackMcpServerStartFailed,
  trackProviderStartFailed,
  trackWindowProcessGone,
} from '../failureTelemetry';

beforeEach(() => {
  resetFailureTelemetryForTests();
  sendEvent.mockReset();
});

describe('failure telemetry', () => {
  it('reports every failed provider start with its cause', () => {
    trackProviderStartFailed('openai-codex', 'initialize', new Error('spawn codex ENOENT'));
    trackProviderStartFailed('openai-codex', 'initialize', new Error('spawn codex ENOENT'));
    expect(sendEvent).toHaveBeenCalledTimes(2);
    expect(sendEvent).toHaveBeenCalledWith('ai_provider_start_failed', { provider: 'openai-codex', stage: 'initialize', errorCategory: 'cli_missing' });
  });

  it('bounds a crash loop and numbers each crash', () => {
    for (let i = 0; i < 20; i += 1) trackWindowProcessGone('main', { reason: 'oom', exitCode: 5 });
    trackWindowProcessGone('main', { reason: 'clean-exit', exitCode: 0 });
    expect(sendEvent.mock.calls.map(([, props]) => props.crashNumber)).toEqual([1, 2, 3, 4, 5]);
  });

  it('never sends an MCP server name or an error message', () => {
    trackMcpServerStartFailed('claude-code', { name: 'acme-internal', scope: 'user', error: 'connect ECONNREFUSED 10.0.0.4' });
    trackMcpServerStartFailed('claude-code', { name: 'acme-internal', scope: 'user', error: 'connect ECONNREFUSED 10.0.0.4' });
    expect(sendEvent.mock.calls).toEqual([
      ['mcp_server_start_failed', { provider: 'claude-code', serverKind: 'user', errorCategory: 'network' }],
    ]);
  });

  it('never throws into the uncaught-exception handler', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    sendEvent.mockImplementation(() => { throw new Error('store unavailable'); });
    expect(() => trackMainProcessError(new Error('boom'))).not.toThrow();
  });
});
