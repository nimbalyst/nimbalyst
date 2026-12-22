// @vitest-environment node
/** The production wiring over real SQLite stores and the real session-state feed. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ query: null as any, queue: null as any }));
vi.mock('../../../database/PGLiteDatabaseWorker', () => ({ database: { query: (...args: unknown[]) => h.query(...args) } }));
vi.mock('../../RepositoryManager', () => ({ getQueuedPromptsStore: () => h.queue }));
vi.mock('../../PermissionService', () => ({
  getPermissionService: () => ({ getPermissionMode: () => 'ask' }),
  resolveWorkspacePathForPermissions: async (p: string) => p,
}));
vi.mock('../../agentInboundProjects', () => ({ listProjectsAcceptingFrom: () => [askedProject] }));
vi.mock('../../session/broadcastSessionCreated', () => ({ broadcastSessionCreated: vi.fn() }));

import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { AgentMessagesRepository } from '@nimbalyst/runtime/storage/repositories/AgentMessagesRepository';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { SQLiteDatabase } from '../../../database/sqlite/SQLiteDatabase';
import { createSQLiteStoreAdapter } from '../../../database/sqlite/SQLiteStoreAdapter';
import { dispatchProjectAskTool } from '../../../mcp/projectAskTools';
import { createPGLiteAgentMessagesStore } from '../../PGLiteAgentMessagesStore';
import { createPGLiteQueuedPromptsStore } from '../../PGLiteQueuedPromptsStore';
import { createPGLiteSessionStore } from '../../PGLiteSessionStore';
import { isProjectAskPrompt } from '../../ai/queueDriveAttempt';
import { startProjectAskService } from '../startProjectAskService';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'project-ask-')));
const askingProject = path.join(root, 'asking');
const askedProject = path.join(root, 'asked');
let db: SQLiteDatabase;
let useStores = () => {};

beforeAll(async () => {
  fs.mkdirSync(askingProject);
  fs.mkdirSync(askedProject);
  db = new SQLiteDatabase({ dbDir: path.join(root, 'db'), schemaDir: path.resolve(__dirname, '../../../database/sqlite/schemas'), sampleRate: 0 });
  await db.initialize();
  const adapter = createSQLiteStoreAdapter(db);
  h.query = adapter.query.bind(adapter);
  h.queue = createPGLiteQueuedPromptsStore(adapter);
  useStores = () => {
    AISessionsRepository.setStore(createPGLiteSessionStore(adapter));
    AgentMessagesRepository.setStore(createPGLiteAgentMessagesStore(adapter));
  };
  getSessionStateManager().setDatabase(adapter as never);
});
// After test-utils/setup-ai.ts, which installs in-memory stores before each test.
beforeEach(() => useStores());
afterAll(async () => {
  await db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

it('starts a session in the asked project and returns its answer when that turn ends', async () => {
  const drives: Array<[string, string, string]> = [];
  startProjectAskService({
    queuePromptForSession: async (sessionId, prompt, _attachments, { promptProvenance }) => {
      const id = `q-${sessionId}`;
      await h.queue.create({ id, sessionId, prompt, documentContext: { promptProvenance: { ...promptProvenance, queuedPromptId: id } } });
      return { id };
    },
    driveQueuedPrompts: async (...args) => { drives.push(args); return { kind: 'dispatched' }; },
    isProviderEnabledForWorkspace: () => true,
  });
  await AISessionsRepository.create({ id: 'source', provider: 'claude-code', model: 'claude-code:opus', title: 'Source', workspaceId: askingProject } as never);

  const result = await dispatchProjectAskTool('ask_project', { project: askedProject, question: 'How?' }, { kind: 'session', sessionId: 'source', workspacePath: askingProject });
  expect(result).toMatchObject({ isError: false });
  const { requestId } = JSON.parse(result.content[0].text);
  const asked = await AISessionsRepository.get(requestId);
  expect(asked).toMatchObject({ workspacePath: askedProject, provider: 'claude-code', model: 'claude-code:opus' });
  expect(asked?.parentSessionId ?? null).toBeNull();
  expect(asked?.createdBySessionId ?? null).toBeNull();

  // The stored rows are what let a retried drive open the project's window.
  expect((await h.queue.listPending(requestId)).map(isProjectAskPrompt)).toEqual([true]);
  const row = await h.queue.claim(`q-${requestId}`);
  await getSessionStateManager().startSession({ sessionId: requestId, workspacePath: askedProject });
  const log = (direction: 'input' | 'output', content: object, metadata?: Record<string, unknown>) =>
    AgentMessagesRepository.create({ sessionId: requestId, source: 'claude-code', direction, content: JSON.stringify(content), createdAt: new Date(), hidden: false, metadata } as never);
  await log('input', { prompt: row.prompt }, { promptProvenance: row.documentContext.promptProvenance });
  await log('output', { type: 'assistant', message: { content: [{ type: 'text', text: 'With sessions.' }] } });
  // The user went on in that session before the answer was collected.
  await log('input', { prompt: 'private' }, { promptProvenance: { actor: 'human', origin: 'composer' } });
  await log('output', { type: 'assistant', message: { content: [{ type: 'text', text: 'private reply' }] } });
  await getSessionStateManager().endSession(requestId);

  await vi.waitFor(async () => expect(await h.queue.listPending('source')).toHaveLength(1));
  const [answer] = await h.queue.listPending('source');
  expect(answer.prompt).toContain('With sessions.');
  expect(answer.prompt).not.toContain('private reply');
  expect(isProjectAskPrompt(answer)).toBe(true);
  await vi.waitFor(() => expect(drives).toEqual([[requestId, askedProject, 'project-ask'], ['source', askingProject, 'project-ask']]));
});
