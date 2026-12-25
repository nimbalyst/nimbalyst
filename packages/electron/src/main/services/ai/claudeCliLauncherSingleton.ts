import { claimExternalSessionForLocalExecution } from '../externalSessions/ExternalSessionService';
/**
 * Production wiring for `ClaudeCliSessionLauncher` (NIM-806, Phase 1).
 *
 * `ClaudeCliSessionLauncher` is dependency-injected so it unit-tests without
 * electron/node-pty/a live MCP server. This module is the main-process glue: it
 * holds the same static-injected deps the CLI providers use (MCP ports, bearer
 * token, config loaders, shell env, enhanced PATH — wired from `index.ts`),
 * builds the real `McpConfigService`, and exposes `ensureClaudeCliSession` which
 * the IPC layer calls when a `claude-code-cli` session view mounts.
 *
 * It also bridges the CLI PID-state watcher to `SessionStateManager` so a
 * terminal-driven session still drives the running / idle / waiting indicator
 * (the SDK-only `MessageStreamingHandler` never sees CLI turns).
 */

import os from 'os';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { getSessionClaudeInstructions, type ClaudeInstructionPreference } from '@nimbalyst/runtime/ai/claudeInstructions';
import { readClaudeInstructionPreferences } from './claudeInstructionSettings';
import { existsSync, mkdirSync } from 'fs';
import { McpConfigService, getMcpConfigService } from '@nimbalyst/runtime/ai/server';
import { ClaudeCodeDeps } from '@nimbalyst/runtime/ai/server/providers/claudeCode/dependencyInjection';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { getTerminalSessionManager } from '../TerminalSessionManager';
import { getEnhancedPath, getShellEnvironment } from '../shellEnvironment';
import { ClaudeCliSessionLauncher } from './ClaudeCliSessionLauncher';
import { HooklessAgentFileWatcher } from './HooklessAgentFileWatcher';
import { resolveClaudeCliWorktreeCwd } from './resolveClaudeCliWorktreeCwd';
import { resolveClaudeCliEffort } from './claudeCliEffort';
import { resolveClaudeExecutablePath, isClaudeExecutableInstalled } from './claudeExecutableResolver';
import { resolveClaudeCliSupportsPluginDir } from './claudeCliPluginSupport';
import { getAgentWorkflowService } from '../AgentWorkflowService';
import { trackProviderStartFailed } from '../analytics/failureTelemetry';
import { resolveAttachmentStagingAllowDirectories } from '../attachments/attachmentStagingRoot';
import { resolveClaudePermissionHookScriptPath } from './claudeCliPermissionHookPath';
import { getPermissionService } from '../PermissionService';
import { startClaudeCliProxyObservation, fireClaudeCliTurnCompletion, recordClaudeCliTurnBoundary } from './claudeCliObservationSingleton';
import { flushNextClaudeCliQueuedPromptForSession } from './claudeCliQueueFlushSingleton';
import { maybeAutoNameClaudeCliSessionProduction } from './claudeCliSessionAutoNameSingleton';
import type { ClaudeTurnState } from './claudeCliPidState';
import { forgetClaudeCliSession, noteClaudeCliTurnState } from './claudeCliTurnTracker';

interface ClaudeCliLauncherConfig {
  // Internal MCP-server enablement (ports, kill-switches, loaders, auth token)
  // lives in the shared `mcpServerConfig` registry now; the launcher only owns
  // its provider-specific `mcpConfigLoader` (user/workspace .mcp.json filter).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  mcpConfigLoader: ((workspacePath?: string) => Promise<Record<string, any>>) | null;
}

const config: ClaudeCliLauncherConfig = {
  mcpConfigLoader: null,
};

/** Static setters, wired from `index.ts` alongside the CLI providers. */
export const ClaudeCliLauncherConfig = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setMcpConfigLoader: (loader: ((workspacePath?: string) => Promise<Record<string, any>>) | null) => { config.mcpConfigLoader = loader; },
};

/**
 * Read the user's "Custom Claude executable path" setting for this workspace
 * (#1296). Reuses the loader `AIService` already registers for the Agent SDK
 * path, so the CLI honors exactly the same merged value (project override with
 * worktree inheritance, else the global setting) with no second settings reader.
 * Returns undefined when unset, when we have no workspace to merge against, or
 * on any loader failure — the resolver then falls back to normal discovery.
 */
function loadCustomClaudeExecutablePath(workspacePath?: string): string | undefined {
  if (!workspacePath) return undefined;
  try {
    return ClaudeCodeDeps.customClaudeCodePathLoader?.(workspacePath) || undefined;
  } catch (err) {
    console.warn('[ClaudeCliLauncher] failed to read custom claude executable path:', err);
    return undefined;
  }
}

/**
 * Resolve the `claude` executable. An explicitly configured custom path wins
 * (#1296); otherwise we must run the same `claude` the user runs in their
 * terminal (the official ~/.claude/local install / login-shell PATH), never a
 * stale homebrew/npm global. See `claudeExecutableResolver.ts`.
 * node-pty spawns with the enhanced PATH so a bare `claude` resolves at exec
 * time; we still prefer an absolute hit so a thin GUI PATH still finds it.
 */
function resolveClaudeExecutable(workspacePath?: string): string {
  return resolveClaudeExecutablePath({
    customPath: loadCustomClaudeExecutablePath(workspacePath),
    homedir: os.homedir(),
    pathExists: existsSync,
    enhancedPath: getEnhancedPath(),
  });
}

/**
 * Whether the genuine `claude` CLI is installed anywhere we could spawn it
 * (NIM-852). The renderer checks this (via `claude-cli:is-installed`) to show an
 * install notice instead of spawning a bare `claude` that yields a cryptic
 * `command not found`. `ensureClaudeCliSession` also short-circuits on it.
 */
export function isClaudeCliInstalled(workspacePath?: string): boolean {
  return isClaudeExecutableInstalled({
    customPath: loadCustomClaudeExecutablePath(workspacePath),
    homedir: os.homedir(),
    pathExists: existsSync,
    enhancedPath: getEnhancedPath(),
  });
}

/**
 * Resolve (and create) the workspace's chat-attachments root and return it as the
 * `--add-dir` allow-list for the CLI. Mirrors `AttachmentService`'s storage
 * layout through the same staging resolver used by AttachmentService, so the
 * path matches where pasted images actually land.
 * Returns `undefined` on any failure so a directory-prep error never blocks the
 * CLI launch.
 */
/**
 * Whether a `claude-code-cli` session launched right now would be able to load
 * extension Claude-plugins — i.e. the resolved `claude` accepts `--plugin-dir`
 * (≥ 2.1.142). The slash-command picker uses this to hide namespaced plugin
 * commands when the CLI can't run them (NIM-845). Resolves the same executable
 * the launcher would spawn, so the picker matches actual launch behavior.
 */
export function claudeCliSessionSupportsPlugins(workspacePath?: string): boolean {
  return resolveClaudeCliSupportsPluginDir(resolveClaudeExecutable(workspacePath));
}

function prepareAttachmentsAllowDir(workspacePath: string): string[] | undefined {
  try {
    const attachmentDirectories = resolveAttachmentStagingAllowDirectories(workspacePath);
    // Synchronous mkdir: one-time, fast op during session spawn. Keeps the launch
    // path free of an extra async tick (the SDK/CLI launch-coalescing logic relies
    // on a tight pre-launch microtask shape).
    for (const attachmentsRoot of attachmentDirectories) {
      mkdirSync(attachmentsRoot, { recursive: true });
    }
    return attachmentDirectories;
  } catch (err) {
    console.warn('[ClaudeCliLauncher] failed to prepare chat-attachments --add-dir:', err);
    return undefined;
  }
}

/**
 * Combine the saved session effort with the default for the session's model.
 */
async function resolveClaudeCliEffortLevel(
  input: EnsureClaudeCliSessionInput,
  sessionEffort: unknown,
  sessionModel: string | null | undefined,
): Promise<string | undefined> {
  const { resolveEffortLevel } = await import('@nimbalyst/runtime/ai/server/effortLevels');
  const { getDefaultEffortLevelForModel } = await import('../../utils/store');
  const getDefaultEffortLevel = () => getDefaultEffortLevelForModel(sessionModel ?? input.model, 'claude-code-cli');
  return resolveClaudeCliEffort(
    { explicit: input.effortLevel, sessionId: input.sessionId },
    {
      getSessionEffortLevel: async () => sessionEffort,
      getDefaultEffortLevel,
      resolveEffortLevel,
      logWarn: (message, err) => console.warn(message, err),
    },
  );
}

function buildMcpConfigService(): McpConfigService {
  return getMcpConfigService({
    mcpConfigLoader: config.mcpConfigLoader,
    claudeSettingsEnvLoader: null,
    shellEnvironmentLoader: () => getShellEnvironment(),
  });
}

function buildLauncher(): ClaudeCliSessionLauncher {
  const mcpConfigService = buildMcpConfigService();
  return new ClaudeCliSessionLauncher({
    getMcpServersConfig: ({ sessionId, workspacePath }) =>
      mcpConfigService.getMcpServersConfig({ sessionId, workspacePath }),
    resolveClaudeExecutable,
    getEnhancedPath: () => getEnhancedPath(),
    terminalManager: getTerminalSessionManager(),
    // Phase 3 (B3): start the loopback SSE-tee proxy so the rich transcript
    // renders above the terminal. Best-effort — the launcher tolerates failure.
    startObservation: startClaudeCliProxyObservation,
    // Phase 4 (Direction A): register the PreToolUse permission hook so built-in
    // tool prompts route to a Nimbalyst widget. undefined → keep the native gate.
    permissionHookScriptPath: resolveClaudePermissionHookScriptPath(),
    // Phase 4: a workspace the user trusted "allow-all"/"bypass-all" skips the gate
    // via `--dangerously-skip-permissions` (and drops the hook). Same trust signal
    // the SDK path reads. `getPermissionMode` resolves worktree paths to the parent
    // project so trust is shared.
    getPermissionMode: (workspacePath: string) =>
      getPermissionService().getPermissionMode(workspacePath),
    // NIM-845: load extension Claude-plugins so namespaced slash commands
    // (`/feedback:bug-report`, …) resolve in CLI sessions. Mirror the SDK path's
    // loader EXACTLY (`getClaudeProviderPluginPaths`, the same loader wired at
    // index.ts → setExtensionPluginsLoader): plugins contributed by enabled
    // extensions AND the GENERATED extension-workflow plugins. The raw
    // `getClaudePluginPaths` omits the generated ones, so a supported-CLI user
    // would see generated namespaced commands in the picker that the launched CLI
    // couldn't resolve. #1465: it deliberately omits the user's own
    // `/plugin`-installed plugins — the CLI loads those itself, and passing them
    // as `--plugin-dir` added an unconfigured `@inline` duplicate of each. We map
    // to the bare directory paths the CLI's `--plugin-dir` expects. Gated by the
    // `--version` probe below so old CLIs that reject the flag silently skip it.
    loadPluginDirs: async (workspacePath: string) =>
      (await getAgentWorkflowService(workspacePath).getClaudeProviderPluginPaths()).map(
        (plugin) => plugin.path,
      ),
    cliSupportsPluginDir: (executable: string) => resolveClaudeCliSupportsPluginDir(executable),
  });
}

export interface EnsureClaudeCliSessionInput {
  sessionId: string;
  workspacePath: string;
  cwd?: string;
  /** Resolved CLI model value (`--model`). Omit to let the CLI default. */
  model?: string;
  resumeSessionId?: string;
  /**
   * Explicit effort level. Omit to resolve it from the session's own selection
   * falling back to the app default, the same way the Agent SDK path does.
   */
  effortLevel?: string;
  cols?: number;
  rows?: number;
}

export interface EnsureClaudeCliSessionResult {
  success: boolean;
  alreadyActive?: boolean;
  error?: string;
  /** NIM-852: the `claude` CLI isn't installed, so we never spawned. */
  claudeNotInstalled?: boolean;
}

const launchInFlight = new Map<string, { result: Promise<EnsureClaudeCliSessionResult>; ordinaryCallerJoined(): void }>();

/**
 * Dedicated hookless file watcher for the CLI path. The SDK path runs its own
 * instance from AIService during the streaming loop the CLI bypasses; sessions
 * are provider-exclusive, so a separate instance keyed by sessionId is safe and
 * avoids any coupling/refactor of the SDK watcher. Started on a turn's `running`
 * transition and stopped (delayed, to drain events) on `idle`, mirroring the SDK
 * lifecycle. This attributes Bash/shell + external on-disk edits that the
 * proxy's tool_use attribution can't see.
 */
const cliFileWatcher = new HooklessAgentFileWatcher();

/**
 * Idempotently ensure the genuine `claude` CLI is running for this session. If
 * the terminal is already live, returns `alreadyActive`. Otherwise marks the
 * session running, launches the CLI, and wires the PID-state watcher to
 * `SessionStateManager`.
 */
export async function ensureClaudeCliSession(
  input: EnsureClaudeCliSessionInput,
  signal?: AbortSignal,
): Promise<EnsureClaudeCliSessionResult> {
  await claimExternalSessionForLocalExecution(input.sessionId);
  signal?.throwIfAborted();
  const manager = getTerminalSessionManager();
  if (manager.isTerminalActive(input.sessionId)) {
    return { success: true, alreadyActive: true };
  }

  // NIM-852: don't spawn a bare `claude` when it isn't installed — that yields a
  // cryptic `command not found` and strands the session as "running". The
  // renderer shows an install notice; this is the defense-in-depth short-circuit.
  if (!isClaudeCliInstalled(input.workspacePath)) {
    trackProviderStartFailed('claude-code-cli', 'cli_not_installed', undefined);
    return {
      success: false,
      claudeNotInstalled: true,
      error: 'Claude Code CLI is not installed',
    };
  }

  const existingLaunch = launchInFlight.get(input.sessionId);
  if (existingLaunch) {
    if (!signal) existingLaunch.ordinaryCallerJoined();
    return existingLaunch.result;
  }

  const stateManager = getSessionStateManager();

  let firstIdleReportSignal = signal;
  const launchPromise = (async (): Promise<EnsureClaudeCliSessionResult> => {
    try {
      // Track the session so the PID watcher's updateActivity has in-memory state.
      await stateManager.startSession({
        sessionId: input.sessionId,
        workspacePath: input.workspacePath,
        initialStatus: 'running',
      });

      const launcher = buildLauncher();
      // Pre-authorize the workspace's chat-attachments root so pasted images
      // (stored OUTSIDE the workspace cwd) read without the native CLI permission
      // prompt. Best-effort: `--add-dir` rejects a non-existent path, so ensure the
      // root exists; on any failure, launch without it (the prompt reappears but
      // the CLI still works).
      const additionalDirectories = prepareAttachmentsAllowDir(input.workspacePath);

      // #933 / NIM-2001: a worktree session MUST spawn in its worktree so the
      // CLI's edits land on the worktree branch, not the parent's checked-out
      // branch. The interactive strip only knows the parent workspace path (it
      // passes it as `input.cwd`), so resolve the worktree authoritatively from
      // the session's `worktreeId` here — mirroring the SDK path
      // (MessageStreamingHandler `effectiveWorkspacePath`) and the queued CLI
      // path (AIService.dispatchQueuedPromptToClaudeCliSession). Falls back to
      // `input.cwd` for non-worktree sessions / stale records / lookup errors.
      // One read serves the worktree, effort and instructions. A failed read is
      // best-effort like before: the requested cwd, the default effort, and the
      // user's current instruction settings (the closest thing to the snapshot).
      let session: Awaited<ReturnType<typeof AISessionsRepository.get>> | null = null;
      let instructions: ClaudeInstructionPreference;
      try {
        session = await AISessionsRepository.get(input.sessionId);
        instructions = getSessionClaudeInstructions(session?.metadata, 'claude-code-cli');
      } catch (err) {
        console.warn('[ClaudeCliLauncher] session lookup failed; using the requested cwd and current instruction settings', err);
        instructions = readClaudeInstructionPreferences()['claude-code-cli'] ?? { enabled: true };
      }
      const resolvedCwd = await resolveClaudeCliWorktreeCwd(input.sessionId, input.cwd, {
        getSessionWorktreeId: async () => session?.worktreeId,
        getWorktreePath: async (worktreeId) => {
          const { createWorktreeStore } = await import('../WorktreeStore');
          const { getDatabase } = await import('../../database/initialize');
          const db = getDatabase();
          const worktree = db ? await createWorktreeStore(db).get(worktreeId) : null;
          return worktree?.path ?? null;
        },
        logWarn: (message, err) => console.warn(message, err),
      });

      // #844: the Agent SDK path forwards the selected effort as
      // CLAUDE_CODE_EFFORT_LEVEL; the CLI path never did, so the selector had no
      // effect here. Resolve the same way the SDK path does (session selection,
      // then app default). Best-effort: a failed lookup leaves the app default.
      const effortLevel = await resolveClaudeCliEffortLevel(input, session?.metadata?.effortLevel, session?.model);

      firstIdleReportSignal?.throwIfAborted();
      let turnStateVersion = 0;
      const recordsDelegationBoundary = !!session?.metadata?.projectAsk;
      await launcher.launch({
        sessionId: input.sessionId,
        workspacePath: input.workspacePath,
        cwd: resolvedCwd,
        model: input.model,
        resumeSessionId: input.resumeSessionId,
        instructions,
        effortLevel,
        cols: input.cols,
        rows: input.rows,
        additionalDirectories,
        onTurnState: (state: ClaudeTurnState) => {
          const version = ++turnStateVersion;
          const observedAt = Date.now();
          // First, so a flush this triggers sees the state it reacts to (#1744).
          if (state !== 'idle') noteClaudeCliTurnState(input.sessionId, state);
          // idle is the terminal turn boundary; running/waiting are mid-turn.
          // Root the file watcher at the spawn cwd (the worktree for worktree
          // sessions), where edits actually land.
          const watchRoot = resolvedCwd ?? input.workspacePath;
          if (state === 'idle') {
            const publishIdle = () => {
              // A newer running/waiting event wins while transcript writes finish.
              if (turnStateVersion !== version) return;
              noteClaudeCliTurnState(input.sessionId, state, recordsDelegationBoundary ? observedAt : undefined);
              void stateManager.updateActivity({ sessionId: input.sessionId, status: 'idle', isStreaming: false });
              // Delay the watcher stop so post-turn fs events still attribute.
              cliFileWatcher.scheduleStop(input.sessionId, 500);
              // PID idle is the authoritative whole-turn boundary (covers in-process
              // Task sub-agents), not an individual proxy message's end_turn.
              fireClaudeCliTurnCompletion(input.sessionId, input.workspacePath);
              void maybeAutoNameClaudeCliSessionProduction(input.sessionId);
              // Flush only after the previous turn's boundary is persisted.
              const reportSignal = firstIdleReportSignal;
              firstIdleReportSignal = undefined;
              void flushNextClaudeCliQueuedPromptForSession(input.sessionId, input.workspacePath, reportSignal);
            };
            if (recordsDelegationBoundary) {
              void recordClaudeCliTurnBoundary(input.sessionId)
                .catch(err => console.warn('[ClaudeCliLauncher] Failed to record idle boundary:', err))
                .then(publishIdle);
            } else publishIdle();
          } else if (state === 'running') {
            void stateManager.updateActivity({ sessionId: input.sessionId, status: 'running', isStreaming: true });
            // Idempotent; cancels any pending scheduled-stop from a prior turn.
            void cliFileWatcher
              .ensureForSession(input.sessionId, watchRoot)
              .catch((err) => console.warn('[ClaudeCliLauncher] file watcher start failed:', err));
          } else if (state === 'waiting_for_input') {
            void stateManager.updateActivity({ sessionId: input.sessionId, status: 'waiting_for_input', isStreaming: false });
          }
        },
        onExit: (exitCode) => {
          ++turnStateVersion;
          forgetClaudeCliSession(input.sessionId);
          console.log(`[ClaudeCliLauncher] Claude CLI exited for ${input.sessionId} with code ${exitCode}; ending AI session state`);
          void cliFileWatcher.stopForSession(input.sessionId).catch(() => {});
          const end = () => { void stateManager.endSession(input.sessionId).catch(err => console.warn('[ClaudeCliLauncher] Failed to end session after CLI exit:', err)); };
          if (recordsDelegationBoundary) {
            void recordClaudeCliTurnBoundary(input.sessionId)
              .catch(err => console.warn('[ClaudeCliLauncher] Failed to record exit boundary:', err))
              .then(end);
          } else end();
        },
      });

      return { success: true };
    } catch (error) {
      console.error('[ClaudeCliLauncher] Failed to ensure session:', error);
      if (!firstIdleReportSignal?.aborted) trackProviderStartFailed('claude-code-cli', 'cli_launch', error);
      // Roll the session back out of "running" so the UI doesn't spin forever.
      void stateManager.endSession(input.sessionId).catch(() => {});
      return { success: false, error: String(error) };
    } finally {
      launchInFlight.delete(input.sessionId);
    }
  })();

  launchInFlight.set(input.sessionId, {
    result: launchPromise,
    ordinaryCallerJoined: () => { firstIdleReportSignal = undefined; },
  });
  return launchPromise;
}
