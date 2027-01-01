import { describe, expect, it, vi } from 'vitest';

vi.mock('../SettingsService', () => ({ getSettingsService: () => ({ get: () => 'automatic' }) }));

// FIX C: get_session_result gained an optional includeFullResponse param
// (default true, unchanged behavior). This guards the new wiring from the
// MCP tool schema down through getSessionResultJson to buildSessionResultData
// -- the truncation/compaction logic itself already existed and is covered
// by MetaAgentService.fullResponse.test.ts; this file only covers the new
// options threading.
//
// Mock surface mirrors MetaAgentService.fullResponse.test.ts.
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { create: vi.fn(), updateMetadata: vi.fn(), get: vi.fn() },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({
  AgentMessagesRepository: { list: vi.fn(), listTail: vi.fn() },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/SessionFilesRepository', () => ({
  SessionFilesRepository: { getFilesBySession: vi.fn().mockResolvedValue([]) },
}));
vi.mock('@nimbalyst/runtime/ai/server', () => ({
  ClaudeCodeProvider: { setMetaAgentServerPort: vi.fn() },
  OpenAICodexProvider: { setMetaAgentServerPort: vi.fn() },
  OpenAICodexACPProvider: { setMetaAgentServerPort: vi.fn() },
  SessionManager: class { async initialize() {} },
}));
vi.mock('@nimbalyst/runtime/ai/server/types', () => ({
  ModelIdentifier: {
    parse: (id: string) => ({ provider: id.split(':')[0], model: id.split(':')[1], combined: id }),
    tryParse: (id: string) => {
      const i = typeof id === 'string' ? id.indexOf(':') : -1;
      return i > 0 ? { provider: id.slice(0, i), model: id.slice(i + 1) } : null;
    },
    getDefaultModelId: (provider: string) => `${provider}:default`,
  },
}));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({
  getSessionStateManager: () => ({ subscribe: vi.fn() }),
}));
vi.mock('../ai/providerResolution', () => ({
  resolveExtensionAgentRef: () => null,
  isExtensionAgentProvider: () => false,
}));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../SyncManager', () => ({ getSyncProvider: () => ({ pushChange: vi.fn() }) }));
vi.mock('../../utils/ipcRegistry', () => ({ safeHandle: vi.fn() }));
vi.mock('../../utils/store', () => ({ getDefaultAIModel: () => null }));
vi.mock('../../utils/timestampUtils', () => ({ toMillis: (v: unknown) => v }));
// MetaAgentService reads the model catalog only for list_models and spawn-by-name;
// loaded for real it pulls in every provider behind the mocked `ai/server/types`.
vi.mock('../ai/agentModelCatalog', () => ({ listModelsForAgent: vi.fn(), loadAgentModelCatalog: vi.fn() }));
vi.mock('../WorktreeStore', () => ({ createWorktreeStore: vi.fn() }));
vi.mock('../GitWorktreeService', () => ({ GitWorktreeService: class {} }));
vi.mock('../../database/PGLiteDatabaseWorker', () => ({
  database: { query: vi.fn().mockResolvedValue({ rows: [] }) },
}));
vi.mock('../../database/initialize', () => ({ getDatabase: () => null }));
vi.mock('../../file/GitRefWatcher', () => ({ gitRefWatcher: {} }));
vi.mock('./ai/AIService', () => ({ AIService: class {} }));
vi.mock('../../mcp/metaAgentServer', () => ({
  setMetaAgentToolFns: vi.fn(),
}));
vi.mock('../metaAgentNotificationSignature', () => ({ computeNotificationSignature: vi.fn() }));
vi.mock('../metaAgentMessageText', () => ({
  extractMessageText: (content: unknown) => (typeof content === 'string' ? content : ''),
  extractUserPrompts: () => ['original task'],
}));
vi.mock('../ai/claudeCliLauncherSingleton', () => ({
  ClaudeCliLauncherConfig: { setMetaAgentServerPort: vi.fn() },
}));

import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { AgentMessagesRepository } from '@nimbalyst/runtime/storage/repositories/AgentMessagesRepository';
import { MetaAgentService } from '../MetaAgentService';

const SESSION_ROW = {
  id: 'child-1',
  title: 'Child: research',
  provider: 'claude-code',
  model: 'claude-code:sonnet',
  workspacePath: '/ws',
  worktreeId: null,
  metadata: null,
  createdAt: 1,
  updatedAt: 2,
};

describe('MetaAgentService.getSessionResultJson includeFullResponse (FIX C)', () => {
  it('includes fullResponse by default (no options passed -- unchanged behavior)', async () => {
    vi.mocked(AISessionsRepository.get).mockResolvedValue(SESSION_ROW as never);
    const longReport = 'R'.repeat(2000);
    vi.mocked(AgentMessagesRepository.listTail).mockResolvedValue([
      { direction: 'output', content: longReport, metadata: null },
    ] as never);

    const service = MetaAgentService.getInstance();
    const json = await (service as any).getSessionResultJson('child-1', '/ws');
    const data = JSON.parse(json);

    expect(data.fullResponse).toBe(longReport);
  });

  it('omits fullResponse (null) when includeFullResponse is explicitly false', async () => {
    vi.mocked(AISessionsRepository.get).mockResolvedValue(SESSION_ROW as never);
    const longReport = 'R'.repeat(2000);
    vi.mocked(AgentMessagesRepository.listTail).mockResolvedValue([
      { direction: 'output', content: longReport, metadata: null },
    ] as never);

    const service = MetaAgentService.getInstance();
    const json = await (service as any).getSessionResultJson('child-1', '/ws', {
      includeFullResponse: false,
    });
    const data = JSON.parse(json);

    expect(data.fullResponse).toBeNull();
    // Compact mode still returns everything else -- status/prompts/editedFiles,
    // just not the heavy full-turn text.
    expect(data.sessionId).toBe('child-1');
    expect(data.lastResponse).not.toBeNull();
  });

  it('includes fullResponse when includeFullResponse is explicitly true', async () => {
    vi.mocked(AISessionsRepository.get).mockResolvedValue(SESSION_ROW as never);
    const longReport = 'R'.repeat(2000);
    vi.mocked(AgentMessagesRepository.listTail).mockResolvedValue([
      { direction: 'output', content: longReport, metadata: null },
    ] as never);

    const service = MetaAgentService.getInstance();
    const json = await (service as any).getSessionResultJson('child-1', '/ws', {
      includeFullResponse: true,
    });
    const data = JSON.parse(json);

    expect(data.fullResponse).toBe(longReport);
  });
});

describe('MetaAgentService.getSessionResultJson errorMessage', () => {
  it('reports an error nested in a Codex task_complete row', async () => {
    vi.mocked(AISessionsRepository.get).mockResolvedValue(SESSION_ROW as never);
    vi.mocked(AgentMessagesRepository.listTail).mockResolvedValue([
      { direction: 'input', content: JSON.stringify({ prompt: 'fix it' }), metadata: null },
      {
        direction: 'output',
        content: JSON.stringify({
          type: 'task_complete',
          last_agent_message: null,
          error: { message: 'Example provider failure' },
        }),
        metadata: null,
      },
    ] as never);

    const service = MetaAgentService.getInstance();
    const json = await (service as any).getSessionResultJson('child-1', '/ws');
    const data = JSON.parse(json);

    expect(data.errorMessage).toBe('Example provider failure');
  });

  it('does not carry an earlier error into a later successful turn', async () => {
    vi.mocked(AISessionsRepository.get).mockResolvedValue(SESSION_ROW as never);
    vi.mocked(AgentMessagesRepository.listTail).mockResolvedValue([
      { direction: 'input', content: JSON.stringify({ prompt: 'first' }), metadata: null },
      {
        direction: 'output',
        content: JSON.stringify({ type: 'error', message: 'Example provider failure' }),
        metadata: null,
      },
      { direction: 'input', content: JSON.stringify({ prompt: 'second' }), metadata: null },
      {
        direction: 'output',
        content: JSON.stringify({ type: 'task_complete', last_agent_message: { text: 'All good' } }),
        metadata: null,
      },
    ] as never);

    const service = MetaAgentService.getInstance();
    const json = await (service as any).getSessionResultJson('child-1', '/ws');
    const data = JSON.parse(json);

    expect(data.errorMessage).toBeNull();
  });

  it('reports an app-server turn/failed notification error', async () => {
    vi.mocked(AISessionsRepository.get).mockResolvedValue(SESSION_ROW as never);
    vi.mocked(AgentMessagesRepository.listTail).mockResolvedValue([
      { direction: 'input', content: JSON.stringify({ prompt: 'fix it' }), metadata: null },
      {
        direction: 'output',
        content: JSON.stringify({ method: 'turn/failed', params: { error: { message: 'Example provider failure' } } }),
        metadata: { transport: 'app-server' },
      },
    ] as never);

    const service = MetaAgentService.getInstance();
    const json = await (service as any).getSessionResultJson('child-1', '/ws');
    const data = JSON.parse(json);

    expect(data.errorMessage).toBe('Example provider failure');
  });

  it('reports a plain-string error row', async () => {
    vi.mocked(AISessionsRepository.get).mockResolvedValue(SESSION_ROW as never);
    vi.mocked(AgentMessagesRepository.listTail).mockResolvedValue([
      { direction: 'input', content: JSON.stringify({ prompt: 'fix it' }), metadata: null },
      { direction: 'output', content: JSON.stringify({ type: 'error', error: 'Rate limited' }), metadata: null },
    ] as never);

    const service = MetaAgentService.getInstance();
    const json = await (service as any).getSessionResultJson('child-1', '/ws');
    const data = JSON.parse(json);

    expect(data.errorMessage).toBe('Rate limited');
  });
});
