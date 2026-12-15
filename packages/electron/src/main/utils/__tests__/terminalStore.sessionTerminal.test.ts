// @vitest-environment node
/**
 * A session terminal (the Agent right panel's Terminal mode) is stored with
 * the project's terminals but never takes the bottom panel's active tab, and
 * each session finds its own terminal again.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const data = new Map<string, unknown>();

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }));
vi.mock('../privateSettingsStore', () => ({
  default: class {
    path = 'memory';
    constructor(options: { defaults: Record<string, unknown> }) {
      for (const [key, value] of Object.entries(options.defaults)) {
        if (!data.has(key)) data.set(key, value);
      }
    }
    get(key: string, fallback?: unknown) {
      return data.has(key) ? data.get(key) : fallback;
    }
    set(key: string, value: unknown) {
      data.set(key, value);
    }
  },
}));

import {
  addSessionTerminalInstance,
  createTerminalInstance,
  findSessionTerminal,
  getActiveTerminalId,
  listTerminals,
  type TerminalInstance,
} from '../terminalStore';

const workspace = '/projects/app';

function terminal(id: string, sessionId?: string): TerminalInstance {
  return {
    id,
    title: id,
    shellName: 'zsh',
    shellPath: '/bin/zsh',
    cwd: workspace,
    createdAt: 1,
    lastActiveAt: 1,
    ...(sessionId ? { sessionId } : {}),
  };
}

describe('session terminals', () => {
  beforeEach(() => {
    data.clear();
  });

  it('leaves the bottom panel active tab alone', () => {
    createTerminalInstance(workspace, terminal('panel-1'));
    addSessionTerminalInstance(workspace, terminal('session-term', 'session-a'));

    expect(getActiveTerminalId(workspace)).toBe('panel-1');
    expect(listTerminals(workspace).map((t) => t.id)).toEqual(['panel-1', 'session-term']);
  });

  it('does not become the active tab when it is the only terminal', () => {
    addSessionTerminalInstance(workspace, terminal('session-term', 'session-a'));

    expect(getActiveTerminalId(workspace)).toBeUndefined();
  });

  it('finds each session its own terminal and nothing for a session without one', () => {
    createTerminalInstance(workspace, terminal('panel-1'));
    addSessionTerminalInstance(workspace, terminal('term-a', 'session-a'));
    addSessionTerminalInstance(workspace, terminal('term-b', 'session-b'));

    expect(findSessionTerminal(workspace, 'session-a')?.id).toBe('term-a');
    expect(findSessionTerminal(workspace, 'session-b')?.id).toBe('term-b');
    expect(findSessionTerminal(workspace, 'session-c')).toBeUndefined();
  });
});

describe('finding a deleted session terminal in any project', () => {
  beforeEach(() => {
    data.clear();
  });

  it('returns the project and terminal of every terminal the session owns', async () => {
    const { findSessionTerminalsEverywhere } = await import('../terminalStore');
    createTerminalInstance('/projects/other', terminal('panel-x'));
    addSessionTerminalInstance('/projects/other', terminal('term-a', 'session-a'));
    addSessionTerminalInstance(workspace, terminal('term-b', 'session-b'));

    expect(findSessionTerminalsEverywhere('session-a')).toEqual([{ workspacePath: '/projects/other', terminalId: 'term-a' }]);
    expect(findSessionTerminalsEverywhere('session-c')).toEqual([]);
  });
});
