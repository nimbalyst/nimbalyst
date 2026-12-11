// @vitest-environment node
/**
 * Fork from a message (#2117): a double click on one message makes one fork.
 */
import { describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';
import { activeWorkspacePathAtom } from '../../atoms/openProjects';
import { forkSessionFromMessageActionAtom } from '../sessionHistoryActions';

vi.mock('../../../services/ErrorNotificationService', () => ({
  errorNotificationService: { showError: vi.fn() },
}));

function setup(branchResults: Array<() => Promise<unknown>>) {
  const branchCalls: unknown[] = [];
  const invoke = vi.fn(async (channel: string, payload: unknown) => {
    if (channel !== 'sessions:branch') return undefined;
    branchCalls.push(payload);
    return branchResults.shift()!();
  });
  vi.stubGlobal('window', { electronAPI: { invoke, on: vi.fn(), off: vi.fn() } });
  const store = createStore();
  store.set(activeWorkspacePathAtom, '/ws');
  return { store, branchCalls };
}

const message = { rawMessageId: 41, text: 'retry this' };

describe('forkSessionFromMessageActionAtom', () => {
  it('ignores a repeat for the same message while the first is pending, and allows one after it settles', async () => {
    let release!: (value: unknown) => void;
    const pending = new Promise(resolve => { release = resolve; });
    const { store, branchCalls } = setup([() => pending, async () => ({ success: false, error: 'nope' })]);

    const first = store.set(forkSessionFromMessageActionAtom, { sessionId: 's1', message });
    const second = store.set(forkSessionFromMessageActionAtom, { sessionId: 's1', message });
    release({ success: false, error: 'failed' });
    await Promise.all([first, second]);
    expect(branchCalls).toHaveLength(1);

    await store.set(forkSessionFromMessageActionAtom, { sessionId: 's1', message });
    expect(branchCalls).toHaveLength(2);
  });

  it('releases the message when the request throws', async () => {
    const { store, branchCalls } = setup([
      async () => { throw new Error('ipc down'); },
      async () => ({ success: false, error: 'nope' }),
    ]);
    await store.set(forkSessionFromMessageActionAtom, { sessionId: 's1', message });
    await store.set(forkSessionFromMessageActionAtom, { sessionId: 's1', message });
    expect(branchCalls).toHaveLength(2);
  });

  it('a fork from a different message is not held back', async () => {
    let release!: (value: unknown) => void;
    const pending = new Promise(resolve => { release = resolve; });
    const { store, branchCalls } = setup([() => pending, async () => ({ success: false, error: 'nope' })]);
    const first = store.set(forkSessionFromMessageActionAtom, { sessionId: 's1', message });
    await store.set(forkSessionFromMessageActionAtom, { sessionId: 's1', message: { ...message, rawMessageId: 42 } });
    release({ success: false, error: 'failed' });
    await first;
    expect(branchCalls).toHaveLength(2);
  });
});
