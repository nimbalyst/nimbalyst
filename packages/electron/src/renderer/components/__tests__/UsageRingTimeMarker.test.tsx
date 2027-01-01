// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { UsageIndicator } from '../UsageIndicator/UsageIndicator';
import { providerUsageAtom } from '../../store/atoms/providerUsageAtoms';
import { claudeUsageSnapshot } from '../../../shared/claudeUsage';
import { codexUsageSnapshot } from '../../../shared/codexUsage';
import { geminiUsageSnapshot } from '../../../shared/geminiUsage';

vi.mock('../UsageIndicator/UsagePopover', () => ({ UsagePopover: () => null }));
vi.mock('../../store/listeners/providerUsageListeners', () => ({ refreshProviderUsage: vi.fn() }));
const now = Date.parse('2026-11-16T00:00:00Z');
const reset = (ms: number) => new Date(now + ms).toISOString();
const hour = 3600000;
beforeEach(() => vi.useFakeTimers({ now }));
afterEach(() => { cleanup(); vi.useRealTimers(); });
function showClaude(resetsAt: string | null, error?: string, fiveHour = true) {
  const store = createStore();
  store.set(providerUsageAtom('claude'), claudeUsageSnapshot({ fiveHour: fiveHour ? { utilization: 20, resetsAt } : null,
    sevenDay: { utilization: 20, resetsAt }, lastUpdated: now, error }));
  render(<Provider store={store}><UsageIndicator provider="claude" /></Provider>);
}
function showCodex(resetsAt: string | null, duration: number | null, error?: string) {
  const store = createStore();
  store.set(providerUsageAtom('codex'), codexUsageSnapshot({ limits: [{ id: 'account', name: 'Account', planType: null, credits: null,
    individualLimit: null, rateLimitReachedType: null, windows: [{ slot: 'primary', usedPercent: 30, windowDurationMins: duration, resetsAt }] }],
    lastUpdated: now, error }));
  render(<Provider store={store}><UsageIndicator provider="codex" /></Provider>);
}
describe('gutter elapsed markers', () => {
  it('places Claude session and weekly markers at the matching window angle', () => {
    showClaude(reset(5 * hour * .75));
    let marker = screen.getByTestId('claude-usage-time-marker');
    expect(Number(marker.getAttribute('x1'))).toBeCloseTo(16);
    const outerRadius = () => Math.max(...Array.from(
      screen.getByTestId('claude-usage-indicator').querySelectorAll('circle'),
      circle => Number(circle.getAttribute('r')),
    ));
    expect(Number(marker.getAttribute('y1'))).toBeCloseTo(16 + outerRadius() - 1.25);
    expect(Number(marker.getAttribute('y2'))).toBeCloseTo(16 + outerRadius() + 1.25);
    // Claude nests its weekly ring inside the session ring: a track and a band for each.
    expect(marker.closest('svg')?.querySelectorAll('circle')).toHaveLength(4);
    cleanup();
    showClaude(reset(7 * 24 * hour * .75), undefined, false);
    marker = screen.getByTestId('claude-usage-time-marker');
    expect(Number(marker.getAttribute('y1'))).toBeCloseTo(16 + outerRadius() - 1.25);
  });
  it('places Codex at the selected window angle and adds no ring', () => {
    showCodex(reset(5 * hour * .75), 300);
    const marker = screen.getByTestId('codex-usage-time-marker');
    expect(Number(marker.getAttribute('x1'))).toBeCloseTo(16);
    expect(Number(marker.getAttribute('y1'))).toBeCloseTo(26.5);
    expect(marker.closest('svg')?.querySelectorAll('circle')).toHaveLength(2);
  });
  it('places the Gemini marker on its most-used bucket window', () => {
    const store = createStore();
    store.set(providerUsageAtom('gemini'), geminiUsageSnapshot({ available: true, lastUpdated: now, groups: [{ name: 'Gemini Models', buckets: [
      { window: 'weekly', name: 'Weekly', remainingFraction: 0.9, resetsAt: reset(7 * 24 * hour * .75) },
      { window: '5h', name: '5 hour', remainingFraction: 0.4, resetsAt: reset(5 * hour * .5) },
    ] }] }));
    render(<Provider store={store}><UsageIndicator provider="gemini" /></Provider>);
    const marker = screen.getByTestId('gemini-usage-time-marker');
    // Half of the 5-hour window elapsed: the tick sits opposite twelve o'clock.
    expect(Number(marker.getAttribute('x1'))).toBeCloseTo(16 - 10.5);
    expect(Number(marker.getAttribute('y1'))).toBeCloseTo(16);
    expect(screen.getByTestId('gemini-usage-indicator').textContent).toBe('60%');
  });
  it('advances while mounted and disappears after the reset', () => {
    showClaude(reset(30_000));
    // 30 seconds before the session resets the tick sits just short of twelve o'clock.
    expect(Number(screen.getByTestId('claude-usage-time-marker').getAttribute('x1'))).toBeCloseTo(28.75, 1);
    expect(Number(screen.getByTestId('claude-usage-time-marker').getAttribute('y1'))).toBeLessThan(16);
    act(() => vi.advanceTimersByTime(30_000));
    expect(screen.queryByTestId('claude-usage-time-marker')).toBeNull();
  });
  it('omits ticks for unknown, invalid and expired timing', () => {
    for (const date of [null, 'bad', reset(-1)]) {
      showClaude(date);
      expect(screen.queryByTestId('claude-usage-time-marker')).toBeNull();
      cleanup();
      showCodex(date, 300);
      expect(screen.queryByTestId('codex-usage-time-marker')).toBeNull();
      cleanup();
    }
    showCodex(reset(hour), null);
    expect(screen.queryByTestId('codex-usage-time-marker')).toBeNull();
  });
});
