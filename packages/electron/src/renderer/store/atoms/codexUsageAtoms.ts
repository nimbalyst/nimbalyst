/**
 * Atoms and display helpers for Codex account usage.
 *
 * Codex rate-limit slots are not tied to fixed durations. Always derive the
 * user-facing label from windowDurationMins.
 */

import { atom } from 'jotai';
import { formatResetTime } from './claudeUsageAtoms';
import type { CodexUsageData, CodexUsageLimit, CodexUsageWindow } from '../../../shared/codexUsage';

export { formatResetTime };
export type { CodexUsageData, CodexUsageLimit, CodexUsageWindow } from '../../../shared/codexUsage';
export { formatCodexWindowLabel, formatCodexWindowSubtitle } from '../../../shared/codexUsage';

export interface CodexUsageWindowEntry {
  limit: CodexUsageLimit;
  window: CodexUsageWindow;
}

export const codexUsageAtom = atom<CodexUsageData | null>(null);

// Rail visibility of the usage indicator is governed by the NavigationGutter
// customization set (the single source of truth). Read it with
// `useAtomValue(hiddenGutterItemsAtom)` and toggle it with
// `useSetAtom(toggleGutterItemHiddenAtom)({ id: 'codex-usage', hidden })` from
// `store/atoms/appSettings`. The gutter's right-click "Show Codex Usage" /
// "Customize Gutter…" / "Show All" affordances read the same set, so hiding the
// indicator always has a matching rail-side restore. (The legacy
// `ai.showCodexUsageIndicator` setting is inert -- kept only for the one-shot
// `usageIndicatorsMigratedToGutter` migration in main/utils/store.ts.)

export function getCodexUsageWindows(usage: CodexUsageData | null): CodexUsageWindowEntry[] {
  // Defensive ??s: the payload may come from a main process older than this
  // renderer (dev HMR mid-migration) or from a cached pre-`limits` snapshot.
  if (!usage) return [];
  return (usage.limits ?? []).flatMap((limit) =>
    (limit.windows ?? []).map((window) => ({ limit, window }))
  );
}

export function getMostConstrainedCodexWindow(
  usage: CodexUsageData | null
): CodexUsageWindowEntry | null {
  return getCodexUsageWindows(usage).reduce<CodexUsageWindowEntry | null>(
    (mostConstrained, entry) =>
      !mostConstrained || entry.window.usedPercent > mostConstrained.window.usedPercent
        ? entry
        : mostConstrained,
    null
  );
}

export function codexUsageColor(usedPercent: number): 'green' | 'yellow' | 'red' {
  if (usedPercent >= 80) return 'red';
  if (usedPercent >= 50) return 'yellow';
  return 'green';
}

export const codexUsageAvailableAtom = atom((get) => {
  const usage = get(codexUsageAtom);
  if (!usage) return false;
  if (usage.error) return true;
  return getCodexUsageWindows(usage).length > 0
    || (usage.rateLimitResetCredits?.availableCount ?? 0) > 0
    || (usage.tokenUsage?.totalTokens ?? 0) > 0;
});

export const codexUsageMostConstrainedWindowAtom = atom((get) =>
  getMostConstrainedCodexWindow(get(codexUsageAtom))
);

export const codexUsageIndicatorColorAtom = atom((get) => {
  const entry = get(codexUsageMostConstrainedWindowAtom);
  return entry ? codexUsageColor(entry.window.usedPercent) : 'muted';
});
