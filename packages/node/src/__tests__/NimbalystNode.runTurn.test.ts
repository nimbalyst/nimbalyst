// @vitest-environment node
import { expect, it, vi } from 'vitest';
const { provider } = vi.hoisted(() => ({ provider: {
  on: vi.fn(), initialize: vi.fn(async () => {}), setDecisionSink: vi.fn(), setHostTurnSignal: vi.fn(), interruptCurrentTurn: vi.fn(async () => ({})),
  sendMessage: vi.fn(async function* () { yield {type: 'text', content: 'image received'}; }),
} }));
vi.mock('../host/nodeHost.js', () => ({ registerNodeHostEnvironment: vi.fn() }));
vi.mock('../host/claudeCodeDeps.js', () => ({ registerClaudeCodeDeps: vi.fn() }));
vi.mock('../db/openDatabase.js', () => ({ openDatabase: vi.fn() }));
vi.mock('@nimbalyst/runtime/ai/server/SessionManager', () => ({ SessionManager: class {} }));
vi.mock('@nimbalyst/runtime/ai/server/providers/ClaudeCodeProvider', () => ({ ClaudeCodeProvider: class { constructor() { return provider; } } }));
const { codex } = vi.hoisted(() => ({ codex: {
  constructed: [] as unknown[][],
  on: vi.fn(), initialize: vi.fn(async () => {}), setDecisionSink: vi.fn(), setHostTurnSignal: vi.fn(), setHostChildEnvironment: vi.fn(),
  setProviderSessionData: vi.fn(), getProviderSessionData: vi.fn(() => ({ providerSessionId: 'thread-1' })),
  interruptCurrentTurn: vi.fn(async () => ({})), destroy: vi.fn(),
  sendMessage: vi.fn(async function* () { yield {type: 'text', content: 'Blue'}; }),
} }));
vi.mock('@nimbalyst/runtime/ai/server/providers/OpenAICodexProvider', () => ({
  OpenAICodexProvider: class { constructor(...args: unknown[]) { codex.constructed.push(args); return codex; } },
}));
import { NimbalystNode } from '../NimbalystNode.js';

it('supplies staged attachments in the provider attachment argument while resuming from host metadata', async () => {
  const node = Object.assign(Object.create(NimbalystNode.prototype), {
    sessionStore: {get: async () => ({id: 'remote', mode: 'agent', model: 'claude-code:sonnet'})},
    db: {prepare: () => ({get: () => ({count: 2})})},
    config: {},
  }) as NimbalystNode;
  const attachments = [{id: 'image', filename: 'image.png', filepath: '/private/image.png', mimeType: 'image/png', size: 3, type: 'image' as const, addedAt: 1}];
  const result = await node.runTurn({sessionId: 'remote', workspacePath: '/checkout', prompt: 'Read the image', attachments});
  expect(provider.sendMessage).toHaveBeenCalledWith('Read the image', expect.objectContaining({mode: 'agent'}), 'remote', [], '/checkout', attachments);
  expect(result.text).toBe('image received');
});

it('installs the host decision sink on the turn\u2019s provider before it streams, and leaves the provider alone without one', async () => {
  const node = Object.assign(Object.create(NimbalystNode.prototype), {
    sessionStore: {get: async () => ({id: 'remote', mode: 'agent'})},
    db: {prepare: () => ({get: () => ({count: 0})})},
    config: {},
  }) as NimbalystNode;
  provider.setDecisionSink.mockClear();
  await node.runTurn({sessionId: 'remote', workspacePath: '/checkout', prompt: 'plain'});
  expect(provider.setDecisionSink).not.toHaveBeenCalled();

  const sink = {raise: async () => {}};
  const order: string[] = [];
  provider.setDecisionSink.mockImplementationOnce(() => { order.push('sink'); });
  provider.sendMessage.mockImplementationOnce(async function* () { order.push('stream'); yield {type: 'text', content: 'ok'}; });
  await node.runTurn({sessionId: 'remote', workspacePath: '/checkout', prompt: 'asks', decisionSink: sink});
  expect(provider.setDecisionSink).toHaveBeenCalledWith(sink);
  expect(order).toEqual(['sink', 'stream']);
});

function nodeWith(get: () => Promise<unknown>) {
  return Object.assign(Object.create(NimbalystNode.prototype), {
    sessionStore: {get},
    db: {prepare: () => ({get: () => ({count: 0})})},
    config: {},
  }) as NimbalystNode;
}

it('never starts the stream of a turn stopped during session load, provider start or before the first send', async () => {
  const session = async () => ({id: 'remote', mode: 'agent'});
  const boundaries: Array<[string, (stop: () => void) => Parameters<NimbalystNode['runTurn']>[0] | void]> = [
    ['session load', () => {}],
    ['provider start', (stop) => { provider.initialize.mockImplementationOnce(async () => { stop(); }); }],
    ['after the cancel handle', () => {}],
  ];
  for (const [boundary, arrange] of boundaries) {
    provider.sendMessage.mockClear();
    provider.initialize.mockClear();
    const controller = new AbortController();
    arrange(() => controller.abort());
    const node = nodeWith(boundary === 'session load' ? async () => { controller.abort(); return session(); } : session);
    const result = await node.runTurn({
      sessionId: 'remote', workspacePath: '/checkout', prompt: 'stopped', signal: controller.signal,
      onTurnStarted: boundary === 'after the cancel handle' ? () => controller.abort() : undefined,
    });
    expect(provider.sendMessage, boundary).not.toHaveBeenCalled();
    expect(result.error, boundary).toBe('Stopped by the user');
    if (boundary === 'session load') expect(provider.initialize).not.toHaveBeenCalled();
  }
});

it('hands the stop signal to the provider and reports a turn the provider declined to start as stopped', async () => {
  const controller = new AbortController();
  // The stop lands while the provider prepares; it reads the signal and creates no query.
  provider.setHostTurnSignal.mockClear();
  provider.sendMessage.mockImplementationOnce(async function* () {
    controller.abort();
  });
  const result = await nodeWith(async () => ({id: 'remote', mode: 'agent'})).runTurn({sessionId: 'remote', workspacePath: '/checkout', prompt: 'p', signal: controller.signal});
  expect(provider.setHostTurnSignal).toHaveBeenCalledWith(controller.signal);
  expect(result.error).toBe('Stopped by the user');
});

it('forwards a turn\u2019s auto mode to the provider unchanged, as the sandbox serve route always has', async () => {
  provider.sendMessage.mockClear();
  await nodeWith(async () => ({id: 'remote', mode: 'agent'})).runTurn({sessionId: 'remote', workspacePath: '/checkout', prompt: 'p', options: {mode: 'auto'}});
  expect(provider.sendMessage.mock.calls[0][1]).toMatchObject({mode: 'auto'});
});

it('runs an openai-codex session on Codex with the host environment and policy, and releases it after the turn', async () => {
  process.env.E15_HOST_SECRET_PROBE = 'must-not-reach-codex';
  try {
    codex.constructed.length = 0;
    provider.sendMessage.mockClear();
    const node = Object.assign(Object.create(NimbalystNode.prototype), {
      sessionStore: {get: async () => ({id: 'remote', mode: 'agent', provider: 'openai-codex', model: 'openai-codex:gpt-6-astra', providerSessionId: 'thread-1'})},
      db: {prepare: () => ({get: () => ({count: 3})})},
      config: {trust: {mode: 'bypass-all'}, providerApiKeys: {'claude-code': 'claude-key-not-for-codex'}},
    }) as NimbalystNode;
    const sink = {raise: async () => {}};
    const signal = new AbortController().signal;
    const result = await node.runTurn({sessionId: 'remote', workspacePath: '/checkout', prompt: 'ask', decisionSink: sink, signal, provider: 'openai-codex'});
    expect(result.text).toBe('Blue');
    expect(provider.sendMessage).not.toHaveBeenCalled();
    expect(codex.constructed).toHaveLength(1);
    const [config, deps] = codex.constructed[0] as [Record<string, unknown>, Record<string, unknown>];
    // No key unless one is configured for Codex; never another provider's.
    expect(config).toEqual({apiKey: undefined});
    expect(deps).toMatchObject({transport: 'app-server'});
    expect(deps.permissionService).toBeDefined();
    const env = codex.setHostChildEnvironment.mock.calls[0][0] as Record<string, string>;
    expect(env.E15_HOST_SECRET_PROBE).toBeUndefined();
    expect(env.HOME).toBe(process.env.HOME);
    expect(codex.setDecisionSink).toHaveBeenCalledWith(sink);
    expect(codex.setHostTurnSignal).toHaveBeenCalledWith(signal);
    expect(codex.setProviderSessionData).toHaveBeenCalledWith('remote', expect.objectContaining({providerSessionId: 'thread-1'}));
    expect(codex.initialize).toHaveBeenCalledWith(expect.objectContaining({model: 'gpt-6-astra'}));
    expect(codex.destroy).toHaveBeenCalledTimes(1);
  } finally {
    delete process.env.E15_HOST_SECRET_PROBE;
  }
});

it('runs every row on Claude, as before, when the route names no provider (the sandbox and the one-turn CLI)', async () => {
  codex.constructed.length = 0;
  provider.sendMessage.mockClear();
  provider.initialize.mockClear();
  // A sandbox recovering a row it did not create: the stored provider does not pick the provider.
  const rows = [
    {id: 'remote', mode: 'agent'},
    {id: 'remote', mode: 'agent', provider: 'claude-code'},
    {id: 'remote', mode: 'agent', provider: 'openai-codex', model: 'openai-codex:gpt-6-astra'},
  ];
  for (const row of rows) {
    const node = Object.assign(Object.create(NimbalystNode.prototype), {
      sessionStore: {get: async () => row},
      db: {prepare: () => ({get: () => ({count: 0})})},
      config: {providerApiKeys: {'claude-code': 'claude-key', 'openai-codex': 'codex-key'}},
    }) as NimbalystNode;
    await node.runTurn({sessionId: 'remote', workspacePath: '/checkout', prompt: 'plain'});
  }
  expect(provider.sendMessage).toHaveBeenCalledTimes(3);
  expect(codex.constructed).toHaveLength(0);
  // The Claude configuration exactly as at the baseline: the Claude key, only a `claude-code:` prefix stripped.
  expect(provider.initialize.mock.calls[2][0]).toMatchObject({apiKey: 'claude-key', model: 'openai-codex:gpt-6-astra'});
});

it('refuses a provider the node cannot run without starting anything', async () => {
  codex.constructed.length = 0;
  provider.sendMessage.mockClear();
  const node = nodeWith(async () => ({id: 'remote', mode: 'agent', provider: 'other-agent'}));
  const result = await node.runTurn({sessionId: 'remote', workspacePath: '/checkout', prompt: 'plain', provider: 'other-agent'});
  expect(result.error).toMatch(/other-agent/);
  expect(provider.sendMessage).not.toHaveBeenCalled();
  expect(codex.constructed).toHaveLength(0);
});
