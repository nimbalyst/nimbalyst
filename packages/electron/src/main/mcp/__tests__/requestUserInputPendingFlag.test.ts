// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { ipcMain } from 'electron';
import { handleRequestUserInput } from '../tools/interactiveToolHandlers';
import { countLiveInteractivePrompts } from '../tools/interactivePromptLiveness';
import { getRequestUserInputFallbackResponseChannel, getRequestUserInputResponseChannel } from '../tools/interactivePromptFallback';

const pending = vi.hoisted(() => vi.fn(async (_sessionId: string, _on: boolean, _kind?: string) => {}));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return { ipcMain: new EventEmitter(), BrowserWindow: { getAllWindows: () => [] } };
});
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: async () => ({ provider: 'openai-codex' }) },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({
  AgentMessagesRepository: { listTail: async () => [] },
}));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({
  getSessionStateManager: () => ({ updateActivity: async () => {}, isSessionActive: () => true }),
}));
vi.mock('../tools/codexToolCallResolver', () => ({
  extractToolUseIdFromMcpRequest: (request: { id: string }) => request.id,
  resolveToolUseIdFromMcpRequest: async (request: { id: string }) => request.id,
  resolveRequestUserInputPromptTargets: (id: string) => ({ waiterPromptIds: [id] }),
}));
vi.mock('../tools/interactivePromptTranscript', () => ({ persistInteractivePromptToolResult: async () => {} }));
vi.mock('../../services/ai/questionTerminalResultLookup', () => ({ isInteractivePromptClosed: async () => false }));
vi.mock('../../services/ai/pendingPromptPersistence', () => ({ setSessionPendingPrompt: pending }));
vi.mock('../../services/NotificationService', () => ({ notificationService: { showBlockedNotification: vi.fn() } }));

// The same module also handles permissions and commits. Keep their desktop services out of this test.
vi.mock('../../utils/privateSettingsStore', () => ({ default: class {} }));
vi.mock('../mcpWorkspaceResolver', () => ({ findWindowIdForWorkspacePath: async () => undefined }));
vi.mock('../../services/ClaudeSettingsManager', () => ({}));
vi.mock('../../services/PermissionService', () => ({}));
vi.mock('../../services/SessionCommitService', () => ({}));
vi.mock('../../database/PGLiteDatabaseWorker', () => ({ database: { query: vi.fn() } }));
vi.mock('@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository', () => ({}));
vi.mock('../tools/askUserQuestionHandler', () => ({ handleAskUserQuestion: vi.fn() }));
vi.mock('../tools/promptResponsePoll', () => ({}));
vi.mock('../../services/ai/claudeCliToolPermission', () => ({}));
vi.mock('../../services/ai/claudeCliPermissionCache', () => ({}));
vi.mock('../../services/ai/claudeCliUserPromptLog', () => ({}));
vi.mock('../../services/ai/CommitProposalExecution', () => ({}));
vi.mock('../../services/commitOutcomeCheck', () => ({}));
vi.mock('../../services/gitCommitProposalTarget', () => ({}));
vi.mock('../../services/gitEnv', () => ({}));

it('clears the pending flag only after the last form settles, including an async fallback', async () => {
  const sid = 'parallel-forms';
  const controller = new AbortController();
  const open = (id: string) => handleRequestUserInput(
    { fields: [{ id: 'ok', label: 'Continue?', type: 'confirm' }] }, sid, undefined, { id }, { signal: controller.signal },
  );
  const fallback = getRequestUserInputFallbackResponseChannel(sid);
  const first = open('first');
  const last = open('last');
  try {
    await vi.waitFor(() => expect(ipcMain.listenerCount(fallback)).toBe(2));
    ipcMain.emit(getRequestUserInputResponseChannel(sid, 'first'), null, { cancelled: true });
    await first;
    expect(countLiveInteractivePrompts(sid)).toBe(1);
    expect(pending).not.toHaveBeenCalledWith(sid, false);

    ipcMain.emit(fallback, null, { promptId: 'different-card', answers: {} });
    await last;
    expect(countLiveInteractivePrompts(sid)).toBe(0);
    expect(pending).toHaveBeenLastCalledWith(sid, false);
  } finally {
    controller.abort();
  }
});
