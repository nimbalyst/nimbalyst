// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { findEndedMcpAppSessions, planWorkstreamStatePrune, pruneEndedMcpAppTabs } from '../workstreamStatePrune';

const states = (...ids: string[]) =>
  Object.fromEntries(ids.map(id => [id, { id, splitRatio: 0.5 }]));

const fileTab = { resource: { kind: 'file', resourceId: '/file.md', filePath: '/file.md' } };
const appTab = (sessionId: string, callId: string) => ({
  resource: { kind: 'mcpApp', sessionId, callId, resourceId: `mcp-app://${sessionId}/${callId}` },
});

describe('planWorkstreamStatePrune', () => {
  it('keeps entries for live sessions and drops the rest', () => {
    const plan = planWorkstreamStatePrune(
      states('live-1', 'archived-1', 'deleted-1', 'live-2'),
      new Set(['live-1', 'live-2']),
    );

    expect(plan.remove.sort()).toEqual(['archived-1', 'deleted-1']);
    expect(plan.keptCount).toBe(2);
  });

  it('does nothing when the session set is empty', () => {
    // An empty set means the query failed or the database was not ready --
    // not that every session was deleted. Pruning here would wipe the lot.
    const plan = planWorkstreamStatePrune(states('a', 'b', 'c'), new Set());

    expect(plan.remove).toEqual([]);
    expect(plan.keptCount).toBe(3);
  });

  it('does nothing when there is nothing to prune', () => {
    const plan = planWorkstreamStatePrune(states('a'), new Set(['a']));
    expect(plan.remove).toEqual([]);
  });

  it('tolerates a missing or empty state bag', () => {
    expect(planWorkstreamStatePrune(undefined, new Set(['a'])).remove).toEqual([]);
    expect(planWorkstreamStatePrune({}, new Set(['a'])).remove).toEqual([]);
  });
});

it('prunes cold archived and deleted MCP App references while retaining live tabs and file state', async () => {
  const archived = appTab('archived', 'a');
  const deleted = appTab('missing', 'b');
  const live = appTab('live', 'c');
  const workstreams = {
    previous: { openResources: [fileTab, archived, deleted, live], activeResourceId: deleted.resource.resourceId, splitRatio: 0.4 },
    another: { openResources: [appTab('live', 'd')], activeResourceId: 'mcp-app://live/d' },
  };
  const getSessions = vi.fn().mockResolvedValue([{ id: 'archived', isArchived: true }, { id: 'live' }]);
  const ended = await findEndedMcpAppSessions(Object.values(workstreams), getSessions);
  expect(getSessions.mock.calls).toEqual([[['archived', 'missing', 'live']]]);
  expect(pruneEndedMcpAppTabs(workstreams, ended)).toBe(true);
  expect(workstreams.previous).toEqual({
    openResources: [fileTab, live], activeResourceId: live.resource.resourceId, splitRatio: 0.4,
  });
  expect(workstreams.another.openResources).toEqual([appTab('live', 'd')]);
});

it('skips the session query for ordinary workstream tabs', async () => {
  const workstreams = { previous: { openResources: [fileTab], activeResourceId: fileTab.resource.resourceId } };
  const getSessions = vi.fn().mockResolvedValue([]);
  const ended = await findEndedMcpAppSessions(Object.values(workstreams), getSessions);
  expect(getSessions).not.toHaveBeenCalled();
  expect(pruneEndedMcpAppTabs(workstreams, ended)).toBe(false);
});

it('keeps saved app tabs when the session lookup returns no rows', async () => {
  const tab = appTab('origin', 'call');
  const workstreams = { previous: { openResources: [tab], activeResourceId: tab.resource.resourceId } };
  const getSessions = vi.fn().mockResolvedValue([]);
  const ended = await findEndedMcpAppSessions(Object.values(workstreams), getSessions);
  expect(getSessions).toHaveBeenCalledWith(['origin']);
  expect(pruneEndedMcpAppTabs(workstreams, ended)).toBe(false);
  expect(workstreams.previous.openResources).toEqual([tab]);
});

it('keeps saved app tabs when lookup exceeds the restore deadline', async () => {
  vi.useFakeTimers();
  try {
    const tab = appTab('origin', 'call');
    const workstreams = { previous: { openResources: [tab], activeResourceId: tab.resource.resourceId } };
    let reply!: (sessions: Array<{ id: string; isArchived: boolean }>) => void;
    const getSessions = () => new Promise<Array<{ id: string; isArchived: boolean }>>(resolve => { reply = resolve; });
    const finished = vi.fn();
    const restore = findEndedMcpAppSessions(Object.values(workstreams), getSessions).then(ended => {
      finished(pruneEndedMcpAppTabs(workstreams, ended));
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(finished).toHaveBeenCalledExactlyOnceWith(false);
    reply([{ id: 'origin', isArchived: true }]);
    await restore;
    expect(workstreams.previous.openResources).toEqual([tab]);
    expect(workstreams.previous.activeResourceId).toBe(tab.resource.resourceId);
  } finally {
    vi.useRealTimers();
  }
});
