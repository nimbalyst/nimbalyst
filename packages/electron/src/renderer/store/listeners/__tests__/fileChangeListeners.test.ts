// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FileWatchHealth } from '../../../../shared/fileWatchHealth';
import type { PendingCleared, ReviewAttachment, ReviewRequest, ReviewResponse } from '../../../../shared/ipc/bulkReview';
import { registerBulkReviewParticipant } from '../../../services/bulkReview';

const notify = vi.hoisted(() => ({ showWarning: vi.fn(), showInfo: vi.fn() }));
vi.mock('../../../services/ErrorNotificationService', () => ({ errorNotificationService: notify }));

let emit: (health: FileWatchHealth & { root: string }) => void;
let cleanup: () => void = () => {};
let request: (data: ReviewRequest) => Promise<ReviewResponse>;
let clear: (data: PendingCleared) => void;
let countChanged: (data: { workspacePath: string }) => void;
const invoke = vi.fn(async () => ['/workspace/skipped.md']);

beforeEach(async () => {
  vi.useFakeTimers();
  (globalThis as { window?: unknown }).window = {
    electronAPI: {
      invoke,
      history: {
        onBulkReview: (callback: typeof request) => { request = callback; return () => {}; },
        onPendingCleared: (callback: typeof clear) => { clear = callback; return () => {}; },
      },
      on: (channel: string, callback: typeof emit) => {
        if (channel === 'file:watch-health') emit = callback;
        if (channel === 'history:pending-count-changed') countChanged = callback as unknown as typeof countChanged;
        return () => {};
      },
    },
  };
  const { initFileChangeListeners } = await import('../fileChangeListeners');
  cleanup = initFileChangeListeners();
});

it('refreshes the matching session even before Agent mode mounts', async () => {
  const { registerSessionWorkspace, unregisterSessionWorkspace } = await import('../fileStateListeners');
  const { store } = await import('@nimbalyst/runtime/store/store');
  const { sessionPendingReviewFilesAtom } = await import('../../atoms/sessionFiles');
  registerSessionWorkspace('matching', '/workspace');
  registerSessionWorkspace('other', '/another');
  try {
    countChanged({ workspacePath: '/workspace' });
    countChanged({ workspacePath: '/workspace' });
    await vi.advanceTimersByTimeAsync(260);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('history:get-pending-files-for-session', '/workspace', 'matching');
    expect([...store.get(sessionPendingReviewFilesAtom('matching'))]).toEqual(['/workspace/skipped.md']);
    // A writer used another spelling. Always query our own registered root,
    // even when these could be distinct directories on a case-sensitive disk.
    invoke.mockClear();
    countChanged({ workspacePath: '/Workspace' });
    await vi.advanceTimersByTimeAsync(260);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('history:get-pending-files-for-session', '/workspace', 'matching');
  } finally {
    unregisterSessionWorkspace('matching');
    unregisterSessionWorkspace('other');
  }
});

it('never reports a potentially case-aliased open draft as a closed file', async () => {
  const detach = registerBulkReviewParticipant('/Work/draft.md', {
    inspect: () => ({ dirty: true, busy: false, revision: 2, tagId: 'tag' }),
    keep: vi.fn(),
    cleared: vi.fn(),
  });
  try {
    expect(await request({
      requestId: 'id', kind: 'inspect', expiresAt: Date.now() + 3000, files: ['/work/draft.md'],
    })).toEqual([null]);
  } finally {
    detach();
  }
});

it('acknowledges empty windows and rejects stale saves, clears and replacement attachments', async () => {
  const filePath = '/workspace/draft.md';
  const target = { filePath, tagId: 'tag', sessionId: 'session' };
  const base = { requestId: 'id', expiresAt: Date.now() + 3000 };
  const inspect = () => request({ ...base, kind: 'inspect', files: [filePath] });
  expect(await inspect()).toEqual([[]]);
  const state = { dirty: true, busy: false, revision: 2, tagId: 'tag' };
  const participant = {
    inspect: () => state,
    keep: vi.fn(async () => true),
    cleared: vi.fn(async () => {}),
  };
  let detach = registerBulkReviewParticipant(filePath, participant);
  try {
    const [[owner]] = await inspect() as ReviewAttachment[][];
    const keep = () => request({ ...base, kind: 'keep', owner, target });
    const event = {
      workspacePath: '/workspace', clearedFiles: [filePath], completed: [{ ...target, recipients: [owner] }],
    };
    expect(await keep()).toBe(true);
    expect(participant.keep).toHaveBeenCalledExactlyOnceWith('tag', 2);
    clear(event); // dirty
    state.revision++;
    expect(await keep()).toBe(false);
    state.dirty = false;
    clear(event); // typed and saved after inspection
    state.revision = 2;
    state.tagId = 'new';
    clear(event);
    state.tagId = 'tag';
    state.busy = true;
    clear(event);
    expect(participant.cleared).not.toHaveBeenCalled();
    state.busy = false;
    clear(event);
    clear(event);
    expect(participant.cleared).toHaveBeenCalledExactlyOnceWith('tag', 2);
    detach();
    detach = registerBulkReviewParticipant(filePath, { ...participant });
    clear(event);
    state.dirty = true;
    expect(await keep()).toBe(false);
    expect(participant.cleared).toHaveBeenCalledTimes(1);
    expect(participant.keep).toHaveBeenCalledTimes(1);
  } finally {
    detach();
  }
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  notify.showWarning.mockClear();
  notify.showInfo.mockClear();
});

it('keeps the delayed warning while a retry scans, names a full watch limit, and announces only a ready watcher', () => {
  emit({ root: '/w', state: 'recovering', generation: 2, reason: 'ENOSPC' });
  vi.advanceTimersByTime(5000);
  // The retry starts a new scan; the outage is not over until that scan is ready.
  emit({ root: '/w', state: 'starting', generation: 3 });
  vi.advanceTimersByTime(5000);
  expect(notify.showWarning).toHaveBeenCalledExactlyOnceWith(
    'File updates delayed',
    expect.stringContaining('Too many files to watch in this project. Add large folders to .gitignore.'),
    { duration: 10_000 },
  );
  emit({ root: '/w', state: 'recovering', generation: 4, reason: 'ENOSPC' });
  emit({ root: '/w', state: 'starting', generation: 5 });
  expect(notify.showInfo).not.toHaveBeenCalled();
  emit({ root: '/w', state: 'watching', generation: 5 });
  expect(notify.showInfo).toHaveBeenCalledExactlyOnceWith('File updates resumed', expect.any(String));
  expect(notify.showWarning).toHaveBeenCalledTimes(1);
});

it('keeps the generic delayed text for other failures and stays quiet when recovery is quick', () => {
  emit({ root: '/a', state: 'recovering', generation: 2, reason: 'EMFILE' });
  vi.advanceTimersByTime(10_000);
  expect(notify.showWarning).toHaveBeenCalledExactlyOnceWith(
    'File updates delayed',
    expect.stringContaining('Automatic file updates are recovering.'),
    { duration: 10_000 },
  );
  emit({ root: '/b', state: 'recovering', generation: 2, reason: 'EMFILE' });
  emit({ root: '/b', state: 'starting', generation: 3 });
  emit({ root: '/b', state: 'watching', generation: 3 });
  vi.advanceTimersByTime(10_000);
  expect(notify.showWarning).toHaveBeenCalledTimes(1);
  expect(notify.showInfo).not.toHaveBeenCalled();
});
