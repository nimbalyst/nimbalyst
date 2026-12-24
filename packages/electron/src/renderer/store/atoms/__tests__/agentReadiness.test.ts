// @vitest-environment node
/**
 * The first-session agent switch: which agent a brand-new user's first
 * session starts on. A wrong answer either strands a user on a signed-out
 * Claude or overrides a choice they made, so both edges are pinned.
 */
import { describe, expect, it } from 'vitest';
import type { AgentReadiness, AgentReadinessId } from '../../../../shared/agentReadiness';
import { chooseFirstSessionAgent, otherReadyAgents, readinessIdForProvider } from '../agentReadiness';

function agent(id: AgentReadinessId, overrides: Partial<AgentReadiness> = {}): AgentReadiness {
  return { id, label: id, installed: true, signedIn: true, enabled: true, detail: '', settled: true, ...overrides };
}

const CLAUDE_SIGNED_OUT = agent('claude-code', { signedIn: false });
const CODEX_READY = agent('openai-codex');
const FALLBACK = { 'openai-codex': 'openai-codex:test-model' };

describe('chooseFirstSessionAgent', () => {
  it('starts a brand-new user on a ready Codex when Claude is known signed out', () => {
    expect(chooseFirstSessionAgent({
      hasStoredDefaultModel: false,
      defaultModel: 'claude-code:opus',
      readiness: { 'claude-code': CLAUDE_SIGNED_OUT, 'openai-codex': CODEX_READY },
      fallbackModels: FALLBACK,
    })).toEqual({ from: 'claude-code', to: 'openai-codex', model: 'openai-codex:test-model' });
  });

  it('never overrides a stored default', () => {
    expect(chooseFirstSessionAgent({
      hasStoredDefaultModel: true,
      defaultModel: 'claude-code:opus',
      readiness: { 'claude-code': CLAUDE_SIGNED_OUT, 'openai-codex': CODEX_READY },
      fallbackModels: FALLBACK,
    })).toBeNull();
  });

  it('does not switch when Claude sign-in is unknown', () => {
    expect(chooseFirstSessionAgent({
      hasStoredDefaultModel: false,
      defaultModel: 'claude-code:opus',
      readiness: { 'claude-code': agent('claude-code', { signedIn: 'unknown' }), 'openai-codex': CODEX_READY },
      fallbackModels: FALLBACK,
    })).toBeNull();
  });

  it('does not switch to an agent whose own sign-in is unknown or that is disabled', () => {
    for (const codex of [agent('openai-codex', { signedIn: 'unknown' }), agent('openai-codex', { enabled: false })]) {
      expect(chooseFirstSessionAgent({
        hasStoredDefaultModel: false,
        defaultModel: 'claude-code:opus',
        readiness: { 'claude-code': CLAUDE_SIGNED_OUT, 'openai-codex': codex },
        fallbackModels: FALLBACK,
      })).toBeNull();
    }
  });
});

describe('readiness helpers', () => {
  it('maps the Claude CLI and Codex ACP providers to the sign-in they depend on', () => {
    expect(readinessIdForProvider('claude-code-cli')).toBe('claude-code');
    expect(readinessIdForProvider('openai-codex-acp')).toBe('openai-codex');
    expect(readinessIdForProvider('lmstudio')).toBeNull();
  });

  it('offers only other agents that are known ready', () => {
    const others = otherReadyAgents({
      'claude-code': CLAUDE_SIGNED_OUT,
      'openai-codex': CODEX_READY,
      opencode: agent('opencode', { signedIn: 'unknown' }),
    }, 'claude-code');
    expect(others.map((entry) => entry.id)).toEqual(['openai-codex']);
  });
});
