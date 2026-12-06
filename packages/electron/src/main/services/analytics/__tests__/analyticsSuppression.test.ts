// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isAnalyticsSuppressedByEnv } from '../analyticsSuppression';

describe('isAnalyticsSuppressedByEnv', () => {
  // The env the E2E helper actually hands Electron. The old guard checked
  // PLAYWRIGHT_TEST, which nothing sets, so every test launch reported as a
  // brand-new install.
  it('suppresses under the env buildTestEnv produces', () => {
    expect(isAnalyticsSuppressedByEnv({ PLAYWRIGHT: '1', NIMBALYST_DISABLE_ANALYTICS: '1' })).toBe(true);
  });

  // The ENABLE_SESSION_RESTORE specs delete PLAYWRIGHT; the dedicated flag
  // must still hold on its own.
  it('suppresses on the dedicated flag alone', () => {
    expect(isAnalyticsSuppressedByEnv({ NIMBALYST_DISABLE_ANALYTICS: '1' })).toBe(true);
  });

  it('suppresses on PLAYWRIGHT alone', () => {
    expect(isAnalyticsSuppressedByEnv({ PLAYWRIGHT: '1' })).toBe(true);
  });

  it('does not suppress a normal launch', () => {
    expect(isAnalyticsSuppressedByEnv({})).toBe(false);
    expect(isAnalyticsSuppressedByEnv({ NODE_ENV: 'development', NIMBALYST_DISABLE_ANALYTICS: '0' })).toBe(false);
  });
});


const state = vi.hoisted(() => ({ ucConstructorThrows: false, enabled: true, provider: 'usercurrent', ph: [] as any[], uc: [] as any[], sessions: [] as string[] }));
vi.mock('electron', () => ({ app: { getVersion: () => '1.2.3', getPath: () => '/tmp/test-analytics' } }));
vi.mock('../../../utils/store', () => ({
  isAnalyticsEnabled: () => state.enabled,
  setAnalyticsEnabled: (enabled: boolean) => { state.enabled = enabled; },
  getAnalyticsProvider: () => state.provider,
  getReleaseChannel: () => 'alpha',
}));
vi.mock('../../../utils/gitUtils', () => ({ isGitAvailable: () => true }));
vi.mock('../../../utils/logger', () => ({ logger: { analytics: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));
vi.mock('../../../utils/privateSettingsStore', () => ({ default: class {
  data: Record<string, any> = { analyticsId: 'nimbalyst_test' };
  get(k: string) { return this.data[k]; }
  set(k: string, v: any) { this.data[k] = v; }
} }));
vi.mock('../PostHogSink', () => ({ PostHogSink: class {
  track(name: string, props: any) { state.ph.push({ name, props }); }
  setTraits(set: any, setOnce: any) { state.ph.push({ set, setOnce }); }
  setSessionId() {} setConsent() {} flush() {} shutdown() {}
} }));
vi.mock('../UserCurrentSink', () => ({ UserCurrentSink: class {
  constructor() { if (state.ucConstructorThrows) throw new Error('already owns this directory'); }
  track(name: string, props: any) { state.uc.push({ name, props }); }
  setTraits(set: any, setOnce: any) { state.uc.push({ set, setOnce }); }
  setSessionId(id: string) { state.sessions.push(id); }
  setConsent() {} flush() {} shutdown() {}
} }));
vi.mock('../../../utils/ipcRegistry', () => ({ safeOn: vi.fn(), safeHandle: vi.fn() }));
vi.mock('../../FeatureUsageService', () => ({ FeatureUsageService: { getInstance: () => ({}) }, FEATURES: {} }));

describe('main analytics router', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('PLAYWRIGHT', '0');
    vi.stubEnv('NIMBALYST_DISABLE_ANALYTICS', '0');
    state.ucConstructorThrows = false; state.enabled = true; state.provider = 'usercurrent'; state.ph = []; state.uc = []; state.sessions = [];
  });
  async function rendererEvent() {
    const { registerAnalyticsHandlers } = await import('../../../ipc/AnalyticsHandlers');
    const { safeOn } = await import('../../../utils/ipcRegistry');
    registerAnalyticsHandlers();
    const handler = vi.mocked(safeOn).mock.calls.find(([channel]) => channel === 'analytics:track')?.[1];
    expect(handler).toBeTypeOf('function');
    handler!({} as any, 'editor_type_opened', { editor_category: 'markdown' });
  }
  it('routes a renderer event once with attribution and a main-owned session', async () => {
    await rendererEvent();
    const events = state.uc.filter(e => e.name === 'editor_type_opened');
    expect(events).toHaveLength(1);
    expect(events[0].props).toMatchObject({ nimbalyst_version: '1.2.3', release_channel: 'alpha', build_type: 'dev', is_dev_user: true });
    expect(state.sessions.at(-1)).toEqual(expect.any(String));
    expect(state.ph).toHaveLength(0);
  });
  it('routes to each sink once in both mode', async () => {
    state.provider = 'both';
    await rendererEvent();
    expect(state.ph.filter(e => e.name === 'editor_type_opened')).toHaveLength(1);
    expect(state.uc.filter(e => e.name === 'editor_type_opened')).toHaveLength(1);
  });
  it('does not emit without consent', async () => {
    state.enabled = false;
    await rendererEvent();
    expect(state.uc).toHaveLength(0); expect(state.ph).toHaveLength(0);
  });
  it('strips email before handing event traits or direct traits to UserCurrent', async () => {
    state.provider = 'both';
    const { AnalyticsService } = await import('../AnalyticsService');
    const service = AnalyticsService.getInstance();
    service.sendEvent('onboarding_completed', { $set: { email: 'private@example.com', user_role: 'developer' }, $set_once: { email: 'private@example.com' } });
    service.setTraits({ email: 'private@example.com', developer_mode: true });
    expect(JSON.stringify(state.uc)).not.toContain('private@example.com');
    expect(JSON.stringify(state.ph)).toContain('private@example.com');
    expect(state.uc).toContainEqual(expect.objectContaining({ set: { user_role: 'developer' } }));
  });
  it('keeps volume caps on PostHog only, with no local item id on the wire', async () => {
    state.provider = 'both';
    const { trackTrackerMutation, resetTrackerMutationThrottle } = await import('../trackerMutationAnalytics');
    resetTrackerMutationThrottle();
    for (let i = 0; i < 3; i++) trackTrackerMutation({ itemId: 'private-item-id', action: 'field_changed', actorType: 'user', collaborationScope: 'personal', trackerType: 'bug', view: 'detail' });
    expect(state.ph.filter(e => e.name === 'tracker_item_mutated')).toHaveLength(1);
    expect(state.uc.filter(e => e.name === 'tracker_item_mutated')).toHaveLength(3);
    expect(JSON.stringify([...state.uc, ...state.ph])).not.toContain('private-item-id');
    const { AnalyticsService } = await import('../AnalyticsService');
    AnalyticsService.getInstance().sendEvent('app_foregrounded');
    AnalyticsService.getInstance().sendEvent('app_foregrounded', undefined, { posthog: false });
    expect(state.ph.filter(e => e.name === 'app_foregrounded')).toHaveLength(1);
    expect(state.uc.filter(e => e.name === 'app_foregrounded')).toHaveLength(2);
  });
  it('rotates the shared session only after thirty minutes idle', async () => {
    vi.useFakeTimers();
    const { AnalyticsService } = await import('../AnalyticsService');
    const service = AnalyticsService.getInstance();
    service.sendEvent('editor_type_opened');
    const first = state.sessions.at(-1);
    vi.advanceTimersByTime(29 * 60 * 1000);
    service.sendEvent('editor_type_opened');
    expect(state.sessions.at(-1)).toBe(first);
    vi.advanceTimersByTime(30 * 60 * 1000);
    service.sendEvent('editor_type_opened');
    expect(state.sessions.at(-1)).not.toBe(first);
  });
  it('uses UUIDv7 session ids with the current millisecond timestamp', async () => {
    const { AnalyticsService } = await import('../AnalyticsService');
    const before = Date.now();
    AnalyticsService.getInstance().sendEvent('editor_type_opened');
    const id = state.sessions.at(-1)!;
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const timestamp = parseInt(id.replaceAll('-', '').slice(0, 12), 16);
    expect(timestamp).toBeGreaterThanOrEqual(before);
    expect(timestamp).toBeLessThanOrEqual(Date.now());
  });
  it('emits PostHog session start on each window load and idle rotation, not main startup', async () => {
    state.provider = 'posthog'; vi.useFakeTimers();
    const { AnalyticsService } = await import('../AnalyticsService');
    const service = AnalyticsService.getInstance();
    service.sendEvent('user_created');
    expect(state.ph.filter(e => e.name === 'nimbalyst_session_start')).toHaveLength(0);
    const { registerAnalyticsHandlers } = await import('../../../ipc/AnalyticsHandlers');
    const { safeOn } = await import('../../../utils/ipcRegistry');
    registerAnalyticsHandlers();
    const loaded = vi.mocked(safeOn).mock.calls.find(([channel]) => channel === 'analytics:renderer-loaded')?.[1];
    expect(loaded).toBeTypeOf('function');
    loaded!({ sender: { id: 1 } } as any);
    loaded!({ sender: { id: 2 } } as any);
    expect(state.ph.filter(e => e.name === 'nimbalyst_session_start')).toHaveLength(2);
    const firstId = state.ph.at(-1).props.$session_id;
    vi.advanceTimersByTime(30 * 60 * 1000);
    service.sendEvent('editor_type_opened');
    const starts = state.ph.filter(e => e.name === 'nimbalyst_session_start');
    expect(starts).toHaveLength(3);
    expect(starts[2].props.$session_id).not.toBe(firstId);
    expect(starts.map(e => e.props.launch_number)).toEqual([starts[0].props.launch_number, starts[0].props.launch_number, starts[0].props.launch_number]);
  });
  it('continues with PostHog if UserCurrent initialization throws', async () => {
    state.provider = 'both'; state.ucConstructorThrows = true;
    const { AnalyticsService } = await import('../AnalyticsService');
    const service = AnalyticsService.getInstance();
    expect(() => service.init()).not.toThrow();
    service.sendEvent('editor_type_opened');
    expect(state.ph.filter(e => e.name === 'editor_type_opened')).toHaveLength(1);
    expect(state.uc).toHaveLength(0);
  });
  it('emits PostHog opt-in only for an explicit toggle, never startup', async () => {
    state.provider = 'both';
    const { AnalyticsService } = await import('../AnalyticsService');
    const service = AnalyticsService.getInstance(); service.init();
    expect(state.ph.filter(e => e.name === '$opt_in')).toHaveLength(0);
    await service.optIn();
    expect(state.ph.filter(e => e.name === '$opt_in')).toHaveLength(1);
    expect(state.uc.filter(e => e.name === '$opt_in')).toHaveLength(0);
  });
  it('lets caller properties win over defaults', async () => {
    state.provider = 'both';
    const { AnalyticsService } = await import('../AnalyticsService');
    const props = { nimbalyst_version: 'caller-version', release_channel: 'caller-channel', build_type: 'caller-build', is_dev_user: false, $session_id: 'caller-session', $set_once: { is_dev_user: false } };
    AnalyticsService.getInstance().sendEvent('editor_type_opened', props);
    expect(state.ph.find(e => e.name === 'editor_type_opened').props).toMatchObject(props);
    expect(state.uc.find(e => e.name === 'editor_type_opened').props).toMatchObject({ nimbalyst_version: 'caller-version', is_dev_user: false });
  });
  it('deduplicates unchanged UserCurrent traits and sends changed values', async () => {
    const { AnalyticsService } = await import('../AnalyticsService');
    const service = AnalyticsService.getInstance();
    service.sendEvent('editor_type_opened', { $set: { role: 'developer' } });
    const firstCount = state.uc.filter(e => e.set).length;
    for (let i = 0; i < 5; i++) service.sendEvent('editor_type_opened', { $set: { role: 'developer' } });
    expect(state.uc.filter(e => e.set)).toHaveLength(firstCount);
    service.setTraits({ role: 'designer' });
    expect(state.uc.filter(e => e.set)).toHaveLength(firstCount + 1);
  });
  it('allows rollout telemetry by consent in UserCurrent-only mode', async () => {
    const { AnalyticsService } = await import('../AnalyticsService');
    const service = AnalyticsService.getInstance(); service.init();
    expect(service.canEvaluateRemoteConfig()).toBe(true);
    state.enabled = false;
    expect(service.canEvaluateRemoteConfig()).toBe(false);
  });
  it('suppresses both sinks under the test environment', async () => {
    state.provider = 'both'; vi.stubEnv('NIMBALYST_DISABLE_ANALYTICS', '1');
    await rendererEvent();
    expect(state.uc).toHaveLength(0); expect(state.ph).toHaveLength(0);
  });

});


import { boundedAnalyticsShutdown } from '../boundedAnalyticsShutdown';
describe('bounded analytics shutdown', () => {
  afterEach(() => vi.useRealTimers());
  it('clears the deadline when shutdown finishes', async () => {
    vi.useFakeTimers();
    expect(await boundedAnalyticsShutdown(() => Promise.resolve())).toBe('complete');
    expect(vi.getTimerCount()).toBe(0);
  });
  it('contains a rejection after the deadline without an unhandled rejection', async () => {
    vi.useFakeTimers();
    let reject!: (error: Error) => void;
    const pending = boundedAnalyticsShutdown(() => new Promise((_, fail) => { reject = fail; }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toBe('timed-out');
    reject(new Error('late network failure'));
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
  });
});
