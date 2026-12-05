// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { getAnalyticsProvider, setAnalyticsProvider } from '../store';

vi.mock('electron-store', () => ({ default: class extends Map { constructor() { super(); } } }));

it('routes release analytics to both providers unless the user selected one', () => {
  vi.stubEnv('NODE_ENV', 'production');
  try {
    expect(getAnalyticsProvider()).toBe('both');
    setAnalyticsProvider('posthog');
    expect(getAnalyticsProvider()).toBe('posthog');
  } finally {
    vi.unstubAllEnvs();
  }
});
