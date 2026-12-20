// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { UsagePopover } from '../UsageIndicator/UsagePopover';
import { providerUsageAtom } from '../../store/atoms/providerUsageAtoms';
import { claudeUsageSnapshot, type ClaudeUsageData } from '../../../shared/claudeUsage';
import { codexUsageSnapshot, type CodexUsageData } from '../../../shared/codexUsage';
import { geminiUsageSnapshot, type GeminiUsageData } from '../../../shared/geminiUsage';
import type { ProviderUsageSnapshot } from '../../../shared/providerUsage';
import { limitRatio, formatLimitRatio } from '../limitRatio';

vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({ MaterialSymbol: () => null }));
vi.mock('@nimbalyst/runtime/ui/icons/ProviderIcons', () => ({ ProviderIcon: () => null }));
vi.mock('../../hooks/useFloatingMenu', () => ({
  useFloatingMenu: () => ({ refs: { setReference: () => {}, setFloating: () => {} }, floatingStyles: {}, getFloatingProps: () => ({}) }),
  FloatingPortal: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../../store/atoms/appSettings', async () => {
  const { atom } = await import('jotai');
  return { toggleGutterItemHiddenAtom: atom(null, () => {}) };
});
vi.mock('../UsageHistory/WeeklyUsageHistory', () => ({ WeeklyUsageHistory: () => null }));

const fixedNow = new Date('2026-11-16T00:00:00.000Z');
const fiveHours = 5 * 60 * 60 * 1000;
const sevenDays = 7 * 24 * 60 * 60 * 1000;
const anchorRef = { current: null };
const popoverProps = { anchorRef, onClose: () => {}, onRefresh: async () => {} };

function renderPopover(snapshot: ProviderUsageSnapshot, onRefresh = async () => {}) {
  const store = createStore();
  store.set(providerUsageAtom(snapshot.provider), snapshot);
  const view = <Provider store={store}><UsagePopover provider={snapshot.provider} {...popoverProps} onRefresh={onRefresh} /></Provider>;
  return { view, ...render(view) };
}
const meterRow = (text: string) => screen.getByText(text).closest('.usage-meter');

beforeEach(() => vi.useFakeTimers({ now: fixedNow }));
afterEach(() => { cleanup(); vi.useRealTimers(); });

function expectWindowElapsed(root: Element | null, percent: number) {
  expect(root?.textContent).toContain(`[${percent}% passed]`);
  expect(root?.querySelector(`[title="${percent}% of window elapsed"]`)).not.toBeNull();
}

it('calculates the historical ratio without rounding inputs and handles invalid values', () => {
  expect(limitRatio(30, 10)).toBe(3);
  expect(limitRatio(49.6, 20)).toBe(2.48);
  expect(formatLimitRatio(limitRatio(49.6, 20))).toBe('2.5×');
  expect(formatLimitRatio(limitRatio(30, 0))).toBe('∞');
  expect(limitRatio(0, 0)).toBeNull();
  expect(limitRatio(0, 20)).toBe(0);
  for (const bad of [-1, NaN, Infinity]) expect(limitRatio(30, bad)).toBeNull();
  expect(limitRatio(null, 10)).toBeNull();
});

describe('usage popover elapsed time', () => {
  it('shows elapsed text for every rendered Claude window', () => {
    const reset = new Date(fixedNow.getTime() + fiveHours * 0.51).toISOString();
    renderPopover(claudeUsageSnapshot({
      fiveHour: { utilization: 20, resetsAt: reset },
      sevenDay: { utilization: 20, resetsAt: new Date(fixedNow.getTime() + sevenDays * 0.51).toISOString() },
      weeklyModelLimits: [{ model: 'Fable', utilization: 20, resetsAt: new Date(fixedNow.getTime() + sevenDays * 0.51).toISOString() }],
      sevenDayOpus: { utilization: 20, resetsAt: new Date(fixedNow.getTime() + sevenDays * 0.51).toISOString() },
      lastUpdated: fixedNow.getTime(),
    }));
    for (const heading of ['Session', 'Weekly', 'Fable (Weekly)', 'Opus (Weekly)']) {
      expectWindowElapsed(meterRow(heading), 49);
      expect(meterRow(heading)?.textContent).toContain('Limit ratio: 2.5×');
    }
  });

  it('hides the session row on Claude plans without a 5-hour limit', () => {
    renderPopover(claudeUsageSnapshot({ fiveHour: null, sevenDay: { utilization: 20, resetsAt: null }, lastUpdated: fixedNow.getTime() } as ClaudeUsageData));
    expect(screen.queryByText('Session')).toBeNull();
    expect(meterRow('Weekly')).not.toBeNull();
  });

  it('covers Codex valid zero, rounding, and missing or invalid duration/reset timing', () => {
    renderPopover(codexUsageSnapshot({
      lastUpdated: fixedNow.getTime(),
      limits: [{ id: 'account', name: 'Account', planType: null, credits: null, individualLimit: null, rateLimitReachedType: null, windows: [
        { slot: 'primary', usedPercent: 20, windowDurationMins: 300, resetsAt: new Date(fixedNow.getTime() + fiveHours).toISOString() },
        { slot: 'secondary', usedPercent: 20, windowDurationMins: 300, resetsAt: new Date(fixedNow.getTime() + fiveHours * 0.504).toISOString() },
      ] }, { id: 'unknown', name: 'Unknown', planType: null, credits: null, individualLimit: null, rateLimitReachedType: null, windows: [
        { slot: 'primary', usedPercent: 20, windowDurationMins: null, resetsAt: new Date(fixedNow.getTime() + fiveHours * 0.51).toISOString() },
        { slot: 'secondary', usedPercent: 20, windowDurationMins: 300, resetsAt: 'not-a-date' },
      ] }],
    } as CodexUsageData));
    const sections = [...document.querySelectorAll('.usage-meter')];
    expect(sections).toHaveLength(4);
    expectWindowElapsed(sections[0], 0);
    expectWindowElapsed(sections[1], 50);
    expect(sections[0].textContent).toContain('Limit ratio: 0.0×');
    expect(sections[1].textContent).toContain('Limit ratio: 2.5×');
    for (const section of sections.slice(2)) {
      expect(section.textContent).not.toMatch(/passed/);
      expect(section.textContent).toContain('Limit ratio: unavailable');
      expect(section.querySelector('[title$="of window elapsed"]')).toBeNull();
    }
  });

  it('shows Gemini remaining quota with the pace marker for its 5-hour and weekly buckets', () => {
    renderPopover(geminiUsageSnapshot({
      available: true, lastUpdated: fixedNow.getTime(),
      groups: [{ name: 'Gemini Models', description: 'Pro and Flash', buckets: [
        { window: 'weekly', name: 'Weekly', remainingFraction: 0.8, resetsAt: new Date(fixedNow.getTime() + sevenDays * 0.51).toISOString() },
        { window: '5h', name: '5 hour', remainingFraction: 0.8, resetsAt: new Date(fixedNow.getTime() + fiveHours * 0.51).toISOString() },
      ] }],
    } as GeminiUsageData));
    expect(screen.getByText('Gemini Models')).not.toBeNull();
    expect(screen.getByText('Pro and Flash')).not.toBeNull();
    for (const label of ['Weekly', '5-hour']) {
      expect(meterRow(label)?.textContent).toContain('80% left');
      expectWindowElapsed(meterRow(label), 49);
      expect(meterRow(label)?.textContent).toContain('Limit ratio: 2.5×');
    }
  });

  it('keeps stale Gemini meters below the read error, and shows a lone error in place of meters', () => {
    renderPopover(geminiUsageSnapshot({
      available: true, lastUpdated: fixedNow.getTime(), error: 'Check that you are signed in with `agy login`.',
      groups: [{ name: 'Gemini Models', buckets: [{ window: 'weekly', name: 'Weekly', remainingFraction: 0.5, resetsAt: null }] }],
    }));
    expect(screen.getByText('Check that you are signed in with `agy login`.')).not.toBeNull();
    expect(meterRow('Weekly')).not.toBeNull();
    cleanup();
    renderPopover(geminiUsageSnapshot({ groups: [], available: false, lastUpdated: 0, error: 'Install the Antigravity CLI to see Gemini usage.' }));
    expect(screen.getByText('Install the Antigravity CLI to see Gemini usage.')).not.toBeNull();
    expect(document.querySelectorAll('.usage-meter')).toHaveLength(0);
    expect(screen.queryByText(/^Updated/)).toBeNull();
  });

  it('asks main for a usage read once when the Gemini popover opens, and not for Claude', () => {
    const onRefresh = vi.fn(async () => {});
    const { view, rerender } = renderPopover(geminiUsageSnapshot({ groups: [], available: true, lastUpdated: fixedNow.getTime() }), onRefresh);
    rerender(view);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    cleanup();
    const claudeRefresh = vi.fn(async () => {});
    renderPopover(claudeUsageSnapshot({ fiveHour: null, sevenDay: { utilization: 1, resetsAt: null }, lastUpdated: 1 }), claudeRefresh);
    expect(claudeRefresh).not.toHaveBeenCalled();
  });

  it('clamps elapsed time at both reset boundaries and omits invalid reset data', () => {
    renderPopover(claudeUsageSnapshot({
      fiveHour: { utilization: 20, resetsAt: new Date(fixedNow.getTime() + fiveHours).toISOString() },
      sevenDay: { utilization: 20, resetsAt: new Date(fixedNow.getTime() - 1).toISOString() },
      weeklyModelLimits: [{ model: 'Invalid', utilization: 20, resetsAt: 'not-a-date' }],
      lastUpdated: fixedNow.getTime(),
    }));
    const sections = document.querySelectorAll('.usage-meter');
    expectWindowElapsed(sections[0], 0);
    // An expired window shows "Resets in Now" with no elapsed suffix or ratio line.
    expect(sections[1].textContent).toContain('Resets in Now');
    expect(sections[1].textContent).not.toMatch(/passed/);
    expect(sections[1].textContent).not.toMatch(/Limit ratio/);
    const invalid = meterRow('Invalid (Weekly)');
    expect(invalid?.querySelector('[title$="of window elapsed"]')).toBeNull();
    expect(invalid?.textContent).not.toMatch(/passed/);
  });

  it('shows the Codex limits-unavailable notice and reset credits', () => {
    renderPopover(codexUsageSnapshot({
      limits: [], limitsAvailable: false, tokenUsage: { totalTokens: 5, lastTokens: null },
      rateLimitResetCredits: { availableCount: 2, credits: null }, lastUpdated: fixedNow.getTime(),
    }));
    expect(screen.getByText('Usage detected, but Codex limits are unavailable in recent session data.')).not.toBeNull();
    expect(screen.getByText('2 full resets available')).not.toBeNull();
  });

  it('renders provider detail beside an error that has no meters', () => {
    renderPopover({
      provider: 'codex', meters: [], ringMeterId: null, lastUpdated: 1, error: 'Sign in again',
      extras: { codex: { limits: [], rateLimitResetCredits: { availableCount: 1, credits: null } } },
    });
    expect(screen.getByText('Sign in again')).not.toBeNull();
    expect(screen.getByText('1 full reset available')).not.toBeNull();
  });
});
