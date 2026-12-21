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
