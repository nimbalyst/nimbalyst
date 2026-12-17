// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SQLiteDatabase } from '../../database/sqlite/SQLiteDatabase';
import { windows } from '../../window/windowState';
import { handleBulkReview, handlePendingCleared, registerBulkReviewParticipant } from '../../../renderer/services/bulkReview';

vi.mock('../../utils/store', () => ({ getAppSetting: vi.fn(), getWorkspaceRoots: (root: string) => [root] }));
vi.mock('../../window/WindowManager', () => ({ getWindowId: vi.fn() }));
vi.mock('../../window/captureWindowWorkspace', () => ({ resolveProjectFileRoot: vi.fn() }));
vi.mock('../../services/databaseRetentionMaintenance', () => ({ scheduleDailyMaintenance: vi.fn() }));
vi.mock('../../utils/logger', () => ({ logger: { main: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } } }));
vi.mock('../../../renderer/services/document-model/DocumentModelRegistry', () => ({
  DocumentModelRegistry: { getState: () => null, getRegisteredPaths: () => [] },
}));
vi.mock('../../../renderer/services/ErrorNotificationService', () => ({ errorNotificationService: { showWarning: vi.fn() } }));
vi.mock('../../file/WorkspaceEventBus', () => ({ isSessionSubscribedAnywhere: () => false }));
vi.mock('../../history/fileGitFacts', () => ({ getGitFactsForFile: vi.fn(), UNKNOWN_GIT_FACTS: {} }));

it('routes a session Keep through preload, the owning participant and guarded history IPC exactly once', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-keep-ipc-'));
  const database = new SQLiteDatabase({ dbDir: tmp, schemaDir: path.resolve(__dirname, '../../database/sqlite/schemas') });
  const handlers = new Map<string, (...args: any[]) => Promise<unknown>>();
  const main = new EventEmitter();
  const renderer = new EventEmitter();
  const sender = { send: (channel: string, ...args: unknown[]) => renderer.emit(channel, {}, ...args) };
  const bridge: { electronAPI?: Window['electronAPI'] } = {};
  vi.doMock('../../database/PGLiteDatabaseWorker', () => ({ database: {
    isInitialized: () => true, getEngine: () => 'sqlite',
    query: database.query.bind(database), runTransaction: database.runTransaction.bind(database),
  } }));
  vi.doMock('electron', () => ({
    app: {}, BrowserWindow: { getAllWindows: () => [] },
    contextBridge: { exposeInMainWorld: (key: string, value: unknown) => Object.assign(bridge, { [key]: value }) },
    ipcMain: Object.assign(main, { handle: (channel: string, handler: () => Promise<unknown>) => handlers.set(channel, handler) }),
    ipcRenderer: Object.assign(renderer, {
      invoke: (channel: string, ...args: unknown[]) => handlers.get(channel)!({ sender }, ...args),
      send: (channel: string, ...args: unknown[]) => main.emit(channel, { sender }, ...args),
    }),
  }));
  windows.set(1, { isDestroyed: () => false, webContents: sender } as unknown as Electron.BrowserWindow);
  vi.stubEnv('NODE_ENV', 'production');
  const cleanup: (() => void)[] = [];
  try {
    await database.initialize();
    const { registerHistoryHandlers } = await import('../HistoryHandlers');
    await registerHistoryHandlers();
    await import('../../../preload/index');
    const api = bridge.electronAPI!;
    cleanup.push(api.history.onBulkReview(handleBulkReview), api.history.onPendingCleared(handlePendingCleared));
    const file = '/project/file.md';
    await api.history.createTag('/project', file, 'original', 'before', 's', 'tool');
    const tagId = await api.invoke('history:create-incremental-approval-tag', file, 'reverted', 's',
      { expectedTagId: 'original', operationId: 'op' });
    const keep = vi.fn(async (tag: string, _revision: number) => {
      await api.history.updateTagStatus(file, tag, 'reviewed');
      return true;
    });
    const cleared = vi.fn(async () => {});
    cleanup.push(registerBulkReviewParticipant(file, {
      inspect: () => ({ tagId, dirty: true, busy: false, revision: 3 }), keep, cleared,
    }));
    const result = await api.history.clearPendingForSession('/project', 's');
    expect(keep).toHaveBeenCalledExactlyOnceWith(tagId, 3);
    expect(cleared).not.toHaveBeenCalled();
    expect(result).toEqual({ count: 1, clearedFiles: [file], skippedFiles: [] });
    expect(await api.history.getPendingCount('/project')).toBe(0);
    await database.exec('DROP TABLE document_history');
    await expect(api.history.getPendingTags(file)).rejects.toThrow(/document_history/);
    await expect(api.invoke('history:get-diff-baseline', file)).rejects.toThrow(/document_history/);
    await expect(api.history.listSnapshots(file)).resolves.toEqual([]);
  } finally {
    cleanup.forEach(f => f());
    windows.clear();
    vi.unstubAllEnvs();
    vi.doUnmock('electron');
    vi.doUnmock('../../database/PGLiteDatabaseWorker');
    await database.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
