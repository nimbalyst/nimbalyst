// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { ClaudeUsageIndicator } from '../ClaudeUsageIndicator/ClaudeUsageIndicator';
import { CodexUsageIndicator } from '../CodexUsageIndicator/CodexUsageIndicator';
import { claudeUsageAtom } from '../../store/atoms/claudeUsageAtoms';
import { codexUsageAtom } from '../../store/atoms/codexUsageAtoms';

vi.mock('../ClaudeUsageIndicator/ClaudeUsagePopover', () => ({ ClaudeUsagePopover: () => null }));
vi.mock('../CodexUsageIndicator/CodexUsagePopover', () => ({ CodexUsagePopover: () => null }));
vi.mock('../../store/listeners/claudeUsageListeners', () => ({ refreshClaudeUsage: vi.fn() }));
vi.mock('../../store/listeners/codexUsageListeners', () => ({ refreshCodexUsage: vi.fn() }));
const now = Date.parse('2026-11-16T00:00:00Z');
const reset = (ms: number) => new Date(now + ms).toISOString();
const hour = 3600000;
beforeEach(() => vi.useFakeTimers({ now }));
afterEach(() => { cleanup(); vi.useRealTimers(); });
function showClaude(resetsAt: string | null, error?: string, fiveHour = true) {
  const store = createStore();
  store.set(claudeUsageAtom, { fiveHour: fiveHour ? { utilization: 20, resetsAt } : null,
    sevenDay: { utilization: 20, resetsAt }, lastUpdated: now, error });
  render(<Provider store={store}><ClaudeUsageIndicator /></Provider>);
}
function showCodex(resetsAt: string | null, duration: number | null, error?: string) {
  const store = createStore();
  store.set(codexUsageAtom, { limits: [{ id: 'account', name: 'Account', planType: null, credits: null,
    individualLimit: null, rateLimitReachedType: null, windows: [{ slot: 'primary', usedPercent: 30, windowDurationMins: duration, resetsAt }] }],
    lastUpdated: now, error });
  render(<Provider store={store}><CodexUsageIndicator /></Provider>);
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
    expect(Number(marker.getAttribute('y1'))).toBeCloseTo(16 + outerRadius() - 1.5);
    expect(Number(marker.getAttribute('y2'))).toBeCloseTo(16 + outerRadius() + 1.5);
    expect(marker.closest('svg')?.querySelectorAll('circle')).toHaveLength(0);
    cleanup();
    showClaude(reset(7 * 24 * hour * .75), undefined, false);
    marker = screen.getByTestId('claude-usage-time-marker');
    expect(Number(marker.getAttribute('y1'))).toBeCloseTo(16 + outerRadius() - 1.5);
  });
  it('places Codex at the selected window angle and adds no ring', () => {
    showCodex(reset(5 * hour * .75), 300);
    const marker = screen.getByTestId('codex-usage-time-marker');
    expect(Number(marker.getAttribute('x1'))).toBeCloseTo(16);
    expect(Number(marker.getAttribute('y1'))).toBeCloseTo(26.5);
    expect(marker.closest('svg')?.querySelectorAll('circle')).toHaveLength(2);
  });
  it('advances while mounted and disappears after the reset', () => {
    showClaude(reset(30_000));
    expect(screen.getByTestId('claude-usage-time-marker')).toBeTruthy();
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
