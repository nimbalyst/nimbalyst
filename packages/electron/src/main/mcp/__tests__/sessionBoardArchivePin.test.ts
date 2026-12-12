// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { applySessionArchivePin, type SessionArchivePinDeps } from '../sessionBoardArchivePin';
import { applySessionBoardBatch, type SessionBoardBatchDeps } from '../sessionBoardBatch';

function makeDeps(sessions: Record<string, { workspacePath: string }>, subtree: string[] = []) {
  const deps: SessionArchivePinDeps = {
    getSession: vi.fn(async (id: string) => sessions[id] ?? null),
    updateMetadata: vi.fn(async () => {}),
    readSubtreeIds: vi.fn(async () => subtree),
    destroyProvider: vi.fn(),
    broadcast: vi.fn(),
  };
  return deps;
}

describe('update_session_board archive and pin (#1931, #1940)', () => {
  it('archives a session in the caller workspace and releases its subtree providers but not the caller', async () => {
    const deps = makeDeps({ child: { workspacePath: '/p' } }, ['child', 'grandchild', 'caller']);
    const parts = await applySessionArchivePin(deps, { sessionId: 'child', callerSessionId: 'caller', workspaceId: '/p', archived: true });
    expect(deps.updateMetadata).toHaveBeenCalledWith('child', { isArchived: true });
    expect(vi.mocked(deps.destroyProvider).mock.calls.map(c => c[0])).toEqual(['child', 'grandchild']);
    expect(deps.broadcast).toHaveBeenCalledWith('child', { isArchived: true });
    expect(parts).toEqual(['archived']);
  });

  it('pins, unpins and unarchives without touching providers', async () => {
    const deps = makeDeps({ s: { workspacePath: '/p' } });
    await applySessionArchivePin(deps, { sessionId: 's', callerSessionId: 'c', workspaceId: '/p', pinned: true, archived: false });
    expect(deps.updateMetadata).toHaveBeenCalledWith('s', { isArchived: false, isPinned: true });
    expect(deps.destroyProvider).not.toHaveBeenCalled();
    await applySessionArchivePin(deps, { sessionId: 's', callerSessionId: 'c', workspaceId: '/p', pinned: false });
    expect(deps.updateMetadata).toHaveBeenLastCalledWith('s', { isPinned: false });
  });

  it('refuses a session from another workspace, like send_prompt', async () => {
    const deps = makeDeps({ other: { workspacePath: '/elsewhere' } });
    await expect(applySessionArchivePin(deps, { sessionId: 'other', callerSessionId: 'c', workspaceId: '/p', archived: true }))
      .rejects.toThrow(/not found/);
    expect(deps.updateMetadata).not.toHaveBeenCalled();
  });
});

describe('update_session_boards batch', () => {
  function makeBatchDeps(sessions: Record<string, { workspacePath: string; title?: string; tags?: string[] }>) {
    const deps: SessionBoardBatchDeps = {
      ...makeDeps(sessions),
      getMany: vi.fn(async (ids: string[]) => ids.filter((id) => sessions[id]).map((id) => ({
        id, title: sessions[id].title, metadata: { tags: sessions[id].tags },
      }))),
      updateBoardMetadata: vi.fn(async () => {}),
    };
    return deps;
  }

  it('applies each entry with one bulk read, merges addTags/removeTags, and reports bad entries without failing the rest', async () => {
    const deps = makeBatchDeps({
      a: { workspacePath: '/p', tags: ['x', 'old'] },
      b: { workspacePath: '/p' },
      other: { workspacePath: '/elsewhere' },
    });
    const results = await applySessionBoardBatch(deps, {
      callerSessionId: 'c',
      workspaceId: '/p',
      updates: [
        { sessionId: 'a', phase: 'complete', addTags: ['y', 'x'], removeTags: ['old'] },
        { sessionId: 'missing', phase: 'complete' },
        { sessionId: 'b', phase: 'bogus' },
        { sessionId: 'other', archived: true },
        { sessionId: 'a', phase: 'planning' },
      ],
    });
    expect(deps.getMany).toHaveBeenCalledTimes(1);
    expect(deps.updateBoardMetadata).toHaveBeenCalledTimes(1);
    expect(deps.updateBoardMetadata).toHaveBeenCalledWith('a', { phase: 'complete', tags: ['x', 'y'] });
    expect(deps.broadcast).toHaveBeenCalledWith('a', { phase: 'complete', tags: ['x', 'y'] });
    expect(deps.updateMetadata).not.toHaveBeenCalled();
    expect(results.map((r) => [r.sessionId, r.ok])).toEqual([
      ['a', true], ['missing', false], ['b', false], ['other', false], ['a', false],
    ]);
  });
});
