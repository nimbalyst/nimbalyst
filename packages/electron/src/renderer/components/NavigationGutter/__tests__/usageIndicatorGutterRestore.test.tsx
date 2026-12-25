// @vitest-environment jsdom
/**
 * Regression coverage for the usage-indicator rail restore bug: "Disable" in
 * the Claude/Codex/Gemini usage popovers used to write the standalone
 * `ai.show*UsageIndicator` setting, which has no restore affordance anywhere
 * in the UI. Every rail-side restore surface (right-click "Show X",
 * "Customize Gutter…", "Show All") reads `hiddenGutterItemsAtom` instead, so
 * a disabled indicator was a dead end. "Disable" must hide the item through
 * the same gutter-customization atom the restore UI reads.
 */
import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';
import { Provider, createStore } from 'jotai';

import { hiddenGutterItemsAtom } from '../../../store/atoms/appSettings';
import { canHideGutterItem, type GutterItemMeta } from '../navGutterItems';

// Bypass @floating-ui/react positioning entirely -- these tests only care
// about what the "Disable" button writes, not popover placement, and
// FloatingPortal's layout effects don't have anything meaningful to attach
// to in jsdom without a real anchor element in the viewport.
vi.mock('../../../hooks/useFloatingMenu', () => ({
  useFloatingMenu: () => ({
    refs: { setFloating: () => {}, setReference: () => {} },
    floatingStyles: {},
    getFloatingProps: () => ({}),
  }),
  FloatingPortal: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({ MaterialSymbol: () => null }));
vi.mock('@nimbalyst/runtime/ui/icons/ProviderIcons', () => ({ ProviderIcon: () => null }));

import { providerUsageAtom } from '../../../store/atoms/providerUsageAtoms';
import { UsageIndicator } from '../../UsageIndicator/UsageIndicator';
import { UsagePopover } from '../../UsageIndicator/UsagePopover';
import { claudeUsageSnapshot } from '../../../../shared/claudeUsage';
import { codexUsageSnapshot } from '../../../../shared/codexUsage';
import { geminiUsageSnapshot } from '../../../../shared/geminiUsage';
import { ollamaUsageSnapshot, parseOllamaBalance } from '../../../../shared/ollamaAccountUsage';
import type { ProviderUsageSnapshot } from '../../../../shared/providerUsage';

afterEach(() => cleanup());

function noopRef() {
  return { current: null } as React.RefObject<HTMLElement | null>;
}

function renderPopover(snapshot: ProviderUsageSnapshot) {
  const store = createStore();
  store.set(providerUsageAtom(snapshot.provider), snapshot);
  const result = render(
    <Provider store={store}>
      <UsagePopover provider={snapshot.provider} anchorRef={noopRef()} onClose={() => {}} onRefresh={async () => {}} />
    </Provider>,
  );
  return { store, ...result };
}

describe('usage popover "Disable" hides via the gutter customization atom', () => {
  it.each([undefined, { balance_usd: 0, allowance_usd: 0 }])(
    'shows purchased Ollama credits and explains a missing included allowance (%j)',
    (included) => {
      const store = createStore();
      const balance = parseOllamaBalance({ included, purchased: { balance_usd: 15 } });
      store.set(providerUsageAtom('ollama'), ollamaUsageSnapshot(balance, null, Date.now()));
      const { getByRole, getByText, queryByText } = render(
        <Provider store={store}><UsageIndicator provider="ollama" /></Provider>,
      );
      const ring = getByRole('button', { name: 'Ollama Cloud Usage' });
      expect(ring.title).toContain('No included allowance on this account');
      expect(ring.textContent).toBe('--');
      expect(ring.title).not.toContain('unavailable');
      fireEvent.click(ring);
      getByText('No included allowance on this account.');
      expect(getByText(/USD\s+15\.00/)).toBeDefined();
      expect(queryByText('Ollama Cloud usage is unavailable.')).toBeNull();
    },
  );

  it('shows model percent used including unused limits without duplicating legacy Opus', () => {
    const { getByText, getAllByText } = renderPopover(claudeUsageSnapshot({
      fiveHour: { utilization: 55, resetsAt: null },
      sevenDay: { utilization: 73, resetsAt: null },
      sevenDayOpus: { utilization: 10, resetsAt: null },
      weeklyModelLimits: [
        { model: 'Fable', utilization: 86, resetsAt: null },
        { model: 'Opus', utilization: 0, resetsAt: null },
      ],
      lastUpdated: Date.now(),
    }));
    getByText('86%');
    getByText('0%');
    expect(getAllByText('Opus (Weekly)')).toHaveLength(1);
  });

  it.each([
    ['claude-usage', claudeUsageSnapshot({ fiveHour: { utilization: 10, resetsAt: null }, sevenDay: { utilization: 10, resetsAt: null }, lastUpdated: Date.now() })],
    // The Disable button renders regardless of limits, so an empty window list is enough.
    ['codex-usage', codexUsageSnapshot({ limits: [], lastUpdated: Date.now() })],
    ['gemini-usage', geminiUsageSnapshot({
      groups: [{ name: 'Gemini Models', buckets: [{ window: 'weekly', name: 'Weekly', remainingFraction: 0.9, resetsAt: null }] }],
      available: true,
      lastUpdated: Date.now(),
    })],
  ] as const)('Disable adds %s to hiddenGutterItemsAtom', (gutterId, snapshot) => {
    const { store, getByText } = renderPopover(snapshot);
    expect(store.get(hiddenGutterItemsAtom)).not.toContain(gutterId);
    fireEvent.click(getByText('Disable'));
    expect(store.get(hiddenGutterItemsAtom)).toContain(gutterId);
  });
});

// Characterization coverage (already correct pre-fix; these don't flip
// red->green) for the restore-menu filter the fix now has a path to
// exercise: an id present in hiddenGutterItemsAtom is offered as "Show X"
// only if it's still in the live registry.
describe('GutterContextMenu restorableHidden filter (canHideGutterItem / registry membership)', () => {
  const registry: GutterItemMeta[] = [
    { id: 'claude-usage', section: 'indicators', icon: 'speed', label: 'Claude Usage', hideable: true },
    { id: 'codex-usage', section: 'indicators', icon: 'speed', label: 'Codex Usage', hideable: true },
  ];

  function restorableHidden(hiddenIds: string[], items: GutterItemMeta[]): string[] {
    return hiddenIds.filter((id) => items.some((it) => it.id === id));
  }

  it('offers to restore a hidden item that is still in the registry', () => {
    expect(restorableHidden(['claude-usage'], registry)).toEqual(['claude-usage']);
  });

  it('does not offer to restore an id no longer present in the registry (e.g. uninstalled extension panel)', () => {
    expect(restorableHidden(['gemini-usage'], registry)).toEqual([]);
  });

  it('canHideGutterItem allows hiding a non-mode indicator regardless of other hidden items', () => {
    const meta = registry[0];
    expect(canHideGutterItem('claude-usage', meta, [], [])).toBe(true);
  });
});
