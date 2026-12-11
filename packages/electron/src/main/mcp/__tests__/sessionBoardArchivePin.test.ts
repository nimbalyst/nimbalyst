// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { applySessionArchivePin, type SessionArchivePinDeps } from '../sessionBoardArchivePin';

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
