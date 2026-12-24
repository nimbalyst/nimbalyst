// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { AgentReadiness, AgentReadinessSnapshot } from '../../../../shared/agentReadiness';
import type { ActionPrompt } from '../actionPrompts';
import { buildBuiltinActions, isBuiltinAction } from '../builtinActionPrompts';

const agent = (id: AgentReadiness['id'], label: string, overrides: Partial<AgentReadiness> = {}): AgentReadiness => ({
  id,
  label,
  installed: true,
  signedIn: true,
  enabled: true,
  detail: '',
  settled: true,
  ...overrides,
});

const readiness = (...agents: AgentReadiness[]): AgentReadinessSnapshot => ({ agents, settled: true, updatedAt: 1 });

const both = readiness(agent('claude-code', 'Claude Agent'), agent('openai-codex', 'OpenAI Codex'));

const build = (overrides: Partial<Parameters<typeof buildBuiltinActions>[0]> = {}) =>
  buildBuiltinActions({
    readiness: both,
    sessionProvider: 'claude-code',
    sessionHasMessages: true,
    userActions: [],
    show: true,
    ...overrides,
  });

describe('built-in review actions', () => {
  it('offers a background review on each other usable agent, on that agent\'s default model', () => {
    const actions = build();

    expect(actions.map((action) => action.label)).toEqual(['Review with OpenAI Codex']);
    expect(actions[0].config).toMatchObject({ launch: 'new-session', foreground: false, autoSubmit: true });
    expect(actions[0].config?.model).toMatch(/^openai-codex:/);
    expect(isBuiltinAction(actions[0])).toBe(true);

    // The CLI transport of the same agent is still the session's own agent.
    expect(build({ sessionProvider: 'claude-code-cli' }).map((action) => action.label)).toEqual(['Review with OpenAI Codex']);
    expect(build({ sessionProvider: 'openai-codex' }).map((action) => action.label)).toEqual(['Review with Claude Agent']);
  });

  it('leaves out an agent that cannot take a first message, but not one whose sign-in is unknown', () => {
    const withCodex = (overrides: Partial<AgentReadiness>) =>
      build({ readiness: readiness(agent('claude-code', 'Claude Agent'), agent('openai-codex', 'OpenAI Codex', overrides)) });

    expect(withCodex({ installed: false })).toEqual([]);
    expect(withCodex({ enabled: false })).toEqual([]);
    expect(withCodex({ signedIn: false })).toEqual([]);
    // Unknown is never treated as signed out.
    expect(withCodex({ signedIn: 'unknown' })).toHaveLength(1);
  });

  it('offers nothing when there is no other agent, nothing to review, or built-ins are hidden', () => {
    expect(build({ readiness: readiness(agent('claude-code', 'Claude Agent')) })).toEqual([]);
    expect(build({ readiness: null })).toEqual([]);
    expect(build({ sessionHasMessages: false })).toEqual([]);
    expect(build({ show: false })).toEqual([]);
  });

  it('gives way to a user action with the same heading', () => {
    const mine: ActionPrompt = { id: 'review-with-openai-codex', label: 'review with openai codex', body: 'my own review prompt' };

    expect(build({ userActions: [mine] })).toEqual([]);
    expect(isBuiltinAction(mine)).toBe(false);
  });
});
