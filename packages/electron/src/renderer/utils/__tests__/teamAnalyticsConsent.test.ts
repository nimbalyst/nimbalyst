// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';


import { captureTeamAnalyticsEvent } from '../teamAnalytics';

describe('renderer analytics forwarding', () => {
  it('forwards validated payloads to the main consent gate', () => {
    const client = { capture: vi.fn() };
    expect(captureTeamAnalyticsEvent(client, 'collab_home_opened', {
      surface: 'desktop', entryPoint: 'navigation', hasDocuments: true,
    })).toBe(true);
    expect(client.capture).toHaveBeenCalledOnce();
  });
  it('rejects private properties before forwarding', () => {
    const client = { capture: vi.fn() };
    expect(captureTeamAnalyticsEvent(client, 'collab_home_opened', {
      surface: 'desktop', entryPoint: 'navigation', hasDocuments: true, workspace_path: '/private/path',
    } as any)).toBe(false);
    expect(client.capture).not.toHaveBeenCalled();
  });
});

import { track, setTraits } from '../../analytics/track';

describe('best-effort renderer analytics bridge', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('returns immediately when the bridge is missing', () => {
    vi.stubGlobal('window', { electronAPI: {} });
    expect(() => track('tracker_item_created')).not.toThrow();
    expect(() => setTraits({ developer_mode: true })).not.toThrow();
  });
  it('contains synchronous bridge failures', () => {
    const fail = () => { throw new Error('window closing'); };
    vi.stubGlobal('window', { electronAPI: { analytics: { track: fail, setTraits: fail } } });
    expect(() => track('tracker_item_created')).not.toThrow();
    expect(() => setTraits({ developer_mode: true })).not.toThrow();
  });
  it('never exposes or waits for a promise from the bridge', async () => {
    const rejected = vi.fn(() => Promise.reject(new Error('bridge unavailable')));
    vi.stubGlobal('window', { electronAPI: { analytics: { track: rejected, setTraits: rejected } } });
    expect(track('tracker_item_created')).toBeUndefined();
    expect(setTraits({ developer_mode: true })).toBeUndefined();
    await Promise.resolve();
    expect(rejected).toHaveBeenCalledTimes(2);
  });
});
