/** Production wiring for ProjectAskService. */
import { randomUUID } from 'crypto';
import { existsSync } from 'fs';
import { replaceDeprecatedSelection } from '@nimbalyst/runtime/ai/retiredProviders';
import { ModelIdentifier, type AIProviderType, type PromptProvenance } from '@nimbalyst/runtime/ai/server/types';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { database } from '../../database/PGLiteDatabaseWorker';
import { setProjectAskTools } from '../../mcp/projectAskTools';
import { logger } from '../../utils/logger';
import { getDefaultAIModel } from '../../utils/store';
import type { DriveReason } from '../ai/QueueDriveService';
import { listProjectsAcceptingFrom } from '../agentInboundProjects';
import { setProjectPromptPermission } from './projectPromptPermission';
import { sameWorkspaceIdentity } from '../../utils/workspaceIdentity';
import { BrowserWindow } from 'electron';
import { getPermissionService, resolveWorkspacePathForPermissions } from '../PermissionService';
import { getQueuedPromptsStore } from '../RepositoryManager';
import { broadcastSessionCreated } from '../session/broadcastSessionCreated';
import { readInputs, readOutputs } from './askedTurn';
import { LIST_ASKED_BY_SQL, ProjectAskService, type ProjectAskSession, type SettledEvent } from './ProjectAskService';

/** The slice of AIService this service drives. */
export interface ProjectAskQueue {
  publishQueueStateToSync?(sessionId: string): Promise<void>;
  queuePromptForSession(sessionId: string, prompt: string, attachments: undefined, context: { promptProvenance: PromptProvenance }): Promise<{ id: string }>;
  driveQueuedPrompts(sessionId: string, workspacePath: string, reason: DriveReason): Promise<{ kind: string }>;
  isProviderEnabledForWorkspace(provider: string, workspacePath?: string): boolean;
}

const SETTLED: Partial<Record<string, SettledEvent>> = {
  'session:completed': 'completed',
  'session:error': 'error',
  'session:interrupted': 'interrupted',
};

/**
 * The asking session's model, as create_session does, so a question is billed
 * where the user already runs. The app default when the asked project has that
 * provider turned off.
 */
export function selectAskModel(
  source: Pick<ProjectAskSession, 'provider' | 'model'>,
  defaultModel: string | undefined,
  isEnabled: (provider: string) => boolean,
): { provider: AIProviderType; model: string } {
  const fallback = defaultModel && ModelIdentifier.tryParse(defaultModel) ? defaultModel : 'claude-code:opus';
  const candidates = [
    { provider: source.provider ?? undefined, model: source.model ?? undefined },
    { provider: undefined, model: fallback },
  ].flatMap(({ provider, model }) => {
    const resolvedProvider = provider ?? (model ? ModelIdentifier.tryParse(model)?.provider : undefined);
    if (!resolvedProvider) return [];
    const resolvedModel = model ?? ModelIdentifier.getDefaultModelId(resolvedProvider as AIProviderType);
    const selection = replaceDeprecatedSelection(resolvedProvider, resolvedModel);
    return [{ provider: selection.provider as AIProviderType, model: selection.model ?? resolvedModel }];
  });
  const usable = candidates.find(({ provider }) => isEnabled(provider));
  if (!usable) throw new Error('Neither this session\'s AI provider nor the default one is turned on in that project.');
  return usable;
}

let unsubscribe: (() => void) | null = null;

export function startProjectAskService(ai: ProjectAskQueue): void {
  const service = new ProjectAskService({
    getSession: (id) => AISessionsRepository.get(id) as Promise<ProjectAskSession | null>,
    listAskedBy: async (sourceSessionId) =>
      (await database.query<{ id: string }>(LIST_ASKED_BY_SQL, [sourceSessionId])).rows,
    createSession: async ({ workspacePath, title, metadata, source }) => {
      const id = randomUUID();
      const { provider, model } = selectAskModel(source, getDefaultAIModel(), (candidate) =>
        ai.isProviderEnabledForWorkspace(candidate, workspacePath));
      // Top level, with no parent or creator: those link sessions of one project.
      await AISessionsRepository.create({
        id, provider, model, title, metadata,
        workspaceId: workspacePath,
        agentRole: 'standard',
        hasBeenNamed: false,
      } as Parameters<typeof AISessionsRepository.create>[0]);
      broadcastSessionCreated({ workspacePath, sessionId: id });
      return id;
    },
    setProjectAsk: (id, projectAsk) =>
      AISessionsRepository.updateMetadata(id, { metadata: { projectAsk } } as Parameters<typeof AISessionsRepository.updateMetadata>[1]),
    listInputs: (id) => readInputs(database, id),
    listOutputs: (id, turn, limit) => readOutputs(database, id, turn, limit),
    promptStatus: async (id) => (await getQueuedPromptsStore().get(id))?.status ?? null,
    queuePrompt: async (id, prompt, promptProvenance) =>
      (await ai.queuePromptForSession(id, prompt, undefined, { promptProvenance })).id,
    drive: (id, workspacePath) => ai.driveQueuedPrompts(id, workspacePath, 'project-ask'),
    isActive: (id) => {
      const state = getSessionStateManager().getSessionState(id);
      return !!state && (state.isStreaming || state.status === 'running' || state.status === 'waiting_for_input');
    },
    projectsAccepting: listProjectsAcceptingFrom,
    isTrusted: async (projectPath) =>
      getPermissionService().getPermissionMode(await resolveWorkspacePathForPermissions(projectPath)) !== null,
    folderExists: existsSync,
    now: Date.now,
    logError: (message, error) => logger.main.error(message, error),
  });
  setProjectAskTools(service);
  setProjectPromptPermission(async (sessionId, sourceId) => {
    const target = await AISessionsRepository.get(sessionId);
    const source = await AISessionsRepository.get(sourceId);
    const state = target?.metadata?.projectAsk as { sourceSessionId?: string } | undefined;
    if (!target?.workspacePath || !source?.workspacePath || source.isArchived || target.isArchived || state?.sourceSessionId !== sourceId) return () => false;
    const targetPath = target.workspacePath;
    const sourcePath = source.workspacePath;
    const trustPath = await resolveWorkspacePathForPermissions(targetPath);
    return () => getPermissionService().getPermissionMode(trustPath) !== null
      && listProjectsAcceptingFrom(sourcePath).some(path => sameWorkspaceIdentity(path, targetPath));
  }, async id => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('ai:queuedPromptsReceived', { sessionId: id });
    }
    await ai.publishQueueStateToSync?.(id);
    await service.onSessionSettled(id, 'error');
  });
  unsubscribe?.();
  unsubscribe = getSessionStateManager().subscribe((event) => {
    const outcome = SETTLED[event.type];
    if (outcome) void service.onSessionSettled(event.sessionId, outcome);
  });
}
