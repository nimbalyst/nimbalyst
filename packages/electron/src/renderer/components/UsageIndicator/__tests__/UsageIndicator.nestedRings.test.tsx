// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { UsageIndicator } from '../UsageIndicator';
import { normalizeProviderUsageSnapshot, providerUsageAtom } from '../../../store/atoms/providerUsageAtoms';
import { claudeUsageSnapshot, parseClaudeUsageResponse } from '../../../../shared/claudeUsage';
import { geminiUsageSnapshot } from '../../../../shared/geminiUsage';

vi.mock('../UsagePopover', () => ({ UsagePopover: () => null }));
vi.mock('../../../store/listeners/providerUsageListeners', () => ({ refreshProviderUsage: vi.fn() }));

const now = Date.parse('2026-11-16T00:00:00Z');
const hour = 3_600_000;
const week = 7 * 24 * hour;
const reset = (ms: number) => new Date(now + ms).toISOString();
beforeEach(() => vi.useFakeTimers({ now }));
afterEach(() => { cleanup(); vi.useRealTimers(); });

const scoped = (name: string, percent: unknown, over: Record<string, unknown> = {}) => ({
  kind: 'weekly_scoped', percent, resets_at: reset(week * .75), is_active: true,
  scope: { model: { id: null, display_name: name } }, ...over,
});

/** The whole path a live response takes: API payload, snapshot, IPC check, gutter. */
function show(response: Record<string, unknown>) {
  const store = createStore();
  store.set(providerUsageAtom('claude'),
    normalizeProviderUsageSnapshot(claudeUsageSnapshot(parseClaudeUsageResponse(response, now))));
  render(<Provider store={store}><UsageIndicator provider="claude" /></Provider>);
  return screen.getByTestId('claude-usage-indicator');
}
const rings = () => [...document.querySelectorAll('[data-usage-label]')];
const labels = () => rings().map(ring => ring.getAttribute('data-usage-label'));
const ring = (label: string) => rings().find(item => item.getAttribute('data-usage-label') === label)!;
const fill = (label: string) =>
  1 - Number(ring(label).getAttribute('stroke-dashoffset')) / Number(ring(label).getAttribute('stroke-dasharray'));
const ticks = () => [...document.querySelectorAll('line')];

const session = { utilization: 25, resets_at: reset(5 * hour * .75) };
const weekly = { utilization: 50, resets_at: reset(week * .75) };

describe('Claude nested usage rings', () => {
  it('draws session, weekly and scoped limits from outer to inner', () => {
    const button = show({ five_hour: session, seven_day: weekly, limits: [scoped('Opus', 75)] });
    expect(labels()).toEqual(['Session', 'Weekly', 'Opus (Weekly)']);
    expect(rings().map(item => item.getAttribute('class'))).toEqual(['stroke-green-500', 'stroke-blue-500', 'stroke-yellow-500']);
    const radii = rings().map(item => Number(item.getAttribute('r')));
    expect(radii[0]).toBe(14);
    expect(radii[0]).toBeGreaterThan(radii[1]);
    expect(radii[1]).toBeGreaterThan(radii[2]);
    expect(fill('Session')).toBeCloseTo(.25);
    expect(fill('Weekly')).toBeCloseTo(.5);
    expect(fill('Opus (Weekly)')).toBeCloseTo(.75);
    expect(button.textContent).toBe('25%');
    for (const line of ['Session: 25% used (resets ', 'Weekly: 50% used (resets ', 'Opus (Weekly): 75% used (resets ']) {
      expect(button.getAttribute('title')).toContain(line);
    }
  });

  it('has no session ring and headlines the weekly limit on a plan without a 5-hour limit', () => {
    const button = show({ five_hour: null, seven_day: weekly, limits: [scoped('Fable', 63)] });
    expect(labels()).toEqual(['Weekly', 'Fable (Weekly)']);
    expect(ring('Weekly').getAttribute('r')).toBe('14');
    expect(button.textContent).toBe('50%');
    expect(button.getAttribute('title')).not.toContain('Session');
  });

  it('draws one ring when weekly is the only limit', () => {
    show({ five_hour: null, seven_day: weekly });
    expect(labels()).toEqual(['Weekly']);
    expect(ring('Weekly').getAttribute('r')).toBe('14');
  });

  it.each([[79, 'stroke-blue-500'], [80, 'stroke-red-500']])('draws a weekly limit at %i%% as %s', (utilization, color) => {
    show({ five_hour: null, seven_day: { ...weekly, utilization } });
    expect(ring('Weekly').getAttribute('class')).toBe(color);
  });

  it('keeps a real zero as an empty ring with 0% in the centre', () => {
    const button = show({ five_hour: { utilization: 0, resets_at: null }, seven_day: weekly, limits: [scoped('Opus', 0)] });
    expect(labels()).toEqual(['Session', 'Weekly', 'Opus (Weekly)']);
    expect(fill('Session')).toBe(0);
    expect(fill('Opus (Weekly)')).toBe(0);
    expect(button.textContent).toBe('0%');
  });

  it('leaves out an idle scoped limit at zero', () => {
    show({ five_hour: session, seven_day: weekly, limits: [scoped('Quill', 0, { is_active: false }), scoped('Opus', 5, { is_active: false })] });
    expect(labels()).toEqual(['Session', 'Weekly', 'Opus (Weekly)']);
  });

  it('takes the worse of the declared severity and the percent for a scoped ring', () => {
    show({ five_hour: session, seven_day: weekly, limits: [scoped('Opus', 20, { severity: 'critical' }), scoped('Haiku', 85, { severity: 'normal' })] });
    expect(ring('Opus (Weekly)').getAttribute('class')).toBe('stroke-red-500');
    expect(ring('Haiku (Weekly)').getAttribute('class')).toBe('stroke-red-500');
  });

  it('skips malformed limits and still draws the others', () => {
    const button = show({
      five_hour: session, seven_day: weekly,
      limits: [null, 'x', scoped('Broken', 'n/a'), scoped('Missing', null), scoped('Negative', -3), scoped(' ', 10), { kind: 'weekly_scoped', percent: 5, scope: { surface: 'web' } }, scoped('Fable', 86)],
    });
    expect(labels()).toEqual(['Session', 'Weekly', 'Fable (Weekly)']);
    expect(button.textContent).toBe('25%');
  });

  it('puts one tick in the band of each ring with a known window', () => {
    show({ five_hour: session, seven_day: weekly, limits: [scoped('FaBlE', 30), scoped('Opus', 40)] });
    expect(ticks()).toHaveLength(4);
    ['Session', 'Weekly', 'FaBlE (Weekly)', 'Opus (Weekly)'].forEach((label, index) => {
      const radius = Number(ring(label).getAttribute('r')), width = Number(ring(label).getAttribute('stroke-width'));
      // A quarter of each window has passed.
      expect(Number(ticks()[index].getAttribute('x1'))).toBeCloseTo(16);
      expect(Number(ticks()[index].getAttribute('y1'))).toBeCloseTo(16 + radius - width / 2);
      expect(Number(ticks()[index].getAttribute('y2'))).toBeCloseTo(16 + radius + width / 2);
    });
  });

  it('shows a scoped limit of an unknown window without calling it weekly and without a tick', () => {
    show({ five_hour: null, seven_day: { utilization: 5, resets_at: null }, limits: [scoped('Opus', 63, { kind: 'renamed_quota' })] });
    expect(labels()).toEqual(['Weekly', 'Opus']);
    expect(ticks()).toHaveLength(0);
  });

  it('shows two limits of the same model as two rings', () => {
    show({ five_hour: null, seven_day: weekly, limits: [scoped('Opus', 63), scoped('Opus', 20, { kind: 'renamed_quota' })] });
    expect(labels()).toEqual(['Weekly', 'Opus (Weekly)', 'Opus']);
  });

  it('shows a blank ring and the reason after a failed read', () => {
    const store = createStore();
    store.set(providerUsageAtom('claude'), claudeUsageSnapshot({
      fiveHour: { utilization: 0, resetsAt: null }, sevenDay: { utilization: 0, resetsAt: null }, lastUpdated: now, error: 'Rate limited',
    }));
    render(<Provider store={store}><UsageIndicator provider="claude" /></Provider>);
    const button = screen.getByTestId('claude-usage-indicator');
    expect(button.textContent).toBe('--');
    expect(button.getAttribute('title')).toBe('Claude usage unavailable: Rate limited');
    expect(button.querySelectorAll('circle.stroke-nim-tertiary').length).toBeGreaterThan(0);
    expect(button.querySelector('[class*="-500"]')).toBeNull();
    expect(ticks()).toHaveLength(0);
  });

  it('leaves the Gemini ring as upstream draws it: one ring for the most used bucket', () => {
    const store = createStore();
    store.set(providerUsageAtom('gemini'), geminiUsageSnapshot({ available: true, lastUpdated: now, groups: [{ name: 'Gemini Models', buckets: [
      { window: 'weekly', name: 'Weekly', remainingFraction: 0.9, resetsAt: reset(week * .75) },
      { window: '5h', name: '5 hour', remainingFraction: 0.4, resetsAt: reset(5 * hour * .5) },
    ] }] }));
    render(<Provider store={store}><UsageIndicator provider="gemini" /></Provider>);
    const circles = screen.getByTestId('gemini-usage-indicator').querySelectorAll('circle');
    expect([...circles].map(circle => [circle.getAttribute('r'), circle.getAttribute('stroke-width'), circle.getAttribute('class')]))
      .toEqual([['12', '3', 'stroke-nim-tertiary'], ['12', '3', 'stroke-yellow-500']]);
  });
});
