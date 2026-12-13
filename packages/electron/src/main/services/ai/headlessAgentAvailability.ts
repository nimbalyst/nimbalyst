/**
 * Detects whether a headless CLI agent is not just installed but *usable*, and
 * caches the answer for the enablement gate.
 *
 * Why this exists: Grok Build and Cursor Agent are the only providers whose
 * default on/off state is decided by the machine rather than by a constant.
 * The naive way to do that is to detect at first boot and write
 * `enabled: true` into settings. That is a trap — the user turns the provider
 * off, the next launch detects it again, and the app overrides them. The bug
 * only ever appears on launch two.
 *
 * So nothing is persisted. This module answers "is it available right now?",
 * `resolveProviderEnabled()` uses that only as the fallback for a setting the
 * user has never touched, and an explicit `enabled: false` still wins through
 * the `??`. There is no first-boot decision to get stuck on.
 *
 * "Usable" means installed AND logged in. Both CLIs are commonly present but
 * signed out, and enabling on mere presence puts an agent in the model picker
 * that fails on the user's first turn.
 *
 * Gemini is the exception, and deliberately so. Antigravity is a vendor app at
 * a fixed path rather than a CLI on PATH, and its sign-in state is not on disk:
 * the credential is in the macOS keychain (service `gemini`, account
 * `antigravity`). Reading it would raise a keychain prompt, and the only other
 * way to ask is to spawn the ~120MB language server — too heavy for an
 * enablement gate that runs on every model-list read. So Gemini is detected on
 * presence, and a signed-out user gets one clear error on their first turn
 * instead (`GeminiAntigravityProvider.NOT_SIGNED_IN_MESSAGE`). Note this is
 * only marginally weaker than the CLI probes, which also match sign-out
 * negatively and answer "yes" to anything they do not recognize.
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveAgyBinaryPath } from '@nimbalyst/runtime/ai/server/providers/geminiAntigravity/agyModels';
import { AntigravityServerManager } from '@nimbalyst/runtime/ai/server/providers/geminiAntigravity/AntigravityServerManager';
import { scrubProviderApiKeys } from '@nimbalyst/runtime/ai/server/providerApiKeyScrub';

export type HeadlessAgentId = 'grok-build' | 'cursor-agent' | 'antigravity-gemini-agent';

/**
 * A CLI on the user's PATH whose sign-in state can be asked for directly.
 */
interface CliProbeSpec {
  kind: 'cli';
  executableName: string;
  homeRelativeInstallPaths: readonly string[];
  /** Argv for a cheap command that fails, or says so, when signed out. */
  authArgs: readonly string[];
  /**
   * Decide sign-in from the auth command's output.
   *
   * Neither CLI uses its exit code to report this: `grok models` exits 0 while
   * printing "You are not authenticated", and `cursor-agent status` exits 0
   * either way. So the text is the only signal, and it is matched
   * negatively — anything that looks like a sign-out message is a no, and
   * everything else is a yes. A vendor rewording their success string must not
   * silently disable the provider.
   */
  looksSignedOut: RegExp;
}

/**
 * A vendor application at a fixed absolute path, with no probeable sign-in.
 * Presence of the binary is the whole signal. See the module header.
 */
interface VendorAppProbeSpec {
  kind: 'vendor-app';
  /** Candidate absolute paths, resolved per platform at probe time. */
  resolvePath: (pathValue?: string) => string;
}

type AgentProbeSpec = CliProbeSpec | VendorAppProbeSpec;

const PROBE_SPECS: Readonly<Record<HeadlessAgentId, AgentProbeSpec>> = Object.freeze({
  'grok-build': {
    kind: 'cli' as const,
    executableName: 'grok',
    homeRelativeInstallPaths: ['.grok/bin/grok', '.local/bin/grok'],
    authArgs: ['models'],
    looksSignedOut: /not authenticated|not logged in|please (?:sign|log) in/i,
  },
  'cursor-agent': {
    kind: 'cli' as const,
    executableName: 'cursor-agent',
    homeRelativeInstallPaths: ['.local/bin/cursor-agent'],
    authArgs: ['status'],
    looksSignedOut: /not logged in|unauthorized|please (?:sign|log) in/i,
  },
  'antigravity-gemini-agent': {
    kind: 'vendor-app' as const,
    resolvePath: enhancedPath => {
      const desktop = AntigravityServerManager.binaryPath();
      return fs.existsSync(desktop) ? desktop : resolveAgyBinaryPath({ enhancedPath }) ?? desktop;
    },
  },
});

export interface HeadlessAgentAvailability {
  installed: boolean;
  /**
   * Sign-in as the enablement gate reads it: only a positive answer enables
   * the provider by default. A probe that failed or timed out reads false
   * here, as it always has, so the default-on rule is unchanged.
   */
  signedIn: boolean;
  /**
   * Sign-in as readiness surfaces read it. A probe that timed out or failed
   * (offline, broken CLI) is 'unknown', never false: a wrong "signed out"
   * steers people away from an agent that may work. The vendor app has no
   * cheap sign-in check, so it is 'unknown' too.
   */
  signInState: true | false | 'unknown';
  /** Resolved executable, when found. */
  executablePath?: string;
}

/**
 * Pure decision, separated from the environment that produces it.
 *
 * The facts (does the binary exist, what did the auth command print) come from
 * a subprocess that a unit test cannot reproduce; the rule for turning those
 * facts into "available" is testable on its own.
 */
export function decideAvailability(
  agent: HeadlessAgentId,
  facts: { executablePath?: string; authOutput?: string; authFailed?: boolean; exitCode?: number },
): HeadlessAgentAvailability {
  if (!facts.executablePath) {
    return { installed: false, signedIn: false, signInState: 'unknown' };
  }
  const spec = PROBE_SPECS[agent];
  if (spec.kind === 'vendor-app') {
    // Presence is the only signal available without a keychain prompt or a
    // server spawn. Reporting `signedIn: true` here is a statement about what
    // can be known, not a claim to have checked; readiness says 'unknown'.
    return { installed: true, signedIn: true, signInState: 'unknown', executablePath: facts.executablePath };
  }
  if (facts.authFailed) {
    // The CLI is there but would not run, or did not answer in time. The
    // enablement gate treats that as unusable, as before; readiness says
    // 'unknown' because a timeout or an offline machine proves nothing
    // about sign-in.
    return { installed: true, signedIn: false, signInState: 'unknown', executablePath: facts.executablePath };
  }
  const signedOut = spec.looksSignedOut.test(facts.authOutput ?? '');
  if (signedOut) {
    return { installed: true, signedIn: false, signInState: false, executablePath: facts.executablePath };
  }
  // A process that completed with a non-zero exit and no sign-out message
  // proves nothing about sign-in, so readiness says 'unknown' (review V1-6).
  // Enablement keeps its old reading: the CLI ran and did not say signed out.
  const exitedCleanly = facts.exitCode === undefined || facts.exitCode === 0;
  return {
    installed: true,
    signedIn: true,
    signInState: exitedCleanly ? true : 'unknown',
    executablePath: facts.executablePath,
  };
}

/**
 * Executable file names to look for. On Windows a CLI is installed as a
 * `.exe` (native installers) or a `.cmd` shim (npm), never as a bare name.
 */
export function executableCandidateNames(name: string, platform: NodeJS.Platform = process.platform): string[] {
  return platform === 'win32' ? [`${name}.exe`, `${name}.cmd`] : [name];
}

/**
 * File-only lookup of a CLI: home-relative install paths first, then PATH.
 * No process is started, so this is safe at startup.
 */
export function findCliExecutable(
  executableName: string,
  homeRelativeInstallPaths: readonly string[],
  pathValue: string | undefined,
  options: { platform?: NodeJS.Platform; home?: string; exists?: (candidate: string) => boolean } = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const pathModule = platform === 'win32' ? path.win32 : path.posix;
  const delimiter = platform === 'win32' ? ';' : ':';
  const home = options.home ?? os.homedir();
  const exists = options.exists ?? ((candidate: string) => fs.existsSync(candidate));
  const candidates: string[] = [];
  for (const relative of homeRelativeInstallPaths) {
    const base = pathModule.join(home, ...relative.split('/'));
    if (platform === 'win32') {
      for (const name of executableCandidateNames(base, platform)) candidates.push(name);
    } else {
      candidates.push(base);
    }
  }
  for (const entry of (pathValue ?? '').split(delimiter)) {
    const trimmed = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!trimmed) continue;
    for (const name of executableCandidateNames(executableName, platform)) {
      candidates.push(pathModule.join(trimmed, name));
    }
  }
  for (const candidate of candidates) {
    try {
      if (exists(candidate)) return candidate;
    } catch {
      // Unreadable path: keep looking.
    }
  }
  return undefined;
}

function findExecutable(spec: AgentProbeSpec, pathValue: string | undefined): string | undefined {
  if (spec.kind === 'vendor-app') {
    try {
      const resolved = spec.resolvePath(pathValue);
      return fs.existsSync(resolved) ? resolved : undefined;
    } catch {
      return undefined;
    }
  }
  return findCliExecutable(spec.executableName, spec.homeRelativeInstallPaths, pathValue);
}

/**
 * Presence only, from the file system. Used at startup, before any process
 * probe is allowed to run.
 */
export function detectHeadlessAgentInstalled(agent: HeadlessAgentId, enhancedPath?: string): string | undefined {
  return findExecutable(PROBE_SPECS[agent], enhancedPath || process.env.PATH);
}

function runAuthProbe(
  executablePath: string,
  spec: CliProbeSpec,
  env: NodeJS.ProcessEnv,
): Promise<{ authOutput?: string; authFailed?: boolean; exitCode?: number }> {
  return new Promise((resolve) => {
    // An explicit callback rather than promisify: a `promisify.custom` on a
    // mocked child_process would bypass the spy at the test boundary.
    execFile(
      executablePath,
      [...spec.authArgs],
      {
        timeout: 10_000,
        env,
        encoding: 'utf8',
        windowsHide: true,
        // Node refuses to execFile a `.cmd` shim without a shell on Windows.
        shell: process.platform === 'win32' && /\.cmd$/i.test(executablePath),
      },
      (error, stdout, stderr) => {
        const combined = `${stdout ?? ''}\n${stderr ?? ''}`;
        if (!error) {
          resolve({ authOutput: combined, exitCode: 0 });
          return;
        }
        // Only a process that ran to completion gives an authoritative answer.
        // Killed (timeout), signalled, or never started (a string error code
        // such as ENOENT) is a failed probe whatever it printed (review V1-6).
        const exitCode = (error as { code?: unknown }).code;
        const completed = typeof exitCode === 'number'
          && !(error as { killed?: boolean }).killed
          && !(error as { signal?: unknown }).signal;
        if (!completed) {
          resolve({ authFailed: true });
          return;
        }
        // A non-zero exit that printed a recognizable sign-out message is a
        // sign-out, not a broken CLI.
        resolve({ authOutput: combined, exitCode });
      },
    );
  });
}

const UNAVAILABLE: HeadlessAgentAvailability = Object.freeze({ installed: false, signedIn: false, signInState: 'unknown' as const });

let cache: Partial<Record<HeadlessAgentId, HeadlessAgentAvailability>> = {};
let inFlight: Promise<void> | null = null;
let enhancedPathLoader: (() => string) | null = null;
let processProbeGate: (() => Promise<void>) | null = null;
let hasProbed = false;

/**
 * Hold process probes until the gate resolves. Agent readiness sets this to
 * "the first window has been shown", so `grok models` and `cursor-agent
 * status` never run on the startup path no matter who asks first.
 */
export function setHeadlessAgentProcessProbeGate(gate: (() => Promise<void>) | null): void {
  processProbeGate = gate;
}

/** True once a probe run has completed, so readers can tell "not yet" from "no". */
export function hasHeadlessAgentAvailabilityProbed(): boolean {
  return hasProbed;
}

/**
 * Injected from main-process startup rather than imported.
 *
 * A GUI-launched app has only `/usr/bin:/bin:/usr/sbin:/sbin` on PATH, which
 * misses every location either vendor installs to — so without the enhanced
 * PATH the probe reports "not installed" for a CLI that works fine in the
 * user's terminal. Injection (not a static `CLIManager` import) keeps this
 * module free of a cycle through the service layer.
 */
export function setHeadlessAgentEnhancedPathLoader(loader: (() => string) | null): void {
  enhancedPathLoader = loader;
}

/**
 * Cached answer for the synchronous enablement gate.
 *
 * Returns "unavailable" until the async probe has finished, so a provider
 * appears a beat after launch rather than blocking startup on two subprocess
 * spawns. `resolveProviderEnabled` is called on every model-list read, and it
 * cannot await.
 */
export function getCachedHeadlessAgentAvailability(agent: HeadlessAgentId): HeadlessAgentAvailability {
  return cache[agent] ?? UNAVAILABLE;
}

export function isHeadlessAgentAvailable(agent: string): boolean {
  if (!(agent in PROBE_SPECS)) return false;
  const availability = getCachedHeadlessAgentAvailability(agent as HeadlessAgentId);
  return availability.installed && availability.signedIn;
}

/**
 * Probe both agents and populate the cache. Safe to call repeatedly; concurrent
 * calls share one run.
 */
export function refreshHeadlessAgentAvailability(
  enhancedPathOverride?: string,
): Promise<void> {
  if (inFlight) return inFlight;

  const enhancedPath = enhancedPathOverride ?? safeLoadEnhancedPath();

  inFlight = (async () => {
    if (processProbeGate) await processProbeGate();
    const env = scrubProviderApiKeys({ ...process.env, ...(enhancedPath ? { PATH: enhancedPath } : {}) });
    const next: Partial<Record<HeadlessAgentId, HeadlessAgentAvailability>> = {};

    await Promise.all((Object.keys(PROBE_SPECS) as HeadlessAgentId[]).map(async (agent) => {
      const spec = PROBE_SPECS[agent];
      const executablePath = findExecutable(spec, enhancedPath || process.env.PATH);
      if (!executablePath) {
        next[agent] = decideAvailability(agent, {});
        return;
      }
      if (spec.kind === 'vendor-app') {
        next[agent] = decideAvailability(agent, { executablePath });
        return;
      }
      try {
        const probe = await runAuthProbe(executablePath, spec, env);
        next[agent] = decideAvailability(agent, { executablePath, ...probe });
      } catch {
        next[agent] = decideAvailability(agent, { executablePath, authFailed: true });
      }
    }));

    cache = next;
    hasProbed = true;
  })().finally(() => {
    inFlight = null;
  });

  return inFlight;
}

function safeLoadEnhancedPath(): string | undefined {
  try {
    return enhancedPathLoader?.() || undefined;
  } catch {
    return undefined;
  }
}

export function __resetHeadlessAgentAvailabilityForTests(
  seed?: Partial<Record<HeadlessAgentId, Omit<HeadlessAgentAvailability, 'signInState'> & { signInState?: HeadlessAgentAvailability['signInState'] }>>,
): void {
  cache = {};
  for (const [agent, value] of Object.entries(seed ?? {}) as Array<[HeadlessAgentId, NonNullable<typeof seed>[HeadlessAgentId]]>) {
    if (value) cache[agent] = { ...value, signInState: value.signInState ?? value.signedIn };
  }
  inFlight = null;
  enhancedPathLoader = null;
  processProbeGate = null;
  hasProbed = false;
}
