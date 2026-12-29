// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { InitPayload } from '../worker/workerProtocol';

const state = vi.hoisted(() => ({ electronUserData: '', initPayload: null as unknown }));

vi.mock('worker_threads', () => ({
  Worker: class extends EventEmitter {
    postMessage(msg: { id: string; type: string; payload?: unknown }) {
      if (msg.type === 'init') state.initPayload = msg.payload;
      queueMicrotask(() => this.emit('message', { id: msg.id, success: true, data: {} }));
    }
    async terminate() { return 0; }
  },
}));
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => state.electronUserData, getAppPath: () => os.tmpdir() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../../utils/logger', () => ({
  logger: { main: { info: () => {}, warn: () => {}, error: () => {} } },
}));
vi.mock('../../../utils/store', () => ({
  getDatabaseMaintenanceSettings: () => ({ backupCopiesKept: 3 }),
}));
vi.mock('../../../utils/appPaths', () => ({ getPackageRoot: () => os.tmpdir() }));
vi.mock('../../../utils/ipcRegistry', () => ({ safeOn: vi.fn() }));

import { SQLiteDatabaseProxy } from '../SQLiteDatabaseProxy';
import { startPerformanceMonitoring, stopPerformanceMonitoring } from '../../../utils/performanceMonitor';
import { writeWorkerCpuProfile } from '../worker/workerCpuProfile';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-logs-dir-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  stopPerformanceMonitoring();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it.each([
  ['the default root', 'app data'],
  ['a custom root', 'custom db root'],
])('prunes the worker\'s old CPU profiles when the database is under %s', async (_name, dbRoot) => {
  state.electronUserData = path.join(root, 'app data');
  const dbDir = path.join(root, dbRoot, 'sqlite-db');
  const proxy = new SQLiteDatabaseProxy({ dbDir, schemaDir: root });
  await proxy.initialize();
  const payload = state.initPayload as InitPayload;

  const monthAgo = new Date(Date.now() - 30 * 24 * 60 * 60_000);
  const old = await writeWorkerCpuProfile(payload.logsDir, {}, monthAgo);
  const fresh = await writeWorkerCpuProfile(payload.logsDir, {});
  const unrelated = path.join(path.dirname(old), 'main.log');
  fs.writeFileSync(unrelated, 'log');
  fs.utimesSync(old, monthAgo, monthAgo);
  fs.utimesSync(unrelated, monthAgo, monthAgo);

  startPerformanceMonitoring();
  await vi.waitFor(() => expect(fs.existsSync(old)).toBe(false));
  expect(fs.existsSync(fresh)).toBe(true);
  expect(fs.existsSync(unrelated)).toBe(true);
});
