/**
 * Agent readiness: per agent, is it installed, is it signed in (true, false
 * or 'unknown'), is it enabled, and a one-line detail. One service so the
 * start page, the composer strip, the model picker and the first-session
 * choice cannot disagree. Extends headlessAgentAvailability.ts, which still
 * owns the enablement default for Grok, Cursor and Gemini.
 *
 * Cost rules (plan section 3):
 * - Nothing blocks first paint. Answers come from a cache; the renderer never
 *   awaits a probe.
 * - File checks run at startup (`start`). Process probes (`claude auth
 *   status`, `grok models`, `cursor-agent status`) run only after the first
 *   window has been shown.
 * - Never at startup: `claude-code:check-login` (it spawns a full SDK
 *   session), `openai-codex:check-login` (it starts the Codex app-server),
 *   `agy login --status`, and the npm-registry version check. None of them are
 *   called from here at all.
 * - A probe that times out or fails offline is 'unknown', never false.
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  AGENT_READINESS_CHANNELS,
  AGENT_READINESS_LABELS,
  type AgentInstallState,
  type AgentReadiness,
  type AgentReadinessId,
  type AgentReadinessSnapshot,
  type AgentSignedInState,
} from '../../../shared/agentReadiness';
import {
  detectHeadlessAgentInstalled,
  findCliExecutable,
  getCachedHeadlessAgentAvailability,
  hasHeadlessAgentAvailabilityProbed,
  refreshHeadlessAgentAvailability,
  setHeadlessAgentEnhancedPathLoader,
  setHeadlessAgentProcessProbeGate,
  type HeadlessAgentId,
} from './headlessAgentAvailability';
import { resolveProviderEnabled } from './modelEnablementFilter';

export const AGENT_READINESS_ORDER: readonly AgentReadinessId[] = [
  'claude-code',
  'openai-codex',
  'opencode',
  'copilot-cli',
  'grok-build',
  'cursor-agent',
  'antigravity-gemini-agent',
];

const HEADLESS_AGENTS: readonly HeadlessAgentId[] = ['grok-build', 'cursor-agent', 'antigravity-gemini-agent'];

/** Timeout for `claude auth status`. A slower answer is 'unknown'. */
export const CLAUDE_AUTH_STATUS_TIMEOUT_MS = 10_000;
/** How long after the first window shows before readiness is reported even if probes are still running. */
export const READINESS_REPORT_DEADLINE_MS = 3_000;
/** Refreshes closer together than this reuse the last answer (focus events fire often). */
const MIN_REFRESH_INTERVAL_MS = 15_000;
/** A sign-in that has not completed within this window is no longer counted as completed. */
const SIGN_IN_COMPLETION_WINDOW_MS = 15 * 60_000;

// ---------------------------------------------------------------------------
// Pure parsers
// ---------------------------------------------------------------------------

/**
 * Decide Claude sign-in from `claude auth status --json` stdout.
 *
 * The command exits 1 when signed out, so stdout is parsed whatever the exit
 * code. Ready when `loggedIn` is true or when `apiProvider` is not
 * `firstParty` (Bedrock, Vertex and Foundry authenticate through the cloud
 * provider, not a Claude login). Output that is not the expected JSON is
 * 'unknown'.
 */
export function parseClaudeAuthStatus(stdout: string | undefined | null): {
  signedIn: AgentSignedInState;
  apiProvider?: string;
  authMethod?: string;
} {
  if (!stdout) return { signedIn: 'unknown' };
  const start = stdout.indexOf('{');
  const end = stdout.lastIndexOf('}');
  if (start < 0 || end <= start) return { signedIn: 'unknown' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.slice(start, end + 1));
  } catch {
    return { signedIn: 'unknown' };
  }
  if (!parsed || typeof parsed !== 'object') return { signedIn: 'unknown' };
  const record = parsed as Record<string, unknown>;
  const apiProvider = typeof record.apiProvider === 'string' ? record.apiProvider : undefined;
  const authMethod = typeof record.authMethod === 'string' ? record.authMethod : undefined;
  if (apiProvider && apiProvider !== 'firstParty') {
    return { signedIn: true, apiProvider, authMethod };
  }
  if (record.loggedIn === true) return { signedIn: true, apiProvider, authMethod };
  if (record.loggedIn === false) return { signedIn: false, apiProvider, authMethod };
  return { signedIn: 'unknown', apiProvider, authMethod };
}

function nonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Decide Codex sign-in from `$CODEX_HOME/auth.json`.
 *
 * `contents === null` means the file does not exist: signed out. A file that
 * exists but is empty, unreadable or not JSON is 'unknown' (Codex may be
 * mid-write, or the format moved). A file with real credential fields (an API
 * key, or ChatGPT tokens) is signed in; a parsed file with none is signed out.
 */
export function parseCodexAuthFile(contents: string | null | undefined): AgentSignedInState {
  if (contents === null) return false;
  if (contents === undefined || !contents.trim()) return 'unknown';
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return 'unknown';
  }
  if (!parsed || typeof parsed !== 'object') return 'unknown';
  const record = parsed as Record<string, unknown>;
  if (nonEmptyString(record.OPENAI_API_KEY)) return true;
  const tokens = record.tokens;
  if (tokens && typeof tokens === 'object') {
    const t = tokens as Record<string, unknown>;
    if (nonEmptyString(t.access_token) || nonEmptyString(t.refresh_token) || nonEmptyString(t.id_token)) return true;
  }
  return false;
}

export function resolveCodexHome(env: NodeJS.ProcessEnv, shellEnv: Record<string, string> | null | undefined, home: string): string {
  const configured = (env.CODEX_HOME || shellEnv?.CODEX_HOME || '').trim();
  return configured || path.join(home, '.codex');
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

export interface ClaudeAuthStatusRun {
  stdout: string;
  exitCode: number | null;
  timedOut: boolean;
  /** Spawn failure (ENOENT, EACCES); stdout is empty. */
  spawnError?: string;
}

export interface AgentReadinessDeps {
  platform: NodeJS.Platform;
  home: () => string;
  processEnv: () => NodeJS.ProcessEnv;
  getEnhancedPath: () => string | undefined;
  getShellEnv: () => Record<string, string> | null;
  /** Layered env for app-run Claude CLI commands (see buildClaudeCliAuxiliaryEnvironment). */
  buildClaudeEnv: () => Promise<NodeJS.ProcessEnv>;
  getProviderSettings: () => Record<string, { enabled?: boolean } | undefined>;
  /** The Claude auth method is API key and the vault holds a key. */
  hasClaudeApiKey: () => boolean;
  resolveClaudeBinary: () => string | undefined;
  resolveCodexBinary: () => string | undefined;
  /** Undefined for agents this build bundles or cannot download. */
  getInstallState: (id: AgentReadinessId) => AgentInstallState | undefined;
  runClaudeAuthStatus: (binary: string, env: NodeJS.ProcessEnv) => Promise<ClaudeAuthStatusRun>;
  /** File contents, or null when the file does not exist. Throws on other errors. */
  readFile: (filePath: string) => string | null;
  exists: (filePath: string) => boolean;
  refreshHeadless: (enhancedPath?: string) => Promise<void>;
  whenFirstWindowShown: () => Promise<void>;
  broadcast: (channel: string, payload: unknown) => void;
  sendEvent: (name: string, props: Record<string, unknown>) => void;
  hasReportedReadiness: () => boolean;
  markReadinessReported: () => void;
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  log: (message: string, ...args: unknown[]) => void;
}

interface AgentFacts {
  installed: boolean;
  signedIn: AgentSignedInState;
  detail: string;
  settled: boolean;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class AgentReadinessService {
  private facts: Partial<Record<AgentReadinessId, AgentFacts>> = {};
  private started = false;
  private processProbesAllowed = false;
  private probeRun: Promise<void> | null = null;
  private lastProbeAt = 0;
  private reported = false;
  private reportTimerArmed = false;
  private pendingSignIns = new Map<string, { surface: string; startedAt: number }>();
  private lastBroadcastKey = '';

  constructor(private readonly deps: AgentReadinessDeps) {}

  /** Startup: file checks only, then schedule process probes for after the first window shows. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.runFileChecks();
    void this.deps.whenFirstWindowShown().then(() => {
      this.processProbesAllowed = true;
      this.armReportDeadline();
      void this.refresh({ force: true });
    });
  }

  getSnapshot(): AgentReadinessSnapshot {
    const providerSettings = this.deps.getProviderSettings();
    const agents: AgentReadiness[] = AGENT_READINESS_ORDER.map((id) => {
      const facts = this.facts[id] ?? { installed: false, signedIn: 'unknown' as const, detail: '', settled: false };
      return {
        id,
        label: AGENT_READINESS_LABELS[id],
        installed: facts.installed,
        install: facts.installed ? undefined : this.deps.getInstallState(id),
        signedIn: facts.signedIn,
        enabled: resolveProviderEnabled(id, providerSettings[id]),
        detail: facts.detail,
        settled: facts.settled,
      };
    });
    return { agents, settled: agents.every((agent) => agent.settled), updatedAt: this.deps.now() };
  }

  /**
   * Re-run the checks. File checks always; process probes only once the first
   * window has shown, and no more often than MIN_REFRESH_INTERVAL_MS unless
   * forced (after a sign-in). Concurrent calls share one run.
   */
  refresh(options: { force?: boolean } = {}): Promise<void> {
    this.runFileChecks();
    if (!this.processProbesAllowed) {
      this.publish();
      return Promise.resolve();
    }
    if (this.probeRun) return this.probeRun;
    if (!options.force && this.deps.now() - this.lastProbeAt < MIN_REFRESH_INTERVAL_MS) {
      this.publish();
      return Promise.resolve();
    }
    this.lastProbeAt = this.deps.now();
    this.probeRun = this.runProcessProbes().finally(() => {
      this.probeRun = null;
      this.publish();
      this.maybeReport();
    });
    return this.probeRun;
  }

  /** An agent's binary changed: show the file checks at once, then the process probes. */
  recheck(): void {
    void this.refresh({ force: true });
    this.publish();
  }

  /** Re-send the snapshot after a settings change (enabled flags), without probing. */
  republish(): void {
    this.publish();
  }

  /** Record a sign-in start so the flip to signed in fires `agent_sign_in_completed`. */
  noteSignInStarted(provider: string, surface: string): void {
    this.pendingSignIns.set(provider, { surface, startedAt: this.deps.now() });
  }

  noteSignInEnded(provider: string): void {
    this.pendingSignIns.delete(provider);
  }

  // -- file checks ----------------------------------------------------------

  private runFileChecks(): void {
    const enhancedPath = this.safe(() => this.deps.getEnhancedPath()) || this.deps.processEnv().PATH;
    const next: Partial<Record<AgentReadinessId, AgentFacts>> = { ...this.facts };

    // Claude: the bundled runtime is the only binary sessions use.
    const claudeBinary = this.safe(() => this.deps.resolveClaudeBinary());
    const previousClaude = this.facts['claude-code'];
    if (!claudeBinary) {
      next['claude-code'] = { installed: false, signedIn: 'unknown', detail: this.missingDetail('claude-code', 'The bundled Claude runtime is missing'), settled: true };
    } else if (this.safe(() => this.deps.hasClaudeApiKey())) {
      next['claude-code'] = { installed: true, signedIn: true, detail: 'Uses your Anthropic API key', settled: true };
    } else if (previousClaude?.installed && previousClaude.settled && previousClaude.detail !== 'Uses your Anthropic API key') {
      // Keep the last probe's answer; only a probe changes it.
      next['claude-code'] = previousClaude;
    } else {
      next['claude-code'] = { installed: true, signedIn: 'unknown', detail: 'Checking sign-in...', settled: false };
    }

    // Codex: the bundled binary, and the auth file it writes.
    const codexBinary = this.safe(() => this.deps.resolveCodexBinary());
    const codexState = this.readCodexAuth();
    next['openai-codex'] = {
      installed: !!codexBinary,
      signedIn: codexBinary ? codexState : 'unknown',
      detail: !codexBinary
        ? this.missingDetail('openai-codex', 'The bundled Codex runtime is missing')
        : codexState === true
          ? 'Signed in'
          : codexState === false
            ? 'Not signed in'
            : 'Sign-in is checked when you send',
      settled: true,
    };

    // OpenCode and Copilot: presence only; sign-in is never asked.
    const opencode = findCliExecutable('opencode', ['.opencode/bin/opencode'], enhancedPath, {
      platform: this.deps.platform, home: this.deps.home(), exists: this.deps.exists,
    });
    next.opencode = { installed: !!opencode, signedIn: 'unknown', detail: opencode ? 'Found on your PATH' : '', settled: true };
    const copilot = findCliExecutable('copilot', ['.local/bin/copilot', '.npm-global/bin/copilot'], enhancedPath, {
      platform: this.deps.platform, home: this.deps.home(), exists: this.deps.exists,
    });
    next['copilot-cli'] = { installed: !!copilot, signedIn: 'unknown', detail: copilot ? 'Found on your PATH' : '', settled: true };

    // Grok, Cursor, Gemini: presence from the file system now; sign-in from
    // the headless probe once process probes are allowed.
    for (const agent of HEADLESS_AGENTS) {
      const installedAt = this.safe(() => detectHeadlessAgentInstalled(agent, enhancedPath));
      const probed = hasHeadlessAgentAvailabilityProbed() ? getCachedHeadlessAgentAvailability(agent) : null;
      if (!installedAt) {
        next[agent] = { installed: false, signedIn: 'unknown', detail: '', settled: true };
        continue;
      }
      if (agent === 'antigravity-gemini-agent') {
        next[agent] = { installed: true, signedIn: 'unknown', detail: 'Antigravity CLI is installed', settled: true };
        continue;
      }
      const state: AgentSignedInState = probed?.installed ? probed.signInState : 'unknown';
      next[agent] = {
        installed: true,
        signedIn: state,
        detail: state === true ? 'Signed in' : state === false ? 'Not signed in' : 'Found on your PATH',
        settled: !!probed,
      };
    }

    this.facts = next;
  }

  private missingDetail(id: AgentReadinessId, bundledDetail: string): string {
    return this.deps.getInstallState(id) ? 'Not installed' : bundledDetail;
  }

  private readCodexAuth(): AgentSignedInState {
    try {
      const home = resolveCodexHome(this.deps.processEnv(), this.safe(() => this.deps.getShellEnv()), this.deps.home());
      return parseCodexAuthFile(this.deps.readFile(path.join(home, 'auth.json')));
    } catch {
      return 'unknown';
    }
  }

  // -- process probes -------------------------------------------------------

  private async runProcessProbes(): Promise<void> {
    const enhancedPath = this.safe(() => this.deps.getEnhancedPath()) || undefined;
    await Promise.all([
      this.probeClaude(),
      this.deps.refreshHeadless(enhancedPath).catch((error) => {
        this.deps.log('[AgentReadiness] Headless probe failed:', error);
      }),
    ]);
    // Re-read the headless cache into facts.
    this.runFileChecks();
  }

  private async probeClaude(): Promise<void> {
    const binary = this.safe(() => this.deps.resolveClaudeBinary());
    if (!binary) return;
    if (this.safe(() => this.deps.hasClaudeApiKey())) return;
    let result: ClaudeAuthStatusRun;
    try {
      const env = await this.deps.buildClaudeEnv();
      result = await this.deps.runClaudeAuthStatus(binary, env);
    } catch (error) {
      this.deps.log('[AgentReadiness] claude auth status failed to run:', error);
      result = { stdout: '', exitCode: null, timedOut: false, spawnError: String(error) };
    }
    const parsed = parseClaudeAuthStatus(result.stdout);
    let detail: string;
    if (parsed.signedIn === true) {
      detail = parsed.apiProvider && parsed.apiProvider !== 'firstParty'
        ? `Uses ${describeApiProvider(parsed.apiProvider)}`
        : 'Signed in with your Claude account';
    } else if (parsed.signedIn === false) {
      detail = 'Not signed in';
    } else {
      detail = result.timedOut ? 'Sign-in check timed out; checked when you send' : 'Sign-in is checked when you send';
    }
    this.facts = {
      ...this.facts,
      'claude-code': { installed: true, signedIn: parsed.signedIn, detail, settled: true },
    };
  }

  // -- publishing and analytics ---------------------------------------------

  private publish(): void {
    const snapshot = this.getSnapshot();
    this.detectCompletedSignIns(snapshot);
    const key = JSON.stringify(snapshot.agents);
    if (key === this.lastBroadcastKey) return;
    this.lastBroadcastKey = key;
    this.deps.broadcast(AGENT_READINESS_CHANNELS.changed, snapshot);
  }

  private detectCompletedSignIns(snapshot: AgentReadinessSnapshot): void {
    if (this.pendingSignIns.size === 0) return;
    const now = this.deps.now();
    for (const [provider, pending] of [...this.pendingSignIns]) {
      if (now - pending.startedAt > SIGN_IN_COMPLETION_WINDOW_MS) {
        this.pendingSignIns.delete(provider);
        continue;
      }
      const agent = snapshot.agents.find((candidate) => candidate.id === provider);
      if (agent?.signedIn === true) {
        this.pendingSignIns.delete(provider);
        this.deps.sendEvent('agent_sign_in_completed', { provider, surface: pending.surface });
      }
    }
  }

  private armReportDeadline(): void {
    if (this.reportTimerArmed || this.reported) return;
    this.reportTimerArmed = true;
    this.deps.setTimer(() => this.report(), READINESS_REPORT_DEADLINE_MS);
  }

  private maybeReport(): void {
    if (this.getSnapshot().settled) this.report();
  }

  /** `agent_readiness_reported`: once per install, after probes settle or the deadline. */
  private report(): void {
    if (this.reported) return;
    this.reported = true;
    if (this.safe(() => this.deps.hasReportedReadiness())) return;
    const snapshot = this.getSnapshot();
    const props: Record<string, unknown> = {};
    let readyCount = 0;
    for (const agent of snapshot.agents) {
      const key = agent.id.replace(/-/g, '_');
      props[`${key}_installed`] = agent.installed;
      props[`${key}_signed_in`] = String(agent.signedIn);
      if (agent.installed && agent.enabled && agent.signedIn === true) readyCount += 1;
    }
    props.readyCount = readyCount;
    props.settled = snapshot.settled;
    this.deps.sendEvent('agent_readiness_reported', props);
    this.safe(() => this.deps.markReadinessReported());
  }

  private safe<T>(fn: () => T): T | undefined {
    try {
      return fn();
    } catch (error) {
      this.deps.log('[AgentReadiness] check failed:', error);
      return undefined;
    }
  }
}

function describeApiProvider(apiProvider: string): string {
  switch (apiProvider) {
    case 'bedrock': return 'Amazon Bedrock';
    case 'vertex': return 'Google Vertex AI';
    case 'foundry': return 'Microsoft Foundry';
    default: return apiProvider;
  }
}

// ---------------------------------------------------------------------------
// Production wiring
// ---------------------------------------------------------------------------

/** Run `claude auth status --json`, keeping stdout whatever the exit code. */
export function runClaudeAuthStatusProcess(binary: string, env: NodeJS.ProcessEnv): Promise<ClaudeAuthStatusRun> {
  return new Promise((resolve) => {
    // Explicit callback, not promisify: a `promisify.custom` on a mocked
    // child_process would bypass the spy at the test boundary.
    execFile(
      binary,
      ['auth', 'status', '--json'],
      {
        env,
        timeout: CLAUDE_AUTH_STATUS_TIMEOUT_MS,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout) => {
        const err = error as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
        if (err && typeof err.code === 'string' && !stdout) {
          resolve({ stdout: '', exitCode: null, timedOut: false, spawnError: err.code });
          return;
        }
        resolve({
          stdout: stdout ?? '',
          exitCode: err ? (typeof err.code === 'number' ? err.code : null) : 0,
          timedOut: !!err?.killed,
        });
      },
    );
  });
}

/**
 * Resolves once any BrowserWindow has been shown. Process probes wait on
 * this so they never compete with startup.
 */
export function createFirstWindowShownGate(electron: {
  app: { on: (event: 'browser-window-created', listener: (event: unknown, window: { once: (event: 'show', listener: () => void) => void }) => void) => void };
  BrowserWindow: { getAllWindows: () => Array<{ isVisible: () => boolean; once: (event: 'show', listener: () => void) => void }> };
}): () => Promise<void> {
  let promise: Promise<void> | null = null;
  return () => {
    if (promise) return promise;
    promise = new Promise<void>((resolve) => {
      const windows = electron.BrowserWindow.getAllWindows();
      if (windows.some((window) => window.isVisible())) {
        resolve();
        return;
      }
      for (const window of windows) window.once('show', resolve);
      electron.app.on('browser-window-created', (_event, window) => window.once('show', resolve));
    });
    return promise;
  };
}

export function defaultReadFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
}

export const defaultHome = (): string => os.homedir();

/** Wire the headless module to the same gate and PATH, so it never probes before a window shows. */
export function connectHeadlessProbes(gate: () => Promise<void>, getEnhancedPath: () => string): void {
  setHeadlessAgentProcessProbeGate(gate);
  setHeadlessAgentEnhancedPathLoader(getEnhancedPath);
}

export { refreshHeadlessAgentAvailability };
