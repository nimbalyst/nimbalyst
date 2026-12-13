import type { OrchestrationMessageKind } from '@nimbalyst/runtime/ai/server/types';
/**
 * Meta-agent (child-session orchestration) tool surface — `create_session`,
 * `spawn_session`, `send_prompt`, `list_queued_prompts`, `respond_to_prompt`,
 * `get_session_status`, `get_session_result`, `list_spawned_sessions`,
 * `list_worktrees`, `ai_list_models`, `consume_session_inbox`.
 *
 * MCP consolidation: these tools are served by the unified internal MCP HTTP
 * server's `/mcp/host` endpoint (`nimbalyst-host`). This module exports the tool
 * defs + an endpoint-agnostic dispatch fn (shared with the extension-agent
 * `toolExecutor` broker); the standalone HTTP server it used to run was retired
 * in Phase 7. `MetaAgentService` still injects the tool fns via
 * `setMetaAgentToolFns`.
 */

import { resolveCallerWorkspaceId } from "../utils/workspaceIdentity";

type CreateSessionArgs = {
  title?: string;
  provider?: string;
  model?: string;
  prompt?: string;
  useWorktree?: boolean;
  worktreeId?: string;
  toolScope?: string;
  effortLevel?: string;
  reporting?: string;
};

type SpawnSessionArgs = {
  title?: string;
  prompt: string;
  useWorktree?: boolean;
  model?: string;
  notifyOnComplete?: boolean;
  reporting?: string;
  /**
   * When true, the new session is created at the top level — no parent,
   * no workstream container, no shared files-edited or tabs with the
   * caller. Use for fix-and-commit-separately work that should not pollute
   * the caller's workstream. When false (the default), the new session is
   * spawned directly under the caller in the same worktree.
   */
  isolated?: boolean;
  /** Place the new session beside the caller instead of under it. */
  besideCaller?: boolean;
  effortLevel?: string;
};

type RespondToPromptArgs = {
  sessionId: string;
  promptId: string;
  promptType:
    | "permission_request"
    | "ask_user_question_request"
    | "exit_plan_mode_request";
  response: Record<string, unknown>;
};

type GetSessionResultArgs = {
  sessionId: string;
  /**
   * Include the full last-agent-turn text (capped at 50,000 chars). Defaults
   * to true for backward compatibility. Pass false for a compact response
   * (status/prompts/recentMessages/editedFiles only) when the caller doesn't
   * need the full turn text -- e.g. a supervising session polling many
   * children, where the full text would otherwise be reinjected into its
   * context on every poll.
   */
  includeFullResponse?: boolean;
};

type ListQueuedPromptsArgs = {
  sessionId: string;
  /**
   * Include completed and failed queue rows in addition to pending/executing
   * rows. Defaults to false so the default view answers "what is still stuck?"
   */
  includeCompleted?: boolean;
  /**
   * Include full prompt text. Defaults to false; the response always includes a
   * bounded preview so callers can identify rows without dumping huge prompts.
   */
  includePromptText?: boolean;
};

type NotifyUserArgs = {
  title: string;
  body: string;
  sessionId?: string;
  bypassFocusCheck?: boolean;
  silent?: boolean;
  urgency?: "normal" | "critical" | "low";
};

interface MetaAgentToolFns {
  listWorktrees: (
    metaSessionId: string,
    workspaceId: string
  ) => Promise<string>;
  listModels: (
    metaSessionId: string,
    workspaceId: string,
    args: { query?: string }
  ) => Promise<string>;
  createSession: (
    metaSessionId: string,
    workspaceId: string,
    args: CreateSessionArgs
  ) => Promise<string>;
  spawnSession: (
    callerSessionId: string,
    workspaceId: string,
    args: SpawnSessionArgs
  ) => Promise<string>;
  getSessionStatus: (
    metaSessionId: string,
    workspaceId: string,
    targetSessionId: string
  ) => Promise<string>;
  getSessionResult: (
    metaSessionId: string,
    workspaceId: string,
    targetSessionId: string,
    options?: Pick<GetSessionResultArgs, "includeFullResponse">
  ) => Promise<string>;
  listQueuedPrompts: (
    metaSessionId: string,
    workspaceId: string,
    targetSessionId: string,
    options?: Pick<ListQueuedPromptsArgs, "includeCompleted" | "includePromptText">
  ) => Promise<string>;
  sendPrompt: (
    metaSessionId: string,
    workspaceId: string,
    targetSessionId: string,
    prompt: string,
    interrupt?: boolean,
    messageKind?: OrchestrationMessageKind
  ) => Promise<string>;
  notifyUser: (
    metaSessionId: string,
    workspaceId: string,
    args: NotifyUserArgs
  ) => Promise<string>;
  respondToPrompt: (
    metaSessionId: string,
    workspaceId: string,
    args: RespondToPromptArgs
  ) => Promise<string>;
  listSpawnedSessions: (
    metaSessionId: string,
    workspaceId: string
  ) => Promise<string>;
}

let toolFns: MetaAgentToolFns | null = null;

export function setMetaAgentToolFns(fns: MetaAgentToolFns): void {
  toolFns = fns;
}

/**
 * OpenAI-shaped tool definition. Mirrors the chat-completions function-calling
 * format that host-supplied tool loops (e.g. the Gemini provider's
 * ToolLoopProtocol) consume. Built-in providers ignore this — they discover the
 * same tools over the SSE MCP server instead.
 */
export interface MetaAgentOpenAITool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

const REPORTING_SCHEMA = {
  type: "string",
  enum: ["none", "final", "messages"],
  description:
    "How the new session reports back to you. \"none\" (default): fire and forget. \"final\": automatic mode forwards lifecycle updates and the final response; manual mode requires a deliberate send_prompt for any return. \"messages\": as final, with informational reports for material changes mid-run. In either mode, explicitly authorize an actionable return in the brief when you need parent inspection, a decision, or continuation.",
};

/** Where a valid model id comes from, shared by every tool that takes one. */
const MODEL_ARG_GUIDANCE =
  "Ids are specific to this install: call ai_list_models to find the id for a model the user named rather than guessing or searching files. A name that matches exactly one offered model (e.g. 'sonnet') is resolved for you and the result reports the id used in modelResolution; a name that matches several returns the candidates.";

/**
 * The single source-of-truth list of meta-agent tools, in MCP
 * `{ name, description, inputSchema }` shape. Both the SSE MCP server's
 * ListTools handler (built-in providers) and `getMetaAgentOpenAITools`
 * (extension-agent providers) read from this so the two presentation paths
 * never drift.
 */
export const META_AGENT_TOOL_DEFS: Array<{
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
}> = [
  {
    name: "list_worktrees",
    description:
      "List the available git worktrees for this workspace so you can attach a child session to an existing branch or decide whether to create a fresh worktree.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "ai_list_models",
    description:
      "List the AI models this install offers for sessions: the enabled models from the user's configured providers, grouped by provider, plus the current default. Use it whenever the user names a model (\"use neon\", \"try it on the codex model\") to find the exact id to pass as `model` to spawn_session or create_session, or to ai_set_default_model. Pass query to filter by name. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Optional words to filter by; a model is returned when its id, name or provider name contains every word (e.g. 'neon', 'gpt 5.5').",
        },
      },
    },
  },
  {
    name: "create_session",
    description:
      "Create a worker session for part of a task you are coordinating. It nests under you in the session tree, shares your working directory, and is seeded with an initial prompt. Set reporting to \"final\" and specify any required return in the brief. For unrelated work, or for continuing this work in a fresh session, use spawn_session with isolated=true or besideCaller=true where that tool is available. Pass toolScope to control the child's capabilities: use \"read\" or \"write\" for analyze/research tasks so the child cannot run builds or claim to have run them; \"full\" (default) grants run_command.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Optional title for the child session.",
        },
        provider: {
          type: "string",
          description:
            "Optional. OMIT to inherit the calling session provider and model (recommended: a Gemini meta-agent then spawns Gemini children). Set this only to deliberately run the child on a different provider, and if you set it, also pass a matching model (e.g. provider claude-code with model claude-code:opus). Do NOT set claude-code with a non-claude-code model.",
        },
        model: {
          type: "string",
          description:
            "Optional explicit model identifier. " + MODEL_ARG_GUIDANCE,
        },
        prompt: {
          type: "string",
          description: "Optional initial prompt to queue for the child session immediately after creation.",
        },
        useWorktree: {
          type: "boolean",
          description:
            "Ignored. Child sessions always run in the SHARED workspace so you (the parent) can read the files they write and synthesize them. A fresh worktree would isolate the child's deliverable where you cannot reach it. Tell the child to save deliverables to the workspace root.",
        },
        worktreeId: {
          type: "string",
          description: "Ignored. Children run in the shared workspace (see useWorktree).",
        },
        toolScope: {
          type: "string",
          enum: ["read", "write", "full"],
          description:
            "Capability scope for the child. \"read\" = read_file/list_files/search_files only (pure investigation). \"write\" = those plus write_file but NO run_command, so the child can save a file deliverable (e.g. a report) yet cannot build/test/run anything. \"full\" (default) = all tools including run_command. Use read or write for analyze/research tasks so the child physically cannot run a build, and reserve full for tasks that must build/test.",
        },
        effortLevel: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
          description:
            "Optional reasoning effort for the child. Omit to leave it on the app-wide default — an omitted value is NOT inherited from the caller. Levels above the model's ceiling are clamped down (Claude models stop at max; only some Codex models reach ultra). Use a lower level for mechanical work and a higher one for hard reasoning.",
        },
        reporting: REPORTING_SCHEMA,
      },
    },
  },
  {
    name: "spawn_session",
    description:
      "Start another session from this one. Choose the setup from what the user asked for:\n" +
      "- Unrelated work (\"start a new session to fix that other bug\", \"track this down separately\"): isolated=true and reporting \"none\". It is an independent top-level session that does and commits its own work; do not wait for it or check on it.\n" +
      "- The same work continued in a fresh session (context is too long, or a handoff to a successor): besideCaller=true and reporting \"none\". It sits beside you, so a chain of handoffs stays flat.\n" +
      "- Workers for one task you are coordinating (the user asked you to orchestrate, split up or parallelize a piece of work): omit both flags so it nests under you in the session tree, set reporting \"final\", and specify any required return in the brief.\n" +
      "The new session runs in your working directory (your worktree, if you are in one); pass useWorktree=true only when the user asks for a separate branch. Reporting defaults to \"none\" (fire and forget). Used by /launch-new-session.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description:
            "REQUIRED. Self-contained handoff brief for the new session. Should describe the task, relevant file paths, decisions already made, and a pointer back to the current session id (the new session can call get_session_summary to read more).",
        },
        title: {
          type: "string",
          description: "Optional short title for the new session.",
        },
        isolated: {
          type: "boolean",
          description:
            "Default false. Set true for work unrelated to your current task: the new session is created at the top level with no parent and shares no files-edited, tabs or workstream overview with you. Requires reporting \"none\"; any other reporting is rejected. To get a worker's result back, omit isolated.",
        },
        besideCaller: {
          type: "boolean",
          description:
            "Default false. Set true when handing this same work to a successor session: it is placed beside you (under your parent, or at the top level) instead of nested under you, so a chain of handoffs stays flat. It shares your worktree.",
        },
        useWorktree: {
          type: "boolean",
          description:
            "Default false. By default the spawned session inherits the caller's working directory: if the caller is in a worktree, the new session runs in that same worktree; if the caller is in the main checkout, the new session runs there too. Set true only when the user explicitly asks for the new session to get its OWN new worktree (separate branch and working directory) — this creates a fresh worktree rather than inheriting the caller's.",
        },
        model: {
          type: "string",
          description:
            "Optional explicit model identifier (e.g. 'claude-code:opus'). When omitted, the new session uses the global default model unless inheritModel=true. Wins over inheritModel when both are set. " +
            MODEL_ARG_GUIDANCE,
        },
        inheritModel: {
          type: "boolean",
          description:
            "Default false. When true and `model` is not set, the spawned session uses the caller's model so it stays on the same provider/model (e.g. opus stays on opus). Ignored when `model` is provided explicitly.",
        },
        notifyOnComplete: {
          type: "boolean",
          description: "Legacy form of reporting=\"final\"; ignored when reporting is set.",
        },
        reporting: REPORTING_SCHEMA,
        effortLevel: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
          description:
            "Optional reasoning effort for the new session (e.g. model 'openai-codex:gpt-6-astra' with effortLevel 'medium'). Omit to leave it on the app-wide default — unlike `model` there is no inherit-from-caller mode. Levels above the model's ceiling are clamped down (Claude models stop at max; only some Codex models reach ultra). Use a lower level for mechanical work and a higher one for hard reasoning.",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "get_session_status",
    description:
      "Get the current status of a child session including last activity time and whether it is waiting for input.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "The session ID to inspect.",
        },
      },
      required: ["sessionId"],
    },
  },
  {
    name: "get_session_result",
    description:
      "Get the current or final result of a session including prompts, recent responses, edited files, and pending interactive prompts.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "The session ID to inspect.",
        },
        includeFullResponse: {
          type: "boolean",
          description:
            "Optional. Include the full last-agent-turn text (capped at 50,000 chars). Defaults to true. Set to false for a compact response when polling many sessions or when only status/prompts/editedFiles are needed.",
        },
      },
      required: ["sessionId"],
    },
  },
  {
    name: "consume_session_inbox",
    description: "Receive reports queued for you during your CURRENT active turn and record receipt so they do not replay as another turn. Takes no session ID. Call it only when a decision in this turn depends on a report you are waiting for; otherwise reports arrive with your next turn. A boundary means yield at a safe point for normal queue delivery. Never poll.",
    inputSchema: { type: "object", properties: { checkpointId: { type: "string", description: "Unique name for this checkpoint (letters, digits, underscores or hyphens; max 100). Reuse only when retrying this same read; use a new name for a later checkpoint." } }, required: ["checkpointId"] },
  },
  {
    name: "list_queued_prompts",
    description:
      "Inspect queued prompts for a session. By default returns only pending/executing rows with bounded prompt previews; set includeCompleted to audit recently consumed rows.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "The target session ID.",
        },
        includeCompleted: {
          type: "boolean",
          description:
            "Optional. If true, include completed and failed queue rows. Defaults to false.",
        },
        includePromptText: {
          type: "boolean",
          description:
            "Optional. If true, include full prompt text. Defaults to false; promptPreview is always included.",
        },
      },
      required: ["sessionId"],
    },
  },
  {
    name: "send_prompt",
    description:
      "Queue a follow-up prompt for a session. An instruction to an idle session starts processing immediately; a report or status is batched and delivered within a few minutes, subject to session admission checks. Sustained report traffic uses a longer batching delay, never a delivery hold. A busy session reads reports only between its turns; a report sent while your previous one is still unread is added to that queued message, and the result says how many it holds. Do not message the session that started you unless it asked for reports or explicitly requested an action on your return.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "The target session ID.",
        },
        prompt: {
          type: "string",
          description: "The follow-up prompt to send.",
        },
        messageKind: {
          type: "string",
          enum: ["instruction", "report", "status", "question", "error"],
          description: "Defaults to instruction. report/status are informational and use delayed batched delivery to idle recipients; never label a request to change work as a report.",
        },
        interrupt: {
          type: "boolean",
          description:
            "Optional. If true, stop the session's current turn and start processing the queue immediately instead of waiting for the turn to finish. The interrupted turn's work is lost, so use this only when the new prompt makes the current one obsolete. Ignored for a session waiting on an interactive prompt (use respond_to_prompt) or a terminal-backed CLI session; the result reports interrupted/interruptSkippedReason. The queue drains oldest-first, so if the session already has queued prompts this delivers the oldest one, not necessarily yours.",
        },
      },
      required: ["sessionId", "prompt"],
    },
  },
  {
    name: "notify_user",
    description:
      "Show a local OS/system notification to get the human's attention. Use this for explicitly authorized asynchronous attention signals when chat may be missed. This is separate from voice mode; it respects the user's OS notification setting and returns JSON explaining whether the notification was shown or skipped.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Required short notification title.",
        },
        body: {
          type: "string",
          description: "Required notification body. Keep it concise and action-oriented.",
        },
        sessionId: {
          type: "string",
          description:
            "Optional session to open when the user clicks the notification. Defaults to the calling session.",
        },
        bypassFocusCheck: {
          type: "boolean",
          description:
            "Optional. If true, bypass in-app focus/session-visible suppression while still respecting the OS notification setting. Use only when the user asked agents to get their attention.",
        },
        silent: {
          type: "boolean",
          description: "Optional. If true, request a silent OS notification.",
        },
        urgency: {
          type: "string",
          enum: ["normal", "critical", "low"],
          description:
            "Optional urgency hint. Defaults to normal. 'critical' also sends a push notification to the user's phone, delivered even if they appear to be at their desk -- use it only when the human is genuinely blocking progress.",
        },
      },
      required: ["title", "body"],
    },
  },
  {
    name: "respond_to_prompt",
    description:
      "Answer a child session's interactive prompt such as AskUserQuestion, ExitPlanMode, or ToolPermission.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "The child session waiting for input.",
        },
        promptId: {
          type: "string",
          description: "The interactive prompt ID.",
        },
        promptType: {
          type: "string",
          enum: [
            "permission_request",
            "ask_user_question_request",
            "exit_plan_mode_request",
          ],
          description: "The kind of prompt being answered.",
        },
        response: {
          type: "object",
          description: "Prompt-specific response payload.",
        },
      },
      required: ["sessionId", "promptId", "promptType", "response"],
    },
  },
  {
    name: "list_spawned_sessions",
    description:
      "List all child sessions created by this meta-agent session, including current status and a short summary.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

/**
 * Return the meta-agent tools in OpenAI function-calling shape so an
 * extension-agent backend (which renders tools as JSON in its system prompt)
 * can present them. Built-in providers do NOT use this — they connect to the
 * SSE MCP server and discover the tools via ListTools. The two paths share
 * `META_AGENT_TOOL_DEFS` so descriptions stay in sync.
 */
// Tool-loop meta-agents (e.g. Gemini) receive their meta-agent
// tools through this OpenAI-shaped list. Built-in providers (claude-code,
// openai-codex) instead discover tools over the SSE MCP server and are gated by
// BaseAgentProvider.META_AGENT_ALLOWED_TOOLS, which deliberately OMITS
// spawn_session. Extension-agent meta-agents mirror that established
// tool allowlist; tree placement is independent of this provider policy. Mirror the
// allowlist here so spawn_session is never offered (the meta-agent system prompt
// only references create_session). Keep in sync with the meta-agent subset of
// BaseAgentProvider.META_AGENT_ALLOWED_TOOLS.
const EXTENSION_META_AGENT_ALLOWED_TOOLS = new Set<string>([
  "list_worktrees",
  "ai_list_models",
  "create_session",
  "get_session_status",
  "get_session_result",
  "list_queued_prompts",
  "send_prompt",
  "notify_user",
  "respond_to_prompt",
  "list_spawned_sessions",
]);

export function getMetaAgentOpenAITools(): MetaAgentOpenAITool[] {
  return META_AGENT_TOOL_DEFS
    .filter((t) => EXTENSION_META_AGENT_ALLOWED_TOOLS.has(t.name))
    .map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema as Record<string, unknown>,
      },
    }));
}

/**
 * Dispatch a parsed meta-agent tool call to the registered tool fns and return
 * its text result. Shared by the SSE MCP server's CallTool handler (built-in
 * providers) and the PrivilegedExtensionHost `toolExecutor` broker
 * (extension-agent providers) so the dispatch logic lives in exactly one place.
 *
 * `name` may carry the `mcp__nimbalyst-host__` prefix; it is stripped.
 * `workspaceId` is resolved to the caller's project via
 * resolveCallerWorkspaceId, so a worktree-rooted caller still lands on the
 * parent repo while keeping the spelling that repo was opened by (#1551).
 *
 * Throws if the tool fns are not yet registered or the tool name is unknown.
 */
export async function dispatchMetaAgentTool(
  name: string,
  aiSessionId: string,
  workspaceId: string,
  args: Record<string, unknown> | undefined
): Promise<string> {
  if (!toolFns) {
    throw new Error("Meta-agent service not initialized");
  }
  const toolName = name.replace(/^mcp__nimbalyst-[a-z-]+__/, "");
  // Resolve the caller to its project (worktree callers pass the worktree dir),
  // preserving the as-opened spelling where the filesystem can confirm it.
  // Sessions and windows are keyed by that spelling; the service still compares
  // identities rather than strings, so a caller whose alias cannot be
  // reconstructed here is matched against the stored path's identity instead.
  const effectiveWorkspaceId = resolveCallerWorkspaceId(workspaceId);

  switch (toolName) {
    case "list_worktrees":
      return toolFns.listWorktrees(aiSessionId, effectiveWorkspaceId);
    case "ai_list_models":
      return toolFns.listModels(aiSessionId, effectiveWorkspaceId, {
        query: typeof args?.query === "string" ? args.query : undefined,
      });
    case "create_session":
      return toolFns.createSession(aiSessionId, effectiveWorkspaceId, (args ?? {}) as CreateSessionArgs);
    case "spawn_session":
      return toolFns.spawnSession(aiSessionId, effectiveWorkspaceId, (args ?? {}) as SpawnSessionArgs);
    case "get_session_status":
      return toolFns.getSessionStatus(
        aiSessionId,
        effectiveWorkspaceId,
        (args?.sessionId as string) ?? ""
      );
    case "get_session_result":
      return toolFns.getSessionResult(
        aiSessionId,
        effectiveWorkspaceId,
        (args?.sessionId as string) ?? "",
        { includeFullResponse: args?.includeFullResponse !== false }
      );
    case "list_queued_prompts":
      return toolFns.listQueuedPrompts(
        aiSessionId,
        effectiveWorkspaceId,
        (args?.sessionId as string) ?? "",
        {
          includeCompleted: args?.includeCompleted === true,
          includePromptText: args?.includePromptText === true,
        }
      );
    case "send_prompt":
      if (args?.messageKind !== undefined && !['instruction', 'report', 'status', 'question', 'error'].includes(String(args.messageKind))) throw new Error('Invalid orchestration messageKind');
      return toolFns.sendPrompt(
        aiSessionId,
        effectiveWorkspaceId,
        (args?.sessionId as string) ?? "",
        (args?.prompt as string) ?? "",
        args?.interrupt === true,
        (args?.messageKind as OrchestrationMessageKind | undefined) ?? 'instruction'
      );
    case "notify_user":
      return toolFns.notifyUser(aiSessionId, effectiveWorkspaceId, (args ?? {}) as NotifyUserArgs);
    case "respond_to_prompt":
      return toolFns.respondToPrompt(aiSessionId, effectiveWorkspaceId, (args ?? {}) as RespondToPromptArgs);
    case "list_spawned_sessions":
      return toolFns.listSpawnedSessions(aiSessionId, effectiveWorkspaceId);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
