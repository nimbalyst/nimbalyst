/**
 * Per-provider presentation for the shared usage indicator and popover. Each
 * entry names the provider, its gutter item id (kept stable so hidden-item
 * settings carry over), its icon, status page, and any detail section of its
 * own. Everything else about the meters is provider-neutral.
 */

import React from 'react';
import type { ProviderUsageSnapshot, UsageProviderId } from '../../../shared/providerUsage';
import { CodexUsageExtras } from './CodexUsageExtras';
import { hasUsageMetersOrError } from '../../store/atoms/providerUsageAtoms';

export interface UsageProviderUi {
  provider: UsageProviderId;
  displayName: string;
  /** NavigationGutter item id; also the test-id prefix. */
  gutterItemId: 'claude-usage' | 'codex-usage' | 'gemini-usage';
  /** `ProviderIcon` provider key and its color class. */
  icon: { provider: string; className: string };
  statusPage?: { label: string; url: string };
  /** Draw one ring per visible meter, outermost first, instead of only the ring meter. */
  nestedRings?: boolean;
  /** Ask main for a read each time the popover opens (Gemini has no poll). */
  refreshOnOpen?: boolean;
  /** Provider-only detail, rendered after the meters, and also beside an error when there are no meters. */
  Extras?: React.FC<{ snapshot: ProviderUsageSnapshot }>;
  /** Whether the gutter shows the indicator for this snapshot (null before the first read). */
  isVisible: (snapshot: ProviderUsageSnapshot | null) => boolean;
}

/** Codex also shows with no limit windows when it has reset credits or token usage to report. */
function isCodexUsageVisible(snapshot: ProviderUsageSnapshot | null): boolean {
  if (hasUsageMetersOrError(snapshot)) return true;
  const codex = snapshot?.extras?.codex;
  return !!snapshot && !snapshot.notInstalled
    && ((codex?.rateLimitResetCredits?.availableCount ?? 0) > 0 || (codex?.tokenUsage?.totalTokens ?? 0) > 0);
}

export const USAGE_PROVIDER_UI: Record<UsageProviderId, UsageProviderUi> = {
  claude: {
    provider: 'claude',
    displayName: 'Claude',
    gutterItemId: 'claude-usage',
    icon: { provider: 'claude-code', className: 'text-amber-500' },
    statusPage: { label: 'Anthropic Status Page', url: 'https://status.anthropic.com' },
    nestedRings: true,
    isVisible: hasUsageMetersOrError,
  },
  codex: {
    provider: 'codex',
    displayName: 'Codex',
    gutterItemId: 'codex-usage',
    icon: { provider: 'openai-codex', className: 'text-emerald-500' },
    statusPage: { label: 'OpenAI Status Page', url: 'https://status.openai.com' },
    Extras: CodexUsageExtras,
    isVisible: isCodexUsageVisible,
  },
  gemini: {
    provider: 'gemini',
    displayName: 'Gemini',
    gutterItemId: 'gemini-usage',
    icon: { provider: 'gemini', className: 'text-blue-500' },
    refreshOnOpen: true,
    isVisible: hasUsageMetersOrError,
  },
};
