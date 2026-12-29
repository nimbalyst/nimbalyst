// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const updateMetadata = vi.fn(async (_id: string, _payload: any) => {});
const get = vi.fn(async (_id: string): Promise<any> => null);
vi.mock('../../../../../storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { updateMetadata, get },
}));

import { persistCurrentTaskList, persistCurrentTasks, persistCurrentTodos } from '../sessionMetadataWrites';
import { applySystemTaskChunk, FINISHED_TASK_RETENTION, type TrackedSystemTask } from '../systemTaskChunks';

function runBashTask(tasks: Map<string, TrackedSystemTask>, id: string) {
  const base = { tasks, draining: false, graceExpired: false, notifications: [] };
  applySystemTaskChunk({ ...base, subtype: 'task_started', chunk: { task_id: id, task_type: 'local_bash', description: `cmd ${id}` } });
  applySystemTaskChunk({ ...base, subtype: 'task_notification', chunk: { task_id: id, status: 'completed', summary: `cmd ${id}`, output_file: `/tmp/${id}` } });
}

describe('persistCurrentTasks', () => {
  beforeEach(() => {
    updateMetadata.mockClear();
    get.mockClear();
  });

  it('keeps the persisted task list bounded across many task events and writes only currentTasks', async () => {
    const tasks = new Map<string, TrackedSystemTask>();
    const base = { tasks, draining: false, graceExpired: false, notifications: [] };
    applySystemTaskChunk({ ...base, subtype: 'task_started', chunk: { task_id: 'long-running', task_type: 'local_agent', description: 'agent' } });
    for (let i = 0; i < 1000; i++) {
      runBashTask(tasks, `t${i}`);
      await persistCurrentTasks('s1', tasks, () => {});
    }

    const payload = updateMetadata.mock.calls.at(-1)![1];
    expect(Object.keys(payload.metadata)).toEqual(['currentTasks']);
    const persisted = payload.metadata.currentTasks as TrackedSystemTask[];
    expect(persisted).toHaveLength(FINISHED_TASK_RETENTION + 1);
    expect(persisted.map(t => t.taskId)).toContain('long-running');
    expect(persisted.map(t => t.taskId)).toContain('t999');
    expect(persisted.map(t => t.taskId)).not.toContain('t979');
    expect(persisted.some(t => 'pendingTerminalNotification' in t)).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });
});

// A whole-metadata write-back put every other key back to the value read
// before the write, undoing a change another writer made in between.
describe('one-key session metadata writes', () => {
  beforeEach(() => {
    updateMetadata.mockClear();
    get.mockClear();
    get.mockResolvedValue({ metadata: { currentTasks: ['stale'], phase: 'planning' } });
  });

  it('persistCurrentTodos sends only currentTodos', async () => {
    await persistCurrentTodos('s1', [{ content: 'a' }], () => {});
    expect(updateMetadata.mock.calls.at(-1)![1]).toEqual({ metadata: { currentTodos: [{ content: 'a' }] } });
  });

  it('persistCurrentTaskList sends only currentTaskList, sorted by id', async () => {
    const items = new Map<string, any>([['2', { id: '2', subject: 'b' }], ['1', { id: '1', subject: 'a' }]]);
    await persistCurrentTaskList('s1', items, () => {});
    const payload = updateMetadata.mock.calls.at(-1)![1];
    expect(Object.keys(payload.metadata)).toEqual(['currentTaskList']);
    expect(payload.metadata.currentTaskList.map((t: any) => t.id)).toEqual(['1', '2']);
  });
});
