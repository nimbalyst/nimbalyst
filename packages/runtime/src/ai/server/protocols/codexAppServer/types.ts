// TypeScript types for the codex app-server JSON-RPC v2 protocol.
//
// Derived from `codex app-server generate-json-schema` against codex 0.130.0.
// Only the subset we actually consume is typed. Frozen reference schemas live
// at `design/agents/codex-app-server-schemas/v2/`; regenerate after any codex
// upgrade and compare with this file.

// ---- generic JSON-RPC v2 primitives ----

export type RpcId = string | number;

export interface RpcRequest<P = unknown> {
  jsonrpc: '2.0';
  id: RpcId;
  method: string;
  params?: P;
}

export interface RpcNotification<P = unknown> {
  jsonrpc?: '2.0';
  method: string;
  params?: P;
}

export interface RpcResponseOk<R = unknown> {
  jsonrpc?: '2.0';
  id: RpcId;
  result: R;
}

export interface RpcResponseErr {
  jsonrpc?: '2.0';
  id: RpcId;
  error: { code: number; message: string; data?: unknown };
}

export type RpcResponse<R = unknown> = RpcResponseOk<R> | RpcResponseErr;

// ---- initialize ----

export interface InitializeParams {
  clientInfo: { name: string; version: string; title?: string };
  capabilities?: {
    experimentalApi?: boolean;
    optOutNotificationMethods?: string[];
  };
}

export interface InitializeResponse {
  codexHome: string;
  platformFamily: string;
  platformOs: string;
  userAgent: string;
}

// ---- thread/start ----

export type AskForApproval =
  | 'untrusted'
  | 'on-failure'
  | 'on-request'
  | 'never'
  | {
      granular: {
        mcp_elicitations: boolean;
        request_permissions?: boolean;
        rules: boolean;
        sandbox_approval: boolean;
        skill_approval?: boolean;
      };
    };

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export interface ThreadStartParams {
  approvalPolicy?: AskForApproval | null;
  approvalsReviewer?: 'user' | 'auto_review' | 'guardian_subagent' | null;
  baseInstructions?: string | null;
  config?: Record<string, unknown> | null;
  cwd?: string | null;
  developerInstructions?: string | null;
  sandbox?: SandboxMode | null;
  threadSource?: 'user' | 'subagent' | 'memory_consolidation' | null;
  ephemeral?: boolean | null;
  serviceName?: string | null;
  serviceTier?: string | null;
  model?: string | null;
  modelProvider?: string | null;
  personality?: 'none' | 'friendly' | 'pragmatic' | null;
  sessionStartSource?: 'startup' | 'clear' | null;
}

export interface ThreadStartResponse {
  thread: {
    id: string;
    sessionId?: string;
    forkedFromId?: string | null;
    ephemeral?: boolean;
    modelProvider?: string;
    createdAt?: number;
    updatedAt?: number;
    status?: { type: string };
    cwd?: string;
    cliVersion?: string;
    source?: string | null;
    threadSource?: string | null;
    name?: string | null;
  };
  model?: string;
  modelProvider?: string;
  serviceTier?: string | null;
  cwd?: string;
  approvalPolicy?: AskForApproval;
  sandbox?: { type: 'readOnly' | 'workspaceWrite' | 'dangerFullAccess' | 'externalSandbox'; writableRoots?: string[]; networkAccess?: boolean };
  reasoningEffort?: string;
}

// ---- thread/resume ----

export interface ThreadResumeParams {
  threadId: string;
  cwd?: string | null;
}

export type ThreadResumeResponse = ThreadStartResponse;

// ---- turn/start ----

export type UserInputElement =
  | { type: 'text'; text: string }
  | { type: 'localImage'; path: string }
  | { type: 'image'; path: string };

export interface TurnStartParams {
  threadId: string;
  input: UserInputElement[];
  /** Unlike serviceTier, this does not change the thread or a turn being steered. */
  serviceTierForTurn?: 'default' | 'priority';
  /** JSON schema for structured output. Optional. */
  outputSchema?: unknown;
}

export interface TurnStartResponse {
  turn: {
    id: string;
    items: unknown[];
    itemsView?: string;
    status: 'inProgress' | 'completed' | 'failed';
    error?: unknown;
    startedAt?: number | null;
    completedAt?: number | null;
    durationMs?: number | null;
  };
}

// ---- turn/interrupt ----

export interface TurnInterruptParams {
  threadId: string;
  /**
   * The active turn to interrupt. The app server rejects the request with
   * `-32600 missing field 'turnId'` if this is omitted, which silently leaves
   * the turn running and the session stuck 'running' forever (NIM-1607
   * follow-on). Captured from the `turn/start` response as `raw.activeTurnId`.
   */
  turnId: string;
}

// ---- Notifications we consume ----

export interface ThreadStartedNotification {
  threadId: string;
}

export interface TurnStartedNotification {
  threadId: string;
  turnId: string;
}

export interface TurnCompletedNotification {
  threadId: string;
  turn: {
    id: string;
    status: 'completed' | 'failed';
    error?: { message?: string } | null;
    completedAtMs?: number;
    durationMs?: number;
  };
  usage?: TokenUsage;
}

/**
 * App-server error classification: a string variant ("contextWindowExceeded")
 * or a single-key object variant ({ httpConnectionFailed: { httpStatusCode } }).
 * Unknown variants are accepted since 0.162, so treat both forms as open-ended.
 */
export type CodexErrorInfo = string | Record<string, unknown>;

export interface TurnFailedNotification {
  threadId: string;
  turn: {
    id: string;
    status: 'failed';
    error: { message?: string; codexErrorInfo?: CodexErrorInfo | null; additionalDetails?: unknown } | null;
  };
}

/**
 * Shape captured verbatim from codex 0.144.1 (see temptests/codex-probe-output).
 *
 * The payload key is `tokenUsage`, NOT `usage` -- reading the wrong key is what
 * made every Codex turn report zero tokens and no context fill (#1251).
 *
 * `total` is cumulative spend for the whole thread; `last` is the live context
 * fill. They diverge after a compaction: total held at 19147 while last dropped
 * to 4555. Anything context-indicator-shaped must read `last`.
 */
export interface ThreadTokenUsageUpdatedNotification {
  threadId: string;
  turnId?: string;
  tokenUsage: {
    total?: TokenUsage;
    last?: TokenUsage;
    modelContextWindow?: number;
  };
}

/** Response shape of `skills/list`, grouped by cwd (verified against 0.144.1). */
export interface SkillsListResponse {
  data?: Array<{
    cwd?: string;
    skills?: Array<{
      name?: string;
      description?: string;
      path?: string;
      scope?: string;
      enabled?: boolean;
    }>;
  }>;
}

export interface TokenUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  cached_input_tokens?: number;
  reasoning_output_tokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  reasoningOutputTokens?: number;
}

// ---- Item notifications ----

export type CodexItemKind =
  | 'userMessage'
  | 'agentMessage'
  | 'reasoning'
  | 'commandExecution'
  | 'fileChange'
  | 'mcpToolCall'
  | 'collabAgentToolCall'
  | 'webSearch'
  | 'todoList'
  | 'error';

export interface BaseItemPayload<T extends CodexItemKind = CodexItemKind> {
  id: string;
  type: T;
  [k: string]: unknown;
}

export interface FileChangeChange {
  path: string;
  kind:
    | { type: 'add' }
    | { type: 'delete' }
    | { type: 'update'; move_path?: string | null };
  diff: string;
}

export interface FileChangeItem extends BaseItemPayload<'fileChange'> {
  changes: FileChangeChange[];
  /** `declined`: an approval request for the edit was answered no. */
  status: 'inProgress' | 'completed' | 'failed' | 'declined';
}

export interface AgentMessageItem extends BaseItemPayload<'agentMessage'> {
  text: string;
  phase?: string;
  memoryCitation?: unknown;
}

export interface ReasoningItem extends BaseItemPayload<'reasoning'> {
  text: string;
}

export interface UserMessageItem extends BaseItemPayload<'userMessage'> {
  content: Array<{ type: 'text'; text: string; text_elements?: unknown[] }>;
}

export interface CommandExecutionItem extends BaseItemPayload<'commandExecution'> {
  command: string;
  aggregated_output?: string;
  exit_code?: number;
  status: 'in_progress' | 'completed' | 'failed';
}

export interface McpToolCallItem extends BaseItemPayload<'mcpToolCall'> {
  server: string;
  tool: string;
  arguments?: unknown;
  result?: unknown;
  error?: { message: string };
  status: 'in_progress' | 'completed' | 'failed';
}

export interface CollabAgentToolCallItem extends BaseItemPayload<'collabAgentToolCall'> {
  tool: string;
  prompt?: string | null;
  senderThreadId?: string;
  receiverThreadIds?: string[];
  model?: string | null;
  reasoningEffort?: string | null;
  agentsStates?: Record<string, { status?: string; message?: string | null }>;
  status: 'inProgress' | 'completed' | 'failed';
}

export interface TodoListItem extends BaseItemPayload<'todoList'> {
  items: Array<{ text?: string; completed?: boolean }>;
  status?: 'inProgress' | 'completed' | 'failed';
}

export type AnyItem =
  | UserMessageItem
  | AgentMessageItem
  | ReasoningItem
  | CommandExecutionItem
  | FileChangeItem
  | McpToolCallItem
  | CollabAgentToolCallItem
  | TodoListItem
  | BaseItemPayload;

export interface ItemStartedNotification {
  item: AnyItem;
  threadId: string;
  turnId: string;
  startedAtMs?: number;
}

export interface ItemCompletedNotification {
  item: AnyItem;
  threadId: string;
  turnId: string;
  completedAtMs?: number;
}

export interface ItemAgentMessageDeltaNotification {
  threadId: string;
  turnId: string;
  itemId: string;
  delta: string;
}

export interface ItemReasoningDeltaNotification {
  threadId: string;
  turnId: string;
  itemId: string;
  delta: string;
}

// turn/diff/updated — full git-style diff for the entire turn so far.
export interface TurnDiffUpdatedNotification {
  threadId: string;
  turnId: string;
  diff: string;
}

// MCP server lifecycle.
export interface McpServerStartupStatusUpdatedNotification {
  name: string;
  status: 'starting' | 'ready' | 'failed';
  error?: string | null;
}

// Generic error notification.
export interface ErrorNotification {
  threadId?: string;
  turnId?: string;
  error: { message: string; codexErrorInfo?: CodexErrorInfo | null; additionalDetails?: unknown };
  willRetry?: boolean;
}

// Warning notification.
export interface WarningNotification {
  threadId?: string;
  turnId?: string;
  message: string;
}

// ---- account/* (auth) ----

export interface AccountReadParams {
  refreshToken?: boolean;
}

export type AccountKind =
  | null
  | { type: 'apiKey' }
  | { type: 'chatgpt'; email: string; planType: string };

export interface AccountReadResponse {
  account: AccountKind;
  requiresOpenaiAuth: boolean;
}

export type AccountLoginStartParams =
  | { type: 'apiKey'; apiKey: string }
  | { type: 'chatgpt' }
  | { type: 'chatgptDeviceCode' }
  | {
      type: 'chatgptAuthTokens';
      accessToken: string;
      chatgptAccountId: string;
      chatgptPlanType: string;
    };

export type AccountLoginStartResponse =
  | { type: 'apiKey' }
  | { type: 'chatgpt'; loginId: string; authUrl: string }
  | {
      type: 'chatgptDeviceCode';
      loginId: string;
      verificationUrl: string;
      userCode: string;
    }
  | { type: 'chatgptAuthTokens' };

export interface AccountLoginCancelParams {
  loginId: string;
}

export interface AccountLoginCompletedNotification {
  loginId: string | null;
  success: boolean;
  error: string | null;
}

export type AccountAuthMode = 'apikey' | 'chatgpt' | 'chatgptAuthTokens' | null;

export interface AccountUpdatedNotification {
  authMode: AccountAuthMode;
  planType: string | null;
}

export interface AccountRateLimitWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

export interface AccountCreditsSnapshot {
  hasCredits: boolean;
  unlimited: boolean;
  balance: string | null;
}

export interface AccountSpendControlLimitSnapshot {
  limit: string;
  used: string;
  remainingPercent: number;
  resetsAt: number;
}

export interface AccountRateLimitSnapshot {
  limitId: string | null;
  limitName: string | null;
  primary: AccountRateLimitWindow | null;
  secondary: AccountRateLimitWindow | null;
  credits: AccountCreditsSnapshot | null;
  individualLimit: AccountSpendControlLimitSnapshot | null;
  spendControlReached?: boolean | null;
  planType: string | null;
  rateLimitReachedType: string | null;
}

export interface AccountRateLimitResetCredit {
  id: string;
  resetType: string;
  status: string;
  grantedAt: number;
  expiresAt: number | null;
  title: string | null;
  description: string | null;
}

export interface AccountRateLimitResetCredits {
  availableCount: number;
  credits: AccountRateLimitResetCredit[] | null;
}

export interface AccountRateLimitsReadResponse {
  rateLimits: AccountRateLimitSnapshot | null;
  rateLimitsByLimitId?: Record<string, AccountRateLimitSnapshot> | null;
  rateLimitResetCredits?: AccountRateLimitResetCredits | null;
}

export interface AccountRateLimitsUpdatedNotification {
  rateLimits: AccountRateLimitSnapshot;
}

// ---- Server-to-client requests (we respond to these) ----

// Shapes below follow `codex app-server generate-ts` (0.162.x, v2/). Captured
// payloads live in protocols/__tests__/fixtures/codexAppServerApprovals.captured.json.

/** A command prefix Codex proposes to allow without asking again. */
export type ExecPolicyAmendment = string[];

/**
 * The file paths are NOT in this request; they arrive on the `fileChange` item
 * (`item/started`) that shares `itemId`.
 */
export interface ItemFileChangeRequestApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  startedAtMs?: number;
  reason?: string | null;
  grantRoot?: string | null;
}

export interface ItemCommandExecutionRequestApprovalParams {
  /** `writeStdin` is input to an already-running terminal. Defaults to `command`. */
  kind?: 'command' | 'writeStdin';
  threadId: string;
  turnId: string;
  itemId: string;
  startedAtMs?: number;
  approvalId?: string | null;
  environmentId?: string | null;
  reason?: string | null;
  command?: string | null;
  cwd?: string | null;
  commandActions?: Array<{ type: string; command: string }> | null;
  proposedExecpolicyAmendment?: ExecPolicyAmendment | null;
  /** Decisions Codex will take for this request. Not in the generated type but sent on the wire. */
  availableDecisions?: CommandExecutionApprovalDecision[] | null;
}

export interface ItemPermissionsRequestApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  environmentId?: string | null;
  startedAtMs?: number;
  cwd?: string;
  reason: string | null;
  permissions: { network: unknown | null; fileSystem: unknown | null };
}

export type CommandExecutionApprovalDecision =
  | 'accept'
  | 'acceptForSession'
  | { acceptWithExecpolicyAmendment: { execpolicy_amendment: ExecPolicyAmendment } }
  | { applyNetworkPolicyAmendment: { network_policy_amendment: unknown } }
  | 'decline'
  | 'cancel';

export type FileChangeApprovalDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel';

export interface CommandExecutionApprovalResponse {
  decision: CommandExecutionApprovalDecision;
}

export interface FileChangeApprovalResponse {
  decision: FileChangeApprovalDecision;
}

/** Granting nothing (`permissions: {}`) is how a permissions request is declined. */
export interface PermissionsApprovalResponse {
  permissions: { network?: unknown; fileSystem?: unknown };
  scope: 'turn' | 'session';
}

/** Legacy v1 `applyPatchApproval` / `execCommandApproval` decision (`ReviewDecision`). */
export type LegacyReviewDecision =
  | 'approved'
  | 'approved_for_session'
  | { denied: { rejection: string } }
  | 'abort';

// Response to codex's `mcpServer/elicitation/request` (server -> client). Codex
// forwards an MCP server's elicitation -- used both for MCP tool approval and
// for form-style prompts -- and expects this structured reply. Shape mirrors
// codex's `McpServerElicitationRequestResponse` (action + optional content and
// `_meta`). Returning `null` fails codex's deserializer ("invalid type: null,
// expected struct McpServerElicitationRequestResponse") and surfaces to the
// user as "user rejected MCP tool call" for every nimbalyst MCP tool (#797).
export type McpElicitationAction = 'accept' | 'decline' | 'cancel';

export interface McpElicitationResponse {
  action: McpElicitationAction;
  /** Structured user input for accepted elicitations; null for decline/cancel. */
  content?: unknown | null;
  _meta?: unknown | null;
}

// Dynamic tool call (codex asks the host to run a host-registered tool).
export interface DynamicToolCallParams {
  threadId: string;
  turnId: string;
  callId: string;
  tool: string;
  arguments: unknown;
  namespace?: string;
}

export interface DynamicToolCallResponse {
  /** MCP-style content blocks expected back. */
  content?: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
}
