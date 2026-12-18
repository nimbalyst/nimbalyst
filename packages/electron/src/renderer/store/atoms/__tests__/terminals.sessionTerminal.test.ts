// @vitest-environment node
/**
 * Session terminals belong to the Agent right panel: the bottom panel and the
 * worktree's Open terminal never list or reuse them.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@nimbalyst/runtime/store', () => ({ store: { get: vi.fn(), set: vi.fn(), sub: vi.fn() } }));
vi.mock('../openProjects', () => ({ activeWorkspacePathAtom: {} }));

import { bottomPanelTerminals, sessionTerminal, type TerminalInstance } from '../terminals';

function terminal(id: string, sessionId?: string): TerminalInstance {
  return { id, title: id, shellName: 'zsh', shellPath: '/bin/zsh', cwd: '/p', createdAt: 1, lastActiveAt: 1, ...(sessionId ? { sessionId } : {}) };
}

describe('session terminals in the renderer list', () => {
  const list = [terminal('panel-1'), terminal('term-a', 'session-a'), terminal('panel-2')];

  it('keeps them out of the bottom panel tabs, in order', () => {
    expect(bottomPanelTerminals(list).map((t) => t.id)).toEqual(['panel-1', 'panel-2']);
  });

  it('finds the terminal of a session', () => {
    expect(sessionTerminal(list, 'session-a')?.id).toBe('term-a');
    expect(sessionTerminal(list, 'session-b')).toBeUndefined();
  });
});
