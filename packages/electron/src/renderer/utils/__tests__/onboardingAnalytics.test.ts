// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../analytics/track', () => ({ analyticsClient: { capture: vi.fn(), people: { set: vi.fn() } } }));

import { buildOnboardingPersonProperties, captureOnboardingCompletion } from '../onboardingAnalytics';
import { completeFirstRunSetupIfPending, ONBOARDING_SETUP_DRAFT_KEY, readOnboardingSetupDraft, saveOnboardingSetupDraft } from '../onboardingCompletion';
import { analyticsClient } from '../../analytics/track';
import { KEPT_PERSON_PROPERTIES } from '../../../shared/analytics/posthogIngestAllowList';
import { claimFirstRunCompletion } from '../../../main/window/firstRunCompletion';

/**
 * Onboarding sets person properties, and `client.people.set(...)` ships them
 * as a PostHog `$set` event.
 *
 * `$set` is dropped wholesale at ingestion (~19,000/day) EXCEPT when its payload
 * carries one of `KEPT_PERSON_PROPERTIES`. The transformation matches on the
 * key NAME and cannot validate it, so renaming a key here silently stops
 * collection with no error at either end -- which is how five days of signups
 * (2026-09-05 to 2026-09-09) were lost before the PM noticed.
 *
 * These tests are the only thing tying the producer to that list.
 */
describe('buildOnboardingPersonProperties', () => {
  /**
   * The payload must contain at least one kept key, or the whole `$set` is
   * discarded and every property in it is lost -- not just the unrecognized one.
   */
  it('produces a payload the ingestion filter will keep when the referral question was answered', () => {
    const keys = Object.keys(buildOnboardingPersonProperties({ developerMode: true, referralSource: 'search:markdown editor' }));
    const kept = keys.filter((k) => (KEPT_PERSON_PROPERTIES as readonly string[]).includes(k));

    expect(kept).toEqual(['referral_source', 'referral_search_detail']);
  });

  /**
   * A user who answers nothing produces a payload with no kept key, so it is
   * dropped. That is correct -- there is nothing in it worth 19,000 events a day
   * -- but it is asserted so the behaviour is a decision rather than a surprise.
   */
  it('is droppable when the user answered nothing', () => {
    const keys = Object.keys(buildOnboardingPersonProperties({ developerMode: false, referralSource: null }));
    const kept = keys.filter((k) => (KEPT_PERSON_PROPERTIES as readonly string[]).includes(k));

    expect(kept).toEqual([]);
    expect(keys).toEqual(['developer_mode']);
  });
});

/**
 * `onboarding_completed` now marks the first project opening for every
 * install. The old gate dropped it when role and referral were blank, which
 * hid most completions from the funnel.
 */
describe('captureOnboardingCompletion', () => {
  const client = () => ({ capture: vi.fn(), people: { set: vi.fn() } });

  it('reports onboarding_completed when the optional question was skipped', () => {
    const c = client();
    captureOnboardingCompletion({ developerMode: true, referralSource: null }, c);

    expect(c.capture).toHaveBeenCalledWith('onboarding_completed', {
      developer_mode: true,
      mode_changed_from_default: false,
    });
  });

  it('marks a switch away from the preselected Developer mode and splits referral detail', () => {
    const c = client();
    captureOnboardingCompletion({ developerMode: false, referralSource: 'ai:asked for an editor' }, c);

    expect(c.capture).toHaveBeenCalledWith('onboarding_completed', {
      developer_mode: false,
      mode_changed_from_default: true,
      referral_source: 'ai',
      referral_ai_detail: 'asked for an editor',
    });
  });
});

describe('readOnboardingSetupDraft', () => {
  it('defaults to Developer mode with no referral when the start page saved nothing', () => {
    expect(readOnboardingSetupDraft({ getItem: () => null })).toEqual({ developerMode: true, referralSource: null });
  });

  it('ignores a malformed draft instead of failing the first project open', () => {
    expect(readOnboardingSetupDraft({ getItem: () => '{not json' })).toEqual({ developerMode: true, referralSource: null });
  });

  it('round-trips what the start page saved', () => {
    const store = new Map<string, string>();
    saveOnboardingSetupDraft({ developerMode: false, referralSource: 'friend' }, { setItem: (k, v) => store.set(k, v) });
    expect(readOnboardingSetupDraft({ getItem: (k) => store.get(k) ?? null })).toEqual({ developerMode: false, referralSource: 'friend' });
  });
});

describe('completeFirstRunSetupIfPending', () => {
  function stubWindow(completed: boolean | undefined, draft: string | null) {
    const storage = new Map<string, string>(draft ? [[ONBOARDING_SETUP_DRAFT_KEY, draft]] : []);
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'onboarding:get') return { unifiedOnboardingCompleted: completed };
      if (channel === 'onboarding:claim-first-run-completion') return { claimed: !completed };
      return undefined;
    });
    vi.stubGlobal('window', {
      electronAPI: { invoke },
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
    });
    return { invoke, storage };
  }

  it('saves the start page answers and reports completion when the first project opens', async () => {
    vi.mocked(analyticsClient.capture).mockClear();
    const { invoke, storage } = stubWindow(undefined, JSON.stringify({ developerMode: false, referralSource: 'github' }));

    await expect(completeFirstRunSetupIfPending()).resolves.toEqual({ developerMode: false, referralSource: 'github' });

    expect(invoke).toHaveBeenCalledWith('onboarding:claim-first-run-completion', { developerMode: false, referralSource: 'github' });
    expect(analyticsClient.capture).toHaveBeenCalledWith('onboarding_completed', expect.objectContaining({ developer_mode: false }));
    expect(storage.has(ONBOARDING_SETUP_DRAFT_KEY)).toBe(false);
    vi.unstubAllGlobals();
  });

  it('does nothing for an install that already finished setup', async () => {
    vi.mocked(analyticsClient.capture).mockClear();
    const { invoke } = stubWindow(true, null);

    await expect(completeFirstRunSetupIfPending()).resolves.toBeNull();

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(analyticsClient.capture).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

/**
 * Two project windows can mount at once on a fresh install (a forced new
 * window, a Finder open next to the start page). Each is its own renderer
 * with its own copy of this module, sharing one main-process store. The
 * funnel counts `onboarding_completed` once per install.
 */
describe('first-run completion across windows', () => {
  function fakeMain(options: { failDeveloperModeWrite?: boolean } = {}) {
    const store: Record<string, unknown> = { developerMode: false };
    let failWrite = options.failDeveloperModeWrite ?? false;
    const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const mainStore = {
      isCompleted: () => store.unifiedOnboardingCompleted === true,
      isDeveloperMode: () => store.developerMode === true,
      setDeveloperMode: (enabled: boolean) => {
        if (failWrite) throw new Error('disk full');
        store.developerMode = enabled;
      },
      markCompleted: (referralSource: string | undefined) => {
        store.unifiedOnboardingCompleted = true;
        store.onboardingCompleted = true;
        if (referralSource) store.referralSource = referralSource;
      },
    };
    // Every IPC round trip yields, as it does across real processes.
    const invoke = async (channel: string, arg?: any) => {
      await tick();
      switch (channel) {
        case 'onboarding:get':
          return { unifiedOnboardingCompleted: store.unifiedOnboardingCompleted };
        case 'onboarding:update':
          Object.assign(store, arg);
          return undefined;
        case 'developer-mode:set':
          mainStore.setDeveloperMode(arg);
          return undefined;
        case 'onboarding:claim-first-run-completion':
          return claimFirstRunCompletion(arg, mainStore);
        default:
          return undefined;
      }
    };
    return { store, invoke, allowWrites: () => { failWrite = false; } };
  }

  /** A fresh module instance per window, as each renderer loads its own. */
  async function loadWindow(invoke: (channel: string, arg?: any) => Promise<unknown>, capture: ReturnType<typeof vi.fn>) {
    vi.resetModules();
    vi.doMock('../../analytics/track', () => ({ analyticsClient: { capture, people: { set: vi.fn() } } }));
    const storage = new Map<string, string>();
    vi.stubGlobal('window', {
      electronAPI: { invoke },
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
    });
    const mod = await import('../onboardingCompletion');
    return mod.completeFirstRunSetupIfPending;
  }

  it('reports onboarding_completed once when two windows complete setup together', async () => {
    const main = fakeMain();
    const capture = vi.fn();
    const completeA = await loadWindow(main.invoke, capture);
    const completeB = await loadWindow(main.invoke, capture);

    await Promise.all([completeA(), completeB()]);

    expect(capture.mock.calls.filter(([event]) => event === 'onboarding_completed')).toHaveLength(1);
    expect(main.store.unifiedOnboardingCompleted).toBe(true);
    vi.unstubAllGlobals();
    vi.doUnmock('../../analytics/track');
  });

  it('leaves setup pending when the developer-mode write fails, so the next window reports it', async () => {
    const main = fakeMain({ failDeveloperModeWrite: true });
    const capture = vi.fn();
    const complete = await loadWindow(main.invoke, capture);

    await expect(complete()).rejects.toThrow('disk full');
    expect(main.store.unifiedOnboardingCompleted).toBeUndefined();
    expect(capture).not.toHaveBeenCalledWith('onboarding_completed', expect.anything());

    main.allowWrites();
    await complete();
    expect(capture.mock.calls.filter(([event]) => event === 'onboarding_completed')).toHaveLength(1);
    expect(main.store.developerMode).toBe(true);
    vi.unstubAllGlobals();
    vi.doUnmock('../../analytics/track');
  });
});
