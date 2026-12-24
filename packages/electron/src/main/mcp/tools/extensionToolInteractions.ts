import { randomUUID } from 'node:crypto';
import { BrowserWindow, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { parseCodexToolLookupId } from '@nimbalyst/runtime/ai/server/toolLookupIds';
import { TranscriptMigrationRepository } from '@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository';
import {
  extensionToolAnswerText,
  type ExtensionToolCallIdentity, type ExtensionToolPresented,
} from '@nimbalyst/runtime/ai/server/transcript/parsers/extensionToolRows';
import { getDatabase } from '../../database/initialize';
import { setSessionPendingPrompt } from '../../services/ai/pendingPromptPersistence';
import { hasOpenPrompts } from '../../services/ai/openPromptRegistry';
import { onSubtreeArchive } from '../../services/sessionHierarchy';
import { runWhenFirstUsable } from '../../services/startupMaintenanceGate';
import { safeHandle, safeOn } from '../../utils/ipcRegistry';
import { getExtensionEnabled, getExtensionSettings } from '../../utils/store';
import { findWindowByWorkspace } from '../../window/WindowManager';
import { findWindowIdForWorkspacePath } from '../mcpWorkspaceResolver';
import { extractCodexTurnMetadataFromRequest, extractToolUseIdFromMcpRequest } from './codexToolCallResolver';
import { extensionToolJson, ExtensionToolWaits } from './extensionToolWaits';
import { appendExtensionToolRow, readExtensionToolResponse, reconcileExtensionToolRows } from './extensionToolPersistence';
import { applyInteractivePromptSettleTurnState } from './interactivePromptSettleState';
import { clearLiveInteractivePrompt, hasLiveInteractivePrompt, noteLiveInteractivePrompt } from './interactivePromptLiveness';
import type { InteractivePromptCallExtra } from './interactivePromptKeepalive';

const report = (error: unknown) => console.error('[MCP Server] Extension tool wait:', error);
let settingsPoll: ReturnType<typeof setInterval> | undefined;

interface InvocationOwner { sessionId: string; extensionId?: string; owner?: object }
interface PreparingWait extends InvocationOwner {
  reason?: string;
  withdrawals: Array<{ matches: (input: InvocationOwner) => boolean; reason: string }>;
}
const preparing = new Set<PreparingWait>();

export function prepareExtensionToolWait(sessionId: string) {
  const intent: PreparingWait = { sessionId, withdrawals: [] };
  const closed = () => { intent.reason ??= 'window-closed'; };
  let window: BrowserWindow | undefined;
  preparing.add(intent);
  return {
    get reason() { return intent.reason; },
    bind(extensionId: string, target: BrowserWindow) {
      window = target;
      intent.extensionId = extensionId;
      if (target.isDestroyed()) closed();
      else {
        intent.owner = target.webContents;
        target.once('closed', closed);
      }
      intent.reason ??= intent.withdrawals.find(withdrawal => withdrawal.matches(intent))?.reason;
      intent.withdrawals.length = 0;
      watchExtensionEnablement();
    },
    dispose() { preparing.delete(intent); window?.removeListener('closed', closed); },
  };
}

function cancelInvocationsWhere(matches: (input: InvocationOwner) => boolean, reason: string, needsToolOwner = false): void {
  for (const intent of preparing) {
    if (intent.reason) continue;
    if (matches(intent)) intent.reason = reason;
    else if (needsToolOwner && !intent.owner) intent.withdrawals.push({ matches, reason });
  }
  waits.cancelWhere(wait => matches({ sessionId: wait.sessionId, extensionId: wait.row.extensionId, owner: wait.owner }), reason);
}

function watchExtensionEnablement(): void {
  if (settingsPoll) return;
  // A persisted toggle can come from a different window or from IPC without a
  // renderer unload. Consult the cached settings only while there are waits.
  settingsPoll = setInterval(() => {
    if (!waits.hasWaits() && preparing.size === 0) {
      clearInterval(settingsPoll);
      settingsPoll = undefined;
      return;
    }
    try {
      const settings = getExtensionSettings();
      cancelInvocationsWhere(wait => !!wait.extensionId && settings[wait.extensionId]?.enabled === false, 'extension-disabled');
    } catch (error) {
      report(error);
    }
  }, 1_000);
  settingsPoll.unref?.();
}

const waits = new ExtensionToolWaits({
  append: (sessionId, row) => appendExtensionToolRow(getDatabase(), sessionId, row),
  readResponse: (sessionId, waitId, notBefore) => readExtensionToolResponse(getDatabase(), sessionId, waitId, notBefore),
  async canPresent({ sessionId, provider, row }) {
    if (!provider) return false;
    let misses = 0;
    for (const attempt of [0, 1]) {
      if (attempt > 0) await new Promise<void>(resolve => setTimeout(resolve, 75));
      try {
        const event = await TranscriptMigrationRepository.getService().findToolCallByProviderId(
          sessionId, `extension-wait:${row.waitId}`, provider,
        );
        if (event) return true;
        misses++;
      } catch (error) {
        console.warn('[MCP Server] Extension tool projection check failed:', error);
      }
    }
    // An unreadable projection does not prove missing data. The main-owned
    // wait list gives the transcript a Cancel action even without a row.
    return misses === 2 ? false : undefined;
  },
  changed({ sessionId, owner }) {
    const contents = owner as WebContents;
    if (!contents.isDestroyed()) {
      contents.send('mcp:extension-tool-waits-changed', sessionId);
      contents.send('transcript:session-reparsed', { sessionId });
    }
  },
  pending({ sessionId, provider, projectPath, owner }, pending, answer) {
    const stateManager = getSessionStateManager();
    const persistPending = (value: boolean) => {
      void setSessionPendingPrompt(sessionId, value, 'decision').then(() => {
        const contents = owner as WebContents;
        if (projectPath && !contents.isDestroyed()) contents.send('sessions:refresh-list', { sessionId, workspacePath: projectPath });
      }).catch(report);
    };
    if (pending) {
      const alreadyWaiting = hasLiveInteractivePrompt(sessionId);
      noteLiveInteractivePrompt(sessionId);
      if (alreadyWaiting) return;
      persistPending(true);
      void stateManager.updateActivity({ sessionId, status: 'waiting_for_input' }).catch(report);
    } else {
      clearLiveInteractivePrompt(sessionId);
      if (hasLiveInteractivePrompt(sessionId) || hasOpenPrompts(sessionId)) return;
      persistPending(false);
      if (answer && (answer.status === 'submitted' || ![
        'aborted', 'session-stopped', 'session-archived', 'window-closed',
      ].includes(answer.reason ?? ''))) {
        void applyInteractivePromptSettleTurnState({ sessionId, isCliSession: provider === 'claude-code-cli', stateManager }).catch(report);
      }
    }
  },
});

export function resolveInteractiveExtensionToolCallId(provider: string, request: unknown): string | undefined {
  // A transport sequence number can repeat across connections and is absent
  // from the provider transcript. Only call-specific metadata is usable.
  const params = (request as { params?: unknown } | undefined)?.params;
  if (provider === 'antigravity-gemini-agent') return `extension-gemini-${randomUUID()}`;
  const id = extractToolUseIdFromMcpRequest({ params });
  return id && (parseCodexToolLookupId(id)?.itemId ?? id);
}

export function supportsInteractiveExtensionTools(provider: string): boolean {
  return ['claude-code', 'claude-code-cli', 'openai-codex', 'antigravity-gemini-agent'].includes(provider);
}

export async function awaitExtensionToolAnswer(input: {
  sessionId: string; workspacePath: string; projectPath: string; provider: string; window: BrowserWindow;
  callId: string; extensionId: string; toolName: string; args: Record<string, unknown>; presented: unknown;
  timeoutMs?: number; request?: unknown; extra?: InteractivePromptCallExtra;
}) {
  const { sessionId, workspacePath, projectPath, provider, window, callId, extensionId, toolName, timeoutMs, request, extra } = input;
  if (window.isDestroyed()) return cancelledExtensionToolResult('window-closed');
  if (extra?.signal?.aborted) return cancelledExtensionToolResult('aborted');
  if (!getExtensionEnabled(extensionId)) return cancelledExtensionToolResult('extension-disabled');
  const row: ExtensionToolPresented = {
    type: 'extension_tool_presented', version: 1, waitId: randomUUID(), callId, extensionId, toolName,
    arguments: extensionToolJson(input.args) as ExtensionToolPresented['arguments'],
    presented: extensionToolJson(input.presented, undefined, true),
    ...codexInvocationMetadata(provider, request),
  };
  const pending = waits.wait({
    sessionId, workspacePath, projectPath, provider, row, timeoutMs, request, extra, owner: window.webContents,
    onWindowClosed(closed) {
      window.once('closed', closed);
      return () => { window.removeListener('closed', closed); };
    },
  });
  watchExtensionEnablement();
  const answer = await pending;
  return {
    content: [{ type: 'text', text: extensionToolAnswerText(answer) }], isError: false,
    structuredContent: { ...answer, ...(answer.status === 'cancelled' && { cancelled: true }), extensionToolCallId: callId },
  };
}

function codexInvocationMetadata(provider: string, request: unknown) {
  if (provider !== 'openai-codex') return {};
  const codexTurnId = extractCodexTurnMetadataFromRequest(request)?.turnId;
  const params = (request as { params?: unknown } | undefined)?.params;
  const id = extractToolUseIdFromMcpRequest({ params });
  return { codexTurnId, ...(id && parseCodexToolLookupId(id) && { codexEditGroupId: id }) };
}

export function cancelledExtensionToolResult(reason: string) {
  return {
    content: [{ type: 'text', text: extensionToolAnswerText({ status: 'cancelled', reason }) }],
    isError: false,
    structuredContent: { status: 'cancelled', cancelled: true, reason },
  };
}

async function ownsWait(event: IpcMainInvokeEvent, sessionId: string, identity: ExtensionToolCallIdentity): Promise<boolean> {
  if (typeof sessionId !== 'string' || !identity || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) return false;
  const workspace = waits.getAwaitingWorkspace(sessionId, identity, event.sender);
  if (!workspace) return false;
  if (!getExtensionEnabled(identity.extensionId)) {
    waits.cancelWhere(wait => wait.row.extensionId === identity.extensionId, 'extension-disabled');
    return false;
  }
  const windowId = await findWindowIdForWorkspacePath(workspace);
  return windowId !== null && !event.sender.isDestroyed() && BrowserWindow.fromWebContents(event.sender)?.id === windowId &&
    waits.isAwaiting(sessionId, identity, event.sender);
}

let initialized = false;

export function initializeExtensionToolInteractions(): void {
  if (initialized) return;
  initialized = true;
  safeHandle('mcp:extension-tool-waits', (event, sessionId) => {
    if (typeof sessionId !== 'string' || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) return [];
    return waits.listAwaiting(sessionId, event.sender);
  });
  safeHandle('mcp:extension-tool-awaiting', ownsWait);
  safeHandle('mcp:extension-tool-submit', async (event, sessionId, identity, value) => {
    return { accepted: await ownsWait(event, sessionId, identity) && await waits.submit(sessionId, identity, event.sender, value) };
  });
  safeHandle('mcp:extension-tool-cancel', async (event, sessionId, identity, reason) => {
    return { accepted: await ownsWait(event, sessionId, identity) && await waits.cancel(sessionId, identity, event.sender, reason) };
  });
  safeOn('mcp:extension-tool-withdrawn', (event, extensionId, reason) => {
    if (event.senderFrame !== event.sender.mainFrame || typeof extensionId !== 'string') return;
    if (reason !== 'extension-reloaded' && reason !== 'extension-disabled') return;
    const disabledGlobally = reason === 'extension-disabled' && !getExtensionEnabled(extensionId);
    cancelInvocationsWhere(wait => (disabledGlobally || wait.owner === event.sender) && wait.extensionId === extensionId, reason, true);
  });
  getSessionStateManager().subscribe(event => {
    if (event.type === 'session:interrupted' || event.type === 'session:completed' || event.type === 'session:error') {
      cancelInvocationsWhere(wait => wait.sessionId === event.sessionId, 'session-stopped');
    }
  });
  onSubtreeArchive(async (sessionIds, archived) => {
    if (archived) {
      const ids = new Set(sessionIds);
      cancelInvocationsWhere(wait => ids.has(wait.sessionId), 'session-archived');
    }
  });
  runWhenFirstUsable('extension-tool-waits', reconcileExtensionToolWaits);
}

async function reconcileExtensionToolWaits(): Promise<void> {
  await reconcileExtensionToolRows(getDatabase(), (sessionId, row) => waits.reconcileOrphan(sessionId, row), (sessionId, workspacePath) => {
    // Startup maintenance can run after the first renderer has loaded history.
    const window = findWindowByWorkspace(workspacePath);
    if (window && !window.isDestroyed()) window.webContents.send('transcript:session-reparsed', { sessionId });
  }, report);
}
