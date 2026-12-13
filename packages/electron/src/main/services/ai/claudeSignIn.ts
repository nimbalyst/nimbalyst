/**
 * One-click Claude sign-in: runs the bundled binary's
 * `claude auth login --claudeai` in the background with the same layered
 * environment a real turn uses, so the credential lands where sessions read it.
 *
 * Rules (plan section 3, review R1-6..R1-9):
 * - One sign-in at a time; a second start joins the running attempt, even
 *   while its environment is still being prepared.
 * - A timeout kills the child; quitting the app kills it too (`dispose`).
 * - The authorize link is parsed from the output defensively and shown in the
 *   dialog. When the CLI says it could not open a browser, we open the link.
 * - A paste-code field writes to the child's stdin, for when the browser
 *   cannot call back to the CLI's local listener.
 * - On exit, readiness is re-checked; success is what the status check says,
 *   not what the exit code says.
 *
 * Policy note: driving the claude.ai sign-in from our own button was accepted
 * by the product owner on 2026-12-13 (see the plan's section 3).
 */

import type { ChildProcess, SpawnOptions } from 'child_process';
import type { ClaudeSignInState } from '../../../shared/agentReadiness';
import type { AgentSignedInState } from '../../../shared/agentReadiness';

export const CLAUDE_SIGN_IN_TIMEOUT_MS = 10 * 60_000;
/** If no authorize link has appeared by then, offer the terminal flow. */
export const CLAUDE_SIGN_IN_NO_URL_TIMEOUT_MS = 30_000;

// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;
const URL_PATTERN = /https:\/\/[^\s"'<>`)\]]+/g;
const BROWSER_FAILED_PATTERN = /(could ?n[o']t|unable to|failed to) open (the |a |your )?browser|browser didn't open automatically/i;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

/**
 * Pick the authorize link out of CLI output. Prefers a URL that looks like an
 * OAuth authorize endpoint; falls back to the first https URL on a claude.ai
 * or anthropic.com host. Returns undefined when nothing plausible appears.
 */
export function extractAuthorizeUrl(output: string): string | undefined {
  const clean = stripAnsi(output);
  const urls = (clean.match(URL_PATTERN) ?? []).map((url) => url.replace(/[.,;:]+$/, ''));
  const authorize = urls.find((url) => /oauth|authorize/i.test(url));
  if (authorize) return authorize;
  return urls.find((url) => {
    try {
      const host = new URL(url).hostname;
      return host.endsWith('claude.ai') || host.endsWith('claude.com') || host.endsWith('anthropic.com');
    } catch {
      return false;
    }
  });
}

export function outputSaysBrowserFailed(output: string): boolean {
  return BROWSER_FAILED_PATTERN.test(stripAnsi(output));
}

export interface ClaudeSignInDeps {
  spawn: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  resolveBinary: () => string | undefined;
  buildEnv: () => Promise<NodeJS.ProcessEnv>;
  openExternal: (url: string) => Promise<void> | void;
  /** Re-check Claude readiness after the child exits; returns the new sign-in state. */
  recheck: () => Promise<AgentSignedInState>;
  onState: (state: ClaudeSignInState) => void;
  sendEvent: (name: string, props: Record<string, unknown>) => void;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  log: (message: string, ...args: unknown[]) => void;
  platform: NodeJS.Platform;
}

/**
 * One sign-in attempt. Its identity spans environment preparation, the
 * child's lifetime and the status re-check: every async continuation and
 * child callback checks that its attempt is still the current one before it
 * touches shared state, so a cancelled or superseded attempt can never spawn,
 * report, or clear the tracking of a newer one (review V1-3).
 */
interface SignInAttempt {
  surface: string;
  child: ChildProcess | null;
  output: string;
  timers: unknown[];
  openedLinkOurselves: boolean;
  cancelled: boolean;
  finished: boolean;
  started: Promise<ClaudeSignInState> | null;
}

export class ClaudeSignInController {
  private current: SignInAttempt | null = null;
  private state: ClaudeSignInState = { phase: 'idle' };
  /** Every login child not yet seen to exit, so quitting kills them all. */
  private liveChildren = new Set<ChildProcess>();
  private disposed = false;

  constructor(private readonly deps: ClaudeSignInDeps) {}

  getState(): ClaudeSignInState {
    return this.state;
  }

  /** True while an attempt is preparing, running, or verifying. */
  isRunning(): boolean {
    return this.current !== null && !this.current.finished;
  }

  /** Starts a sign-in, or joins the attempt already in progress. */
  start(surface: string): Promise<ClaudeSignInState> {
    if (this.disposed) return Promise.resolve(this.state);
    const running = this.current;
    if (running && !running.finished) return running.started ?? Promise.resolve(this.state);
    const attempt: SignInAttempt = {
      surface,
      child: null,
      output: '',
      timers: [],
      openedLinkOurselves: false,
      cancelled: false,
      finished: false,
      started: null,
    };
    this.current = attempt;
    attempt.started = this.run(attempt);
    return attempt.started;
  }

  private isLive(attempt: SignInAttempt): boolean {
    return this.current === attempt && !attempt.finished;
  }

  private async run(attempt: SignInAttempt): Promise<ClaudeSignInState> {
    const { surface } = attempt;
    this.setState({ phase: 'starting', surface });
    this.deps.sendEvent('agent_sign_in_started', { provider: 'claude-code', surface });

    const binary = this.deps.resolveBinary();
    if (!binary) {
      this.fail(attempt, 'runtime_missing', 'The bundled Claude runtime is missing.');
      return this.state;
    }

    let env: NodeJS.ProcessEnv;
    try {
      env = await this.deps.buildEnv();
    } catch (error) {
      this.deps.log('[ClaudeSignIn] Failed to build environment:', error);
      this.fail(attempt, 'env_failed', 'Could not prepare the sign-in.');
      return this.state;
    }
    // Cancelled, disposed or superseded while the environment was prepared.
    if (!this.isLive(attempt) || this.disposed) return this.state;

    let child: ChildProcess;
    try {
      child = this.deps.spawn(binary, ['auth', 'login', '--claudeai'], {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      this.deps.log('[ClaudeSignIn] Failed to start claude auth login:', error);
      this.fail(attempt, 'spawn_failed', 'Could not start the sign-in.');
      return this.state;
    }
    attempt.child = child;
    this.liveChildren.add(child);

    const onData = (chunk: Buffer | string) => this.handleOutput(attempt, String(chunk));
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', (error) => {
      this.deps.log('[ClaudeSignIn] child error:', error);
      this.liveChildren.delete(child);
      if (attempt.child === child) attempt.child = null;
      this.fail(attempt, 'spawn_failed', 'Could not start the sign-in.');
    });
    child.on('exit', (code) => {
      void this.handleExit(attempt, child, code);
    });

    attempt.timers.push(this.deps.setTimer(() => {
      if (!this.isLive(attempt) || !attempt.child) return;
      this.deps.log('[ClaudeSignIn] Timed out; stopping claude auth login');
      this.killChild(attempt);
      this.fail(attempt, 'timeout', 'Sign-in timed out.');
    }, CLAUDE_SIGN_IN_TIMEOUT_MS));
    attempt.timers.push(this.deps.setTimer(() => {
      if (this.isLive(attempt) && attempt.child && !this.state.authUrl) {
        this.deps.log('[ClaudeSignIn] No authorize link seen yet');
        this.setState({ ...this.state, error: 'The sign-in page has not appeared. Try "More sign-in options".' });
      }
    }, CLAUDE_SIGN_IN_NO_URL_TIMEOUT_MS));

    return this.state;
  }

  /** Paste-code path: write the code shown by claude.ai to the CLI's stdin. */
  submitCode(code: string): void {
    const trimmed = typeof code === 'string' ? code.trim() : '';
    if (!trimmed) throw new Error('A sign-in code is required');
    const attempt = this.current;
    const child = attempt && !attempt.finished ? attempt.child : null;
    if (!child?.stdin || child.stdin.destroyed) throw new Error('No sign-in is running');
    child.stdin.write(`${trimmed}\n`);
    if (this.state.phase === 'waiting-for-browser') this.setState({ ...this.state, phase: 'verifying' });
  }

  /** Cancels the attempt in progress, including one still preparing. */
  cancel(): void {
    const attempt = this.current;
    if (!attempt || attempt.finished) return;
    attempt.cancelled = true;
    this.killChild(attempt);
    this.finish(attempt, { phase: 'cancelled', surface: attempt.surface });
  }

  /** App quit: never leave a login child behind, and never spawn one later. */
  dispose(): void {
    this.disposed = true;
    const attempt = this.current;
    if (attempt) {
      attempt.cancelled = true;
      attempt.finished = true;
      this.clearTimers(attempt);
    }
    for (const child of this.liveChildren) this.killProcess(child);
    this.liveChildren.clear();
  }

  private handleOutput(attempt: SignInAttempt, text: string): void {
    if (!this.isLive(attempt)) return;
    attempt.output += text;
    if (attempt.output.length > 64_000) attempt.output = attempt.output.slice(-32_000);
    if (!this.state.authUrl) {
      const url = extractAuthorizeUrl(attempt.output);
      if (url) {
        this.setState({ ...this.state, phase: 'waiting-for-browser', authUrl: url, error: undefined });
      }
    }
    if (this.state.authUrl && !attempt.openedLinkOurselves && outputSaysBrowserFailed(attempt.output)) {
      attempt.openedLinkOurselves = true;
      void Promise.resolve(this.deps.openExternal(this.state.authUrl)).catch((error) => {
        this.deps.log('[ClaudeSignIn] openExternal failed:', error);
      });
    }
  }

  private async handleExit(attempt: SignInAttempt, child: ChildProcess, code: number | null): Promise<void> {
    this.liveChildren.delete(child);
    if (attempt.child === child) attempt.child = null;
    // A superseded or finished attempt's child exiting late touches nothing.
    if (!this.isLive(attempt)) return;
    this.clearTimers(attempt);
    if (attempt.cancelled) {
      this.finish(attempt, { phase: 'cancelled', surface: attempt.surface });
      return;
    }
    this.setState({ ...this.state, phase: 'verifying' });
    let signedIn: AgentSignedInState = 'unknown';
    try {
      signedIn = await this.deps.recheck();
    } catch (error) {
      this.deps.log('[ClaudeSignIn] Re-check after sign-in failed:', error);
    }
    if (!this.isLive(attempt)) return;
    if (signedIn === true) {
      this.finish(attempt, { phase: 'succeeded', surface: attempt.surface });
      this.deps.sendEvent('agent_sign_in_completed', { provider: 'claude-code', surface: attempt.surface });
      return;
    }
    const reason = code === 0 ? (signedIn === 'unknown' ? 'status_unknown' : 'still_signed_out') : 'exit_nonzero';
    this.fail(attempt, reason, code === 0 ? 'Sign-in finished but Claude still reports signed out.' : 'Sign-in did not finish.');
  }

  private fail(attempt: SignInAttempt, reason: string, message: string): void {
    if (!this.isLive(attempt)) return;
    this.finish(attempt, { phase: 'failed', surface: attempt.surface, authUrl: this.state.authUrl, error: message });
    this.deps.sendEvent('agent_sign_in_failed', { provider: 'claude-code', surface: attempt.surface, reason });
  }

  private finish(attempt: SignInAttempt, state: ClaudeSignInState): void {
    attempt.finished = true;
    this.clearTimers(attempt);
    this.setState(state);
  }

  private killChild(attempt: SignInAttempt): void {
    const child = attempt.child;
    attempt.child = null;
    if (child) this.killProcess(child);
  }

  private killProcess(child: ChildProcess): void {
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      child.kill();
    } catch (error) {
      this.deps.log('[ClaudeSignIn] kill failed:', error);
    }
  }

  private clearTimers(attempt: SignInAttempt): void {
    for (const handle of attempt.timers) this.deps.clearTimer(handle);
    attempt.timers = [];
  }

  private setState(state: ClaudeSignInState): void {
    this.state = state;
    this.deps.onState(state);
  }
}
