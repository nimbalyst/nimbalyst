// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { createHierarchySnapshotDispatch } from '../indexChangeDispatch';
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('retries failed reconciliation against the latest server snapshot and invalidates stale freshness guards', async () => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const dispatch = createHierarchySnapshotDispatch(() => true);
  dispatch.replace([{sessionId: 'child', parentSessionId: 'A'}]);
  const apply = vi.fn().mockRejectedValueOnce(new Error('DB busy')).mockResolvedValue(undefined);
  const unsubscribe = dispatch.subscribe(apply);
  await vi.advanceTimersByTimeAsync(0);
  const olderIsCurrent = apply.mock.calls[0][1];
  expect(olderIsCurrent()).toBe(true);
  dispatch.update({sessionId: 'child', parentSessionId: 'B'});
  expect(olderIsCurrent()).toBe(false);
  await vi.advanceTimersByTimeAsync(5000);
  expect(apply).toHaveBeenCalledTimes(2);
  expect(apply.mock.calls[1][0]).toEqual([{sessionId: 'child', parentSessionId: 'B'}]);
  const newerIsCurrent = apply.mock.calls[1][1];
  dispatch.invalidate();
  expect(newerIsCurrent()).toBe(false);
  unsubscribe();
  await vi.advanceTimersByTimeAsync(5000);
  expect(apply).toHaveBeenCalledTimes(2);
});

it('a broadcast that leaves a row\'s hierarchy unchanged does not supersede or re-deliver the snapshot', async () => {
  const dispatch = createHierarchySnapshotDispatch(() => true);
  dispatch.replace([{sessionId: 'child', parentSessionId: 'A', createdBySessionId: null, hostDeviceId: 'mac'}]);
  const apply = vi.fn().mockResolvedValue(undefined);
  dispatch.subscribe(apply);
  await Promise.resolve();
  const isCurrent = apply.mock.calls[0][1];

  // Status-only broadcasts (executing, title, queue) carry the same hierarchy.
  const statusOnly = {sessionId: 'child', parentSessionId: 'A', createdBySessionId: null, hostDeviceId: 'mac', isExecuting: true} as never;
  expect(dispatch.update(statusOnly)).toBe(false);
  expect(isCurrent()).toBe(true);

  expect(dispatch.update({sessionId: 'child', parentSessionId: 'B', createdBySessionId: null, hostDeviceId: 'mac'})).toBe(true);
  expect(isCurrent()).toBe(false);
  expect(dispatch.update({sessionId: 'new', parentSessionId: null})).toBe(true);
});

it('a full snapshot with the same hierarchy does not re-deliver unless the stream was invalidated since', async () => {
  const dispatch = createHierarchySnapshotDispatch(() => true);
  const rows = [{sessionId: 'a', parentSessionId: null}, {sessionId: 'b', parentSessionId: 'a', createdBySessionId: 'a'}];
  expect(dispatch.replace(rows)).toBe(true);
  const apply = vi.fn().mockResolvedValue(undefined);
  dispatch.subscribe(apply);
  await Promise.resolve();
  const isCurrent = apply.mock.calls[0][1];

  // Each index delta drain hands over the whole mirror again.
  expect(dispatch.replace(rows.map(row => ({...row, title: 'renamed'} as never)))).toBe(false);
  expect(isCurrent()).toBe(true);

  expect(dispatch.replace([...rows, {sessionId: 'c', parentSessionId: 'b'}])).toBe(true);
  expect(dispatch.replace([{sessionId: 'a', parentSessionId: null}, {sessionId: 'b', parentSessionId: 'a', createdBySessionId: 'a'}])).toBe(true);

  // A reconnect invalidates the stream; the next full snapshot is delivered even if identical.
  dispatch.invalidate();
  expect(dispatch.replace(rows)).toBe(true);
  expect(dispatch.replace(rows)).toBe(false);
});
