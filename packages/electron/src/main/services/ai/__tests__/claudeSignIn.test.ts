// @vitest-environment node
/**
 * The one-click Claude sign-in, driven against a fake child process. A real
 * sign-in needs a person in a browser, so this pins the parts a reader cannot
 * see: one attempt at a time, the link parsed from noisy output, the paste
 * code reaching stdin, the timeout, kill on quit, and success decided by the
 * status re-check rather than the exit code.
 */
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { describe, expect, it, vi } from 'vitest';
import type { ChildProcess } from 'child_process';
import type { ClaudeSignInState } from '../../../../shared/agentReadiness';
import {
  CLAUDE_SIGN_IN_TIMEOUT_MS,
  ClaudeSignInController,
  extractAuthorizeUrl,
  outputSaysBrowserFailed,
  type ClaudeSignInDeps,
} from '../claudeSignIn';

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  written: string[] = [];
  killed = false;
  constructor() {
    super();
    this.stdin.on('data', (chunk) => this.written.push(String(chunk)));
  }
  kill(): boolean {
    this.killed = true;
    setImmediate(() => this.emit('exit', null));
    return true;
  }
  print(text: string): void {
    this.stdout.emit('data', Buffer.from(text));
  }
}

function setup(overrides: Partial<ClaudeSignInDeps> = {}) {
  const children: FakeChild[] = [];
  const states: ClaudeSignInState[] = [];
  const events: Array<{ name: string; props: Record<string, unknown> }> = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimer = 1;
  const deps: ClaudeSignInDeps = {
    spawn: vi.fn((_command, _args, _options) => {
      const child = new FakeChild();
      children.push(child);
      return child as unknown as ChildProcess;
    }),
    resolveBinary: () => '/bundled/claude',
    buildEnv: async () => ({ PATH: '/enhanced', CLAUDE_CONFIG_DIR: '/cfg' }),
    openExternal: vi.fn(),
    recheck: vi.fn(async () => true as const),
    onState: (state) => states.push(state),
    sendEvent: (name, props) => events.push({ name, props }),
    setTimer: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; },
    clearTimer: (id) => { timers.delete(id as number); },
    log: () => {},
    platform: 'darwin',
    ...overrides,
  };
  return { controller: new ClaudeSignInController(deps), deps, children, states, events, timers };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('extractAuthorizeUrl', () => {
  it('finds the authorize link inside ANSI-coloured, wrapped output', () => {
    const output = '\x1b[2mBrowser didn\'t open? Use the URL below to sign in:\x1b[0m\n\n'
      + 'https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz.\n\nPaste code here if prompted > ';
    expect(extractAuthorizeUrl(output)).toBe('https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz');
  });

  it('ignores unrelated links and returns nothing when no sign-in link appears', () => {
    expect(extractAuthorizeUrl('See https://docs.example.com/help for details')).toBeUndefined();
  });

  it('recognises the CLI saying it could not open a browser', () => {
    expect(outputSaysBrowserFailed("Couldn't open the browser")).toBe(true);
    expect(outputSaysBrowserFailed('Opening browser to sign in...')).toBe(false);
  });
});

describe('ClaudeSignInController', () => {
  it('runs the bundled binary with --claudeai and the layered env, then succeeds when status says signed in', async () => {
    const { controller, deps, children, states, events } = setup();
    await controller.start('start_page');
    expect(deps.spawn).toHaveBeenCalledWith('/bundled/claude', ['auth', 'login', '--claudeai'], expect.objectContaining({
      env: { PATH: '/enhanced', CLAUDE_CONFIG_DIR: '/cfg' },
    }));
    children[0].print('Opening browser to sign in...\nhttps://claude.ai/oauth/authorize?x=1\n');
    expect(controller.getState()).toMatchObject({ phase: 'waiting-for-browser', authUrl: 'https://claude.ai/oauth/authorize?x=1' });

    children[0].emit('exit', 0);
    await settle();
    expect(deps.recheck).toHaveBeenCalled();
    expect(states.at(-1)?.phase).toBe('succeeded');
    expect(events.map((event) => event.name)).toEqual(['agent_sign_in_started', 'agent_sign_in_completed']);
  });

  it('allows one sign-in at a time', async () => {
    const { controller, deps } = setup();
    await controller.start('start_page');
    await controller.start('composer_strip');
    expect(deps.spawn).toHaveBeenCalledTimes(1);
  });

  it('writes the pasted code to the CLI stdin', async () => {
    const { controller, children } = setup();
    await controller.start('start_page');
    children[0].print('https://claude.ai/oauth/authorize?x=1\nPaste code here > ');
    controller.submitCode('  abc#123  ');
    expect(children[0].written.join('')).toBe('abc#123\n');
  });

  it('opens the link itself only when the CLI says the browser did not open', async () => {
    const { controller, deps, children } = setup();
    await controller.start('start_page');
    children[0].print('https://claude.ai/oauth/authorize?x=1\n');
    expect(deps.openExternal).not.toHaveBeenCalled();
    children[0].print("Couldn't open the browser automatically\n");
    expect(deps.openExternal).toHaveBeenCalledWith('https://claude.ai/oauth/authorize?x=1');
  });

  it('fails when the CLI exits 0 but status still says signed out', async () => {
    const { controller, children, events } = setup({ recheck: vi.fn(async () => false as const) });
    await controller.start('composer_strip');
    children[0].emit('exit', 0);
    await settle();
    expect(controller.getState().phase).toBe('failed');
    expect(events.at(-1)).toEqual({ name: 'agent_sign_in_failed', props: { provider: 'claude-code', surface: 'composer_strip', reason: 'still_signed_out' } });
  });

  it('kills the child and fails on timeout', async () => {
    const { controller, children, timers, events } = setup();
    await controller.start('start_page');
    const timeout = [...timers.values()].find((timer) => timer.ms === CLAUDE_SIGN_IN_TIMEOUT_MS)!;
    timeout.fn();
    await settle();
    expect(children[0].killed).toBe(true);
    expect(controller.getState().phase).toBe('failed');
    expect(events.at(-1)?.props.reason).toBe('timeout');
    expect(controller.isRunning()).toBe(false);
  });

  it('kills the child on quit', async () => {
    const { controller, children } = setup();
    await controller.start('start_page');
    controller.dispose();
    expect(children[0].killed).toBe(true);
  });

  it('cancels without reporting a failure', async () => {
    const { controller, children, events } = setup();
    await controller.start('start_page');
    controller.cancel();
    await settle();
    expect(children[0].killed).toBe(true);
    expect(controller.getState().phase).toBe('cancelled');
    expect(events.map((event) => event.name)).toEqual(['agent_sign_in_started']);
  });

  function deferredEnv() {
    let resolve!: (env: NodeJS.ProcessEnv) => void;
    const promise = new Promise<NodeJS.ProcessEnv>((r) => { resolve = r; });
    return { promise, resolve };
  }

  it('V1-3: two starts before the environment resolves give one spawn', async () => {
    const env = deferredEnv();
    const { controller, deps } = setup({ buildEnv: () => env.promise });
    const first = controller.start('start_page');
    const second = controller.start('agent_session');
    env.resolve({ PATH: '/enhanced' });
    await Promise.all([first, second]);
    await settle();
    expect(deps.spawn).toHaveBeenCalledTimes(1);
  });

  it('V1-3: cancel during preparation means nothing spawns afterwards', async () => {
    const env = deferredEnv();
    const { controller, deps } = setup({ buildEnv: () => env.promise });
    const started = controller.start('start_page');
    controller.cancel();
    env.resolve({ PATH: '/enhanced' });
    await started;
    await settle();
    expect(deps.spawn).not.toHaveBeenCalled();
    expect(controller.getState().phase).toBe('cancelled');
    expect(controller.isRunning()).toBe(false);
  });

  it('V1-3: dispose during preparation means nothing spawns afterwards', async () => {
    const env = deferredEnv();
    const { controller, deps } = setup({ buildEnv: () => env.promise });
    const started = controller.start('start_page');
    controller.dispose();
    env.resolve({ PATH: '/enhanced' });
    await started;
    await settle();
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('V1-3: a late exit from a cancelled child leaves the retry tracked and killable', async () => {
    const { controller, children, events } = setup();
    await controller.start('start_page');
    const old = children[0];
    // The old child ignores the kill for now and exits later.
    old.kill = () => { old.killed = true; return true; };
    controller.cancel();
    await controller.start('start_page');
    expect(children).toHaveLength(2);
    old.emit('exit', 0);
    await settle();
    await settle();
    expect(controller.isRunning()).toBe(true);
    expect(controller.getState().phase).not.toBe('succeeded');
    expect(events.filter((event) => event.name === 'agent_sign_in_completed')).toHaveLength(0);
    controller.dispose();
    expect(children[1].killed).toBe(true);
  });

  it('fails cleanly when the bundled runtime is missing', async () => {
    const { controller, deps, events } = setup({ resolveBinary: () => undefined });
    await controller.start('start_page');
    expect(deps.spawn).not.toHaveBeenCalled();
    expect(events.at(-1)?.props.reason).toBe('runtime_missing');
  });
});
