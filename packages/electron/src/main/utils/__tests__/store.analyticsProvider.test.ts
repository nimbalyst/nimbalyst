// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { getAnalyticsProvider } from '../store';

const legacy = vi.hoisted(() => ({ provider: 'both' }));
vi.mock('electron-store', () => ({ default: class {
  get() { return legacy.provider; }
} }));

it.each(['both', 'posthog', 'usercurrent'])('uses only UserCurrent with a saved %s override', (provider) => {
  legacy.provider = provider;
  expect(getAnalyticsProvider()).toBe('usercurrent');
});
