import { BrowserWindow } from "electron";
import { resolve } from 'node:path';
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { extensionMcpToolFullName, isEligibleExtensionTranscriptWidget, sanitizeExtensionMcpToolName } from '@nimbalyst/runtime/ai/server/services/mcpTopology';
import { findWindowIdForWorkspacePath, getAvailableBackendTools, getAvailableExtensionTools, documentStateBySession } from "../mcpWorkspaceResolver";
import { requestFromRenderer } from "../rendererRequest";
import type { InteractivePromptCallExtra } from "./interactivePromptKeepalive";
import { awaitExtensionToolAnswer, cancelledExtensionToolResult, prepareExtensionToolWait, resolveInteractiveExtensionToolCallId, supportsInteractiveExtensionTools } from './extensionToolInteractions';
import {
  forgetBrowserAlias,
  handleAgentBrowserOpenSession,
  isBrowserExtensionTool,
  scopeAgentBrowserToolCall,
} from "./agentBrowserTabs";

type McpToolResult = {
  content: Array<{ type: string; text: string }>;
  isError: boolean;
  structuredContent?: Record<string, unknown>;
};

export async function handleExtensionTool(
  toolName: string,
  originalName: string,
  args: any,
  sessionId: string | undefined,
  workspacePath: string | undefined,
  expectedExtensionId?: string,
  request?: unknown,
  extra?: InteractivePromptCallExtra,
): Promise<McpToolResult> {
  // Stop/archive can arrive while the catalog, window routing or session row
  // is being read. Keep the intent until the call returns or takes a waiter.
  const intent = sessionId && request ? prepareExtensionToolWait(sessionId) : undefined;
  try {
    return await executeExtensionTool(toolName, originalName, args, sessionId, workspacePath, expectedExtensionId, request, extra, intent);
  } finally {
    intent?.dispose();
  }
}

async function executeExtensionTool(
  toolName: string,
  originalName: string,
  args: any,
  sessionId: string | undefined,
  workspacePath: string | undefined,
  expectedExtensionId: string | undefined,
  request: unknown,
  extra: InteractivePromptCallExtra | undefined,
  intent: ReturnType<typeof prepareExtensionToolWait> | undefined,
): Promise<McpToolResult> {
  // Check if this is an extension tool - use session-specific state
  const currentDocState = sessionId
    ? documentStateBySession.get(sessionId)
    : undefined;
  const allTools = await getAvailableExtensionTools(
    workspacePath,
    currentDocState?.filePath
  );

  const extensionTools = expectedExtensionId ? allTools.filter(tool => tool.extensionId === expectedExtensionId) : allTools;

  // Tool names may have been sanitized (dots replaced with underscores) for
  // providers that don't accept dots. Try the incoming name first, then
  // fall back to reversing common sanitization patterns.
  let extensionTool = extensionTools.find((t) => t.name === toolName);
  if (!extensionTool) {
    // Try matching with dots restored (e.g., "automations_list" -> "automations.list")
    // Extension tools use "prefix.action" format, so try replacing the first
    // underscore after a namespace-like prefix with a dot
    for (const tool of extensionTools) {
      if (tool.name.includes('.') && tool.name.replace(/\./g, '_') === toolName) {
        extensionTool = tool;
        break;
      }
    }
  }
  if (!extensionTool) {
    throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${originalName}`);
  }

  // Execute extension tool via IPC to renderer
  if (!workspacePath) {
    return {
      content: [
        { type: "text", text: `Error: workspacePath is required to execute extension tools` },
      ],
      isError: true,
    };
  }

  // Find the correct window for this workspace (resolves worktree paths to parent project)
  const windowId = await findWindowIdForWorkspacePath(workspacePath);
  if (!windowId) {
    return {
      content: [
        { type: "text", text: `Error: No window found for workspace: ${workspacePath}` },
      ],
      isError: true,
    };
  }

  const targetWindow = BrowserWindow.fromId(windowId);
  if (!targetWindow) {
    return {
      content: [{ type: "text", text: `Error: Window no longer exists` }],
      isError: true,
    };
  }
  if (extensionTool.interactive) intent?.bind(extensionTool.extensionId, targetWindow);

  // Open agent browser sessions as real browser tabs in the workspace window
  // (issue #1728) unless the caller explicitly asked for headless without
  // foreground, and resolve self-chosen sessionId aliases for all browser.* tools.
  let toolArgs = args || {};
  const isBrowserTool = isBrowserExtensionTool(extensionTool);
  const rawBrowserSessionId =
    isBrowserTool && typeof toolArgs.sessionId === "string"
      ? toolArgs.sessionId
      : undefined;
  if (isBrowserTool && extensionTool.name === "browser.open_session") {
    const handled = await handleAgentBrowserOpenSession({
      args: toolArgs,
      agentSessionId: sessionId,
      workspacePath,
      targetWindow,
    });
    if (handled) return handled;
  }
  if (isBrowserTool) {
    // An agent can only reach browser sessions of its own project (#1728).
    const scoped = await scopeAgentBrowserToolCall({
      toolName: extensionTool.name,
      args: toolArgs,
      agentSessionId: sessionId,
      workspacePath,
      activeFilePath: currentDocState?.filePath,
    });
    if ("result" in scoped) return scoped.result;
    toolArgs = scoped.args;
  }

  // Prefer filePath from tool args (agent targeting a specific file) over session state
  const activeFilePath = toolArgs?.filePath || currentDocState?.filePath;
  const TOOL_TIMEOUT_MS = 30000;
  const interactiveSession = extensionTool.interactive && sessionId && request ? await AISessionsRepository.get(sessionId) : undefined;
  const interactive = interactiveSession && supportsInteractiveExtensionTools(interactiveSession.provider);
  const timeoutMs = typeof extensionTool.interactive === 'object' ? extensionTool.interactive.timeoutMs : undefined;
  const toolError = (text: string): McpToolResult => ({ content: [{ type: 'text', text }], isError: true });
  if (interactive && intent?.reason) return cancelledExtensionToolResult(intent.reason);
  if (!interactive) intent?.dispose();
  if (interactive && timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)) {
    return toolError('An interactive tool timeout must be a positive safe integer in milliseconds.');
  }
  if (interactive && !isEligibleExtensionTranscriptWidget(extensionTool.extensionId, !!extensionTool.hasTranscriptWidget, 1)) {
    return toolError('This interactive tool does not have an eligible transcript widget.');
  }
  if (interactiveSession?.isArchived && interactive) return cancelledExtensionToolResult('session-archived');
  if (interactive && targetWindow.isDestroyed()) return cancelledExtensionToolResult('window-closed');

  // Send IPC to renderer to execute the tool.
  // Use the extension's original name (may contain dots) since the
  // renderer matches against the name defined in extension code.
  const outcome = await requestFromRenderer<any>(
    targetWindow,
    "mcp:executeExtensionTool",
    {
      toolName: extensionTool.name,
      args: toolArgs,
      context: {
        workspacePath,
        activeFilePath,
        ...(expectedExtensionId || interactive ? { expectedExtensionId: expectedExtensionId ?? extensionTool.extensionId } : {}),
      },
    },
    { timeoutMs: TOOL_TIMEOUT_MS, resultChannelPrefix: "mcp-extension-result" }
  );

  if (interactive && intent?.reason) {
    return cancelledExtensionToolResult(intent.reason);
  }

  if (outcome.status === "timedOut") {
    console.error(`[MCP Server] Extension tool timed out:`, {
      toolName,
      timeoutMs: TOOL_TIMEOUT_MS,
      activeFilePath,
    });

    const timeoutMessage = [
      `Extension Tool Timeout`,
      `  Tool: ${toolName}`,
      `  Timeout: ${TOOL_TIMEOUT_MS / 1000}s`,
      ``,
      `The tool did not respond in time. This could mean:`,
      `1. The tool is performing a long-running operation`,
      `2. The tool is stuck in an infinite loop`,
      `3. There was a silent error in the tool handler`,
      ``,
      `Check the extension logs for more details.`,
    ].join("\n");

    return {
      content: [{ type: "text", text: timeoutMessage }],
      isError: true,
    };
  }

  const result = outcome.response;
  const hasExplicitSuccess = typeof result?.success === "boolean";
  const hasError = !!result?.error;
  const success = interactive ? result?.success === true && !hasError : hasExplicitSuccess ? result.success : !hasError;

  if (success && extensionTool.name === "browser.close_session" && rawBrowserSessionId) {
    forgetBrowserAlias(sessionId, rawBrowserSessionId);
  }

  // Extract enhanced error details if available
  const extensionId = result?.extensionId;
  const resultToolName = result?.toolName;
  const stack = result?.stack;
  const errorContext = result?.errorContext;

  let responseText: string;
  if (success && interactive && interactiveSession && sessionId) {
    try {
      const session = await AISessionsRepository.get(sessionId);
      if (!session || session.isArchived) {
        return cancelledExtensionToolResult('session-archived');
      }
      if (!session.workspacePath || ![session.workspacePath, session.worktreePath, session.worktreeProjectPath]
        .some(path => path && resolve(path) === resolve(workspacePath))) {
        return toolError('The interactive extension tool requires the workspace of its own session.');
      }
      const callId = resolveInteractiveExtensionToolCallId(interactiveSession.provider, request);
      if (!callId) return toolError('The MCP provider did not supply a transcript tool call ID for this interactive tool.');
      const dispatchName = sanitizeExtensionMcpToolName(extensionTool.name);
      const [currentTools, backendTools] = await Promise.all([
        getAvailableExtensionTools(workspacePath, activeFilePath), getAvailableBackendTools(workspacePath, activeFilePath),
      ]);
      const candidates = currentTools.filter(tool => sanitizeExtensionMcpToolName(tool.name) === dispatchName);
      if (intent?.reason) return cancelledExtensionToolResult(intent.reason);
      const current = candidates.find(tool => tool.extensionId === extensionTool.extensionId && tool.interactive);
      if (!current) {
        return cancelledExtensionToolResult('extension-disabled');
      }
      if (!isEligibleExtensionTranscriptWidget(current.extensionId, !!current.hasTranscriptWidget, candidates.length,
        backendTools.some(tool => sanitizeExtensionMcpToolName(tool.name) === dispatchName))) {
        return toolError('This interactive tool does not have a unique transcript widget.');
      }
      const answer = awaitExtensionToolAnswer({
        sessionId, workspacePath, projectPath: session.workspacePath, provider: interactiveSession.provider, window: targetWindow,
        extensionId: extensionTool.extensionId, toolName: extensionMcpToolFullName(extensionTool.extensionId, extensionTool.name),
        request, extra, callId, timeoutMs, args: args ?? {}, presented: result,
      });
      intent?.dispose();
      return await answer;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[MCP Server] Failed to complete extension tool wait:', message);
      return toolError(message);
    }
  }
  if (success) {
    if (result?.message) {
      responseText = result.message;
      if (result?.data) {
        responseText += "\n\nData: " + JSON.stringify(result.data, null, 2);
      }
    } else {
      const dataToShow = { ...result };
      delete dataToShow.success;
      delete dataToShow.message;
      delete dataToShow.extensionId;
      delete dataToShow.toolName;
      delete dataToShow.stack;
      delete dataToShow.errorContext;
      responseText = JSON.stringify(dataToShow, null, 2);
    }
  } else {
    // Build detailed error message for Claude Code
    const errorParts: string[] = [];

    if (extensionId || resultToolName) {
      errorParts.push(`Extension Tool Error`);
      if (extensionId) errorParts.push(`  Extension: ${extensionId}`);
      if (resultToolName) errorParts.push(`  Tool: ${resultToolName}`);
      errorParts.push("");
    }

    errorParts.push(
      `Error: ${result?.error || result?.message || "Tool execution failed"}`
    );

    if (stack) {
      const truncatedStack = stack.split("\n").slice(0, 8).join("\n");
      errorParts.push("");
      errorParts.push("Stack trace:");
      errorParts.push(truncatedStack);
      if (stack.split("\n").length > 8) {
        errorParts.push("  ... (truncated)");
      }
    }

    if (errorContext && Object.keys(errorContext).length > 0) {
      errorParts.push("");
      errorParts.push("Context:");
      for (const [key, value] of Object.entries(errorContext)) {
        if (value !== undefined && value !== null) {
          const valueStr =
            typeof value === "object" ? JSON.stringify(value) : String(value);
          errorParts.push(`  ${key}: ${valueStr}`);
        }
      }
    }

    responseText = errorParts.join("\n");
  }

  return {
    content: [{ type: "text", text: responseText }],
    isError: !success,
  };
}
