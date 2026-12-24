/**
 * What a headless host supplies to the Codex app-server provider.
 *
 * - The child's whole environment, built from an allowlist of OS and runtime
 *   locations. The host process's other variables (provider keys, endpoint
 *   overrides, `CODEX_HOME`, anything a shell exported) are not inherited.
 *   Codex finds the sign-in already on the machine through `HOME`.
 * - A permission service under the host's allow-everything policy, built for
 *   the provider instead of through the providers' shared static setters, so
 *   registering Codex changes nothing the Claude provider reads.
 * - A sign-in check: Codex's own `account/read`, reduced to whether an
 *   account is present. The reply's content is not kept; a failure is
 *   reported as one of a fixed set of texts, never Codex's own message.
 */

import * as path from 'node:path';
import type { SupervisedProcess } from '@nimbalyst/runtime/ai/server/protocols/supervisedProcess';
import { ToolPermissionService } from '@nimbalyst/runtime/ai/server/permissions/ToolPermissionService';
import {
  getCodexVendorPathEntries,
  resolveCodexBinaryFromModules,
} from '@nimbalyst/runtime/ai/server/protocols/codexAppServer/codexAppServerBinary';
import type { HostProviderStatus } from '@nimbalyst/collab-protocol';

/** The same OS and runtime keys the Claude host child keeps under explicit-only configuration. */
export const HOST_CHILD_ENV_KEYS = new Set([
  'PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT',
  'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'USER', 'LOGNAME', 'SHELL',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE', 'GIT_SSL_CAINFO',
  'APPDATA', 'LOCALAPPDATA', 'SYSTEMDRIVE', 'HOMEDRIVE', 'HOMEPATH',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'NUMBER_OF_PROCESSORS', 'OS',
]);

/** The Codex child's environment: allowlisted keys from `source`, nothing else. */
export function codexChildEnvironment(source: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && HOST_CHILD_ENV_KEYS.has(key.toUpperCase())) env[key] = value;
  }
  return env;
}

/** The host's policy as a permission service: every tool is allowed, nothing is remembered or asked. */
export function createCodexHostPermissionService(options: {
  trustMode: 'bypass-all';
  logSecurity?: (message: string, data?: unknown) => void;
}): ToolPermissionService {
  const status = { trusted: true, mode: options.trustMode, allowAllUsesClassifier: false, noInteractiveApprover: true };
  return new ToolPermissionService({
    trustChecker: () => status,
    patternSaver: async () => {},
    patternChecker: async () => false,
    securityLogger: options.logSecurity ?? ((message: string, data?: unknown) => { console.error('[security]', message, data ?? ''); }),
    emit: () => {},
  });
}

export interface CodexSignInCheckOptions {
  /** Absent: resolved from the installed `@openai/codex` package. */
  binary?: string;
  env: Record<string, string>;
  cwd: string;
  timeoutMs?: number;
  /** How long a child has after SIGTERM before SIGKILL. */
  killGraceMs?: number;
  /** The longest stdout line read; defaults to `CODEX_CHECK_MAX_LINE_BYTES`. */
  maxLineBytes?: number;
  /** Tracks the child until it has exited, so host shutdown can end it. */
  owned?: OwnedCheckChildren;
  /**
   * An API key is configured for Codex on this host. The turn passes it to
   * Codex, which then uses it whatever `codex login` says, so readiness is
   * the key's, not the stored sign-in's. Only whether one is set reaches here.
   */
  apiKeyConfigured?: boolean;
}

/** Codex's stdout is read line by line; a line longer than this ends the check. */
export const CODEX_CHECK_MAX_LINE_BYTES = 1024 * 1024;
const CODEX_CHECK_KILL_GRACE_MS = 2_000;
/** Past the supervisor's own kill grace, how long before its group is killed from here. */
const CODEX_CHECK_SUPERVISOR_SLACK_MS = 500;

/**
 * The fixed texts a Codex check reports. Codex's own error text never leaves
 * the host: it can carry an account address or a token fragment. Only a
 * numeric JSON-RPC code or a system error code is appended.
 */
export const CODEX_CHECK_DETAIL = {
  notInstalled: 'Codex is not installed for this host (the @openai/codex package did not resolve).',
  startFailed: 'Codex could not start on this host.',
  timedOut: 'Codex did not answer its sign-in check in time.',
  exited: 'Codex exited before answering its sign-in check.',
  protocolRefused: 'Codex refused to start its protocol.',
  accountReadFailed: 'Codex could not read its account.',
  outputTooLarge: 'Codex sent a reply too large to read.',
  apiKey: 'Uses the API key configured for Codex on this host.',
  notSignedIn: 'Run `codex login` (or `codex login --device-auth`) on this host as the user the host runs as.',
} as const;

function withCode(detail: string, code: unknown): string {
  if (typeof code === 'number' && Number.isSafeInteger(code)) return `${detail} (code ${code})`;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(code)) return `${detail} (${code})`;
  return detail;
}

/**
 * The sign-in check children still running. A check resolves as soon as it
 * has an answer; its child is ended in the background and stays tracked
 * here until it and its descendants are gone, so host shutdown can end and
 * wait for every one.
 */
export interface OwnedCheckChildren {
  /** End every tracked child now and wait until each has ended; bounded by the kill grace. */
  closeAll(): Promise<void>;
  /** How many children are still tracked. */
  readonly size: number;
}

interface OwnedCheckRegistry extends OwnedCheckChildren {
  /** Track a child's idempotent termination; returns the call that stops tracking it. */
  add(terminate: () => Promise<void>): () => void;
}

export function createOwnedCheckChildren(): OwnedCheckChildren {
  const live = new Set<() => Promise<void>>();
  const registry: OwnedCheckRegistry = {
    get size() { return live.size; },
    add(terminate) {
      live.add(terminate);
      return () => { live.delete(terminate); };
    },
    async closeAll() {
      await Promise.all([...live].map((terminate) => terminate()));
    },
  };
  return registry;
}

/**
 * End a check child and everything it started; resolves once they are gone,
 * bounded. Codex runs under the shared supervisor (`supervisedProcess.ts`),
 * which leads its own process group with Codex and its descendants (MCP
 * servers, git) inside it: asked to stop, it sends the group SIGTERM, then
 * SIGKILL after `graceMs`. If the supervisor has not ended `graceMs` plus a
 * slack later, its group is SIGKILLed from here, only while it is still ours.
 * Once it has exited nothing here signals anything. On Windows the supervisor
 * runs `taskkill /T /F` on Codex while Codex is still running.
 */
function endCheckChild(proc: SupervisedProcess, graceMs: number, ended: Promise<void>, hasEnded: () => boolean): Promise<void> {
  if (hasEnded()) return Promise.resolve();
  // Stop before stdin ends, so on Windows taskkill starts while Codex runs.
  proc.terminate();
  try { proc.stdin?.end(); } catch { /* already closed */ }
  return new Promise<void>((done) => {
    const hard = setTimeout(() => proc.kill(), graceMs + CODEX_CHECK_SUPERVISOR_SLACK_MS);
    const bound = setTimeout(finish, 2 * graceMs + CODEX_CHECK_SUPERVISOR_SLACK_MS);
    function finish() { clearTimeout(hard); clearTimeout(bound); done(); }
    void ended.then(finish);
  });
}

/**
 * `initialize`, then `account/read`, in a short-lived app-server child.
 * Signed in exactly when the reply carries an account (the desktop's rule:
 * `requiresOpenaiAuth` is about the provider, not the person). Only the
 * account's presence is read; nothing else from the reply is kept.
 */
export async function checkCodexSignIn(options: CodexSignInCheckOptions): Promise<Omit<HostProviderStatus, 'provider' | 'checkedAt'>> {
  const binary = options.binary ?? resolveCodexBinaryFromModules();
  if (!binary) return { installed: false, signIn: 'unknown', detail: CODEX_CHECK_DETAIL.notInstalled };
  if (options.apiKeyConfigured) return { installed: true, signIn: 'signedIn', detail: CODEX_CHECK_DETAIL.apiKey };
  const vendor = getCodexVendorPathEntries(binary);
  const env = { ...options.env };
  if (vendor.length > 0) env.PATH = [...vendor, env.PATH ?? ''].filter(Boolean).join(path.delimiter);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const graceMs = options.killGraceMs ?? CODEX_CHECK_KILL_GRACE_MS;
  const maxLineBytes = options.maxLineBytes ?? CODEX_CHECK_MAX_LINE_BYTES;

  // Loaded here, not at the top: a Claude-only process never loads it.
  const { startSupervisedProcess } = await import('@nimbalyst/runtime/ai/server/protocols/supervisedProcess');

  return new Promise((resolve) => {
    let child: SupervisedProcess;
    try {
      child = startSupervisedProcess({ command: binary, args: ['app-server', '--listen', 'stdio://'], env, cwd: options.cwd, stderr: 'ignore', killGraceMs: graceMs });
    } catch (error) {
      resolve({ installed: false, signIn: 'unknown', detail: withCode(CODEX_CHECK_DETAIL.startFailed, (error as NodeJS.ErrnoException)?.code) });
      return;
    }
    let endedResolve!: () => void;
    const ended = new Promise<void>((done) => { endedResolve = done; });
    let hasEnded = false;
    // `exit` once the supervisor is gone; a supervisor that never started has only `close`.
    const onGone = () => { hasEnded = true; endedResolve(); };
    child.once('exit', onGone);
    child.once('close', onGone);
    let ending: Promise<void> | null = null;
    let untrack = () => {};
    const terminate = (): Promise<void> => (ending ??= endCheckChild(child, graceMs, ended, () => hasEnded).finally(() => untrack()));
    untrack = (options.owned as OwnedCheckRegistry | undefined)?.add(terminate) ?? untrack;

    let settled = false;
    let buffer = '';
    const finish = (result: Omit<HostProviderStatus, 'provider' | 'checkedAt'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.off('error', onError);
      child.off('exit', onExit);
      // Drain and discard whatever else arrives until the child is gone.
      child.stdout?.resume();
      buffer = '';
      void terminate();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ installed: true, signIn: 'unknown', detail: CODEX_CHECK_DETAIL.timedOut }), timeoutMs);
    const send = (frame: unknown) => { try { child.stdin?.write(`${JSON.stringify(frame)}\n`); } catch { /* exit reports it */ } };
    const onError = (error: NodeJS.ErrnoException) => finish({ installed: false, signIn: 'unknown', detail: withCode(CODEX_CHECK_DETAIL.startFailed, error?.code) });
    const onExit = () => finish({ installed: true, signIn: 'unknown', detail: CODEX_CHECK_DETAIL.exited });
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        // A complete line is held to the same limit as an unfinished one, before it is parsed.
        if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
          finish({ installed: true, signIn: 'unknown', detail: CODEX_CHECK_DETAIL.outputTooLarge });
          return;
        }
        let frame: { id?: unknown; result?: Record<string, unknown>; error?: { code?: unknown } };
        try { frame = JSON.parse(line); } catch { continue; }
        if (frame.id === 1) {
          if (frame.error) { finish({ installed: true, signIn: 'unknown', detail: withCode(CODEX_CHECK_DETAIL.protocolRefused, frame.error.code) }); return; }
          send({ jsonrpc: '2.0', method: 'initialized', params: {} });
          send({ jsonrpc: '2.0', id: 2, method: 'account/read', params: { refreshToken: false } });
        } else if (frame.id === 2) {
          if (frame.error) { finish({ installed: true, signIn: 'unknown', detail: withCode(CODEX_CHECK_DETAIL.accountReadFailed, frame.error.code) }); return; }
          const signedIn = frame.result?.account !== null && frame.result?.account !== undefined;
          finish(signedIn
            ? { installed: true, signIn: 'signedIn' }
            : { installed: true, signIn: 'notSignedIn', detail: CODEX_CHECK_DETAIL.notSignedIn });
          return;
        }
      }
      if (Buffer.byteLength(buffer, 'utf8') > maxLineBytes) {
        finish({ installed: true, signIn: 'unknown', detail: CODEX_CHECK_DETAIL.outputTooLarge });
      }
    };
    child.on('error', onError);
    child.on('exit', onExit);
    child.stdout?.on('data', onData);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'nimbalyst-host', version: '0.0.0' }, capabilities: { experimentalApi: true } } });
  });
}
