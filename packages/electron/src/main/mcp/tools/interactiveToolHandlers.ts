import { randomUUID } from 'node:crypto';
import Store from '../../utils/privateSettingsStore';
export { handleAskUserQuestion } from './askUserQuestionHandler';
import { BrowserWindow, ipcMain } from "electron";
import { AgentMessagesRepository } from "@nimbalyst/runtime/storage/repositories/AgentMessagesRepository";
import { AISessionsRepository } from "@nimbalyst/runtime/storage/repositories/AISessionsRepository";
import { TranscriptMigrationRepository } from "@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository";
import { STRUCTURED_INPUT_FIELD_TYPES } from "@nimbalyst/collab-protocol";
import { getSessionStateManager } from "@nimbalyst/runtime/ai/server/SessionStateManager";
import { notificationService } from "../../services/NotificationService";
import { findWindowIdForWorkspacePath } from "../mcpWorkspaceResolver";
import { setSessionPendingPrompt } from "../../services/ai/pendingPromptPersistence";
import { getGitSubprocessEnv } from "../../services/gitEnv";
import {
  extractToolUseIdFromMcpRequest,
  resolveRequestUserInputPromptTargets,
  resolveToolUseIdFromMcpRequest,
} from "./codexToolCallResolver";
import {
  isClaudeCliSession,
  persistInteractivePromptToolUse,
  persistInteractivePromptToolResult,
} from "./interactivePromptTranscript";
import { applyInteractivePromptSettleTurnState } from "./interactivePromptSettleState";
import {
  resolveClaudeCliToolPermission,
  normalizeToolPermissionAnswer,
  type ToolPermissionAnswer,
} from "../../services/ai/claudeCliToolPermission";
import {
  isPatternApproved,
  markPatternApproved,
} from "../../services/ai/claudeCliPermissionCache";
import { broadcastMessageLogged } from "../../services/ai/claudeCliUserPromptLog";
import { ClaudeSettingsManager } from "../../services/ClaudeSettingsManager";
import { getPermissionService } from "../../services/PermissionService";
import { SessionCommitService } from "../../services/SessionCommitService";
import { resolveGitCommitProposalTarget } from "../../services/gitCommitProposalTarget";
import { isGitLockFailure, noCommitNote, readProposalOutcome } from "../../services/commitOutcomeCheck";
import { COMMIT_TARGET_VERSION } from "../../services/ai/proposalCommitTarget";
import { cancelCommitProposalOnce, commitProposalIdentity, runCommitProposalOnce } from "../../services/ai/CommitProposalExecution";
import { beginCommitProposalCall, registerWaitingCommitProposal } from "@nimbalyst/runtime/ai/server/commitProposalInFlight";
import { findGitCommitProposalResponse, findToolPermissionResponse } from "./promptResponsePoll";
import { findFreshInteractiveResponse } from "./interactiveResponsePolling";
import { isInteractivePromptClosed } from "../../services/ai/questionTerminalResultLookup";
import {
  clearPendingInteractiveWaiter,
  countPendingInteractiveWaiters,
  getKnownInteractivePromptIds,
  getRequestUserInputFallbackResponseChannel,
  getRequestUserInputResponseChannel,
  notePendingInteractiveWaiter,
  noteAnsweredForm,
  shouldSettleFromSessionFallback,
} from "./interactivePromptFallback";
import {
  clearLiveInteractivePrompt,
  hasLiveInteractivePrompt,
  noteLiveInteractivePrompt,
  registerLiveQuestion,
} from "./interactivePromptLiveness";
import {
  attachInteractivePromptCall,
  type InteractivePromptCallExtra,
} from "./interactivePromptKeepalive";
import {
  settleReasonFromResponse,
  shouldTerminalizePrompt,
  type InteractivePromptSettleReason,
} from "./interactivePromptAbandonment";

/**
 * A tool that only asks the user something and returns their answer changes no
 * state, so it is read-only in the MCP sense. Declaring that is not cosmetic:
 * Codex CLI gates MCP tool calls on `readOnlyHint` by default, and a tool
 * without it is treated as a write that needs approval. Nimbalyst runs Codex
 * with `approval_policy: 'never'` in every mode except Agent-verified bypass
 * (see codexPermissionProfile.ts), so such a call fails outright with
 * "MCP tool call requires approval, but approval policy is never" -- the user
 * sees the question card render but the call never reaches this process, so
 * nothing can answer it. See #1553.
 */
const ASKS_USER_ONLY = { readOnlyHint: true } as const;

export function getInteractiveToolSchemas(sessionId: string | undefined) {
  if (!sessionId) return [];

  return [
    requestUserInputSchema(),
    {
      name: "AskUserQuestion",
      annotations: ASKS_USER_ONLY,
      description:
        "Prompt the user with one or more multiple-choice questions and wait for their response. Use for explicit confirmation or disambiguation.",
      inputSchema: {
        type: "object",
        properties: {
          questions: {
            type: "array",
            minItems: 1,
            description:
              "Questions to ask; each should offer 2-3 options.",
            items: {
              type: "object",
              properties: {
                header: {
                  type: "string",
                  description:
                    "Short label shown above the question (12 chars or fewer)",
                },
                question: {
                  type: "string",
                  description: "The question to show the user",
                },
                options: {
                  type: "array",
                  minItems: 2,
                  items: {
                    type: "object",
                    properties: {
                      label: {
                        type: "string",
                        description: "User-facing option label",
                      },
                      description: {
                        type: "string",
                        description: "Short sentence describing this option",
                      },
                    },
                    required: ["label", "description"],
                  },
                },
                multiSelect: {
                  type: "boolean",
                  description:
                    "Whether multiple options can be selected for this question",
                },
              },
              required: ["header", "question", "options"],
            },
          },
        },
        required: ["questions"],
      },
    },
    {
      name: "developer_git_commit_proposal",
      description: `Propose files and commit message for a git commit; the user reviews and adjusts the proposal in an interactive widget before committing.

IMPORTANT: First call get_session_edited_files, cross-reference with git status, and include ALL session-edited files that have uncommitted changes — do not cherry-pick a subset.

A directory path stages every modified, deleted and untracked non-ignored file under it, like \`git add <dir>\`. The user sees the expanded list. When the user reviews by hand, files under the directory edited only by other sessions arrive unchecked; with auto-commit on, every expanded file is committed. Use excludePaths to leave out specific files or subfolders. An ignored directory, a directory with no changes, a nested repository, or more than 2000 files is rejected.

Relative paths target the session's checkout (its worktree when linked). Absolute paths may also target attached repositories. Files outside these roots are rejected. If the work lives in another worktree of the session's repository (listed by \`git worktree list\`), pass that worktree's absolute path as workingDirectory; all files must be in it.

ONE REPOSITORY PER CALL. A commit cannot span repositories. If the files you are committing live in more than one repository (a workspace can have attached folders that are their own checkouts), call this tool once per repository — each call with only that repository's files and a commit message describing that repository's change. A call whose files span repositories is rejected.

Commit message: type prefix (feat:/fix:/refactor:/docs:/test:/chore:), title states the user-visible outcome, focus on impact and why (not technique), lines under 72 chars, no emojis, dash bullets only for multiple distinct changes. If the commit resolves an issue or tracker item, include its canonical closing reference (e.g. Fixes #123, Closes ABC-123), or a neutral reference line if the closing syntax is unclear.`,
      inputSchema: {
        type: "object",
        properties: {
          filesToStage: {
            type: "array",
            items: {
              oneOf: [
                { type: "string" },
                {
                  type: "object",
                  properties: {
                    path: {
                      type: "string",
                      description:
                        "File path, either relative to the session checkout (its worktree when linked) or absolute. Files in an attached folder are supplied to you as absolute paths; pass them back unchanged.",
                    },
                    status: {
                      type: "string",
                      enum: ["added", "modified", "deleted"],
                      description: "Git status of the file",
                    },
                  },
                  required: ["path", "status"],
                },
              ],
            },
            description:
              "Array of file or directory paths (strings) or file objects with path and status (added/modified/deleted). A directory expands to the changed, non-ignored files under it.",
          },
          excludePaths: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional. Literal files or directory prefixes (relative to the session checkout, or absolute) to leave out after directories are expanded. No globs.",
          },
          commitMessage: {
            type: "string",
            description:
              "Proposed commit message following the guidelines above",
          },
          reasoning: {
            type: "string",
            description:
              "Explanation of why these files were selected and why this commit message is appropriate",
          },
          workingDirectory: {
            type: "string",
            description:
              "Optional. Absolute path of another worktree of this session's repository (as listed by `git worktree list`) to commit into. Omit to commit in the session checkout.",
          },
        },
        required: ["filesToStage", "commitMessage", "reasoning"],
      },
    },
  ];
}

type McpToolResult = {
  content: Array<{ type: string; text: string }>;
  isError: boolean;
};

/** IPC channel the renderer's ToolPermission answer is routed onto (per request). */
export function getToolPermissionResponseChannel(
  sessionId: string | undefined,
  requestId: string,
): string {
  return `tool-permission-response:${sessionId || "unknown"}:${requestId}`;
}

/**
 * Block until the ToolPermission widget answer arrives over IPC (desktop fast
 * path). A long max-wait fails CLOSED (deny) so a forgotten prompt can't wedge
 * the CLI forever. Mobile responses arrive by sync and are persisted as
 * permission_response rows, so poll the DB as the durable fallback.
 */
function waitForToolPermissionAnswer(
  sessionId: string,
  requestId: string,
  signal?: InteractivePromptCallExtra['signal'],
): Promise<ToolPermissionAnswer> {
  const channel = getToolPermissionResponseChannel(sessionId, requestId);
  console.log(
    `[MCP Server] ToolPermission waiting for response: requestId=${requestId}, sessionId=${sessionId}`,
  );
  return new Promise<ToolPermissionAnswer>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let detachCall: (() => void) | null = null;

    const settle = (answer: ToolPermissionAnswer, source: string) => {
      if (settled) return;
      settled = true;
      detachCall?.();
      if (timer) clearTimeout(timer);
      if (pollTimer) clearInterval(pollTimer);
      ipcMain.removeListener(channel, onResponse);
      console.log(
        `[MCP Server] ToolPermission settled via ${source}: requestId=${requestId}, decision=${answer.decision}`,
      );
      resolve(answer);
    };

    const onResponse = (_event: unknown, payload: any) => {
      settle(normalizeToolPermissionAnswer(payload), "ipc");
    };

    ipcMain.once(channel, onResponse);

    // NIM-2607: when the CLI that asked for this permission goes away, the
    // request socket closes. Settle the waiter fail-closed rather than leaving
    // an approval surface up whose "Allow" would answer nobody.
    detachCall = attachInteractivePromptCall({
      request: undefined,
      extra: { signal },
      toolName: 'ToolPermission',
      onAbort: () =>
        settle(
          { decision: 'deny', scope: 'once', cancelled: true, unansweredReason: 'client-abort' },
          'client-abort',
        ),
    });

    const POLL_INTERVAL = 1000;
    pollTimer = setInterval(async () => {
      if (settled) return;
      try {
        const answer = await findToolPermissionResponse(sessionId, requestId);
        if (answer) settle(answer, "db-poll");
      } catch {
        // Database fallback is best-effort; the timeout still fail-closes.
      }
    }, POLL_INTERVAL);

    const MAX_WAIT = 10 * 60 * 1000;
    timer = setTimeout(() => {
      console.warn(
        `[MCP Server] ToolPermission timed out (deny): requestId=${requestId}`,
      );
      settle(
        { decision: "deny", scope: "once", cancelled: true, unansweredReason: "timeout" },
        "timeout",
      );
    }, MAX_WAIT);
  });
}

/**
 * NIM-806 Phase 4 (Direction A): render a Nimbalyst ToolPermission widget for a
 * genuine claude-code-cli tool that needs approval, and return the decision.
 *
 * The CLI reaches this via its `PreToolUse` permission hook → Nimbalyst's local
 * `/permission` endpoint (httpServer) → here. (We originally targeted
 * `--permission-prompt-tool`, but that flag is silently ignored by the
 * interactive CLI; the PreToolUse hook is the mechanism that works interactively.)
 *
 * We render the real ToolPermission widget inline (synthetic
 * `nimbalyst_tool_use`/`tool_result` rows — the external CLI never writes to
 * ai_agent_messages) and return `{behavior:'allow'|'deny'}` in the MCP-result
 * shape; the endpoint maps that to the hook's permissionDecision. All Electron/IPC
 * I/O is supplied here; the decision logic lives in the pure, unit-tested
 * `resolveClaudeCliToolPermission`.
 */
export async function handleToolPermission(
  args: any,
  sessionId: string | undefined,
  workspacePath: string | undefined,
  _request: any,
  extra?: InteractivePromptCallExtra,
): Promise<McpToolResult> {
  if (!sessionId) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ behavior: "deny", message: "No session for permission request" }),
        },
      ],
      isError: false,
    };
  }

  const isCliSession = await isClaudeCliSession(sessionId);

  let sessionTitle = "AI Session";
  try {
    const session = await AISessionsRepository.get(sessionId);
    if (session?.title) sessionTitle = session.title;
  } catch {
    // default title
  }

  return resolveClaudeCliToolPermission(
    { args, sessionId, workspacePath },
    {
      isPatternApproved,
      markPatternApproved,
      // Workspace mode (allow-all / bypass-all) auto-approves without a widget,
      // mirroring the SDK path — the hook bypasses the CLI's own mode handling.
      getPermissionMode: (wp) => (wp ? getPermissionService().getPermissionMode(wp) : null),
      // Honor patterns saved via "Always" (and explicit denies) across sessions.
      getAllowDenyLists: async (wp) => {
        if (!wp) return { allow: [], deny: [] };
        try {
          const eff = await ClaudeSettingsManager.getInstance().getEffectiveSettings(wp);
          return { allow: eff.permissions.allow ?? [], deny: eff.permissions.deny ?? [] };
        } catch {
          return { allow: [], deny: [] };
        }
      },
      makeRequestId: () =>
        `tool-perm-${sessionId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      persistToolUse: async ({ sessionId: sid, toolUseId, input }) => {
        await persistInteractivePromptToolUse({
          sessionId: sid,
          toolUseId,
          toolName: "ToolPermission",
          input,
        });
        // The permission-prompt call is the CLI's own mechanism — it is NOT in
        // the model's streamed tool_use, so the proxy never broadcasts a reload
        // for it. Broadcast ourselves so the widget renders promptly.
        broadcastMessageLogged(sid, workspacePath ?? "");
      },
      persistToolResult: async ({ sessionId: sid, toolUseId, result, isError }) => {
        await persistInteractivePromptToolResult({ sessionId: sid, toolUseId, result, isError });
        broadcastMessageLogged(sid, workspacePath ?? "");
      },
      waitForAnswer: ({ sessionId: sid, requestId }) =>
        waitForToolPermissionAnswer(sid, requestId, extra?.signal),
      setWaitingStatus: (sid) => {
        getSessionStateManager()
          .updateActivity({ sessionId: sid, status: "waiting_for_input" })
          .catch((err) => {
            console.error("[MCP Server] Failed to set waiting_for_input for tool permission:", err);
          });
      },
      applySettle: (sid) => {
        void applyInteractivePromptSettleTurnState({
          sessionId: sid,
          isCliSession,
          stateManager: getSessionStateManager(),
        }).catch(() => {});
        // Symmetric with notifyBlocked below.
        void setSessionPendingPrompt(sid, false);
      },
      savePattern: async (wp, pattern) => {
        await ClaudeSettingsManager.getInstance().addAllowedTool(wp, pattern);
      },
      notifyBlocked: ({ sessionId: sid, workspacePath: wp }) => {
        notificationService.showBlockedNotification(sid, sessionTitle, "permission", wp ?? "");
        // A permission prompt blocks the session exactly like a question does.
        // This previously only told the tray, so the sidebar and mobile showed a
        // CLI session waiting on a permission as merely running -- the mirror of
        // the AskUserQuestion gap. Persisting also notifies the tray.
        void setSessionPendingPrompt(sid, true);
      },
      log: (m) => console.log(`[MCP Server] ${m}`),
    },
  );
}

/**
 * #1986: the commit result names the files git committed, read from each
 * commit by hash. The proposal or widget list can repeat a file or include
 * ignored and unchanged files, so its length is not the committed count.
 * When git cannot be read the result says the list is unavailable rather
 * than reporting the proposed count as if it were the committed one.
 *
 * Returns the text that follows "committed" in the result sentence.
 */
async function describeCommittedFiles(
  commits: ReadonlyArray<{ repoPath: string; commitHash?: string; success?: boolean }>,
): Promise<string> {
  const unavailable = (reason: string) => `; the list of committed files is unavailable (${reason})`;
  const landed = commits.filter(commit => commit.commitHash && commit.success !== false);
  if (landed.length === 0) return unavailable("no commit hash to read");
  try {
    const { listCommittedFiles } = await import("../../services/gitCommittedFiles");
    const lists = await Promise.all(landed.map(async commit => {
      const files = await listCommittedFiles(commit.repoPath, commit.commitHash!, getGitSubprocessEnv());
      // Several repos: repo-relative paths alone would be ambiguous.
      return landed.length > 1 ? files.map(file => `${commit.repoPath.replace(/[\\/]+$/, "")}/${file}`) : files;
    }));
    const files = lists.flat();
    if (files.length === 0) return " 0 file(s)";
    const MAX_LISTED = 50;
    const more = files.length > MAX_LISTED ? `, and ${files.length - MAX_LISTED} more` : "";
    return ` ${files.length} file(s): ${files.slice(0, MAX_LISTED).join(", ")}${more}`;
  } catch (error) {
    console.warn("[MCP Server] Could not list the files in the commit:", error);
    return unavailable(`git could not list them: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Record an approved commit against the session's tracker items.
 *
 * A commit the user approved is their sign-off on the work, so when its message
 * closes linked items ("Fixes NIM-123") the session is complete too. Agents are
 * barred from writing `done` or `complete` themselves; this is the one path that
 * has a human's approval behind it, so it writes both rather than leaving
 * finished work parked in `in-review` / `validating` forever.
 *
 * Fire-and-forget: a linking failure must not fail the commit that succeeded.
 */
async function linkCommitToTrackerItems(
  commitHash: string,
  commitMessage: string,
  sessionId: string,
  workspacePath: string
): Promise<void> {
  try {
    const { commitTrackerLinker } = await import(
      "../../services/CommitTrackerLinker"
    );
    const { closedItemIds } = await commitTrackerLinker.linkBySession(
      commitHash,
      commitMessage,
      sessionId,
      workspacePath
    );
    if (closedItemIds.length === 0) return;

    const { SessionNamingService } = await import(
      "../../services/SessionNamingService"
    );
    await SessionNamingService.getInstance().applySessionMetadata(sessionId, {
      phase: "complete",
    });
    console.log(
      `[MCP Server] Commit ${commitHash.slice(0, 7)} closed ${closedItemIds.length} tracker item(s); session marked complete`
    );
  } catch (err) {
    console.error("[MCP Server] Commit-tracker linking failed:", err);
  }
}

export async function handleGitCommitProposal(
  args: any,
  sessionId: string | undefined,
  workspacePath: string | undefined,
  request: any,
  extra?: InteractivePromptCallExtra,
): Promise<McpToolResult> {
  // Runs on every exit, including the manual path's late settle and a throw:
  // a leaked in-flight mark would hold the session's interrupts forever (#1682).
  const cleanups: Array<() => void> = [];
  try {
    return await runGitCommitProposal(args, sessionId, workspacePath, request, extra, cleanups);
  } finally {
    for (const cleanup of cleanups) cleanup();
  }
}

async function runGitCommitProposal(
  args: any,
  sessionId: string | undefined,
  workspacePath: string | undefined,
  request: any,
  extra: InteractivePromptCallExtra | undefined,
  cleanups: Array<() => void>,
): Promise<McpToolResult> {
  type FileToStage =
    | string
    | { path: string; status: "added" | "modified" | "deleted" };

  const rawProposalArgs = args as
    | {
        filesToStage?: FileToStage[] | string;
        commitMessage?: string;
        reasoning?: string;
        workingDirectory?: unknown;
        excludePaths?: unknown;
      }
    | undefined;

  // The model sometimes sends filesToStage as a JSON-encoded string instead of an array
  let parsedFilesToStage = rawProposalArgs?.filesToStage;
  if (typeof parsedFilesToStage === "string") {
    console.warn(
      "[MCP Server] developer_git_commit_proposal: filesToStage received as string instead of array, parsing JSON"
    );
    try {
      parsedFilesToStage = JSON.parse(parsedFilesToStage);
    } catch (e) {
      console.error(
        "[MCP Server] developer_git_commit_proposal: Failed to parse filesToStage string as JSON:",
        e
      );
      parsedFilesToStage = undefined;
    }
  }
  if (parsedFilesToStage && !Array.isArray(parsedFilesToStage)) {
    console.error(
      "[MCP Server] developer_git_commit_proposal: filesToStage is not an array after parsing, got:",
      typeof parsedFilesToStage
    );
    parsedFilesToStage = undefined;
  }
  const proposalArgs = rawProposalArgs
    ? {
        ...rawProposalArgs,
        filesToStage: Array.isArray(parsedFilesToStage)
          ? parsedFilesToStage
          : undefined,
      }
    : undefined;

  if (!proposalArgs?.filesToStage || !proposalArgs?.commitMessage) {
    return {
      content: [{ type: "text", text: "Error: filesToStage and commitMessage are required" }],
      isError: true,
    };
  }

  if (!workspacePath) {
    return {
      content: [{ type: "text", text: "Error: workspacePath is required for git commit proposal" }],
      isError: true,
    };
  }

  let target: Awaited<ReturnType<typeof resolveGitCommitProposalTarget>>;
  try {
    target = await resolveGitCommitProposalTarget(
      sessionId,
      workspacePath,
      proposalArgs.filesToStage.map(file => typeof file === "string" ? file : file.path),
      proposalArgs.workingDirectory,
      ...(proposalArgs.excludePaths === undefined ? [] : [{ excludePaths: proposalArgs.excludePaths }]),
    );
    // Persist absolute paths so consumers of the durable proposal do not
    // reinterpret relative files against the parent MCP configuration root.
    proposalArgs.filesToStage = target.fileDetails
      ? proposalFilesFromExpansion(proposalArgs.filesToStage, target)
      : proposalArgs.filesToStage.map((file, index) =>
          typeof file === "string" ? target.files[index] : { ...file, path: target.files[index] }
        );
  } catch (error) {
    return {
      content: [{ type: "text", text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
      isError: true,
    };
  }
  const proposalRepoPath = target.repoPath;

  // Find the target window (resolves worktree paths to parent project)
  const commitWindowId = await findWindowIdForWorkspacePath(workspacePath);
  if (!commitWindowId) {
    return {
      content: [{ type: "text", text: `Error: No window found for workspace: ${workspacePath}` }],
      isError: true,
    };
  }

  const commitWindow = BrowserWindow.fromId(commitWindowId);
  if (!commitWindow || commitWindow.isDestroyed()) {
    return {
      content: [{ type: "text", text: "Error: Window no longer exists" }],
      isError: true,
    };
  }

  // Use provider tool-call ID as the proposal ID when available
  const toolUseId = await resolveToolUseIdFromMcpRequest(
    request,
    sessionId,
    "developer_git_commit_proposal",
  );
  const proposalId =
    toolUseId ||
    `git-commit-proposal-${Date.now()}-${Math.random()
      .toString(36)
      .substring(7)}`;

  const targetSessionId = sessionId || "unknown";
  // #1682: meta-agent and teammate interrupts wait while this is set. The
  // user's own send-now first closes the proposal if it is still waiting on
  // them (NIM-7642, below), so it waits only for a commit they confirmed.
  cleanups.push(beginCommitProposalCall(targetSessionId));

  // Decide before publishing: voice must never request approval for an automatic commit.
  let isAutoCommit = false;
  try {
    const aiSettingsStore = new Store({ name: "ai-settings" });
    isAutoCommit = aiSettingsStore.get("autoCommitEnabled", false) as boolean;
  } catch {
    // If we can't read settings, fall through to manual mode
  }
  // #1968: the auto-commit setting is the only thing that decides this. A
  // validated sibling worktree target (#1756) and files another session also
  // edited (#1955) used to force manual approval, which stopped every commit
  // for agents that work in their own worktrees. Do not add a pause here.
  const otherSessionFileCount = target.fileDetails?.filter(file => file.otherSession).length ?? 0;
  if (target.expansion) {
    console.log(`[MCP Server] Commit proposal ${proposalId} expanded ${JSON.stringify(target.expansion.expandedFrom)} to ${target.files.length} file(s); ${otherSessionFileCount} flagged as another session's.`);
  }
  const expansionRecord = target.expansion
    ? {
        requestedPaths: target.expansion.requestedPaths,
        excludePaths: target.expansion.excludePaths,
        expandedFrom: target.expansion.expandedFrom,
      }
    : {};
  const expansionNote = expansionResultNote(target);

  // Persist the proposal to database for durability
  try {
    const now = new Date();

    // Synthesize a nimbalyst_tool_use row so the transcript parser can produce
    // a tool_call_started canonical event for the widget before the SDK's
    // own assistant chunk (which carries the same tool_use block) clears
    // the AgentMessageWriteQueue. The queue holds non-blocking chunk writes
    // for up to 200ms of idle, and once the SDK pauses here waiting for the
    // user response no further chunks arrive to drive a flush -- so without
    // this synthetic write the widget would not appear until the next
    // explicit `flushPendingWrites()` (turn end, abort, etc.).
    //
    // Same shape AskUserQuestion uses. Keyed by the SDK's toolUseId; the
    // parser's existing cross-batch dedup (findByProviderToolCallId) keeps
    // the later SDK chunk from creating a duplicate canonical event.
    if (toolUseId) {
      try {
        await AgentMessagesRepository.create({
          sessionId: targetSessionId,
          source: "claude-code",
          direction: "output",
          content: JSON.stringify({
            type: "nimbalyst_tool_use",
            id: toolUseId,
            name: "developer_git_commit_proposal",
            input: {
              filesToStage: proposalArgs.filesToStage,
              commitMessage: proposalArgs.commitMessage,
              reasoning: proposalArgs.reasoning,
              // Resolved here, not sent by the model. The widget reads the tool
              // input, so this is the only place it can reach it.
              repoPath: proposalRepoPath,
              targetWorktree: target.worktree,
              // #1890: the host's decision, so the widget never shows the
              // auto-commit spinner for a proposal waiting on the user.
              autoApproved: isAutoCommit,
              // #1955: what the agent asked for and how it expanded, so a reload renders the same widget.
              ...expansionRecord,
            },
          }),
          hidden: false,
          createdAt: now,
        });
      } catch (err) {
        console.warn(
          "[MCP Server] Failed to persist synthetic developer_git_commit_proposal tool_use:",
          err
        );
      }
    }

    await AgentMessagesRepository.create({
      sessionId: targetSessionId,
      source: "mcp",
      direction: "output",
      content: JSON.stringify({
        type: "git_commit_proposal",
        autoApproved: isAutoCommit,
        proposalId,
        toolUseId,
        filesToStage: proposalArgs.filesToStage,
        commitMessage: proposalArgs.commitMessage,
        reasoning: proposalArgs.reasoning,
        workspacePath: target.workspacePath,
        // The repo this proposal commits into, resolved from the files. The
        // widget names it and renders paths relative to it -- an attached
        // folder's absolute path would otherwise render as a tree from `/`.
        repoPath: proposalRepoPath,
        // #1756: set only for an explicit sibling worktree; the widget names its branch and path.
        targetWorktree: target.worktree,
        // workspacePath above is the validated session checkout; git:commit refuses records without this.
        commitTargetVersion: COMMIT_TARGET_VERSION,
        ...expansionRecord,
        timestamp: now.getTime(),
        status: "pending",
      }),
      hidden: false,
      createdAt: now,
    });
    // #1890: the agent is blocked on this call, so no stream chunk or turn end
    // will run the transcript step; the widget would never see the rows above.
    if (TranscriptMigrationRepository.hasService()) {
      try {
        const session = await AISessionsRepository.get(targetSessionId);
        await TranscriptMigrationRepository.getService().processNewMessages(
          targetSessionId,
          session?.provider ?? "claude-code"
        );
      } catch (err) {
        console.warn("[MCP Server] processNewMessages after commit proposal failed:", err);
      }
    }
    if (commitWindow) {
      // Include the approval decision and proposal data so voice needs no settings/DB round-trip.
      commitWindow.webContents.send("ai:gitCommitProposal", {
        autoApproved: isAutoCommit,
        sessionId: targetSessionId,
        proposalId,
        commitMessage: proposalArgs.commitMessage,
        filesToStage: proposalArgs.filesToStage,
        workspacePath: target.workspacePath,
        targetWorktree: target.worktree,
      });
    } else {
      console.warn("[MCP Server] No commitWindow found to send IPC event");
    }

    // An automatic commit is running work, not a request for user input.
    if (!isAutoCommit) void setSessionPendingPrompt(targetSessionId, true);
  } catch (error) {
    console.error("[MCP Server] Failed to persist git commit proposal:", error);
    // Continue anyway - worst case is no durability
  }

  if (isAutoCommit) {
    console.log(
      `[MCP Server] Auto-commit enabled, executing commit directly for proposal: ${proposalId}`
    );

    const getFilePath = (f: FileToStage) =>
      typeof f === "string" ? f : f.path;
    const filePaths = proposalArgs.filesToStage!.map(getFilePath);
    const commitMessage = proposalArgs.commitMessage!;

    const {
      createGitCommitProposalResponse,
      executeGitCommitAcrossRepos,
    } = await import("../../services/GitCommitService");

    // #1682: heartbeat like the manual path, and honor a real Stop: an abort
    // before the commit holds the repo lock means no commit at all.
    const abortCommit = new AbortController();
    cleanups.push(attachInteractivePromptCall({
      request,
      extra,
      toolName: 'developer_git_commit_proposal',
      onAbort: () => {
        console.warn(`[MCP Server] Auto-commit call aborted by the client for proposal: ${proposalId}`);
        abortCommit.abort();
      },
    }));

    let commitResult: {
      success: boolean;
      commitHash?: string;
      commitDate?: string;
      error?: string;
    };
    // #1682: run through the proposal's execution record, so its outcome is
    // this proposal's own and never a look-alike commit.
    commitResult = await runCommitProposalOnce(
      targetSessionId,
      proposalId,
      commitProposalIdentity(target.workspacePath, commitMessage, filePaths, undefined, target.repoPath),
      () => executeGitCommitAcrossRepos(
        target.workspacePath,
        commitMessage,
        filePaths,
        { logContext: "[git:auto-commit]", env: getGitSubprocessEnv(), repoPath: target.repoPath, signal: abortCommit.signal }
      ),
    );

    let outcomeNote = "";
    if (!commitResult.success) {
      const outcome = await readProposalOutcome(targetSessionId, proposalId);
      if (outcome.kind === "committed") {
        commitResult = { success: true, commitHash: outcome.commitHash, commitDate: outcome.commitDate };
      } else {
        outcomeNote = `\n${noCommitNote(outcome, { retryable: isGitLockFailure(commitResult.error) })}`;
      }
    }

    const response = createGitCommitProposalResponse(
      commitResult,
      filePaths,
      commitMessage
    );

    // Persist the response to DB
    const { database } = await import(
      "../../database/PGLiteDatabaseWorker"
    );
    const timestamp = Date.now();
    const responseContent = {
      type: "git_commit_proposal_response",
      proposalId,
      ...response,
      respondedAt: timestamp,
      respondedBy: "auto_commit",
    };
    await database.query(
      `INSERT INTO ai_agent_messages (session_id, source, direction, content, created_at, hidden)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        targetSessionId,
        "nimbalyst",
        "output",
        JSON.stringify(responseContent),
        new Date(timestamp),
        false,
      ]
    );

    // Notify renderer to clear the pending interactive prompt indicator
    if (commitWindow && !commitWindow.isDestroyed()) {
      commitWindow.webContents.send("ai:gitCommitProposalResolved", {
        sessionId: targetSessionId,
        proposalId,
        workspacePath,
      });
      commitWindow.webContents.send("mcp:gitCommitProposal", {
        proposalId,
        workspacePath: target.workspacePath,
        sessionId: targetSessionId,
        filesToStage: proposalArgs.filesToStage,
        commitMessage: proposalArgs.commitMessage,
        reasoning: proposalArgs.reasoning,
      });
    }
    // Persist resolved state + push to mobile
    void setSessionPendingPrompt(targetSessionId, false);

    if (commitResult.success) {
      console.log(
        `[MCP Server] Auto-commit completed: ${commitResult.commitHash}`
      );
    } else {
      console.warn(
        `[MCP Server] Auto-commit did not commit: ${commitResult.error || "unknown error"}`
      );
    }

    if (response.action === "committed" && response.commitHash) {
      // Record the sha -> session link so the Git Log panel can show provenance
      void SessionCommitService.getInstance().recordCommit({
        commitSha: response.commitHash,
        sessionId: targetSessionId,
        workspaceId: workspacePath,
      });

      // Link commit to tracker items via session (fire-and-forget)
      void linkCommitToTrackerItems(
        response.commitHash,
        commitMessage,
        targetSessionId,
        workspacePath,
      );

      const committedSummary = await describeCommittedFiles(
        response.repoResults ?? [{ repoPath: target.repoPath, commitHash: response.commitHash }],
      );
      return {
        content: [
          {
            type: "text" as const,
            text: `Auto-committed${committedSummary}.\nCommit hash: ${
              response.commitHash
            }${
              response.commitDate
                ? `\nCommit date: ${response.commitDate}`
                : ""
            }\nCommit message: ${commitMessage}${expansionNote}`,
          },
        ],
        isError: false,
      };
    }

    return {
      content: [
        {
          type: "text" as const,
          text: `Auto-commit failed: ${
            response.error || "No changes were committed"
          }${outcomeNote}`,
        },
      ],
      isError: true,
    };
  }

  // Show OS notification if app is backgrounded
  let sessionTitle = "AI Session";
  try {
    const session = await AISessionsRepository.get(targetSessionId);
    if (session?.title) {
      sessionTitle = session.title;
    }
  } catch {
    // Ignore - use default title
  }
  notificationService.showBlockedNotification(
    targetSessionId,
    sessionTitle,
    "git_commit",
    workspacePath
  );

  // Wait for user confirmation with DB polling fallback.
  // The IPC listener is the fast path; DB polling catches responses when the
  // transport drops (the bug that caused this tool to hang indefinitely).
  // NIM-2208: see handleAskUserQuestion — paired with the clear in settle below.
  if (targetSessionId) noteLiveInteractivePrompt(targetSessionId);

  return new Promise((resolve) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let detachCall: (() => void) | null = null;

    type CommitResult = {
      action: "committed" | "cancelled" | "error";
      commitHash?: string;
      commitDate?: string;
      error?: string;
      filesCommitted?: string[];
      commitMessage?: string;
      repoResults?: Array<{ repoPath: string; success: boolean; commitHash?: string }>;
      /** Closed because the user sent a new message instead of answering (NIM-7642). */
      superseded?: boolean;
    };

    // NIM-7642: the user sent a new message instead of answering. The cancel
    // goes through the proposal's execution record, which a Commit press also
    // claims: if the press won, its commit owns the proposal and the send-now
    // keeps waiting (#1682); if the cancel won, a later press is refused.
    const unregisterWaiting = registerWaitingCommitProposal(targetSessionId, async () => {
      if (settled) return false;
      if (!(await cancelCommitProposalOnce(targetSessionId, proposalId))) return false;
      // The response row closes the card, now and after a restart.
      try {
        await AgentMessagesRepository.create({
          sessionId: targetSessionId,
          source: "nimbalyst",
          direction: "output",
          createdAt: new Date(),
          content: JSON.stringify({
            type: "git_commit_proposal_response",
            proposalId,
            action: "cancelled",
            respondedAt: Date.now(),
            respondedBy: "desktop",
          }),
        });
      } catch (error) {
        console.error(`[MCP Server] Failed to record the closed commit proposal ${proposalId}:`, error);
      }
      if (!commitWindow.isDestroyed()) {
        commitWindow.webContents.send("ai:gitCommitProposalResolved", { sessionId: targetSessionId, proposalId });
      }
      settle({ action: "cancelled", superseded: true }, "superseded");
      return true;
    });

    const settle = (result: CommitResult, source: string) => {
      if (settled) return;
      settled = true;
      unregisterWaiting();
      detachCall?.();
      if (targetSessionId) clearLiveInteractivePrompt(targetSessionId);

      console.log(
        `[MCP Server] Git commit proposal settled via ${source}: action=${result.action}, hash=${result.commitHash || "none"}`
      );

      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      ipcMain.removeListener(responseChannel, onResponse);

      // #1682: a cancelled or failed answer can hide this proposal's own commit
      // (a widget click still running when the client aborted). Ask its
      // execution record, which waits for an execution still in progress.
      if (result.action === "committed") return deliver(result, "");
      void readProposalOutcome(targetSessionId, proposalId).then(outcome => outcome.kind === "committed"
        ? deliver({ action: "committed", commitHash: outcome.commitHash, commitDate: outcome.commitDate, commitMessage: proposalArgs.commitMessage }, "")
        : deliver(result, `\n${noCommitNote(outcome, { retryable: result.action === "error" && isGitLockFailure(result.error) })}`));
    };

    const deliver = (result: CommitResult, outcomeNote: string) => {
      if (result.action === "committed" && result.commitHash) {
        if (targetSessionId && targetSessionId !== "unknown") {
          // Record the sha -> session link for the Git Log panel
          void SessionCommitService.getInstance().recordCommit({
            commitSha: result.commitHash,
            sessionId: targetSessionId,
            workspaceId: workspacePath,
          });

          // Link commit to tracker items via session (fire-and-forget)
          void linkCommitToTrackerItems(
            result.commitHash,
            result.commitMessage || proposalArgs.commitMessage || "",
            targetSessionId,
            workspacePath,
          );
        }

        const commitHash = result.commitHash;
        void describeCommittedFiles(
          result.repoResults ?? [{ repoPath: target.repoPath, commitHash }],
        ).then(committedSummary => resolve({
          content: [
            {
              type: "text",
              text: `User confirmed and committed${committedSummary}.\nCommit hash: ${
                result.commitHash
              }${
                result.commitDate
                  ? `\nCommit date: ${result.commitDate}`
                  : ""
              }\nCommit message: ${
                result.commitMessage || proposalArgs.commitMessage
              }${expansionNote}`,
            },
          ],
          isError: false,
        }));
      } else if (result.action === "committed" && !result.commitHash) {
        resolve({
          content: [
            {
              type: "text",
              text: `Commit failed: No commit hash returned. The files may not have been staged correctly.`,
            },
          ],
          isError: true,
        });
      } else {
        resolve({
          content: [
            {
              type: "text",
              text: (result.error
                ? `Commit failed: ${result.error}`
                : result.superseded
                  ? "The user sent a new message instead of answering this commit proposal, so it was closed. Read their message before proposing a commit again."
                  : "User cancelled the commit proposal.") + outcomeNote,
            },
          ],
          isError: result.error ? true : false,
        });
      }
    };

    const onResponse = (_event: unknown, result: CommitResult) =>
      settle(result, "ipc");

    const responseChannel = `git-commit-proposal-response:${sessionId || "unknown"}:${proposalId}`;
    // console.log(
    //   `[MCP Server] Registering git commit proposal listener on channel: ${responseChannel}`
    // );
    ipcMain.on(responseChannel, onResponse);

    // #1341 / NIM-2607: heartbeat the call while the proposal is on screen, and
    // settle as cancelled if the client abandons it -- a stale commit button is
    // worse than none, because pressing it looks like it committed.
    detachCall = attachInteractivePromptCall({
      request,
      extra,
      toolName: 'developer_git_commit_proposal',
      onAbort: () => settle({ action: 'cancelled' }, 'client-abort'),
    });

    // Database polling fallback: if the IPC path fails (e.g., transport drop),
    // poll for a response message written by the durable prompt handler.
    if (targetSessionId && targetSessionId !== "unknown") {
      const POLL_INTERVAL = 1000;
      const MAX_POLL_TIME = 10 * 60 * 1000;
      const pollStart = Date.now();

      pollTimer = setInterval(async () => {
        if (settled || Date.now() - pollStart > MAX_POLL_TIME) {
          if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
          }
          return;
        }

        try {
          const response = await findGitCommitProposalResponse(targetSessionId, proposalId);
          if (response) settle(response, "db-poll");
        } catch {
          // Database error, continue polling
        }
      }, POLL_INTERVAL);
    }

    // Send the proposal to the renderer
    commitWindow.webContents.send("mcp:gitCommitProposal", {
      proposalId,
      workspacePath: target.workspacePath,
      sessionId: sessionId || "unknown",
      filesToStage: proposalArgs.filesToStage,
      commitMessage: proposalArgs.commitMessage,
      reasoning: proposalArgs.reasoning,
    });
  });
}

/**
 * #1955: the stored file list for a proposal that named a directory. Explicit
 * files keep the agent's own entry (and status); expanded files carry the
 * status git reported, the directory they came from, and the other session
 * that edited them, so a reload renders the same widget.
 */
function proposalFilesFromExpansion(
  requested: Array<string | { path: string; status: "added" | "modified" | "deleted" }>,
  target: Awaited<ReturnType<typeof resolveGitCommitProposalTarget>>,
): Array<string | {
  path: string;
  status: "added" | "modified" | "deleted";
  fromDirectory?: string;
  otherSession?: { ownership: "other-session"; sessionId: string; sessionTitle?: string };
}> {
  const requestedByAbsolute = new Map<string, string | { path: string; status: "added" | "modified" | "deleted" }>();
  target.expansion!.requestedPaths.forEach((absolute, index) => requestedByAbsolute.set(absolute, requested[index]));
  return target.fileDetails!.map(file => {
    if (!file.fromDirectory) {
      const original = requestedByAbsolute.get(file.path);
      return original && typeof original !== "string" ? { ...original, path: file.path } : file.path;
    }
    return {
      path: file.path,
      status: file.status ?? "modified",
      fromDirectory: file.fromDirectory,
      ...(file.otherSession ? { otherSession: file.otherSession } : {}),
    };
  });
}

/** Text appended to the tool result: what directories expanded to, and excludes that matched nothing. */
function expansionResultNote(target: Awaited<ReturnType<typeof resolveGitCommitProposalTarget>>): string {
  if (!target.expansion) return "";
  const lines: string[] = [];
  const expanded = Object.entries(target.expansion.expandedFrom);
  if (expanded.length) lines.push(`Expanded: ${expanded.map(([dir, count]) => `${dir} (${count} files)`).join(", ")}.`);
  if (target.expansion.unmatchedExcludes.length) {
    lines.push(`excludePaths matched nothing: ${target.expansion.unmatchedExcludes.join(", ")}.`);
  }
  return lines.length ? `\n${lines.join("\n")}` : "";
}

// ============================================================
// RequestUserInput
// ============================================================
//
// Generic structured-input prompt with typed fields. The widget renders the
// fields and collects answers. Response delivery follows the durable-prompts
// pattern: IPC fast-path on `request-user-input-response:<sessionId>:<promptId>`,
// and a DB polling fallback that watches for a `request_user_input_response`
// message in `ai_agent_messages`.

// IMPORTANT: This is a flat union schema, not `oneOf` over discriminated
// sub-schemas. OpenAI's function-calling schema converter (used by Codex when
// translating MCP tool schemas) does not handle `oneOf` cleanly and collapses
// it to a generic type -- in practice the agent saw `fields: string[]` and had
// to guess the real shape. A single object with a `type` enum and all
// properties optional is less strict but Codex/OpenAI consume it correctly.
//
// Per-type validation happens in the runtime widget and tool handler, not the
// schema. Field-type-specific required properties are documented in the
// description text so the agent gets it right.
const REQUEST_USER_INPUT_FIELD_SCHEMA = {
  type: "object",
  description:
    "One field in a structured prompt. The `type` discriminator determines which other properties apply. Required-by-type:\n" +
    "  - multiSelect: items[]; optional minSelected, maxSelected\n" +
    "  - singleSelect: options[]; optional allowOther\n" +
    "  - reorder: items[]; optional minItems\n" +
    "  - editText: initialText; optional format ('markdown'|'plain'), placeholder, minLength, maxLength\n" +
    "  - confirm: optional defaultValue (boolean); omit it to make the user pick yes or no before they can submit",
  properties: {
    type: {
      type: "string",
      enum: [...STRUCTURED_INPUT_FIELD_TYPES],
      description: "Field type discriminator.",
    },
    id: {
      type: "string",
      description: "Key for this field's answer in the response payload.",
    },
    label: { type: "string", description: "Short label shown above the control." },
    description: { type: "string", description: "Optional longer explanation." },

    // multiSelect / reorder share `items`. multiSelect items use defaultChecked
    // and badge; reorder items use removable. Extra properties on the wrong
    // field type are ignored.
    items: {
      type: "array",
      description:
        "For multiSelect and reorder fields. multiSelect items: { id, title, subtitle?, badge?, defaultChecked? }. reorder items: { id, title, subtitle?, removable? }.",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          subtitle: { type: "string" },
          badge: { type: "string", description: "multiSelect only: short badge label." },
          defaultChecked: { type: "boolean", description: "multiSelect only: pre-check this item." },
          removable: { type: "boolean", description: "reorder only: show a delete affordance for this item." },
        },
        required: ["id", "title"],
      },
    },

    // multiSelect bounds.
    minSelected: { type: "integer", minimum: 0, description: "multiSelect: floor on selections (default 0)." },
    maxSelected: { type: "integer", minimum: 0, description: "multiSelect: ceiling (default = items.length)." },

    // reorder bound.
    minItems: { type: "integer", minimum: 0, description: "reorder: floor when items have removable: true (default 0)." },

    // singleSelect.
    options: {
      type: "array",
      description: "For singleSelect: array of { id, label, description? }.",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          label: { type: "string" },
          description: { type: "string" },
        },
        required: ["id", "label"],
      },
    },
    allowOther: { type: "boolean", description: "singleSelect: show an 'Other' textarea fallback." },

    // editText.
    initialText: { type: "string", description: "editText: the seed text the user will edit." },
    format: {
      type: "string",
      enum: ["markdown", "plain"],
      description: "editText: how to interpret initialText and serialize the answer (default 'markdown').",
    },
    placeholder: { type: "string", description: "editText: placeholder text when empty." },
    minLength: { type: "integer", minimum: 0, description: "editText: minimum length to allow submit." },
    maxLength: { type: "integer", minimum: 1, description: "editText: maximum length." },

    // confirm.
    defaultValue: {
      type: "boolean",
      description:
        "confirm: pre-select yes or no. Omitted means unanswered -- submit stays blocked until the user picks, so an untouched field can never be read as a deliberate no.",
    },
  },
  required: ["type", "id", "label"],
};

function requestUserInputSchema() {
  return {
    // NOTE: Do NOT rename to anything that snake_cases to `request_user_input` --
    // that collides with a Codex CLI built-in tool gated to Plan mode and the
    // agent gets refused with "request_user_input is unavailable in Default mode".
    name: "PromptForUserInput",
    annotations: ASKS_USER_ONLY,
    description: `Ask the user for structured input via a composable widget with typed fields; the answer payload is keyed by field id. The "fields" argument is an ARRAY OF OBJECTS ({ type, id, label, ... }), never an array of strings — per-type required properties are documented on the field schema.

Field types: multiSelect (pick a subset), singleSelect (branching choice), reorder (drag-to-reorder with optional delete), editText (edit a seeded draft), confirm (yes/no).

Prefer this tool over AskUserQuestion when input is richer than a flat list of options (order, removal, freeform edits, or multi-field composition).`,
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Overall prompt title" },
        intro: { type: "string", description: "1-2 sentences of context above the fields" },
        fields: {
          type: "array",
          minItems: 1,
          items: REQUEST_USER_INPUT_FIELD_SCHEMA,
        },
        submitLabel: { type: "string", description: 'Submit button label (default "Confirm")' },
        cancelLabel: { type: "string", description: 'Cancel button label (default "Cancel")' },
      },
      required: ["fields"],
    },
  };
}

export {
  getRequestUserInputFallbackResponseChannel,
  getRequestUserInputResponseChannel,
} from "./interactivePromptFallback";

export async function handleRequestUserInput(
  args: any,
  sessionId: string | undefined,
  workspacePath: string | undefined,
  request: any,
  extra?: InteractivePromptCallExtra,
): Promise<McpToolResult> {
  const fields = Array.isArray(args?.fields) ? args.fields : [];
  if (fields.length === 0) {
    return {
      content: [
        { type: "text", text: "Error: at least one field is required in PromptForUserInput" },
      ],
      isError: true,
    };
  }

  // Per-type required-shape validation. The MCP input schema is intentionally
  // flat (all per-type properties optional, only type/id/label required) because
  // OpenAI's function-calling schema converter mangles `oneOf` unions and the
  // agent ends up guessing -- see the comment above REQUEST_USER_INPUT_FIELD_SCHEMA.
  // That permissiveness means the agent occasionally emits a field like
  // `{ type: "singleSelect", id, label }` with no `options` array, and the
  // widget then throws "Cannot read properties of undefined (reading 'map')"
  // when it tries to seed/render the field. Catch it here and return a precise
  // error so the agent can retry with the right shape.
  const fieldShapeErrors: string[] = [];
  for (const field of fields) {
    if (!field || typeof field !== "object") {
      fieldShapeErrors.push("each field must be an object");
      continue;
    }
    const fieldId = typeof field.id === "string" ? field.id : "<missing id>";
    switch (field.type) {
      case "multiSelect":
        if (!Array.isArray(field.items) || field.items.length === 0) {
          fieldShapeErrors.push(
            `multiSelect field '${fieldId}' requires a non-empty items[] array of { id, title }`,
          );
        }
        break;
      case "singleSelect":
        if (!Array.isArray(field.options) || field.options.length === 0) {
          fieldShapeErrors.push(
            `singleSelect field '${fieldId}' requires a non-empty options[] array of { id, label }`,
          );
        }
        break;
      case "reorder":
        if (!Array.isArray(field.items) || field.items.length === 0) {
          fieldShapeErrors.push(
            `reorder field '${fieldId}' requires a non-empty items[] array of { id, title }`,
          );
        }
        break;
      case "editText":
        if (typeof field.initialText !== "string") {
          fieldShapeErrors.push(
            `editText field '${fieldId}' requires an initialText string (may be empty)`,
          );
        }
        break;
      case "confirm":
        // No required-by-type properties beyond the base { type, id, label }.
        break;
      default:
        fieldShapeErrors.push(
          `field '${fieldId}' has unknown or missing type '${String(field.type)}' (expected one of multiSelect, singleSelect, reorder, editText, confirm)`,
        );
    }
  }
  if (fieldShapeErrors.length > 0) {
    return {
      content: [
        {
          type: "text",
          text:
            "Error: PromptForUserInput received malformed field(s). Fix and retry:\n  - "
            + fieldShapeErrors.join("\n  - "),
        },
      ],
      isError: true,
    };
  }

  const provider = sessionId ? (await AISessionsRepository.get(sessionId))?.provider : undefined;
  const isGemini = provider === "antigravity-gemini-agent";
  const promptId = isGemini ? `rui-${sessionId}-${randomUUID()}` :
    await resolveToolUseIdFromMcpRequest(request, sessionId, "PromptForUserInput") ||
    `rui-${sessionId || "unknown"}-${Date.now()}`;
  const { waiterPromptIds: promptIdAliases } = resolveRequestUserInputPromptTargets(promptId);
  const promptIdAliasSet = new Set(promptIdAliases);
  const responseNotBefore = Date.now();
  const sessionKey = sessionId || "unknown";
  const responseChannel = getRequestUserInputResponseChannel(sessionKey, promptId);
  const fallbackResponseChannel = getRequestUserInputFallbackResponseChannel(sessionKey);

  console.log(
    `[MCP Server] PromptForUserInput waiting for response: promptId=${promptId}, sessionId=${sessionId}`,
  );

  // Update session status so all windows show the pending indicator.
  if (sessionId) {
    getSessionStateManager().updateActivity({
      sessionId,
      status: "waiting_for_input",
    }).catch((err) => {
      console.error("[MCP Server] Failed to update session status:", err);
    });
    // Persist pending-prompt bit + push to mobile so the sidebar indicator
    // survives renderer reloads and reaches other devices.
    void setSessionPendingPrompt(sessionId, true, "decision");
  }

  // Claude's observation bridge already publishes the pending tool_use.
  // Gemini publishes below, after installing its answer listener.
  const isCliSession = provider === "claude-code-cli";

  // Notify renderer so the widget can pick up the prompt data immediately
  // (used for voice forwarding -- the widget itself reads from the tool call).
  try {
    if (workspacePath) {
      const targetWindowId = await findWindowIdForWorkspacePath(workspacePath);
      if (targetWindowId) {
        const targetWindow = BrowserWindow.fromId(targetWindowId);
        if (targetWindow && !targetWindow.isDestroyed()) {
          targetWindow.webContents.send("ai:requestUserInput", {
            sessionId,
            promptId,
            args,
          });
        }
      }
    }
  } catch (err) {
    console.warn("[MCP Server] PromptForUserInput: failed to notify renderer:", err);
  }

  // Show OS notification if the app is backgrounded.
  let sessionTitle = "AI Session";
  if (sessionId) {
    try {
      const session = await AISessionsRepository.get(sessionId);
      if (session?.title) sessionTitle = session.title;
    } catch {
      // Ignore - use default title.
    }
    notificationService.showBlockedNotification(
      sessionId,
      sessionTitle,
      "question",
      workspacePath ?? "",
    );
  }

  // NIM-1981: track this waiter so the session-scoped fallback can be accepted
  // safely when it is the only pending prompt for the session.
  // An id recovered from the transcript is a guess and may be another card's.
  const ownPromptIds = isGemini || extractToolUseIdFromMcpRequest(request) === promptId ? promptIdAliases : [];
  notePendingInteractiveWaiter(sessionKey, ownPromptIds);
  // NIM-2208: separate registry (see interactivePromptLiveness) so the
  // stale-prompt reconcile knows this session is genuinely blocked.
  if (sessionId) noteLiveInteractivePrompt(sessionId);
  // #2341: remember the question id and its tool so a human turn can close it
  // even when its tool_use never reached the transcript. Registered before the
  // executor because an abort there can settle immediately.
  const unregisterLiveQuestion = sessionId
    ? registerLiveQuestion(sessionId, promptId, "PromptForUserInput")
    : undefined;

  return new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let detachCall: (() => void) | null = null;

    const settle = async (
      result: { answers?: Record<string, unknown>; cancelled?: boolean; respondedBy?: "desktop" | "mobile" },
      source: string,
      reason: InteractivePromptSettleReason = 'user-responded',
    ) => {
      if (settled) return;
      settled = true;
      detachCall?.();
      if (reason === 'user-responded') noteAnsweredForm(sessionKey, ownPromptIds);
      clearPendingInteractiveWaiter(sessionKey);
      // See handleAskUserQuestion: an abandoned call takes the waiter down but
      // leaves the form standing, because the user has decided nothing.
      const terminalize = shouldTerminalizePrompt({
        kind: 'request_user_input',
        reason,
      });
      unregisterLiveQuestion?.();
      if (sessionId) clearLiveInteractivePrompt(sessionId);

      console.log(
        `[MCP Server] PromptForUserInput settled via ${source}: promptId=${promptId}, cancelled=${result?.cancelled}`,
      );

      if (sessionId) {
        // Restore the running indicator; CLI sessions defer to the PID watcher
        // (NIM-806 Defect A).
        void applyInteractivePromptSettleTurnState({
          sessionId,
          isCliSession,
          stateManager: getSessionStateManager(),
        }).catch(() => {});
        // The flag and tray belong to the session, even when two forms settle separately.
        if (!hasLiveInteractivePrompt(sessionId)) void setSessionPendingPrompt(sessionId, false);
        // Notify renderer to clear the pending indicator and remove from atom.
        try {
          BrowserWindow.getAllWindows().forEach((w) => {
            if (!w.isDestroyed()) {
              w.webContents.send("ai:requestUserInputResolved", {
                sessionId,
                promptId,
              });
            }
          });
        } catch {
          // Non-fatal.
        }
      }

      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      ipcMain.removeListener(responseChannel, onResponse);
      ipcMain.removeListener(fallbackResponseChannel, onFallbackResponse);

      const cancelled = result?.cancelled === true;
      const answers = result?.answers && typeof result.answers === "object"
        ? result.answers
        : {};
      const respondedBy = result?.respondedBy || "desktop";
      const respondedAt = Date.now();

      // Persist a synthetic tool_result keyed by the same providerToolCallId
      // (`promptId`) so the canonical transcript event for this tool call gets
      // its `result` populated immediately. Without this, the widget relies on
      // the SDK subprocess to emit its own tool_result block; if the subprocess
      // exits between resolving the MCP call and flushing that chunk (e.g. the
      // turn was cancelled, the session was stopped, the pipe broke), the
      // tool_use canonical event stays "pending" forever and the widget shows
      // the input mode again on remount. The SDK's later real tool_result is
      // an idempotent re-update on the same row, so duplicates are harmless.
      if (sessionId && terminalize) {
        await persistInteractivePromptToolResult({
          sessionId, toolUseId: promptId, isError: cancelled,
          ...(isGemini && { source: provider }),
          createdAt: new Date(respondedAt),
          result: { cancelled, answers: cancelled ? {} : answers,
            ...(reason === 'superseded' ? { reason } : {}), respondedBy, respondedAt },
        });
      }

      if (cancelled) {
        resolve({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                cancelled: true,
                ...(reason === 'superseded' ? { reason } : {}),
                respondedBy,
                respondedAt,
              }),
            },
          ],
          isError: true,
        });
        return;
      }

      resolve({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              answers,
              respondedBy,
              respondedAt,
            }),
          },
        ],
        isError: false,
      });
    };

    const onResponse = (
      _event: unknown,
      result: {
        promptId?: string;
        answers?: Record<string, unknown>;
        cancelled?: boolean;
        respondedBy?: "desktop" | "mobile";
        reason?: string;
      },
    ) => {
      // The card's own id, since the waiter may hold only the raw id behind it.
      // Not for a guessed id: the card may be another waiter's, which still polls.
      if (ownPromptIds.length > 0 && typeof result.promptId === "string") noteAnsweredForm(sessionKey, [result.promptId]);
      return settle(result, "ipc", settleReasonFromResponse(result));
    };

    const onFallbackResponse = async (
      _event: unknown,
      result: {
        promptId?: string;
        rawPromptId?: string;
        answers?: Record<string, unknown>;
        cancelled?: boolean;
        respondedBy?: "desktop" | "mobile";
        reason?: string;
      },
    ) => {
      const responsePromptIds = [
        typeof result.promptId === "string" ? result.promptId : null,
        typeof result.rawPromptId === "string" ? result.rawPromptId : null,
      ].filter((value): value is string => typeof value === "string" && value.length > 0);

      // NIM-1981: on the Codex path the waiter id and the widget's response id can
      // be unrelated, so a strict id match would reject the correct answer and hang
      // the turn. Accept the session-scoped fallback when it is unambiguous (sole
      // pending prompt); stay strict when several prompts are pending.
      if (
        !shouldSettleFromSessionFallback({
          waiterPromptId: promptId,
          promptIdAliasSet,
          responsePromptIds,
          pendingWaiterCountForSession: countPendingInteractiveWaiters(sessionKey),
          knownPromptIds: getKnownInteractivePromptIds(sessionKey),
        })
      ) {
        return;
      }
      // The fallback accepts an unrelated id when this is the sole waiter, so an
      // answer from a closed (e.g. superseded) form would settle this newer one.
      for (const id of responsePromptIds) {
        if (await isInteractivePromptClosed(sessionKey, id)) {
          console.warn(`[MCP Server] PromptForUserInput ignored fallback answer for closed prompt ${id}`);
          return;
        }
      }
      if (settled) return;
      noteAnsweredForm(sessionKey, responsePromptIds.slice(0, 1));
      settle(result, "ipc-fallback", settleReasonFromResponse(result));
    };

    ipcMain.on(responseChannel, onResponse);
    ipcMain.on(fallbackResponseChannel, onFallbackResponse);

    // #1341 / NIM-2607: heartbeat the call so the client's idle watchdog leaves
    // the form alone, and settle as cancelled if the client abandons it.
    detachCall = attachInteractivePromptCall({
      request,
      extra,
      toolName: 'PromptForUserInput',
      onAbort: () => { void settle({ cancelled: true }, 'client-abort', 'client-abandoned'); },
    });

    if (settled) return;
    if (isGemini && sessionId) {
      void persistInteractivePromptToolUse({
        sessionId, source: provider, toolUseId: promptId,
        toolName: "PromptForUserInput", input: args,
      }).catch(error => {
        if (settled) return;
        reject(error);
        void settle({ cancelled: true }, "publish-error", "client-abandoned");
      });
    }

    // Database polling fallback for resilience to IPC drops.
    if (sessionId) {
      const POLL_INTERVAL = 1000;
      const MAX_POLL_TIME = 10 * 60 * 1000;
      const pollStart = Date.now();

      pollTimer = setInterval(async () => {
        if (settled || Date.now() - pollStart > MAX_POLL_TIME) {
          if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
          }
          // NIM-1981: on poll timeout the promise is abandoned without settling,
          // so drop this waiter from the pending count (settle already clears it).
          if (!settled) {
            clearPendingInteractiveWaiter(sessionKey);
          }
          return;
        }

        try {
          const messages = await AgentMessagesRepository.listTail(sessionId, 50);
          // NIM-1981: when this is the sole pending prompt for the session, the
          // freshest persisted response is unambiguously ours even if the Codex
          // tool-call ids don't line up (see shouldSettleFromSessionFallback).
          const matchAnyId = countPendingInteractiveWaiters(sessionKey) <= 1;
          const content = findFreshInteractiveResponse(messages, {
            expectedType: "request_user_input_response",
            idFields: ["promptId", "rawPromptId"],
            acceptedIds: promptIdAliasSet,
            notBefore: responseNotBefore,
            matchAnyId,
            knownPromptIds: getKnownInteractivePromptIds(sessionKey),
          });
          if (!content || settled) return;
          noteAnsweredForm(sessionKey, [content.promptId, content.rawPromptId]
            .filter((id): id is string => typeof id === "string").slice(0, 1));
          if (content.cancelled) {
            settle({ cancelled: true, respondedBy: content.respondedBy as "desktop" | "mobile" | undefined }, "db-poll");
          } else {
            settle({
              answers: content.answers as Record<string, unknown> | undefined,
              respondedBy: content.respondedBy as "desktop" | "mobile" | undefined,
            }, "db-poll");
          }
        } catch {
          // Database error, keep polling.
        }
      }, POLL_INTERVAL);
    }
  });
}
