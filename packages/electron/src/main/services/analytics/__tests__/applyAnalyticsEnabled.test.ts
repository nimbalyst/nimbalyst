// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mirrors the real service: optIn/optOut persist the setting, and
// allowedToSendAnalytics reads it back unless the environment suppresses it.
let settingEnabled = true;
let envSuppressed = false;
const optIn = vi.fn(async () => { settingEnabled = true; });
const optOut = vi.fn(async () => { settingEnabled = false; });
const allowedToSendAnalytics = () => !envSuppressed && settingEnabled;
vi.mock('../AnalyticsService', () => ({
  AnalyticsService: { getInstance: () => ({ optIn, optOut, allowedToSendAnalytics }) },
}));

import { applyAnalyticsEnabled } from '../applyAnalyticsEnabled';

describe('applyAnalyticsEnabled', () => {
  beforeEach(() => { settingEnabled = true; envSuppressed = false; vi.clearAllMocks(); });
  it('persists consent through the router', async () => {
    await applyAnalyticsEnabled(false);
    expect(optOut).toHaveBeenCalledOnce();
    expect(settingEnabled).toBe(false);
    await applyAnalyticsEnabled(true);
    expect(optIn).toHaveBeenCalledOnce();
    expect(settingEnabled).toBe(true);
  });
});
