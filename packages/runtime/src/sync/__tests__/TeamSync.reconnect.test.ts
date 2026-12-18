// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { asTeamMemberId } from '../../auth/jwtScopes';
import { TeamSyncProvider } from '../TeamSync';

describe('TeamSyncProvider reconnect failures', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('schedules another reconnect when JWT acquisition fails', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const getJwt = vi.fn().mockRejectedValue(new Error('HTTP 401'));
    const provider = new TeamSyncProvider({
      serverUrl: 'wss://sync.example',
      orgId: 'org-team',
      teamMemberId: asTeamMemberId('member-team'),
      getJwt,
    });

    (provider as any).handleDisconnect();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(getJwt).toHaveBeenCalledTimes(1);
    expect((provider as any).reconnectTimer).not.toBeNull();
    provider.destroy();
  });

  it('opens one socket when connect runs again while the token is still loading', async () => {
    // reconnectNow() and the reconnect timer both call connect(); the first call
    // has not set `ws` yet while it waits for the token.
    let releaseToken!: (jwt: string) => void;
    const token = new Promise<string>((resolve) => { releaseToken = resolve; });
    const getJwt = vi.fn(() => token);
    const opened: string[] = [];
    const provider = new TeamSyncProvider({
      serverUrl: 'wss://sync.example',
      orgId: 'org-team',
      teamMemberId: asTeamMemberId('member-team'),
      getJwt: getJwt as any,
      createWebSocket: (url: string) => {
        opened.push(url);
        return { readyState: 0, addEventListener: () => {}, close: () => {}, send: () => {} } as unknown as WebSocket;
      },
    });

    const first = provider.connect();
    const second = provider.connect();
    releaseToken('jwt');
    await Promise.all([first, second]);

    expect(getJwt).toHaveBeenCalledTimes(1);
    expect(opened).toHaveLength(1);
    provider.destroy();
  });

  it('does not open a socket when destroyed while the token is still loading', async () => {
    let releaseToken!: (jwt: string) => void;
    const opened: string[] = [];
    const provider = new TeamSyncProvider({
      serverUrl: 'wss://sync.example',
      orgId: 'org-team',
      teamMemberId: asTeamMemberId('member-team'),
      getJwt: (() => new Promise<string>((resolve) => { releaseToken = resolve; })) as any,
      createWebSocket: (url: string) => {
        opened.push(url);
        return { readyState: 0, addEventListener: () => {}, close: () => {}, send: () => {} } as unknown as WebSocket;
      },
    });

    const pending = provider.connect();
    provider.destroy();
    releaseToken('jwt');
    await pending;

    expect(opened).toHaveLength(0);
  });
});
