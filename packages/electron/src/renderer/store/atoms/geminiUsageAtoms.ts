/**
 * Atoms for Gemini (Antigravity) usage tracking
 *
 * These atoms store usage data read from the Antigravity language server
 * module's getUsageSnapshot RPC, including a most-constrained model quota
 * (primary ring) and the next-most-constrained (secondary ring). Degrades to a
 * muted "--" state when the language server is not running.
 */

import { atom } from 'jotai';
import { formatResetTime } from './claudeUsageAtoms';

export { formatResetTime };

export interface GeminiUsageAccount {
  email: string | null;
  name: string | null;
  planName: string | null;
  tier: string | null;
}

export interface GeminiUsageData {
  fiveHour: {
    utilization: number; // 0-100 percentage
    resetsAt: string | null; // ISO timestamp
  };
  sevenDay: {
    utilization: number;
    resetsAt: string | null;
  };
  account?: GeminiUsageAccount;
  credits?: {
    hasCredits: boolean;
    unlimited: boolean;
    balance: number | null;
  };
  tokenUsage?: {
    totalTokens: number;
    lastTokens: number | null;
  };
  limitsAvailable?: boolean;
  available?: boolean;
  lastUpdated: number; // Unix timestamp
  error?: string;
  /** True when the backend module has not started yet (benign idle state, not an error). */
  notStarted?: boolean;
  /** True when no Google account is signed in. */
  signedOut?: boolean;
}

export const geminiUsageAtom = atom<GeminiUsageData | null>(null);

/**
 * Counter bumped on `gemini-auth:updated` and `gemini-auth:login-completed`.
 * Updated by store/listeners/geminiUsageListeners.ts. The Gemini settings
 * panel re-fetches `gemini-auth:status` when it changes (counter-atom pattern
 * in docs/IPC_LISTENERS.md).
 */
export const geminiAuthVersionAtom = atom(0);

/** Error from the most recent Google sign-in attempt, or null when it succeeded. */
export const geminiLoginErrorAtom = atom<string | null>(null);

// Rail visibility of the usage indicator is governed by the NavigationGutter
// customization set (the single source of truth). Read it with
// `useAtomValue(hiddenGutterItemsAtom)` and toggle it with
// `useSetAtom(toggleGutterItemHiddenAtom)({ id: 'gemini-usage', hidden })` from
// `store/atoms/appSettings`. The gutter's right-click "Show Gemini Usage" /
// "Customize Gutter…" / "Show All" affordances read the same set, so hiding the
// indicator always has a matching rail-side restore. (The legacy
// `ai.showGeminiUsageIndicator` setting is inert -- kept only for the one-shot
// `usageIndicatorsMigratedToGutter` migration in main/utils/store.ts.)

export const geminiUsageAvailableAtom = atom((get) => {
  const usage = get(geminiUsageAtom);
  if (!usage) return false;
  // Keep the indicator visible for load failures so users can see the reason in tooltip/popover.
  if (usage.error) return true;
  // Show if we have actual usage data (utilization or reset times), or credits info.
  const hasUsageData =
    usage.fiveHour.utilization > 0 ||
    usage.sevenDay.utilization > 0 ||
    Boolean(usage.fiveHour.resetsAt) ||
    Boolean(usage.sevenDay.resetsAt) ||
    Boolean(usage.signedOut) ||
    Boolean(usage.account?.email);
  const hasCreditsData = Boolean(usage.credits?.hasCredits) || usage.credits?.balance !== null;
  const hasTokenUsage = (usage.tokenUsage?.totalTokens ?? 0) > 0;
  return hasUsageData || hasCreditsData || hasTokenUsage;
});

export const geminiUsageSessionColorAtom = atom((get) => {
  const usage = get(geminiUsageAtom);
  if (!usage) return 'muted';
  const util = usage.fiveHour.utilization;
  if (util >= 80) return 'red';
  if (util >= 50) return 'yellow';
  return 'green';
});

export const geminiUsageWeeklyColorAtom = atom((get) => {
  const usage = get(geminiUsageAtom);
  if (!usage) return 'muted';
  const util = usage.sevenDay.utilization;
  if (util >= 80) return 'red';
  if (util >= 50) return 'yellow';
  return 'green';
});
